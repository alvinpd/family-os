const SHELL_CACHE = 'family-os-shell-v3';
const SHELL_ASSETS = ['/', '/mobile', '/manifest.webmanifest', '/icon.svg'];
const BYPASS_PATH_PREFIXES = [
  '/api/',
  '/ws',
  '/src/',
  '/@vite/',
  '/@fs/',
  '/@react-refresh',
  '/node_modules/',
];
const CACHE_FIRST_EXACT_PATHS = new Set(['/icon.svg', '/manifest.webmanifest']);

function shouldBypassUrl(url) {
  if (url.origin !== self.location.origin) {
    return true;
  }
  if (BYPASS_PATH_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
    return true;
  }
  if (url.searchParams.has('t') || url.searchParams.has('v')) {
    return true;
  }
  return false;
}

function isCacheFirstAsset(url) {
  return url.pathname.startsWith('/assets/') || CACHE_FIRST_EXACT_PATHS.has(url.pathname);
}

function cacheResponse(event, request, response) {
  if (!response || !response.ok) {
    return;
  }
  const copy = response.clone();
  const writePromise = caches
    .open(SHELL_CACHE)
    .then((cache) => cache.put(request, copy))
    .catch(() => undefined);
  if (typeof event.waitUntil === 'function') {
    event.waitUntil(writePromise);
  }
}

function matchNavigationFallback(request, originalError) {
  return caches
    .match(request)
    .then((cached) => cached || caches.match('/mobile'))
    .then((cached) => cached || caches.match('/'))
    .then((cached) => {
      if (cached) return cached;
      throw originalError;
    });
}

function matchResourceFallback(request, originalError) {
  return caches.match(request).then((cached) => {
    if (cached) return cached;
    throw originalError;
  });
}

function networkFirst(event, request, fallbackFn) {
  return fetch(request)
    .then((res) => {
      cacheResponse(event, request, res);
      return res;
    })
    .catch((err) => fallbackFn(request, err));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS).catch(() => undefined))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Never intercept live API/WS traffic, cross-origin requests, or Vite dev/HMR assets
  if (shouldBypassUrl(url)) {
    return;
  }

  // Network-first for HTML navigation so UI shell updates are never stuck behind stale cache
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(event, request, matchNavigationFallback));
    return;
  }

  // Cache-first only for immutable hashed build assets and static PWA metadata/icons
  if (isCacheFirstAsset(url)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          cacheResponse(event, request, res);
          return res;
        });
      })
    );
    return;
  }

  // Network-first for all other non-hashed same-origin resources
  event.respondWith(networkFirst(event, request, matchResourceFallback));
});
