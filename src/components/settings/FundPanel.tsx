import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  formatCny,
  FUND_PRINCIPAL_CNY,
  nextShanghaiMidnight,
  priceUsage,
  type FundSnapshot,
} from '../../services/fund.js'
import { markFundSeen, useSettings } from '../../services/settings.js'
import { loadUsage, useUsageStorage } from '../../services/usage.js'
import { Button } from '../base/Button.js'
import { openSettings } from './settingsDialogState.js'
import styles from './FundPanel.module.css'

const PAGE_SIZE = 30

const useFund = () => {
  const revision = useUsageStorage((state) => state.revision)
  const [now, setNow] = useState(Date.now)
  const [snapshot, setSnapshot] = useState<FundSnapshot | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const delay = Math.max(0, nextShanghaiMidnight(now) - Date.now())
    const timer = setTimeout(() => setNow(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [now])

  useEffect(() => {
    let active = true
    loadUsage()
      .then((records) => {
        if (active) {
          setSnapshot(priceUsage(records, now))
          setFailed(false)
        }
      })
      .catch(() => {
        if (active) {
          setFailed(true)
        }
      })
    return () => {
      active = false
    }
  }, [revision, now])

  return { snapshot, failed }
}

export const FundPanel = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const { snapshot, failed } = useFund()
  const [limit, setLimit] = useState(PAGE_SIZE)
  const format = new Intl.NumberFormat(locale).format

  useEffect(() => {
    if (snapshot) {
      markFundSeen(snapshot.today)
    }
  }, [snapshot])

  return (
    <section className={styles.panel} aria-label={t('fundTitle')}>
      <p className={styles.note}>{t('fundHint')}</p>
      {failed ? (
        <p className={styles.note}>{t('fundLoadFailed')}</p>
      ) : !snapshot ? (
        <p className={styles.note}>{t('fundLoading')}</p>
      ) : (
        <>
          <dl className={styles.overview}>
            <div>
              <dt>{t('fundBalance')}</dt>
              <dd className={snapshot.balanceNano < 0 ? styles.overdrawn : undefined}>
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
              <dd>{formatCny(FUND_PRINCIPAL_CNY * 1_000_000_000, locale)}</dd>
            </div>
          </dl>
          {snapshot.pending > 0 ? (
            <p className={styles.note}>{t('fundPending', { count: snapshot.pending })}</p>
          ) : null}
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
  const { snapshot } = useFund()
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
