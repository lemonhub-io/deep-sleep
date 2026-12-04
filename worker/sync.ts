/**
 * 按账号把会话和附件放进 R2。清单用 etag 条件写入，避免两台设备互相覆盖。
 * 会话正文按更新时间拒绝更旧的写入；删除记在清单里，对象随后清掉。
 */

const SESSION_BYTES = 8_000_000
const FILE_BYTES = 64 * 1024 * 1024
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/

type CloudSession = { updatedAt: number; deletedAt?: number }
type Manifest = { sessions: Record<string, CloudSession> }

const json = (value: unknown, status = 200, extra?: HeadersInit) =>
  Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  })

const emptyManifest = (): Manifest => ({ sessions: {} })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const manifestKey = (accountId: string) => `${accountId}/manifest.json`
const sessionKey = (accountId: string, id: string) => `${accountId}/sessions/${id}.json`
const fileKey = (accountId: string, id: string) => `${accountId}/files/${id}`

const readManifest = async (bucket: R2Bucket, accountId: string) => {
  const object = await bucket.get(manifestKey(accountId))
  if (!object) {
    return { etag: undefined, manifest: emptyManifest() }
  }
  try {
    const parsed: unknown = await object.json()
    if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
      throw new Error('invalid manifest')
    }
    const sessions: Record<string, CloudSession> = {}
    for (const [id, entry] of Object.entries(parsed.sessions)) {
      if (!ID.test(id) || !isRecord(entry) || !isTime(entry.updatedAt)) {
        continue
      }
      sessions[id] = {
        updatedAt: entry.updatedAt,
        ...(isTime(entry.deletedAt) ? { deletedAt: entry.deletedAt } : {}),
      }
    }
    return { etag: object.etag, manifest: { sessions } }
  } catch {
    throw new Error('The session manifest is unreadable')
  }
}

const writeManifest = async (
  bucket: R2Bucket,
  accountId: string,
  manifest: Manifest,
  etag: string | undefined,
) => {
  const onlyIf = etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' }
  return bucket.put(manifestKey(accountId), JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
    onlyIf,
  })
}

const commitManifest = async (
  bucket: R2Bucket,
  accountId: string,
  id: string,
  next: CloudSession,
) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { etag, manifest } = await readManifest(bucket, accountId)
    const current = manifest.sessions[id]
    if (next.deletedAt !== undefined) {
      if (current && current.deletedAt === undefined && current.updatedAt > next.deletedAt) {
        return 'lost' as const
      }
      manifest.sessions[id] = {
        updatedAt: current?.updatedAt ?? next.updatedAt,
        deletedAt: Math.max(next.deletedAt, current?.deletedAt ?? 0),
      }
    } else if (
      (current?.deletedAt !== undefined && current.deletedAt >= next.updatedAt) ||
      (current?.deletedAt === undefined && current !== undefined && current.updatedAt > next.updatedAt)
    ) {
      return 'lost' as const
    } else {
      manifest.sessions[id] = { updatedAt: next.updatedAt }
    }
    if (await writeManifest(bucket, accountId, manifest, etag)) {
      return 'ok' as const
    }
  }
  return 'busy' as const
}

const readBody = async (request: Request, max: number) => {
  const declared = Number(request.headers.get('Content-Length'))
  if (!Number.isFinite(declared) || declared < 0 || declared > max) {
    return undefined
  }
  const bytes = await request.arrayBuffer()
  return bytes.byteLength > max ? undefined : bytes
}

const parseSession = (bytes: ArrayBuffer, id: string) => {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (!isRecord(parsed) || parsed.id !== id || !isTime(parsed.updatedAt) || !Array.isArray(parsed.messages)) {
      return undefined
    }
    return { updatedAt: parsed.updatedAt }
  } catch {
    return undefined
  }
}

const putSessionObject = async (
  bucket: R2Bucket,
  key: string,
  bytes: ArrayBuffer,
  updatedAt: number,
) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const head = await bucket.head(key)
    const current = Number(head?.customMetadata?.updatedAt ?? 0)
    if (head && current > updatedAt) {
      return 'lost' as const
    }
    const onlyIf = head ? { etagMatches: head.etag } : { etagDoesNotMatch: '*' }
    const stored = await bucket.put(key, bytes, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { updatedAt: String(updatedAt) },
      onlyIf,
    })
    if (stored) {
      return 'ok' as const
    }
  }
  return 'busy' as const
}

const conflict = async (bucket: R2Bucket, accountId: string, id: string, cloud: CloudSession | undefined) => {
  const object = cloud?.deletedAt === undefined ? await bucket.get(sessionKey(accountId, id)) : null
  let session: unknown = null
  if (object) {
    try {
      session = await object.json()
    } catch {
      session = null
    }
  }
  return json({ session, updatedAt: cloud?.updatedAt ?? 0, deletedAt: cloud?.deletedAt }, 409)
}

const requireMutation = (request: Request, origin: string) =>
  request.headers.get('Origin') === origin

export const handleSync = async (
  request: Request,
  bucket: R2Bucket,
  accountId: string,
  path: string,
): Promise<Response> => {
  if (!ID.test(accountId)) {
    return json({ error: { message: 'Invalid account' } }, 400)
  }
  const url = new URL(request.url)
  const sessionId = path.startsWith('/sync/sessions/') ? path.slice('/sync/sessions/'.length) : ''
  const fileId = path.startsWith('/sync/files/') ? path.slice('/sync/files/'.length) : ''
  const mutating = request.method !== 'GET' && request.method !== 'HEAD'
  if (mutating && !requireMutation(request, url.origin)) {
    return json({ error: { message: 'Same-origin request required' } }, 403)
  }

  if (path === '/sync/manifest' && request.method === 'GET') {
    const { manifest } = await readManifest(bucket, accountId)
    return json(manifest)
  }

  if (sessionId && ID.test(sessionId)) {
    const key = sessionKey(accountId, sessionId)
    if (request.method === 'GET') {
      const object = await bucket.get(key)
      if (!object) {
        return json({ error: { message: 'Session not found' } }, 404)
      }
      return new Response(object.body, {
        headers: {
          'Cache-Control': 'no-store',
          'Content-Type': 'application/json',
          ETag: object.etag,
        },
      })
    }
    if (request.method === 'PUT') {
      const bytes = await readBody(request, SESSION_BYTES)
      const parsed = bytes ? parseSession(bytes, sessionId) : undefined
      if (!bytes || !parsed) {
        return json({ error: { message: 'Invalid session' } }, 400)
      }
      const { manifest } = await readManifest(bucket, accountId)
      const cloud = manifest.sessions[sessionId]
      if (
        (cloud?.deletedAt !== undefined && cloud.deletedAt >= parsed.updatedAt) ||
        (cloud?.deletedAt === undefined && cloud !== undefined && cloud.updatedAt > parsed.updatedAt)
      ) {
        return conflict(bucket, accountId, sessionId, cloud)
      }
      const wrote = await putSessionObject(bucket, key, bytes, parsed.updatedAt)
      if (wrote === 'lost') {
        const again = await readManifest(bucket, accountId)
        return conflict(bucket, accountId, sessionId, again.manifest.sessions[sessionId])
      }
      if (wrote === 'busy') {
        return json({ error: { message: 'Session is busy' } }, 503)
      }
      const listed = await commitManifest(bucket, accountId, sessionId, { updatedAt: parsed.updatedAt })
      if (listed === 'busy') {
        return json({ error: { message: 'Session manifest is busy' } }, 503)
      }
      if (listed === 'lost') {
        const again = await readManifest(bucket, accountId)
        return conflict(bucket, accountId, sessionId, again.manifest.sessions[sessionId])
      }
      return json({ updatedAt: parsed.updatedAt })
    }
    if (request.method === 'DELETE') {
      const bytes = await readBody(request, 1024)
      let deletedAt = Date.now()
      if (bytes && bytes.byteLength > 0) {
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
          if (!isRecord(parsed) || !isTime(parsed.deletedAt)) {
            return json({ error: { message: 'Invalid delete' } }, 400)
          }
          deletedAt = parsed.deletedAt
        } catch {
          return json({ error: { message: 'Invalid delete' } }, 400)
        }
      }
      const listed = await commitManifest(bucket, accountId, sessionId, { updatedAt: 0, deletedAt })
      if (listed === 'busy') {
        return json({ error: { message: 'Session manifest is busy' } }, 503)
      }
      if (listed === 'lost') {
        const again = await readManifest(bucket, accountId)
        return conflict(bucket, accountId, sessionId, again.manifest.sessions[sessionId])
      }
      const head = await bucket.head(key)
      if (!head || Number(head.customMetadata?.updatedAt ?? 0) <= deletedAt) {
        await bucket.delete(key)
      }
      return json({ deletedAt })
    }
  }

  if (fileId && ID.test(fileId)) {
    const key = fileKey(accountId, fileId)
    if (request.method === 'GET') {
      const object = await bucket.get(key)
      if (!object) {
        return json({ error: { message: 'File not found' } }, 404)
      }
      return new Response(object.body, {
        headers: {
          'Cache-Control': 'private, max-age=31536000, immutable',
          'Content-Type': object.httpMetadata?.contentType || 'application/octet-stream',
        },
      })
    }
    if (request.method === 'PUT') {
      const declared = Number(request.headers.get('Content-Length'))
      if (!Number.isFinite(declared) || declared < 0 || declared > FILE_BYTES || !request.body) {
        return json({ error: { message: 'Invalid file' } }, 400)
      }
      const head = await bucket.head(key)
      if (!head) {
        await bucket.put(key, request.body, {
          httpMetadata: { contentType: request.headers.get('Content-Type') || 'application/octet-stream' },
        })
      }
      return json({ id: fileId })
    }
  }

  return json({ error: { message: 'Unknown sync endpoint' } }, 404)
}
