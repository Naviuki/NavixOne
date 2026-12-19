// Вход, регистрация, подтверждение почты, восстановление пароля (form-urlencoded) + соцсети.
// Эндпоинты, поля и коды ответов — как в мобильном клиенте:
//   auth/signIn        login, password                         → 2 профиль не найден, 3 неверный пароль
//   auth/signUp        login, email, password                  → hash; 7 код уже отправлен (тоже на ввод кода)
//   auth/<соцсеть>     <токен>                                 → вход; 2 запрос отклонён, 3 не зарегистрирован
//   auth/<соцсеть>     login, email, <токен>                   → hash (Google: 8/9), VK/Telegram/Яндекс: 8 код уже отправлен
//   auth/verify        login, email, password | <токен>, hash, code
//   auth/resend        login, email, password | <токен>, hash  → timestampExpires; 6 рано запрашивать новый
//   auth/restore       data                                    → hash; 3 код уже отправлен
//   auth/restore/verify  data, password (новый), hash, code
//   auth/restore/resend  data, password, hash                  → timestampExpires; 4 рано запрашивать новый
import { h, icon, toast, dialog, openExternalUrl } from '../ui.js';
import { A, api, auth, forgetRecent } from '../api.js';
import { t } from '../store.js';
import { registerScreen, navigate, replace, switchTab } from '../router.js';
import { backToolbar } from './common.js';
import { renderQrSvg } from '../qr.js';

const SOCIAL = [
  ['yandex', 'Яндекс', 'ic_yandex'],
  ['vk', 'ВКонтакте', 'ic_vk'],
  ['telegram', 'Telegram', 'ic_telegram'],
  ['google', 'Google', 'ic_google'],
];

const TEXT = {
  loginEmpty: 'Никнейм не указан',
  loginShort: 'Никнейм слишком короткий',
  loginLong: 'Никнейм слишком длинный',
  loginInvalid: 'Недопустимый никнейм',
  loginTaken: 'Никнейм уже занят',
  emailEmpty: 'Email не указан',
  emailInvalid: 'Неверный Email',
  emailTaken: 'Email уже занят',
  emailDisallowed: 'Регистрация с этим почтовым сервисом невозможна',
  passwordShort: 'Пароль слишком короткий',
  passwordLong: 'Пароль слишком длинный',
  passwordInvalid: 'Недопустимый пароль',
  passwordMismatch: 'Пароли не совпадают',
  codeAlreadySent: 'Код уже был отправлен — проверьте почту.',
  codeCannotSend: 'Не удалось отправить код. Повторите попытку позднее.',
  codeInvalid: 'Неверный код',
  codeExpired: 'Срок действия кода истёк — запросите новый',
  hashInvalid: 'Сеанс подтверждения устарел — начните заново',
  codeStillActual: 'Новый код можно будет запросить чуть позже',
  codeResent: 'Новый код отправлен',
  profileNotFound: 'Профиль с таким никнеймом или Email не найден',
  serverRestricted: 'Сервер Anixart временно ограничил этот способ входа в сторонних клиентах. Войдите по QR-коду через приложение Anixart или по токену.',
};

function friendlyAuthError(e) {
  if (!e) return 'Не удалось связаться с сервером Anixart. Проверьте интернет и попробуйте снова.';
  if (e.body && typeof e.body.raw === 'string' && /<html|<!doctype|cloudflare/i.test(e.body.raw)) {
    return 'Провайдер или защитный экран заблокировал ответ сервера Anixart. Нажмите «Сменить сервер» или попробуйте с VPN.';
  }
  if (e.status === 403) return 'Сервер Anixart отклонил запрос (403). Попробуйте нажать «Сменить сервер».';
  if (e.status === 429) return 'Слишком много попыток входа — подождите минуту и попробуйте снова.';
  if (e.status === 502 || e.status === 503 || e.status === 504) return 'Нет связи с сервером Anixart — проверьте интернет или нажмите «Сменить сервер».';
  return String(e.message || e);
}

const mirrorHost = (u) => {
  try { return new URL(u).host; } catch { return String(u || ''); }
};

async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 12000) {
  const ac = new AbortController();
  const outer = opts.signal;
  const onAbort = () => ac.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) throw outer.reason || new DOMException('Aborted', 'AbortError');
    outer.addEventListener('abort', onAbort, { once: true });
  }
  const tm = setTimeout(() => ac.abort(new DOMException('Request timeout', 'TimeoutError')), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ac.signal });
    const data = await r.json().catch(() => null);
    if (!r.ok) return { __httpError: r.status, data };
    return data;
  } finally {
    clearTimeout(tm);
    if (outer) outer.removeEventListener('abort', onAbort);
  }
}

async function fetchApiMirrorInfo() {
  try {
    const data = await fetchJsonWithTimeout('/__api-mirror', {}, 8000);
    if (data && !data.__httpError) return data;
  } catch { /* ignore */ }
  return null;
}

async function switchApiMirror(base) {
  try {
    const data = await fetchJsonWithTimeout('/__api-mirror', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(base ? { base } : {}),
    }, 8000);
    if (data && !data.__httpError) {
      forgetRecent();
      return data;
    }
  } catch { /* ignore */ }
  return null;
}

function deviceLabel() {
  const cls = document.documentElement.classList;
  if (cls.contains('android')) return 'NavixOne Android';
  if (cls.contains('ios')) return 'NavixOne iOS';
  if (window.anixartNative) return 'NavixOne Desktop';
  return 'NavixOne Web';
}

function tooManyRegistrations() {
  dialog({ title: 'Ошибка', content: h('p', { style: { whiteSpace: 'pre-line' } }, t('error_too_many_registrations')), actions: [{ label: 'OK', primary: true }] });
}

function field(label, type = 'text', attrs = {}) {
  const input = h('input', { class: 'input', type, ...attrs });
  const err = h('div', { class: 'err-text' });
  const wrap = h('div', { class: 'field' }, h('label', null, label), input, err);
  wrap.input = input; wrap.setError = (m) => { err.textContent = m || ''; };
  return wrap;
}

// Никнейм с проверкой auth/checkLogin по мере ввода (3–20 символов) и подсказками свободных вариантов
function loginField() {
  const login = field('Никнейм');
  const sugg = h('div', { class: 'chips', style: { marginTop: '-6px', marginBottom: '10px' } });
  login.showSuggestions = (list) => sugg.replaceChildren(...(list || []).map((s) => h('button', { class: 'chip', onclick: () => { login.input.value = s; login.setError(''); sugg.replaceChildren(); } }, s)));
  let timer;
  login.input.addEventListener('input', () => {
    clearTimeout(timer);
    sugg.replaceChildren();
    timer = setTimeout(async () => {
      const v = login.input.value.trim();
      if (v.length < 3 || v.length > 20) return;
      try {
        const r = await api.form('auth/checkLogin', { login: v }, {}, { withToken: false });
        if (r.code !== 0) return;
        if (r.available) { login.setError(''); sugg.replaceChildren(h('span', { style: { color: 'var(--green)', fontSize: '13px' } }, 'Никнейм свободен')); }
        else { login.setError(TEXT.loginTaken); login.showSuggestions(r.suggested_logins); }
      } catch { /* проверка необязательна */ }
    }, 500);
  });
  login.suggestions = sugg;
  return login;
}

// Проверки формы до запроса — как в мобильном клиенте
function checkLogin(login) {
  const v = login.input.value.trim();
  if (!v) { login.setError(TEXT.loginEmpty); return null; }
  if (v.length < 3) { login.setError(TEXT.loginShort); return null; }
  if (v.length > 20) { login.setError(TEXT.loginLong); return null; }
  return v;
}
function checkEmail(email) {
  const v = email.input.value.trim().toLowerCase();
  if (!v) { email.setError(TEXT.emailEmpty); return null; }
  return v;
}
function checkPassword(pass, pass2) {
  const p = pass.input.value; const p2 = pass2.input.value;
  let ok = true;
  if (p.length < 6) { pass.setError(TEXT.passwordShort); ok = false; } else if (p.length > 32) { pass.setError(TEXT.passwordLong); ok = false; }
  if (p2.length < 6) { pass2.setError(TEXT.passwordShort); ok = false; } else if (p2.length > 32) { pass2.setError(TEXT.passwordLong); ok = false; } else if (ok && p !== p2) { pass2.setError(TEXT.passwordMismatch); ok = false; }
  return ok ? p : null;
}

function finishLogin(r) {
  auth.save(r.profileToken.token, r.profile);
  toast(`Добро пожаловать, ${r.profile.login}!`, { ok: true });
  setTimeout(() => switchTab('profile', { reset: true }), 0);
}

function wrap(title, sub, ...children) {
  return h('div', null, backToolbar(''), h('div', { class: 'auth-wrap' },
    h('div', { class: 'logo-big' }, icon('logo', 'big')), h('h1', null, title), sub ? h('div', { class: 'sub' }, sub) : null, ...children));
}

// ---------- Соцсети ----------

// Строка ожидания для диалога входа: маленький спиннер и пояснение, что делать
const waitRow = (text) => h('div', { class: 'wait-row' }, h('div', { class: 'spinner sm' }), h('span', null, text));

// Google: во встроенных окнах Google отказывает во входе, поэтому — системный браузер. Сервер выдаёт
// одноразовый ключ и страницу /google-auth.html; ждём, пока она вернёт Firebase idToken. null — отмена.
async function googleBrowserLogin(label) {
  const s = await fetchJsonWithTimeout('/social/google/start', {}, 12000);
  if (!s || s.__httpError) throw new Error('Не удалось запустить вход через браузер');
  if (s.error) throw new Error(s.error);
  let canceled = false;
  const pollAc = new AbortController();
  const open = () => openExternalUrl(s.url);
  const wait = dialog({
    title: `Вход через ${label}`,
    content: waitRow('Продолжите вход в открывшемся браузере — приложение подхватит его само.'),
    actions: [{ label: 'Открыть снова', onClick: () => { open(); return true; } }, { label: 'Отмена' }],
    onClose: () => { canceled = true; pollAc.abort(); },
  });
  open();
  let transientErrors = 0;
  while (!canceled) {
    let r = null;
    try {
      r = await fetchJsonWithTimeout(`/social/google/wait?n=${encodeURIComponent(s.n)}`, { signal: pollAc.signal }, 35000);
    } catch (e) {
      if (canceled) break;
      transientErrors += 1;
      if (transientErrors >= 5) { wait.close(); throw e; }
      await new Promise((ok) => setTimeout(ok, 1500));
      continue;
    }
    if (canceled) break;
    if (!r || r.__httpError) {
      transientErrors += 1;
      if (transientErrors >= 5) { wait.close(); throw new Error('Потеряна связь с сервером входа'); }
      await new Promise((ok) => setTimeout(ok, 1500));
      continue;
    }
    transientErrors = 0;
    if (r.error) { wait.close(); throw new Error(r.error); }
    // результат приходит, пока на экране ещё браузер: дальше — запрос входа, а в фоне Android не даёт приложению
    // сети (ENOTFOUND → «HTTP 502», вход «через раз») — продолжаем, когда приложение снова на экране
    if (!r.pending) { wait.close(); window.focus(); await whenVisible(); return r; }
  }
  return null;
}

const whenVisible = () => (document.visibilityState === 'visible' ? Promise.resolve() : new Promise((ok) => {
  const f = () => { if (document.visibilityState === 'visible') { document.removeEventListener('visibilitychange', f); ok(); } };
  document.addEventListener('visibilitychange', f);
}));
// сбой сети (а не ответ бекенда): shim.js и server/index.js отвечают на него 502 с code −1
const netError = (e) => e && (e.name === 'TimeoutError' || (e.status === 502 && e.body && e.body.code === -1));
// Вход по токену соцсети: сразу после возврата из браузера сеть у приложения бывает ещё не поднята — повторяем
// сетевой сбой до ~10 с (вход по токену ничего не записывает, повтор безопасен)
async function socialAuthRequest(provider, fieldName, token) {
  for (let i = 0; ; i++) {
    try { return await api.form(`auth/${provider}`, { [fieldName]: token }, {}, { withToken: false }); }
    catch (e) { if (i >= 6 || !netError(e)) throw e; await new Promise((ok) => setTimeout(ok, 1500)); }
  }
}

// Токен соцсети: окно Electron (Google — системный браузер) → обмен на сервере → { field, token, email? }
// (и привязка соцсети к аккаунту в настройках профиля, profile-settings.js)
export async function socialToken(provider, label) {
  if (provider === 'google') return googleBrowserLogin(label);
  const loading = dialog({
    title: `Вход через ${label}`,
    content: waitRow(`Завершите вход в окне ${label}.`),
    actions: [{ label: 'Отмена', onClick: () => { window.anixartNative?.cancelSocialAuth?.(); } }],
  });
  try {
    const req = await fetchJsonWithTimeout(`/social/request?provider=${encodeURIComponent(provider)}`, {}, 12000);
    if (!req || req.__httpError) throw new Error('Не удалось подготовить вход через соцсеть');
    if (req.error) throw new Error(req.error);
    req.provider = provider;
    const res = await window.anixartNative.socialAuth(req);
    if (!res || !res.ok) { if (res && res.error && res.error !== 'canceled') toast(res.error); return null; }
    const ex = await fetchJsonWithTimeout(`/social/exchange?provider=${encodeURIComponent(provider)}`, {
      // verifier (PKCE) и state остаются у фронтенда с момента /social/request
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...res.params, verifier: req.verifier, expectedState: req.state }),
    }, 20000);
    if (!ex || ex.__httpError) { toast('Ошибка обмена токена'); return null; }
    if (ex.error) { toast(ex.error); return null; }
    return ex;
  } finally { loading.close(); }
}

async function socialLogin(provider, label) {
  if (provider !== 'google' && !(window.anixartNative && window.anixartNative.socialAuth)) {
    toast('Вход через соцсети доступен только в приложении NavixOne');
    return;
  }
  try {
    const ex = await socialToken(provider, label);
    if (!ex) return;
    const r = await socialAuthRequest(provider, ex.field, ex.token);
    if (r.code === 0 && r.profile && r.profileToken) return finishLogin(r);
    // 3 — аккаунта ещё нет: регистрация. Почту подставляем: Яндекс отдаёт её в ответе, Google — Firebase
    if (r.code === 3) return navigate('social-register', { provider, label, field: ex.field, token: ex.token, email: provider === 'yandex' ? (r.email || '') : (ex.email || '') });
    if (r.code === 2) return toast(`${label} не подтвердил вход. Попробуйте ещё раз.`);
    if (r.code === 1) return toast(TEXT.serverRestricted, { ms: 4500 });
    toast(`Не удалось войти через ${label} (код ${r.code ?? '—'})`);
  } catch (e) { toast(friendlyAuthError(e)); }
}

// ---------- Вход по токену (для опытных пользователей) ----------
function openTokenLoginDialog() {
  const tokField = field('Токен сессии Anixart', 'password', { placeholder: 'Вставьте токен профиля', autocomplete: 'off' });
  const hint = h('p', { class: 'muted', style: { fontSize: '13px', margin: '0 0 12px', lineHeight: '1.45' } },
    'Токен подходит, если он уже сохранён у вас из другого клиента или браузера (localStorage → anixart.token). Если токена нет — проще войти по QR-коду через мобильное приложение Anixart.');
  dialog({
    title: 'Вход по токену',
    content: h('div', null, hint, tokField),
    actions: [
      { label: 'Отмена' },
      {
        label: 'Войти',
        primary: true,
        onClick: async () => {
          tokField.setError('');
          const raw = tokField.input.value.trim();
          if (!raw || raw.length < 8) {
            tokField.setError('Введите корректный токен сессии');
            return true;
          }
          try {
            let r = await A.signInByToken(raw);
            let prof = r && r.profile ? r.profile : null;
            if (!prof) {
              const info = await api.get('profile/info', { token: raw }, { withToken: false, noCache: true }).catch(() => null);
              if (info && info.code === 0 && (info.profile || info.id)) prof = info.profile || info;
            }
            if (!prof || !prof.id) {
              tokField.setError('Токен недействителен или срок его действия истёк');
              return true;
            }
            finishLogin({ profileToken: { token: raw }, profile: prof });
            return false;
          } catch (e) {
            tokField.setError(friendlyAuthError(e));
            return true;
          }
        },
      },
    ],
  });
  setTimeout(() => tokField.input.focus(), 40);
}

// Регистрация через соцсеть: никнейм + email → auth/<соцсеть> → код на почту → auth/verify с токеном.
// Коды у Google свои: 8/9 — код отправлен (9 — уже был), 10 почтовый сервис запрещён, 11 слишком много регистраций;
// у VK, Telegram и Яндекса: 8 — код уже был отправлен, 9 почтовый сервис запрещён, 10 слишком много регистраций.
registerScreen('social-register', ({ provider, label, field: tokenField, token, email: emailValue }) => {
  const google = provider === 'google';
  const login = loginField();
  const email = field('Email', 'email');
  if (emailValue) email.input.value = emailValue;
  const btn = h('button', { class: 'btn btn-primary lg block' }, 'Создать профиль');
  btn.onclick = async () => {
    login.setError(''); email.setError('');
    const l = checkLogin(login); const e = checkEmail(email);
    if (!l || !e) return;
    btn.disabled = true;
    try {
      const r = await api.form(`auth/${provider}`, { login: l, email: e, [tokenField]: token }, {}, { withToken: false });
      if (r.code === 0 && r.profile && r.profileToken) return finishLogin(r);
      const sent = google ? [8, 9] : [0, 8];
      const already = google ? 9 : 8;
      if (sent.includes(r.code)) {
        if (r.code === already) toast(TEXT.codeAlreadySent);
        return replace('verify', { login: l, email: e, social: { field: tokenField, token }, hash: r.hash, expires: r.codeTimestampExpires });
      }
      if (r.code === 1) return toast(TEXT.serverRestricted, { ms: 4500 });
      if (r.code === 2) return toast(`${label} не подтвердил вход. Начните заново.`);
      if (r.code === 4) return login.setError(TEXT.loginInvalid);
      if (r.code === 5) return email.setError(TEXT.emailInvalid);
      if (r.code === 6) { login.setError(TEXT.loginTaken); return login.showSuggestions(r.suggested_logins); }
      if (r.code === 7) return email.setError(TEXT.emailTaken);
      if (r.code === (google ? 10 : 9)) return email.setError(TEXT.emailDisallowed);
      if (r.code === (google ? 11 : 10)) return tooManyRegistrations();
      toast(`Не удалось создать профиль (код ${r.code ?? '—'})`);
    } catch (err) { toast(friendlyAuthError(err)); } finally { btn.disabled = false; }
  };
  return wrap('Почти готово', `Осталось придумать никнейм — вход через ${label}`, login, login.suggestions, email, btn);
});

// ---------- Вход (QR-код Anixart + пароль + соцсети + токен) ----------

registerScreen('auth', (_p, ctx) => {
  let mode = 'qr'; // QR работает стабильно на всех серверах Anixart, а пароль доступен в один клик
  let disposed = false;
  let qrPollTimer = 0;
  let qrTickTimer = 0;
  let qrGen = 0;

  const stopQr = () => {
    qrGen += 1;
    clearTimeout(qrPollTimer); qrPollTimer = 0;
    clearInterval(qrTickTimer); qrTickTimer = 0;
  };
  ctx.setDispose(() => { disposed = true; stopQr(); });

  // Переключатель режима: QR-код | Логин и пароль
  const tabQr = h('button', { class: 'auth-mode-btn active', type: 'button', onclick: () => setMode('qr') }, 'По QR-коду');
  const tabPass = h('button', { class: 'auth-mode-btn', type: 'button', onclick: () => setMode('pass') }, 'Логин и пароль');
  const modeBar = h('div', { class: 'auth-mode-bar', role: 'tablist' }, tabQr, tabPass);

  // --- Панель QR-входа ---
  const qrFrame = h('div', { class: 'auth-qr-frame' });
  const qrPinEl = h('div', { class: 'auth-qr-pin' });
  const qrStatusEl = h('div', { class: 'auth-qr-status' }, 'Создаём QR-код…');
  const qrTimerEl = h('div', { class: 'auth-qr-timer muted' });
  const qrOpenAppBtn = h('a', { class: 'btn btn-tonal', style: { display: 'none', marginTop: '6px', textDecoration: 'none' } }, 'Открыть в приложении Anixart');
  const qrRefreshBtn = h('button', { class: 'btn btn-tonal', type: 'button', onclick: () => startQr(false) }, 'Обновить QR-код');
  const qrSwitchBtn = h('button', {
    class: 'btn btn-text',
    type: 'button',
    onclick: async () => {
      const m = await switchApiMirror();
      updateMirrorLabel(m);
      if (m && m.apiBase) toast(`Сервер: ${mirrorHost(m.apiBase)}`);
      startQr(false);
    },
  }, 'Сменить сервер');
  const qrRetryRow = h('div', { class: 'row', style: { display: 'none', gap: '8px', marginTop: '8px', justifyContent: 'center', flexWrap: 'wrap' } }, qrRefreshBtn, qrSwitchBtn);
  const qrHint = h('div', { class: 'auth-qr-steps muted' },
    h('div', null, '1. Откройте камеру телефона или приложение Anixart'),
    h('div', null, '2. Отсканируйте QR-код (или нажмите «Открыть в приложении Anixart» на том же телефоне)'),
    h('div', null, '3. Введите 4-значный код подтверждения и подтвердите вход'));
  const qrPane = h('div', { class: 'auth-qr-pane' }, qrFrame, qrPinEl, qrStatusEl, qrTimerEl, qrOpenAppBtn, qrRetryRow, qrHint);

  const mirrorTextEl = h('span', { class: 'muted3' }, '');
  const updateMirrorLabel = (info) => {
    if (info && info.apiBase) mirrorTextEl.textContent = `Сервер: ${mirrorHost(info.apiBase)}`;
  };
  fetchApiMirrorInfo().then(updateMirrorLabel);

  const fmtLeft = (sec) => {
    const s = Math.max(0, Math.ceil(sec));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  };

  async function startQr(retried = false) {
    stopQr();
    const my = qrGen;
    qrRetryRow.style.display = 'none';
    qrOpenAppBtn.style.display = 'none';
    qrOpenAppBtn.removeAttribute('href');
    qrPinEl.replaceChildren();
    qrTimerEl.textContent = '';
    qrStatusEl.className = 'auth-qr-status';
    qrStatusEl.textContent = retried ? 'Пробуем резервный сервер Anixart…' : 'Генерируем QR-код…';
    qrFrame.replaceChildren(h('div', { class: 'spinner' }));
    try {
      const r = await A.qrCreate(deviceLabel());
      if (disposed || my !== qrGen) return;
      if (!r || r.code !== 0 || !r.key || !r.secret) {
        if (!retried && (!r || r.code !== 6)) {
          const m = await switchApiMirror();
          updateMirrorLabel(m);
          if (m && m.mirrors && m.mirrors.length > 1) return startQr(true);
        }
        qrFrame.replaceChildren(icon('ic_info_outline', 'big muted'));
        if (r && r.code === 6) {
          qrStatusEl.textContent = 'Слишком частые запросы QR-кода — подождите минуту';
        } else if (r && typeof r.raw === 'string' && /<html|<!doctype|cloudflare/i.test(r.raw)) {
          qrStatusEl.textContent = 'Ответ сервера Anixart заблокирован провайдером — нажмите «Сменить сервер» или включите VPN';
        } else {
          const codeHint = r && r.code != null ? ` (код ${r.code})` : '';
          qrStatusEl.textContent = `Сервер Anixart не выдал QR-код${codeHint} — попробуйте сменить сервер или повторить`;
        }
        qrRetryRow.style.display = 'flex';
        return;
      }
      const payload = `anixart://sign-in/qr?key=${encodeURIComponent(r.key)}`;
      qrFrame.replaceChildren(renderQrSvg(payload, { quiet: 4, px: 224 }));
      qrOpenAppBtn.setAttribute('href', payload);
      qrOpenAppBtn.style.display = '';
      if (r.pin) {
        qrPinEl.replaceChildren(
          h('span', { class: 'muted', style: { fontSize: '12px' } }, 'Код подтверждения: '),
          h('strong', { class: 'auth-qr-pin-code' }, String(r.pin)),
        );
      }
      qrStatusEl.textContent = 'Ожидаем сканирование в приложении Anixart…';
      const expiresAt = Date.now() + (Number(r.expires_in) || 600) * 1000;
      const pollMs = Math.max(2000, (Number(r.poll_interval) || 3) * 1000);

      const paintClock = () => {
        const left = (expiresAt - Date.now()) / 1000;
        if (left <= 0) {
          stopQr();
          qrStatusEl.className = 'auth-qr-status';
          qrStatusEl.textContent = 'Срок действия QR-кода истёк';
          qrTimerEl.textContent = '';
          qrOpenAppBtn.style.display = 'none';
          qrRetryRow.style.display = 'flex';
          return;
        }
        qrTimerEl.textContent = `Действует ещё ${fmtLeft(left)}`;
      };
      paintClock();
      qrTickTimer = setInterval(paintClock, 1000);

      const poll = async () => {
        if (disposed || my !== qrGen) return;
        if (document.visibilityState !== 'visible') {
          qrPollTimer = setTimeout(poll, pollMs);
          return;
        }
        try {
          const st = await A.qrStatus(r.key, r.secret);
          if (disposed || my !== qrGen) return;
          if (st && st.code === 0) {
            const tokObj = st.profileToken || (st.token ? { token: st.token } : null);
            if (st.status === 2 && st.profile && tokObj && tokObj.token) {
              stopQr();
              qrStatusEl.className = 'auth-qr-status ok';
              qrStatusEl.textContent = 'Вход подтверждён!';
              finishLogin({ profile: st.profile, profileToken: tokObj });
              return;
            }
            if (st.status === 1) {
              qrStatusEl.className = 'auth-qr-status ok';
              qrStatusEl.textContent = st.device
                ? `Отсканировано (${st.device}) — введите код ${r.pin || ''} на телефоне`
                : `QR-код отсканирован — введите код ${r.pin || ''} на телефоне`;
            }
            if (st.status === 3 || st.status === 4) {
              stopQr();
              qrStatusEl.className = 'auth-qr-status';
              qrStatusEl.textContent = st.status === 4 ? 'Вход отклонён на телефоне' : 'Срок действия QR-кода истёк';
              qrTimerEl.textContent = '';
              qrOpenAppBtn.style.display = 'none';
              qrRetryRow.style.display = 'flex';
              return;
            }
            qrPollTimer = setTimeout(poll, pollMs);
            return;
          }
          if (st && st.code === 2) {
            stopQr();
            qrStatusEl.className = 'auth-qr-status';
            qrStatusEl.textContent = 'Срок действия QR-кода истёк';
            qrTimerEl.textContent = '';
            qrOpenAppBtn.style.display = 'none';
            qrRetryRow.style.display = 'flex';
            return;
          }
          if (st && st.code === 3) {
            stopQr();
            qrStatusEl.className = 'auth-qr-status';
            qrStatusEl.textContent = 'Вход отклонён на телефоне';
            qrTimerEl.textContent = '';
            qrOpenAppBtn.style.display = 'none';
            qrRetryRow.style.display = 'flex';
            return;
          }
          if (st && (st.code === 4 || st.code === 6)) {
            stopQr();
            qrStatusEl.className = 'auth-qr-status';
            qrStatusEl.textContent = 'Слишком много попыток — обновите QR-код чуть позже';
            qrOpenAppBtn.style.display = 'none';
            qrRetryRow.style.display = 'flex';
            return;
          }
        } catch {
          // Кратковременный сбой сети — продолжаем опрос без всплывающей ошибки
        }
        qrPollTimer = setTimeout(poll, pollMs);
      };
      qrPollTimer = setTimeout(poll, pollMs);
    } catch (e) {
      if (disposed || my !== qrGen) return;
      if (!retried) {
        const m = await switchApiMirror();
        updateMirrorLabel(m);
        if (m && m.mirrors && m.mirrors.length > 1) return startQr(true);
      }
      qrFrame.replaceChildren(icon('ic_info_outline', 'big muted'));
      qrStatusEl.textContent = friendlyAuthError(e);
      qrRetryRow.style.display = 'flex';
    }
  }

  // --- Панель входа по логину и паролю ---
  const login = field('Почта или никнейм', 'text', { autocomplete: 'username' });
  const pass = field('Пароль', 'password', { autocomplete: 'current-password' });
  const btn = h('button', { class: 'btn btn-primary lg block', type: 'button' }, 'Войти');
  const restrictBox = h('div', { class: 'auth-restrict-box', style: { display: 'none' } },
    h('div', { class: 'auth-restrict-title' }, 'Вход по паролю ограничен сервером Anixart'),
    h('div', { class: 'muted', style: { fontSize: '13px', lineHeight: '1.45' } },
      'Текущий сервер Anixart отклонил вход по паролю. Попробуйте сменить зеркало, войти по QR-коду или по токену.'),
    h('div', { class: 'row', style: { gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => setMode('qr') }, 'Войти по QR-коду'),
      h('button', {
        class: 'btn btn-tonal',
        type: 'button',
        onclick: async () => {
          const m = await switchApiMirror();
          updateMirrorLabel(m);
          if (m && m.apiBase) toast(`Сервер: ${mirrorHost(m.apiBase)}`);
          submit();
        },
      }, 'Другой сервер'),
      h('button', { class: 'btn btn-tonal', type: 'button', onclick: openTokenLoginDialog }, 'По токену')));

  async function submit(retried = false) {
    login.setError(''); pass.setError('');
    restrictBox.style.display = 'none';
    const l = login.input.value.trim(); const p = pass.input.value;
    if (!l) return login.setError('Никнейм или Email не указан');
    if (!p) return pass.setError('Пароль не указан');
    btn.disabled = true;
    try {
      const r = await A.signIn(l, p);
      if (r && r.code === 0 && r.profile && r.profileToken) return finishLogin(r);
      if (r && typeof r.raw === 'string' && /<html|<!doctype|cloudflare/i.test(r.raw)) {
        if (!retried) {
          const m = await switchApiMirror();
          updateMirrorLabel(m);
          if (m && m.mirrors && m.mirrors.length > 1) return submit(true);
        }
        toast('Провайдер заблокировал ответ Anixart — попробуйте сменить сервер или включить VPN', { ms: 5000 });
        restrictBox.style.display = '';
      } else if (r && r.code === 2) login.setError(TEXT.profileNotFound);
      else if (r && r.code === 3) pass.setError('Неверный пароль');
      else if (r && r.code === 1) restrictBox.style.display = '';
      else if (r && r.code === 4) login.setError('Профиль заблокирован или удалён');
      else if (r && r.code === 6) toast('Слишком много попыток входа — подождите минуту и попробуйте снова.', { ms: 4500 });
      else toast(`Не удалось войти (код ${r && r.code != null ? r.code : '—'}). Попробуйте сменить сервер.`);
    } catch (e) {
      if (!retried && (netError(e) || e.status === 502 || e.status === 503 || e.status === 504)) {
        const m = await switchApiMirror();
        updateMirrorLabel(m);
        if (m && m.mirrors && m.mirrors.length > 1) return submit(true);
      }
      toast(friendlyAuthError(e));
    } finally { btn.disabled = false; }
  }
  btn.onclick = submit;
  pass.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });

  const passPane = h('div', { class: 'auth-pass-pane', style: { display: 'none' } },
    login, pass, btn, restrictBox,
    h('div', { class: 'row', style: { justifyContent: 'space-between', marginTop: '14px' } },
      h('button', { class: 'btn btn-text', type: 'button', onclick: () => navigate('restore') }, 'Забыли пароль?'),
      h('button', { class: 'btn btn-text', type: 'button', onclick: () => navigate('signup') }, 'Регистрация')));

  function setMode(next) {
    mode = next;
    const isQr = mode === 'qr';
    tabQr.classList.toggle('active', isQr);
    tabPass.classList.toggle('active', !isQr);
    qrPane.style.display = isQr ? '' : 'none';
    passPane.style.display = isQr ? 'none' : '';
    if (isQr) startQr();
    else { stopQr(); setTimeout(() => login.input.focus(), 20); }
  }

  const tokenBtn = h('button', {
    class: 'btn btn-text', type: 'button',
    style: { alignSelf: 'center', marginTop: '8px', fontSize: '13px' },
    onclick: openTokenLoginDialog,
  }, 'Войти по токену');

  const inApp = !!(window.anixartNative && window.anixartNative.socialAuth);
  const socialButtons = SOCIAL.map(([provider, label2, ic]) => h('button', {
    class: 'icon-btn', title: `Войти через ${label2}`, style: { width: '52px', height: '52px', border: '1px solid var(--sep)' },
    onclick: () => socialLogin(provider, label2),
  }, h('img', { src: `/icons/${ic}.svg`, style: { width: '24px', height: '24px' }, alt: label2 })));
  const socialTitle = h('div', { class: 'muted', style: { textAlign: 'center', marginTop: '14px', fontSize: '13px' } }, 'Войти с помощью');
  const socialRow = h('div', { class: 'row', style: { justifyContent: 'center', gap: '12px', margin: '14px 0 4px' } }, socialButtons);
  const socialNote = inApp ? null : h('div', { class: 'muted3', style: { fontSize: '12px', textAlign: 'center', marginTop: '6px' } }, 'Яндекс, ВКонтакте и Telegram — в приложении NavixOne');
  fetch('/__features').then((r) => r.json()).then((f) => {
    SOCIAL.forEach(([provider], i) => { if (!f.social[provider] || (!inApp && provider !== 'google')) socialButtons[i].remove(); });
    if (!socialRow.children.length) [socialTitle, socialRow, socialNote].forEach((el) => el && el.remove());
  }).catch(() => {});

  const mirrorBar = h('div', { class: 'row', style: { justifyContent: 'center', gap: '8px', marginTop: '10px', fontSize: '12px' } },
    mirrorTextEl,
    h('button', {
      class: 'btn btn-text',
      type: 'button',
      style: { fontSize: '12px', minHeight: 'auto', padding: '2px 6px' },
      onclick: async () => {
        const m = await switchApiMirror();
        updateMirrorLabel(m);
        if (m && m.apiBase) toast(`Переключено на ${mirrorHost(m.apiBase)}`);
        if (mode === 'qr') startQr(false);
      },
    }, 'Сменить'));

  startQr();
  return wrap('С возвращением', 'Войдите в аккаунт Anixart', modeBar, qrPane, passPane, tokenBtn, socialTitle, socialRow, socialNote, mirrorBar);
});

// ---------- Регистрация ----------

registerScreen('signup', () => {
  const login = loginField(); const email = field('Email', 'email'); const pass = field('Пароль', 'password'); const pass2 = field('Повторите пароль', 'password');
  const terms = h('input', { type: 'checkbox' });
  const btn = h('button', { class: 'btn btn-primary lg block' }, 'Создать профиль');
  btn.onclick = async () => {
    [login, email, pass, pass2].forEach((f) => f.setError(''));
    const l = checkLogin(login); const e = checkEmail(email); const p = checkPassword(pass, pass2);
    if (!l || !e || !p) return;
    if (!terms.checked) return toast('Чтобы создать профиль, примите пользовательское соглашение.');
    btn.disabled = true;
    try {
      const r = await A.signUp(l, e, p);
      if (r.code === 0 || r.code === 7) {
        if (r.code === 7) toast(TEXT.codeAlreadySent);
        return navigate('verify', { login: l, email: e, password: p, hash: r.hash, expires: r.codeTimestampExpires });
      }
      if (r.code === 1) return toast('Регистрация временно доступна только в официальном приложении Anixart — после создания войдите здесь по QR-коду.', { ms: 4800 });
      if (r.code === 2) return login.setError(TEXT.loginInvalid);
      if (r.code === 3) return email.setError(TEXT.emailInvalid);
      if (r.code === 4) return pass.setError(TEXT.passwordInvalid);
      if (r.code === 5) { login.setError(TEXT.loginTaken); return login.showSuggestions(r.suggested_logins); }
      if (r.code === 6) return email.setError(TEXT.emailTaken);
      if (r.code === 8) return dialog({ title: 'Ошибка', content: h('p', null, TEXT.codeCannotSend), actions: [{ label: 'OK', primary: true }] });
      if (r.code === 9) return email.setError(TEXT.emailDisallowed);
      if (r.code === 10) return tooManyRegistrations();
      toast(`Не удалось создать профиль (код ${r.code ?? '—'})`);
    } catch (er) { toast(friendlyAuthError(er)); } finally { btn.disabled = false; }
  };
  return wrap('Создать профиль', 'Аккаунт Anixart — займёт меньше минуты', login, login.suggestions, email, pass, pass2,
    h('label', { class: 'row', style: { margin: '4px 0 16px', alignItems: 'flex-start' } }, terms, h('span', { class: 'muted', style: { fontSize: '13px' } }, 'Я принимаю пользовательское соглашение и политику конфиденциальности Anixart')),
    btn, h('button', { class: 'btn btn-text', style: { marginTop: '12px' }, onclick: () => history.back() }, 'Уже есть профиль? Войти'));
});

// ---------- Ввод кода из письма ----------

function codeScreen(title, text, onVerify, onResend, expires, ctx) {
  const code = field('Код из письма', 'text', { inputmode: 'numeric', maxlength: 4, style: { letterSpacing: '10px', fontSize: '22px', textAlign: 'center' } });
  const btn = h('button', { class: 'btn btn-primary lg block' }, 'Подтвердить');
  const resend = h('button', { class: 'btn btn-text', style: { marginTop: '12px' } }, 'Не получили код? Отправить ещё раз');
  let until = expires || 0;
  let tickTimer = 0;
  let dead = false;
  ctx?.setDispose(() => { dead = true; clearTimeout(tickTimer); });
  const tick = () => {
    if (dead) return;
    const left = Math.ceil(until - Date.now() / 1000);
    resend.disabled = left > 0;
    resend.textContent = left > 0 ? `Отправить ещё раз через ${left} c` : 'Не получили код? Отправить ещё раз';
    if (left > 0) tickTimer = setTimeout(tick, 1000);
  };
  tick();
  const submit = async () => {
    code.setError('');
    const v = code.input.value.trim();
    if (!v) return code.setError(TEXT.codeInvalid);
    btn.disabled = true;
    try { await onVerify(v, code); } catch (e) { toast(friendlyAuthError(e)); } finally { btn.disabled = false; }
  };
  btn.onclick = submit;
  code.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  resend.onclick = async () => {
    resend.disabled = true;
    try { const exp = await onResend(); if (exp) until = exp; } catch (e) { toast(friendlyAuthError(e)); }
    tick();
  };
  return wrap(title, text, code, btn, resend, h('div', { class: 'muted', style: { fontSize: '12px', textAlign: 'center', marginTop: '10px' } }, 'Код всё ещё не приходит? Проверьте папку «Спам»'));
}

// Подтверждение почты при регистрации: обычной (password) или через соцсеть (social: { field, token })
registerScreen('verify', ({ login, email, password, social, hash, expires }, ctx) => {
  const base = { login, email, password: social ? null : password, ...(social ? { [social.field]: social.token } : {}), hash };
  return codeScreen('Подтвердите почту', `Anixart отправил код на ${email}`,
    async (code, f) => {
      const r = await A.verify({ ...base, code });
      if (r.code === 0 && r.profile && r.profileToken) return finishLogin(r);
      const msg = {
        1: TEXT.serverRestricted,
        2: TEXT.loginInvalid, 3: TEXT.emailInvalid, 4: TEXT.passwordInvalid, 5: TEXT.loginTaken, 6: TEXT.emailTaken,
        7: TEXT.codeInvalid, 8: TEXT.codeExpired, 9: TEXT.hashInvalid, 10: TEXT.emailDisallowed,
      }[r.code];
      if (r.code === 11) return tooManyRegistrations();
      f.setError(msg || `Не удалось подтвердить (код ${r.code ?? '—'})`);
    },
    async () => {
      const r = await A.resend(base);
      if (r.code === 0) { toast(TEXT.codeResent); return r.timestampExpires; }
      toast(r.code === 6 ? TEXT.codeStillActual : r.code === 1 ? TEXT.serverRestricted : `Не удалось отправить код (код ${r.code ?? '—'})`);
      return null;
    }, expires, ctx);
});

// ---------- Восстановление пароля ----------

registerScreen('restore', () => {
  const data = field('Почта или никнейм'); const p1 = field('Новый пароль', 'password'); const p2 = field('Повторите пароль', 'password');
  const btn = h('button', { class: 'btn btn-primary lg block' }, 'Продолжить');
  btn.onclick = async () => {
    [data, p1, p2].forEach((f) => f.setError(''));
    const d = data.input.value.trim();
    if (!d) { data.setError('Никнейм или Email не указан'); }
    const p = checkPassword(p1, p2);
    if (!d || !p) return;
    btn.disabled = true;
    try {
      const r = await A.restore(d);
      if (r.code === 0 || r.code === 3) {
        if (r.code === 3) toast(TEXT.codeAlreadySent);
        return replace('restore-verify', { data: d, password: p, hash: r.hash, expires: r.codeTimestampExpires });
      }
      if (r.code === 1) return toast('Восстановление пароля временно доступно только в официальном приложении Anixart.', { ms: 4500 });
      if (r.code === 2) return data.setError(TEXT.profileNotFound);
      if (r.code === 4) return dialog({ title: 'Ошибка', content: h('p', null, TEXT.codeCannotSend), actions: [{ label: 'OK', primary: true }] });
      toast(`Не удалось восстановить пароль (код ${r.code ?? '—'})`);
    } catch (e) { toast(friendlyAuthError(e)); } finally { btn.disabled = false; }
  };
  return wrap('Забыли пароль?', 'Укажите никнейм или почту профиля Anixart и придумайте новый пароль', data, p1, p2, btn);
});

registerScreen('restore-verify', ({ data, password, hash, expires }, ctx) => codeScreen('Подтвердите почту', `Anixart отправил код на почту профиля ${data}`,
  async (code, f) => {
    const r = await A.restoreVerify({ data, password, hash, code });
    if (r.code === 0 && r.profile && r.profileToken) return finishLogin(r);
    const msg = { 1: TEXT.serverRestricted, 2: TEXT.profileNotFound, 3: TEXT.passwordInvalid, 4: TEXT.codeInvalid, 5: TEXT.codeExpired, 6: TEXT.hashInvalid }[r.code];
    f.setError(msg || `Не удалось подтвердить (код ${r.code ?? '—'})`);
  },
  async () => {
    const r = await A.restoreResend({ data, password, hash });
    if (r.code === 0) { toast(TEXT.codeResent); return r.timestampExpires; }
    toast(r.code === 4 ? TEXT.codeStillActual : r.code === 1 ? TEXT.serverRestricted : `Не удалось отправить код (код ${r.code ?? '—'})`);
    return null;
  }, expires, ctx));
