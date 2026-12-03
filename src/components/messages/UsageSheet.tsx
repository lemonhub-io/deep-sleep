import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import type { MessageUsage } from '../../services/api/types.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import { quoteUsage, YUAN_NANO, type TokenQuote } from '../../services/fundPrice.js'
import { useSettings } from '../../services/settings.js'
import { loadUsage, type UsageRecord } from '../../services/usage.js'
import styles from './UsageSheet.module.css'

/** deepseek-flash 与 pro 的上下文长度 */
const CONTEXT_TOKENS = 1_000_000

const formatYuan = (nano: number) => {
  const abs = Math.abs(Math.trunc(nano))
  const whole = Math.trunc(abs / YUAN_NANO)
  const frac = String(abs % YUAN_NANO).padStart(9, '0').slice(0, 5).replace(/0+$/, '')
  const text = frac ? `${whole}.${frac}` : String(whole)
  return nano < 0 ? `-${text}` : text
}

const formatRate = (yuan: number) => yuan.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')

const contextTokens = (usage: MessageUsage) =>
  usage.input_tokens +
  usage.cache_creation_input_tokens +
  usage.cache_read_input_tokens +
  usage.output_tokens

const quoteRecord = (model: string, startedAt: number, usage: MessageUsage) =>
  quoteUsage(
    model,
    startedAt,
    usage.input_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens,
    usage.output_tokens,
  )

const sumQuotes = (quotes: TokenQuote[]): TokenQuote => {
  const last = quotes[quotes.length - 1]
  return quotes.reduce(
    (total, quote) => ({
      peak: last.peak,
      missTokens: total.missTokens + quote.missTokens,
      missNano: total.missNano + quote.missNano,
      missPerMillion: last.missPerMillion,
      hitTokens: total.hitTokens + quote.hitTokens,
      hitNano: total.hitNano + quote.hitNano,
      hitPerMillion: last.hitPerMillion,
      outputTokens: total.outputTokens + quote.outputTokens,
      outputNano: total.outputNano + quote.outputNano,
      outputPerMillion: last.outputPerMillion,
      totalNano: total.totalNano + quote.totalNano,
    }),
    {
      ...last,
      missTokens: 0,
      missNano: 0,
      hitTokens: 0,
      hitNano: 0,
      outputTokens: 0,
      outputNano: 0,
      totalNano: 0,
    },
  )
}

/** 本轮额度：刊例价估算，公共接口标为免费。点遮罩或按 Esc 关闭 */
export const UsageSheet = ({
  sessionId,
  message,
  onClose,
}: {
  sessionId: string
  message: AssistantMessage
  onClose: () => void
}) => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const publicApi = useSettings((state) => state.apiSource !== 'key')
  const [records, setRecords] = useState<UsageRecord[] | null>(null)
  const count = useMemo(() => new Intl.NumberFormat(locale).format, [locale])
  const percent = useMemo(
    () => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format,
    [locale],
  )

  useEffect(() => {
    let active = true
    loadUsage()
      .then((loaded) => {
        if (active) {
          setRecords(
            loaded.filter(
              (record) =>
                record.sessionId === sessionId && record.messageId === message.id && record.usage,
            ),
          )
        }
      })
      .catch(() => {
        if (active) {
          setRecords([])
        }
      })
    return () => {
      active = false
    }
  }, [sessionId, message.id])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const quotes = useMemo(() => {
    const saved = (records ?? [])
      .filter((record): record is UsageRecord & { usage: MessageUsage } => record.usage !== undefined)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((record) => quoteRecord(record.model, record.startedAt, record.usage))
    if (saved.length > 0) {
      return saved
    }
    return message.usage
      ? [quoteRecord(message.model ?? 'deepseek-flash', message.createdAt, message.usage)]
      : []
  }, [records, message])

  const quote = quotes.length > 0 ? sumQuotes(quotes) : null
  // loadUsage 按 startedAt 倒序，续写后最后一条是最早的请求
  const latest =
    (records ?? []).reduce<UsageRecord | null>(
      (best, record) => (!best || record.startedAt > best.startedAt ? record : best),
      null,
    )?.usage ?? message.usage
  const used = latest ? contextTokens(latest) : 0
  const ratio = Math.min(1, used / CONTEXT_TOKENS)
  const ring = 2 * Math.PI * 7

  const blocks = quote
    ? [
        quote.missTokens > 0 || quote.hitTokens === 0
          ? {
              name: t('usageSheetInput'),
              detail: t('usageCacheMiss'),
              rate: quote.missPerMillion,
              tokens: quote.missTokens,
              nano: quote.missNano,
            }
          : null,
        quote.hitTokens > 0
          ? {
              name: t('usageSheetInput'),
              detail: t('usageCacheHit'),
              rate: quote.hitPerMillion,
              tokens: quote.hitTokens,
              nano: quote.hitNano,
            }
          : null,
        {
          name: t('usageSheetOutput'),
          detail: '',
          rate: quote.outputPerMillion,
          tokens: quote.outputTokens,
          nano: quote.outputNano,
        },
      ].filter((block) => block !== null)
    : []

  return createPortal(
    <div
      className={styles.overlay}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className={styles.sheet} role="dialog" aria-modal="true" aria-label={t('usageRoundTitle')}>
        <div className={styles.handle} />
        <div className={styles.head}>
          <span className={styles.mark} aria-hidden="true">
            <BillIcon />
          </span>
          <span className={styles.title}>{t('usageRoundTitle')}</span>
          {publicApi ? <span className={styles.badge}>{t('usageFree')}</span> : null}
          <span className={styles.total}>{t('usageYuan', { amount: formatYuan(quote?.totalNano ?? 0) })}</span>
        </div>
        <p className={styles.note}>{t(quote?.peak ? 'usagePeak' : 'usageOffPeak')}</p>
        <div className={styles.card}>
          {blocks.map((block) => (
            <div className={styles.block} key={`${block.name}-${block.detail}`}>
              <div className={styles.line}>
                <span className={styles.name}>{block.name}</span>
                <span className={styles.label}>{t('usageUnitPrice')}</span>
                <span className={styles.value}>{t('usagePerMillion', { price: formatRate(block.rate) })}</span>
              </div>
              <div className={styles.line}>
                <span className={styles.detail}>{block.detail}</span>
                <span className={styles.label}>{t('usageQuantity')}</span>
                <span className={styles.value}>{t('usageSheetTokens', { count: count(block.tokens) })}</span>
              </div>
              <div className={styles.line}>
                <span />
                <span className={styles.label}>{t('usageAmount')}</span>
                <span className={styles.value}>{t('usageYuan', { amount: formatYuan(block.nano) })}</span>
              </div>
            </div>
          ))}
        </div>
        <div className={styles.context}>
          <svg className={styles.ring} width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="1.6" opacity="0.35" />
            <circle
              cx="9"
              cy="9"
              r="7"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeDasharray={`${ring * ratio} ${ring}`}
              transform="rotate(-90 9 9)"
            />
          </svg>
          <span>{t('usageContext', { percent: percent(ratio) })}</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}

const BillIcon = () => (
  <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
    <circle cx="9" cy="9" r="7.2" stroke="currentColor" strokeWidth="1.5" />
    <path d="M9 5.2v7.6M6.7 7.1h3.4a1.4 1.4 0 0 1 0 2.8H7.8a1.4 1.4 0 0 0 0 2.8H11.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
