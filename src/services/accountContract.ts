export const ACCOUNT_HEADER = 'X-DeepSleep-Account'
export const SESSION_REQUIRED_HEADER = 'X-DeepSleep-Session-Required'

export type Account = {
  id: string
  username: string
  passwordLoginEnabled: boolean
}

export type AccountErrorCode =
  | 'accountRequired'
  | 'authBadRequest'
  | 'authInvalidAccount'
  | 'authPasswordLength'
  | 'authAccountTaken'
  | 'authInvalidCredentials'
  | 'authChallengeExpired'
  | 'authPasskeyFailed'
  | 'authRateLimited'
  | 'authUnavailable'

export const normalizeUsername = (value: unknown) => {
  if (typeof value !== 'string' || value.length > 64) {
    return null
  }
  const name = value.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9_.-]{2,31}$/.test(name) ? name : null
}

export const validPassword = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 256) {
    return false
  }
  const length = Array.from(value).length
  return length >= 15 && length <= 128
}
