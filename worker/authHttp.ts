import type { AccountErrorCode } from '../src/services/accountContract.js'

const SESSION_COOKIE = '__Host-deepsleep'
export const knownBrowserCookie = '__Host-deepsleep-known=1; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Strict'

export class AuthError extends Error {
  constructor(readonly code: AccountErrorCode, readonly status: number) {
    super(code)
  }
}

export const sessionToken = (request: Request) =>
  request.headers.get('Cookie')?.match(/(?:^|; *)__Host-deepsleep=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1] ?? null

export const isKnownBrowser = (request: Request) =>
  /(?:^|;\s*)__Host-deepsleep-known=1(?:;|$)/.test(request.headers.get('Cookie') ?? '')

export const sessionCookie = (token: string, maxAge: number) =>
  `${SESSION_COOKIE}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Strict`

export const authResponse = (value: unknown, status = 200, ...cookies: string[]) => {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  for (const cookie of cookies) {
    headers.append('Set-Cookie', cookie)
  }
  return Response.json(value, { status, headers })
}

export const allowedOrigin = (url: URL, configured?: string) => {
  if (url.protocol === 'http:' && url.hostname === 'localhost') {
    return true
  }
  return url.protocol === 'https:' && (!configured || url.origin === configured)
}

export const requireSameOrigin = (request: Request, origin: string) => {
  if (request.headers.get('Origin') !== origin) {
    throw new AuthError('authBadRequest', 403)
  }
}

const MAX_AUTH_BYTES = 64 * 1024

export const authBody = async (request: Request): Promise<Record<string, unknown>> => {
  if (
    request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
    Number(request.headers.get('Content-Length')) > MAX_AUTH_BYTES ||
    !request.body
  ) {
    throw new AuthError('authBadRequest', 400)
  }

  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      size += value.byteLength
      if (size > MAX_AUTH_BYTES) {
        await reader.cancel()
        throw new AuthError('authBadRequest', 413)
      }
      text += decoder.decode(value, { stream: true })
    }
    const value: unknown = JSON.parse(text + decoder.decode())
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  } catch (error) {
    if (error instanceof AuthError) {
      throw error
    }
  } finally {
    reader.releaseLock()
  }
  throw new AuthError('authBadRequest', 400)
}
