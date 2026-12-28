// af-rsch lightweight PWA Service Worker
// Network-first for navigation; never caches /api/* so SSE, AG-UI, A2A, MCP, and OIDC stay live.
const CACHE_NAME = 'af-rsch-pwa-v2';
const STATIC_ASSETS = [
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept API, auth, or Next.js HMR/streaming endpoints
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/.well-known/')) {
    return;
  }

  // Static icon / manifest assets: cache-first with background refresh
  if (STATIC_ASSETS.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const fetched = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => undefined);
            }
            return res;
          })
          .catch(() => cached);
        return cached || fetched;
      }),
    );
    return;
  }

  // Navigation & app pages: strictly network-first so UI is always fresh
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req));
  }
});
