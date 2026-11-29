import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import { create } from 'zustand'
import { ACCOUNT_HEADER, type Account, type AccountErrorCode } from './accountContract.js'

type AuthState = { account: Account | null; returning: boolean; status: 'checking' | 'ready' | 'error' }
export const useAccount = create<AuthState>(() => ({ account: null, returning: false, status: 'checking' }))
export const getAccount = () => useAccount.getState().account

export class AccountError extends Error {
  readonly code: AccountErrorCode | 'authPasskeyUnsupported'
  constructor(code: AccountErrorCode | 'authPasskeyUnsupported') {
    super(code)
    this.code = code
  }
}

type Ceremony<T> = { ceremonyId: string; options: T }
type Session = { account: Account | null; returning: boolean }
type SignedIn = { account: Account }

let generation = 0
let channel: BroadcastChannel | undefined

const request = async <T>(path: string, body?: Record<string, unknown>): Promise<T> => {
  const account = getAccount()
  const headers = new Headers({ Accept: 'application/json' })
  if (account) {
    headers.set(ACCOUNT_HEADER, account.id)
  }
  if (body) {
    headers.set('Content-Type', 'application/json')
  }
  try {
    const response = await fetch('/api/auth' + path, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    })
    const result = await response.json()
    if (!response.ok) {
      if (result?.code === 'accountRequired') {
        void refreshAccount()
      }
      throw new AccountError(result?.code ?? 'authUnavailable')
    }
    return result as T
  } catch (error) {
    if (error instanceof AccountError) {
      throw error
    }
    throw new AccountError('authUnavailable')
  }
}

const applyAccount = (account: Account | null, announce = false, returning = account !== null) => {
  generation++
  if (announce) {
    channel?.postMessage('changed')
  }
  const current = getAccount()
  if (current && current.id !== account?.id) {
    // 应用状态与 OPFS 命名空间都绑定本页登录的账号。
    window.location.reload()
    return
  }
  useAccount.setState({ account, returning, status: 'ready' })
}

export const refreshAccount = async () => {
  const check = ++generation
  try {
    const { account, returning } = await request<Session>('/session')
    if (check === generation) {
      applyAccount(account, false, returning)
    }
  } catch {
    if (check === generation && !getAccount()) {
      useAccount.setState({ status: 'error' })
    }
  }
}

export const watchAccount = () => {
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('deepsleep-account')
    channel.addEventListener('message', () => { void refreshAccount() })
  }
  const refreshOnFocus = () => { void refreshAccount() }
  window.addEventListener('focus', refreshOnFocus)
  window.addEventListener('online', refreshOnFocus)
  void refreshAccount()
  return () => {
    window.removeEventListener('focus', refreshOnFocus)
    window.removeEventListener('online', refreshOnFocus)
    channel?.close()
    channel = undefined
  }
}

const requireWebAuthn = () => {
  if (!window.isSecureContext || !browserSupportsWebAuthn()) {
    throw new AccountError('authPasskeyUnsupported')
  }
}

export const createAccount = async (username: string, password: string) => {
  requireWebAuthn()
  const { ceremonyId, options } = await request<Ceremony<PublicKeyCredentialCreationOptionsJSON>>(
    '/register/options', { username }
  )
  const credential = await startRegistration({ optionsJSON: options }).catch(() => {
    throw new AccountError('authPasskeyFailed')
  })
  const { account } = await request<SignedIn>('/register/verify', { ceremonyId, credential, password })
  applyAccount(account, true)
}

const assertPasskey = async (path: '/passkey' | '/password-policy', body: Record<string, unknown>) => {
  requireWebAuthn()
  const { ceremonyId, options } = await request<Ceremony<PublicKeyCredentialRequestOptionsJSON>>(
    path + '/options', body
  )
  const credential = await startAuthentication({ optionsJSON: options }).catch(() => {
    throw new AccountError('authPasskeyFailed')
  })
  const { account } = await request<SignedIn>(path + '/verify', { ceremonyId, credential })
  applyAccount(account, true)
}

export const loginWithPasskey = () => assertPasskey('/passkey', {})

export const loginWithPassword = async (username: string, password: string) => {
  const { account } = await request<SignedIn>('/password/login', { username, password })
  applyAccount(account, true)
}

export const setPasswordLogin = (enabled: boolean) => assertPasskey('/password-policy', { enabled })

export const logout = async () => {
  await request<{ account: null }>('/logout', {})
  applyAccount(null, true, true)
}
