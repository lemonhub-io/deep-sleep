import { useEffect, useMemo, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import type { MessageUsage } from '../../services/api/types.js'
import { useChatStore } from '../../services/chat/store.js'
import { useSettings } from '../../services/settings.js'
import {
  clearUsage, flushUsage, loadUsage, useUsageStorage, type UsageRecord,
} from '../../services/usage.js'
import { groupUsage, inputTokens, summarizeUsage, usageCsv } from '../../services/usageStats.js'
import { formatDate } from '../../utils/format.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import { useSettingsDialog } from './settingsDialogState.js'
import styles from './UsagePanel.module.css'

const PAGE_SIZE = 25
const ranges = { '7': 'usage7Days', '30': 'usage30Days', '90': 'usage90Days', all: 'usageAllTime' } as const
const views = { day: 'usageDaily', model: 'usageByModel', chat: 'usageByChat', requests: 'usageRequests' } as const
const actionLabels: Record<UsageRecord['action'], TranslationKey> = {
  send: 'send', edit: 'editMessage', regenerate: 'regenerate', continue: 'continueGenerating', retry: 'retry',
}
const statusLabels: Record<UsageRecord['status'], TranslationKey> = {
  completed: 'usageCompleted', stopped: 'usageStopped', interrupted: 'usageInterrupted',
  failed: 'usageFailed', unconfirmed: 'usageUnconfirmed',
}
type Range = keyof typeof ranges
type View = keyof typeof views

const rangeStart = (range: Range) => {
  if (range === 'all') {
    return 0
  }
  const day = new Date()
  day.setHours(0, 0, 0, 0)
  day.setDate(day.getDate() - Number(range) + 1)
  return day.getTime()
}

const downloadUsage = (records: UsageRecord[]) => {
  const blob = new Blob(['\ufeff', usageCsv(records)], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `DeepSleep-usage-${formatDate(Date.now())}.csv`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export const UsagePanel = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const revision = useUsageStorage((state) => state.revision)
  const saveFailed = useUsageStorage((state) => state.failed)
  const focus = useSettingsDialog((state) => state.usageFocus)
  const sessions = useChatStore((state) => state.sessions)
  const names = useMemo(() => new Map(sessions.map(({ id, title }) => [id, title])), [sessions])
  const [records, setRecords] = useState<UsageRecord[] | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [range, setRange] = useState<Range>(focus ? 'all' : '30')
  const [view, setView] = useState<View>(focus ? 'requests' : 'day')
  const [chat, setChat] = useState('')
  const [model, setModel] = useState('')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [clearing, setClearing] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    let active = true
    let requestId = 0
    const read = async () => {
      const current = ++requestId
      try {
        const result = await loadUsage()
        if (active && current === requestId) {
          setRecords(result)
          setReadFailed(false)
        }
      } catch {
        if (active && current === requestId) {
          setReadFailed(true)
        }
      }
    }
    const reload = () => void read()
    reload()
    window.addEventListener('focus', reload)
    return () => {
      active = false
      window.removeEventListener('focus', reload)
    }
  }, [revision, refresh])

  const models = useMemo(() => [...new Set(records?.map((record) => record.model))].sort(), [records])
  const chats = useMemo(() => [...new Set(records?.map((record) => record.sessionId))]
    .filter((id) => names.has(id)), [records, names])
  const hasArchived = records?.some((record) => !names.has(record.sessionId)) ?? false
  const selected = useMemo(() => {
    const start = rangeStart(range)
    return (records ?? []).filter((record) =>
      record.startedAt >= start &&
      (!focus || (record.sessionId === focus.sessionId && record.messageId === focus.messageId)) &&
      (!model || record.model === model) &&
      (!chat || (chat === 'other' ? !names.has(record.sessionId) : record.sessionId === chat.slice(1)))
    )
  }, [records, range, focus, model, chat, names])
  const totals = useMemo(() => summarizeUsage(selected), [selected])
  const groups = useMemo(() => {
    if (view === 'requests') {
      return []
    }
    const result = groupUsage(selected, (record) => {
      if (view === 'chat') {
        return names.has(record.sessionId) ? ':' + record.sessionId : 'other'
      }
      return view === 'model' ? record.model : formatDate(record.startedAt) ?? ''
    })
    return view === 'day' ? result : result.sort((a, b) => b.totals.total - a.totals.total)
  }, [selected, view, names])
  const format = useMemo(() => new Intl.NumberFormat(locale).format, [locale])
  const percentage = useMemo(() => new Intl.NumberFormat(locale, {
    style: 'percent', maximumFractionDigits: 1,
  }).format, [locale])
  const renderChatName = (id: string) => names.has(id)
    ? names.get(id) || t('untitledChat')
    : t('usageOtherChats')

  const onClear = async () => {
    setClearing(true)
    try {
      await clearUsage()
      setChat('')
      setModel('')
      setConfirmClear(false)
    } catch {
      showToast({ key: 'usageClearFailed', type: 'error' })
    } finally {
      setClearing(false)
    }
  }

  return (
    <section className={styles.panel} aria-label={t('usageTitle')}>
      {focus ? (
        <div className={styles.filters}>
          <strong>{t('usageForReply')}</strong>
          <Button variant="outlined" size="s" onClick={() => {
            useSettingsDialog.setState({ usageFocus: null })
            setRange('30')
            setView('day')
            setLimit(PAGE_SIZE)
          }}>
            {t('usageAllReplies')}
          </Button>
        </div>
      ) : (
        <div className={styles.filters}>
          <Select<Range>
            ariaLabel={t('usagePeriod')}
            value={range}
            options={(Object.keys(ranges) as Range[]).map((value) => ({ value, label: t(ranges[value]) }))}
            onChange={(value) => { setRange(value); setLimit(PAGE_SIZE) }}
          />
          {models.length > 1 ? (
            <Select
              ariaLabel={t('usageModel')}
              value={model}
              options={[{ value: '', label: t('usageAllModels') }, ...models.map((value) => ({ value, label: value }))]}
              onChange={(value) => { setModel(value); setLimit(PAGE_SIZE) }}
            />
          ) : null}
          {chats.length || hasArchived ? (
            <Select
              ariaLabel={t('usageChat')}
              value={chat}
              options={[
                { value: '', label: t('usageAllChats') },
                ...chats.map((id) => ({ value: ':' + id, label: renderChatName(id) })),
                ...(hasArchived ? [{ value: 'other', label: t('usageOtherChats') }] : []),
              ]}
              onChange={(value) => { setChat(value); setLimit(PAGE_SIZE) }}
            />
          ) : null}
        </div>
      )}

      {saveFailed || readFailed ? (
        <div className={styles.notice} role="status">
          <span>{t(saveFailed ? 'usageSaveFailed' : 'usageLoadFailed')}</span>
          <Button variant="outlined" size="s" onClick={() => {
            void flushUsage()
            setRefresh((value) => value + 1)
          }}>{t('retry')}</Button>
        </div>
      ) : null}
      {records === null ? (
        readFailed ? null : <p role="status" className={styles.note}>{t('usageLoading')}</p>
      ) : selected.length === 0 ? (
        focus?.previous ? (
          <>
            <p className={styles.note}>{t('usagePrevious')}</p>
            <TokenDetails usage={focus.previous} outputAvailable format={format} />
          </>
        ) : <p className={styles.note}>{t('usageEmpty')}</p>
      ) : (
        <>
          <dl className={styles.overview}>
            {([
              ['usageTotal', totals.total], ['usageInput', totals.input],
              ['usageOutput', totals.output], ['usageRequests', totals.requests],
            ] as const).map(([label, value]) => (
              <div key={label}>
                <dt>{t(label)}</dt>
                <dd>{totals.reported || label === 'usageRequests' ? format(value) : '—'}</dd>
              </div>
            ))}
          </dl>
          <dl className={styles.details}>
            {([
              ['usageUncached', totals.reported ? format(totals.uncached) : '—'],
              ['usageCacheRead', totals.reported ? format(totals.cacheRead) : '—'],
              ['usageCacheWrite', totals.reported ? format(totals.cacheWrite) : '—'],
              ['usageCacheRate', totals.cacheRate === null ? '—' : percentage(totals.cacheRate)],
              ['usageThinking', totals.thinkingReported ? format(totals.thinking) : '—'],
              ['usageSearches', totals.reported ? format(totals.searches) : '—'],
              ['usageFetches', totals.reported ? format(totals.fetches) : '—'],
              ['usageToolSearch', totals.reported ? format(totals.toolSearches) : '—'],
            ] as const).map(([label, value]) => <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}
          </dl>
          <div className={styles.coverage}>
            <span>{t('usageReportedCount', { count: format(totals.reported) })}</span>
            {totals.provisional ? <span>{t('usageInitialCount', {
              count: format(totals.provisional), tokens: format(totals.provisionalInput),
            })}</span> : null}
            {totals.missing ? <span>{t('usageMissingCount', { count: format(totals.missing) })}</span> : null}
          </div>
          <div className={styles.filters}>
            {!focus ? (
              <Select<View>
                ariaLabel={t('usageBreakdown')}
                value={view}
                options={(Object.keys(views) as View[]).map((value) => ({ value, label: t(views[value]) }))}
                onChange={(value) => { setView(value); setLimit(PAGE_SIZE) }}
              />
            ) : null}
            <Button variant="outlined" size="s" onClick={() => downloadUsage(selected)}>
              {t('usageExportCsv')}
            </Button>
          </div>
          {view === 'requests' ? (
            <div className={styles.requests}>
              {selected.slice(0, limit).map((record) => (
                <RequestRow
                  key={record.id} record={record} locale={locale} format={format}
                  chatName={renderChatName(record.sessionId)}
                />
              ))}
            </div>
          ) : (
            <Breakdown groups={groups} view={view} format={format} chatName={renderChatName} limit={limit} />
          )}
          {(view === 'requests' ? selected.length : groups.length) > limit ? (
            <Button variant="outlined" size="s" className={styles.more} onClick={() => setLimit(limit + PAGE_SIZE)}>
              {t('usageMore')}
            </Button>
          ) : null}
        </>
      )}
      {!focus ? (
        <div className={styles.footer}>
          <p className={styles.note}>{t('usageScopeNote')}</p>
          {records?.length ? (
            <Button variant="dangerOutlined" size="s" onClick={() => setConfirmClear(true)}>
              {t('usageClear')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {confirmClear ? (
        <Modal
          title={t('usageClear')}
          onClose={() => { if (!clearing) { setConfirmClear(false) } }}
          footer={<div className={styles.confirmActions}>
            <Button variant="outlined" size="s" disabled={clearing} onClick={() => setConfirmClear(false)}>
              {t('cancel')}
            </Button>
            <Button variant="danger" size="s" disabled={clearing} onClick={() => void onClear()}>
              {t('usageClear')}
            </Button>
          </div>}
        >
          <p className={styles.note}>{t('usageClearConfirm')}</p>
        </Modal>
      ) : null}
    </section>
  )
}

const Breakdown = ({ groups, view, format, chatName, limit }: {
  groups: ReturnType<typeof groupUsage>
  view: Exclude<View, 'requests'>
  format: (value: number) => string
  chatName: (id: string) => string
  limit: number
}) => {
  const t = useTranslate()
  const maximum = groups.reduce((max, { totals }) => Math.max(max, totals.total), 0)
  return (
    <div className={styles.tableScroll}>
      <table className={styles.table} aria-label={t(views[view])}>
        <thead>
          <tr>
            <th scope="col">{t(view === 'day' ? 'usageDay' : view === 'model' ? 'usageModel' : 'usageChat')}</th>
            <th scope="col">{t('usageInput')}</th>
            <th scope="col">{t('usageOutput')}</th>
            <th scope="col">{t('usageTotal')}</th>
            <th scope="col">{t('usageRequests')}</th>
          </tr>
        </thead>
        <tbody>
          {groups.slice(0, limit).map(({ key, totals }) => (
            <tr key={key}>
              <th scope="row">
                {view === 'chat' ? (key === 'other' ? t('usageOtherChats') : chatName(key.slice(1))) : key}
                {view === 'day' && maximum ? (
                  <div className={styles.bar} aria-hidden="true">
                    <span style={{ width: `${totals.total / maximum * 100}%` }} />
                  </div>
                ) : null}
              </th>
              <td>{totals.reported ? format(totals.input) : '—'}</td>
              <td>{totals.reported ? format(totals.output) : '—'}</td>
              <td>{totals.reported ? format(totals.total) : '—'}</td>
              <td>{format(totals.requests)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const TokenDetails = ({ usage, outputAvailable, format }: {
  usage: MessageUsage
  outputAvailable: boolean
  format: (value: number) => string
}) => {
  const t = useTranslate()
  const details: [TranslationKey, number | undefined][] = [
    ['usageInput', inputTokens(usage)],
    ['usageUncached', usage.input_tokens],
    ['usageCacheRead', usage.cache_read_input_tokens],
    ['usageCacheWrite', usage.cache_creation_input_tokens],
    ['usageOutput', outputAvailable ? usage.output_tokens : undefined],
    ['usageThinking', outputAvailable ? usage.output_tokens_details?.thinking_tokens : undefined],
    ['usageSearches', outputAvailable ? usage.server_tool_use?.web_search_requests : undefined],
    ['usageFetches', outputAvailable ? usage.server_tool_use?.web_fetch_requests : undefined],
    ['usageToolSearch', outputAvailable ? usage.server_tool_use?.tool_search : undefined],
  ]
  return (
    <dl className={styles.details}>
      {details.map(([label, value]) => value === undefined ? null : (
        <div key={label}><dt>{t(label)}</dt><dd>{format(value)}</dd></div>
      ))}
    </dl>
  )
}

const RequestRow = ({ record, locale, format, chatName }: {
  record: UsageRecord
  locale: string
  format: (value: number) => string
  chatName: string
}) => {
  const t = useTranslate()
  const { usage } = record
  const time = new Date(record.startedAt)
  return (
    <details className={styles.request}>
      <summary>
        <span><strong>{record.model}</strong> {t(actionLabels[record.action])}</span>
        <span>{record.finalUsage && usage ? t('usageTokenCount', {
          count: format(inputTokens(usage) + usage.output_tokens),
        }) : t(usage ? 'usageInitial' : 'usageUnavailable')}</span>
        <time dateTime={time.toISOString()}>{time.toLocaleString(locale)}</time>
      </summary>
      <div className={styles.requestBody}>
        <p className={styles.coverage}><span>{chatName}</span><span>{t(statusLabels[record.status])}</span></p>
        {usage ? <TokenDetails usage={usage} outputAvailable={record.finalUsage === true} format={format} /> : null}
      </div>
    </details>
  )
}
