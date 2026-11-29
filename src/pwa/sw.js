/* global revision, files, caches */
const scope = new URL(self.registration.scope)
const shell = scope.href
const indexPath = `${scope.pathname}index.html`
const staticPath = `${scope.pathname}static/`
const assetUrls = new Set(files.map((file) => new URL(file, scope).href))
const cachePrefix = `deepsleep-pwa:${scope.pathname}:`
const cacheName = cachePrefix + revision

const previousCaches = async () =>
  (await caches.keys()).filter((name) => name.startsWith(cachePrefix) && name !== cacheName)

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName)
    await cache.addAll([...assetUrls].map((url) => new Request(url, { cache: 'reload' })))
  })())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // 上一版本的散列资源仍可供尚未刷新的其他标签页加载。
    const olderCaches = (await previousCaches()).slice(0, -1)
    await Promise.all(olderCaches.map((name) => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting())
  }
})

const serveAsset = async (request, url) => {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(url.href)
  if (cached) {
    return cached
  }
  if (url.pathname.startsWith(staticPath)) {
    const [previous] = (await previousCaches()).slice(-1)
    if (previous) {
      const asset = await (await caches.open(previous)).match(url.href)
      if (asset) {
        return asset
      }
    }
  }
  return fetch(request)
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') {
    return
  }
  const url = new URL(request.url)
  if (url.origin !== scope.origin) {
    return
  }
  // HTML 与异步资源一起更新，离线和更新等待期间都使用同一版本。
  if (request.mode === 'navigate' && (url.pathname === scope.pathname || url.pathname === indexPath)) {
    event.respondWith(serveAsset(request, scope))
  } else if (url.href !== shell && (assetUrls.has(url.href) || url.pathname.startsWith(staticPath))) {
    event.respondWith(serveAsset(request, url))
  }
})
