import { ACCOUNT_HEADER, SESSION_REQUIRED_HEADER } from '../src/services/accountContract.js'
import {
  isPublicPeak,
  PUBLIC_API_HEADER,
  PUBLIC_MODEL,
  PUBLIC_PEAK_HEADER,
} from '../src/services/publicApi.js'
import { Accounts } from './accounts.js'
import { allowedOrigin, authResponse, sessionToken } from './authHttp.js'

export { Accounts }

type Env = {
  ASSETS: Fetcher
  ACCOUNTS: DurableObjectNamespace<Accounts>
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

const publicError = (
  code: 'publicPeak' | 'publicModel' | 'publicRate' | 'publicUnavailable',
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
  async fetch(request: Request, env: Env): Promise<Response> {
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
    const method = API_METHODS.get(path) ?? (FILE_PATH.test(path) ? 'DELETE' : undefined)
    if (!method) {
      return apiError(404, 'Unknown API endpoint')
    }
    if (request.method !== method) {
      return apiError(405, 'Method not allowed', { Allow: method })
    }
    if (method !== 'GET' && request.headers.get('Origin') !== url.origin) {
      return apiError(403, 'Same-origin request required')
    }
    const token = sessionToken(request)
    const account = token ? await accounts.getAccount(token) : null
    if (!account || request.headers.get(ACCOUNT_HEADER) !== account.id) {
      return apiError(401, 'DeepSleep account required', { [SESSION_REQUIRED_HEADER]: '1' })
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
      if (isPublicPeak() && request.headers.get(PUBLIC_PEAK_HEADER) !== '1') {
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
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    })
  },
}
