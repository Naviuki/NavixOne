'use strict';
// Вход через соцсети:
//   Google   — в системном браузере через Firebase JS SDK (startBrowserLogin ниже), Firebase idToken (googleIdToken)
//   Telegram — PKCE, oauth.telegram.org/auth → code → /token → id_token (telegramIdToken)
//   VK       — VK ID: PKCE, id.vk.ru/authorize → code → /oauth2/auth → access_token
//   Yandex   — oauth.yandex.ru/authorize response_type=token → access_token из фрагмента
// Клиентские идентификаторы — из конфига (server/config.js); без них провайдер недоступен.
const crypto = require('crypto');
const config = require('./config');

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

const GOOGLE = {
  apiKey: config.get('social.google.apiKey'),
  authHandler: config.get('social.google.authHandler'),
};
const TELEGRAM = {
  clientId: config.get('social.telegram.clientId'),
  redirectUri: config.get('social.telegram.redirectUri'),
  redirectHost: hostOf(config.get('social.telegram.redirectUri')),
  scope: 'openid profile',
};
const vkId = config.get('social.vk.clientId');
const VK = {
  clientId: vkId,
  redirectUri: `vk${vkId}://vk.ru/blank.html`,
  scheme: `vk${vkId}`,
  scope: 'email',
};
const yandexId = config.get('social.yandex.clientId');
const YANDEX = {
  clientId: yandexId,
  redirectUri: `https://yx${yandexId}.oauth.yandex.ru/auth/finish?platform=android`,
  redirectHost: `yx${yandexId}.oauth.yandex.ru`,
};

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function pkce() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

const STATE_TTL_MS = 10 * 60 * 1000;
const pendingStates = new Map(); // state -> { provider, createdAt }

function prunePendingStates() {
  const now = Date.now();
  for (const [k, v] of pendingStates) {
    if (now - v.createdAt > STATE_TTL_MS) pendingStates.delete(k);
  }
  while (pendingStates.size > 64) {
    const first = pendingStates.keys().next().value;
    if (first === undefined) break;
    pendingStates.delete(first);
  }
}

function constantTimeEq(a, b) {
  const sa = Buffer.from(String(a || ''), 'utf8');
  const sb = Buffer.from(String(b || ''), 'utf8');
  if (!sa.length || sa.length !== sb.length) return false;
  return crypto.timingSafeEqual(sa, sb);
}

function verifyAndConsumeState(provider, params) {
  prunePendingStates();
  const actual = String((params && params.state) || '');
  const expected = String((params && params.expectedState) || '');
  if (actual && expected && !constantTimeEq(actual, expected)) {
    throw new Error('OAuth state mismatch');
  }
  const candidate = actual || expected;
  if (!candidate) throw new Error('Missing OAuth state');
  let matchedKey = null;
  for (const [k, v] of pendingStates) {
    if (v.provider === provider && constantTimeEq(k, candidate)) matchedKey = k;
  }
  if (!matchedKey) throw new Error('Invalid or expired OAuth state');
  pendingStates.delete(matchedKey);
}

// Параметры окна авторизации (Telegram, VK, Яндекс; Google — в системном браузере)
function authRequest(provider) {
  if (!(config.features().social || {})[provider]) throw new Error('Вход через этот сервис недоступен в этой сборке');
  prunePendingStates();
  const state = b64url(crypto.randomBytes(16));
  if (provider === 'telegram') {
    const { verifier, challenge } = pkce();
    pendingStates.set(state, { provider, createdAt: Date.now() });
    const url = `https://oauth.telegram.org/auth?client_id=${TELEGRAM.clientId}&response_type=code`
      + `&scope=${encodeURIComponent(TELEGRAM.scope)}&redirect_uri=${encodeURIComponent(TELEGRAM.redirectUri)}`
      + `&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`;
    return { url, redirectHost: TELEGRAM.redirectHost, redirectPrefix: TELEGRAM.redirectUri, verifier, state };
  }
  if (provider === 'vk') {
    const { verifier, challenge } = pkce();
    pendingStates.set(state, { provider, createdAt: Date.now() });
    const url = `https://id.vk.ru/authorize?client_id=${VK.clientId}&response_type=code`
      + `&redirect_uri=${encodeURIComponent(VK.redirectUri)}&code_challenge_method=s256&code_challenge=${challenge}`
      + `&state=${state}&scope=${encodeURIComponent(VK.scope)}&prompt=login&sdk_type=vkid`;
    return { url, redirectScheme: VK.scheme, redirectPrefix: VK.redirectUri, verifier, state };
  }
  if (provider === 'yandex') {
    pendingStates.set(state, { provider, createdAt: Date.now() });
    const url = `https://oauth.yandex.ru/authorize?response_type=token&client_id=${YANDEX.clientId}`
      + `&redirect_uri=${encodeURIComponent(YANDEX.redirectUri)}&state=${state}&force_confirm=true`;
    return { url, redirectHost: YANDEX.redirectHost, tokenInFragment: true, state };
  }
  throw new Error('unknown provider');
}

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

async function postForm(url, form, headers = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...headers },
    body: new URLSearchParams(form).toString(),
    signal: timeoutSignal(20000),
  });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = {}; }
  return { status: r.status, json, text };
}

// Обмен перехваченного редиректа на токен для бекенда Anixart
async function exchange(provider, params = {}) {
  if (!['telegram', 'vk', 'yandex'].includes(provider)) throw new Error('unknown provider');
  verifyAndConsumeState(provider, params);
  if (provider === 'telegram') {
    const { status, json, text } = await postForm('https://oauth.telegram.org/token', {
      grant_type: 'authorization_code', client_id: TELEGRAM.clientId, code: params.code,
      redirect_uri: TELEGRAM.redirectUri, code_verifier: params.verifier,
    });
    const token = json.id_token || json.result;
    if (!token) throw new Error(`Telegram: нет id_token (HTTP ${status}): ${text.slice(0, 150)}`);
    return { field: 'telegramIdToken', token };
  }
  if (provider === 'vk') {
    const { status, json, text } = await postForm('https://id.vk.ru/oauth2/auth', {
      grant_type: 'authorization_code', code: params.code, code_verifier: params.verifier,
      client_id: VK.clientId, device_id: params.device_id, redirect_uri: VK.redirectUri, state: params.state,
    });
    if (!json.access_token) throw new Error(`VK: нет access_token (HTTP ${status}): ${text.slice(0, 150)}`);
    return { field: 'vkAccessToken', token: json.access_token };
  }
  if (provider === 'yandex') {
    if (!params.access_token) throw new Error('Yandex: нет access_token');
    return { field: 'yandexAccessToken', token: params.access_token };
  }
  throw new Error('unknown provider');
}

// Google через системный браузер: во встроенных окнах Google отказывает («This browser or app may not be secure»).
// Приложение открывает в браузере /google-auth.html?n=<ключ>; страница входит через Firebase JS SDK
// (signInWithPopup) и отдаёт Firebase idToken сюда, приложение ждёт его в waitBrowserLogin.
const browserLogins = new Map(); // ключ → { created, result, waiters }
const BROWSER_LOGIN_TTL = 10 * 60 * 1000;

const BROWSER_LOGIN_MAX = 32;

function startBrowserLogin() {
  if (!config.features().social.google) throw new Error('Вход через Google недоступен в этой сборке');
  const now = Date.now();
  for (const [k, v] of browserLogins) if (now - v.created > BROWSER_LOGIN_TTL) browserLogins.delete(k);
  while (browserLogins.size >= BROWSER_LOGIN_MAX) {
    const first = browserLogins.keys().next().value;
    if (first === undefined) break;
    browserLogins.delete(first);
  }
  const n = b64url(crypto.randomBytes(18));
  browserLogins.set(n, { created: now, result: null, waiters: [] });
  return n;
}

function finishBrowserLogin(n, { idToken, email } = {}) {
  if (typeof n !== 'string' || n.length < 16 || n.length > 64) return false;
  if (typeof idToken !== 'string' || !idToken || idToken.length > 16384) return false;
  const s = browserLogins.get(n);
  if (!s) return false;
  const safeEmail = typeof email === 'string' ? email.slice(0, 256) : '';
  s.result = { field: 'googleIdToken', token: idToken, email: safeEmail };
  s.waiters.splice(0).forEach((fn) => fn(s.result));
  return true;
}

// Ждёт результат до ms; null — ещё не вошли (фронтенд повторяет запрос)
function waitBrowserLogin(n, ms = 25000) {
  const s = browserLogins.get(n);
  if (!s) return Promise.reject(new Error('Сеанс входа устарел, начните заново'));
  if (s.result) { browserLogins.delete(n); return Promise.resolve(s.result); }
  return new Promise((resolve) => {
    const done = (r) => { clearTimeout(timer); browserLogins.delete(n); resolve(r); };
    const timer = setTimeout(() => { s.waiters = s.waiters.filter((w) => w !== done); resolve(null); }, ms);
    s.waiters.push(done);
  });
}

function googleWebConfig() {
  return { apiKey: GOOGLE.apiKey, authDomain: hostOf(GOOGLE.authHandler) };
}

module.exports = { authRequest, exchange, startBrowserLogin, finishBrowserLogin, waitBrowserLogin, googleWebConfig, GOOGLE };
