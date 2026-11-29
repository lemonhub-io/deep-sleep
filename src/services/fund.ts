import type { UsageRecord } from './usage.js'

/** 基金本金，单位元。 */
export const FUND_PRINCIPAL_CNY = 50

/** 单价用纳元/Token 表示，避免把很多次很小的金额加出误差。1 元 = 1e9 纳元。 */
const YUAN = 1_000_000_000
const PRINCIPAL_NANO = FUND_PRINCIPAL_CNY * YUAN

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

/**
 * 北京时间周一至周五 9:00–12:00、14:00–18:00 为高峰。
 * 周末和已列入的国务院放假日全天空闲。
 */
export const isBillingPeak = (time: number): boolean => {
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

/** 一次已结算请求的费用，纳元。没有最终用量时返回 null。 */
export const requestCostNano = (record: UsageRecord): number | null => {
  if (!record.finalUsage || !record.usage) {
    return null
  }
  const { input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens } = record.usage
  const rate = ratesFor(record.model, isBillingPeak(record.startedAt))
  return (
    (input_tokens + cache_creation_input_tokens) * rate.miss +
    cache_read_input_tokens * rate.hit +
    output_tokens * rate.output
  )
}

export type FundDay = {
  day: string
  requests: number
  tokens: number
  nano: number
}

export type FundSnapshot = {
  spentNano: number
  balanceNano: number
  todayNano: number
  today: string
  days: FundDay[]
  priced: number
  pending: number
}

export const priceUsage = (records: readonly UsageRecord[], now = Date.now()): FundSnapshot => {
  const today = shanghaiDay(now)
  const byDay = new Map<string, FundDay>()
  let spentNano = 0
  let priced = 0
  let pending = 0
  for (const record of records) {
    const nano = requestCostNano(record)
    if (nano === null) {
      pending += 1
      continue
    }
    priced += 1
    spentNano += nano
    const day = shanghaiDay(record.startedAt)
    const usage = record.usage
    const tokens = usage
      ? usage.input_tokens +
        usage.cache_creation_input_tokens +
        usage.cache_read_input_tokens +
        usage.output_tokens
      : 0
    const current = byDay.get(day) ?? { day, requests: 0, tokens: 0, nano: 0 }
    current.requests += 1
    current.tokens += tokens
    current.nano += nano
    byDay.set(day, current)
  }
  const days = [...byDay.values()].sort((a, b) => (a.day < b.day ? 1 : -1))
  return {
    spentNano,
    balanceNano: PRINCIPAL_NANO - spentNano,
    todayNano: byDay.get(today)?.nano ?? 0,
    today,
    days,
    priced,
    pending,
  }
}

export const formatCny = (nano: number, locale: string): string => {
  const yuan = nano / YUAN
  const abs = Math.abs(yuan)
  return yuan.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: abs > 0 && abs < 1 ? 4 : 2,
  })
}
