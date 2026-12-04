import { ACCOUNT_HEADER, SESSION_REQUIRED_HEADER } from '../src/services/accountContract.js'
import { ServerSentEventDecoder } from '../src/services/api/sse.js'
import { tokenCostNano } from '../src/services/fundPrice.js'
import { isPublicPeak, PUBLIC_API_HEADER, PUBLIC_MODEL } from '../src/services/publicApi.js'
import { Accounts } from './accounts.js'
import { allowedOrigin, authResponse, sessionToken } from './authHttp.js'
import { handleSync } from './sync.js'

export { Accounts }

type Env = {
  ASSETS: Fetcher
  ACCOUNTS: DurableObjectNamespace<Accounts>
  SESSIONS: R2Bucket
  AUTH_ORIGIN?: string
  /** 预置公共接口的 DeepSeek 密钥，只通过 wrangler secret 配置。 */
  PUBLIC_API_KEY?: string
}

const API_PREFIX = '/api'
const API_ORIGIN = 'https://api.deepseek.com'
const API_METHODS = new Map([
  ['/models', 'GET'],
  ['/anthropic/v1/messages', 'POST'],
  ['/anthropic/v1/files', 'POST'],
  ['/v1/tools/asr', 'POST'],
  ['/v1/tools/tts', 'POST'],
])
const FILE_PATH = /^\/anthropic\/v1\/files\/[A-Za-z0-9_-]+$/
const REQUEST_HEADERS = ['Accept', 'Anthropic-Beta', 'Authorization', 'Content-Type', 'X-API-Key']
const RESPONSE_HEADERS = ['Content-Encoding', 'Content-Type', 'Retry-After']
const API_RESPONSE_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': 'sandbox',
  'X-Content-Type-Options': 'nosniff',
}

const copyHeaders = (source: Headers, target: Headers, names: string[]) => {
  for (const name of names) {
    const value = source.get(name)
    if (value !== null) {
      target.set(name, value)
    }
  }
}

const apiError = (status: number, message: string, headers?: Record<string, string>) =>
  Response.json({ error: { message } }, { status, headers: { ...API_RESPONSE_HEADERS, ...headers } })

type MeterUsage = {
  input_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
  output_tokens: number
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_000_000

const readMeterUsage = (value: unknown): MeterUsage | null => {
  if (!value || typeof value !== 'object') {
    return null
  }
  const usage = (value as { usage?: unknown }).usage
  if (!usage || typeof usage !== 'object') {
    return null
  }
  const record = usage as Record<string, unknown>
  const input = record.input_tokens
  const created = record.cache_creation_input_tokens ?? 0
  const read = record.cache_read_input_tokens ?? 0
  const output = record.output_tokens
  if (!isCount(input) || !isCount(created) || !isCount(read) || !isCount(output)) {
    return null
  }
  return {
    input_tokens: input,
    cache_creation_input_tokens: created,
    cache_read_input_tokens: read,
    output_tokens: output,
  }
}

/**
 * 边转发边记下最后一次完整用量。客户端中断时也按已经读到的用量结算。
 * message_start 的用量嵌在 message 里，读不到；完整的 message_delta 会覆盖它。
 */
const meterStream = (
  source: ReadableStream<Uint8Array>,
  settle: (usage: MeterUsage | null) => Promise<unknown> | undefined,
): { readable: ReadableStream<Uint8Array>; done: Promise<void> } => {
  const textDecoder = new TextDecoder()
  const events = new ServerSentEventDecoder()
  let usage: MeterUsage | null = null
  let settled = false
  const absorb = (frames: { data: string }[]) => {
    for (const frame of frames) {
      try {
        usage = readMeterUsage(JSON.parse(frame.data)) ?? usage
      } catch {
        // 跳过无法解析的帧，后面的用量仍然有效。
      }
    }
  }
  const finish = () => {
    if (settled) {
      return undefined
    }
    settled = true
    return settle(usage)
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk)
      absorb(events.push(textDecoder.decode(chunk, { stream: true })))
    },
    flush() {
      absorb(events.push(textDecoder.decode()))
      absorb(events.end())
    },
  })
  const done = source.pipeTo(writable).then(finish, finish).then(() => undefined, () => undefined)
  return { readable, done }
}

const messageModel = async (body: BodyInit | null, request: Request): Promise<string> => {
  try {
    const text = typeof body === 'string' ? body : await request.clone().text()
    const parsed = JSON.parse(text) as { model?: unknown }
    return typeof parsed.model === 'string' ? parsed.model : ''
  } catch {
    return ''
  }
}

const publicError = (
  code: 'publicPeak' | 'publicModel' | 'publicRate' | 'publicUnavailable' | 'publicFund',
  status: number,
  retryAfter?: number,
) =>
  Response.json(
    { error: { message: code, code } },
    {
      status,
      headers: {
        ...API_RESPONSE_HEADERS,
        ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}),
      },
    },
  )

// eslint-disable-next-line import/no-default-export
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
      return env.ASSETS.fetch(request)
    }
    if (!allowedOrigin(url, env.AUTH_ORIGIN)) {
      return authResponse({ code: 'authUnavailable' }, 403)
    }
    const accounts = env.ACCOUNTS.getByName(url.origin)
    if (url.pathname.startsWith('/api/auth/')) {
      return accounts.fetch(request)
    }

    const path = url.pathname.slice(API_PREFIX.length)
    // 同步只认登录账号，不走 DeepSeek 接口表，也不要求 API Key。
    const syncing = path === '/sync' || path.startsWith('/sync/')
    const method = syncing
      ? request.method
      : path === '/fund'
        ? 'GET'
        : API_METHODS.get(path) ?? (FILE_PATH.test(path) ? 'DELETE' : undefined)
    if (!syncing) {
      if (!method) {
        return apiError(404, 'Unknown API endpoint')
      }
      if (request.method !== method) {
        return apiError(405, 'Method not allowed', { Allow: method })
      }
      if (method !== 'GET' && request.headers.get('Origin') !== url.origin) {
        return apiError(403, 'Same-origin request required')
      }
    }
    const token = sessionToken(request)
    const account = token ? await accounts.getAccount(token) : null
    if (!account || request.headers.get(ACCOUNT_HEADER) !== account.id) {
      return apiError(401, 'DeepSleep account required', { [SESSION_REQUIRED_HEADER]: '1' })
    }
    if (path === '/sync' || path.startsWith('/sync/')) {
      return handleSync(request, env.SESSIONS, account.id, path)
    }
    if (path === '/fund') {
      return Response.json(await accounts.fundLedger(), { headers: API_RESPONSE_HEADERS })
    }
    const headers = new Headers()
    copyHeaders(request.headers, headers, REQUEST_HEADERS)
    const userKey = headers.get('Authorization') || headers.get('X-API-Key')
    const wantsPublic = request.headers.get(PUBLIC_API_HEADER) === 'public'
    if (!userKey && !wantsPublic) {
      return apiError(401, 'API key required')
    }

    let body: BodyInit | null = request.body
    if (!userKey) {
      if (!env.PUBLIC_API_KEY) {
        return publicError('publicUnavailable', 503)
      }
      if ((await accounts.fundBalanceNano()) <= 0) {
        return publicError('publicFund', 403)
      }
      if (isPublicPeak()) {
        return publicError('publicPeak', 403)
      }
      if (path === '/anthropic/v1/messages') {
        const raw = await request.text()
        let model = ''
        try {
          const parsed = JSON.parse(raw) as { model?: unknown }
          model = typeof parsed.model === 'string' ? parsed.model : ''
        } catch {
          model = ''
        }
        if (model !== PUBLIC_MODEL) {
          return publicError('publicModel', 403)
        }
        body = raw
      }
      const retryAfter = await accounts.claimPublicUse(account.id)
      if (retryAfter !== null) {
        return publicError('publicRate', 429, retryAfter)
      }
      headers.set('Authorization', `Bearer ${env.PUBLIC_API_KEY}`)
      headers.delete('X-API-Key')
    }

    const upstream = new URL(API_ORIGIN)
    upstream.pathname = path
    upstream.search = url.search
    const meterModel = path === '/anthropic/v1/messages' ? await messageModel(body, request) : ''
    const meterStarted = Date.now()

    let response: Response
    try {
      response = await fetch(upstream, {
        method,
        headers,
        body,
        cache: 'no-store',
        redirect: 'manual',
        signal: request.signal,
      })
    } catch {
      return apiError(502, 'Unable to reach the DeepSeek API')
    }
    if (response.status >= 300 && response.status < 400) {
      return apiError(502, 'Unexpected response from the DeepSeek API')
    }

    const responseHeaders = new Headers(API_RESPONSE_HEADERS)
    copyHeaders(response.headers, responseHeaders, RESPONSE_HEADERS)
    let responseBody = response.body
    if (path === '/anthropic/v1/messages' && response.ok && responseBody) {
      const model = (meterModel || PUBLIC_MODEL).slice(0, 128)
      const startedAt = meterStarted
      const metered = meterStream(responseBody, (usage) => {
        if (!usage) {
          return undefined
        }
        const tokens = usage.input_tokens + usage.cache_creation_input_tokens
          + usage.cache_read_input_tokens + usage.output_tokens
        return accounts.addFundBill({
          accountId: account.id,
          username: account.username,
          model,
          startedAt,
          tokens,
          costNano: tokenCostNano(
            model,
            startedAt,
            usage.input_tokens,
            usage.cache_creation_input_tokens,
            usage.cache_read_input_tokens,
            usage.output_tokens,
          ),
        })
      })
      responseBody = metered.readable
      ctx.waitUntil(metered.done)
    }
    return new Response(responseBody, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    })
  },
}
