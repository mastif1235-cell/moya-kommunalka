const CACHE_PREFIX = 'moya-kommunalka-';
const CACHE_NAME = CACHE_PREFIX + 'v10';
const home = new URL('./', self.location.href).href;
const index = new URL('index.html', home).href;
const assets = [
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
].map(path => new URL(path, home).href);

function isShell(url) {
  const path = url.origin + url.pathname;
  return path === home || path === index;
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll([home, index, ...assets].map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

async function clearObsoleteCaches() {
  const keys = await caches.keys();
  await Promise.all(keys
    .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
    .map(key => caches.delete(key)));
}

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await clearObsoleteCaches();
    await self.clients.claim();
  })());
});

async function navigateShell(request) {
  // An older worker may finish a late, non-awaited cache write during handoff.
  // Reclaim only this app's old caches, including on the next offline launch.
  try { await caches.delete(CACHE_PREFIX + 'v7'); } catch (_) {}
  try {
    const response = await fetch(request);
    if (response.ok && isShell(new URL(response.url || request.url)) &&
        (response.headers.get('content-type') || '').toLowerCase().includes('text/html')) {
      // Keep the worker alive for the write. Full CacheStorage must not break an online launch.
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(index, response.clone());
      } catch (_) {}
    }
    if (response.status < 500) return response;
    const cache = await caches.open(CACHE_NAME);
    return (await cache.match(index)) || response;
  } catch (_) {
    const cache = await caches.open(CACHE_NAME);
    return (await cache.match(index)) || Response.error();
  }
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate' && isShell(url)) {
    event.respondWith(navigateShell(request));
  } else if (assets.includes(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      return (await cache.match(request)) || fetch(request);
    })());
  }
  // Passthrough for all other requests: versions (including query nonces),
  // JSON, and unrelated navigations must never receive the app's HTML.
});
