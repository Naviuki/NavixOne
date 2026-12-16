'use strict';
// Локальный сервер NavixOne.
//  /api/*     — прокси к бекенду Anixart с заголовками мобильного клиента
//  /parse     — серверные парсеры видео
//  /stream    — прокси медиа (Range, Referer/UA, перезапись m3u8) для источников без CORS
//  /discord/* — статус «Смотрит …» в Discord (discord.js)
//  остальное  — статический фронтенд из public/
const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const dns = require('dns');
const zlib = require('zlib');
const { URL } = require('url');
try { dns.setDefaultResultOrder('ipv4first'); } catch (_) { /* старая версия Node */ }
const { apiHeaders, setCodecProfile, syncServerTime, VERSION_CODE } = require('./sign');
const { parse } = require('./parsers');
const { findFallbackEpisodes, lookupExternalSkipMarksDetailed } = require('./parsers/fallback');
const social = require('./social');
const config = require('./config');
const ai = require('./ai');
const discord = require('./discord');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const DEFAULT_API = 'https://api-s.anixsekai.com/'; // адрес бекенда по умолчанию
const URLS_JSON = 'https://anixhelper.github.io/pages/urls.json'; // актуальные адреса бекенда
const BASE_MIRRORS = [
  'https://api-s.anixsekai.com/',
  'https://api-s2.anixsekai.com/',
  'https://api.anixsekai.com/',
  'https://api.anixart.tv/',
];

let apiBase = process.env.ANIXART_API_BASE || DEFAULT_API;
let dynamicMirrors = [...BASE_MIRRORS];
let mirrorPinned = false;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

const normBase = (u) => {
  if (!u || typeof u !== 'string') return '';
  const s = u.trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return s.endsWith('/') ? s : `${s}/`;
};

function isHtmlOrNonJson(r, buf) {
  const ct = String(r.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('text/html')) return true;
  if (!buf || !buf.length) return true;
  let i = 0;
  while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i++;
  if (i >= buf.length) return true;
  const ch = buf[i];
  // Валидный JSON-ответ API начинается с '{' или '['
  return ch !== 0x7b && ch !== 0x5b;
}

async function resolveApiBase() {
  // Адрес бекенда: проверяется в фоне, не задерживая старт локального сервера.
  if (process.env.ANIXART_API_BASE) return (apiBase = normBase(process.env.ANIXART_API_BASE)); // для тестов
  const candidates = [];
  try {
    const r = await fetch(URLS_JSON, { signal: AbortSignal.timeout(4500) });
    const j = await r.json();
    if (j && typeof j === 'object') {
      if (j.default && j.default.api_url) candidates.push(j.default.api_url);
      for (const entry of Object.values(j)) {
        if (entry && entry.api_url) candidates.push(entry.api_url);
      }
    }
  } catch (_) { /* сеть/GitHub недоступен */ }
  candidates.push(...BASE_MIRRORS);
  const uniq = [...new Set(candidates.map(normBase).filter(Boolean))];
  dynamicMirrors = [...new Set([...uniq, ...BASE_MIRRORS])];
  for (const c of uniq) {
    try {
      const u = new URL(`config/urls?version_code=${VERSION_CODE}&is_beta=false`, c);
      const r = await fetch(u, { headers: apiHeaders(), signal: AbortSignal.timeout(4500) });
      syncServerTime(r.headers.get('date'));
      const buf = Buffer.from(await r.arrayBuffer());
      if (r.ok && !isHtmlOrNonJson(r, buf)) {
        const j = JSON.parse(buf.toString('utf8'));
        const list = j && Array.isArray(j.api_urls) ? j.api_urls.map(normBase).filter(Boolean) : [];
        if (list.length) dynamicMirrors = [...new Set([c, ...list, ...dynamicMirrors])];
        if (!mirrorPinned) apiBase = c;
        return apiBase;
      }
    } catch (_) { /* пробуем следующий */ }
  }
  return apiBase;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });

// Последние ошибки прокси (для диагностики: GET /__errors)
const errorLog = [];
function logError(entry) {
  const e = { at: new Date().toISOString(), ...entry };
  errorLog.push(e);
  if (errorLog.length > 200) errorLog.shift();
  console.error('[proxy]', JSON.stringify(e));
}

// Запрос к бекенду с повторами при кратковременных сбоях, переключением зеркала и коротким кэшем чтения.
const RETRY_DELAYS = [200, 600];
const MIRROR_RETRY_DELAYS = [150, 350, 700, 1100];
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'ETIMEDOUT', 'TimeoutError']);
const REPEATABLE_POST = /\/(filter\/|discover\/|search\/|channel\/all\/|channel\/\d+\/article\/all\/|auth\/(google|vk|telegram|yandex|signIn|qr\/(create|status)))/;
const CACHEABLE_READ_POST = /\/(filter\/|discover\/|search\/|channel\/all\/|channel\/\d+\/article\/all\/)/;
const MUTATING_GET = /\/(add|delete|edit|vote|pin|unpin|read|send|remove|hide|random|subscribe|unsubscribe)(\/|$)/;
const LONG_TTL_API = /\/(config\/toggles|schedule|type\/all|episode\/\d+)/;

const inflightApi = new Map();
const apiRespCache = new Map(); // key → { at, ttl, status, ct, buf, gz }
const API_CACHE_MAX = 240;

function mirrorList() {
  if (process.env.ANIXART_API_BASE) return [normBase(apiBase)];
  return [...new Set([apiBase, ...dynamicMirrors, ...BASE_MIRRORS].map(normBase).filter(Boolean))];
}

function apiCacheTtl(pathname) {
  if (LONG_TTL_API.test(pathname)) return 60000;
  if (/\/(discover\/|filter\/|release\/\d+|related\/|collection\/|channel\/)/.test(pathname)) return 25000;
  return 12000;
}

async function fetchUpstream(relPath, opts, headerFactory) {
  const bases = mirrorList();
  const firstTarget = new URL(relPath, bases[0]);
  const isSignIn = /\/auth\/signIn$/.test(firstTarget.pathname);
  const isQrCreate = /\/auth\/qr\/create$/.test(firstTarget.pathname);
  const isAuth = /\/auth\//.test(firstTarget.pathname);
  const idempotent = opts.method === 'GET' || opts.method === 'HEAD' || REPEATABLE_POST.test(firstTarget.pathname);
  const delays = process.env.ANIXART_API_BASE ? RETRY_DELAYS : MIRROR_RETRY_DELAYS;
  const maxAttempts = process.env.ANIXART_API_BASE ? delays.length : Math.max(delays.length, bases.length);
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= maxAttempts;
    const base = bases[attempt % bases.length];
    const target = new URL(relPath, base);
    const reqOpts = headerFactory ? { ...opts, headers: headerFactory() } : opts;
    try {
      const r = await fetch(target, { ...reqOpts, signal: AbortSignal.timeout(idempotent ? 10000 : 25000) });
      syncServerTime(r.headers.get('date'));
      const buf = Buffer.from(await r.arrayBuffer());
      const badJson = r.ok && isHtmlOrNonJson(r, buf);
      const retryStatus = [429, 502, 503, 504].includes(r.status) || (!process.env.ANIXART_API_BASE && (r.status === 403 || r.status === 500));
      if (idempotent && !last && (retryStatus || badJson)) {
        logError({ path: target.pathname, host: target.host, status: r.status, badJson: badJson || undefined, retry: attempt + 1 });
        const ra = Number(r.headers.get('retry-after'));
        const delay = r.status === 429 && Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1000) : delays[Math.min(attempt, delays.length - 1)];
        await new Promise((ok) => setTimeout(ok, delay));
        continue;
      }
      // На auth/signIn и auth/qr/create при code=1 или пустом QR пробуем следующее зеркало (и обновлённую синхронизацию часов)
      if (!last && r.ok && !badJson && (isSignIn || isQrCreate || isAuth) && bases.length > 1) {
        try {
          const j = JSON.parse(buf.toString('utf8'));
          const retrySignIn = isSignIn && j && j.code === 1;
          const retryQr = isQrCreate && (!j || (j.code !== 0 && j.code !== 6) || (j.code === 0 && (!j.key || !j.secret)));
          if (retrySignIn || retryQr) {
            logError({ path: target.pathname, host: target.host, apiCode: j && j.code, retry: attempt + 1 });
            await new Promise((ok) => setTimeout(ok, delays[Math.min(attempt, delays.length - 1)]));
            continue;
          }
        } catch (_) { /* не JSON */ }
      }
      if (r.ok && !badJson && base !== apiBase && !process.env.ANIXART_API_BASE) apiBase = base;
      return { r, buf, target };
    } catch (e) {
      const code = (e && e.cause && e.cause.code) || (e && e.name) || '';
      if (last || !(idempotent || CONNECT_ERRORS.has(code))) throw e;
      logError({ path: target.pathname, host: target.host, error: String(e && e.message || e), cause: code, retry: attempt + 1 });
    }
    await new Promise((ok) => setTimeout(ok, delays[Math.min(attempt, delays.length - 1)]));
  }
}

function sendMaybeGzip(req, res, status, buf, headers, cachedEntry = null) {
  const ae = String(req.headers['accept-encoding'] || '');
  if (buf.length >= 1024) {
    if (/\bbr\b/i.test(ae) && typeof zlib.brotliCompressSync === 'function') {
      const br = cachedEntry
        ? (cachedEntry.br || (cachedEntry.br = zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })))
        : zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
      if (br.length < buf.length) {
        return send(res, status, br, { ...headers, 'Content-Encoding': 'br', Vary: 'Accept-Encoding' });
      }
    }
    if (/\bgzip\b/i.test(ae)) {
      const gz = cachedEntry
        ? (cachedEntry.gz || (cachedEntry.gz = zlib.gzipSync(buf, { level: 5 })))
        : zlib.gzipSync(buf, { level: 5 });
      if (gz.length < buf.length) {
        return send(res, status, gz, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      }
    }
  }
  return send(res, status, buf, headers);
}

async function handleApi(req, res, url) {
  const t0 = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - t0;
    if (res.statusCode >= 400 || ms > 3000) logError({ path: url.pathname, status: res.statusCode, ms });
  });
  const relPath = url.pathname.replace(/^\/api\//, '') + url.search;
  const ct = req.headers['content-type'];
  const apiVer = req.headers['x-api-version'];
  const makeHeaders = () => {
    const headers = apiHeaders();
    if (ct) headers['Content-Type'] = ct;
    if (apiVer) headers['API-Version'] = apiVer;
    return headers;
  };
  const opts = { method: req.method, redirect: 'follow' };
  let bodyBuf = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    bodyBuf = await readBody(req);
    // Мобильный клиент всегда шлёт тело POST, даже пустое
    opts.body = bodyBuf;
  }

  const isCacheableGet = req.method === 'GET' && !MUTATING_GET.test(url.pathname);
  const isCacheablePost = req.method === 'POST' && CACHEABLE_READ_POST.test(url.pathname);
  const cacheable = isCacheableGet || isCacheablePost;
  const bodyKey = isCacheablePost && bodyBuf ? bodyBuf.toString('utf8') : '';
  const cacheKey = cacheable ? `${req.method}|${relPath}|${apiVer || ''}|${bodyKey}` : null;

  if (!cacheable && !url.pathname.includes('/auth/qr/')) {
    apiRespCache.clear();
  }

  if (cacheKey) {
    const hit = apiRespCache.get(cacheKey);
    if (hit && Date.now() - hit.at < hit.ttl) {
      return sendMaybeGzip(req, res, hit.status, hit.buf, { 'Content-Type': hit.ct }, hit);
    }
    if (hit) apiRespCache.delete(cacheKey);
  }

  let promise = cacheKey ? inflightApi.get(cacheKey) : null;
  if (!promise) {
    promise = fetchUpstream(relPath, opts, makeHeaders);
    if (cacheKey) {
      inflightApi.set(cacheKey, promise);
      promise.finally(() => { if (inflightApi.get(cacheKey) === promise) inflightApi.delete(cacheKey); });
    }
  }
  const { r, buf, target } = await promise;
  if (target.pathname.endsWith('/config/toggles')) {
    try { setCodecProfile(JSON.parse(buf.toString('utf8')).codecProfile); } catch (_) { /* ignore */ }
  }
  const outCt = r.headers.get('content-type') || 'application/json; charset=utf-8';
  let entry = null;
  if (cacheKey && r.ok && buf.length < 512 * 1024) {
    entry = { at: Date.now(), ttl: apiCacheTtl(url.pathname), status: r.status, ct: outCt, buf, gz: null };
    apiRespCache.delete(cacheKey);
    apiRespCache.set(cacheKey, entry);
    if (apiRespCache.size > API_CACHE_MAX) apiRespCache.delete(apiRespCache.keys().next().value);
  }
  sendMaybeGzip(req, res, r.status, buf, { 'Content-Type': outCt }, entry);
}

// Открывается ли страница видео (веб-плеер, видео аниме): статус ответа сайта. Sibnet, например, целиком закрыт для
// IP вне России (403 «Request forbidden by administrative rules») — тогда вместо белой страницы с 403 приложение
// объясняет, в чём дело. Только http(s), без тела ответа
async function handleProbe(req, res, url) {
  const target = url.searchParams.get('url') || '';
  if (!/^https?:\/\//i.test(target)) return sendJson(res, 400, { error: 'url required' });
  try {
    const r = await fetch(target, { method: 'GET', redirect: 'follow', headers: { 'User-Agent': PLAYER_UA, Range: 'bytes=0-0' }, signal: AbortSignal.timeout(8000) });
    try { await r.body?.cancel(); } catch { /* тело не нужно */ }
    sendJson(res, 200, { status: r.status, host: new URL(r.url || target).host });
  } catch (e) { sendJson(res, 200, { status: 0, error: String(e.message || e) }); }
}

async function handleParse(req, res, url) {
  const target = url.searchParams.get('url');
  if (!target) return sendJson(res, 400, { error: 'url required' });
  try {
    const result = await parse(target, { sibnetUserAgent: url.searchParams.get('sibnet_ua') || '' });
    sendJson(res, 200, result);
  } catch (e) {
    sendJson(res, 200, { error: String(e && e.message || e), playback: {}, download: {} });
  }
}

async function handleFallbackEpisodes(req, res, url) {
  try {
    const data = await findFallbackEpisodes({
      title: url.searchParams.get('title') || '',
      orig: url.searchParams.get('orig') || '',
      alt: url.searchParams.get('alt') || '',
      year: Number(url.searchParams.get('year') || 0),
    });
    sendJson(res, 200, data);
  } catch (e) {
    sendJson(res, 200, { found: false, error: String(e && e.message || e), types: [], sources: [], episodes: [] });
  }
}

async function handleSkipMarks(req, res, url) {
  try {
    const data = await lookupExternalSkipMarksDetailed({
      title: url.searchParams.get('title') || '',
      orig: url.searchParams.get('orig') || '',
      alt: url.searchParams.get('alt') || '',
      episode: Number(url.searchParams.get('episode') || 0),
      duration: Number(url.searchParams.get('duration') || 0),
      year: Number(url.searchParams.get('year') || 0),
      malId: Number(url.searchParams.get('mal_id') || 0),
      dub: url.searchParams.get('dub') || '',
      source: url.searchParams.get('source') || '',
      episodesTotal: Number(url.searchParams.get('episodes_total') || 0),
      opStart: url.searchParams.get('op_start'),
      edStart: url.searchParams.get('ed_start'),
    });
    sendJson(res, 200, data);
  } catch (e) {
    sendJson(res, 200, { skip: null, malId: null, source: null, error: String(e && e.message || e) });
  }
}

// Встроенный плеер: User-Agent Chrome/96 + Referer + Cookie (если есть)
const PLAYER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/96.0.4664.45 Safari/537.36';
const STREAM_IDLE_MS = 12000;

function streamUrl(u, p) {
  let s = `/stream?url=${encodeURIComponent(u)}`;
  if (p.referer) s += `&referer=${encodeURIComponent(p.referer)}`;
  if (p.ua) s += `&ua=${encodeURIComponent(p.ua)}`;
  if (p.cookie) s += `&cookie=${encodeURIComponent(p.cookie)}`;
  return s;
}

function rewritePlaylist(text, base, p) {
  const abs = (u) => new URL(u, base).toString();
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${streamUrl(abs(u), p)}"`);
    }
    return streamUrl(abs(t), p);
  }).join('\n');
}

async function handleStream(req, res, url) {
  const target = url.searchParams.get('url');
  if (!target) return send(res, 400, 'url required');
  const p = {
    referer: url.searchParams.get('referer') || '',
    ua: url.searchParams.get('ua') || '',
    cookie: url.searchParams.get('cookie') || '',
  };
  const headers = { 'User-Agent': p.ua || PLAYER_UA };
  if (p.referer) headers.Referer = p.referer;
  if (p.cookie) headers.Cookie = p.cookie;
  if (req.headers.range) headers.Range = req.headers.range;
  headers['Accept-Encoding'] = 'identity'; // fetch иначе распакует gzip и content-length разойдётся с телом
  // Узлы CDN (Kodik — p12/p13.solodcdn.com…) временами подвисают посреди сегмента: без своего таймаута hls.js ждал
  // до 120 с (maxLoadTimeMs), и видео стояло. Тишина дольше STREAM_IDLE_MS — обрываем, клиент повторит запрос
  const ac = new AbortController();
  let timer = null;
  const idle = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(new Error('upstream idle')), STREAM_IDLE_MS); };
  res.on('close', () => { clearTimeout(timer); ac.abort(); }); // ответ отдан или клиент ушёл
  let r;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= RETRY_DELAYS.length;
    idle();
    try {
      r = await fetch(target, { headers, redirect: 'follow', signal: ac.signal });
      if (last || r.status < 500) break;
      logError({ path: '/stream', host: new URL(target).host, status: r.status, retry: attempt + 1 });
      r.body?.cancel().catch(() => {});
    } catch (e) {
      if (res.destroyed) return; // клиент ушёл (переключил серию, перемотал)
      if (last) throw e;
      logError({ path: '/stream', host: new URL(target).host, error: String(e && e.message || e), cause: String(e && e.cause && e.cause.code || ''), retry: attempt + 1 });
    }
    await new Promise((ok) => setTimeout(ok, RETRY_DELAYS[attempt]));
  }
  const ctype = r.headers.get('content-type') || '';
  const finalUrl = r.url || target;
  // Kodik отдаёт «…:hls:manifest.m3u8» с Content-Type video/MP2T, поэтому смотрим и на путь
  if (/mpegurl/i.test(ctype) || /\.m3u8(\?|$)/i.test(new URL(finalUrl).pathname + new URL(finalUrl).search)) {
    const text = await r.text();
    clearTimeout(timer);
    if (text.startsWith('#EXTM3U')) {
      return send(res, r.status, rewritePlaylist(text, finalUrl, p), {
        'Content-Type': 'application/vnd.apple.mpegurl', 'Access-Control-Allow-Origin': '*',
      });
    }
    return send(res, r.status, text, { 'Content-Type': ctype || 'text/plain' });
  }
  const out = { 'Access-Control-Allow-Origin': '*' };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
    const v = r.headers.get(h);
    if (v) out[h] = v;
  }
  if (r.headers.get('content-encoding')) delete out['content-length'];
  res.writeHead(r.status, out);
  if (!r.body) { clearTimeout(timer); return res.end(); }
  const reader = r.body.getReader();
  try {
    for (;;) {
      idle(); // ждём только CDN: пока клиент не забирает данные (буфер видео полон), таймер стоит
      const { done, value } = await reader.read();
      clearTimeout(timer);
      if (done) break;
      if (!res.write(Buffer.from(value))) await new Promise((ok) => res.once('drain', ok));
    }
  } catch (e) {
    // Обрыв посреди сегмента: обычный конец ответа выглядел бы как целый (укороченный) сегмент — hls.js
    // принимал его, в буфере появлялась дыра, и видео вставало. Рвём соединение — клиент видит ошибку и повторяет
    if (!res.destroyed) logError({ path: '/stream', host: new URL(target).host, error: String(e && e.message || e), midStream: true });
    clearTimeout(timer);
    return res.destroy();
  }
  clearTimeout(timer);
  res.end();
}

// Сторонний плеер (mpv/VLC) с теми же Referer и Cookie, заголовок окна — название серии.
// На ПК запускаем mpv или VLC с теми же заголовками.
function findPlayer(custom) {
  const { execFileSync } = require('child_process');
  const candidates = [];
  if (custom) candidates.push(custom);
  const lookup = process.platform === 'win32' ? 'where' : 'which';
  for (const name of ['mpv', 'vlc']) {
    try {
      const out = execFileSync(lookup, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      candidates.push(...out.split(/\r?\n/).filter(Boolean));
    } catch (_) { /* нет в PATH */ }
  }
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
      'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe',
      'C:\\Program Files\\mpv\\mpv.exe',
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/mpv.app/Contents/MacOS/mpv',
      '/Applications/VLC.app/Contents/MacOS/VLC',
      '/opt/homebrew/bin/mpv',
      '/usr/local/bin/mpv',
    );
  } else {
    candidates.push('/usr/bin/mpv', '/usr/local/bin/mpv', '/usr/bin/vlc', '/snap/bin/vlc');
  }
  return candidates.find((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || null;
}

// Где сейчас сторонний плеер (для «Продолжить» и синхронизации истории): mpv отвечает по своему каналу команд
// (--input-ipc-server), VLC — встроенным HTTP-интерфейсом на свободном локальном порту с одноразовым паролем.
// Опрос раз в 3 с, пока плеер открыт; приложение забирает последнее место через /external/status?id=
// (player.js trackExternal). Не ответил плеер — место просто не обновляется, запуск от этого не зависит
const extSessions = new Map(); // id → { pos, dur (с), done }
const EXT_POLL = 3000;
function trackMpv(s, pipe) {
  let sock = null; let buf = ''; let tries = 0;
  const connect = () => {
    if (s.done) return;
    sock = net.connect(pipe);
    sock.on('connect', () => { tries = 0; });
    sock.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try {
          const m = JSON.parse(buf.slice(0, i));
          if (m.request_id === 1 && typeof m.data === 'number') s.pos = m.data;
          if (m.request_id === 2 && typeof m.data === 'number') s.dur = m.data;
        } catch (_) { /* не наше */ }
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => { sock = null; if (!s.done && tries++ < 20) setTimeout(connect, 500); }); // канал ещё не создан — ждём
  };
  connect();
  const timer = setInterval(() => {
    if (s.done) { clearInterval(timer); sock?.destroy(); return; }
    sock?.write('{"command":["get_property","time-pos"],"request_id":1}\n{"command":["get_property","duration"],"request_id":2}\n');
  }, EXT_POLL);
}
function trackVlc(s, port, password) {
  const auth = `Basic ${Buffer.from(`:${password}`).toString('base64')}`;
  const timer = setInterval(async () => {
    if (s.done) { clearInterval(timer); return; }
    try {
      const r = await fetch(`http://127.0.0.1:${port}/requests/status.json`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      if (j.length > 0) { s.pos = j.time; s.dur = j.length; }
    } catch (_) { /* VLC ещё запускается или уже закрыт */ }
  }, EXT_POLL);
}
const freePort = () => new Promise((ok) => { const srv = net.createServer().listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => ok(p)); }); });

async function handleExternal(req, res) {
  const { url, referer, cookie, title, player, start } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
  if (!url) return sendJson(res, 400, { ok: false, error: 'url required' });
  const exe = findPlayer(player);
  if (!exe) return sendJson(res, 200, { ok: false, error: 'Сторонний плеер не найден (установите mpv или VLC)' });
  const ua = PLAYER_UA;
  const isVlc = /vlc/i.test(path.basename(exe));
  const at = Math.floor(Number(start) || 0); // с какой секунды (продолжить серию с того же места)
  const id = crypto.randomBytes(8).toString('hex');
  const s = { pos: null, dur: null, done: false };
  const vlcPort = isVlc ? await freePort() : 0; const vlcPass = crypto.randomBytes(12).toString('hex');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\anix-mpv-${id}` : path.join(os.tmpdir(), `anix-mpv-${id}`);
  const args = isVlc
    ? [url, `--http-referrer=${referer || ''}`, `--http-user-agent=${ua}`, `--meta-title=${title || ''}`, ...(at > 0 ? [`--start-time=${at}`] : []),
      '--extraintf=http', '--http-host=127.0.0.1', `--http-port=${vlcPort}`, `--http-password=${vlcPass}`]
    : [url, `--referrer=${referer || ''}`, `--user-agent=${ua}`, `--force-media-title=${title || ''}`,
      ...(cookie ? [`--http-header-fields=Cookie: ${cookie}`] : []), ...(at > 0 ? [`--start=${at}`] : []), `--input-ipc-server=${pipe}`];
  const { spawn } = require('child_process');
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => { s.done = true; });
  child.on('exit', () => { s.done = true; setTimeout(() => extSessions.delete(id), 60000); });
  child.unref();
  extSessions.set(id, s);
  if (isVlc) trackVlc(s, vlcPort, vlcPass); else trackMpv(s, pipe);
  sendJson(res, 200, { ok: true, player: exe, id });
}

// Соцвход: /social/request?provider= → параметры окна; /social/exchange (POST) → токен для auth/<provider>
async function handleSocial(req, res, url) {
  const provider = url.searchParams.get('provider');
  try {
    // Google — в системном браузере (см. social.startBrowserLogin)
    if (url.pathname === '/social/google/start') {
      const n = social.startBrowserLogin();
      // localhost, а не 127.0.0.1: в разрешённых доменах Firebase-проекта есть только localhost
      const port = String(req.headers.host || '').split(':').pop();
      return sendJson(res, 200, { n, url: `http://localhost:${port}/google-auth.html?n=${n}` });
    }
    if (url.pathname === '/social/google/config') return sendJson(res, 200, social.googleWebConfig());
    if (url.pathname === '/social/google/result' && req.method === 'POST') {
      const { n, idToken, email } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      return sendJson(res, 200, { ok: social.finishBrowserLogin(n, { idToken, email }) });
    }
    if (url.pathname === '/social/google/wait') {
      const r = await social.waitBrowserLogin(url.searchParams.get('n'));
      return sendJson(res, 200, r || { pending: true });
    }
    if (url.pathname === '/social/request') {
      return sendJson(res, 200, social.authRequest(provider));
    }
    if (url.pathname === '/social/exchange' && req.method === 'POST') {
      const params = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = await social.exchange(provider, params);
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    return sendJson(res, 200, { error: String(e && e.message || e) });
  }
}

const staticCache = new Map();
const GZIPPABLE_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);
const IMMUTABLE_PREFIXES = ['/fonts/', '/icons/', '/vendor/', '/lottie/'];
const STAT_FRESH_MS = process.env.ANIX_PACKAGED ? 60000 : 1000;

function cacheControlFor(p) {
  if (IMMUTABLE_PREFIXES.some((pre) => p.startsWith(pre)) || p === '/icon.png') return 'public, max-age=31536000, immutable';
  return 'no-cache';
}

function sendStaticEntry(req, res, p, entry) {
  const cc = cacheControlFor(p);
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, { ETag: entry.etag, 'Cache-Control': cc, Vary: 'Accept-Encoding' });
    res.end();
    return;
  }
  const ae = String(req.headers['accept-encoding'] || '');
  let body = entry.raw;
  let enc = '';
  if (entry.br && /\bbr\b/i.test(ae)) { body = entry.br; enc = 'br'; }
  else if (entry.gz && /\bgzip\b/i.test(ae)) { body = entry.gz; enc = 'gzip'; }
  const headers = {
    'Content-Type': entry.mime,
    'Content-Length': body.length,
    ETag: entry.etag,
    'Cache-Control': cc,
    Vary: 'Accept-Encoding',
  };
  if (enc) headers['Content-Encoding'] = enc;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function handleStatic(req, res, url) {
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'bad request'); }
  if (p === '/' || !path.extname(p)) p = '/index.html'; // SPA history fallback
  const file = path.resolve(PUBLIC_DIR, '.' + p);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'forbidden');
  const cached = staticCache.get(file);
  const now = Date.now();
  if (cached && now - cached.checkedAt < STAT_FRESH_MS) {
    return sendStaticEntry(req, res, p, cached);
  }
  fs.stat(file, (statErr, st) => {
    if (statErr || !st.isFile()) return send(res, 404, 'not found');
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      cached.checkedAt = now;
      return sendStaticEntry(req, res, p, cached);
    }
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'not found');
      const ext = path.extname(file).toLowerCase();
      const mime = MIME[ext] || 'application/octet-stream';
      const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      let gz = null;
      let br = null;
      if (GZIPPABLE_EXT.has(ext) && data.length >= 512) {
        try {
          const compGz = zlib.gzipSync(data, { level: 6 });
          if (compGz.length < data.length) gz = compGz;
        } catch { /* fallback */ }
        if (typeof zlib.brotliCompressSync === 'function') {
          try {
            const compBr = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
            if (compBr.length < data.length) br = compBr;
          } catch { /* fallback */ }
        }
      }
      const entry = { mtimeMs: st.mtimeMs, size: st.size, checkedAt: now, etag, mime, raw: data, gz, br };
      if (staticCache.size > 500) staticCache.delete(staticCache.keys().next().value);
      staticCache.set(file, entry);
      sendStaticEntry(req, res, p, entry);
    });
  });
}

function prewarmStaticAssets() {
  const hot = ['/index.html', '/css/app.css', '/strings.json', '/js/app.js', '/js/layout.js', '/js/api.js', '/js/ui.js', '/js/store.js'];
  for (const p of hot) {
    const file = path.resolve(PUBLIC_DIR, '.' + p);
    fs.stat(file, (statErr, st) => {
      if (statErr || !st.isFile()) return;
      fs.readFile(file, (err, data) => {
        if (err) return;
        const ext = path.extname(file).toLowerCase();
        const mime = MIME[ext] || 'application/octet-stream';
        const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
        let gz = null;
        let br = null;
        if (GZIPPABLE_EXT.has(ext) && data.length >= 512) {
          try { const c = zlib.gzipSync(data, { level: 6 }); if (c.length < data.length) gz = c; } catch { /* ignore */ }
          if (typeof zlib.brotliCompressSync === 'function') {
            try { const c = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }); if (c.length < data.length) br = c; } catch { /* ignore */ }
          }
        }
        staticCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, checkedAt: Date.now(), etag, mime, raw: data, gz, br });
      });
    });
  }
}

const ROOT_DIR = path.join(__dirname, '..');
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32Buf(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32Buf(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function handleIconsDownload(res, pathname) {
  const fileName = pathname.slice('/__icons/'.length);
  const map = {
    'icon.png': { file: path.join(ROOT_DIR, 'build', 'icon.png'), mime: 'image/png' },
    'icon.ico': { file: path.join(ROOT_DIR, 'build', 'icon.ico'), mime: 'image/x-icon' },
    'icon.icns': { file: path.join(ROOT_DIR, 'build', 'icon.icns'), mime: 'image/icns' },
    'icon.svg': { file: path.join(ROOT_DIR, 'build', 'icon.svg'), mime: 'image/svg+xml' },
    'AppIcon-1024.png': { file: path.join(ROOT_DIR, 'ios', 'AnixApp', 'Assets.xcassets', 'AppIcon.appiconset', 'AppIcon-1024.png'), mime: 'image/png' },
  };
  if (fileName === 'navixone-icons.zip') {
    const entries = [];
    for (const [name, meta] of Object.entries(map)) {
      if (fs.existsSync(meta.file)) entries.push({ name, data: fs.readFileSync(meta.file) });
    }
    const linuxDir = path.join(ROOT_DIR, 'build', 'icons');
    if (fs.existsSync(linuxDir)) {
      for (const f of fs.readdirSync(linuxDir)) {
        if (f.endsWith('.png')) entries.push({ name: `icons/${f}`, data: fs.readFileSync(path.join(linuxDir, f)) });
      }
    }
    const zip = buildZip(entries);
    return send(res, 200, zip, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="navixone-icons.zip"',
    });
  }
  const hit = map[fileName];
  if (!hit || !fs.existsSync(hit.file)) return send(res, 404, 'not found');
  return send(res, 200, fs.readFileSync(hit.file), {
    'Content-Type': hit.mime,
    'Content-Disposition': `attachment; filename="${fileName}"`,
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (url.pathname === '/parse') return await handleParse(req, res, url);
      if (url.pathname === '/fallback/episodes') return await handleFallbackEpisodes(req, res, url);
      if (url.pathname === '/skip-marks') return await handleSkipMarks(req, res, url);
      if (url.pathname === '/probe') return await handleProbe(req, res, url);
      if (url.pathname === '/stream') return await handleStream(req, res, url);
      if (url.pathname === '/external' && req.method === 'POST') return await handleExternal(req, res);
      if (url.pathname === '/external/status') { const s = extSessions.get(url.searchParams.get('id')); return sendJson(res, s ? 200 : 404, s || { done: true }); }
      if (url.pathname.startsWith('/social/')) return await handleSocial(req, res, url);
      if (url.pathname.startsWith('/ai/')) return await ai.handleAi(req, res, url);
      if (url.pathname.startsWith('/mcp/')) return await ai.handleMcp(req, res, url);
      if (url.pathname.startsWith('/discord/')) return await discord.handleDiscord(req, res, url, { readBody, sendJson });
      if (url.pathname.startsWith('/__icons/')) return handleIconsDownload(res, url.pathname);
      if (url.pathname === '/__api-mirror') {
        if (req.method === 'POST') {
          let body = {};
          try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}') || {}; } catch (_) { body = {}; }
          const list = mirrorList();
          const reqBase = normBase(body.base);
          if (reqBase && list.includes(reqBase)) apiBase = reqBase;
          else if (list.length > 1) apiBase = list[1];
          mirrorPinned = true;
          apiRespCache.clear();
        }
        return sendJson(res, 200, { apiBase, mirrors: mirrorList() });
      }
      if (url.pathname === '/__info') return sendJson(res, 200, { apiBase, mirrors: mirrorList(), versionCode: VERSION_CODE, appVersion: require('../package.json').version });
      if (url.pathname === '/__features') return sendJson(res, 200, { ...config.features(), discord: discord.configured() });
      if (url.pathname === '/__errors') return sendJson(res, 200, errorLog);
      return handleStatic(req, res, url);
    } catch (e) {
      logError({ path: url.pathname, error: String(e && e.message || e), cause: String(e && e.cause && (e.cause.code || e.cause.message) || '') });
      if (!res.headersSent) sendJson(res, 502, { code: -1, error: String(e && e.message || e) });
      else res.end();
    }
  });
}

async function start(port = Number(process.env.PORT) || 8371, host = '127.0.0.1') {
  // Выбор быстрого зеркала в фоне: сервер поднимается за миллисекунды, не ожидая сетевого зонда
  resolveApiBase().catch(() => {});
  const server = createServer();
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.on('connection', (sock) => { try { sock.setNoDelay(true); } catch { /* ignore */ } });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, ok);
  });
  const actual = server.address().port;
  ai.setPort(actual);
  setImmediate(prewarmStaticAssets);
  server.on('close', () => { ai.shutdown(); discord.shutdown(); });
  return { server, port: actual, url: `http://${host}:${actual}/`, apiBase };
}

module.exports = { start };

if (require.main === module) {
  start().then(({ url, apiBase: b }) => {
    console.log(`NavixOne: ${url}  (API: ${b})`);
    if (process.argv.includes('--open')) {
      require('child_process').exec(`start "" "${url}"`);
    }
  }).catch((e) => { console.error(e); process.exit(1); });
}
