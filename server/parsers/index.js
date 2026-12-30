'use strict';
// Парсеры видеоисточников (11 штук).
// Результат: { playback: {quality: url}, download: {quality: url}, referer, cookie }
// playback — для плеера, download — для скачивания (отличается только у Kodik).
const crypto = require('crypto');
const config = require('../config');
const { parseKodikSkipButton, skipFromLibriaEpisode, inferConsistentEnding, sanitizeSkipMarks } = require('./skip-marks');

// Источник с ключом, которого нет в конфиге (server/config.js)
function needKey(name, value) {
  if (!value) throw new Error(`Источник ${name} недоступен в этой сборке: нет ключа в config.local.json`);
  return value;
}

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9';
const ACCEPT_LANG = 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7';

const KODIK = ['kodik.cc', 'kodik.info', 'aniqit.com', 'kodikplayer.com'];
const STUDIOMIR = ['studiomir.club', 'api.studiomir.club'];
const MYVI = ['www.myvi.top', 'myvi.top'];
const ALLVIDEO = ['secvideo1.online', 'csst.online', 'sstrge.online'];
const ANILIBRIA = ['anilibria.tv', 'new.anilib.one', 'anixart.libria.fun', 'anilibria.top', 'aniliberty.top'];
const VKVIDEO = ['vkvideo.ru', 'vk.com'];
const RUTUBE = ['rutube.ru'];
const OKRU = ['ok.ru', 'm.ok.ru'];

// Безопасный таймаут для старых WebView (Android < 103 / iOS < 16), где нет AbortSignal.timeout
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  if (typeof AbortController === 'undefined') return undefined;
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(new Error('Timeout')), ms);
  if (id && typeof id.unref === 'function') id.unref();
  return ctrl.signal;
}

// Запрос: новый клиент, таймаут 20 с, UA по умолчанию, тело возвращается при любом статусе.
async function request(url, { follow = true, headers = {}, form = null, ua = '' } = {}) {
  const h = { 'User-Agent': ua || DEFAULT_UA, Accept: ACCEPT, 'Accept-Language': ACCEPT_LANG, ...headers };
  const opts = { headers: h, redirect: follow ? 'follow' : 'manual', signal: timeoutSignal(20000) };
  if (form && Object.keys(form).length) {
    opts.method = 'POST';
    h['Content-Type'] = 'application/x-www-form-urlencoded';
    opts.body = new URLSearchParams(form).toString();
  }
  return fetch(url, opts);
}
async function getText(url, opts) { try { const r = await request(url, opts); return await r.text(); } catch { return ''; } }
async function getLocation(url, headers = {}, ua = '') {
  try { const r = await request(url, { follow: false, headers, ua }); return r.headers.get('location'); } catch { return null; }
}

// skip — таймкоды опенинга/эндинга { opening, ending } (skip-marks.js), если источник их отдаёт
class Result {
  constructor(input) { this.input = input; this.playback = {}; this.download = {}; this.cookie = ''; this.referer = ''; this.skip = null; }
  put(k, v) { this.playback[k] = v; this.download[k] = v; }
  toJSON() {
    return { playback: this.playback, download: this.download, cookie: this.cookie, referer: this.referer || this.input, skip: this.skip };
  }
}

function replaceAll(s, a, b) { return s.split(a).join(b); }

// ---------------- Kodik ----------------
// Основной путь без токена (как в anixapp): type/id/hash из ссылки плеера → kodikplayer.com/ftor.
// Ссылки в ответе зашифрованы: буквы сдвинуты на 18 по кругу, затем base64.
// Запасной путь — API kodikres.com, если в конфиге есть kodik.token.
const KODIK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function decryptKodikSrc(src) {
  const shifted = src.replace(/[a-zA-Z]/g, (ch) => {
    const c = ch.charCodeAt(0) + 18;
    return String.fromCharCode((ch <= 'Z' ? 90 : 122) >= c ? c : c - 26);
  });
  return Buffer.from(shifted, 'base64').toString('utf8');
}

async function kodikFtor(r, page, htmlP) {
  const m = /\/(seria|video|movie|anime)\/(\d+)\/([0-9a-f]+)/i.exec(new URL(page).pathname);
  let info = m && { type: m[1], id: m[2], hash: m[3] };
  if (!info) {
    const html = await htmlP;
    const v = (k) => (new RegExp(`\\w+\\.${k}\\s=\\s'([^']+)';`).exec(html) || [])[1];
    info = { type: v('type'), id: v('id'), hash: v('hash') };
    if (!info.type || !info.id || !info.hash) return;
  }
  const ftorHosts = ['https://kodikplayer.com'];
  try {
    const pageHost = new URL(page).origin;
    if (pageHost && pageHost !== 'https://kodikplayer.com') ftorHosts.push(pageHost);
  } catch { /* ignore */ }
  let resp = null;
  for (const origin of ftorHosts) {
    try {
      const r0 = await request(`${origin}/ftor?${new URLSearchParams(info)}`, {
        ua: KODIK_UA, headers: { Referer: page, Accept: 'application/json' },
      });
      if (r0.ok) { resp = r0; break; }
    } catch { /* try next origin */ }
  }
  if (!resp || !resp.ok) return;
  const links = (await resp.json()).links || {};
  for (const q of ['360', '480', '720', '1080']) {
    let s = links[q] && links[q][0] && links[q][0].src;
    if (!s) continue;
    if (!/^(https?:)?\/\//.test(s)) s = decryptKodikSrc(s);
    if (s.startsWith('//')) s = `https:${s}`;
    if (fakeQuality(s, q)) continue;
    // прямой MP4 с CDN Kodik часто уводит на недоступный edge — берём его HLS-вариант
    if (/\.mp4$/i.test(new URL(s).pathname)) s += ':hls:manifest.m3u8';
    r.put(`${q}p`, replaceAll(s, ':hls:hls.m3u8', ':hls:manifest.m3u8'));
  }
}

// Kodik, когда качеств у серии меньше трёх, сам дописывает «720» — тем же файлом 480.mp4 (его веб-плеер так же,
// _qualitiesList): чип «Kodik · 720p» врал, а «настоящего» 720p у такой серии нет вовсе (720.mp4 — ошибка 500).
// Пункт, у которого в имени файла качество ниже заявленного, пропускаем
function fakeQuality(src, q) {
  const real = /\/(\d{3,4})\.mp4(?::hls:|$)/.exec(new URL(src).pathname);
  return !!real && Number(real[1]) < Number(q);
}

// Anixart добавляет в episode/target параметры подписи (?d=...&s=...&ip=...), из-за которых kodikplayer.com
// отдаёт страницу ошибки "Error code: ds" (709 байт) вместо плеера с parseSkipButton.
// Снимаем только подпись, сохраняя параметры выбора серии/сезона/озвучки.
const KODIK_SIG_PARAMS = ['d', 's', 'ip', 'sign', 'hash'];
function stripKodikSigParams(urlStr) {
  try {
    const u = new URL(urlStr);
    let changed = false;
    for (const k of KODIK_SIG_PARAMS) {
      if (u.searchParams.has(k)) { u.searchParams.delete(k); changed = true; }
    }
    return { url: u, cleanSearch: u.searchParams.toString() ? `?${u.searchParams.toString()}` : '', changed };
  } catch {
    return null;
  }
}

async function kodik(r) {
  const parsed = stripKodikSigParams(r.input);
  const u = parsed ? parsed.url : new URL(r.input);
  const cleanSearch = parsed ? parsed.cleanSearch : u.search;
  const page = `https://kodikplayer.com${u.pathname}${cleanSearch}`;
  // страница плеера — параллельно: без подписи Anixart, но с query-параметрами (season/episode), чтобы Kodik отдавал parseSkipButton
  const htmlP = getText(page, { ua: KODIK_UA, headers: { Referer: 'https://kodikplayer.com/' } });
  try { await kodikFtor(r, page, htmlP); } catch { /* запасной путь ниже */ }
  if (!Object.keys(r.playback).length && config.get('kodik.token')) await kodikApi(r);
  let html = await htmlP;
  r.skip = parseKodikSkipButton(html);
  const raceText = (url, ref) => Promise.race([
    getText(url, { ua: KODIK_UA, headers: { Referer: ref } }),
    new Promise((resolve) => setTimeout(() => resolve(''), 2500)),
  ]);
  if (!r.skip && cleanSearch) {
    const bareHtml = await raceText(`https://kodikplayer.com${u.pathname}`, 'https://kodikplayer.com/');
    if (bareHtml && bareHtml !== html) r.skip = parseKodikSkipButton(bareHtml);
  }
  if (!r.skip && u.host !== 'kodikplayer.com') {
    const altHtml = await raceText(`https://${u.host}${u.pathname}${cleanSearch}`, `${u.origin}/`);
    if (altHtml && altHtml !== html) r.skip = parseKodikSkipButton(altHtml);
  }
}

async function kodikApi(r) {
  const parts = r.input.split('d=');
  if (parts.length < 2) throw new Error('Kodik: нет параметра d= (нужна ссылка из episode/target)');
  const link = replaceAll(parts[0].slice(0, -1), 'https://', '//');
  const token = needKey('Kodik', config.get('kodik.token'));
  const body = await getText(`https://kodikres.com/api/video-links?p=${token}&link=${link}&d=${parts[1]}`);
  for (const q of ['360', '480', '720', '1080']) {
    const m = new RegExp(`"${q}":\\{"[sS]rc":"(.*?)"`).exec(body);
    if (!m) continue;
    let s = m[1];
    if (!/(https:\/\/|http:\/\/)/.test(s)) s = `https:${s}`;
    if (fakeQuality(s, q)) continue;
    r.playback[`${q}p`] = replaceAll(s, ':hls:hls.m3u8', ':hls:manifest.m3u8');
    r.download[`${q}p`] = replaceAll(replaceAll(s, ':hls:manifest.m3u8', ''), ':hls:hls.m3u8', '');
  }
}

// ---------------- Sibnet ----------------
async function sibnet(r, ctx) {
  const ua = ctx.sibnetUserAgent;
  const html = await getText(r.input, { ua });
  const m = /src: "(.*?)"/.exec(html);
  if (!m) return;
  let u = `https://video.sibnet.ru${m[1]}`;
  const loc = await getLocation(u, { Referer: r.input }, ua);
  if (loc) {
    const loc2 = await getLocation(`https:${loc}`, {}, ua);
    u = loc2 ? replaceAll(loc2, ':443', '') : `https:${loc}`;
  }
  r.put('Default', u);
}

// ---------------- SovetRomantica ----------------
async function sovetRomantica(r, ctx) {
  const html = await getText(r.input);
  const fm = /"file":"(.*?)"/.exec(html);
  if (!fm) return;
  const f = fm[1];
  const m3u = await getText(f, { ua: ctx.sibnetUserAgent });
  const re = /RESOLUTION=.*x(\d+)[^\n]*\r?\n([^\r\n]+)/g;
  let m;
  while ((m = re.exec(m3u))) {
    if (!['360', '480', '720', '1080'].includes(m[1])) continue;
    try {
      const resolved = new URL(m[2].trim(), f);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        r.put(`${m[1]}p`, resolved.href);
      }
    } catch { /* некорректная строка плейлиста */ }
  }
}

// ---------------- Mail.ru ----------------
async function mailru(r) {
  const idM = /embed\/(\d+)/.exec(r.input);
  if (!idM) return;
  const resp = await request(`https://my.mail.ru/+/video/meta/${idM[1]}`);
  const cookies = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
  r.cookie = cookies.length ? cookies[cookies.length - 1] : (resp.headers.get('set-cookie') || '');
  const j = await resp.json();
  for (const v of j.videos || []) {
    const rawUrl = String(v && v.url || '').trim();
    if (!rawUrl) continue;
    const normalized = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (!/^https?:\/\//i.test(normalized)) continue;
    const key = String(v.key || '');
    const q = key.includes('1080') ? '1080p' : key.includes('720') ? '720p' : key.includes('480') ? '480p' : '360p';
    r.put(q, normalized);
  }
}

// ---------------- Myvi ----------------
async function myvi(r, ctx) {
  const html = await getText(r.input, { ua: ctx.sibnetUserAgent });
  const m = /CreatePlayer\("v=(.*?)\\u0026/.exec(html);
  if (m) r.put('Default', decodeURIComponent(m[1].replace(/\+/g, ' ')));
}

// ---------------- Allvideo ----------------
function splitQualities(r, f, unescape = false) {
  const items = [...f.matchAll(/\[([0-9]+p)]([^,]+)(,|$)/g)];
  if (!items.length) return false;
  for (const it of items) {
    const val = (unescape ? replaceAll(it[2], '\\/', '/') : it[2]).trim();
    if (val && ['360p', '480p', '720p', '1080p'].includes(it[1])) r.put(it[1], val);
  }
  return true;
}
async function allvideo(r, ctx) {
  const html = await getText(r.input, { ua: ctx.sibnetUserAgent });
  const m = /file:"(.*?)"/.exec(html);
  if (!m) return;
  if (!splitQualities(r, m[1])) r.put('Default', m[1]);
}

// ---------------- AniLibria ----------------
const libriaByIdCache = new Map(); // id -> { at, data }
const LIBRIA_ID_TTL = 5 * 60 * 1000;
const LIBRIA_ID_MAX = 120;

const LIBRIA_API_HOSTS = ['https://anilibria.top', 'https://aniliberty.top'];

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchLibriaRelease(id, ua = '', reqFn = request) {
  const cached = libriaByIdCache.get(id);
  if (cached && Date.now() - cached.at < LIBRIA_ID_TTL) return cached.data;
  for (let pass = 0; pass < 2; pass++) {
    let sawRetryable = false;
    for (const host of LIBRIA_API_HOSTS) {
      try {
        const resp = await reqFn(`${host}/api/v1/anime/releases/${id}`, {
          ua: ua || DEFAULT_UA,
          headers: { Accept: 'application/json, text/plain, */*', Referer: `${host}/` },
        });
        if (resp.status === 418 || resp.status === 429 || resp.status >= 500) {
          sawRetryable = true;
          continue;
        }
        if (!resp.ok) continue;
        const j = await resp.json();
        if (j && Array.isArray(j.episodes)) {
          libriaByIdCache.delete(id);
          libriaByIdCache.set(id, { at: Date.now(), data: j });
          while (libriaByIdCache.size > LIBRIA_ID_MAX) libriaByIdCache.delete(libriaByIdCache.keys().next().value);
          return j;
        }
      } catch {
        sawRetryable = true;
      }
    }
    if (pass === 0 && sawRetryable) await delayMs(450);
    else break;
  }
  return null;
}

async function anilibria(r, ctx) {
  const reqFn = typeof ctx.libriaRequest === 'function' ? ctx.libriaRequest : request;
  const m = /id=(\d+)&ep=(\d+)/.exec(r.input);
  if (!m) return;
  const [, id, ep] = m;
  try {
    const j = await fetchLibriaRelease(id, ctx.sibnetUserAgent, reqFn);
    const eps = j?.episodes || [];
    const e = eps.find((o) => String(o.ordinal) === String(ep));
    if (e) {
      let skip = skipFromLibriaEpisode(e);
      const dur = Number(e.duration) || 0;
      if ((!skip || !skip.ending) && dur > 180) {
        const ie = inferConsistentEnding(eps);
        if (ie && Math.abs(dur - ie.duration) <= 65) {
          const start = Math.max(0, Math.round((dur - ie.fromEnd) * 10) / 10);
          const end = Math.min(dur, Math.round((start + ie.len) * 10) / 10);
          if (end - start >= 22) {
            skip = sanitizeSkipMarks({ opening: skip?.opening || null, ending: { start, end } }, dur);
          }
        }
      }
      r.skip = skip;
      if (e.hls_1080 && e.hls_1080.trim()) r.put('1080p', e.hls_1080);
      if (e.hls_720 && e.hls_720.trim()) r.put('720p', e.hls_720);
      if (e.hls_480 && e.hls_480.trim()) r.put('480p', e.hls_480);
    }
  } catch { /* fallback ниже */ }
  if (Object.keys(r.playback).length) return;
  const iframeUrls = [`https://new.anilib.one/public/iframe.php?id=${id}&ep=${ep}`];
  if (!/anixart\.libria\.fun/i.test(r.input)) iframeUrls.push(r.input);
  for (const iframeUrl of iframeUrls) {
    try {
      const resp = await reqFn(iframeUrl, { ua: ctx.sibnetUserAgent, headers: { Referer: 'https://anilibria.top/' } });
      if (!resp.ok) continue;
      const html = await resp.text();
      const fm = new RegExp(`"s${ep}".*?"file":"(.*?)"`).exec(html);
      if (fm && (splitQualities(r, fm[1], true) || fm[1])) {
        if (!Object.keys(r.playback).length) r.put('Default', replaceAll(fm[1], '\\/', '/'));
        return;
      }
    } catch { /* try next iframe */ }
  }
}

// ---------------- StudioMir ----------------
async function studiomir(r, ctx) {
  const apiKey = needKey('StudioMir', config.get('studiomir.apiKey'));
  try {
    const aniM = /[?&]ani=(\d+)/.exec(r.input);
    const epM = /[&?]ep=(\d+)/.exec(r.input);
    if (!aniM || !epM) return;
    const ani = aniM[1];
    const ep = epM[1];
    const arr = JSON.parse(await getText(`https://api.studiomir.club/api?ani=${ani}&apikey=${apiKey}`, { ua: ctx.sibnetUserAgent }));
    const list = ((arr[0] && arr[0].players && arr[0].players.tsm) || []).filter((t) => String(t.episode) === String(ep));
    const t = list.find((x) => x.type === 'TV') || list.find((x) => x.type !== 'TR') || list[0];
    if (!t) return;
    const hls = t.hls || {};
    for (const q of ['2160p', '1080p', '720p']) if (hls[q] && String(hls[q]).trim()) r.put(q, hls[q]);
    if (!Object.keys(r.playback).length && t.url && String(t.url).trim()) r.put('Default', t.url);
  } catch { /* ошибки источника проглатываются */ }
}

// ---------------- VK Video ----------------
async function vkvideo(r) {
  const clientId = needKey('VK Видео', config.get('vkVideo.clientId'));
  const clientSecret = needKey('VK Видео', config.get('vkVideo.clientSecret'));
  const s = decodeURIComponent(r.input);
  let owner; let id; let key;
  if (s.includes('video_ext.php')) {
    owner = (/[?&]oid=(-?\d+)/.exec(s) || [])[1];
    id = (/[?&]id=(\d+)/.exec(s) || [])[1];
    key = (/[?&]hash=([a-f0-9]+)/.exec(s) || [])[1];
  } else {
    let m = /(?:video|clip)(-?\d+)_(\d+)(?:_([a-f0-9]+))?/.exec(s);
    if (!m) { const z = /[?&]z=([^&]+)/.exec(s); if (z) m = /(?:video|clip)(-?\d+)_(\d+)(?:_([a-f0-9]+))?/.exec(z[1]); }
    if (m) [, owner, id, key] = m;
  }
  if (!owner || !id) return;
  const dev = crypto.randomUUID().toUpperCase();
  const ua = 'com.vk.vkvideo.prod/822 (iPhone, iOS 16.7.7, iPhone10,4, Scale/2.0) SAK/1.119';
  const tok = JSON.parse(await getText(`https://oauth.vk.com/oauth/get_anonym_token?client_id=${clientId}&client_secret=${clientSecret}&device_id=${dev}`, { ua }));
  if (!tok.token || !tok.expired_at) return;
  const resp = await request('https://api.vk.com/method/video.get', {
    ua, form: { anonymous_token: tok.token, device_id: dev, lang: 'en', v: '5.244', videos: `${owner}_${id}${key ? `_${key}` : ''}` },
  });
  const j = await resp.json();
  if (j.error) return;
  const it = j.response && j.response.items && j.response.items[0];
  if (!it || it.restriction) return;
  for (const q of [2160, 1440, 1080, 720, 480, 360]) {
    const f = it.files && it.files[`mp4_${q}`];
    if (f) r.put(`${q}p`, f);
  }
}

// ---------------- RuTube ----------------
async function rutube(r, ctx) {
  let id; let p;
  const pm = /rutube\.ru\/video\/private\/([a-f0-9]{32})(?:\?p=([^&]+))?/.exec(r.input);
  if (pm) { [, id, p] = pm; } else {
    const m = /rutube\.ru\/video\/([a-f0-9]{32})/.exec(r.input) || /rutube\.ru\/play\/embed\/([a-f0-9]{32})/.exec(r.input) || /rutube\.ru\/shorts\/([a-f0-9]{32})/.exec(r.input);
    if (m) id = m[1];
  }
  if (!id) return;
  r.referer = 'https://rutube.ru/';
  const headers = { Referer: 'https://rutube.ru/' };
  const j = JSON.parse(await getText(`https://rutube.ru/api/play/options/${id}/?no_404=true&referer&pver=v2${p ? `&p=${p}` : ''}`, { headers, ua: ctx.sibnetUserAgent }));
  if (j.detail || !j.video_balancer || (j.live_streams && j.live_streams.hls && j.live_streams.hls.length)) return;
  const m3u = await getText(j.video_balancer.m3u8, { headers, ua: ctx.sibnetUserAgent });
  const lines = m3u.split('\n');
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const res = /RESOLUTION=(\d+)x(\d+)/.exec(lines[i]);
    const next = (lines[i + 1] || '').trim();
    if (res && next && !next.startsWith('#')) variants.push({ max: Math.max(+res[1], +res[2]), url: next });
  }
  variants.sort((a, b) => b.max - a.max);
  for (const v of variants) {
    const label = v.max >= 3840 ? '2160p' : v.max >= 2560 ? '1440p' : v.max >= 1920 ? '1080p' : v.max >= 1280 ? '720p' : v.max >= 854 ? '480p' : v.max >= 640 ? '360p' : null;
    if (label) r.put(label, v.url);
  }
}

// ---------------- OK.ru ----------------
async function okru(r, ctx) {
  const html = await getText(r.input, { ua: ctx.sibnetUserAgent });
  const m = /data-options="(.*?)"/.exec(html);
  if (!m) return;
  const d = m[1].split('&quot;').join('"').split('\\"').join('"').split('\\\\').join('\\');
  if (!d.includes('"provider":"UPLOADED_ODKL"') || d.includes('"is_live":true')) return;
  const map = { hd: '720p', sd: '480p', low: '360p', full: '1080p', quad: '1440p', ultra: '2160p' };
  for (const x of d.matchAll(/"name":"(\w+)".*?"url":"(.*?)"/g)) {
    const u = replaceAll(x[2], '\\u0026', '&');
    if (u.startsWith('http') && !u.includes('disallowed') && map[x[1]]) r.put(map[x[1]], u);
  }
}

function pickParser(url) {
  const u = new URL(url);
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) throw new Error('Invalid url');
  const host = u.host;
  if (KODIK.includes(host)) return kodik;
  if (host === 'video.sibnet.ru') return sibnet;
  if (host === 'sovetromantica.com') return sovetRomantica;
  if (host === 'my.mail.ru') return mailru;
  if (MYVI.includes(host)) return myvi;
  if (ALLVIDEO.includes(host)) return allvideo;
  if (ANILIBRIA.includes(host)) return anilibria;
  if (STUDIOMIR.includes(host)) return studiomir;
  if (VKVIDEO.includes(host)) return vkvideo;
  if (RUTUBE.includes(host)) return rutube;
  if (OKRU.includes(host)) return okru;
  throw new Error('Invalid url');
}

async function parse(url, ctx = {}) {
  const fn = pickParser(url);
  const r = new Result(url);
  await fn(r, { sibnetUserAgent: ctx.sibnetUserAgent || '', libriaRequest: ctx.libriaRequest || null });
  return r.toJSON();
}

function isKodik(url) { try { return KODIK.includes(new URL(url).host); } catch { return false; } }

module.exports = { parse, isKodik, stripKodikSigParams, DEFAULT_UA };
