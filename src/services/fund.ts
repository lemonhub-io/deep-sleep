import { ACCOUNT_HEADER } from './accountContract.js'
import { getAccount } from './auth.js'
import { FUND_PRINCIPAL_NANO, type FundLedger } from './fundPrice.js'

const isLedger = (value: unknown): value is FundLedger => {
  if (!value || typeof value !== 'object') {
    return false
  }
  const ledger = value as FundLedger
  return typeof ledger.spentNano === 'number'
    && typeof ledger.balanceNano === 'number'
    && typeof ledger.todayNano === 'number'
    && typeof ledger.today === 'string'
    && Array.isArray(ledger.days)
    && Array.isArray(ledger.users)
    && Array.isArray(ledger.bills)
}

/** 读取全体用户的基金账本。未登录时失败。 */
export const loadFundLedger = async (): Promise<FundLedger> => {
  const account = getAccount()
  if (!account) {
    throw new Error('DeepSleep account required')
  }
  const headers = new Headers({ Accept: 'application/json' })
  headers.set(ACCOUNT_HEADER, account.id)
  const response = await fetch('/api/fund', {
    method: 'GET',
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  })
  const body: unknown = await response.json()
  if (!response.ok || !isLedger(body) || body.spentNano > FUND_PRINCIPAL_NANO * 1_000_000) {
    throw new Error('Unable to load the fund')
  }
  return body
}
