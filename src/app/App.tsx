import { useCallback, useEffect, useState } from 'react'
import { useTranslate } from '../i18n/index.js'
import { hasPendingSettingsWrites, initSettings, useSettings } from '../services/settings.js'
import { reportStorageError } from '../services/storage.js'
import { hasPendingUsageWrites } from '../services/usage.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  hasPendingChatWork,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { ensureApiKey } from '../components/settings/settingsDialogState.js'
import { FundNotice } from '../components/settings/FundPanel.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { Toast } from '../components/base/Toast.js'
import { showToast } from '../components/base/toastState.js'
import { onUploadNotice } from '../services/attachments.js'
import { Button } from '../components/base/Button.js'
import { BrandMark } from '../components/base/BrandMark.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import { useDrafts } from '../services/chat/drafts.js'
import { applyAppUpdate, usePwa } from '../pwa/pwa.js'
import styles from './App.module.css'

const canReload = () =>
  !hasPendingSettingsWrites() && !hasPendingUsageWrites() && !hasPendingChatWork() &&
  useDrafts.getState().drafts.size === 0

const AppStatus = () => {
  const t = useTranslate()
  const online = usePwa((state) => state.online)
  const update = usePwa((state) => state.update)
  return (
    <>
      {!online ? (
        <div className={styles.appStatus} role="status">
          <strong>{t('pwaOffline')}</strong>
          <span>{t('pwaOfflineDescription')}</span>
        </div>
      ) : null}
      {update ? (
        <div className={styles.appStatus}>
          <span role="status">
            {t(update === 'applying' ? 'pwaUpdating' : 'pwaUpdateAvailable')}
          </span>
          <Button
            variant="outlined"
            size="s"
            disabled={update === 'applying'}
            onClick={() => {
              if (canReload()) {
                applyAppUpdate(canReload)
              } else {
                showToast({ key: 'pwaUpdateBusy' })
              }
            }}
          >
            {t('pwaUpdate')}
          </Button>
        </div>
      ) : null}
    </>
  )
}

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const locale = useSettings((state) => state.locale)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const ready = useChatStore((state) => state.ready)
  const initError = useChatStore((state) => state.initError)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  const frameRef = useMobileViewport(isMobile)
  const streaming = useChatStore((state) =>
    state.activeId === null ? false : Object.hasOwn(state.streaming, state.activeId)
  )
  const activeId = useChatStore((state) => state.activeId)
  const [settingsStatus, setSettingsStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const settingsReady = settingsStatus === 'ready'
  const loadingError = settingsStatus === 'error'
    ? 'storageOpenFailed'
    : !ready && initError
      ? 'sessionListLoadFailed'
      : sessionLoadError
        ? 'sessionLoadFailed'
        : null

  usePreventPageScroll(isMobile)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 切换会话时停止朗读
  useEffect(stopReadAloud, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  const initialize = useCallback(async () => {
    setSettingsStatus('loading')
    try {
      await initSettings()
    } catch (error) {
      reportStorageError('open settings storage')(error)
      setSettingsStatus('error')
      return
    }
    setSettingsStatus('ready')
    await initChat()
    // 首次打开先在设置里输入 API Key
    if (navigator.onLine && useChatStore.getState().ready) {
      ensureApiKey()
    }
  }, [])
  useEffect(() => { void initialize() }, [initialize])

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        {settingsReady ? (isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />) : null}
        <main className={styles.main}>
          <AppStatus />
          {settingsReady ? <FundNotice /> : null}
          {saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            {settingsReady && siderCollapsed ? <CollapsedSider /> : null}
            {!settingsReady || !ready || (activeId !== null && !session) ? (
              <div className={styles.loadingView}>
                {settingsReady && isMobile ? <MobileHeader /> : null}
                <div
                  className={styles.loadingState}
                  role="status"
                  aria-live="polite"
                  aria-label={loadingError ? undefined : t('sessionLoading')}
                >
                  {loadingError ? (
                    <>
                      <span>{t(loadingError)}</span>
                      <Button
                        variant="outlined"
                        size="m"
                        onClick={() => {
                          if (!ready) {
                            void initialize()
                          } else if (activeId !== null) {
                            selectSession(activeId)
                          }
                        }}
                      >
                        {t('retry')}
                      </Button>
                    </>
                  ) : (
                    <BrandMark size={56} className={styles.loadingMark} />
                  )}
                </div>
              </div>
            ) : session ? (
              <SessionView
                session={session}
                streaming={streaming}
                siderCollapsed={siderCollapsed}
              />
            ) : (
              <Welcome />
            )}
          </div>
        </main>
        <SearchPanel />
      </div>
      <SettingsDialog />
      <Toast />
    </>
  )
}
