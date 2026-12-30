// iOS: серверный слой в WKWebView (аналог android/web/shim.js и server/index.js).
// Фронтенд ходит на /api/*, /parse, /probe, /__info, /__features, /ai/* — window.fetch обрабатывает их здесь,
// а сетевые запросы наружу идут через /__relay локального сервера (LocalServer.swift).
// Видео (/stream) с проксированием Range и переписыванием HLS (.m3u8) отдаёт LocalServer.swift.
(function () {
  'use strict';
  const nativeFetch = window.fetch.bind(window);
  const { apiHeaders, setCodecProfile, syncServerTime, VERSION_CODE } = __anixRequire('/server/sign.js');
  const { parse } = __anixRequire('/server/parsers/index.js');
  const { findFallbackEpisodes, lookupExternalSkipMarksDetailed } = __anixRequire('/server/parsers/fallback.js');
  const config = __anixRequire('/server/config.js');
  const social = __anixRequire('/server/social.js');

  const DEFAULT_API = 'https://api-s.anixsekai.com/';
  const URLS_JSON = 'https://anixhelper.github.io/pages/urls.json';
  const API_MIRRORS = [
    'https://api-s.anixsekai.com/',
    'https://api-s2.anixsekai.com/',
    'https://api.anixsekai.com/',
    'https://api.anixart.tv/',
  ];
  const PLAYER_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

  // ---------- fetch через /__relay ----------
  const utf8 = new TextEncoder();
  const b64 = (s) => { let bin = ''; for (const b of utf8.encode(s)) bin += String.fromCharCode(b); return btoa(bin); };
  const unb64 = (s) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

  class RelayHeaders {
    constructor(list) { this.list = list; }
    get(name) {
      const n = name.toLowerCase();
      const v = this.list.filter(([k]) => k === n).map(([, x]) => x);
      return v.length ? v.join(', ') : null;
    }
    has(name) { return this.get(name) != null; }
    getSetCookie() { return this.list.filter(([k]) => k === 'set-cookie').map(([, v]) => v); }
    forEach(fn) { for (const [k, v] of this.list) fn(v, k, this); }
    *entries() { yield* this.list; }
    [Symbol.iterator]() { return this.entries(); }
  }

  let key = null;
  const relayKey = () => key || (key = (window.anixIOS && window.anixIOS.relayKey && window.anixIOS.relayKey()) || window.__ANIX_IOS_KEY__ || '');

  async function relayFetch(url, opts = {}) {
    const headers = {};
    new Headers(opts.headers || {}).forEach((v, k) => { headers[k] = v; });
    const method = (opts.method || 'GET').toUpperCase();
    let body;
    if (method !== 'GET' && method !== 'HEAD' && opts.body != null) {
      const tmp = new Request('http://x/', { method: 'POST', body: opts.body, headers: opts.headers });
      if (!headers['content-type'] && tmp.headers.get('content-type')) headers['content-type'] = tmp.headers.get('content-type');
      body = await tmp.arrayBuffer();
    }
    const meta = { url: String(url), method, headers, follow: opts.redirect !== 'manual' };
    const r = await nativeFetch('/__relay', { method: 'POST', headers: { 'X-Relay': b64(JSON.stringify(meta)), 'X-Relay-Key': relayKey() }, body, signal: opts.signal });
    if (r.status === 599) {
      const e = await r.json().catch(() => ({}));
      throw new TypeError('fetch failed', { cause: { code: e.code, message: e.error } });
    }
    const status = Number(r.headers.get('X-Relay-Status'));
    const finalUrl = r.headers.get('X-Relay-Url') || String(url);
    const list = JSON.parse(unb64(r.headers.get('X-Relay-Headers') || 'W10='));
    const buf = await r.arrayBuffer();
    return {
      status, ok: status >= 200 && status < 300, statusText: '', url: finalUrl, redirected: finalUrl !== String(url),
      headers: new RelayHeaders(list),
      body: { cancel: async () => {} },
      arrayBuffer: async () => buf,
      text: async () => new TextDecoder().decode(buf),
      json: async () => JSON.parse(new TextDecoder().decode(buf)),
    };
  }
  __anixSetFetch(relayFetch);
  window.__anixRelay = relayFetch;

  // ---------- адрес бекенда (мгновенный старт из кэша, обновление в фоне) ----------
  const API_BASE_KEY = 'anixart.apiBase';
  let apiBase = (() => {
    try { const s = localStorage.getItem(API_BASE_KEY); if (s && /^https:\/\//.test(s)) return s; } catch (_) {}
    return DEFAULT_API;
  })();
  const normBase = (u) => {
    if (!u || typeof u !== 'string') return '';
    const s = u.trim();
    if (!/^https?:\/\//i.test(s)) return '';
    return s.endsWith('/') ? s : `${s}/`;
  };
  const isHtmlOrNonJson = (r, buf) => {
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html')) return true;
    const bytes = new Uint8Array(buf || 0);
    if (!bytes.length) return true;
    let i = 0;
    while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
    if (i >= bytes.length) return true;
    return bytes[i] !== 0x7b && bytes[i] !== 0x5b;
  };
  const timeoutSignal = (ms) => {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    if (typeof AbortController === 'undefined') return undefined;
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(new Error('Timeout')), ms);
    return ctrl.signal;
  };
  let dynamicMirrors = [...API_MIRRORS];
  let mirrorPinned = false;
  async function resolveApiBase() {
    const candidates = [];
    try {
      const j = await (await relayFetch(URLS_JSON, { signal: timeoutSignal(4500) })).json();
      if (j && typeof j === 'object') {
        if (j.default && j.default.api_url) candidates.push(j.default.api_url);
        for (const entry of Object.values(j)) {
          if (entry && entry.api_url) candidates.push(entry.api_url);
        }
      }
    } catch (_) { /* сеть недоступна */ }
    candidates.push(...API_MIRRORS);
    const uniq = [...new Set(candidates.map(normBase).filter(Boolean))];
    dynamicMirrors = [...new Set([...uniq, ...API_MIRRORS])];
    for (const c of uniq) {
      try {
        const u = new URL(`config/urls?version_code=${VERSION_CODE}&is_beta=false`, c);
        const r = await relayFetch(u, { headers: apiHeaders(), signal: timeoutSignal(4500) });
        if (syncServerTime) syncServerTime(r.headers.get('date'));
        const buf = await r.arrayBuffer();
        if (r.ok && !isHtmlOrNonJson(r, buf)) {
          let next = c;
          try {
            const list = JSON.parse(new TextDecoder().decode(buf)).api_urls;
            if (Array.isArray(list) && list.length) {
              const clean = list.map(normBase).filter(Boolean);
              if (clean.length) dynamicMirrors = [...new Set([c, ...clean, ...dynamicMirrors])];
            }
          } catch (_) { /* ignore */ }
          if (!mirrorPinned) {
            apiBase = next;
            try { localStorage.setItem(API_BASE_KEY, apiBase); } catch (_) {}
          }
          return;
        }
      } catch (_) { /* пробуем следующий */ }
    }
  }
  let resolved = navigator.onLine;
  let apiReady = resolved ? resolveApiBase().catch(() => {}) : Promise.resolve();
  addEventListener('online', () => { if (!resolved) { resolved = true; apiReady = resolveApiBase().catch(() => {}); } });
  const NO_NET = 'Нет подключения к интернету';

  // ---------- маршруты ----------
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  const NULL_BODY = new Set([101, 204, 205, 304]);
  const RETRY_DELAYS = [150, 350, 700, 1100];
  const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'ETIMEDOUT', 'TimeoutError', 'ERR_-1009', 'ERR_-1001']);
  const REPEATABLE_POST = /\/(filter\/|discover\/|search\/|channel\/all\/|channel\/\d+\/article\/all\/|auth\/(google|vk|telegram|yandex|signIn|qr\/(create|status)))/;
  const CACHEABLE_READ_POST = /\/(filter\/|discover\/|search\/|channel\/all\/|channel\/\d+\/article\/all\/)/;
  const MUTATING_GET = /\/(add|delete|edit|vote|pin|unpin|read|send|remove|hide|random|subscribe|unsubscribe)(\/|$)/;
  const NO_CACHE_GET = /\/(notification\/|profile\/preference\/notification\/|auth\/qr\/)/;
  const LONG_TTL_API = /\/(config\/toggles|schedule|type\/all|episode\/\d+)/;
  const inflightApi = new Map();
  const apiRespCache = new Map();
  const API_CACHE_MAX = 140;
  const mirrorList = () => [...new Set([apiBase, ...dynamicMirrors, ...API_MIRRORS].map(normBase).filter(Boolean))];
  const apiCacheTtl = (p) => (LONG_TTL_API.test(p) ? 60000 : /\/(discover\/|filter\/|release\/\d+|related\/|collection\/|channel\/)/.test(p) ? 25000 : 12000);

  async function fetchUpstream(relPath, opts, headerFactory) {
    const bases = mirrorList();
    const firstTarget = new URL(relPath, bases[0]);
    const isSignIn = /\/auth\/signIn$/.test(firstTarget.pathname);
    const isQrCreate = /\/auth\/qr\/create$/.test(firstTarget.pathname);
    const isAuth = /\/auth\//.test(firstTarget.pathname);
    const idempotent = opts.method === 'GET' || opts.method === 'HEAD' || REPEATABLE_POST.test(firstTarget.pathname);
    const maxAttempts = Math.max(RETRY_DELAYS.length, bases.length);
    for (let attempt = 0; ; attempt++) {
      const last = attempt >= maxAttempts;
      const base = bases[attempt % bases.length];
      const baseUrl = new URL(base);
      const target = new URL(relPath, baseUrl);
      if (target.origin !== baseUrl.origin) throw new Error('Invalid API path');
      const reqOpts = headerFactory ? { ...opts, headers: headerFactory() } : opts;
      try {
        const r = await relayFetch(target, { ...reqOpts, signal: timeoutSignal(idempotent ? 10000 : 25000) });
        if (syncServerTime) syncServerTime(r.headers.get('date'));
        const buf = await r.arrayBuffer();
        const badJson = r.ok && isHtmlOrNonJson(r, buf);
        if (idempotent && !last && ([403, 429, 500, 502, 503, 504].includes(r.status) || badJson)) {
          const ra = Number(r.headers.get('retry-after'));
          const delay = r.status === 429 && Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1000) : RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)];
          await new Promise((ok) => setTimeout(ok, delay));
          continue;
        }
        if (!last && r.ok && !badJson && (isSignIn || isQrCreate || isAuth) && bases.length > 1) {
          try {
            const j = JSON.parse(new TextDecoder().decode(buf));
            const retrySignIn = isSignIn && j && j.code === 1;
            const retryQr = isQrCreate && (!j || (j.code !== 0 && j.code !== 6) || (j.code === 0 && (!j.key || !j.secret)));
            if (retrySignIn || retryQr) {
              await new Promise((ok) => setTimeout(ok, RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)]));
              continue;
            }
          } catch (_) { /* ignore */ }
        }
        if (r.ok && !badJson && base !== apiBase) {
          apiBase = base;
          try { localStorage.setItem(API_BASE_KEY, apiBase); } catch (_) {}
        }
        return { r, buf, target };
      } catch (e) {
        const code = (e && e.cause && e.cause.code) || (e && e.name) || '';
        if (last || !(idempotent || CONNECT_ERRORS.has(code))) throw e;
      }
      await new Promise((ok) => setTimeout(ok, RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)]));
    }
  }

  async function api(url, req) {
    if (!navigator.onLine) return json({ code: -1, error: NO_NET }, 502);
    const relPath = url.pathname.replace(/^\/api\/+/, '') + url.search;
    const ct = req.headers.get('content-type');
    const apiVer = req.headers.get('x-api-version');
    const makeHeaders = () => {
      const headers = apiHeaders();
      if (ct) headers['Content-Type'] = ct;
      if (apiVer) headers['API-Version'] = apiVer;
      return headers;
    };
    const opts = { method: req.method };
    let bodyText = '';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const ab = await req.arrayBuffer();
      opts.body = ab;
      if (CACHEABLE_READ_POST.test(url.pathname)) bodyText = new TextDecoder().decode(ab);
    }
    const cacheable = (req.method === 'GET' && !MUTATING_GET.test(url.pathname) && !NO_CACHE_GET.test(url.pathname)) || (req.method === 'POST' && CACHEABLE_READ_POST.test(url.pathname));
    const cacheKey = cacheable ? `${req.method}|${relPath}|${apiVer || ''}|${bodyText}` : null;
    const isReadOnly = req.method === 'HEAD' || (req.method === 'GET' && !MUTATING_GET.test(url.pathname)) || (req.method === 'POST' && CACHEABLE_READ_POST.test(url.pathname));
    if (!isReadOnly && !url.pathname.includes('/auth/qr/')) apiRespCache.clear();
    if (cacheKey) {
      const hit = apiRespCache.get(cacheKey);
      if (hit && Date.now() - hit.at < hit.ttl) {
        return new Response(NULL_BODY.has(hit.status) ? null : hit.buf.slice(0), { status: hit.status, headers: { 'Content-Type': hit.ct } });
      }
      if (hit) apiRespCache.delete(cacheKey);
    }
    let resObj;
    try {
      let promise = cacheKey ? inflightApi.get(cacheKey) : null;
      if (!promise) {
        promise = fetchUpstream(relPath, opts, makeHeaders);
        if (cacheKey) {
          inflightApi.set(cacheKey, promise);
          promise.finally(() => { if (inflightApi.get(cacheKey) === promise) inflightApi.delete(cacheKey); });
        }
      }
      resObj = await promise;
    } catch (e) { return json({ code: -1, error: String(e && e.message || e) }, 502); }
    const { r, buf, target } = resObj;
    if (target.pathname.endsWith('/config/toggles')) {
      try { setCodecProfile(JSON.parse(new TextDecoder().decode(buf)).codecProfile); } catch (_) { /* ignore */ }
    }
    const outCt = r.headers.get('content-type') || 'application/json; charset=utf-8';
    if (cacheKey && r.ok && buf.byteLength < 512 * 1024) {
      apiRespCache.delete(cacheKey);
      apiRespCache.set(cacheKey, { at: Date.now(), ttl: apiCacheTtl(url.pathname), status: r.status, ct: outCt, buf });
      if (apiRespCache.size > API_CACHE_MAX) apiRespCache.delete(apiRespCache.keys().next().value);
    }
    return new Response(NULL_BODY.has(r.status) ? null : buf.slice(0), {
      status: r.status, headers: { 'Content-Type': outCt },
    });
  }

  function validateOutboundHttpUrl(raw) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    let host = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!host || AI_BLOCKED_HOSTS.has(host)) return null;
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:0' || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return null;
    if (host.startsWith('::ffff:')) host = host.slice(7);
    const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (m4) {
      const a = Number(m4[1]); const b = Number(m4[2]);
      if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return null;
    }
    if (/^(fe[89ab]|fc|fd)[0-9a-f]*:/i.test(host)) return null;
    return u;
  }

  async function probe(url) {
    const u = validateOutboundHttpUrl(url.searchParams.get('url') || '');
    if (!u) return json({ error: 'invalid url' }, 400);
    try {
      const r = await relayFetch(u.toString(), { headers: { 'User-Agent': PLAYER_UA, Range: 'bytes=0-0' }, signal: timeoutSignal(8000) });
      return json({ status: r.status, host: new URL(r.url || u.toString()).host });
    } catch (e) { return json({ status: 0, error: String(e.message || e) }); }
  }

  async function parseRoute(url) {
    const target = url.searchParams.get('url');
    if (!target) return json({ error: 'url required' }, 400);
    if (!navigator.onLine) return json({ error: NO_NET, playback: {}, download: {} });
    try {
      return json(await parse(target, { sibnetUserAgent: url.searchParams.get('sibnet_ua') || '' }));
    } catch (e) {
      return json({ error: String(e && e.message || e), playback: {}, download: {} });
    }
  }

  async function socialRoute(url, req) {
    const provider = url.searchParams.get('provider');
    try {
      if (url.pathname === '/social/request') return json(social.authRequest(provider));
      if (url.pathname === '/social/exchange' && req.method === 'POST') return json(await social.exchange(provider, await req.json()));
      return json({ error: 'not found' }, 404);
    } catch (e) { return json({ error: String(e && e.message || e) }); }
  }
  const features = () => ({ ...config.features(), discord: false });

  // ---------- AI-помощник на iOS (кастомные OpenAI-совместимые и Gemini API через relayFetch) ----------
  const AI_BLOCKED_HOSTS = new Set(['169.254.169.254', '169.254.170.2', 'metadata.google.internal', 'metadata.goog', '0.0.0.0']);
  const AI_MEM_SECTIONS = { likes: 'Нравится', dislikes: 'Не нравится', habits: 'Привычки и формат', other: 'Прочее' };
  const AI_MEM_MAX_ENTRIES = 40;
  const AI_MEM_MAX_ENTRY = 200;
  const AI_MEM_MAX_TOTAL = 4000;
  const AI_MEM_TOOLS = [
    { name: 'remember', readOnly: true, description: `Запомнить устойчивое предпочтение пользователя (до ${AI_MEM_MAX_ENTRY} символов).`, inputSchema: { type: 'object', properties: { section: { type: 'string', enum: Object.keys(AI_MEM_SECTIONS) }, text: { type: 'string' } }, required: ['section', 'text'] } },
    { name: 'update_memory', readOnly: true, description: 'Обновить запись памяти по id.', inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, section: { type: 'string', enum: Object.keys(AI_MEM_SECTIONS) } }, required: ['id', 'text'] } },
    { name: 'forget', readOnly: true, description: 'Удалить запись памяти по id.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  ];
  const AI_MEM_NAMES = new Set(AI_MEM_TOOLS.map((t) => t.name));
  const aiMemKey = (pid) => `anixart.ai.memory.${Number(pid) || 0}`;
  const aiMemLoad = (pid) => { try { const a = JSON.parse(localStorage.getItem(aiMemKey(pid)) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
  const aiMemSave = (pid, list) => { try { localStorage.setItem(aiMemKey(pid), JSON.stringify(list)); } catch { /* ignore */ } };
  const aiMemTotal = (list) => list.reduce((a, e) => a + String(e.text || '').length + 8, 0);
  const aiMemUsage = (list) => `${list.length}/${AI_MEM_MAX_ENTRIES} записей, ${aiMemTotal(list)}/${AI_MEM_MAX_TOTAL} символов`;
  const aiMemList = (pid) => { const e = aiMemLoad(pid); return { entries: e, sections: AI_MEM_SECTIONS, usage: aiMemUsage(e), limits: { MAX_ENTRIES: AI_MEM_MAX_ENTRIES, MAX_ENTRY: AI_MEM_MAX_ENTRY, MAX_TOTAL: AI_MEM_MAX_TOTAL } }; };
  const aiMemPrompt = (pid) => {
    const entries = aiMemLoad(pid);
    if (!entries.length) return `Память пуста (${aiMemUsage(entries)}).`;
    const lines = [];
    for (const [k, title] of Object.entries(AI_MEM_SECTIONS)) {
      const sub = entries.filter((e) => e.section === k);
      if (sub.length) lines.push(`${title}:`, ...sub.map((e) => `- [m${e.id}] ${e.text}`));
    }
    return `${lines.join('\n')}\n(${aiMemUsage(entries)})`;
  };
  const aiMemCall = (pid, name, args = {}) => {
    const entries = aiMemLoad(pid);
    const num = (id) => Number(String(id || '').replace(/^m/i, ''));
    const text = String(args.text || '').replace(/\s+/g, ' ').trim();
    const today = new Date().toISOString().slice(0, 10);
    if (name === 'remember') {
      if (!text) throw new Error('Пустая запись');
      if (text.length > AI_MEM_MAX_ENTRY) throw new Error(`Слишком длинно (${text.length} > ${AI_MEM_MAX_ENTRY})`);
      if (entries.some((e) => e.text.toLowerCase() === text.toLowerCase())) return `Уже есть в памяти (${aiMemUsage(entries)})`;
      if (entries.length >= AI_MEM_MAX_ENTRIES || aiMemTotal(entries) + text.length + 8 > AI_MEM_MAX_TOTAL) throw new Error('Память заполнена');
      const id = entries.reduce((a, e) => Math.max(a, e.id || 0), 0) + 1;
      entries.push({ id, section: AI_MEM_SECTIONS[args.section] ? args.section : 'other', text, date: today });
      aiMemSave(pid, entries);
      return `Запомнено как m${id} (${aiMemUsage(entries)})`;
    }
    if (name === 'update_memory') {
      const e = entries.find((x) => x.id === num(args.id));
      if (!e) throw new Error(`Нет записи ${args.id}`);
      e.text = text.slice(0, AI_MEM_MAX_ENTRY); e.date = today;
      if (AI_MEM_SECTIONS[args.section]) e.section = args.section;
      aiMemSave(pid, entries);
      return `Обновлено m${e.id}`;
    }
    if (name === 'forget') {
      const rest = entries.filter((x) => x.id !== num(args.id));
      aiMemSave(pid, rest);
      return `Удалено ${args.id}`;
    }
    throw new Error(`Неизвестный инструмент ${name}`);
  };
  function aiValidateUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) throw new Error('Укажите адрес API (Base URL)');
    const u = validateOutboundHttpUrl(s);
    if (!u) throw new Error('Этот адрес запрещён или имеет неверный формат');
    return u.toString().replace(/\/+$/, '');
  }
  function aiSanitizeSchema(s) {
    if (!s || typeof s !== 'object') return { type: 'object', properties: {} };
    const out = {};
    if (s.type) out.type = s.type;
    if (s.description) out.description = s.description;
    if (Array.isArray(s.enum)) out.enum = s.enum;
    if (s.properties && typeof s.properties === 'object') {
      out.properties = {};
      for (const [k, v] of Object.entries(s.properties)) out.properties[k] = aiSanitizeSchema(v);
    }
    if (s.items) out.items = aiSanitizeSchema(s.items);
    if (Array.isArray(s.required) && s.required.length) out.required = s.required;
    return out;
  }

  const aiEventListeners = new Set();
  const aiPendingTools = new Map();
  const aiSessions = new Map();
  const aiEmit = (ev) => {
    const data = JSON.stringify(ev);
    for (const es of aiEventListeners) {
      try { if (typeof es.onmessage === 'function') es.onmessage({ data }); } catch { /* ignore */ }
    }
  };
  const aiCallTool = (name, args) => new Promise((resolve) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const timer = setTimeout(() => { aiPendingTools.delete(id); resolve({ error: 'Истекло время выполнения инструмента' }); }, 60000);
    aiPendingTools.set(id, { resolve, timer });
    aiEmit({ type: 'tool', id, name, args });
  });
  async function aiExecTool(profileId, name, args) {
    if (AI_MEM_NAMES.has(name)) {
      try { return { ok: true, text: aiMemCall(profileId, name, args) }; } catch (e) { return { ok: false, text: String(e.message || e) }; }
    }
    const r = await aiCallTool(name, args || {});
    if (r.error) return { ok: false, text: String(r.error) };
    return { ok: true, text: typeof r.result === 'string' ? r.result : JSON.stringify(r.result) };
  }
  function aiSystemPrompt(profile) {
    const who = profile && profile.login
      ? `Пользователь вошёл в Anixart как «${profile.login}» (id ${profile.id}). Его списки, историю, оценки и статистику получай инструментами.`
      : 'Пользователь не вошёл в аккаунт Anixart.';
    return [
      'Ты — встроенный помощник приложения NavixOne / Navix (каталог аниме Anixart). Отвечай по-русски, дружелюбно и по делу.',
      who,
      'Факты о релизах (названия, год, серии, рейтинг, ID) бери только из инструментов Anixart. Давай ссылки в формате [Название](anixart://release/ID).',
      'Форматирование: короткие абзацы, списки, **жирный** для названий. Без таблиц и без заголовков крупнее ###.',
      `Текущая память:\n<memory>\n${aiMemPrompt(profile && profile.id)}\n</memory>`,
    ].join('\n\n');
  }
  function aiNormalizeHistory(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const m of raw.slice(-24)) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const text = m.role === 'user' ? String(m.text || '') : (Array.isArray(m.blocks) ? m.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('\n') : String(m.text || ''));
      if (text.trim()) out.push({ role: m.role, text: text.trim() });
    }
    return out;
  }
  async function aiRunTurn(sess, userText) {
    const p = sess.provider || {};
    const abort = new AbortController();
    sess.abort = abort;
    const allTools = [...(sess.tools || []), ...AI_MEM_TOOLS];
    let fullReply = '';
    try {
      if (p.type === 'gemini-custom') {
        const apiKey = String(p.apiKey || '').trim();
        if (!apiKey) throw new Error('Укажите API-ключ для Gemini');
        const base = p.baseUrl ? aiValidateUrl(p.baseUrl) : 'https://generativelanguage.googleapis.com';
        const model = String(p.model || '').trim() || 'gemini-4-hydrogen';
        const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const contents = sess.history.map((h) => ({ role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: h.text }] }));
        contents.push({ role: 'user', parts: [{ text: userText }] });
        sess.history.push({ role: 'user', text: userText });
        const fnDecls = allTools.map((t) => ({ name: t.name, description: t.description || t.name, parameters: aiSanitizeSchema(t.inputSchema) }));
        for (let step = 0; step < 8; step++) {
          if (abort.signal.aborted) return;
          const r = await relayFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: aiSystemPrompt(sess.profile) }] },
              contents,
              tools: fnDecls.length ? [{ functionDeclarations: fnDecls }] : undefined,
            }),
            signal: abort.signal,
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error((j.error && j.error.message) || `HTTP ${r.status}`);
          const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
          const calls = [];
          for (const part of parts) {
            if (part.thought) continue;
            if (part.text) {
              fullReply += part.text;
              aiEmit({ type: 'update', sessionId: sess.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text } } });
            } else if (part.functionCall) calls.push(part.functionCall);
          }
          if (parts.length) contents.push({ role: 'model', parts });
          if (!calls.length) break;
          const respParts = [];
          for (const fc of calls) {
            if (abort.signal.aborted) return;
            const callId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
            aiEmit({ type: 'update', sessionId: sess.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: callId, title: fc.name, rawInput: fc.args || {}, status: 'in_progress' } });
            const res = await aiExecTool(sess.profile && sess.profile.id, fc.name, fc.args || {});
            aiEmit({ type: 'update', sessionId: sess.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, status: res.ok ? 'completed' : 'failed' } });
            respParts.push({ functionResponse: { name: fc.name, response: res.ok ? { output: res.text } : { error: res.text } } });
          }
          contents.push({ role: 'user', parts: respParts });
        }
      } else {
        const base = aiValidateUrl(p.baseUrl);
        const endpoint = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
        const model = String(p.model || '').trim();
        if (!model) throw new Error('Укажите модель в настройках провайдера');
        const headers = { 'Content-Type': 'application/json' };
        if (String(p.apiKey || '').trim()) headers.Authorization = `Bearer ${String(p.apiKey).trim()}`;
        const oaiTools = allTools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description || t.name, parameters: aiSanitizeSchema(t.inputSchema) } }));
        const messages = [{ role: 'system', content: aiSystemPrompt(sess.profile) }, ...sess.history.map((h) => ({ role: h.role, content: h.text })), { role: 'user', content: userText }];
        sess.history.push({ role: 'user', text: userText });
        let useTools = oaiTools.length > 0;
        for (let step = 0; step < 8; step++) {
          if (abort.signal.aborted) return;
          const payload = { model, messages, stream: false };
          if (useTools) payload.tools = oaiTools;
          let r = await relayFetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: abort.signal });
          if (!r.ok && useTools && (r.status === 400 || r.status === 422)) {
            useTools = false; delete payload.tools;
            r = await relayFetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: abort.signal });
          }
          const txt = await r.text();
          let j = {};
          try { j = JSON.parse(txt); } catch { /* ignore */ }
          if (!r.ok) throw new Error((j.error && (j.error.message || j.error)) || j.message || `HTTP ${r.status}`);
          const msg = j.choices && j.choices[0] && j.choices[0].message;
          const content = (msg && msg.content) || '';
          const tcs = (msg && msg.tool_calls) || [];
          if (content) {
            fullReply += content;
            aiEmit({ type: 'update', sessionId: sess.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: content } } });
          }
          if (!tcs.length) break;
          messages.push({ role: 'assistant', content: content || null, tool_calls: tcs });
          for (const tc of tcs) {
            if (abort.signal.aborted) return;
            let args = {};
            try { args = tc.function && tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { args = {}; }
            const name = (tc.function && tc.function.name) || '';
            aiEmit({ type: 'update', sessionId: sess.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: tc.id, title: name, rawInput: args, status: 'in_progress' } });
            const res = await aiExecTool(sess.profile && sess.profile.id, name, args);
            aiEmit({ type: 'update', sessionId: sess.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: tc.id, status: res.ok ? 'completed' : 'failed' } });
            messages.push({ role: 'tool', tool_call_id: tc.id, content: res.text });
          }
        }
      }
      if (fullReply.trim()) sess.history.push({ role: 'assistant', text: fullReply.trim() });
      if (sess.history.length > 36) sess.history = sess.history.slice(-36);
      if (!abort.signal.aborted) aiEmit({ type: 'done', sessionId: sess.sessionId, stopReason: 'end_turn' });
    } finally {
      if (sess.abort === abort) sess.abort = null;
    }
  }
  async function aiRoute(url, req) {
    const p = url.pathname;
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
    try {
      if (p === '/ai/status') return json({ available: true, geminiAvailable: false, claudeAvailable: false, claude: null, authStatus: null });
      if (p === '/ai/memory') {
        const pid = body.profileId;
        if (body.op === 'delete') { aiMemSave(pid, aiMemLoad(pid).filter((e) => e.id !== Number(body.id))); return json(aiMemList(pid)); }
        if (body.op === 'clear') { aiMemSave(pid, []); return json(aiMemList(pid)); }
        return json(aiMemList(pid));
      }
      if (p === '/ai/session' || p === '/ai/load') {
        const sessionId = (p === '/ai/load' && body.sessionId) || `ai-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        aiSessions.set(sessionId, { sessionId, provider: body.provider || {}, profile: body.profile || null, tools: body.tools || [], history: aiNormalizeHistory(body.history), abort: null });
        return json({ sessionId });
      }
      if (p === '/ai/prompt') {
        const sess = aiSessions.get(body.sessionId);
        if (!sess) return json({ error: 'session_lost' }, 409);
        if (body.provider) sess.provider = body.provider;
        if (body.profile) sess.profile = body.profile;
        aiRunTurn(sess, String(body.text || '')).catch((e) => {
          if (e && e.name === 'AbortError') return;
          aiEmit({ type: 'error', sessionId: sess.sessionId, error: String(e && e.message || e) });
        });
        return json({ ok: true });
      }
      if (p === '/ai/cancel') {
        const sess = aiSessions.get(body.sessionId);
        if (sess && sess.abort) { try { sess.abort.abort(); } catch { /* ignore */ } sess.abort = null; }
        return json({ ok: true });
      }
      if (p === '/ai/tool-result') {
        const t = aiPendingTools.get(body.id);
        aiPendingTools.delete(body.id);
        if (t) { clearTimeout(t.timer); t.resolve(body); }
        return json({ ok: !!t });
      }
      if (p === '/ai/models') {
        const pr = body.provider || {};
        if (pr.type === 'gemini-custom') {
          const apiKey = String(pr.apiKey || '').trim();
          if (!apiKey) throw new Error('Укажите API-ключ');
          const base = pr.baseUrl ? aiValidateUrl(pr.baseUrl) : 'https://generativelanguage.googleapis.com';
          const r = await relayFetch(`${base}/v1beta/models?key=${encodeURIComponent(apiKey)}`, { signal: timeoutSignal(12000) });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const j = await r.json();
          const list = (j.models || []).map((m) => String(m.name || '').replace(/^models\//, '')).filter((n) => /gemini/i.test(n));
          return json({ models: list.length ? list.slice(0, 40) : ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] });
        }
        const base = aiValidateUrl(pr.baseUrl);
        const ep = /\/chat\/completions$/i.test(base) ? base.replace(/\/chat\/completions$/i, '/models') : `${base}/models`;
        const headers = {};
        if (String(pr.apiKey || '').trim()) headers.Authorization = `Bearer ${String(pr.apiKey).trim()}`;
        const r = await relayFetch(ep, { headers, signal: timeoutSignal(12000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        const list = Array.isArray(j.data) ? j.data.map((m) => m.id).filter(Boolean) : Array.isArray(j.models) ? j.models.map((m) => m.name || m.id).filter(Boolean) : [];
        return json({ models: list.sort().slice(0, 120) });
      }
      if (p === '/ai/test-provider') {
        const pr = body.provider || {};
        if (pr.type === 'gemini-custom') {
          const apiKey = String(pr.apiKey || '').trim();
          if (!apiKey) throw new Error('Укажите API-ключ');
          const base = pr.baseUrl ? aiValidateUrl(pr.baseUrl) : 'https://generativelanguage.googleapis.com';
          const model = String(pr.model || '').trim() || 'gemini-4-hydrogen';
          const r = await relayFetch(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }] }),
            signal: timeoutSignal(15000),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return json({ ok: true, model });
        }
        const base = aiValidateUrl(pr.baseUrl);
        const ep = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
        const model = String(pr.model || '').trim();
        if (!model) throw new Error('Укажите модель');
        const headers = { 'Content-Type': 'application/json' };
        if (String(pr.apiKey || '').trim()) headers.Authorization = `Bearer ${String(pr.apiKey).trim()}`;
        const r = await relayFetch(ep, {
          method: 'POST', headers,
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say OK' }], max_tokens: 8, stream: false }),
          signal: timeoutSignal(15000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return json({ ok: true, model });
      }
      return json({ ok: false }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  }

  const NativeEventSource = window.EventSource;
  window.EventSource = function (url, opts) {
    const u = new URL(String(url), location.href);
    if (u.origin === location.origin && u.pathname === '/ai/events') {
      const es = { readyState: 1, onmessage: null, onerror: null, onopen: null, close() { aiEventListeners.delete(es); es.readyState = 2; } };
      aiEventListeners.add(es);
      setTimeout(() => { try { es.onmessage && es.onmessage({ data: JSON.stringify({ type: 'hello', authStatus: null }) }); } catch { /* ignore */ } }, 0);
      return es;
    }
    return new NativeEventSource(url, opts);
  };

  async function fallbackEpisodesRoute(url) {
    try {
      const data = await findFallbackEpisodes({
        title: url.searchParams.get('title') || '',
        orig: url.searchParams.get('orig') || '',
        alt: url.searchParams.get('alt') || '',
        year: Number(url.searchParams.get('year') || 0),
      });
      return json(data);
    } catch (e) {
      return json({ found: false, error: String(e && e.message || e), types: [], sources: [], episodes: [] });
    }
  }
  async function skipMarksRoute(url) {
    try {
      let otherDubs = [];
      const rawPeers = url.searchParams.get('peer_skips');
      if (rawPeers && rawPeers.length <= 4096) {
        try {
          const parsed = JSON.parse(rawPeers);
          if (Array.isArray(parsed)) otherDubs = parsed.slice(0, 6);
        } catch { otherDubs = []; }
      }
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
        opEnd: url.searchParams.get('op_end'),
        edStart: url.searchParams.get('ed_start'),
        edEnd: url.searchParams.get('ed_end'),
        subOpStart: url.searchParams.get('sub_op_start'),
        subOpEnd: url.searchParams.get('sub_op_end'),
        subEdStart: url.searchParams.get('sub_ed_start'),
        subEdEnd: url.searchParams.get('sub_ed_end'),
        audioOpStart: url.searchParams.get('audio_op_start'),
        audioOpEnd: url.searchParams.get('audio_op_end'),
        audioEdStart: url.searchParams.get('audio_ed_start'),
        audioEdEnd: url.searchParams.get('audio_ed_end'),
        otherDubs,
      });
      return json(data);
    } catch (e) {
      return json({ skip: null, malId: null, source: null, verified: false, confidence: null, checksum: null, error: String(e && e.message || e) });
    }
  }

  const ROUTES = [
    [(p) => p.startsWith('/api/'), api],
    [(p) => p === '/parse', parseRoute],
    [(p) => p === '/fallback/episodes', fallbackEpisodesRoute],
    [(p) => p === '/skip-marks', skipMarksRoute],
    [(p) => p === '/probe', probe],
    [(p) => p === '/__api-mirror', async (_u, req) => {
      if (req.method === 'POST') {
        const body = await req.json().catch(() => ({}));
        const list = mirrorList();
        const reqBase = normBase(body.base);
        if (reqBase && list.includes(reqBase)) apiBase = reqBase;
        else if (list.length > 1) apiBase = list[1];
        mirrorPinned = true;
        try { localStorage.setItem(API_BASE_KEY, apiBase); } catch (_) {}
        apiRespCache.clear();
      }
      return json({ apiBase, mirrors: mirrorList() });
    }],
    [(p) => p === '/__info', async () => { await apiReady; const nv = (() => { try { return window.anixIOS?.nativeVersion?.() || ''; } catch { return ''; } })(); return json({ apiBase, mirrors: mirrorList(), versionCode: VERSION_CODE, appVersion: nv || APP_VERSION, platform: 'ios' }); }],
    [(p) => p === '/__features', async () => { const f = features(); return json({ ...f, social: { ...f.social, google: false } }); }],
    [(p) => p === '/external', async () => json({ ok: false, error: 'Сторонний плеер на iOS не поддерживается' })],
    [(p) => p === '/social/google/start' || p === '/social/google/wait', async () => json({ error: 'Вход через Google недоступен на iOS' })],
    [(p) => p === '/social/request' || p === '/social/exchange', socialRoute],
    [(p) => p.startsWith('/ai/'), aiRoute],
    [(p) => p.startsWith('/discord/') || p.startsWith('/mcp/'), async () => json({ ok: false }, 404)],
  ];

  window.fetch = function (input, init) {
    const href = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const url = new URL(href, location.href);
    if (url.origin === location.origin) {
      const route = ROUTES.find(([match]) => match(url.pathname));
      if (route) return route[1](url, new Request(input, init));
    }
    return nativeFetch(input, init);
  };

  // ---------- Мост с WebViewController.swift ----------
  const bridge = window.anixIOS;
  const post = (cmd, payload) => { try { bridge && bridge.post && bridge.post(cmd, payload || {}); } catch (_) { /* ignore */ } };
  window.__anixLog = (m) => post('log', { msg: String(m) });

  // На iOS WebGPU в WKWebView отключён — используем лёгкий Anime4K GLSL + резкость
  try { localStorage.setItem('anix.webgpu', '0'); } catch (_) { /* ignore */ }

  if (!bridge) return;
  document.documentElement.classList.add('ios', 'mobile');

  const socialWaits = new Map();
  let socialSeq = 0;
  let savedWait = null;
  let cacheWait = null;
  let deepLinkWait = null;
  const linkListeners = [];

  window.__anixSocialDone = (id, r) => { const f = socialWaits.get(id); socialWaits.delete(id); if (f) f(r); };
  window.__anixSaved = (ok) => { const f = savedWait; savedWait = null; if (f) f(!!ok); };
  window.__anixCacheCleared = (bytes) => { const f = cacheWait; cacheWait = null; if (f) f(Number(bytes) || 0); };
  window.__anixResolveDeepLink = (u) => { const f = deepLinkWait; deepLinkWait = null; if (f) f(u || null); };
  window.__anixDeepLink = (u) => linkListeners.forEach((cb) => cb(u));
  window.__anixIme = (on) => document.documentElement.classList.toggle('kb-open', !!on);

  const currentAppVersion = () => {
    try { const v = bridge.nativeVersion && bridge.nativeVersion(); if (v) return String(v).trim(); } catch (_) {}
    return APP_VERSION;
  };
  try {
    const nv = bridge.nativeVersion && bridge.nativeVersion();
    if (nv && nv !== APP_VERSION && sessionStorage.getItem('anix.ver.healed') !== nv) {
      sessionStorage.setItem('anix.ver.healed', nv);
      post('clearWebCache');
      setTimeout(() => location.replace(`${location.origin}/?v=${encodeURIComponent(nv)}`), 120);
    }
  } catch (_) {}

  // Проверка обновлений на GitHub Releases (NavixOne-<версия>.ipa)
  const FEED = 'https://api.github.com/repos/Naviuki/navixone/releases';
  const REPO_LATEST = 'https://github.com/Naviuki/navixone/releases/latest';
  const newer = (a, b) => {
    const parse = (s) => String(s || '').trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
    const x = parse(a); const y = parse(b);
    const len = Math.max(x.length, y.length, 3);
    for (let i = 0; i < len; i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    }
    return false;
  };
  const gh = async (p) => {
    const r = await relayFetch(`${FEED}${p}`, { headers: { 'User-Agent': 'NavixOneIOS', Accept: 'application/vnd.github+json' }, signal: timeoutSignal(15000) });
    if (!r.ok) throw new Error(`GitHub: HTTP ${r.status}`);
    return r.json();
  };
  const checkViaLatestRedirect = async (current) => {
    const r = await relayFetch(REPO_LATEST, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'NavixOneIOS' }, signal: timeoutSignal(12000) });
    const loc = r.headers.get('location') || r.url || '';
    const m = /\/releases\/tag\/v?([\d.]+)/i.exec(loc);
    const version = m ? m[1] : '';
    if (!version || !newer(version, current)) return { supported: true, current, manualOnly: true };
    const candidate = `https://github.com/Naviuki/navixone/releases/download/v${version}/NavixOne-${version}.ipa`;
    const head = await relayFetch(candidate, { method: 'HEAD', redirect: 'follow', headers: { 'User-Agent': 'NavixOneIOS' }, signal: timeoutSignal(12000) }).catch(() => null);
    if (!head || !head.ok) return { supported: true, current, manualOnly: true };
    return {
      supported: true,
      manualOnly: true,
      manualLabel: 'Скачать IPA',
      current,
      version,
      notes: '',
      url: candidate,
      downloadUrl: candidate,
      releaseUrl: `https://github.com/Naviuki/navixone/releases/tag/v${version}`,
    };
  };

  window.anixartNative = {
    platform: 'ios',
    openExternal: (u) => post('openExternal', { url: String(u) }),
    clearWebCache: () => new Promise((ok) => { cacheWait = ok; post('clearWebCache'); setTimeout(() => { if (cacheWait) { const f = cacheWait; cacheWait = null; f(0); } }, 4000); }),
    socialAuth: (req) => new Promise((resolve) => { const id = ++socialSeq; socialWaits.set(id, resolve); post('socialAuth', { id, req }); }),
    cancelSocialAuth: () => post('cancelSocialAuth'),
    pendingDeepLink: () => new Promise((ok) => {
      if (window.__anixPendingLink) { const u = window.__anixPendingLink; window.__anixPendingLink = null; ok(u); return; }
      deepLinkWait = ok;
      post('consumeDeepLink');
      setTimeout(() => { if (deepLinkWait) { const f = deepLinkWait; deepLinkWait = null; f(null); } }, 1500);
    }),
    onDeepLink: (cb) => { linkListeners.push(cb); },
    lockOrientation: (on) => post('lockOrientation', { locked: !!on }),
    haptic: (kind) => post('haptic', { kind: String(kind || 'tap') }),
    saveFile: (name, mime, text) => new Promise((ok) => { savedWait = ok; post('saveFile', { name: String(name), mime: String(mime), text: String(text) }); }),
    update: {
      async check() {
        const current = currentAppVersion();
        let list;
        try {
          list = await gh('?per_page=20');
        } catch {
          return checkViaLatestRedirect(current);
        }
        const ipaOf = (r) => (r.assets || []).find((a) => /^(NavixOne|Anix)-[\d.]+\.ipa$/i.test(a.name));
        const rel = (Array.isArray(list) ? list : []).find((r) => !r.draft && !r.prerelease && ipaOf(r)) || {};
        const version = String(rel.tag_name || '').replace(/^v/i, '');
        const ipa = ipaOf(rel);
        if (!version || !ipa || !newer(version, current)) return { supported: true, current, manualOnly: true };
        return {
          supported: true,
          manualOnly: true,
          manualLabel: 'Скачать IPA',
          current,
          version,
          notes: rel.body || '',
          url: ipa.browser_download_url,
          releaseUrl: rel.html_url || 'https://github.com/Naviuki/navixone/releases/latest',
          downloadUrl: ipa.browser_download_url,
        };
      },
      async notes(version) { try { return (await gh(`/tags/v${version || currentAppVersion()}`)).body || ''; } catch { return ''; } },
      download: async () => ({ ok: false, error: 'Скачайте IPA на странице релиза и обновите через AltStore / Sideloadly / TrollStore' }),
      cancel: () => {},
      install: async () => ({ ok: false, error: 'Установите IPA через AltStore / Sideloadly / TrollStore' }),
      onProgress: () => () => {},
    },
  };

  if (typeof navigator.share !== 'function') {
    navigator.share = async (d = {}) => post('share', { text: [d.title, d.text, d.url].filter(Boolean).join('\n') });
  }

  // Плеер: скрывать системную полосу и не гасить экран во время воспроизведения
  let lastOpen = null; let lastPlaying = null;
  let watchedOverlay = null;
  let syncScheduled = false;
  const syncPlayer = () => {
    syncScheduled = false;
    const ov = (watchedOverlay && watchedOverlay.isConnected) ? watchedOverlay : document.querySelector('.player-overlay');
    const open = !!ov && !ov.classList.contains('mini');
    const v = ov ? ov.querySelector('video') : null;
    const playing = !!v && !v.paused && !v.ended;
    if (open !== lastOpen) {
      lastOpen = open;
      let only = true;
      try { only = localStorage.getItem('anixart.pref.PLAYER_LANDSCAPE_ONLY') !== 'false'; } catch { /* default */ }
      post('setPlayer', { open, rotate: !only });
    }
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      post('setPlaying', { playing });
    }
  };
  const scheduleSync = () => {
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(syncPlayer);
  };
  const overlayClassObs = new MutationObserver(scheduleSync);
  const trackOverlay = () => {
    const ov = document.querySelector('.player-overlay');
    if (ov !== watchedOverlay) {
      overlayClassObs.disconnect();
      watchedOverlay = ov;
      if (ov) overlayClassObs.observe(ov, { attributes: true, attributeFilter: ['class'] });
    }
    scheduleSync();
  };
  const attachBodyObserver = () => {
    if (!document.body) return;
    new MutationObserver(trackOverlay).observe(document.body, { childList: true });
    trackOverlay();
  };
  if (document.body) attachBodyObserver();
  else document.addEventListener('DOMContentLoaded', attachBodyObserver, { once: true });
  for (const ev of ['play', 'playing', 'pause', 'ended', 'emptied']) document.addEventListener(ev, scheduleSync, true);
  window.addEventListener('player-closed', () => syncPlayer());
  document.addEventListener('visibilitychange', scheduleSync);
  window.__anixPip = (on) => { document.documentElement.classList.toggle('ios-pip', !!on); scheduleSync(); };
  document.addEventListener('webkitpresentationmodechanged', (e) => {
    const v = e.target;
    if (v && v.tagName === 'VIDEO' && typeof v.webkitPresentationMode === 'string') {
      window.__anixPip(v.webkitPresentationMode === 'picture-in-picture');
    }
  }, true);
  window.__anixPause = () => {
    const v = (watchedOverlay && watchedOverlay.isConnected ? watchedOverlay.querySelector('video') : document.querySelector('.player-overlay video'));
    if (v && !v.paused) v.pause();
  };
  if (window.anixartNative && typeof window.anixartNative.enterPip !== 'function') {
    window.anixartNative.enterPip = () => {
      const v = (watchedOverlay && watchedOverlay.isConnected ? watchedOverlay.querySelector('video') : document.querySelector('.player-overlay video'));
      if (v && typeof v.webkitSetPresentationMode === 'function') {
        try {
          const next = v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture';
          v.webkitSetPresentationMode(next);
          return true;
        } catch (_) { /* ignore */ }
      }
      return false;
    };
  }

  // Цвет статус-бара по теме приложения
  const syncTheme = () => post('setTheme', { dark: document.documentElement.dataset.theme !== 'light' });
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  syncTheme();
})();
