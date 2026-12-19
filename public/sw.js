'use strict';
// Service Worker для NavixOne (веб-версия): устойчивое кэширование оболочки, статики,
// постеров и безопасных GET-запросов API при нестабильном соединении.
// Видеопотоки (/stream, /probe, /parse), AI, OAuth и мутации намеренно не перехватываются.

const VERSION = 'v4';
const STATIC_CACHE = `navix-static-${VERSION}`;
const POSTER_CACHE = `navix-posters-${VERSION}`;
const API_CACHE = `navix-api-${VERSION}`;
const ACTIVE_CACHES = new Set([STATIC_CACHE, POSTER_CACHE, API_CACHE]);

const MAX_POSTERS = 400;
const MAX_API_ENTRIES = 120;
const API_TIMEOUT_MS = 4500;
const SHELL_TIMEOUT_MS = 3200;
const NAV_TIMEOUT_MS = 4500;
const refreshedPosters = new Set();
const writeCounts = Object.create(null);

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/css/app.css',
  '/strings.json',
  '/icon.png',
  '/manifest.webmanifest',
];

const IMMUTABLE_PREFIXES = ['/fonts/', '/icons/', '/vendor/', '/lottie/'];
const BYPASS_PREFIXES = ['/stream', '/probe', '/parse', '/ai/', '/social/', '/external', '/__info'];
const MUTATING_API_GET = /\/(add|delete|edit|vote|pin|unpin|read|send|remove|hide|random|subscribe|unsubscribe)(\/|$)/;
const PRIVATE_API_GET = /\/(notification\/|profile\/preference\/|auth\/)/;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|avif|gif)(?:[?#]|$)/i;

const POSTER_HOSTS = [
  'anixmirai.com',
  'anixart.tv',
  'shikimori.one',
  'shikimori.me',
  'myanimelist.net',
  'anilibria.tv',
  'aniliberty.top',
  'kodikstorage.com',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(STATIC_CACHE);
    await Promise.allSettled(
      PRECACHE_URLS.map(async (u) => {
        try {
          const r = await fetch(u, { cache: 'reload' });
          if (r && r.ok) await cache.put(u, r);
        } catch { /* продолжим установку даже на слабой сети */ }
      }),
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('navix-') && !ACTIVE_CACHES.has(k)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const type = event.data && event.data.type;
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (type === 'CLEAR_API_CACHE') {
    event.waitUntil(caches.delete(API_CACHE));
  } else if (type === 'CLEAR_POSTER_CACHE') {
    event.waitUntil(caches.delete(POSTER_CACHE));
  } else if (type === 'CLEAR_ALL_CACHES') {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('navix-')).map((k) => caches.delete(k)))));
  }
});

async function trimCache(cacheName, maxEntries, force = false) {
  if (!force) {
    const n = (writeCounts[cacheName] = (writeCounts[cacheName] || 0) + 1);
    if (n % 20 !== 0) return;
  }
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const drop = keys.length - maxEntries;
    for (let i = 0; i < drop; i++) {
      await cache.delete(keys[i]);
    }
  } catch { /* ignore */ }
}

async function fetchWithTimeout(request, timeoutMs, fetchInit = undefined) {
  if (typeof AbortController === 'undefined') return fetch(request, fetchInit);
  const ac = new AbortController();
  const id = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(request, { ...(fetchInit || {}), signal: ac.signal });
  } finally {
    clearTimeout(id);
  }
}

function isPosterRequest(req, url) {
  if (req.destination === 'image') return true;
  if (IMAGE_EXT_RE.test(url.pathname)) return true;
  return POSTER_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith('.' + h));
}

function isCacheableApiGet(url) {
  const p = url.pathname;
  if (p === '/skip-marks') return true;
  if (!p.startsWith('/api/')) return false;
  if (MUTATING_API_GET.test(p)) return false;
  if (PRIVATE_API_GET.test(p)) return false;
  return true;
}

async function cacheFirst(req, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res && (res.ok || res.type === 'opaque')) {
    await cache.put(req, res.clone());
    if (maxEntries) trimCache(cacheName, maxEntries);
  }
  return res;
}

async function networkFirst(req, cacheName, timeoutMs, maxEntries, fallbackUrl = null, fetchInit = undefined) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetchWithTimeout(req, timeoutMs, fetchInit);
    // Никогда не отдаём устаревший кэш при ошибках авторизации/доступа и не кэшируем 4xx/5xx
    if (res && res.ok) {
      await cache.put(req, res.clone());
      if (maxEntries) trimCache(cacheName, maxEntries);
      return res;
    }
    if (res && (res.status >= 400 && res.status < 500)) return res;
    const hit = await cache.match(req) || (fallbackUrl ? await cache.match(fallbackUrl) : null);
    return hit || res;
  } catch {
    const hit = await cache.match(req) || (fallbackUrl ? await cache.match(fallbackUrl) : null);
    if (hit) return hit;
    throw new Error('offline');
  }
}

async function posterStrategy(req) {
  const cache = await caches.open(POSTER_CACHE);
  const hit = await cache.match(req);
  if (hit) {
    // Обновляем каждый закэшированный постер не чаще раза за сессию SW — экономим трафик и CPU при прокрутке
    if (!refreshedPosters.has(req.url)) {
      if (refreshedPosters.size >= 500) refreshedPosters.clear();
      refreshedPosters.add(req.url);
      fetch(req).then((res) => {
        if (res && (res.ok || res.type === 'opaque')) {
          cache.put(req, res).then(() => trimCache(POSTER_CACHE, MAX_POSTERS));
        }
      }).catch(() => { refreshedPosters.delete(req.url); });
    }
    return hit;
  }
  const res = await fetch(req);
  if (res && (res.ok || res.type === 'opaque')) {
    refreshedPosters.add(req.url);
    await cache.put(req, res.clone());
    trimCache(POSTER_CACHE, MAX_POSTERS);
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (req.headers.has('range')) return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  const sameOrigin = url.origin === self.location.origin;

  // Сторонние домены: кэшируем только постеры/изображения, всё остальное пропускаем напрямую
  if (!sameOrigin) {
    if (isPosterRequest(req, url)) {
      event.respondWith(posterStrategy(req));
    }
    return;
  }

  // Видеопотоки, парсеры, AI и OAuth всегда идут напрямую к серверу
  if (BYPASS_PREFIXES.some((pre) => url.pathname === pre || url.pathname.startsWith(pre))) return;
  if (url.pathname === '/sw.js') return;

  // Локальные постеры/картинки
  if (req.destination === 'image' && !IMMUTABLE_PREFIXES.some((pre) => url.pathname.startsWith(pre)) && url.pathname !== '/icon.png') {
    event.respondWith(posterStrategy(req));
    return;
  }

  // SPA-навигация: сеть с быстрым откатом на кэшированную оболочку
  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req, STATIC_CACHE, NAV_TIMEOUT_MS, 0, '/index.html'));
    return;
  }

  // Безопасные read-only запросы к /api/* и /skip-marks
  if (isCacheableApiGet(url)) {
    event.respondWith(networkFirst(req, API_CACHE, API_TIMEOUT_MS, MAX_API_ENTRIES));
    return;
  }

  // Неизменяемые шрифты, иконки, библиотеки и Lottie
  if (IMMUTABLE_PREFIXES.some((pre) => url.pathname.startsWith(pre)) || url.pathname === '/icon.png') {
    event.respondWith(cacheFirst(req, STATIC_CACHE, 0));
    return;
  }

  // JS, CSS, strings.json и manifest: свежие при онлайн (быстрая ETag-валидация 304), мгновенный откат при сбое сети
  if (url.pathname.startsWith('/js/') || url.pathname.startsWith('/css/') || url.pathname === '/strings.json' || url.pathname === '/manifest.webmanifest') {
    event.respondWith(networkFirst(req, STATIC_CACHE, SHELL_TIMEOUT_MS, 0, null, { cache: 'no-cache' }));
  }
});
