'use strict';
// Service Worker для NavixOne (веб-версия) v5:
// - устойчивое кэширование оболочки, статики, постеров и безопасных GET-запросов API;
// - продвинутое кэширование HLS-плейлистов (network-first) и HLS-сегментов (cache-first с жёстким лимитом);
// - адаптивные таймауты по типу соединения, повторы с backoff и дедупликация одновременных GET;
// - уведомление клиентов о потере и восстановлении сети (SW_NET_STATUS).
// Прогрессивные видеофайлы (.mp4/.mkv/.webm), Range-запросы, /probe, /parse, AI, OAuth и мутации не перехватываются.

const VERSION = 'v5';
const STATIC_CACHE = `navix-static-${VERSION}`;
const POSTER_CACHE = `navix-posters-${VERSION}`;
const API_CACHE = `navix-api-${VERSION}`;
const HLS_PLAYLIST_CACHE = `navix-hls-pl-${VERSION}`;
const HLS_CACHE = `navix-hls-${VERSION}`;
const OFFLINE_CACHE_NAME = 'navix-offline-media-v1';
const ACTIVE_CACHES = new Set([STATIC_CACHE, POSTER_CACHE, API_CACHE, HLS_PLAYLIST_CACHE, HLS_CACHE, OFFLINE_CACHE_NAME]);

const MAX_POSTERS = 600;
const MAX_API_ENTRIES = 200;
const MAX_HLS_PLAYLISTS = 24;
const MAX_HLS_ENTRIES = 48;
const MAX_HLS_BYTES = 48 * 1024 * 1024;
const MAX_HLS_SEGMENT_BYTES = 10 * 1024 * 1024;

const refreshedPosters = new Set();
const writeCounts = Object.create(null);
const inflightRequests = new Map();
const hlsSizes = new Map(); // url -> estimated byte size
let hlsCacheInitialized = false; // точные размеры всех записей кэша посчитаны (после старта SW — нет)

let hlsHits = 0;
let hlsMisses = 0;
let posterHits = 0;
let lastOfflineState = null;
let lastNotifyAt = 0;

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/css/app.css',
  '/strings.json',
  '/icon.png',
  '/manifest.webmanifest',
];

const IMMUTABLE_PREFIXES = ['/fonts/', '/icons/', '/vendor/', '/lottie/'];
const BYPASS_PREFIXES = ['/probe', '/parse', '/ai/', '/social/', '/external', '/__info'];
const MUTATING_API_GET = /\/(add|delete|edit|vote|pin|unpin|read|send|remove|hide|random|subscribe|unsubscribe)(\/|$)/;
const PRIVATE_API_GET = /\/(notification\/|profile\/preference\/|auth\/)/;
const SWR_API_RE = /^\/(?:skip-marks$|api\/(?:schedule|type\/all|config\/toggles|genre\/|collection\/\d+|release\/\d+|episode\/\d+))/;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|avif|gif)(?:[?#]|$)/i;

const HLS_PLAYLIST_RE = /(?:\.m3u8|:hls:manifest\.m3u8)(?:[?#]|$)/i;
const HLS_SEGMENT_RE = /\.(?:ts|m4s|m4a|aac|cmfv|cmfa|key|vtt)(?:[?#]|$)/i;
const HLS_INIT_MP4_RE = /(?:^|\/)init[^/?#]*\.mp4(?:[?#]|$)/i;
const PROGRESSIVE_VIDEO_RE = /\.(?:mp4|mkv|webm|mov|avi)(?:[?#]|$)/i;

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

const OFFLINE_HTML = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NavixOne — нет соединения</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0e13;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif;padding:24px;text-align:center}
  .box{max-width:360px;padding:28px 24px;border-radius:20px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12)}
  h1{margin:0 0 8px;font-size:20px}p{margin:0 0 18px;font-size:14px;color:rgba(255,255,255,.72);line-height:1.45}
  button{border:0;border-radius:999px;padding:10px 22px;font-size:14px;font-weight:600;background:#e53935;color:#fff;cursor:pointer}
</style></head>
<body><div class="box"><h1>Нет соединения</h1><p>Проверьте подключение к интернету. Кэшированные данные вернутся, как только сеть восстановится.</p>
<button onclick="location.reload()">Повторить</button></div></body></html>`;

function getNetMultiplier() {
  try {
    const conn = self.navigator && self.navigator.connection;
    if (!conn) return 1;
    if (conn.saveData) return 1.8;
    const t = String(conn.effectiveType || '').toLowerCase();
    if (t === 'slow-2g' || t === '2g') return 2.4;
    if (t === '3g') return 1.5;
    if (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 1.2) return 1.6;
  } catch { /* ignore */ }
  return 1;
}

function adaptiveTimeout(baseMs) {
  return Math.round(baseMs * getNetMultiplier());
}

async function notifyNetStatus(offline, reason = '') {
  const now = Date.now();
  if (lastOfflineState === offline && now - lastNotifyAt < 4000) return;
  if (lastOfflineState === null && !offline) {
    lastOfflineState = false;
    return;
  }
  lastOfflineState = offline;
  lastNotifyAt = now;
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
    const msg = { type: 'SW_NET_STATUS', offline, reason, ts: now };
    for (const c of clients) {
      try { c.postMessage(msg); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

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
    try {
      if (self.registration && self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable();
      }
    } catch { /* ignore */ }
    await self.clients.claim();
  })());
});

async function getCacheStats() {
  const count = async (name) => {
    try {
      const c = await caches.open(name);
      return (await c.keys()).length;
    } catch { return 0; }
  };
  const [staticCount, postersCount, apiCount, hlsPlCount, hlsSegCount] = await Promise.all([
    count(STATIC_CACHE),
    count(POSTER_CACHE),
    count(API_CACHE),
    count(HLS_PLAYLIST_CACHE),
    count(HLS_CACHE),
  ]);
  let hlsBytes = 0;
  for (const v of hlsSizes.values()) hlsBytes += v;
  return {
    type: 'CACHE_STATS',
    version: VERSION,
    offline: lastOfflineState === true || (self.navigator && self.navigator.onLine === false),
    entries: {
      static: staticCount,
      posters: postersCount,
      api: apiCount,
      hlsPlaylists: hlsPlCount,
      hlsSegments: hlsSegCount,
    },
    hlsBytes,
    hlsHits,
    hlsMisses,
    posterHits,
  };
}

function replyMessage(event, payload) {
  try {
    if (event.ports && event.ports[0]) event.ports[0].postMessage(payload);
    else if (event.source && typeof event.source.postMessage === 'function') event.source.postMessage(payload);
  } catch { /* ignore */ }
}

async function prefetchUrls(urls) {
  if (!Array.isArray(urls) || !urls.length) return;
  const list = urls.slice(0, 12);
  await Promise.allSettled(list.map(async (raw) => {
    if (typeof raw !== 'string' || !raw) return;
    let u;
    try { u = new URL(raw, self.location.origin); } catch { return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    const req = new Request(u.href, { method: 'GET' });
    const streamKind = u.origin === self.location.origin ? classifyStreamRequest(u) : null;
    if (streamKind === 'hls-segment') {
      await hlsSegmentStrategy(req);
    } else if (isPosterRequest(req, u)) {
      await posterStrategy(req);
    } else if (u.origin === self.location.origin && isCacheableApiGet(u)) {
      await fetchAndStore(req, API_CACHE, MAX_API_ENTRIES, adaptiveTimeout(5000)).catch(() => {});
    }
  }));
}

self.addEventListener('message', (event) => {
  const data = event.data || {};
  const type = data.type;
  if (type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (type === 'CLEAR_API_CACHE') {
    event.waitUntil(caches.delete(API_CACHE));
  } else if (type === 'CLEAR_POSTER_CACHE') {
    refreshedPosters.clear();
    event.waitUntil(caches.delete(POSTER_CACHE));
  } else if (type === 'CLEAR_HLS_CACHE') {
    hlsSizes.clear();
    hlsCacheInitialized = false;
    hlsHits = 0;
    hlsMisses = 0;
    event.waitUntil(Promise.all([caches.delete(HLS_CACHE), caches.delete(HLS_PLAYLIST_CACHE)]));
  } else if (type === 'CLEAR_ALL_CACHES') {
    refreshedPosters.clear();
    hlsSizes.clear();
    hlsCacheInitialized = false;
    hlsHits = 0;
    hlsMisses = 0;
    const includeOffline = !!data.includeOffline;
    event.waitUntil(caches.keys().then((keys) => Promise.all(
      keys
        .filter((k) => k.startsWith('navix-') && (includeOffline || k !== OFFLINE_CACHE_NAME))
        .map((k) => caches.delete(k)),
    )));
  } else if (type === 'GET_CACHE_STATS') {
    event.waitUntil(getCacheStats().then((stats) => replyMessage(event, stats)));
  } else if (type === 'PREFETCH_URLS') {
    event.waitUntil(prefetchUrls(data.urls));
  }
});

async function trimCache(cacheName, maxEntries, force = false) {
  if (!maxEntries) return;
  if (!force) {
    const n = (writeCounts[cacheName] = (writeCounts[cacheName] || 0) + 1);
    if (n % 12 !== 0) return;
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

async function trimHlsCache(force = false) {
  if (!force) {
    const n = (writeCounts[HLS_CACHE] = (writeCounts[HLS_CACHE] || 0) + 1);
    let total = 0;
    for (const v of hlsSizes.values()) total += v;
    if (hlsCacheInitialized && n % 4 !== 0 && total <= MAX_HLS_BYTES) return;
  }
  try {
    const cache = await caches.open(HLS_CACHE);
    const keys = await cache.keys();
    let total = 0;
    for (const k of keys) {
      let sz = hlsSizes.get(k.url);
      if (sz === undefined) {
        try {
          const hit = await cache.match(k);
          if (hit) {
            const cl = Number(hit.headers?.get('content-length') || 0);
            sz = cl > 0 ? cl : (hit.blob ? (await hit.blob()).size : 0);
          } else {
            sz = 0;
          }
        } catch {
          sz = 0;
        }
        hlsSizes.set(k.url, sz);
      }
      total += sz;
    }
    // Размеры записей, которых уже нет в кэше, не должны влиять на сумму
    if (hlsSizes.size > keys.length) {
      const live = new Set(keys.map((k) => k.url));
      for (const url of [...hlsSizes.keys()]) if (!live.has(url)) hlsSizes.delete(url);
    }
    hlsCacheInitialized = true;
    let i = 0;
    while (i < keys.length && (keys.length - i > MAX_HLS_ENTRIES || total > MAX_HLS_BYTES)) {
      const k = keys[i++];
      total -= hlsSizes.get(k.url) || 0;
      hlsSizes.delete(k.url);
      await cache.delete(k);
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

async function fetchWithRetry(request, timeoutMs, fetchInit = undefined, retries = 1) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(request, timeoutMs, fetchInit);
      if (res && [429, 502, 503, 504].includes(res.status) && attempt < retries) {
        const delay = Math.min(2000, 250 * (2 ** attempt) + Math.floor(Math.random() * 180));
        await new Promise((ok) => setTimeout(ok, delay));
        continue;
      }
      if (res && (res.ok || res.type === 'opaque' || res.status < 500)) {
        notifyNetStatus(false, 'fetch-ok');
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const delay = Math.min(2000, 220 * (2 ** attempt) + Math.floor(Math.random() * 160));
        await new Promise((ok) => setTimeout(ok, delay));
        continue;
      }
    }
  }
  notifyNetStatus(true, lastErr?.name === 'AbortError' ? 'timeout' : 'network');
  throw lastErr || new Error('offline');
}

function dedupFetch(key, factory) {
  const existing = inflightRequests.get(key);
  if (existing) return existing.then((res) => res.clone());
  const p = factory().finally(() => {
    if (inflightRequests.get(key) === p) inflightRequests.delete(key);
  });
  inflightRequests.set(key, p);
  return p.then((res) => res.clone());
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

function classifyStreamRequest(url) {
  if (url.pathname !== '/stream') return null;
  const rawTarget = url.searchParams.get('url');
  if (!rawTarget) return null;
  let targetUrl;
  try { targetUrl = new URL(rawTarget); } catch { return null; }
  const targetStr = targetUrl.pathname + targetUrl.search;
  if (HLS_PLAYLIST_RE.test(targetStr) || HLS_PLAYLIST_RE.test(rawTarget)) return 'hls-playlist';
  if (HLS_SEGMENT_RE.test(targetStr) || HLS_INIT_MP4_RE.test(targetUrl.pathname)) return 'hls-segment';
  if (PROGRESSIVE_VIDEO_RE.test(targetUrl.pathname)) return null;
  if (/:hls:/i.test(rawTarget)) return 'hls-segment';
  return null;
}

async function fetchAndStore(req, cacheName, maxEntries, timeoutMs, fetchInit = undefined) {
  const res = await fetchWithRetry(req, timeoutMs, fetchInit, 1);
  if (res && res.ok) {
    const cache = await caches.open(cacheName);
    await cache.put(req, res.clone());
    if (maxEntries) trimCache(cacheName, maxEntries);
  }
  return res;
}

async function cacheFirst(req, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await dedupFetch(req.url, () => fetchWithRetry(req, adaptiveTimeout(6000), undefined, 1));
  if (res && (res.ok || res.type === 'opaque')) {
    await cache.put(req, res.clone());
    if (maxEntries) trimCache(cacheName, maxEntries);
  }
  return res;
}

async function networkFirst(req, cacheName, timeoutMs, maxEntries, { fallbackUrl = null, fetchInit = undefined, retries = 1, preloadPromise = null, offlineHtml = false } = {}) {
  const cache = await caches.open(cacheName);
  try {
    const res = (preloadPromise && await preloadPromise) || await fetchWithRetry(req, adaptiveTimeout(timeoutMs), fetchInit, retries);
    if (res && res.ok) {
      await cache.put(req, res.clone());
      if (maxEntries) trimCache(cacheName, maxEntries);
      notifyNetStatus(false, 'fetch-ok');
      return res;
    }
    if (res && res.status >= 400 && res.status < 500) return res;
    const hit = await cache.match(req) || (fallbackUrl ? await cache.match(fallbackUrl) : null);
    return hit || res;
  } catch {
    const hit = await cache.match(req) || (fallbackUrl ? await cache.match(fallbackUrl) : null);
    if (hit) return hit;
    if (offlineHtml) {
      return new Response(OFFLINE_HTML, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    throw new Error('offline');
  }
}

async function staleWhileRevalidate(req, cacheName, maxEntries, timeoutMs) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const netPromise = dedupFetch(req.url, () => fetchWithRetry(req, adaptiveTimeout(timeoutMs), undefined, 1))
    .then(async (res) => {
      if (res && res.ok) {
        await cache.put(req, res.clone());
        if (maxEntries) trimCache(cacheName, maxEntries);
      }
      return res;
    })
    .catch(() => null);
  if (hit) return hit;
  const fresh = await netPromise;
  if (fresh) return fresh;
  throw new Error('offline');
}

async function posterStrategy(req) {
  const cache = await caches.open(POSTER_CACHE);
  const hit = await cache.match(req);
  if (hit) {
    posterHits++;
    if (!refreshedPosters.has(req.url)) {
      if (refreshedPosters.size >= 700) refreshedPosters.clear();
      refreshedPosters.add(req.url);
      fetchWithTimeout(req, adaptiveTimeout(7000)).then((res) => {
        if (res && (res.ok || res.type === 'opaque')) {
          notifyNetStatus(false, 'poster-ok');
          cache.put(req, res)
            .then(() => trimCache(POSTER_CACHE, MAX_POSTERS))
            .catch(() => { refreshedPosters.delete(req.url); });
        }
      }).catch(() => { refreshedPosters.delete(req.url); });
    }
    return hit;
  }
  const res = await dedupFetch(req.url, () => fetchWithRetry(req, adaptiveTimeout(7000), undefined, 1));
  if (res && (res.ok || res.type === 'opaque')) {
    refreshedPosters.add(req.url);
    await cache.put(req, res.clone());
    trimCache(POSTER_CACHE, MAX_POSTERS);
  }
  return res;
}

async function hlsPlaylistStrategy(req) {
  const cache = await caches.open(HLS_PLAYLIST_CACHE);
  try {
    const res = await fetchWithRetry(req, adaptiveTimeout(7000), { cache: 'no-store' }, 1);
    if (res && res.ok && res.status === 200) {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      let isPlaylist = ct.includes('mpegurl') || ct.includes('m3u');
      if (!isPlaylist && !ct.includes('text/html')) {
        try {
          const head = (await res.clone().text()).slice(0, 16);
          isPlaylist = head.includes('#EXTM3U');
        } catch { isPlaylist = false; }
      }
      if (isPlaylist) {
        await cache.put(req, res.clone());
        trimCache(HLS_PLAYLIST_CACHE, MAX_HLS_PLAYLISTS);
      }
      return res;
    }
    if (res && res.status >= 400 && res.status < 500) return res;
    const hit = await cache.match(req);
    return hit || res;
  } catch {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw new Error('offline');
  }
}

async function hlsSegmentStrategy(req) {
  const cache = await caches.open(HLS_CACHE);
  const hit = await cache.match(req);
  if (hit) {
    hlsHits++;
    return hit;
  }
  hlsMisses++;
  const res = await dedupFetch(req.url, () => fetchWithRetry(req, adaptiveTimeout(12000), undefined, 2));
  if (res && res.status === 200) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const cl = Number(res.headers.get('content-length') || 0);
    if (!ct.includes('text/html') && cl <= MAX_HLS_SEGMENT_BYTES) {
      let approxBytes = cl;
      if (!approxBytes) {
        try {
          const buf = await res.clone().arrayBuffer();
          approxBytes = buf.byteLength;
        } catch { approxBytes = 0; }
      }
      if (approxBytes > 0 && approxBytes <= MAX_HLS_SEGMENT_BYTES) {
        try {
          await cache.put(req, res.clone());
          hlsSizes.set(req.url, approxBytes);
          trimHlsCache();
        } catch { /* квота хранилища */ }
      }
    }
  }
  return res;
}

async function serveOfflineAsset(req, url) {
  const cache = await caches.open(OFFLINE_CACHE_NAME);
  const hit = await cache.match(url.pathname);
  if (!hit) {
    return new Response('Offline asset not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  const rangeHeader = req.headers.get('range');
  const contentType = hit.headers.get('content-type') || (url.pathname.endsWith('.m3u8')
    ? 'application/vnd.apple.mpegurl'
    : url.pathname.endsWith('.mp4')
      ? 'video/mp4'
      : url.pathname.endsWith('.ts')
        ? 'video/mp2t'
        : 'application/octet-stream');
  if (!rangeHeader) {
    return hit;
  }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */*' } });
  }
  const blob = await hit.blob();
  const total = blob.size;
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start === null && end === null) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
  }
  if (start === null) {
    const suffix = Math.max(0, end);
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    if (end === null || end >= total) end = total - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
  }
  const chunk = blob.slice(start, end + 1, contentType);
  return new Response(chunk, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(chunk.size),
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
    },
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  const sameOrigin = url.origin === self.location.origin;

  // Локально скачанные оффлайн-серии (с поддержкой HTTP Range для перемотки)
  if (sameOrigin && url.pathname.startsWith('/__offline/')) {
    event.respondWith(serveOfflineAsset(req, url));
    return;
  }

  if (req.headers.has('range')) return;
  if (req.headers.get('x-navix-bypass-sw') === '1') return;

  // Сторонние домены: кэшируем только постеры/изображения
  if (!sameOrigin) {
    if (isPosterRequest(req, url)) {
      event.respondWith(posterStrategy(req));
    }
    return;
  }

  // Прямой проход: парсеры, AI, OAuth, системные эндпоинты и сам sw.js
  if (BYPASS_PREFIXES.some((pre) => url.pathname === pre || url.pathname.startsWith(pre))) return;
  if (url.pathname === '/sw.js') return;

  // HLS-плейлисты и сегменты через /stream
  if (url.pathname === '/stream') {
    const kind = classifyStreamRequest(url);
    if (kind === 'hls-playlist') {
      event.respondWith(hlsPlaylistStrategy(req));
    } else if (kind === 'hls-segment') {
      event.respondWith(hlsSegmentStrategy(req));
    }
    return;
  }

  // Локальные постеры/картинки
  if (req.destination === 'image' && !IMMUTABLE_PREFIXES.some((pre) => url.pathname.startsWith(pre)) && url.pathname !== '/icon.png') {
    event.respondWith(posterStrategy(req));
    return;
  }

  // SPA-навигация: сеть с быстрым откатом на кэшированную оболочку или оффлайн-экран
  if (req.mode === 'navigate') {
    const preloadPromise = event.preloadResponse ? event.preloadResponse.catch(() => null) : null;
    event.respondWith(networkFirst(req, STATIC_CACHE, 4500, 0, {
      fallbackUrl: '/index.html',
      preloadPromise,
      offlineHtml: true,
    }));
    return;
  }

  // Безопасные read-only запросы к /api/* и /skip-marks (двухуровневое кэширование)
  if (isCacheableApiGet(url)) {
    if (SWR_API_RE.test(url.pathname)) {
      event.respondWith(staleWhileRevalidate(req, API_CACHE, MAX_API_ENTRIES, 4800));
    } else {
      event.respondWith(networkFirst(req, API_CACHE, 4500, MAX_API_ENTRIES));
    }
    return;
  }

  // Неизменяемые шрифты, иконки, библиотеки и Lottie
  if (IMMUTABLE_PREFIXES.some((pre) => url.pathname.startsWith(pre)) || url.pathname === '/icon.png') {
    event.respondWith(cacheFirst(req, STATIC_CACHE, 0));
    return;
  }

  // JS, CSS, strings.json и manifest: свежие при онлайн (быстрая ETag-валидация 304), мгновенный откат при сбое сети
  if (url.pathname.startsWith('/js/') || url.pathname.startsWith('/css/') || url.pathname === '/strings.json' || url.pathname === '/manifest.webmanifest') {
    event.respondWith(networkFirst(req, STATIC_CACHE, 3400, 0, { fetchInit: { cache: 'no-cache' } }));
  }
});
