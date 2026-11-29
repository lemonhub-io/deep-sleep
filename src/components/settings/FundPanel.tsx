import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { loadFundLedger } from '../../services/fund.js'
import {
  formatCny,
  FUND_PRINCIPAL_NANO,
  nextShanghaiMidnight,
  type FundLedger,
} from '../../services/fundPrice.js'
import { markFundSeen, useSettings } from '../../services/settings.js'
import { Button } from '../base/Button.js'
import { openSettings } from './settingsDialogState.js'
import styles from './FundPanel.module.css'

const PAGE_SIZE = 30
const LIVE_MS = 3000

const useFund = (live: boolean) => {
  const [now, setNow] = useState(Date.now)
  const [snapshot, setSnapshot] = useState<FundLedger | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const delay = Math.max(1000, nextShanghaiMidnight(now) - Date.now())
    const timer = setTimeout(() => setNow(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [now])

  useEffect(() => {
    let active = true
    let sawLedger = false
    const read = () => {
      loadFundLedger()
        .then((ledger) => {
          if (active) {
            sawLedger = true
            setSnapshot(ledger)
            setFailed(false)
          }
        })
        .catch(() => {
          if (active && !sawLedger) {
            setFailed(true)
          }
        })
    }
    read()
    if (!live) {
      return () => {
        active = false
      }
    }
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        read()
      }
    }, LIVE_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        read()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [live, now])

  return { snapshot, failed }
}

const Totals = ({ snapshot, locale }: { snapshot: FundLedger; locale: string }) => {
  const t = useTranslate()
  return (
    <>
      <dl className={styles.overview}>
        <div>
          <dt>{t('fundBalance')}</dt>
          <dd className={snapshot.balanceNano <= 0 ? styles.overdrawn : undefined}>
            {formatCny(snapshot.balanceNano, locale)}
          </dd>
        </div>
        <div>
          <dt>{t('fundSpent')}</dt>
          <dd>{formatCny(snapshot.spentNano, locale)}</dd>
        </div>
        <div>
          <dt>{t('fundToday')}</dt>
          <dd>{formatCny(snapshot.todayNano, locale)}</dd>
        </div>
        <div>
          <dt>{t('fundPrincipal')}</dt>
          <dd>{formatCny(FUND_PRINCIPAL_NANO, locale)}</dd>
        </div>
      </dl>
      {snapshot.balanceNano <= 0 ? <p className={styles.note}>{t('fundStopped')}</p> : null}
    </>
  )
}

export const FundPanel = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const { snapshot, failed } = useFund(true)
  const [page, setPage] = useState<'fund' | 'billing'>('fund')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const format = new Intl.NumberFormat(locale).format
  const clock = new Intl.DateTimeFormat(locale, {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })

  useEffect(() => {
    if (snapshot) {
      markFundSeen(snapshot.today)
    }
  }, [snapshot])

  return (
    <section className={styles.panel} aria-label={t(page === 'billing' ? 'fundBilling' : 'fundTitle')}>
      <div className={styles.toolbar}>
        <p className={styles.note}>{t('fundHint')}</p>
        <Button
          variant="outlined"
          size="s"
          onClick={() => setPage(page === 'billing' ? 'fund' : 'billing')}
        >
          {t(page === 'billing' ? 'fundBack' : 'fundBilling')}
        </Button>
      </div>
      {failed ? (
        <p className={styles.note}>{t('fundLoadFailed')}</p>
      ) : !snapshot ? (
        <p className={styles.note}>{t('fundLoading')}</p>
      ) : page === 'billing' ? (
        <>
          <Totals snapshot={snapshot} locale={locale} />
          <h3 className={styles.liveTitle}>{t('fundBilling')}</h3>
          {snapshot.users.length === 0 ? (
            <p className={styles.note}>{t('fundNoUsers')}</p>
          ) : (
            <div className={styles.days}>
              {snapshot.users.map((user) => (
                <div key={user.username} className={styles.day}>
                  <span>{user.username}</span>
                  <span>{t('fundDayUsage', { requests: format(user.requests), tokens: format(user.tokens) })}</span>
                  <strong>{formatCny(user.costNano, locale)}</strong>
                </div>
              ))}
            </div>
          )}
          <h3 className={styles.liveTitle}>{t('fundLive')}</h3>
          {snapshot.bills.length === 0 ? (
            <p className={styles.note}>{t('fundEmpty')}</p>
          ) : (
            <div className={styles.days}>
              {snapshot.bills.map((bill, index) => (
                <div key={`${bill.startedAt}-${index}`} className={styles.day}>
                  <span>{bill.username}</span>
                  <span>
                    {clock.format(bill.startedAt)} {bill.model} {t('fundDayUsage', { requests: 1, tokens: format(bill.tokens) })}
                  </span>
                  <strong>{formatCny(bill.costNano, locale)}</strong>
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <Totals snapshot={snapshot} locale={locale} />
          {snapshot.days.length === 0 ? (
            <p className={styles.note}>{t('fundEmpty')}</p>
          ) : (
            <div className={styles.days}>
              {snapshot.days.slice(0, limit).map((day) => (
                <div key={day.day} className={styles.day}>
                  <span>{day.day}</span>
                  <span>{t('fundDayUsage', { requests: format(day.requests), tokens: format(day.tokens) })}</span>
                  <strong>{formatCny(day.nano, locale)}</strong>
                </div>
              ))}
              {snapshot.days.length > limit ? (
                <Button variant="outlined" size="s" onClick={() => setLimit((value) => value + PAGE_SIZE)}>
                  {t('usageMore')}
                </Button>
              ) : null}
            </div>
          )}
        </>
      )}
    </section>
  )
}

/** 每个北京时间日自动出现一次。出现后当天不再重复，基金页仍可随时打开。 */
export const FundNotice = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const seen = useSettings((state) => state.fundSeenDay)
  const { snapshot } = useFund(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (snapshot && seen !== snapshot.today) {
      setOpen(true)
      markFundSeen(snapshot.today)
    }
  }, [snapshot, seen])

  if (!open || !snapshot) {
    return null
  }

  const dismiss = () => {
    markFundSeen(snapshot.today)
    setOpen(false)
  }

  return (
    <div className={styles.notice} role="status">
      <span>{t('fundNoticeBalance', { balance: formatCny(snapshot.balanceNano, locale) })}</span>
      <span>{t('fundNoticeToday', { spent: formatCny(snapshot.todayNano, locale) })}</span>
      <Button
        variant="outlined"
        size="s"
        onClick={() => {
          dismiss()
          openSettings('fund')
        }}
      >
        {t('fundView')}
      </Button>
      <Button variant="outlined" size="s" onClick={dismiss}>
        {t('fundDismiss')}
      </Button>
    </div>
  )
}
