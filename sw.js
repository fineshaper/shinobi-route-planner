/**
 * 忍び猟ルート作成PWA Service Worker
 * - アプリシェル一式をプリキャッシュして山間部圏外でも即時起動
 * - Leaflet CDN と国土地理院タイル（標準/淡色/写真/陰影/DEM10B）を上限付きキャッシュ
 */

const SHELL_CACHE = 'shinobi-shell-v3';
const TILE_CACHE = 'shinobi-tiles-v2';
const MAX_TILE_ENTRIES = 600;

const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/dem-analyzer.js',
  './js/prompt-builder.js',
  './js/exporters.js',
  './js/map-exporter.js',
  './js/gas-client.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== TILE_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function pruneCache(cacheName, maxItems) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length > maxItems) {
    const excess = keys.length - maxItems;
    for (let i = 0; i < excess; i++) {
      await cache.delete(keys[i]);
    }
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // GAS / Gemini API / Open-Meteo / 地名検索は常にネットワーク優先
  if (
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('googleusercontent.com') ||
    url.hostname.includes('generativelanguage.googleapis.com') ||
    url.hostname.includes('open-meteo.com') ||
    url.hostname.includes('msearch.gsi.go.jp')
  ) {
    return;
  }

  // 国土地理院タイル（地形図・陰影・DEM10B）は Cache First + バックグラウンド更新
  if (url.hostname === 'cyberjapandata.gsi.go.jp') {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const res = await fetch(req, { mode: 'cors' });
          if (res.ok) {
            cache.put(req, res.clone());
            pruneCache(TILE_CACHE, MAX_TILE_ENTRIES);
          }
          return res;
        } catch {
          return cached || new Response('', { status: 504 });
        }
      })
    );
    return;
  }

  // Leaflet CDN は Stale-While-Revalidate
  if (url.hostname === 'unpkg.com') {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const network = fetch(req)
          .then((res) => {
            if (res.ok) cache.put(req, res.clone());
            return res;
          })
          .catch(() => cached);
        return cached || network;
      })
    );
    return;
  }

  // 自サイトアプリシェルは Cache First (HTMLナビゲーションは Network First フォールバック)
  if (url.origin === self.location.origin) {
    if (req.mode === 'navigate') {
      event.respondWith(
        fetch(req)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(SHELL_CACHE).then((c) => c.put('./index.html', copy));
            }
            return res;
          })
          .catch(() => caches.match('./index.html'))
      );
      return;
    }

    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req))
    );
  }
});
