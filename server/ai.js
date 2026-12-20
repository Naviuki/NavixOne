'use strict';
// Вкладка «AI»: мультипровайдерный помощник (Google Gemini по умолчанию, любые кастомные
// OpenAI-совместимые / Gemini провайдеры и Claude через Agent Client Protocol).
//
//  фронтенд ── /ai/* (POST) + /ai/events (SSE) ──► этот модуль ──► Google Gemini (@google/genai)
//                                                               ──► OpenAI-совместимый / свой Gemini API
//                                                               ──► Claude (ACP → claude-agent-acp)
//
// Инструменты Anixart выполняются во фронтенде: там есть токен, готовые вызовы API, локальная история серий
// и навигация. Сервер только передаёт вызовы и ответы.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { Readable, Writable } = require('stream');
const memory = require('./ai-memory');

// В собранном приложении пакеты лежат в app.asar.unpacked (asarUnpack): бинарник нельзя запустить из архива
const unpacked = (p) => p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const NM = unpacked(path.join(__dirname, '..', 'node_modules'));
const ACP_ENTRY = path.join(NM, '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js');
// Нативный Claude Code: ищем сначала рядом в SDK (если установлен), затем системный CLI `claude`
const CLAUDE_PKG = path.join('@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude');
let cachedClaudeExe = null;
let cachedClaudeAt = 0;

function findClaudeExe() {
  const now = Date.now();
  if (cachedClaudeExe && fs.existsSync(cachedClaudeExe)) return cachedClaudeExe;
  if (cachedClaudeExe === '' && now - cachedClaudeAt < 10_000) return '';
  cachedClaudeAt = now;

  const home = os.homedir();
  const candidates = [
    path.join(NM, CLAUDE_PKG),
    path.join(NM, '@anthropic-ai', 'claude-agent-sdk', 'node_modules', CLAUDE_PKG),
  ];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'claude', 'claude.exe'));
    candidates.push(path.join(home, '.local', 'bin', 'claude.exe'));
    candidates.push(path.join(home, '.claude', 'local', 'claude.exe'));
    if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'npm', 'claude.cmd'));
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', 'claude'),
      path.join(home, '.claude', 'local', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      '/usr/bin/claude',
    );
  }
  const direct = candidates.find((p) => { try { return !!p && fs.existsSync(p); } catch { return false; } });
  if (direct) { cachedClaudeExe = direct; return direct; }

  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const r = spawnSync(cmd, ['claude'], { encoding: 'utf8', timeout: 2000, windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const found = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((p) => p && fs.existsSync(p));
      if (found) { cachedClaudeExe = found; return found; }
    }
  } catch { /* ignore */ }

  cachedClaudeExe = '';
  return '';
}

const WORK_DIR = path.join(os.homedir(), '.anixart-desktop', 'ai'); // пустая рабочая папка агента
memory.init(WORK_DIR);

const GEMINI_MODELS = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const BLOCKED_HOSTS = new Set(['169.254.169.254', '169.254.170.2', 'metadata.google.internal', 'metadata.goog', '0.0.0.0']);
const OAUTH_TTL_MS = 10 * 60 * 1000;

let acp = null; // ESM-модуль ACP SDK
let genaiMod = null; // ESM-модуль @google/genai
let proc = null; let conn = null; let initResult = null; let starting = null;
let authStatus = null; // из уведомления _auth/status_update
const clients = new Set(); // открытые SSE-потоки
const pendingPermissions = new Map(); // id → resolve
const pendingTools = new Map(); // id → { resolve, timer }
const sessions = new Map(); // sessionId → { kind, mcpKey, provider, profile, tools, history, abort, ... }
const mcpKeys = new Map(); // ключ MCP-эндпоинта → { tools, profileId }
const oauthStates = new Map(); // state → { verifier, origin, createdAt }
let serverPort = 0;
let log = [];

function emit(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of clients) {
    try { res.write(data); } catch { /* клиент закрылся */ }
  }
}
function note(line) { log.push(`${new Date().toISOString()} ${line}`); if (log.length > 300) log = log.slice(-300); }

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isBlockedHost(rawHost) {
  let host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || BLOCKED_HOSTS.has(host)) return true;
  if (host === '::' || host === '0:0:0:0:0:0:0:0') return true;
  if (host.startsWith('::ffff:')) host = host.slice(7);
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false; // local Ollama / LM Studio allowed only in /ai/*
  if (host.endsWith('.internal') || host.endsWith('.local')) return true;
  const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m4) {
    const a = Number(m4[1]); const b = Number(m4[2]);
    if (a === 0 || a === 10 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (/^(fe[89ab]|fc|fd)[0-9a-f]*:/i.test(host)) return true;
  return false;
}

function validateCustomBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('Укажите адрес API (Base URL)');
  let u;
  try { u = new URL(s); } catch { throw new Error('Некорректный формат URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Разрешены только http:// и https://');
  if (u.username || u.password) throw new Error('Не указывайте учётные данные в URL');
  const host = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedHost(host)) {
    throw new Error('Этот адрес запрещён по соображениям безопасности');
  }
  return u.toString().replace(/\/+$/, '');
}

function validateCallbackOrigin(raw) {
  const fallback = `http://127.0.0.1:${serverPort || 3000}`;
  const s = String(raw || '').trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (u.username || u.password) return fallback;
    const host = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (u.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) return u.origin;
    if (u.protocol === 'https:' && !isBlockedHost(host)) return u.origin;
  } catch { /* fallback */ }
  return fallback;
}

function providerHeaders(baseUrl, apiKey, extra = {}) {
  const headers = { ...extra };
  const key = String(apiKey || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
      headers['HTTP-Referer'] = 'https://navixone.app';
      headers['X-Title'] = 'NavixOne';
    }
  } catch { /* ignore */ }
  return headers;
}

function pruneOauthStates() {
  const now = Date.now();
  for (const [k, v] of oauthStates) {
    if (now - v.createdAt > OAUTH_TTL_MS) oauthStates.delete(k);
  }
  while (oauthStates.size > 64) {
    const first = oauthStates.keys().next().value;
    if (first === undefined) break;
    oauthStates.delete(first);
  }
}

function startOpenRouterOauth(rawOrigin) {
  pruneOauthStates();
  const origin = validateCallbackOrigin(rawOrigin);
  const state = crypto.randomBytes(16).toString('hex');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  oauthStates.set(state, { verifier, origin, createdAt: Date.now() });
  const callbackUrl = `${origin}/ai/oauth/openrouter/callback?state=${encodeURIComponent(state)}`;
  const authUrl = `https://openrouter.ai/auth?callback_url=${encodeURIComponent(callbackUrl)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;
  return { url: authUrl, state };
}

function oauthHtmlPage(ok, title, subtitle, payload, targetOrigin) {
  const safeTitle = escHtml(title);
  const safeSubtitle = escHtml(subtitle);
  const safePayload = payload ? JSON.stringify(payload).replace(/</g, '\\u003c') : 'null';
  const validOrigin = (() => {
    if (!targetOrigin) return '';
    try {
      const u = new URL(String(targetOrigin));
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : '';
    } catch { return ''; }
  })();
  const safeOrigin = JSON.stringify(validOrigin).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#111114;color:#f4f4f6;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:24px;box-sizing:border-box}
  .card{max-width:420px;width:100%;background:#1b1b20;border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:26px 24px;text-align:center;box-shadow:0 18px 48px rgba(0,0,0,.45)}
  .dot{width:46px;height:46px;border-radius:14px;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;font-size:22px;background:${ok ? 'rgba(74,222,128,.14)' : 'rgba(248,113,113,.14)'};color:${ok ? '#4ade80' : '#f87171'}}
  h1{margin:0 0 8px;font-size:18px;font-weight:600}
  p{margin:0;font-size:14px;line-height:1.45;color:rgba(244,244,246,.72)}
</style></head>
<body><div class="card"><div class="dot">${ok ? '✓' : '!'}</div><h1>${safeTitle}</h1><p>${safeSubtitle}</p></div>
<script>
  try {
    var p = ${safePayload};
    var o = ${safeOrigin};
    if (p && o && window.opener) window.opener.postMessage(p, o);
  } catch (e) {}
  ${ok ? 'setTimeout(function(){ try { window.close(); } catch(e) {} }, 1100);' : ''}
</script></body></html>`;
}

async function handleOpenRouterCallback(res, url) {
  pruneOauthStates();
  const state = String(url.searchParams.get('state') || '');
  const code = String(url.searchParams.get('code') || '');
  const entry = oauthStates.get(state);
  if (state) oauthStates.delete(state);

  const sendHtml = (status, html) => {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(html);
  };

  if (!entry || !code || Date.now() - entry.createdAt > OAUTH_TTL_MS) {
    if (state) emit({ type: 'openrouter_auth', state, ok: false, error: 'Сессия входа устарела или недействительна' });
    return sendHtml(400, oauthHtmlPage(false, 'Сессия входа истекла', 'Закройте это окно и нажмите «Войти через Google / GitHub» в приложении ещё раз.', null, null));
  }

  try {
    const r = await fetch('https://openrouter.ai/api/v1/auth/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: entry.verifier, code_challenge_method: 'S256' }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    const key = j && typeof j.key === 'string' ? j.key.trim() : '';
    if (!r.ok || !key) {
      const msg = (j && (j.error?.message || j.error || j.message)) || `HTTP ${r.status}`;
      note(`openrouter oauth exchange failed: ${String(msg).slice(0, 120)}`);
      emit({ type: 'openrouter_auth', state, ok: false, error: 'Не удалось завершить вход через OpenRouter' });
      return sendHtml(502, oauthHtmlPage(false, 'Не удалось завершить вход', 'Попробуйте снова из приложения NavixOne.', { type: 'anix-openrouter-auth', state, ok: false, error: 'exchange_failed' }, entry.origin));
    }
    note('openrouter oauth connected');
    emit({ type: 'openrouter_auth', state, ok: true, key });
    return sendHtml(200, oauthHtmlPage(true, 'OpenRouter подключён', 'Аккаунт успешно привязан к NavixOne. Можно вернуться в приложение и закрыть эту вкладку.', { type: 'anix-openrouter-auth', state, ok: true, key }, entry.origin));
  } catch (e) {
    note(`openrouter oauth error: ${errText(e)}`);
    emit({ type: 'openrouter_auth', state, ok: false, error: 'Ошибка соединения с OpenRouter' });
    return sendHtml(502, oauthHtmlPage(false, 'Ошибка соединения', 'Не удалось связаться с сервером OpenRouter. Попробуйте ещё раз.', { type: 'anix-openrouter-auth', state, ok: false, error: 'network_error' }, entry.origin));
  }
}

async function detectLocalProviders() {
  const probes = [
    (async () => {
      try {
        const r = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1800) });
        if (!r.ok) return null;
        const j = await r.json().catch(() => ({}));
        const models = Array.isArray(j.models) ? j.models.map((m) => m.name || m.model).filter(Boolean).slice(0, 30) : [];
        return { kind: 'ollama', name: 'Ollama (локально)', baseUrl: 'http://127.0.0.1:11434/v1', models };
      } catch {
        return null;
      }
    })(),
    (async () => {
      try {
        const r = await fetch('http://127.0.0.1:1234/v1/models', { signal: AbortSignal.timeout(1800) });
        if (!r.ok) return null;
        const j = await r.json().catch(() => ({}));
        const models = Array.isArray(j.data) ? j.data.map((m) => m.id).filter(Boolean).slice(0, 30) : [];
        return { kind: 'lmstudio', name: 'LM Studio (локально)', baseUrl: 'http://127.0.0.1:1234/v1', models };
      } catch {
        return null;
      }
    })(),
  ];
  const found = (await Promise.all(probes)).filter(Boolean);
  return { found };
}

async function loadGenAI() {
  genaiMod = genaiMod || await import('@google/genai');
  return genaiMod;
}

function agentEnv() {
  // Electron как Node: без него для запуска адаптера понадобился бы установленный Node.js
  return { ...process.env, ELECTRON_RUN_AS_NODE: '1', CLAUDE_CODE_ENTRYPOINT: 'anix-desktop' };
}

async function ensureAgent() {
  if (conn && proc && proc.exitCode === null) return;
  if (starting) return starting;
  starting = (async () => {
    acp = acp || await import('@agentclientprotocol/sdk/unstable');
    fs.mkdirSync(WORK_DIR, { recursive: true });
    proc = spawn(process.execPath, [ACP_ENTRY], { cwd: WORK_DIR, env: agentEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    proc.stderr.on('data', (d) => note(`[agent] ${String(d).trim().slice(0, 500)}`));
    proc.on('exit', (code) => {
      note(`agent exited ${code}`);
      conn = null; proc = null; initResult = null;
      for (const [, p] of pendingPermissions) p({ outcome: { outcome: 'cancelled' } });
      pendingPermissions.clear();
      emit({ type: 'agent_exit', code });
    });
    const stream = acp.ndJsonStream(Writable.toWeb(proc.stdin), Readable.toWeb(proc.stdout));
    const M = acp.methods;
    const { agent, close } = acp.client()
      .onNotification(M.client.session.update, ({ params }) => emit({ type: 'update', sessionId: params.sessionId, update: params.update }))
      .onRequest(M.client.session.requestPermission, ({ params }) => new Promise((resolve) => {
        const id = crypto.randomUUID();
        pendingPermissions.set(id, resolve);
        emit({ type: 'permission', id, sessionId: params.sessionId, toolCall: params.toolCall, options: params.options });
      }))
      .onNotification('*', ({ method, params }) => {
        if (method === '_auth/status_update' && params && params.authStatus) { authStatus = params.authStatus; emit({ type: 'auth', authStatus }); }
      })
      .onRequest('*', () => ({}))
      .connect(stream);
    proc.on('exit', () => close());
    conn = {
      initialize: (p) => agent.request(M.agent.initialize, p),
      newSession: (p) => agent.request(M.agent.session.new, p),
      loadSession: (p) => agent.request(M.agent.session.load, p),
      setSessionMode: (p) => agent.request(M.agent.session.setMode, p),
      setSessionConfigOption: (p) => agent.request(M.agent.session.setConfigOption, p),
      prompt: (p) => agent.request(M.agent.session.prompt, p),
      cancel: (p) => agent.notify(M.agent.session.cancel, p),
    };
    initResult = await conn.initialize({
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'anix-desktop', version: require('../package.json').version },
    });
    note(`initialized: ${JSON.stringify(initResult.agentCapabilities || {}).slice(0, 300)}`);
  })();
  try { await starting; } finally { starting = null; }
}

// Системный промпт: роль советника + данные аккаунта (подробности агент берёт инструментами)
function systemPrompt(profile, isClaude = false) {
  const who = profile && profile.login
    ? `Пользователь вошёл в Anixart как «${profile.login}» (id ${profile.id}). Его списки, историю, оценки и статистику получай инструментами.`
    : 'Пользователь не вошёл в аккаунт Anixart: личные списки, история и действия со списками недоступны, остальное — работает.';
  const toolsNote = isClaude
    ? 'Инструменты mcp__anixart__* — это данные и действия приложения. Факты о релизах (названия, год, серии, рейтинг, жанры) бери только из них, ничего не выдумывай. Интернет (WebSearch/WebFetch) — для новостей, анонсов, отзывов и того, чего нет в каталоге.'
    : 'Доступные функции/инструменты — это данные и действия приложения Anixart. Факты о релизах (названия, год, серии, рейтинг, жанры, ID) бери только из инструментов, ничего не выдумывай.';
  return [
    'Ты — встроенный помощник приложения NavixOne (Navix) — неофициального клиента Anixart (каталог аниме с онлайн-просмотром). Отвечай по-русски, дружелюбно и по делу.',
    'Помогаешь выбрать, что посмотреть: учитывай историю просмотров, списки («Смотрю», «В планах», «Просмотрено», «Отложено», «Брошено»), избранное и оценки пользователя, жанры, год, статус выхода, число серий.',
    who,
    toolsNote,
    'Когда упоминаешь релиз из каталога, давай ссылку в формате [Название](anixart://release/ID) — приложение покажет карточку с постером, по клику релиз откроется. Предлагай по 3–7 вариантов с короткой причиной, почему подходит.',
    'Действия — статус в закладках, избранное, оценка, коллекции (создать, переименовать, добавить или убрать релизы, удалить) — выполняй сразу, как только пользователь просит, без переспрашивания и без подтверждений. Сам, без просьбы, ничего не меняй. Удаляй коллекцию только по явной просьбе. После действия коротко скажи, что сделано. Открыть релиз, серии или коллекцию на экране — open_release / open_episodes / open_collection.',
    'Форматирование: короткие абзацы, списки, **жирный** для названий. Без таблиц и без заголовков крупнее ###.',
    [
      'Память (memories.md) — то, что ты сам запомнил о пользователе в прошлых беседах. Учитывай её в советах. Ведёшь её инструментами remember / update_memory / forget (без подтверждения, пользователю видно в разделе «Память»).',
      'Запоминай только устойчивое и полезное надолго: любимые и нелюбимые жанры, темы, студии, тон историй; формат (озвучка или субтитры, длина серий, сериалы или фильмы); явные просьбы «запомни». Одна короткая мысль на запись, по-русски.',
      'Не запоминай то, что и так есть в инструментах (списки, история, оценки), разовые настроения и сам факт разговора. Перед remember проверь память ниже: похожее — уточни через update_memory. Если память близка к лимиту — объединяй записи и удаляй устаревшие.',
      'Не сообщай пользователю о каждом сохранении отдельной фразой — достаточно отметки в чате.',
      `Текущая память:\n<memory>\n${memory.promptBlock(profile && profile.id)}\n</memory>`,
    ].join('\n'),
  ].join('\n\n');
}

// Выполнение инструмента (память на сервере или Anixart-инструмент во фронтенде)
async function executeAppTool(profileId, name, args) {
  if (memory.NAMES.has(name)) {
    try {
      const text = memory.call(profileId, name, args || {});
      emit({ type: 'memory', profileId });
      return { ok: true, text };
    } catch (e) {
      return { ok: false, text: errText(e) };
    }
  }
  const r = await callTool(name, args || {});
  if (r.error) return { ok: false, text: String(r.error) };
  return { ok: true, text: typeof r.result === 'string' ? r.result : JSON.stringify(r.result) };
}

// Преобразование JSON Schema инструмента в безопасный вид для Gemini / OpenAI
function sanitizeSchema(s) {
  if (!s || typeof s !== 'object') return { type: 'object', properties: {} };
  const out = {};
  if (s.type) out.type = s.type;
  if (s.description) out.description = s.description;
  if (Array.isArray(s.enum)) out.enum = s.enum;
  if (s.properties && typeof s.properties === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(s.properties)) out.properties[k] = sanitizeSchema(v);
  }
  if (s.items) out.items = sanitizeSchema(s.items);
  if (Array.isArray(s.required) && s.required.length) out.required = s.required;
  return out;
}

function normalizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const m of raw.slice(-30)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = m.role === 'user'
      ? String(m.text || '')
      : (Array.isArray(m.blocks) ? m.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('\n') : String(m.text || ''));
    if (text.trim()) out.push({ role: m.role, text: text.trim() });
  }
  return out;
}

// ---- Google Gemini (@google/genai) — бесплатный провайдер по умолчанию и свой Gemini API ----
async function runGeminiTurn(sess, userText) {
  const { GoogleGenAI } = await loadGenAI();
  const isDefault = sess.provider.type === 'gemini';
  const apiKey = isDefault ? process.env.GEMINI_API_KEY : String(sess.provider.apiKey || '').trim();
  if (!apiKey) {
    throw new Error(isDefault
      ? 'Google Gemini не настроен на этом сервере (отсутствует GEMINI_API_KEY). Вы можете подключить своего провайдера в меню провайдеров.'
      : 'Не указан API-ключ для провайдера Gemini.');
  }
  const httpOptions = { headers: { 'User-Agent': 'aistudio-build' } };
  if (!isDefault && sess.provider.baseUrl) {
    httpOptions.baseUrl = validateCustomBaseUrl(sess.provider.baseUrl);
  }
  const ai = new GoogleGenAI({ apiKey, httpOptions });
  const model = isDefault
    ? (GEMINI_MODELS.includes(sess.provider.model) ? sess.provider.model : DEFAULT_GEMINI_MODEL)
    : (String(sess.provider.model || '').trim() || DEFAULT_GEMINI_MODEL);

  const allTools = [...(sess.tools || []), ...memory.TOOLS];
  const functionDeclarations = allTools.map((t) => ({
    name: t.name,
    description: t.description || t.name,
    parameters: sanitizeSchema(t.inputSchema),
  }));

  const contents = [];
  for (const h of sess.history) {
    contents.push({ role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: h.text }] });
  }
  contents.push({ role: 'user', parts: [{ text: userText }] });
  sess.history.push({ role: 'user', text: userText });

  const abort = new AbortController();
  sess.abort = abort;
  let fullReply = '';
  const maxSteps = 10;

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (abort.signal.aborted) return;
      const config = {
        systemInstruction: systemPrompt(sess.profile, false),
        tools: isDefault ? [{ googleSearch: {} }, { functionDeclarations }] : [{ functionDeclarations }],
      };
      if (isDefault) config.toolConfig = { includeServerSideToolInvocations: true };

      let stream;
      try {
        stream = await ai.models.generateContentStream({ model, contents, config });
      } catch (e) {
        // Если сторонний/ограниченный ключ не поддерживает googleSearch + functionDeclarations вместе — повторяем только с инструментами Anixart
        if (isDefault && /googleSearch|search|tool/i.test(errText(e))) {
          const fallbackCfg = { systemInstruction: systemPrompt(sess.profile, false), tools: [{ functionDeclarations }] };
          stream = await ai.models.generateContentStream({ model, contents, config: fallbackCfg });
        } else {
          throw e;
        }
      }

      const modelParts = [];
      const calls = [];
      let stepText = '';

      for await (const chunk of stream) {
        if (abort.signal.aborted) return;
        const cand = chunk.candidates && chunk.candidates[0];
        const parts = (cand && cand.content && cand.content.parts) || [];
        if (parts.length) {
          for (const part of parts) {
            if (part.thought) {
              modelParts.push(part);
            } else if (part.text) {
              stepText += part.text;
              fullReply += part.text;
              modelParts.push(part.thoughtSignature ? { text: part.text, thoughtSignature: part.thoughtSignature } : { text: part.text });
              emit({
                type: 'update',
                sessionId: sess.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text } },
              });
            } else if (part.functionCall) {
              modelParts.push(part);
              calls.push(part.functionCall);
            } else if (part.thoughtSignature) {
              modelParts.push(part);
            }
          }
        } else if (chunk.text) {
          stepText += chunk.text;
          fullReply += chunk.text;
          modelParts.push({ text: chunk.text });
          emit({
            type: 'update',
            sessionId: sess.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk.text } },
          });
        }
      }

      if (modelParts.length) contents.push({ role: 'model', parts: modelParts });
      if (!calls.length) break;

      const responseParts = [];
      for (const fc of calls) {
        if (abort.signal.aborted) return;
        const callId = fc.id || crypto.randomUUID();
        const name = fc.name;
        const args = fc.args || {};
        emit({
          type: 'update',
          sessionId: sess.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: callId, title: name, rawInput: args, status: 'in_progress' },
        });
        const res = await executeAppTool(sess.profile && sess.profile.id, name, args);
        emit({
          type: 'update',
          sessionId: sess.sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: callId, status: res.ok ? 'completed' : 'failed' },
        });
        responseParts.push({
          functionResponse: {
            id: fc.id,
            name,
            response: res.ok ? { output: res.text } : { error: res.text },
          },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
      if (stepText && !stepText.endsWith('\n')) {
        fullReply += '\n';
        emit({
          type: 'update',
          sessionId: sess.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } },
        });
      }
    }
    if (fullReply.trim()) sess.history.push({ role: 'assistant', text: fullReply.trim() });
    if (sess.history.length > 40) sess.history = sess.history.slice(-40);
    if (!abort.signal.aborted) emit({ type: 'done', sessionId: sess.sessionId, stopReason: 'end_turn' });
  } finally {
    if (sess.abort === abort) sess.abort = null;
  }
}

// ---- Кастомный OpenAI-совместимый провайдер (OpenRouter, Groq, DeepSeek, Ollama, LM Studio, vLLM и др.) ----
async function parseOpenAiStream(res, signal, onDelta) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/event-stream')) {
    const j = await res.json();
    const msg = j.choices && j.choices[0] && j.choices[0].message;
    if (msg && msg.content) onDelta(msg.content);
    const tcs = (msg && msg.tool_calls) || [];
    return { content: (msg && msg.content) || '', toolCalls: tcs };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  const tcMap = new Map();

  while (true) {
    if (signal.aborted) { try { reader.cancel(); } catch { /* ignore */ } break; }
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let ev;
      try { ev = JSON.parse(payload); } catch { continue; }
      const delta = ev.choices && ev.choices[0] && ev.choices[0].delta;
      if (!delta) continue;
      if (delta.content) {
        content += delta.content;
        onDelta(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const i = tc.index ?? 0;
          let entry = tcMap.get(i);
          if (!entry) {
            entry = { id: tc.id || `call_${i}_${Date.now()}`, type: 'function', function: { name: '', arguments: '' } };
            tcMap.set(i, entry);
          }
          if (tc.id) entry.id = tc.id;
          if (tc.function && tc.function.name) entry.function.name += tc.function.name;
          if (tc.function && tc.function.arguments) entry.function.arguments += tc.function.arguments;
        }
      }
    }
  }
  const toolCalls = [...tcMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).filter((t) => t.function.name);
  return { content, toolCalls };
}

async function runOpenAiTurn(sess, userText) {
  const baseUrl = validateCustomBaseUrl(sess.provider.baseUrl);
  const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
  const model = String(sess.provider.model || '').trim();
  if (!model) throw new Error('Укажите название модели в настройках провайдера');

  const headers = providerHeaders(baseUrl, sess.provider.apiKey, { 'Content-Type': 'application/json' });

  const allTools = [...(sess.tools || []), ...memory.TOOLS];
  const oaiTools = allTools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description || t.name, parameters: sanitizeSchema(t.inputSchema) },
  }));

  const messages = [{ role: 'system', content: systemPrompt(sess.profile, false) }];
  for (const h of sess.history) messages.push({ role: h.role, content: h.text });
  messages.push({ role: 'user', content: userText });
  sess.history.push({ role: 'user', text: userText });

  const abort = new AbortController();
  sess.abort = abort;
  let fullReply = '';
  let useTools = oaiTools.length > 0;
  const maxSteps = 10;

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (abort.signal.aborted) return;
      const body = { model, messages, stream: true };
      if (useTools) body.tools = oaiTools;

      let res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: abort.signal });
      if (!res.ok && useTools && (res.status === 400 || res.status === 422)) {
        // Некоторые модели/серверы (например часть локальных Ollama/LM Studio моделей) не поддерживают tools — повторяем без них
        useTools = false;
        delete body.tools;
        res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: abort.signal });
      }
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        let msg = txt;
        try { const j = JSON.parse(txt); msg = (j.error && (j.error.message || j.error)) || j.message || txt; } catch { /* ignore */ }
        throw new Error(`HTTP ${res.status}: ${String(msg || 'ошибка провайдера').slice(0, 300)}`);
      }

      const { content, toolCalls } = await parseOpenAiStream(res, abort.signal, (chunk) => {
        fullReply += chunk;
        emit({
          type: 'update',
          sessionId: sess.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
        });
      });

      if (!toolCalls.length) break;

      messages.push({ role: 'assistant', content: content || null, tool_calls: toolCalls });
      for (const tc of toolCalls) {
        if (abort.signal.aborted) return;
        let args = {};
        try { args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { args = {}; }
        const name = tc.function.name;
        emit({
          type: 'update',
          sessionId: sess.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: tc.id, title: name, rawInput: args, status: 'in_progress' },
        });
        const r = await executeAppTool(sess.profile && sess.profile.id, name, args);
        emit({
          type: 'update',
          sessionId: sess.sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: tc.id, status: r.ok ? 'completed' : 'failed' },
        });
        messages.push({ role: 'tool', tool_call_id: tc.id, content: r.text });
      }
      if (content && !content.endsWith('\n')) {
        fullReply += '\n';
        emit({
          type: 'update',
          sessionId: sess.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } },
        });
      }
    }
    if (fullReply.trim()) sess.history.push({ role: 'assistant', text: fullReply.trim() });
    if (sess.history.length > 40) sess.history = sess.history.slice(-40);
    if (!abort.signal.aborted) emit({ type: 'done', sessionId: sess.sessionId, stopReason: 'end_turn' });
  } finally {
    if (sess.abort === abort) sess.abort = null;
  }
}

// ---- Claude ACP (существующая логика для ПК) ----
function sessionParams({ profile, tools }) {
  const mcpKey = crypto.randomBytes(16).toString('hex');
  const all = [...(tools || []), ...memory.TOOLS];
  mcpKeys.set(mcpKey, { tools: all, profileId: profile && profile.id });
  const allowed = all.map((t) => `mcp__anixart__${t.name}`);
  const params = {
    cwd: WORK_DIR,
    mcpServers: [{ type: 'http', name: 'anixart', url: `http://127.0.0.1:${serverPort}/mcp/${mcpKey}`, headers: [] }],
    _meta: {
      systemPrompt: systemPrompt(profile, true),
      claudeCode: {
        options: {
          tools: ['WebSearch', 'WebFetch'],
          allowedTools: ['WebSearch', 'WebFetch', ...allowed],
          disallowedTools: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Task', 'Agent', 'TodoWrite', 'Skill'],
          settingSources: [],
          allowDangerouslySkipPermissions: false,
          strictMcpConfig: true,
          pathToClaudeCodeExecutable: findClaudeExe() || undefined,
        },
      },
    },
  };
  return { params, mcpKey };
}

const MODELS = ['sonnet', 'opus', 'haiku', 'fable'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
async function applyConfig(sessionId, { model, effort } = {}) {
  const sess = sessions.get(sessionId);
  if (!sess || sess.kind !== 'claude') return;
  const want = { model: MODELS.includes(model) ? model : 'sonnet', effort: EFFORTS.includes(effort) ? effort : 'medium' };
  for (const key of ['model', 'effort']) {
    if (sess[key] === want[key]) continue;
    try { await conn.setSessionConfigOption({ sessionId, configId: key, value: want[key] }); sess[key] = want[key]; note(`config ${key}=${want[key]}`); } catch (e) { note(`set ${key}: ${errText(e)}`); }
  }
}

const setManualMode = (sessionId) => conn.setSessionMode({ sessionId, modeId: 'default' }).catch((e) => note(`setSessionMode: ${errText(e)}`));

function resolveProvider(body) {
  const p = body && body.provider;
  if (p && typeof p === 'object' && p.type) return p;
  if (body && body.providerId === 'claude') return { id: 'claude', type: 'claude' };
  return { id: 'gemini', type: 'gemini', model: (body && body.geminiModel) || DEFAULT_GEMINI_MODEL };
}

async function newSession(body) {
  const provider = resolveProvider(body);
  if (provider.type === 'claude') {
    await ensureAgent();
    const { params, mcpKey } = sessionParams(body);
    const r = await conn.newSession(params);
    sessions.set(r.sessionId, { kind: 'claude', mcpKey, provider });
    await setManualMode(r.sessionId);
    await applyConfig(r.sessionId, body);
    return { sessionId: r.sessionId };
  }
  const sessionId = `ai-${crypto.randomUUID()}`;
  sessions.set(sessionId, {
    sessionId,
    kind: provider.type,
    provider,
    profile: body.profile || null,
    tools: body.tools || [],
    history: normalizeHistory(body.history),
    abort: null,
  });
  return { sessionId };
}

async function loadSession(body) {
  const provider = resolveProvider(body);
  if (provider.type === 'claude') {
    await ensureAgent();
    if (!initResult?.agentCapabilities?.loadSession) throw new Error('load not supported');
    const { params, mcpKey } = sessionParams(body);
    await conn.loadSession({ ...params, sessionId: body.sessionId });
    const prev = sessions.get(body.sessionId);
    if (prev && prev.mcpKey && prev.mcpKey !== mcpKey) mcpKeys.delete(prev.mcpKey);
    sessions.set(body.sessionId, { kind: 'claude', mcpKey, provider });
    await setManualMode(body.sessionId);
    await applyConfig(body.sessionId, body);
    return { sessionId: body.sessionId };
  }
  const sessionId = body.sessionId || `ai-${crypto.randomUUID()}`;
  sessions.set(sessionId, {
    sessionId,
    kind: provider.type,
    provider,
    profile: body.profile || null,
    tools: body.tools || [],
    history: normalizeHistory(body.history),
    abort: null,
  });
  return { sessionId };
}

async function fetchModelsList(provider) {
  if (!provider || !provider.type) throw new Error('Не указан провайдер');
  if (provider.type === 'gemini') return { models: GEMINI_MODELS };
  if (provider.type === 'gemini-custom') {
    const base = provider.baseUrl ? validateCustomBaseUrl(provider.baseUrl) : 'https://generativelanguage.googleapis.com';
    const key = String(provider.apiKey || '').trim();
    if (!key) throw new Error('Укажите API-ключ');
    const r = await fetch(`${base}/v1beta/models?key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const list = (j.models || []).map((m) => String(m.name || '').replace(/^models\//, '')).filter((n) => /gemini/i.test(n));
    return { models: list.length ? list.slice(0, 40) : GEMINI_MODELS };
  }
  const baseUrl = validateCustomBaseUrl(provider.baseUrl);
  const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl.replace(/\/chat\/completions$/i, '/models') : `${baseUrl}/models`;
  const headers = providerHeaders(baseUrl, provider.apiKey);
  const r = await fetch(endpoint, { headers, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  const rawList = Array.isArray(j.data) ? j.data.map((m) => m.id).filter(Boolean) : Array.isArray(j.models) ? j.models.map((m) => m.name || m.id).filter(Boolean) : [];
  const unique = [...new Set(rawList)];
  const freeModels = unique.filter((id) => id === 'openrouter/free' || /:free$/i.test(id)).sort();
  if (freeModels.length) {
    const rest = unique.filter((id) => id !== 'openrouter/free' && !/:free$/i.test(id)).sort();
    const prioritized = [...new Set(['openrouter/free', ...freeModels, ...rest])];
    return { models: prioritized.slice(0, 150), freeModels: [...new Set(['openrouter/free', ...freeModels])].slice(0, 80) };
  }
  return { models: unique.sort().slice(0, 120), freeModels: [] };
}

async function testProvider(provider) {
  if (!provider || !provider.type) throw new Error('Не указан провайдер');
  if (provider.type === 'gemini') {
    if (!process.env.GEMINI_API_KEY) return { ok: false, error: 'GEMINI_API_KEY не задан на сервере' };
    const { GoogleGenAI } = await loadGenAI();
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
    const model = GEMINI_MODELS.includes(provider.model) ? provider.model : DEFAULT_GEMINI_MODEL;
    await ai.models.generateContent({ model, contents: 'Ответь одним словом: ОК' });
    return { ok: true, model };
  }
  if (provider.type === 'gemini-custom') {
    const key = String(provider.apiKey || '').trim();
    if (!key) throw new Error('Укажите API-ключ');
    const { GoogleGenAI } = await loadGenAI();
    const httpOptions = { headers: { 'User-Agent': 'aistudio-build' } };
    if (provider.baseUrl) httpOptions.baseUrl = validateCustomBaseUrl(provider.baseUrl);
    const ai = new GoogleGenAI({ apiKey: key, httpOptions });
    const model = String(provider.model || '').trim() || DEFAULT_GEMINI_MODEL;
    await ai.models.generateContent({ model, contents: 'Reply with: OK' });
    return { ok: true, model };
  }
  const baseUrl = validateCustomBaseUrl(provider.baseUrl);
  const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
  const model = String(provider.model || '').trim();
  if (!model) throw new Error('Укажите модель');
  const headers = providerHeaders(baseUrl, provider.apiKey, { 'Content-Type': 'application/json' });
  const r = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say OK' }], max_tokens: 8, stream: false }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    let msg = txt;
    try { const j = JSON.parse(txt); msg = (j.error && (j.error.message || j.error)) || j.message || txt; } catch { /* ignore */ }
    throw new Error(`HTTP ${r.status}: ${String(msg || 'ошибка').slice(0, 200)}`);
  }
  return { ok: true, model };
}

const MAX_JSON_BYTES = 2 * 1024 * 1024;
function readJson(req, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      total += c.length;
      if (total > limit) {
        done = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); }
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}
const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(obj)); };
const errText = (e) => (e && (e.message || (e.data && e.data.message))) || String(e);

function normOriginHost(raw) {
  let h = String(raw || '').split(',')[0].trim().toLowerCase().replace(/\.+$/, '');
  if (h.endsWith(':443')) h = h.slice(0, -4);
  else if (h.endsWith(':80')) h = h.slice(0, -3);
  return h;
}

function isSameOriginReq(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  const origin = req.headers.origin;
  const allowedHosts = new Set([
    normOriginHost(req.headers['x-forwarded-host']),
    normOriginHost(req.headers.host),
  ].filter(Boolean));
  if (origin) {
    try {
      const originHost = normOriginHost(new URL(origin).host);
      if (allowedHosts.has(originHost)) return true;
      return site === 'same-origin';
    } catch { return false; }
  }
  if (site === 'same-origin' || site === 'none') return true;
  if (site) return false;
  return true;
}

// Вход в Claude: окно консоли с `claude auth login` (OAuth в браузере); логин общий с Claude Code
function login(kind) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const exe = findClaudeExe();
  if (!exe || !fs.existsSync(exe)) throw new Error('Claude CLI не найден');
  const flag = kind === 'console' ? '--console' : '--claudeai';
  if (process.platform === 'win32') {
    if (/[&|<>^%!"\r\n]/.test(exe)) throw new Error('Недопустимый путь к Claude CLI');
    spawn(exe, ['auth', 'login', flag], { detached: true, stdio: 'ignore', shell: false, windowsHide: false, cwd: WORK_DIR }).unref();
  } else {
    spawn(exe, ['auth', 'login', flag], { detached: true, stdio: 'ignore', shell: false, cwd: WORK_DIR }).unref();
  }
}

// Статус входа без запуска сессии: `claude auth status --json`
function probeAuth() {
  const exe = findClaudeExe();
  if (!exe || !fs.existsSync(ACP_ENTRY)) return Promise.resolve(null);
  fs.mkdirSync(WORK_DIR, { recursive: true });
  return new Promise((resolve) => {
    let out = '';
    let p;
    try { p = spawn(exe, ['auth', 'status', '--json'], { cwd: WORK_DIR, windowsHide: true }); } catch { return resolve(null); }
    const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } resolve(null); }, 8000);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(timer); resolve(null); });
    p.on('exit', () => { clearTimeout(timer); try { resolve(JSON.parse(out)); } catch { resolve(null); } });
  });
}

async function handleAi(req, res, url) {
  const p = url.pathname;
  if (p === '/ai/oauth/openrouter/callback' && req.method === 'GET') {
    return handleOpenRouterCallback(res, url);
  }
  if (!isSameOriginReq(req)) return json(res, 403, { error: 'Cross-origin request denied' });
  if (p === '/ai/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Content-Type-Options': 'nosniff' });
    res.write(`data: ${JSON.stringify({ type: 'hello', authStatus })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }
  if (p === '/ai/log') return json(res, 200, log);
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
  let body;
  try { body = await readJson(req); } catch (e) {
    if (e && e.statusCode === 413) return json(res, 413, { error: 'Payload too large' });
    return json(res, 400, { error: 'Invalid JSON' });
  }
  try {
    switch (p) {
      case '/ai/status': {
        const claudeAvailable = fs.existsSync(ACP_ENTRY) && !!findClaudeExe();
        const st = claudeAvailable ? await probeAuth() : null;
        return json(res, 200, {
          available: true,
          geminiAvailable: !!process.env.GEMINI_API_KEY,
          claudeAvailable,
          claude: st,
          authStatus,
        });
      }
      case '/ai/login': login(body.kind); return json(res, 200, { ok: true });
      case '/ai/oauth/openrouter/start': return json(res, 200, startOpenRouterOauth(body.origin));
      case '/ai/detect-local': return json(res, 200, await detectLocalProviders());
      case '/ai/memory': {
        const pid = body.profileId;
        if (body.op === 'delete') return json(res, 200, memory.remove(pid, body.id));
        if (body.op === 'clear') return json(res, 200, memory.clear(pid));
        return json(res, 200, memory.list(pid));
      }
      case '/ai/session': return json(res, 200, await newSession(body));
      case '/ai/load': return json(res, 200, await loadSession(body));
      case '/ai/test-provider': return json(res, 200, await testProvider(body.provider));
      case '/ai/models': return json(res, 200, await fetchModelsList(body.provider));
      case '/ai/prompt': {
        const sess = sessions.get(body.sessionId);
        if (!sess) return json(res, 409, { error: 'session_lost' });
        if (body.provider) sess.provider = body.provider;
        if (body.profile) sess.profile = body.profile;
        if (sess.kind === 'claude') {
          await ensureAgent();
          await applyConfig(body.sessionId, body);
          json(res, 200, { ok: true });
          conn.prompt({ sessionId: body.sessionId, prompt: [{ type: 'text', text: String(body.text || '') }] })
            .then((r) => emit({ type: 'done', sessionId: body.sessionId, stopReason: r.stopReason }))
            .catch((e) => emit({ type: 'error', sessionId: body.sessionId, error: errText(e), code: e && e.code }));
          return;
        }
        json(res, 200, { ok: true });
        const runner = (sess.provider.type === 'gemini' || sess.provider.type === 'gemini-custom')
          ? runGeminiTurn(sess, String(body.text || ''))
          : runOpenAiTurn(sess, String(body.text || ''));
        runner.catch((e) => {
          if (e && e.name === 'AbortError') return;
          note(`turn error (${sess.provider.type}): ${errText(e)}`);
          emit({ type: 'error', sessionId: body.sessionId, error: errText(e), code: e && e.code });
        });
        return;
      }
      case '/ai/cancel': {
        const sess = sessions.get(body.sessionId);
        if (sess && sess.abort) { try { sess.abort.abort(); } catch { /* ignore */ } sess.abort = null; }
        else if (conn && body.sessionId) await conn.cancel({ sessionId: body.sessionId });
        return json(res, 200, { ok: true });
      }
      case '/ai/permission': {
        const resolve = pendingPermissions.get(body.id);
        pendingPermissions.delete(body.id);
        if (resolve) resolve(body.optionId ? { outcome: { outcome: 'selected', optionId: body.optionId } } : { outcome: { outcome: 'cancelled' } });
        return json(res, 200, { ok: !!resolve });
      }
      case '/ai/tool-result': {
        const t = pendingTools.get(body.id);
        pendingTools.delete(body.id);
        if (t) { clearTimeout(t.timer); t.resolve(body); }
        return json(res, 200, { ok: !!t });
      }
      default: return json(res, 404, { error: 'unknown' });
    }
  } catch (e) {
    note(`error ${p}: ${errText(e)}`);
    return json(res, 500, { error: errText(e), code: e && e.code });
  }
}

// ---- MCP (Streamable HTTP, ответы JSON): tools/list и tools/call ретранслируются во фронтенд ----
function callTool(name, args) {
  return new Promise((resolve) => {
    if (!clients.size) return resolve({ error: 'Приложение закрыто' });
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { pendingTools.delete(id); resolve({ error: 'Истекло время выполнения инструмента' }); }, 60000);
    pendingTools.set(id, { resolve, timer });
    emit({ type: 'tool', id, name, args });
  });
}

async function handleMcp(req, res, url) {
  const key = url.pathname.split('/')[2];
  const entry = mcpKeys.get(key);
  if (!entry) return json(res, 404, { error: 'unknown mcp endpoint' });
  if (req.method === 'GET') { res.writeHead(405); return res.end(); }
  if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
  const msg = await readJson(req).catch(() => null);
  if (!msg) return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  const handle = async (m) => {
    if (!m || typeof m !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const reply = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    switch (m.method) {
      case 'initialize':
        return reply({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'anixart', version: '1.0.0' } });
      case 'ping': return reply({});
      case 'tools/list':
        return reply({ tools: entry.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.readOnly ? { readOnlyHint: true } : { destructiveHint: false } })) });
      case 'tools/call': {
        const { name, arguments: args } = m.params || {};
        const r = await executeAppTool(entry.profileId, name, args || {});
        return reply({ content: [{ type: 'text', text: r.text }], ...(r.ok ? {} : { isError: true }) });
      }
      default:
        if (m.id === undefined) return null;
        return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
    }
  };
  const out = Array.isArray(msg) ? (await Promise.all(msg.map(handle))).filter(Boolean) : await handle(msg);
  if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
  return json(res, 200, out);
}

function setPort(port) { serverPort = port; }
function shutdown() {
  for (const s of sessions.values()) if (s.abort) { try { s.abort.abort(); } catch { /* ignore */ } }
  try { if (proc) proc.kill(); } catch { /* ignore */ }
}

module.exports = { handleAi, handleMcp, setPort, shutdown };
process.on('exit', shutdown);
