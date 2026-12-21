// Клиент API Anixart. Все запросы идут через локальный прокси /api/*, который добавляет
// заголовки приложения (User-Agent, Sign, X-Media-Session, X-Codec-Profile).
// Токен передаётся query-параметром "token", как ожидает бекенд.

import { prefs } from './store.js';

const TOKEN_KEY = 'anixart.token';
const PROFILE_KEY = 'anixart.profile';

let authProfileRaw = undefined;
let authProfileParsed = null;

function readAuthProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (raw === authProfileRaw) return authProfileParsed;
    authProfileRaw = raw;
    authProfileParsed = raw ? JSON.parse(raw) : null;
    return authProfileParsed;
  } catch { return null; }
}

export const auth = {
  get token() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } },
  get profileId() { return Number(readAuthProfile()?.id || 0); },
  get profile() { return readAuthProfile(); },
  get loggedIn() { return !!this.token; },
  save(token, profile) {
    const compact = profile ? { id: profile.id, login: profile.login, avatar: profile.avatar } : null;
    try {
      const raw = JSON.stringify(compact);
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(PROFILE_KEY, raw);
      authProfileRaw = raw;
      authProfileParsed = compact;
    } catch { /* storage недоступен */ }
    window.dispatchEvent(new CustomEvent('auth-changed'));
  },
  clear() {
    authProfileRaw = null;
    authProfileParsed = null;
    try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(PROFILE_KEY); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent('auth-changed'));
  },
};

// Ссылки @id: повторно встречающийся объект бекенд присылает числом (@id).
// Быстрый путь: если в тексте ответа нет "@id", граф не обходится вовсе (экономит миллисекунды CPU на каждом ответе).
export function resolveRefs(root, rawText = null) {
  if (!root || typeof root !== 'object') return root;
  if (typeof rawText === 'string' && rawText.indexOf('"@id"') === -1) return root;
  const byId = new Map();
  const shapes = new Map(); // key -> Set(signature)
  const sigCache = new WeakMap();
  const sig = (o) => {
    let s = sigCache.get(o);
    if (s !== undefined) return s;
    const keys = Object.keys(o);
    if (keys.length > 1) keys.sort();
    s = '';
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] !== '@id') s += (s ? ',' : '') + keys[i];
    }
    sigCache.set(o, s);
    return s;
  };
  (function collect(v, key) {
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) collect(v[i], key);
      return;
    }
    if (v && typeof v === 'object') {
      if (typeof v['@id'] === 'number') byId.set(v['@id'], v);
      if (key != null) {
        let set = shapes.get(key);
        if (!set) { set = new Set(); shapes.set(key, set); }
        set.add(sig(v));
      }
      const keys = Object.keys(v);
      for (let i = 0; i < keys.length; i++) collect(v[keys[i]], keys[i]);
    }
  })(root, null);
  if (!byId.size) return root;
  const seen = new WeakSet();
  (function fix(v) {
    if (!v || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      const key = v.__key;
      const shapeSet = key ? shapes.get(key) : null;
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        if (typeof x === 'number' && shapeSet && byId.has(x)) {
          const target = byId.get(x);
          if (shapeSet.has(sig(target))) v[i] = target;
        } else if (x && typeof x === 'object') {
          if (Array.isArray(x)) Object.defineProperty(x, '__key', { value: key, enumerable: false, configurable: true });
          fix(x);
        }
      }
      return;
    }
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const x = v[k];
      if (typeof x === 'number' && k !== '@id' && shapes.has(k) && byId.has(x)) {
        const target = byId.get(x);
        if (shapes.get(k).has(sig(target))) v[k] = target;
      } else if (Array.isArray(x)) {
        Object.defineProperty(x, '__key', { value: k, enumerable: false, configurable: true });
        fix(x);
      } else if (x && typeof x === 'object') fix(x);
    }
  })(root);
  return root;
}

function buildQuery(params) {
  if (!params) return '';
  const q = new URLSearchParams();
  for (const k in params) {
    const v = params[k];
    if (v === undefined || v === null) continue;
    q.append(k, String(v));
  }
  return q.toString();
}

// «Альтернативное соединение» (FORCE_SHOULD_USE_MIRROR_URLS):
// адреса статики переписываются на зеркала — s.anixmirai.com → mirror-s.anixmirai.com, anixmirai.com → mirror.anixmirai.com.
export function mirrorEnabled() { return !!(prefs.get('FORCE_SHOULD_USE_MIRROR_URLS') || prefs.get('SHOULD_USE_MIRROR_URLS')); }
export function toMirror(url, force = false) {
  try {
    const u = new URL(url);
    if (u.hostname.startsWith('mirror')) return url;
    const dom = prefs.get('STATIC_DOMAIN') || 'anixmirai.com';
    if (!force && !u.hostname.includes(dom) && !u.hostname.includes('static.anixart.tv')) return url;
    const p = u.hostname.split('.');
    u.hostname = p.length > 2 ? `mirror-${p[0]}.${p.slice(1).join('.')}` : `mirror.${u.hostname}`;
    return u.toString();
  } catch { return url; }
}
function mirrorDeep(root) {
  const seen = new WeakSet(); // после resolveRefs объекты могут повторяться
  const walk = (v) => {
    if (typeof v === 'string') return v.startsWith('http://') || v.startsWith('https://') ? toMirror(v) : v;
    if (!v || typeof v !== 'object' || seen.has(v)) return v;
    seen.add(v);
    for (const k of Object.keys(v)) v[k] = walk(v[k]);
    return v;
  };
  return walk(root);
}

export class ApiError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

export function safeJson(val) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(val, (_k, v) => {
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      return v;
    });
  } catch { return ''; }
}

// Безопасные read-only POST-эндпоинты (поддерживают дедупликацию, повтор и короткий кэш)
const READ_POST_RE = /^(filter\/|discover\/|search\/|channel\/all\/|channel\/\d+\/article\/all\/|(?:release|collection|article)\/comment\/replies\/)/;
const RETRY_POST_RE = /^(filter\/|discover\/|search\/|channel\/all\/|channel\/\d+\/article\/all\/|auth\/qr\/)/;
// Мутирующие GET-эндпоинты бекенда Anixart (никогда не кэшируются и сбрасывают короткий кэш)
const MUTATING_GET_RE = /(?:^|\/)(add|delete|edit|vote|pin|unpin|read|send|remove|hide|random|blocklist\/(add|remove)|subscribe|unsubscribe)(?:\/|$)/;
const NO_CACHE_GET_RE = /^(?:notification\/|profile\/preference\/notification\/|auth\/qr\/)/;
const LONG_TTL_RE = /^(config\/toggles|schedule|type\/all|episode\/\d+)/;

const inflightReq = new Map();
const respCache = new Map(); // cacheKey → { at, ttl, data }
const RESP_CACHE_MAX = 240;
let rateLimitUntil = 0;

const STATIC_KEEP_RE = /\/api\/(config\/toggles|schedule|type\/all)(?:\?|$)/;
function invalidateRespCache() {
  for (const k of respCache.keys()) {
    if (!STATIC_KEEP_RE.test(k)) respCache.delete(k);
  }
}

function isCacheableRead(method, cleanPath) {
  if (method === 'GET') return !MUTATING_GET_RE.test(cleanPath) && !NO_CACHE_GET_RE.test(cleanPath);
  if (method === 'POST') return READ_POST_RE.test(cleanPath);
  return false;
}

function cacheTtlFor(cleanPath) {
  if (LONG_TTL_RE.test(cleanPath)) return 120000;
  if (/^(discover\/|filter\/|release\/\d+|related\/|collection\/|channel\/)/.test(cleanPath)) return 45000;
  return 18000;
}

async function request(method, path, { query = {}, body, form, json, apiVersion, withToken = true, noCache = false, timeout, signal } = {}) {
  const cleanPath = path.replace(/^\//, '');
  const params = { ...query };
  if (withToken && auth.token && params.token === undefined) params.token = auth.token;
  const qs = buildQuery(params);
  const url = `/api/${cleanPath}${qs ? `?${qs}` : ''}`;
  const headers = {};
  let payload;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    payload = buildQuery(form);
  } else if (json !== undefined) {
    headers['Content-Type'] = 'application/json; charset=UTF-8';
    payload = JSON.stringify(json);
  } else if (body instanceof FormData) {
    payload = body;
  } else if (method === 'POST') {
    payload = '';
  }
  if (apiVersion) headers['X-Api-Version'] = apiVersion;

  const cacheable = !noCache && isCacheableRead(method, cleanPath);
  const retryable = method === 'GET' || RETRY_POST_RE.test(cleanPath);
  const cacheKey = cacheable ? `${method}|${url}|${apiVersion || ''}|${typeof payload === 'string' ? payload : ''}` : null;
  const timeoutMs = Number.isFinite(timeout) ? timeout : (body instanceof FormData ? 25000 : 15000);

  const isReadOnly = method === 'HEAD' || (method === 'GET' && !MUTATING_GET_RE.test(cleanPath)) || (method === 'POST' && READ_POST_RE.test(cleanPath));
  if (!isReadOnly && !cleanPath.startsWith('auth/qr/')) invalidateRespCache();

  if (cacheKey) {
    const hit = respCache.get(cacheKey);
    if (hit && Date.now() - hit.at < hit.ttl) {
      respCache.delete(cacheKey);
      respCache.set(cacheKey, hit);
      return hit.data;
    }
    if (hit) respCache.delete(cacheKey);
  }

  const exec = async () => {
    const maxAttempts = retryable ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const ac = new AbortController();
      const onOuterAbort = () => ac.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
        signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const tm = timeoutMs > 0 ? setTimeout(() => ac.abort(new DOMException('Request timeout', 'TimeoutError')), timeoutMs) : 0;
      try {
        const r = await fetch(url, { method, headers, body: payload, signal: ac.signal });
        const text = await r.text();
        let data;
        try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
        if (r.status === 429) rateLimitUntil = Date.now() + 30000;
        if (!r.ok) {
          if (retryable && attempt + 1 < maxAttempts && [429, 502, 503, 504].includes(r.status)) {
            await new Promise((ok) => setTimeout(ok, attempt === 0 ? 300 : 750));
            continue;
          }
          throw new ApiError(`HTTP ${r.status}`, r.status, data);
        }
        const resolved = resolveRefs(data, text);
        const out = mirrorEnabled() ? mirrorDeep(resolved) : resolved;
        if (cacheKey) {
          respCache.delete(cacheKey);
          respCache.set(cacheKey, { at: Date.now(), ttl: cacheTtlFor(cleanPath), data: out });
          if (respCache.size > RESP_CACHE_MAX) respCache.delete(respCache.keys().next().value);
        }
        return out;
      } catch (e) {
        if (signal?.aborted) throw e;
        if (e?.name === 'TimeoutError' || (typeof navigator !== 'undefined' && navigator.onLine === false)) throw e;
        if (retryable && attempt + 1 < maxAttempts && !(e instanceof ApiError)) {
          await new Promise((ok) => setTimeout(ok, attempt === 0 ? 250 : 650));
          continue;
        }
        throw e;
      } finally {
        clearTimeout(tm);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
      }
    }
  };

  if (cacheKey) {
    const existing = inflightReq.get(cacheKey);
    if (existing) return existing;
    const p = exec().finally(() => { if (inflightReq.get(cacheKey) === p) inflightReq.delete(cacheKey); });
    inflightReq.set(cacheKey, p);
    return p;
  }
  return exec();
}

export const api = {
  get: (path, query, opts = {}) => request('GET', path, { query, ...opts }),
  post: (path, json, query, opts = {}) => request('POST', path, { query, json, ...opts }),
  form: (path, form, query, opts = {}) => request('POST', path, { query, form, ...opts }),
  multipart: (path, formData, query) => request('POST', path, { query, body: formData }),
};

// Удобные обёртки над эндпоинтами бекенда
export const A = {
  // config
  toggles: () => api.get('config/toggles', { version_code: 26101718, is_beta: false, is_api_alt: mirrorEnabled() }).then((tg) => {
    if (tg.staticDomain) prefs.set('STATIC_DOMAIN', tg.staticDomain);
    if (typeof tg.shouldUseMirrorUrls === 'boolean') prefs.set('SHOULD_USE_MIRROR_URLS', tg.shouldUseMirrorUrls);
    // BASE_URL / EDITOR_URL / IFRAME-адреса тоже на зеркало
    if (mirrorEnabled()) for (const k of ['baseUrl', 'editorUrl', 'iframeEmbedUrl']) if (tg[k]) tg[k] = toMirror(tg[k], true);
    return tg;
  }),
  // auth
  signIn: (login, password) => api.form('auth/signIn', { login, password }, {}, { withToken: false }),
  qrCreate: (device = 'NavixOne') => api.form('auth/qr/create', { device }, {}, { withToken: false }),
  qrStatus: (key, secret) => api.form('auth/qr/status', { key, secret }, {}, { withToken: false }),
  signInByToken: (token) => api.get('profile/0', { token }, { withToken: false, noCache: true }),
  signUp: (login, email, password) => api.form('auth/signUp', { login, email, password }, {}, { withToken: false }),
  verify: (f) => api.form('auth/verify', f, {}, { withToken: false }),
  resend: (f) => api.form('auth/resend', f, {}, { withToken: false }),
  restore: (data) => api.form('auth/restore', { data }, {}, { withToken: false }),
  restoreVerify: (f) => api.form('auth/restore/verify', f, {}, { withToken: false }),
  restoreResend: (f) => api.form('auth/restore/resend', f, {}, { withToken: false }),
  // соцвход — токен уже получен в окне Electron, передаётся в тело
  signInWithYandex: (token) => api.form('auth/yandex', { yandexAccessToken: token }, {}, { withToken: false }),
  signInWithVk: (token) => api.form('auth/vk', { vkAccessToken: token }, {}, { withToken: false }),
  signInWithTelegram: (token) => api.form('auth/telegram', { telegramIdToken: token }, {}, { withToken: false }),
  signInWithGoogle: (token) => api.form('auth/google', { googleIdToken: token }, {}, { withToken: false }),
  // discover
  interesting: () => api.post('discover/interesting'),
  discussing: () => api.post('discover/discussing'),
  watching: (page) => api.post(`discover/watching/${page}`),
  recommendations: (page, prev = -1) => api.post(`discover/recommendations/${page}`, undefined, { previous_page: prev }),
  commentsWeek: () => api.post('discover/comments'),
  // releases
  release: (id, extended = true) => api.get(`release/${id}`, { extended_mode: extended }),
  random: (extended = true) => api.get('release/random', { extended_mode: extended }),
  randomFavorite: (extended = true) => api.get('release/random/favorite', { extended_mode: extended }),
  randomProfileList: (pid, status, extended = true) => api.get(`release/random/profile/list/${pid}/${status}`, { extended_mode: extended }),
  randomCollection: (cid, extended = true) => api.get(`release/collection/${cid}/random`, { extended_mode: extended }),
  vote: (id, v) => api.get(`release/vote/add/${id}/${v}`),
  deleteVote: (id) => api.get(`release/vote/delete/${id}`),
  filter: (page, body, extended = true) => api.post(`filter/${page}`, body, { extended_mode: extended }),
  related: (relatedId, page) => api.get(`related/${relatedId}/${page}`, {}, { apiVersion: 'v2' }),
  schedule: () => api.get('schedule'),
  videoMain: (rid) => api.get(`video/release/${rid}`),
  videos: (rid, page) => api.get(`video/release/${rid}/${page}`),
  videoCategory: (rid, cid, page) => api.get(`video/release/${rid}/category/${cid}/${page}`),
  // episodes
  types: (rid) => api.get(`episode/${rid}`),
  sources: (rid, typeId) => api.get(`episode/${rid}/${typeId}`),
  episodes: (rid, typeId, sourceId, sort = 1) => api.get(`episode/${rid}/${typeId}/${sourceId}`, { sort }),
  episodeTarget: (rid, sid, pos) => api.get(`episode/target/${rid}/${sid}/${pos}`),
  episodeWatch: (rid, sid, pos) => api.post(pos == null ? `episode/watch/${rid}/${sid}` : `episode/watch/${rid}/${sid}/${pos}`),
  episodeUnwatch: (rid, sid, pos) => api.post(pos == null ? `episode/unwatch/${rid}/${sid}` : `episode/unwatch/${rid}/${sid}/${pos}`),
  episodeUpdates: (rid, page) => api.get(`episode/updates/${rid}/${page}`),
  historyAdd: (rid, sid, pos) => api.get(`history/add/${rid}/${sid}/${pos}`),
  historyDelete: (rid) => api.get(`history/delete/${rid}`),
  history: (page) => api.get(`history/${page}`),
  typePin: (rid, tid) => api.get(`type/pin/${rid}/${tid}`),
  typeUnpin: (rid, tid) => api.get(`type/unpin/${rid}/${tid}`),
  // lists & favorites
  listAdd: (status, rid) => api.get(`profile/list/add/${status}/${rid}`),
  listDelete: (status, rid) => api.get(`profile/list/delete/${status}/${rid}`),
  profileList: (status, page, sort, filterAnnounce) => api.get(`profile/list/all/${status}/${page}`, { sort, filter_announce: filterAnnounce }),
  profileListBy: (pid, status, page, sort, filterAnnounce) => api.get(`profile/list/all/${pid}/${status}/${page}`, { sort, filter_announce: filterAnnounce }),
  favAdd: (rid) => api.get(`favorite/add/${rid}`),
  favDelete: (rid) => api.get(`favorite/delete/${rid}`),
  favorites: (page, sort, filterAnnounce) => api.get(`favorite/all/${page}`, { sort, filter_announce: filterAnnounce }),
  // search
  searchReleases: (page, body) => api.post(`search/releases/${page}`, body, {}, { apiVersion: 'v2' }),
  searchProfiles: (page, body) => api.post(`search/profiles/${page}`, body),
  searchCollections: (page, body) => api.post(`search/collections/${page}`, body),
  searchFavoriteCollections: (page, body) => api.post(`search/favoriteCollections/${page}`, body),
  searchProfileCollections: (pid, page, body, rid) => api.post(`search/profileCollections/${pid}/${page}`, body, { release_id: rid }),
  searchFeed: (page, body) => api.post(`search/feed/${page}`, body),
  searchFavorites: (page, body) => api.post(`search/favorites/${page}`, body),
  searchHistory: (page, body) => api.post(`search/history/${page}`, body),
  searchProfileList: (status, page, body) => api.post(`search/profile/list/${status}/${page}`, body),
  searchArticles: (page, body) => api.post(`search/articles/${page}`, body),
  searchChannels: (page, body) => api.post(`search/channels/${page}`, body),
  // comments
  releaseComments: (rid, page, sort) => api.get(`release/comment/all/${rid}/${page}`, { sort }),
  releaseComment: (cid) => api.get(`release/comment/${cid}`),
  releaseCommentReplies: (cid, page, sort) => api.post(`release/comment/replies/${cid}/${page}`, undefined, { sort }),
  releaseCommentAdd: (rid, body) => api.post(`release/comment/add/${rid}`, body),
  releaseCommentEdit: (cid, body) => api.post(`release/comment/edit/${cid}`, body),
  releaseCommentDelete: (cid) => api.get(`release/comment/delete/${cid}`),
  releaseCommentVote: (cid, v) => api.get(`release/comment/vote/${cid}/${v}`),
  profileReleaseComments: (pid, page, sort) => api.get(`release/comment/all/profile/${pid}/${page}`, { sort }),
  collectionComments: (id, page, sort) => api.get(`collection/comment/all/${id}/${page}`, { sort }),
  collectionCommentReplies: (cid, page, sort) => api.post(`collection/comment/replies/${cid}/${page}`, undefined, { sort }),
  collectionCommentAdd: (id, body) => api.post(`collection/comment/add/${id}`, body),
  collectionCommentVote: (cid, v) => api.get(`collection/comment/vote/${cid}/${v}`),
  collectionCommentDelete: (cid) => api.get(`collection/comment/delete/${cid}`),
  articleComments: (id, page, sort) => api.get(`article/comment/all/${id}/${page}`, { sort }),
  articleCommentReplies: (cid, page, sort) => api.post(`article/comment/replies/${cid}/${page}`, undefined, { sort }),
  articleCommentAdd: (id, body) => api.post(`article/comment/add/${id}`, body),
  articleCommentVote: (cid, v) => api.get(`article/comment/vote/${cid}/${v}`),
  articleCommentDelete: (cid) => api.get(`article/comment/delete/${cid}`),
  // collections
  collection: (id) => api.get(`collection/${id}`),
  collections: (page, prev, where, sort) => api.get(`collection/all/${page}`, { previous_page: prev, where, sort }),
  collectionReleases: (id, page) => api.get(`collection/${id}/releases/${page}`),
  profileCollections: (pid, page) => api.get(`collection/all/profile/${pid}/${page}`),
  releaseCollections: (rid, page, sort) => api.get(`collection/all/release/${rid}/${page}`, { sort }),
  collectionFavAdd: (id) => api.get(`collectionFavorite/add/${id}`),
  collectionFavDelete: (id) => api.get(`collectionFavorite/delete/${id}`),
  collectionFavorites: (page) => api.get(`collectionFavorite/all/${page}`),
  collectionMyReleaseAdd: (cid, rid) => api.get(`collectionMy/release/add/${cid}`, { release_id: rid }),
  // CollectionMyApi: тело { title, description, is_private, releases: [id] }; edit заменяет состав целиком
  collectionCreate: (body) => api.post('collectionMy/create', body),
  collectionEdit: (cid, body) => api.post(`collectionMy/edit/${cid}`, body),
  collectionDelete: (cid) => api.get(`collectionMy/delete/${cid}`),
  collectionMyReleases: (cid) => api.get(`collectionMy/${cid}/releases`),
  // profile
  profile: (id) => api.get(`profile/${id}`),
  profileInfo: () => api.get('profile/info'),
  profileSocial: (id) => api.get(`profile/social/${id}`),
  friends: (id, page) => api.get(`profile/friend/all/${id}/${page}`),
  friendRequestSend: (id) => api.get(`profile/friend/request/send/${id}`),
  friendRequestRemove: (id) => api.get(`profile/friend/request/remove/${id}`),
  friendRequestsIn: (page) => api.get(`profile/friend/requests/in/${page}`),
  friendRequestsOut: (page) => api.get(`profile/friend/requests/out/${page}`),
  friendRequestHide: (id) => api.get(`profile/friend/request/hide/${id}`),
  blockAdd: (id) => api.get(`profile/blocklist/add/${id}`),
  blockRemove: (id) => api.get(`profile/blocklist/remove/${id}`),
  votedReleases: (pid, page, sort) => api.get(`profile/vote/release/voted/${pid}/${page}`, { sort }),
  unvotedReleases: (page) => api.get(`profile/vote/release/unvoted/${page}`),
  preferenceMy: () => api.get('profile/preference/my'),
  statusEdit: (status) => api.post('profile/preference/status/edit', { status }),
  changePassword: (current, next) => api.form('profile/preference/password/change', { current, new: next }),
  // notifications
  notifCount: () => api.get('notification/count', undefined, { noCache: true }),
  notifAll: (page) => api.get(`notification/all/${page}`, undefined, { noCache: true }),
  notifRead: () => api.get('notification/read', undefined, { noCache: true }),
  notifDeleteAll: () => api.get('notification/delete/all', undefined, { noCache: true }),
  // feed / channels / articles
  feed: (page, channelId, date = 0) => api.get(`feed/all/${page}`, { channel_id: channelId, date }),
  latestArticles: (page) => api.get(`feed/latest/all/${page}`),
  article: (id) => api.get(`article/${id}`),
  articleVote: (id, v) => api.get(`article/vote/${id}/${v}`),
  channel: (id) => api.get(`channel/${id}`),
  blog: (pid) => api.get(`channel/blog/${pid}`),
  channelArticles: (cid, page) => api.post(`channel/${cid}/article/all/${page}`),
  channels: (page, body) => api.post(`channel/all/${page}`, body),
  channelRecommendations: (page, isBlog, excludeSubscribed) => api.get(`channel/recommendations/${page}`, { is_blog: isBlog, exclude_subscribed: excludeSubscribed }),
  channelSubscribe: (cid) => api.post(`channel/subscribe/${cid}`),
  channelUnsubscribe: (cid) => api.post(`channel/unsubscribe/${cid}`),
  subscriptions: (page, sort = 0) => api.get(`channel/subscription/all/${page}`, { sort }),
  // reports
  releaseReasons: () => api.get('report/release/reasons'),
  reportRelease: (body) => api.post('report/release', body),
  types_all: () => api.get('type/all'),
  // CollectionMyApi.editImage: multipart — файл в части "image", часть "name" = "image" (как шлёт Anixart);
  // ответ { code, url }, code 2 — коллекция не найдена
  collectionEditImage: (cid, blob, filename = 'cover.jpg') => {
    const fd = new FormData();
    fd.append('image', blob, filename);
    fd.append('name', 'image');
    return api.multipart(`collectionMy/editImage/${cid}`, fd);
  },
};

// Предзагрузка релиза при наведении на карточку (common.js → hoverPrefetch).
// Ограничения против спама: один запрос на id, не больше одного одновременно, не больше 15 в минуту;
// ответ живёт 30 с и отдаётся экрану релиза один раз.
const relPrefetch = new Map();
let prefetchTimes = [];
// { now } — нажатие (не наведение): не ждёт другой предзагрузки, но тоже в пределах лимита (30 в минуту)
export function prefetchRelease(id, { now: pressed = false } = {}) {
  if (!id || relPrefetch.has(id) || recentRelease(id)) return;
  const now = Date.now();
  if (!pressed && now < rateLimitUntil) return;
  prefetchTimes = prefetchTimes.filter((x) => now - x < 60000);
  if (prefetchTimes.length >= (pressed ? 30 : 15)) return;
  if (!pressed && [...relPrefetch.values()].some((x) => x.pending)) return;
  prefetchTimes.push(now);
  const e = { at: now, pending: true };
  e.p = A.release(id, true);
  e.p.then(() => { e.pending = false; }, () => { if (relPrefetch.get(id) === e) relPrefetch.delete(id); });
  relPrefetch.set(id, e);
  setTimeout(() => { if (relPrefetch.get(id) === e) relPrefetch.delete(id); }, 30000);
}
export function takePrefetchedRelease(id) {
  const e = relPrefetch.get(id);
  relPrefetch.delete(id);
  return e && Date.now() - e.at < 30000 ? e.p : null;
}
export function dropPrefetchedRelease(id) { relPrefetch.delete(id); }

// Недавно открытые релизы (5 минут, до 30 штук): повторный заход — сразу из памяти, без скелетона, а свежие
// данные приходят фоном к следующему разу. Раньше скелетон появлялся «через раз»: успеют ли данные за ожидание
// перехода, зависело от предзагрузки при наведении и скорости сети
const recent = new Map();
const RECENT_MS = 8 * 60000;
let cacheGen = 0;
export const releaseGen = () => cacheGen;
export function recentRelease(id) {
  const e = recent.get(id);
  if (!e || Date.now() - e.at > RECENT_MS) { recent.delete(id); return null; }
  return e.r;
}
// gen — поколение памяти на момент запроса (releaseGen()): ответ, запрошенный до смены аккаунта, не кладётся
export function rememberRelease(r, gen = cacheGen) {
  const id = r?.release?.id;
  if (!id || r.code !== 0 || gen !== cacheGen) return;
  recent.delete(id); recent.set(id, { r, at: Date.now() });
  if (recent.size > 60) recent.delete(recent.keys().next().value);
}
// статус, избранное и т. п. сменились (common.js releaseChanged) — и в памяти тоже
export function patchCachedRelease(id, fields) { const e = recent.get(id); if (e) Object.assign(e.r.release, fields); }
// Память недавно показанных экранов (профиль, коллекция и её релизы, «Популярное»): remembered(ключ, загрузка,
// onFresh) — повторный заход сразу из памяти (без скелетона), свежие данные фоном; изменились — onFresh(свежие),
// экран тихо обновляется. Первый заход — обычная загрузка. Те же правила, что у недавно открытых релизов
const reads = new Map();
// Предзагрузка первой страницы экрана с нажатия кнопки мыши (до отпускания и перехода ~100 мс — иначе ответ не
// успевал за ожидание перехода и мелькал скелетон: «Комментарии», уведомления). remembered() с тем же ключом
// подхватывает уже идущий запрос, а не шлёт второй
const inflight = new Map();
const INFLIGHT_MS = 15000;
export function prefetchRead(key, load) {
  const e = inflight.get(key);
  if (e && e.gen === cacheGen && Date.now() - e.at < INFLIGHT_MS) return e.p;
  const p = load(); p.catch(() => {});
  inflight.set(key, { p, at: Date.now(), gen: cacheGen });
  return p;
}
// Постоянный SWR-кэш в localStorage (ускоряет повторные открытия и холодный старт до 0 мс)
const SWR_PREFIX = 'anixart.swr.v1.';
const SWR_TTL_MS = 30 * 60000;
const SWR_MAX_ENTRY = 90000;
const SWR_MAX_KEYS = 24;
const swrSlot = (key) => `${SWR_PREFIX}${auth.profileId || 0}.${key}`;

function swrRead(key) {
  try {
    const raw = localStorage.getItem(swrSlot(key));
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj.at !== 'number' || Date.now() - obj.at > SWR_TTL_MS) {
      localStorage.removeItem(swrSlot(key));
      return null;
    }
    return { d: obj.d, at: obj.at, json: '' };
  } catch { return null; }
}

function swrWrite(key, data, jsonStr) {
  try {
    if (!jsonStr || jsonStr.length > SWR_MAX_ENTRY || jsonStr.includes('"[Circular]"')) return;
    const slot = swrSlot(key);
    const payload = JSON.stringify({ at: Date.now(), d: data });
    if (payload.length > SWR_MAX_ENTRY) return;
    // Ограничиваем число записей SWR в localStorage
    const own = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(SWR_PREFIX)) own.push(k);
    }
    if (own.length >= SWR_MAX_KEYS && !own.includes(slot)) {
      localStorage.removeItem(own[0]);
    }
    localStorage.setItem(slot, payload);
  } catch { /* квота или приватный режим */ }
}

function swrClearAll() {
  try {
    const toDrop = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(SWR_PREFIX)) toDrop.push(k);
    }
    for (const k of toDrop) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

const deferIdle = (fn) => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(fn, { timeout: 600 });
  else setTimeout(fn, 16);
};

export function remembered(key, load, onFresh) {
  const gen = cacheGen;
  let e = reads.get(key);
  if (!e) {
    const disk = swrRead(key);
    if (disk) { reads.set(key, disk); e = disk; }
  }
  const pre = inflight.get(key); inflight.delete(key);
  const p = (pre && pre.gen === cacheGen && Date.now() - pre.at < INFLIGHT_MS ? pre.p : load()).then((d) => {
    if (gen === cacheGen) {
      const entry = { d, at: Date.now(), json: '' };
      reads.delete(key); reads.set(key, entry);
      if (reads.size > 80) reads.delete(reads.keys().next().value);
      deferIdle(() => {
        if (gen !== cacheGen) return;
        const js = safeJson(d);
        entry.json = js;
        swrWrite(key, d, js);
      });
    }
    return d;
  });
  if (!e || Date.now() - e.at > SWR_TTL_MS) return p;
  p.then((d) => {
    if (gen !== cacheGen || !onFresh) return;
    const prevJson = e.json || (e.json = safeJson(e.d));
    const nextJson = safeJson(d);
    if (nextJson && nextJson !== prevJson) onFresh(d);
  }, () => {});
  return Promise.resolve(e.d);
}

// в памяти — и личные поля (статус, избранное, оценка): другой аккаунт их видеть не должен
window.addEventListener('auth-changed', () => {
  cacheGen += 1; recent.clear(); relPrefetch.clear(); reads.clear(); inflight.clear();
  respCache.clear(); inflightReq.clear(); swrClearAll();
});
// Обновить экран свайпом вниз (router.js reloadCurrent): следующие загрузки — с сервера, а не из памяти
export function forgetRecent() {
  recent.clear(); relPrefetch.clear(); reads.clear(); inflight.clear();
  respCache.clear(); swrClearAll();
}
export function forgetNotificationsCache() {
  for (const k of reads.keys()) { if (k.startsWith('notifications:')) reads.delete(k); }
  for (const k of inflight.keys()) { if (k.startsWith('notifications:')) inflight.delete(k); }
  for (const k of respCache.keys()) { if (k.includes('/api/notification/')) respCache.delete(k); }
  try {
    const drop = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(SWR_PREFIX) && k.includes('.notifications:')) drop.push(k);
    }
    for (const k of drop) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

export default api;

// Уведомления о сериях по спискам, озвучкам и релизам (NotificationPreferenceApi). Поля тел без @JsonProperty в
// официальном клиенте — в camelCase (как parentCommentId, searchBy), с аннотацией — как в ней
export const notifStatusEdit = (statuses) => api.post('profile/preference/notification/status/edit', { profileStatusNotificationPreferences: statuses });
export const notifTypeEdit = (types) => api.post('profile/preference/notification/type/edit', { profileTypeNotificationPreferences: types });
// переключатель «По выбранным релизам» (is_release_type_notifications_enabled): GET без параметров меняет на противоположное
export const notifSelectedReleasesToggle = () => api.get('profile/preference/notification/selected/releases/edit');
export const notifReleases = (page) => api.get(`profile/preference/notification/release/all/${page}`);
export const notifReleaseTypes = (rid) => api.get(`profile/preference/notification/release/type/${rid}`);
export const notifReleaseTypesEdit = (rid, types) => api.post('profile/preference/notification/release/type/edit', { release_id: rid, profile_release_type_notification_preferences: types });
// Экспорт и импорт закладок (ExportApi, ImportApi): списки 0 — избранное, 1–5 — статусы; sort 0 — по названию,
// 1 — по статусу, 2 — по оценке. Импорт: { selected_importer_name, watching, plans, completed, dropped, holdOn }
export const bookmarksExport = (lists, sort) => api.post('export/bookmarks', { bookmarksExportProfileLists: lists }, { sort });
export const bookmarksImportStatus = () => api.post('import/status');
export const bookmarksImport = (body) => api.post('import/bookmarks', body);
