/* OptiLink Air-Gapped Service Worker (Cache-First, Zero-Network Boot) */
const CACHE_NAME = 'optilink-airgap-v1';

const CORE_SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.svg',
  '/apple-touch-icon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/libs/zxing_reader.wasm',
  '/asset-manifest.json',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      for (const url of CORE_SHELL_ASSETS) {
        try {
          const response = await fetch(url, { cache: 'reload' });
          if (response.ok) {
            await cache.put(url, response.clone());
          }
        } catch {
          // Ignore individual failures during background install; explicit "Load Offline" reports full progress.
        }
      }
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

/**
 * Strict Cache-First strategy for 100% Air-Gapped / Airplane Mode reliability.
 * Any same-origin request checks Cache Storage first and returns immediately
 * with zero network traffic. If uncached and online, it fetches and stores it.
 */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      // 1. Exact cache hit (Cache-First: zero network requests in Airplane Mode)
      const cached = await cache.match(request, { ignoreSearch: false });
      if (cached) {
        return cached;
      }

      // Also match without query string for versioned/vite dev resources if offline
      const cachedNoSearch = await cache.match(request, { ignoreSearch: true });
      if (cachedNoSearch && !navigator.onLine) {
        return cachedNoSearch;
      }

      // 2. Navigation fallback to cached shell when offline
      if (request.mode === 'navigate') {
        try {
          const networkResponse = await fetch(request);
          if (networkResponse && networkResponse.ok) {
            cache.put('/', networkResponse.clone());
            cache.put('/index.html', networkResponse.clone());
          }
          return networkResponse;
        } catch {
          const fallback =
            (await cache.match('/index.html')) || (await cache.match('/'));
          if (fallback) return fallback;
        }
      }

      // 3. Fallback to network and populate cache on the fly
      try {
        const networkResponse = await fetch(request);
        if (
          networkResponse &&
          networkResponse.ok &&
          (networkResponse.type === 'basic' || networkResponse.type === 'cors')
        ) {
          cache.put(request, networkResponse.clone());
        }
        return networkResponse;
      } catch {
        if (cachedNoSearch) return cachedNoSearch;
        return new Response('Offline asset unavailable in cache.', {
          status: 503,
          statusText: 'Offline',
          headers: { 'Content-Type': 'text/plain' },
        });
      }
    })()
  );
});

/**
 * Message API for the one-click "Load Offline" button:
 * - CACHE_ALL_ASSETS: explicitly downloads & stores every app asset with live progress events
 * - GET_CACHE_STATUS: inspects Cache Storage and reports exact cached asset list + byte size
 * - CLEAR_CACHE: purges Cache Storage
 */
self.addEventListener('message', (event) => {
  const { type, assets } = event.data || {};
  const client = event.source;

  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (type === 'CACHE_ALL_ASSETS') {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const uniqueUrls = Array.from(
          new Set([...CORE_SHELL_ASSETS, ...(Array.isArray(assets) ? assets : [])])
        ).filter((u) => typeof u === 'string' && u.startsWith('/'));

        let completed = 0;
        let totalBytes = 0;
        const cachedAssets = [];
        const failedAssets = [];

        for (const assetUrl of uniqueUrls) {
          try {
            const response = await fetch(assetUrl, { cache: 'reload' });
            if (!response.ok) {
              throw new Error(`HTTP ${response.status}`);
            }
            const clone = response.clone();
            const buf = await clone.arrayBuffer();
            totalBytes += buf.byteLength;
            await cache.put(assetUrl, response);
            cachedAssets.push({ url: assetUrl, bytes: buf.byteLength });
          } catch (err) {
            failedAssets.push({
              url: assetUrl,
              error: err instanceof Error ? err.message : 'Fetch failed',
            });
          }

          completed += 1;
          if (client && 'postMessage' in client) {
            client.postMessage({
              type: 'CACHE_PROGRESS',
              completed,
              total: uniqueUrls.length,
              currentAsset: assetUrl,
              totalBytes,
            });
          }
        }

        if (client && 'postMessage' in client) {
          client.postMessage({
            type: 'CACHE_COMPLETE',
            cacheName: CACHE_NAME,
            cachedCount: cachedAssets.length,
            failedCount: failedAssets.length,
            totalBytes,
            cachedAssets,
            failedAssets,
          });
        }
      })()
    );
  }

  if (type === 'GET_CACHE_STATUS') {
    event.waitUntil(
      (async () => {
        const hasCache = await caches.has(CACHE_NAME);
        if (!hasCache) {
          client?.postMessage({
            type: 'CACHE_STATUS',
            cachedCount: 0,
            totalBytes: 0,
            cachedAssets: [],
            cacheName: CACHE_NAME,
          });
          return;
        }
        const cache = await caches.open(CACHE_NAME);
        const keys = await cache.keys();
        const cachedAssets = [];
        let totalBytes = 0;
        for (const req of keys) {
          const res = await cache.match(req);
          let bytes = 0;
          if (res) {
            const cl = res.headers.get('content-length');
            if (cl) {
              bytes = parseInt(cl, 10) || 0;
            } else {
              try {
                const buf = await res.clone().arrayBuffer();
                bytes = buf.byteLength;
              } catch {
                bytes = 0;
              }
            }
          }
          totalBytes += bytes;
          cachedAssets.push({
            url: new URL(req.url).pathname,
            bytes,
          });
        }
        client?.postMessage({
          type: 'CACHE_STATUS',
          cachedCount: cachedAssets.length,
          totalBytes,
          cachedAssets,
          cacheName: CACHE_NAME,
        });
      })()
    );
  }

  if (type === 'CLEAR_CACHE') {
    event.waitUntil(
      (async () => {
        await caches.delete(CACHE_NAME);
        client?.postMessage({ type: 'CACHE_CLEARED' });
      })()
    );
  }
});
