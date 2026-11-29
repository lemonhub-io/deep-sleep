import { DurableObject } from 'cloudflare:workers'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { argon2id } from '@noble/hashes/argon2.js'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { ACCOUNT_HEADER, normalizeUsername, validPassword, type Account } from '../src/services/accountContract.js'
import { FUND_PRINCIPAL_NANO, shanghaiDay, type FundLedger } from '../src/services/fundPrice.js'
import {
  AuthError, authBody, authResponse, isKnownBrowser, knownBrowserCookie,
  requireSameOrigin, sessionCookie, sessionToken,
} from './authHttp.js'

const CHALLENGE_MS = 5 * 60_000
const SESSION_SECONDS = 30 * 86_400
const RATE_WINDOW_MS = 10 * 60_000
const ALGORITHMS = [-7, -257]
const zeroHash = Buffer.alloc(32)
const dummySalt = Buffer.alloc(16)

const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL, password_hash TEXT NOT NULL,
    password_enabled INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS credentials (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
    public_key TEXT NOT NULL, counter INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS credentials_account ON credentials(account_id);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
    method TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS challenges (
    id TEXT PRIMARY KEY, purpose TEXT NOT NULL, challenge TEXT NOT NULL,
    data TEXT NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS challenges_expiry ON challenges(expires_at);
  CREATE TABLE IF NOT EXISTS auth_rates (
    key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auth_rates_expiry ON auth_rates(expires_at);
  CREATE TABLE IF NOT EXISTS public_rates (
    key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS public_rates_expiry ON public_rates(expires_at);
  CREATE TABLE IF NOT EXISTS fund_users (
    account_id TEXT PRIMARY KEY, username TEXT NOT NULL,
    requests INTEGER NOT NULL, tokens INTEGER NOT NULL,
    cost_nano INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fund_days (
    day TEXT PRIMARY KEY, requests INTEGER NOT NULL,
    tokens INTEGER NOT NULL, cost_nano INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fund_bills (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL,
    username TEXT NOT NULL, model TEXT NOT NULL, started_at INTEGER NOT NULL,
    tokens INTEGER NOT NULL, cost_nano INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS fund_bills_started ON fund_bills(started_at);
`

type AccountRow = {
  id: string
  username: string
  password_salt: string
  password_hash: string
  password_enabled: number
}
type Credential = { id: string; account_id: string; public_key: string; counter: number }
type ChallengeType = 'register' | 'login' | 'password-policy'
type ChallengeData = { accountId?: string; username?: string; sessionHash?: string; enabled?: boolean }

const publicAccount = (row: AccountRow): Account => ({
  id: row.id,
  username: row.username,
  passwordLoginEnabled: row.password_enabled === 1,
})

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
const userHandle = (accountId: string) => Buffer.from(accountId, 'utf-8').toString('base64url')
const derivePassword = (password: string, salt: Uint8Array) =>
  argon2id(password, salt, { m: 19 * 1024, t: 2, p: 1, dkLen: 32 })

const credentialsFailure = () => new AuthError('authInvalidCredentials', 401)

export class Accounts extends DurableObject<object> {
  #sql: SqlStorage
  #pruneAfter = 0

  constructor(ctx: DurableObjectState, env: object) {
    super(ctx, env)
    this.#sql = ctx.storage.sql
    this.#sql.exec(schema)
  }

  #accountByName(username: string) {
    return this.#sql.exec<AccountRow>('SELECT * FROM accounts WHERE username = ?', username).toArray()[0]
  }

  #activeAccount(token: string | null) {
    if (!token) {
      return undefined
    }
    return this.#sql.exec<AccountRow>(
      'SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ?',
      hashToken(token), Date.now()
    ).toArray()[0]
  }

  getAccount(token: string | null): Account | null {
    const account = this.#activeAccount(token)
    return account ? publicAccount(account) : null
  }

  #requireAccount(request: Request) {
    const token = sessionToken(request)
    const account = this.#activeAccount(token)
    if (!token || !account || request.headers.get(ACCOUNT_HEADER) !== account.id) {
      throw new AuthError('accountRequired', 401)
    }
    return { account, sessionHash: hashToken(token) }
  }

  #newSession(request: Request, accountId: string, method: 'passkey' | 'password') {
    const previous = sessionToken(request)
    if (previous) {
      this.#sql.exec('DELETE FROM sessions WHERE token_hash = ?', hashToken(previous))
    }
    const token = randomBytes(32).toString('base64url')
    this.#sql.exec('INSERT INTO sessions VALUES (?, ?, ?, ?)',
      hashToken(token), accountId, method, Date.now() + SESSION_SECONDS * 1000)
    return sessionCookie(token, SESSION_SECONDS)
  }

  #rate(key: string, max: number) {
    const now = Date.now()
    const windowStart = Math.floor(now / RATE_WINDOW_MS) * RATE_WINDOW_MS
    const row = this.#sql.exec<{ attempts: number }>(`
      INSERT INTO auth_rates VALUES (?, 1, ?)
      ON CONFLICT(key) DO UPDATE SET
        attempts = CASE WHEN auth_rates.expires_at <= ? THEN 1 ELSE MIN(auth_rates.attempts + 1, ?) END,
        expires_at = excluded.expires_at
      RETURNING attempts
    `, key, windowStart + RATE_WINDOW_MS, now, max + 1).one()
    if (row.attempts > max) {
      throw new AuthError('authRateLimited', 429)
    }
  }

  #prune() {
    const now = Date.now()
    if (now < this.#pruneAfter) {
      return
    }
    this.#pruneAfter = now + 60_000
    this.#sql.exec('DELETE FROM challenges WHERE expires_at <= ?', now)
    this.#sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now)
    this.#sql.exec('DELETE FROM auth_rates WHERE expires_at <= ?', now)
    this.#sql.exec('DELETE FROM public_rates WHERE expires_at <= ?', now)
  }

  /**
   * 公共接口按账号限速。
   * 通过时返回 null；超限时返回建议等待的秒数。两个窗口都会计数。
   */
  claimPublicUse(accountId: string): number | null {
    const now = Date.now()
    const windows = [
      { id: 'm', ms: 60_000, max: 8 },
      { id: 't', ms: 600_000, max: 30 },
    ]
    return this.ctx.storage.transactionSync(() => {
      let retryAfter = 0
      for (const span of windows) {
        const start = Math.floor(now / span.ms) * span.ms
        const row = this.#sql.exec<{ attempts: number }>(`
          INSERT INTO public_rates (key, attempts, expires_at) VALUES (?, 1, ?)
          ON CONFLICT(key) DO UPDATE SET attempts = public_rates.attempts + 1
          RETURNING attempts
        `, `p:${accountId}:${span.id}:${start}`, start + span.ms).one()
        if (row.attempts > span.max) {
          retryAfter = Math.max(retryAfter, Math.ceil((start + span.ms - now) / 1000))
        }
      }
      return retryAfter > 0 ? retryAfter : null
    })
  }

  #newChallenge(purpose: ChallengeType, challenge: string, data: ChallengeData = {}) {
    const id = crypto.randomUUID()
    this.#sql.exec('INSERT INTO challenges VALUES (?, ?, ?, ?, ?)',
      id, purpose, challenge, JSON.stringify(data), Date.now() + CHALLENGE_MS)
    return id
  }

  #takeChallenge(id: unknown, purpose: ChallengeType) {
    if (typeof id !== 'string' || id.length !== 36) {
      throw new AuthError('authChallengeExpired', 400)
    }
    const row = this.#sql.exec<{ challenge: string; data: string }>(
      'DELETE FROM challenges WHERE id = ? AND purpose = ? AND expires_at > ? RETURNING challenge, data',
      id, purpose, Date.now()
    ).toArray()[0]
    if (!row) {
      throw new AuthError('authChallengeExpired', 400)
    }
    return { challenge: row.challenge, data: JSON.parse(row.data) as ChallengeData }
  }

  async #registrationOptions(body: Record<string, unknown>, url: URL, ip: string) {
    this.#rate('register:' + ip, 10)
    const username = normalizeUsername(body.username)
    if (!username) {
      throw new AuthError('authInvalidAccount', 400)
    }
    if (this.#accountByName(username)) {
      throw new AuthError('authAccountTaken', 409)
    }
    const accountId = crypto.randomUUID()
    const options = await generateRegistrationOptions({
      rpName: 'DeepSleep',
      rpID: url.hostname,
      userName: username,
      userID: Uint8Array.from(new TextEncoder().encode(accountId)),
      attestationType: 'none',
      timeout: 120_000,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: ALGORITHMS,
    })
    return authResponse({ ceremonyId: this.#newChallenge('register', options.challenge, { accountId, username }), options })
  }

  async #register(request: Request, body: Record<string, unknown>, url: URL) {
    if (!validPassword(body.password)) {
      throw new AuthError('authPasswordLength', 400)
    }
    const { challenge, data } = this.#takeChallenge(body.ceremonyId, 'register')
    const { accountId, username } = data
    if (!accountId || !username) {
      throw new AuthError('authChallengeExpired', 400)
    }
    const verification = await verifyRegistrationResponse({
      response: body.credential as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: url.origin,
      expectedRPID: url.hostname,
      requireUserVerification: true,
      supportedAlgorithmIDs: ALGORITHMS,
    }).catch(() => null)
    if (!verification?.verified) {
      throw new AuthError('authPasskeyFailed', 400)
    }
    const { credential } = verification.registrationInfo
    const salt = randomBytes(16)
    const hash = derivePassword(body.password, Uint8Array.from(salt))
    return this.ctx.storage.transactionSync(() => {
      if (this.#accountByName(username)) {
        throw new AuthError('authAccountTaken', 409)
      }
      if (this.#sql.exec('SELECT 1 FROM credentials WHERE id = ?', credential.id).toArray().length) {
        throw new AuthError('authPasskeyFailed', 400)
      }
      this.#sql.exec('INSERT INTO accounts (id, username, password_salt, password_hash) VALUES (?, ?, ?, ?)',
        accountId, username, salt.toString('base64url'), Buffer.from(hash).toString('base64url'))
      this.#sql.exec('INSERT INTO credentials VALUES (?, ?, ?, ?)',
        credential.id, accountId, Buffer.from(credential.publicKey).toString('base64url'), credential.counter)
      return authResponse({ account: { id: accountId, username, passwordLoginEnabled: false } },
        201, this.#newSession(request, accountId, 'passkey'), knownBrowserCookie)
    })
  }

  async #assertionOptions(url: URL, purpose: 'login' | 'password-policy', data: ChallengeData = {}) {
    const allowCredentials = data.accountId ? this.#sql.exec<{ id: string }>(
      'SELECT id FROM credentials WHERE account_id = ?', data.accountId
    ).toArray() : undefined
    const options = await generateAuthenticationOptions({
      rpID: url.hostname, timeout: 120_000, userVerification: 'required', allowCredentials,
    })
    return authResponse({ ceremonyId: this.#newChallenge(purpose, options.challenge, data), options })
  }

  async #verifyAssertion(body: Record<string, unknown>, url: URL, challenge: string, accountId?: string) {
    const response = body.credential as AuthenticationResponseJSON | undefined
    if (typeof response?.id !== 'string' || response.id.length > 2048) {
      throw credentialsFailure()
    }
    const credential = this.#sql.exec<Credential>('SELECT * FROM credentials WHERE id = ?', response.id).toArray()[0]
    if (
      !credential ||
      (accountId && credential.account_id !== accountId) ||
      (!accountId && response.response?.userHandle !== userHandle(credential.account_id)) ||
      (response.response?.userHandle && response.response.userHandle !== userHandle(credential.account_id))
    ) {
      throw credentialsFailure()
    }

    const verification = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: url.origin, expectedRPID: url.hostname,
      requireUserVerification: true,
      credential: {
        id: credential.id, publicKey: Uint8Array.from(Buffer.from(credential.public_key, 'base64url')),
        counter: credential.counter,
      },
    }).catch(() => null)
    if (!verification?.verified) {
      throw credentialsFailure()
    }
    return { credential, newCounter: verification.authenticationInfo.newCounter }
  }

  #updateCounter(credential: Credential, newCounter: number) {
    const changed = this.#sql.exec(
      'UPDATE credentials SET counter = ? WHERE id = ? AND counter = ?',
      newCounter, credential.id, credential.counter
    ).rowsWritten
    if (changed !== 1) {
      throw credentialsFailure()
    }
  }

  async #passkeyLogin(request: Request, body: Record<string, unknown>, url: URL) {
    const { challenge } = this.#takeChallenge(body.ceremonyId, 'login')
    const { credential, newCounter } = await this.#verifyAssertion(body, url, challenge)
    return this.ctx.storage.transactionSync(() => {
      this.#updateCounter(credential, newCounter)
      const row = this.#sql.exec<AccountRow>('SELECT * FROM accounts WHERE id = ?', credential.account_id).one()
      return authResponse({ account: publicAccount(row) }, 200,
        this.#newSession(request, row.id, 'passkey'), knownBrowserCookie)
    })
  }

  #passwordLogin(request: Request, body: Record<string, unknown>, ip: string) {
    const username = normalizeUsername(body.username)
    if (!username || !validPassword(body.password)) {
      throw credentialsFailure()
    }
    this.#rate('password-ip:' + ip, 25)
    this.#rate('password-account:' + username, 8)
    const row = this.#accountByName(username)
    const salt = row ? Buffer.from(row.password_salt, 'base64url') : dummySalt
    const hash = derivePassword(body.password, Uint8Array.from(salt))
    const expectedHash = row ? Buffer.from(row.password_hash, 'base64url') : zeroHash
    const matches = timingSafeEqual(hash, Uint8Array.from(expectedHash))
    return this.ctx.storage.transactionSync(() => {
      const account = row && matches ? this.#accountByName(username) : undefined
      if (!account?.password_enabled) {
        throw credentialsFailure()
      }
      return authResponse({ account: publicAccount(account) }, 200,
        this.#newSession(request, account.id, 'password'), knownBrowserCookie)
    })
  }

  async #changePasswordPolicy(request: Request, body: Record<string, unknown>, url: URL) {
    const { account, sessionHash } = this.#requireAccount(request)
    const { challenge, data } = this.#takeChallenge(body.ceremonyId, 'password-policy')
    if (data.accountId !== account.id || data.sessionHash !== sessionHash || typeof data.enabled !== 'boolean') {
      throw new AuthError('authChallengeExpired', 400)
    }
    const enabled = data.enabled
    const { credential, newCounter } = await this.#verifyAssertion(body, url, challenge, account.id)
    return this.ctx.storage.transactionSync(() => {
      this.#requireAccount(request)
      this.#updateCounter(credential, newCounter)
      this.#sql.exec('UPDATE accounts SET password_enabled = ? WHERE id = ?', Number(enabled), account.id)
      this.#sql.exec("UPDATE sessions SET method = 'passkey' WHERE token_hash = ?", sessionHash)
      if (!enabled) {
        this.#sql.exec("DELETE FROM sessions WHERE account_id = ? AND method = 'password'", account.id)
      }
      return authResponse({ account: { ...publicAccount(account), passwordLoginEnabled: enabled } })
    })
  }

  /** 把一次已结算的对话记入全体基金。费用在 Worker 里算好。 */
  addFundBill(bill: {
    accountId: string
    username: string
    model: string
    startedAt: number
    tokens: number
    costNano: number
  }): void {
    if (bill.tokens <= 0 || bill.costNano < 0) {
      return
    }
    const day = shanghaiDay(bill.startedAt)
    this.ctx.storage.transactionSync(() => {
      this.#sql.exec(`
        INSERT INTO fund_users (account_id, username, requests, tokens, cost_nano, updated_at)
        VALUES (?, ?, 1, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET
          username = excluded.username,
          requests = fund_users.requests + 1,
          tokens = fund_users.tokens + excluded.tokens,
          cost_nano = fund_users.cost_nano + excluded.cost_nano,
          updated_at = excluded.updated_at
      `, bill.accountId, bill.username, bill.tokens, bill.costNano, bill.startedAt)
      this.#sql.exec(`
        INSERT INTO fund_days (day, requests, tokens, cost_nano) VALUES (?, 1, ?, ?)
        ON CONFLICT(day) DO UPDATE SET
          requests = fund_days.requests + 1,
          tokens = fund_days.tokens + excluded.tokens,
          cost_nano = fund_days.cost_nano + excluded.cost_nano
      `, day, bill.tokens, bill.costNano)
      this.#sql.exec(
        'INSERT INTO fund_bills (account_id, username, model, started_at, tokens, cost_nano) VALUES (?, ?, ?, ?, ?, ?)',
        bill.accountId, bill.username, bill.model, bill.startedAt, bill.tokens, bill.costNano,
      )
      this.#sql.exec('DELETE FROM fund_bills WHERE started_at < ?', bill.startedAt - 2 * 86_400_000)
    })
  }

  #spentNano(): number {
    const spent = this.#sql.exec<{ spent: number | null }>(
      'SELECT COALESCE(SUM(cost_nano), 0) AS spent FROM fund_users',
    ).one().spent ?? 0
    return typeof spent === 'number' ? spent : Number(spent)
  }

  /** 本金减去已消耗。小于等于 0 时公共接口熔断。 */
  fundBalanceNano(): number {
    return FUND_PRINCIPAL_NANO - this.#spentNano()
  }

  /** 全体用户的基金账本，供基金页和账单页读取。 */
  fundLedger(): FundLedger {
    const spentNano = this.#spentNano()
    const today = shanghaiDay()
    const users = this.#sql.exec<{
      username: string
      requests: number
      tokens: number
      cost_nano: number
      updated_at: number
    }>('SELECT username, requests, tokens, cost_nano, updated_at FROM fund_users ORDER BY cost_nano DESC, username ASC')
      .toArray()
    const days = this.#sql.exec<{ day: string; requests: number; tokens: number; cost_nano: number }>(
      'SELECT day, requests, tokens, cost_nano FROM fund_days ORDER BY day DESC LIMIT 60',
    ).toArray()
    const bills = this.#sql.exec<{
      username: string
      model: string
      started_at: number
      tokens: number
      cost_nano: number
    }>('SELECT username, model, started_at, tokens, cost_nano FROM fund_bills ORDER BY id DESC LIMIT 40')
      .toArray()
    const todayNano = Number(days.find((row) => row.day === today)?.cost_nano ?? 0)
    return {
      spentNano,
      balanceNano: FUND_PRINCIPAL_NANO - spentNano,
      todayNano,
      today,
      days: days.map((row) => ({
        day: row.day,
        requests: Number(row.requests),
        tokens: Number(row.tokens),
        nano: Number(row.cost_nano),
      })),
      users: users.map((row) => ({
        username: row.username,
        requests: Number(row.requests),
        tokens: Number(row.tokens),
        costNano: Number(row.cost_nano),
        updatedAt: Number(row.updated_at),
      })),
      bills: bills.map((row) => ({
        username: row.username,
        model: row.model,
        startedAt: Number(row.started_at),
        tokens: Number(row.tokens),
        costNano: Number(row.cost_nano),
      })),
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname.slice('/api/auth'.length)
    try {
      if (path === '/session' && request.method === 'GET') {
        const account = this.getAccount(sessionToken(request))
        return authResponse({ account, returning: account !== null || isKnownBrowser(request) })
      }
      if (request.method !== 'POST') {
        return authResponse({ code: 'authBadRequest' }, 405)
      }

      requireSameOrigin(request, url.origin)
      this.#prune()
      const ip = request.headers.get('CF-Connecting-IP') ?? 'local'
      if (path !== '/logout') {
        this.#rate('auth:' + ip, 100)
      }
      const body = await authBody(request)
      switch (path) {
        case '/register/options': return await this.#registrationOptions(body, url, ip)
        case '/register/verify': return await this.#register(request, body, url)
        case '/passkey/options': return await this.#assertionOptions(url, 'login')
        case '/passkey/verify': return await this.#passkeyLogin(request, body, url)
        case '/password/login': return this.#passwordLogin(request, body, ip)
        case '/password-policy/options': {
          const { account, sessionHash } = this.#requireAccount(request)
          if (typeof body.enabled !== 'boolean') {
            throw new AuthError('authBadRequest', 400)
          }
          return await this.#assertionOptions(url, 'password-policy', {
            accountId: account.id, sessionHash, enabled: body.enabled,
          })
        }
        case '/password-policy/verify': return await this.#changePasswordPolicy(request, body, url)
        case '/logout': {
          const { sessionHash } = this.#requireAccount(request)
          this.#sql.exec('DELETE FROM sessions WHERE token_hash = ?', sessionHash)
          return authResponse({ account: null }, 200, sessionCookie('', 0), knownBrowserCookie)
        }
        default: return authResponse({ code: 'authBadRequest' }, 404)
      }
    } catch (error) {
      if (error instanceof AuthError) {
        return authResponse({ code: error.code }, error.status)
      }
      return authResponse({ code: 'authUnavailable' }, 500)
    }
  }
}
