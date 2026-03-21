/**
 * service-worker.js — Osh PWA service worker
 *
 * Strategy:
 *   - Cache-First for all same-origin assets (HTML, JS, CSS, WASM)
 *   - Cross-origin requests pass through unchanged; WebRTC (Snowflake) is
 *     transparent to fetch events entirely and is never intercepted
 *   - On PWA install: precache all ~63 MB of assets so they are available
 *     offline immediately after install
 *   - On browser-only visit (no install): lazy-cache assets on first fetch,
 *     Cache-First on subsequent visits
 *   - Updates are opt-in: new SW waits until the user clicks "Update"
 *     (page sends { type: 'SKIP_WAITING' }), then the page reloads
 *
 * Privacy goal: after first visit (or install), zero HTTP requests to any
 * server except Snowflake WebRTC and Tor circuit traffic.
 *
 * Serving notes (production):
 *   - service-worker.js must be served with Cache-Control: no-cache so the
 *     browser checks for updates on every page load
 *   - .wasm files must have Content-Type: application/wasm
 *   - Service-Worker-Allowed: / is only needed when serving from a sub-path
 *
 * Example Cloudflare/Netlify _headers:
 *   /service-worker.js
 *     Cache-Control: no-cache
 *   /*.wasm
 *     Content-Type: application/wasm
 */

// ─── Cache configuration ────────────────────────────────────────────────────

// Bump CACHE_VERSION when any cached asset changes in a release.
// This triggers a full cache replacement on next SW activation.
// Note: bumping causes all ~63 MB to re-download — only bump when content changes.
const CACHE_VERSION = 'v3';
const PRECACHE_NAME = `osh-precache-${CACHE_VERSION}`;
const RUNTIME_NAME  = `osh-runtime-${CACHE_VERSION}`;

// Derive the base URL from the SW's own location so that all cache keys are
// full absolute URLs.  This makes the SW work correctly when served from a
// sub-path (e.g. IPFS: /ipfs/<CID>/) as well as from the origin root (/).
const SW_BASE = new URL('.', self.location).href; // always ends with '/'

/** All static assets to precache on PWA install. */
const PRECACHE_URLS = [
  SW_BASE,
  SW_BASE + 'index.html',
  SW_BASE + 'manifest.json',
  SW_BASE + 'css/style.css',
  SW_BASE + 'css/xterm.min.css',
  SW_BASE + 'wasm_exec.js',
  SW_BASE + 'js/compat.js',
  SW_BASE + 'js/i18n.js',
  SW_BASE + 'js/arti-init.js',
  SW_BASE + 'js/dir-cache-init.js',
  SW_BASE + 'js/sw-register.js',
  SW_BASE + 'js/lang-selector.js',
  SW_BASE + 'js/boot.js',
  SW_BASE + 'js/disclaimer.js',
  SW_BASE + 'js/security-monitor.js',
  SW_BASE + 'locales/en.json',
  SW_BASE + 'locales/zh.json',
  SW_BASE + 'locales/fa.json',
  SW_BASE + 'locales/ckb.json',
  SW_BASE + 'locales/kmr.json',
  SW_BASE + 'locales/ru.json',
  SW_BASE + 'js/tor-bridge.js',
  SW_BASE + 'js/tor-bridge-module.js',
  SW_BASE + 'js/tor-dir-cache.js',
  SW_BASE + 'js/dialing.js',
  SW_BASE + 'js/wanix-handle.bundle.js',
  SW_BASE + 'js/xterm.min.js',
  SW_BASE + 'js/xterm-addon-fit.min.js',
  SW_BASE + 'js/xterm-addon-webgl.min.js',
  SW_BASE + 'arti-pkg/arti_bridge.js',
  SW_BASE + 'arti-pkg/arti_bridge_bg.wasm.gz',   // ~3.5 MB (gzip of 21 MB)
  SW_BASE + 'osh.wasm.gz',                        // ~8.3 MB (gzip of 42 MB)
];

// ─── Install ─────────────────────────────────────────────────────────────────

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(PRECACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => {
        // Do NOT call self.skipWaiting() here — update is opt-in.
        // The new SW waits until the user explicitly triggers the update.
        console.log(`[SW] Precache complete (${CACHE_VERSION})`);
      })
      .catch((err) => {
        console.error('[SW] Precache failed:', err);
      })
  );
});

// ─── Activate ────────────────────────────────────────────────────────────────

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys
          .filter((key) =>
            key.startsWith('osh-') && !key.endsWith(`-${CACHE_VERSION}`)
          )
          .map((key) => {
            console.log(`[SW] Deleting old cache: ${key}`);
            return caches.delete(key);
          })
      );
    }).then(() => {
      // Take control of all open tabs immediately.
      return self.clients.claim();
    })
  );
});

// ─── Fetch ───────────────────────────────────────────────────────────────────

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Pass cross-origin requests through unmodified.
  // WebRTC (Snowflake) never reaches this handler at all — it operates at the
  // network layer below HTTP and is transparent to service worker fetch events.
  if (url.origin !== self.location.origin) {
    return; // let browser handle it
  }

  // Cache-First for all same-origin requests.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) {
        return cached;
      }
      // Cache miss — fetch from network and store in runtime cache.
      return fetch(event.request).then((response) => {
        // Only cache successful, non-opaque responses.
        if (!response || response.status !== 200 || response.type !== 'basic') {
          return response;
        }
        const cloned = response.clone();
        caches.open(RUNTIME_NAME).then((cache) => cache.put(event.request, cloned));
        return response;
      });
    })
  );
});

// ─── Message ─────────────────────────────────────────────────────────────────

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    // User clicked "Update" in the status widget — activate the new SW.
    self.skipWaiting();
  }
});
