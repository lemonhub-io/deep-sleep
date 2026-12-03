/** 基金本金，单位元。全体用户共用这一笔。 */
export const FUND_PRINCIPAL_CNY = 50

/** 1 元 = 1e9 纳元，用来把很多次很小的金额加准。 */
export const YUAN_NANO = 1_000_000_000
export const FUND_PRINCIPAL_NANO = FUND_PRINCIPAL_CNY * YUAN_NANO

/** 刊例价，纳元/Token。来源：DeepSeek 模型与价格，百万 Token 人民币价 × 1000。 */
const RATES = {
  flash: {
    off: { hit: 20, miss: 1_000, output: 4_000 },
    peak: { hit: 40, miss: 2_000, output: 8_000 },
  },
  pro: {
    off: { hit: 150, miss: 4_500, output: 13_500 },
    peak: { hit: 300, miss: 9_000, output: 27_000 },
  },
} as const

/**
 * 国务院办公厅放假安排。放假期间全天空闲计价。
 * 2026：国办发明电〔2025〕7号。2027：国办发明电〔2026〕10号。
 * 调休上班日落在周末，本来就是空闲时段。
 */
const HOLIDAY_RANGES = [
  ['2026-01-01', '2026-01-03'],
  ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'],
  ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'],
  ['2026-09-25', '2026-09-27'],
  ['2026-10-01', '2026-10-07'],
  ['2027-01-01', '2027-01-03'],
  ['2027-02-05', '2027-02-13'],
  ['2027-04-03', '2027-04-05'],
  ['2027-05-01', '2027-05-05'],
  ['2027-06-09', '2027-06-09'],
  ['2027-09-15', '2027-09-15'],
  ['2027-10-01', '2027-10-07'],
] as const

const holidayDays = new Set<string>()
for (const [start, end] of HOLIDAY_RANGES) {
  const [startYear, startMonth, startDay] = start.split('-').map(Number)
  const cursor = new Date(Date.UTC(startYear, startMonth - 1, startDay))
  const [endYear, endMonth, endDay] = end.split('-').map(Number)
  const last = Date.UTC(endYear, endMonth - 1, endDay)
  while (cursor.getTime() <= last) {
    const month = String(cursor.getUTCMonth() + 1).padStart(2, '0')
    const day = String(cursor.getUTCDate()).padStart(2, '0')
    holidayDays.add(`${cursor.getUTCFullYear()}-${month}-${day}`)
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
}

const shanghaiParts = (time: number) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: 'numeric',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(new Date(time))
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? ''
  return {
    day: `${read('year')}-${read('month')}-${read('day')}`,
    hour: Number(read('hour')),
    weekday: read('weekday'),
  }
}

/** 北京时间日期，YYYY-MM-DD。 */
export const shanghaiDay = (time = Date.now()): string => shanghaiParts(time).day

/** 下一个北京时间零点。 */
export const nextShanghaiMidnight = (time = Date.now()): number => {
  const shifted = time + 8 * 3_600_000
  return (Math.floor(shifted / 86_400_000) + 1) * 86_400_000 - 8 * 3_600_000
}

/** 北京时间周一至周五 9:00–12:00、14:00–18:00 为高峰。周末和已列入的放假日全天空闲。 */
const isBillingPeak = (time: number): boolean => {
  const { day, hour, weekday } = shanghaiParts(time)
  if (holidayDays.has(day) || weekday === 'Sat' || weekday === 'Sun') {
    return false
  }
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)
}

const ratesFor = (model: string, peak: boolean) => {
  const table = model.includes('pro') ? RATES.pro : RATES.flash
  return peak ? table.peak : table.off
}

export type TokenQuote = {
  peak: boolean
  /** 未命中 + 缓存写入，按未命中单价 */
  missTokens: number
  missNano: number
  /** 元 / 百万 Token */
  missPerMillion: number
  hitTokens: number
  hitNano: number
  hitPerMillion: number
  outputTokens: number
  outputNano: number
  outputPerMillion: number
  totalNano: number
}

const yuanPerMillion = (nanoPerToken: number) => (nanoPerToken * 1_000_000) / YUAN_NANO

/** 一次请求的刊例价拆分。缓存写入并进未命中，思考 Token 已含在输出里。 */
export const quoteUsage = (
  model: string,
  startedAt: number,
  inputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
): TokenQuote => {
  const peak = isBillingPeak(startedAt)
  const rate = ratesFor(model, peak)
  const missTokens = inputTokens + cacheCreationTokens
  const missNano = missTokens * rate.miss
  const hitNano = cacheReadTokens * rate.hit
  const outputNano = outputTokens * rate.output
  return {
    peak,
    missTokens,
    missNano,
    missPerMillion: yuanPerMillion(rate.miss),
    hitTokens: cacheReadTokens,
    hitNano,
    hitPerMillion: yuanPerMillion(rate.hit),
    outputTokens,
    outputNano,
    outputPerMillion: yuanPerMillion(rate.output),
    totalNano: missNano + hitNano + outputNano,
  }
}

/** 一次请求的费用，纳元。缓存写入按未命中计价，思考 Token 已含在输出里。 */
export const tokenCostNano = (
  model: string,
  startedAt: number,
  inputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
): number => {
  const rate = ratesFor(model, isBillingPeak(startedAt))
  return (
    (inputTokens + cacheCreationTokens) * rate.miss +
    cacheReadTokens * rate.hit +
    outputTokens * rate.output
  )
}

export type FundDay = { day: string; requests: number; tokens: number; nano: number }
export type FundUser = { username: string; requests: number; tokens: number; costNano: number; updatedAt: number }
export type FundBill = { username: string; model: string; startedAt: number; tokens: number; costNano: number }

/** Worker 上的全体账本。 */
export type FundLedger = {
  spentNano: number
  balanceNano: number
  todayNano: number
  today: string
  days: FundDay[]
  users: FundUser[]
  bills: FundBill[]
}

const CNY_DIGITS = 4
const YUAN = BigInt(YUAN_NANO)
const FRAC_UNIT = 100_000n

/** 固定 4 位小数。余额接近 50 元时，两位小数会把一次对话的扣减四舍五入掉。 */
export const formatCny = (nano: number, locale: string): string => {
  if (!Number.isFinite(nano)) {
    return ''
  }
  const value = BigInt(Math.trunc(nano))
  const negative = value < 0n
  let whole = (negative ? -value : value) / YUAN
  let frac = (((negative ? -value : value) % YUAN) + FRAC_UNIT / 2n) / FRAC_UNIT
  if (frac >= 10n ** BigInt(CNY_DIGITS)) {
    whole += 1n
    frac = 0n
  }
  const text = `${whole.toLocaleString(locale)}.${frac.toString().padStart(CNY_DIGITS, '0')}`
  return negative && (whole !== 0n || frac !== 0n) ? `-${text}` : text
}
