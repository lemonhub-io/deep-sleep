import { create } from 'zustand'

type InstallPrompt = Event & { prompt(): Promise<unknown> }
type InstallMethod = 'prompt' | 'ios'
type UpdateStatus = 'available' | 'applying' | 'ready'

export const usePwa = create<{
  online: boolean
  install: InstallMethod | null
  update: UpdateStatus | null
}>(() => ({ online: navigator.onLine, install: null, update: null }))

let installPrompt: InstallPrompt | null = null
let registration: ServiceWorkerRegistration | undefined
let reloadWhenReady: (() => boolean) | undefined

export const installApp = async () => {
  const prompt = installPrompt
  installPrompt = null
  usePwa.setState({ install: null })
  await prompt?.prompt().catch(() => {})
}

export const applyAppUpdate = (canReload: () => boolean) => {
  if (usePwa.getState().update === 'ready') {
    window.location.reload()
  } else if (registration?.waiting) {
    reloadWhenReady = canReload
    usePwa.setState({ update: 'applying' })
    registration.waiting.postMessage('SKIP_WAITING')
  }
}

const watchUpdates = (serviceWorker: ServiceWorkerContainer, entry: URL) => {
  let controller = serviceWorker.controller

  serviceWorker.addEventListener('controllerchange', () => {
    const current = serviceWorker.controller
    const updated = current && current !== controller && (controller || reloadWhenReady)
    controller = current
    if (updated) {
      const canReload = reloadWhenReady
      reloadWhenReady = undefined
      if (canReload?.()) {
        window.location.reload()
      } else {
        usePwa.setState({ update: 'ready' })
      }
    }
  })

  void serviceWorker.register(entry, { updateViaCache: 'none' }).then((registered) => {
    registration = registered
    const notifyWaiting = () => {
      if (registered.active && registered.waiting) {
        usePwa.setState({ update: 'available' })
      }
    }
    const observeInstall = () => {
      registered.installing?.addEventListener('statechange', notifyWaiting)
    }
    registered.addEventListener('updatefound', observeInstall)
    observeInstall()
    notifyWaiting()

    let checkedAt = Date.now()
    const checkForUpdate = () => {
      const now = Date.now()
      if (navigator.onLine && !document.hidden && now - checkedAt >= 15 * 60_000) {
        checkedAt = now
        void registered.update().catch(() => {})
      }
    }
    document.addEventListener('visibilitychange', checkForUpdate)
    window.addEventListener('online', checkForUpdate)
  }).catch(() => {})
}

export const setupPwa = () => {
  const syncOnline = () => usePwa.setState({ online: navigator.onLine })
  window.addEventListener('online', syncOnline)
  window.addEventListener('offline', syncOnline)
  syncOnline()

  if (
    process.env.NODE_ENV !== 'production' ||
    !window.isSecureContext ||
    !['http:', 'https:'].includes(window.location.protocol)
  ) {
    return
  }

  const standalone = window.matchMedia('(display-mode: standalone)')
  const isStandalone = () =>
    standalone.matches || (navigator as Navigator & { standalone?: boolean }).standalone === true
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)
  if (ios && !isStandalone()) {
    usePwa.setState({ install: 'ios' })
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    if (!isStandalone() && 'prompt' in event && typeof event.prompt === 'function') {
      event.preventDefault()
      installPrompt = event as InstallPrompt
      usePwa.setState({ install: 'prompt' })
    }
  })
  const hideInstall = () => {
    installPrompt = null
    usePwa.setState({ install: null })
  }
  window.addEventListener('appinstalled', hideInstall)
  standalone.addEventListener('change', () => {
    if (isStandalone()) {
      hideInstall()
    }
  })

  const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')
  if (manifest && 'serviceWorker' in navigator) {
    watchUpdates(navigator.serviceWorker, new URL('./sw.js', manifest.href))
  }
}
