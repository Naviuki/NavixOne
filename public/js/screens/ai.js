// Вкладка «AI»: мультипровайдерный помощник (Google Gemini по умолчанию,
// любые кастомные OpenAI-совместимые / Gemini провайдеры и Claude на ПК).
import { h, icon, iconButton, img, dialog, confirmDialog, sheet, toast, timeAgo, skeletonSettled } from '../ui.js';
import { auth, A } from '../api.js';
import { registerScreen, navigate } from '../router.js';
import { openRelease, gradeText } from './common.js';
import { toolSpecs, runTool, describeTool, releaseCache } from '../ai-tools.js';
import { prefs } from '../store.js';
import { MOBILE } from '../platform.js';

// Модели Google Gemini (по умолчанию — бесплатный встроенный провайдер)
export const AI_GEMINI_MODELS = [
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'умная и бесплатная — по умолчанию'],
  ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash Lite', 'максимально быстрая'],
];

// Модели и effort для Claude (ПК)
export const AI_MODELS = [
  ['sonnet', 'Sonnet 5.5', 'быстрая и экономная — по умолчанию'],
  ['opus', 'Opus 5.5', 'точнее, но медленнее и тратит больше лимитов'],
  ['haiku', 'Haiku 5.5', 'самая быстрая, для простых вопросов'],
  ['fable', 'Fable 5.1', 'самая мощная и самая затратная'],
];
export const AI_EFFORTS = [
  ['low', 'Низкая'],
  ['medium', 'Средняя'],
  ['high', 'Высокая'],
  ['xhigh', 'Очень высокая'],
  ['max', 'Максимальная'],
];

// Бесплатные модели OpenRouter (доступны сразу после входа через Google / GitHub)
const OPENROUTER_FREE_MODELS = [
  ['openrouter/free', 'Авто (лучшая бесплатная)'],
  ['google/gemini-2.0-flash-exp:free', 'Gemini 2.0 Flash'],
  ['meta-llama/llama-3.3-70b-instruct:free', 'Llama 3.3 70B'],
  ['deepseek/deepseek-r1-0528:free', 'DeepSeek R1'],
  ['qwen/qwen3-235b-a22b:free', 'Qwen3 235B'],
];

// Бесплатные облачные провайдеры для быстрого подключения в 2 шага (вход через Google/GitHub)
const FREE_CLOUD_PROVIDERS = [
  {
    id: 'groq',
    name: 'Groq',
    badge: 'Бесплатно · мгновенно',
    desc: 'Llama 3.3 70B с огромной скоростью ответа. Вход через Google или GitHub.',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    authUrl: 'https://console.groq.com/keys',
    keyHint: 'gsk_…',
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    badge: 'Бесплатно · ультрабыстро',
    desc: 'Моментальные ответы Llama 3.3 70B. Вход через Google или GitHub.',
    baseUrl: 'https://api.cerebras.ai/v1',
    model: 'llama-3.3-70b',
    authUrl: 'https://cloud.cerebras.ai/',
    keyHint: 'csk-…',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    badge: 'Бесплатный тариф',
    desc: 'Mistral Small — бесплатный план Experiment. Вход через Google.',
    baseUrl: 'https://api.mistral.ai/v1',
    model: 'mistral-small-latest',
    authUrl: 'https://console.mistral.ai/api-keys/',
    keyHint: 'ключ Mistral…',
  },
  {
    id: 'github-models',
    name: 'GitHub Models',
    badge: 'Бесплатно с GitHub',
    desc: 'GPT-4o Mini и другие модели бесплатно по токену вашего GitHub-аккаунта.',
    baseUrl: 'https://models.inference.ai.azure.com',
    model: 'gpt-4o-mini',
    authUrl: 'https://github.com/settings/tokens',
    keyHint: 'ghp_… / github_pat_…',
  },
];

// Пресеты для ручного добавления OpenAI-совместимого API
export const AI_PROVIDER_PRESETS = [
  { id: 'openrouter', name: 'OpenRouter (Free)', type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free', keyHint: 'sk-or-v1-…' },
  { id: 'groq', name: 'Groq', type: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', keyHint: 'gsk_…' },
  { id: 'cerebras', name: 'Cerebras', type: 'openai', baseUrl: 'https://api.cerebras.ai/v1', model: 'llama-3.3-70b', keyHint: 'csk-…' },
  { id: 'mistral', name: 'Mistral AI', type: 'openai', baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-small-latest', keyHint: 'ключ…' },
  { id: 'github-models', name: 'GitHub Models', type: 'openai', baseUrl: 'https://models.inference.ai.azure.com', model: 'gpt-4o-mini', keyHint: 'ghp_…' },
  { id: 'deepseek', name: 'DeepSeek', type: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keyHint: 'sk-…' },
  { id: 'ollama', name: 'Ollama (локально)', type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', keyHint: 'не нужен' },
  { id: 'lmstudio', name: 'LM Studio (локально)', type: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model', keyHint: 'не нужен' },
  { id: 'custom-openai', name: 'Свой OpenAI API', type: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', keyHint: 'sk-…' },
];

const post = async (p, body) => {
  const r = await fetch(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `HTTP ${r.status}`); e.code = j.code; throw e; }
  return j;
};

// ---------- управление провайдерами ----------
export function getCustomProviders() {
  const raw = prefs.get('AI_CUSTOM_PROVIDERS');
  return Array.isArray(raw) ? raw.filter((p) => p && typeof p === 'object' && p.id && p.name) : [];
}
export function saveCustomProviders(list) {
  prefs.set('AI_CUSTOM_PROVIDERS', list);
  window.dispatchEvent(new CustomEvent('ai-provider-changed'));
}

export function getProviders(status = state.serverStatus) {
  const list = [];
  const geminiModel = prefs.get('AI_GEMINI_MODEL') || 'gemini-4-hydrogen';
  const gmLabel = AI_GEMINI_MODELS.find((x) => x[0] === geminiModel)?.[1] || geminiModel;
  list.push({
    id: 'gemini',
    type: 'gemini',
    name: 'Google Gemini',
    model: geminiModel,
    sub: `${gmLabel} · по умолчанию`,
    builtin: true,
    available: status ? !!status.geminiAvailable : !MOBILE,
  });
  for (const cp of getCustomProviders()) {
    list.push({
      ...cp,
      builtin: false,
      available: true,
      sub: [cp.model || 'модель не задана', cp.type === 'gemini-custom' ? 'Gemini API' : hostOf(cp.baseUrl)].filter(Boolean).join(' · '),
    });
  }
  if (!MOBILE && (!status || status.claudeAvailable !== false)) {
    const cm = AI_MODELS.find((x) => x[0] === prefs.get('AI_MODEL'))?.[1] || 'Sonnet 5.5';
    list.push({
      id: 'claude',
      type: 'claude',
      name: 'Claude',
      model: prefs.get('AI_MODEL') || 'sonnet',
      sub: `${cm} · подписка Claude`,
      builtin: true,
      available: status ? !!status.claudeAvailable : true,
    });
  }
  return list;
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return ''; }
}

export function getActiveProvider(status = state.serverStatus) {
  const all = getProviders(status);
  const want = prefs.get('AI_PROVIDER_ID') || 'gemini';
  const found = all.find((p) => p.id === want);
  if (found) return found;
  return all[0];
}

export function setActiveProvider(id) {
  const prev = prefs.get('AI_PROVIDER_ID');
  prefs.set('AI_PROVIDER_ID', id);
  if (prev !== id) {
    stopRunning();
    state.sessionId = null;
    state.loadedHere = false;
    window.dispatchEvent(new CustomEvent('ai-provider-changed'));
    notify('provider');
  }
}

function providerPayload(p = getActiveProvider()) {
  if (!p) return { id: 'gemini', type: 'gemini', model: prefs.get('AI_GEMINI_MODEL') || 'gemini-4-hydrogen' };
  if (p.type === 'gemini') return { id: 'gemini', type: 'gemini', model: prefs.get('AI_GEMINI_MODEL') || 'gemini-4-hydrogen' };
  if (p.type === 'claude') return { id: 'claude', type: 'claude' };
  return {
    id: p.id,
    type: p.type === 'gemini-custom' ? 'gemini-custom' : 'openai',
    name: p.name,
    baseUrl: p.baseUrl || '',
    apiKey: p.apiKey || '',
    model: p.model || '',
  };
}

const aiConfig = () => {
  const p = getActiveProvider();
  return {
    provider: providerPayload(p),
    providerId: p.id,
    geminiModel: prefs.get('AI_GEMINI_MODEL') || 'gemini-4-hydrogen',
    model: prefs.get('AI_MODEL'),
    effort: prefs.get('AI_EFFORT'),
  };
};

const configLabel = () => {
  const p = getActiveProvider();
  if (p.type === 'claude') {
    const m = AI_MODELS.find((x) => x[0] === prefs.get('AI_MODEL'));
    const e = AI_EFFORTS.find((x) => x[0] === prefs.get('AI_EFFORT'));
    return [state.authLabel || 'Claude', m && m[1], e && `глубина: ${e[1].toLowerCase()}`].filter(Boolean).join(' · ');
  }
  if (p.type === 'gemini') {
    const gm = AI_GEMINI_MODELS.find((x) => x[0] === (prefs.get('AI_GEMINI_MODEL') || 'gemini-4-hydrogen'));
    return `Google Gemini · ${gm ? gm[1] : p.model}`;
  }
  return [p.name, p.model].filter(Boolean).join(' · ');
};

// ---------- быстрые хелперы подключения и OpenRouter OAuth PKCE ----------
const oauthListeners = new Map(); // state → fn(event)

function upsertCustomProvider(prov, activate = true) {
  const list = getCustomProviders();
  const idx = list.findIndex((x) => x.id === prov.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...prov };
  else list.push(prov);
  saveCustomProviders(list);
  if (activate) setActiveProvider(prov.id);
  return prov;
}

function openExternalLink(url) {
  if (!url) return;
  if (window.anixartNative?.openExternal) {
    try { window.anixartNative.openExternal(url); return; } catch { /* fallback */ }
  }
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
}

function waitOpenRouterAuth(oauthState, onResult) {
  let done = false;
  const finish = (res) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    oauthListeners.delete(oauthState);
    window.removeEventListener('message', onMsg);
    onResult(res);
  };
  const onMsg = (ev) => {
    if (ev.origin !== window.location.origin) return;
    const d = ev.data;
    if (!d || d.type !== 'anix-openrouter-auth' || d.state !== oauthState) return;
    finish(d);
  };
  oauthListeners.set(oauthState, finish);
  window.addEventListener('message', onMsg);
  const timer = setTimeout(() => finish({ ok: false, error: 'Время ожидания входа истекло. Попробуйте ещё раз.' }), 5 * 60 * 1000);
  return () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    oauthListeners.delete(oauthState);
    window.removeEventListener('message', onMsg);
  };
}

function saveOpenRouterFromKey(key) {
  const existing = getCustomProviders().find((p) => p.id === 'openrouter-oauth' || /openrouter\.ai/i.test(p.baseUrl || ''));
  return upsertCustomProvider({
    id: existing ? existing.id : 'openrouter-oauth',
    name: 'OpenRouter (аккаунт)',
    type: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: key,
    model: (existing && existing.model) || 'openrouter/free',
  }, true);
}

async function pickModelForProvider(p, onPicked) {
  try {
    const r = await post('/ai/models', { provider: providerPayload(p) });
    const list = r.models || [];
    const freeSet = new Set(r.freeModels || []);
    if (!list.length) { toast('Список моделей пуст'); return; }
    sheet(`Модель · ${p.name}`, list.slice(0, 60).map((m) => ({
      label: m,
      sub: freeSet.has(m) ? 'Бесплатно' : undefined,
      checked: m === p.model,
      onClick: () => {
        upsertCustomProvider({ ...p, model: m }, getActiveProvider().id === p.id);
        toast(`Выбрана модель ${m}`, { ok: true });
        onPicked?.(m);
      },
    })));
  } catch (e) {
    toast(`Не удалось загрузить модели: ${e.message}`);
  }
}

// ---------- диалог ручного добавления / редактирования OpenAI-совместимого провайдера ----------
function providerEditorDialog(existing, onSaved) {
  const isEdit = !!existing;
  const draft = existing
    ? { ...existing }
    : { id: `cp-${Date.now().toString(36)}`, name: '', type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKey: '', model: 'openrouter/free' };

  const nameIn = h('input', { class: 'input', type: 'text', placeholder: 'Например: OpenRouter, Groq или мой Ollama', value: draft.name });
  const urlIn = h('input', { class: 'input', type: 'url', placeholder: 'https://openrouter.ai/api/v1', value: draft.baseUrl || '' });
  const keyIn = h('input', { class: 'input', type: 'password', placeholder: 'API-ключ (для локального Ollama можно оставить пустым)', value: draft.apiKey || '', autocomplete: 'off' });
  const modelIn = h('input', { class: 'input', type: 'text', placeholder: 'Название модели (например: openrouter/free, llama-3.3-70b-versatile)', value: draft.model || '' });
  const statusEl = h('div', { class: 'muted', style: { fontSize: '12px', minHeight: '16px' } });

  const presetsRow = !isEdit ? h('div', { class: 'ai-prov-presets' },
    ...AI_PROVIDER_PRESETS.map((pr) => h('button', {
      type: 'button',
      class: 'chip',
      onclick: () => {
        nameIn.value = pr.name;
        urlIn.value = pr.baseUrl;
        modelIn.value = pr.model;
        keyIn.placeholder = pr.keyHint ? `API-ключ (${pr.keyHint})` : 'API-ключ';
      },
    }, pr.name))) : null;

  const currentPayload = () => ({
    id: draft.id,
    name: nameIn.value.trim(),
    type: 'openai',
    baseUrl: urlIn.value.trim(),
    apiKey: keyIn.value.trim(),
    model: modelIn.value.trim(),
  });

  const fetchModelsBtn = h('button', {
    type: 'button',
    class: 'btn btn-tonal sm',
    onclick: async () => {
      const p = currentPayload();
      statusEl.textContent = 'Загружаем список моделей…';
      try {
        const r = await post('/ai/models', { provider: p });
        const list = r.models || [];
        const freeSet = new Set(r.freeModels || []);
        if (!list.length) { statusEl.textContent = 'Список моделей пуст — введите модель вручную.'; return; }
        statusEl.textContent = `Найдено моделей: ${list.length}${freeSet.size ? ` (бесплатных: ${freeSet.size})` : ''}`;
        sheet('Выберите модель', list.slice(0, 60).map((m) => ({
          label: m,
          sub: freeSet.has(m) ? 'Бесплатно' : undefined,
          checked: m === modelIn.value.trim(),
          onClick: () => { modelIn.value = m; },
        })));
      } catch (e) {
        statusEl.textContent = `Не удалось получить модели: ${e.message}`;
      }
    },
  }, 'Выбрать из списка');

  const testBtn = h('button', {
    type: 'button',
    class: 'btn btn-tonal sm',
    onclick: async () => {
      const p = currentPayload();
      if (!p.baseUrl) { statusEl.textContent = 'Укажите Base URL'; return; }
      if (!p.model) { statusEl.textContent = 'Укажите модель'; return; }
      statusEl.textContent = 'Проверяем подключение…';
      try {
        const r = await post('/ai/test-provider', { provider: p });
        statusEl.textContent = r.ok ? `Подключение успешно (${r.model || p.model})` : `Ошибка: ${r.error || 'нет ответа'}`;
      } catch (e) {
        statusEl.textContent = `Ошибка: ${e.message}`;
      }
    },
  }, 'Проверить');

  const form = h('div', { class: 'ai-prov-form' },
    presetsRow ? h('div', { class: 'ai-prov-field' }, h('label', null, 'Быстрые пресеты'), presetsRow) : null,
    h('div', { class: 'ai-prov-field' }, h('label', null, 'Название'), nameIn),
    h('div', { class: 'ai-prov-field' }, h('label', null, 'Адрес OpenAI-совместимого API (Base URL)'), urlIn),
    h('div', { class: 'ai-prov-field' }, h('label', null, 'API-ключ'), keyIn),
    h('div', { class: 'ai-prov-field' },
      h('div', { class: 'row', style: { alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' } },
        h('label', { style: { margin: 0 } }, 'Модель'),
        fetchModelsBtn),
      modelIn),
    h('div', { class: 'row', style: { alignItems: 'center', gap: '10px', marginTop: '4px' } }, testBtn, statusEl));

  dialog({
    title: isEdit ? 'Редактировать провайдера' : 'Добавить свой OpenAI API',
    content: form,
    cls: 'wide',
    actions: [
      { label: 'Отмена' },
      {
        label: 'Сохранить',
        primary: true,
        onClick: () => {
          const p = currentPayload();
          if (!p.name) { toast('Укажите название провайдера'); return true; }
          if (!p.baseUrl) { toast('Укажите адрес API (Base URL)'); return true; }
          if (!/^https?:\/\//i.test(p.baseUrl)) { toast('URL должен начинаться с http:// или https://'); return true; }
          if (!p.model) { toast('Укажите название модели'); return true; }
          upsertCustomProvider(p, true);
          toast(`Провайдер «${p.name}» сохранён`, { ok: true });
          onSaved?.(p);
          return false;
        },
      },
    ],
  });
}

// ---------- Хаб быстрого подключения AI (аккаунт, бесплатные облачные, локальные) ----------
export function providersDialog(onChanged) {
  connect();
  const box = h('div', { class: 'ai-hub' });
  let stopOauth = null;
  let openCloudId = null;
  let localFound = null;
  let localScanning = false;

  const refreshStatus = async () => {
    const st = await post('/ai/status').catch(() => null);
    if (st && !st.error) {
      state.serverStatus = st;
      paint();
    }
  };
  if (!state.serverStatus) refreshStatus();

  const startOpenRouterFlow = async (statusEl, linkWrap) => {
    stopOauth?.();
    statusEl.textContent = 'Открываем вход через Google / GitHub…';
    linkWrap.replaceChildren();
    try {
      const r = await post('/ai/oauth/openrouter/start', { origin: window.location.origin });
      if (!r.url || !r.state) throw new Error('Сервер не вернул ссылку входа');
      openExternalLink(r.url);
      statusEl.textContent = 'Завершите вход в открывшейся вкладке — приложение подключится само.';
      linkWrap.replaceChildren(
        h('a', { class: 'btn btn-tonal sm', href: r.url, target: '_blank', rel: 'noopener noreferrer' },
          icon('ic_open_in_new', 'xs'), 'Открыть страницу входа вручную'));
      stopOauth = waitOpenRouterAuth(r.state, (ev) => {
        linkWrap.replaceChildren();
        if (ev && ev.ok && ev.key) {
          const saved = saveOpenRouterFromKey(ev.key);
          toast('OpenRouter подключён через аккаунт!', { ok: true });
          paint();
          onChanged?.(saved);
        } else {
          statusEl.textContent = (ev && ev.error) || 'Вход отменён или не завершён.';
        }
      });
    } catch (e) {
      statusEl.textContent = `Не удалось начать вход: ${e.message}`;
    }
  };

  const paint = () => {
    const st = state.serverStatus;
    const active = getActiveProvider(st);
    const activeId = active?.id || 'gemini';
    const customList = getCustomProviders();
    const openRouterProv = customList.find((p) => p.id === 'openrouter-oauth' || /openrouter\.ai/i.test(p.baseUrl || ''));
    const geminiOk = st ? !!st.geminiAvailable : !MOBILE;
    const curGemModel = prefs.get('AI_GEMINI_MODEL') || 'gemini-4-hydrogen';

    // 1. Встроенный Google Gemini (бесплатно, без ключей)
    const geminiCard = h('div', {
      class: `ai-hub-card ${activeId === 'gemini' ? 'active' : ''}`,
      onclick: () => {
        if (!geminiOk) { toast('Встроенный Gemini недоступен на этом сервере — подключите OpenRouter или бесплатный провайдер ниже'); return; }
        setActiveProvider('gemini');
        paint();
        onChanged?.(getActiveProvider());
      },
    },
    h('div', { class: 'ai-hub-head' },
      icon(activeId === 'gemini' ? 'ic_check' : 'ic_ai', 'sm'),
      h('div', { class: 'grow' },
        h('div', { class: 'ai-hub-title' }, 'Google Gemini',
          h('span', { class: `ai-hub-badge ${geminiOk ? 'ok' : ''}` }, geminiOk ? 'Встроен · бесплатно' : 'Нужен другой провайдер')),
        h('div', { class: 'muted ai-hub-desc' }, geminiOk
          ? 'Работает мгновенно без ввода ключей и регистрации.'
          : 'На этом устройстве не настроен встроенный серверный доступ — выберите вход в 1 клик ниже.')),
      activeId === 'gemini' ? h('span', { class: 'ai-hub-active-lbl' }, 'Активен') : null),
    geminiOk ? h('div', { class: 'ai-hub-chips', onclick: (e) => e.stopPropagation() },
      ...AI_GEMINI_MODELS.map(([id, label]) => h('button', {
        type: 'button',
        class: `chip ${curGemModel === id ? 'on' : ''}`,
        onclick: () => {
          prefs.set('AI_GEMINI_MODEL', id);
          setActiveProvider('gemini');
          paint();
          onChanged?.(getActiveProvider());
        },
      }, label))) : null);

    // 2. Вход через аккаунт в 1 клик (OpenRouter Google / GitHub + Claude на ПК)
    const orStatus = h('div', { class: 'muted ai-hub-status' });
    const orLinkWrap = h('div', { class: 'ai-hub-linkwrap' });
    const orActive = openRouterProv && activeId === openRouterProv.id;
    const openRouterCard = h('div', {
      class: `ai-hub-card ${orActive ? 'active' : ''}`,
      onclick: () => {
        if (openRouterProv) {
          setActiveProvider(openRouterProv.id);
          paint();
          onChanged?.(openRouterProv);
        }
      },
    },
    h('div', { class: 'ai-hub-head' },
      icon(orActive ? 'ic_check' : 'ic_profile', 'sm'),
      h('div', { class: 'grow' },
        h('div', { class: 'ai-hub-title' }, 'OpenRouter',
          h('span', { class: `ai-hub-badge ${openRouterProv ? 'ok' : ''}` }, openRouterProv ? 'Подключён' : 'Вход через Google / GitHub')),
        h('div', { class: 'muted ai-hub-desc' }, openRouterProv
          ? `Бесплатные Gemini, Llama 3.3, DeepSeek R1, Qwen3 · текущая: ${openRouterProv.model}`
          : 'Один клик через Google или GitHub — без копирования ключей. Сразу доступны бесплатные модели Gemini, Llama, DeepSeek и Qwen.')),
      (window.anixartNative?.platform === 'android' || window.anixartNative?.platform === 'ios')
        ? h('button', {
            type: 'button',
            class: `btn ${openRouterProv ? 'btn-tonal' : 'btn-primary'} sm`,
            onclick: (e) => { e.stopPropagation(); orStatus.textContent = 'В мобильном приложении подключите OpenRouter через API-ключ ниже.'; },
          }, openRouterProv ? 'Настроено' : 'По ключу')
        : h('button', {
            type: 'button',
            class: `btn ${openRouterProv ? 'btn-tonal' : 'btn-primary'} sm`,
            onclick: (e) => { e.stopPropagation(); startOpenRouterFlow(orStatus, orLinkWrap); },
          }, openRouterProv ? 'Переподключить' : 'Войти')),
    openRouterProv ? h('div', { class: 'ai-hub-chips', onclick: (e) => e.stopPropagation() },
      ...OPENROUTER_FREE_MODELS.map(([id, label]) => h('button', {
        type: 'button',
        class: `chip ${openRouterProv.model === id ? 'on' : ''}`,
        onclick: () => {
          upsertCustomProvider({ ...openRouterProv, model: id }, true);
          paint();
          onChanged?.(getActiveProvider());
        },
      }, label)),
      h('button', {
        type: 'button',
        class: 'chip',
        onclick: () => pickModelForProvider(openRouterProv, () => { paint(); onChanged?.(); }),
      }, 'Все модели…')) : null,
    orStatus,
    orLinkWrap);

    const claudeCard = (!MOBILE && (!st || st.claudeAvailable !== false)) ? h('div', {
      class: `ai-hub-card ${activeId === 'claude' ? 'active' : ''}`,
      onclick: () => { setActiveProvider('claude'); paint(); onChanged?.(getActiveProvider()); },
    },
    h('div', { class: 'ai-hub-head' },
      icon(activeId === 'claude' ? 'ic_check' : 'ic_ai', 'sm'),
      h('div', { class: 'grow' },
        h('div', { class: 'ai-hub-title' }, 'Claude (Anthropic)',
          h('span', { class: `ai-hub-badge ${st?.claude?.loggedIn ? 'ok' : ''}` }, st?.claude?.loggedIn ? 'Аккаунт подключён' : 'Аккаунт Claude')),
        h('div', { class: 'muted ai-hub-desc' }, 'Вход по подписке Claude Pro/Max с поиском в интернете.')),
      activeId === 'claude'
        ? h('span', { class: 'ai-hub-active-lbl' }, 'Активен')
        : h('button', {
          type: 'button',
          class: 'btn btn-tonal sm',
          onclick: (e) => { e.stopPropagation(); setActiveProvider('claude'); paint(); onChanged?.(getActiveProvider()); },
        }, 'Выбрать'))) : null;

    // 3. Бесплатные облачные провайдеры (быстрое подключение за 2 клика)
    const cloudCards = FREE_CLOUD_PROVIDERS.map((cp) => {
      const saved = customList.find((x) => x.id === `free-${cp.id}` || (x.baseUrl && x.baseUrl.startsWith(cp.baseUrl)));
      const isAct = saved && activeId === saved.id;
      const expanded = openCloudId === cp.id;
      const keyIn = h('input', {
        class: 'input',
        type: 'password',
        placeholder: `Вставьте ключ (${cp.keyHint})`,
        value: saved?.apiKey || '',
        autocomplete: 'off',
      });
      const msgEl = h('div', { class: 'muted ai-hub-status' });
      const connectBtn = h('button', {
        type: 'button',
        class: 'btn btn-primary sm',
        onclick: async () => {
          const apiKey = keyIn.value.trim();
          if (!apiKey) { msgEl.textContent = 'Вставьте ключ из открывшейся страницы'; return; }
          connectBtn.disabled = true;
          msgEl.textContent = 'Проверяем и подключаем…';
          const prov = {
            id: saved ? saved.id : `free-${cp.id}`,
            name: cp.name,
            type: 'openai',
            baseUrl: cp.baseUrl,
            apiKey,
            model: (saved && saved.model) || cp.model,
          };
          try {
            await post('/ai/test-provider', { provider: prov });
            upsertCustomProvider(prov, true);
            openCloudId = null;
            toast(`${cp.name} подключён!`, { ok: true });
            paint();
            onChanged?.(prov);
          } catch (e) {
            msgEl.textContent = `Ошибка проверки: ${e.message}`;
            connectBtn.disabled = false;
          }
        },
      }, 'Проверить и подключить');

      return h('div', { class: `ai-hub-card compact ${isAct ? 'active' : ''}` },
        h('div', {
          class: 'ai-hub-head',
          onclick: () => {
            if (saved && !expanded) { setActiveProvider(saved.id); paint(); onChanged?.(saved); }
            else { openCloudId = expanded ? null : cp.id; paint(); }
          },
        },
        icon(isAct ? 'ic_check' : 'ic_ai', 'sm'),
        h('div', { class: 'grow' },
          h('div', { class: 'ai-hub-title' }, cp.name,
            h('span', { class: `ai-hub-badge ${saved ? 'ok' : ''}` }, saved ? 'Подключён' : cp.badge)),
          h('div', { class: 'muted ai-hub-desc' }, cp.desc)),
        h('button', {
          type: 'button',
          class: 'btn btn-tonal sm',
          onclick: (e) => { e.stopPropagation(); openCloudId = expanded ? null : cp.id; paint(); },
        }, expanded ? 'Свернуть' : saved ? 'Настроить' : 'Подключить')),
        expanded ? h('div', { class: 'ai-quick-connect', onclick: (e) => e.stopPropagation() },
          h('div', { class: 'ai-qc-step' },
            h('span', { class: 'ai-qc-num' }, '1'),
            h('a', { class: 'btn btn-tonal sm', href: cp.authUrl, target: '_blank', rel: 'noopener noreferrer' },
              icon('ic_open_in_new', 'xs'), `Войти в ${cp.name} и скопировать ключ`)),
          h('div', { class: 'ai-qc-step' },
            h('span', { class: 'ai-qc-num' }, '2'),
            keyIn,
            connectBtn),
          msgEl) : null);
    });

    // 4. Локальный AI на ПК (Ollama / LM Studio — бесплатно и офлайн)
    const localSec = !MOBILE ? h('div', { class: 'ai-hub-sec' },
      h('div', { class: 'ai-hub-sec-row' },
        h('div', { class: 'ai-hub-sec-title' }, 'Локальный AI на ПК (бесплатно, офлайн)'),
        h('button', {
          type: 'button',
          class: 'btn btn-tonal sm',
          disabled: localScanning,
          onclick: async () => {
            localScanning = true;
            paint();
            try {
              const r = await post('/ai/detect-local');
              localFound = r.found || [];
              if (!localFound.length) toast('Ollama и LM Studio не запущены на этом ПК');
            } catch {
              localFound = [];
            } finally {
              localScanning = false;
              paint();
            }
          },
        }, localScanning ? 'Ищем…' : 'Найти Ollama / LM Studio')),
      localFound === null
        ? h('div', { class: 'muted ai-hub-hint' }, 'Если на компьютере запущен Ollama или LM Studio, нажмите «Найти» — модели подключатся в 1 клик без ключей.')
        : !localFound.length
          ? h('div', { class: 'muted ai-hub-hint' }, 'Локальные серверы не найдены (проверяются порты 11434 и 1234). Запустите Ollama или LM Studio и нажмите ещё раз.')
          : h('div', { class: 'ai-local-res' }, ...localFound.map((srv) => {
            const firstModel = srv.models[0] || (srv.kind === 'ollama' ? 'qwen2.5:7b' : 'local-model');
            return h('div', { class: 'ai-hub-card compact' },
              h('div', { class: 'ai-hub-head' },
                icon('ic_check', 'sm'),
                h('div', { class: 'grow' },
                  h('div', { class: 'ai-hub-title' }, srv.name, h('span', { class: 'ai-hub-badge ok' }, `Моделей: ${srv.models.length}`)),
                  h('div', { class: 'muted ai-hub-desc' }, srv.models.length ? srv.models.slice(0, 4).join(', ') : srv.baseUrl)),
                h('button', {
                  type: 'button',
                  class: 'btn btn-primary sm',
                  onclick: () => {
                    const prov = upsertCustomProvider({
                      id: `local-${srv.kind}`,
                      name: srv.name,
                      type: 'openai',
                      baseUrl: srv.baseUrl,
                      apiKey: '',
                      model: firstModel,
                    }, true);
                    toast(`Подключено: ${srv.name} (${firstModel})`, { ok: true });
                    paint();
                    onChanged?.(prov);
                  },
                }, 'Подключить')));
          }))) : null;

    // 5. Подключённые пользовательские провайдеры (с быстрым выбором модели, редактированием и удалением)
    const connectedSec = customList.length ? h('div', { class: 'ai-hub-sec' },
      h('div', { class: 'ai-hub-sec-title' }, 'Ваши подключённые провайдеры'),
      h('div', { class: 'ai-prov-list' }, ...customList.map((p) => {
        const isAct = p.id === activeId;
        return h('div', {
          class: `ai-prov-row ${isAct ? 'active' : ''}`,
          onclick: () => { setActiveProvider(p.id); paint(); onChanged?.(p); },
        },
        icon(isAct ? 'ic_check' : 'ic_ai', 'sm'),
        h('div', { class: 'grow' },
          h('div', { class: 'ai-prov-name' }, p.name, h('span', { class: 'ai-prov-tag' }, hostOf(p.baseUrl) || 'API')),
          h('div', { class: 'muted', style: { fontSize: '12px' } }, p.model || 'модель не задана')),
        h('div', { class: 'row', style: { gap: '2px' } },
          iconButton('ic_tune', 'Сменить модель', (e) => { e.stopPropagation(); pickModelForProvider(p, () => { paint(); onChanged?.(); }); }, 'sm'),
          iconButton('ic_edit_outline', 'Редактировать', (e) => { e.stopPropagation(); providerEditorDialog(p, () => { paint(); onChanged?.(); }); }, 'sm'),
          iconButton('ic_trash_outline', 'Удалить', async (e) => {
            e.stopPropagation();
            if (!(await confirmDialog('Удалить провайдера', `Удалить «${p.name}»?`, 'Удалить'))) return;
            const next = getCustomProviders().filter((x) => x.id !== p.id);
            saveCustomProviders(next);
            if (prefs.get('AI_PROVIDER_ID') === p.id) setActiveProvider('gemini');
            paint();
            onChanged?.();
          }, 'sm')));
      }))) : null;

    box.replaceChildren(
      h('div', { class: 'ai-hub-sec' },
        h('div', { class: 'ai-hub-sec-title' }, 'Встроенный и вход через аккаунт'),
        geminiCard,
        openRouterCard,
        claudeCard),
      h('div', { class: 'ai-hub-sec' },
        h('div', { class: 'ai-hub-sec-title' }, 'Бесплатные облачные провайдеры'),
        ...cloudCards),
      localSec,
      connectedSec);
  };

  paint();
  return dialog({
    title: 'Подключение AI',
    content: box,
    cls: 'wide',
    actions: [
      { label: 'Свой OpenAI API', onClick: () => { providerEditorDialog(null, () => { paint(); onChanged?.(); }); return true; } },
      { label: 'Готово', primary: true },
    ],
    onClose: () => { stopOauth?.(); },
  });
}

function quickProviderMenu(onSwitched) {
  const activeId = getActiveProvider().id;
  const all = getProviders();
  sheet('Провайдер AI', [
    ...all.map((p) => ({
      label: p.name,
      sub: p.sub,
      checked: p.id === activeId,
      onClick: () => { setActiveProvider(p.id); onSwitched?.(p); },
    })),
    {
      label: 'Подключить AI через аккаунт / бесплатно…',
      sub: 'Google Gemini, OpenRouter (Google/GitHub), Groq, Mistral, Ollama…',
      onClick: () => providersDialog(() => onSwitched?.()),
    },
  ]);
}

// ---------- состояние чата и история бесед ----------
const MAX_CHATS = 30;
const state = {
  profileId: 0, chatId: null, sessionId: null, loadedHere: false, messages: [], running: false, authLabel: '', loadingReplay: false,
  serverStatus: null,
  listeners: new Set(),
};
const notify = (what) => state.listeners.forEach((fn) => fn(what));
const storeKey = () => `anixart.ai.chats.${state.profileId}`;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
function readStore() {
  try {
    const s = JSON.parse(localStorage.getItem(storeKey()) || 'null');
    if (s && Array.isArray(s.chats)) return s;
  } catch { /* ignore */ }
  return { current: null, chats: [] };
}
function writeStore(s) { try { localStorage.setItem(storeKey(), JSON.stringify(s)); } catch { /* ignore */ } }
const titleOf = (messages) => ((messages || []).find((m) => m.role === 'user')?.text || 'Новый чат').replace(/\s+/g, ' ').slice(0, 80);
const sanitize = (messages) => (messages || []).map((m) => ({ ...m, blocks: m.blocks && m.blocks.map((b) => (b.kind === 'tool' && b.status !== 'completed' ? { ...b, status: 'failed' } : b)) }));

function save() {
  if (!state.messages.length) return;
  const s = readStore();
  let c = s.chats.find((x) => x.id === state.chatId);
  if (!c) { c = { id: state.chatId, title: titleOf(state.messages) }; s.chats.unshift(c); }
  Object.assign(c, { sessionId: state.sessionId, messages: state.messages.slice(-80), updated: Date.now() });
  s.chats.sort((a, b) => b.updated - a.updated);
  s.chats = s.chats.slice(0, MAX_CHATS);
  s.current = state.chatId;
  writeStore(s);
}
function stopRunning() { if (state.running && state.sessionId) post('/ai/cancel', { sessionId: state.sessionId }).catch(() => {}); state.running = false; }
function openChat(c) {
  stopRunning();
  Object.assign(state, { chatId: c.id, sessionId: c.sessionId || null, loadedHere: false, messages: sanitize(c.messages) });
  const s = readStore(); s.current = c.id; writeStore(s);
  notify('reset');
}
function newChat() {
  stopRunning();
  Object.assign(state, { chatId: uid(), sessionId: null, loadedHere: false, messages: [] });
  const s = readStore(); s.current = null; writeStore(s);
  notify('reset');
}
function deleteChat(id) {
  const s = readStore();
  s.chats = s.chats.filter((c) => c.id !== id);
  if (s.current === id) s.current = null;
  writeStore(s);
  if (state.chatId === id) newChat();
}
function restore() {
  if (state.profileId === auth.profileId && state.chatId) return;
  stopRunning();
  state.profileId = auth.profileId;
  const s = readStore();
  const c = s.chats.find((x) => x.id === s.current);
  if (c) Object.assign(state, { chatId: c.id, sessionId: c.sessionId || null, loadedHere: false, messages: sanitize(c.messages) });
  else Object.assign(state, { chatId: uid(), sessionId: null, loadedHere: false, messages: [] });
}
const lastAssistant = () => { const m = state.messages[state.messages.length - 1]; return m && m.role === 'assistant' ? m : null; };

// ---------- окна «История» и «Память» ----------
function historyDialog() {
  const box = h('div', { class: 'sheet-list ai-history' });
  const d = dialog({ title: 'История бесед', content: box, cls: 'sheet' });
  const paint = () => {
    const chats = readStore().chats;
    box.replaceChildren();
    box.append(h('button', { class: 'sheet-item', onclick: () => { d.close(); newChat(); } }, icon('ic_plus'), h('span', null, 'Новый чат')));
    if (!chats.length) box.append(h('div', { class: 'muted', style: { padding: '10px 24px 14px' } }, 'Сохранённых бесед пока нет'));
    for (const c of chats) {
      const cur = c.id === state.chatId;
      box.append(h('div', { class: `sheet-item ai-hist-row ${cur ? 'checked' : ''}`, onclick: () => { d.close(); if (!cur) openChat(c); } },
        icon('ic_message'),
        h('div', { class: 'grow' }, h('div', { class: 'ellipsis' }, c.title || 'Без названия'), h('div', { class: 'muted', style: { fontSize: '12px' } }, timeAgo(Math.floor((c.updated || 0) / 1000)))),
        iconButton('ic_trash_outline', 'Удалить беседу', (e) => { e.stopPropagation(); deleteChat(c.id); paint(); }, 'sm')));
    }
  };
  paint();
}

async function memoryDialog() {
  const box = h('div', { class: 'ai-memory' }, h('div', { class: 'muted load-reveal' }, 'Загрузка…'));
  const d = dialog({
    title: 'Память помощника', content: box, cls: 'wide',
    actions: [{ label: 'Очистить всё', onClick: async () => { if (!(await confirmDialog('Очистить память', 'Помощник забудет всё, что запомнил о вас. Продолжить?', 'Очистить'))) return true; paint(await post('/ai/memory', { profileId: state.profileId, op: 'clear' })); return true; } },
      { label: 'Закрыть', primary: true }],
  });
  const paint = (m) => {
    box.replaceChildren(h('p', null, 'То, что помощник запомнил о ваших вкусах в прошлых беседах. Он учитывает это в советах и сам поддерживает память компактной.'));
    if (!m.entries.length) box.append(h('div', { class: 'muted', style: { padding: '8px 0' } }, 'Пока пусто — расскажите помощнику, что вам нравится, или попросите что-нибудь запомнить.'));
    for (const [key, title] of Object.entries(m.sections)) {
      const list = m.entries.filter((e) => e.section === key);
      if (!list.length) continue;
      box.append(h('div', { class: 'ai-mem-title' }, title), ...list.map((e) => h('div', { class: 'ai-mem-row' },
        h('div', { class: 'grow' }, e.text, h('span', { class: 'muted3', style: { fontSize: '11px', marginLeft: '6px' } }, e.date)),
        iconButton('ic_close', 'Забыть', async () => paint(await post('/ai/memory', { profileId: state.profileId, op: 'delete', id: e.id })), 'sm'))));
    }
    box.append(h('div', { class: 'muted3', style: { fontSize: '12px', marginTop: '10px' } }, `Занято: ${m.usage}`));
  };
  try { paint(await post('/ai/memory', { profileId: state.profileId, op: 'list' })); } catch (e) { box.replaceChildren(h('div', { class: 'ai-error' }, e.message)); }
  return d;
}

// ---------- поток событий сервера ----------
let es = null;
function connect() {
  if (es) return;
  es = new EventSource('/ai/events');
  es.onmessage = (ev) => {
    let e; try { e = JSON.parse(ev.data); } catch { return; }
    if (e.type === 'tool') return execTool(e);
    if (e.type === 'permission') return askPermission(e);
    if (e.type === 'openrouter_auth') {
      const fn = e.state && oauthListeners.get(e.state);
      if (fn) fn(e);
      return;
    }
    if (e.type === 'auth' && e.authStatus) { state.authLabel = e.authStatus.label || ''; notify('auth'); return; }
    if (e.type === 'agent_exit') { state.loadedHere = false; if (state.running) { state.running = false; pushError('Помощник неожиданно остановился. Попробуйте ещё раз.'); } return; }
    if (e.sessionId && e.sessionId !== state.sessionId) return;
    if (e.type === 'update') return onUpdate(e.update);
    if (e.type === 'done') { state.running = false; finishTools(); save(); notify('done'); return; }
    if (e.type === 'error') { state.running = false; finishTools(); pushError(e.error, e.code); return; }
  };
}

async function execTool(e) {
  let body;
  try { body = { id: e.id, result: await runTool(e.name, e.args) }; } catch (err) { body = { id: e.id, error: err.message || String(err) }; }
  post('/ai/tool-result', body).catch(() => {});
}

function onUpdate(u) {
  if (state.loadingReplay) return;
  let m = lastAssistant();
  if (!m) { m = { role: 'assistant', blocks: [] }; state.messages.push(m); }
  const tail = m.blocks[m.blocks.length - 1];
  switch (u.sessionUpdate) {
    case 'agent_message_chunk':
      if (u.content?.type !== 'text') return;
      if (tail && tail.kind === 'text') tail.text += u.content.text; else m.blocks.push({ kind: 'text', text: u.content.text });
      break;
    case 'agent_thought_chunk': m.thinking = true; break;
    case 'tool_call': {
      const name = u._meta?.claudeCode?.toolName || u.title;
      m.blocks.push({ kind: 'tool', id: u.toolCallId, name, args: u.rawInput || {}, status: u.status || 'pending' });
      break;
    }
    case 'tool_call_update': {
      const b = m.blocks.find((x) => x.kind === 'tool' && x.id === u.toolCallId);
      if (!b) return;
      if (u.rawInput && Object.keys(u.rawInput).length) b.args = u.rawInput;
      if (u.status) b.status = u.status;
      break;
    }
    default: return;
  }
  notify('update');
}
function finishTools(status = 'completed') { const m = lastAssistant(); if (m) m.blocks.forEach((b) => { if (b.kind === 'tool' && (b.status === 'pending' || b.status === 'in_progress')) b.status = status; }); }
function cancelTurn() {
  if (state.sessionId) post('/ai/cancel', { sessionId: state.sessionId }).catch(() => {});
  if (!state.running) return;
  state.running = false; finishTools('failed'); save(); notify('done');
}
function pushError(text, code) {
  const m = lastAssistant() || (state.messages.push({ role: 'assistant', blocks: [] }), lastAssistant());
  const isClaude = getActiveProvider().type === 'claude';
  m.blocks.push({ kind: 'error', text: isClaude && (/auth/i.test(String(code)) || code === -32000) ? 'Нужно заново войти в Claude.' : String(text || 'Ошибка') });
  if (isClaude && code === -32000) state.needLogin = true;
  save(); notify('error');
}

function askPermission(e) {
  const tc = e.toolCall || {};
  const name = tc._meta?.claudeCode?.toolName || tc.title;
  const allow = e.options.find((o) => o.kind === 'allow_once') || e.options.find((o) => o.kind.startsWith('allow'));
  const reject = e.options.find((o) => o.kind === 'reject_once') || e.options.find((o) => o.kind.startsWith('reject'));
  let answered = false;
  const answer = (opt) => { if (answered) return; answered = true; post('/ai/permission', { id: e.id, optionId: opt ? opt.optionId : null }).catch(() => {}); };
  dialog({
    title: 'Подтвердите действие',
    content: h('div', null, h('p', { style: { color: 'var(--text)', fontSize: '15px' } }, describeTool(name, tc.rawInput || {})), h('p', null, 'Помощник просит разрешения изменить ваши закладки или оценки.')),
    actions: [{ label: 'Отклонить', onClick: () => answer(reject) }, { label: 'Разрешить', primary: true, onClick: () => answer(allow) }],
    onClose: () => answer(reject),
  });
}

async function ensureSession() {
  const profile = auth.profile;
  const history = state.messages.slice(0, -2); // без только что добавленных user + пустого assistant
  const body = { profile, tools: toolSpecs(), history, ...aiConfig() };
  if (state.sessionId && state.loadedHere) return;
  if (state.sessionId) {
    state.loadingReplay = true;
    try { await post('/ai/load', { ...body, sessionId: state.sessionId }); state.loadedHere = true; return; } catch { /* создадим новую */ } finally { state.loadingReplay = false; }
  }
  const r = await post('/ai/session', body);
  state.sessionId = r.sessionId; state.loadedHere = true; save();
}

async function send(text) {
  text = text.trim();
  if (!text || state.running) return;
  state.messages.push({ role: 'user', text });
  state.messages.push({ role: 'assistant', blocks: [] });
  state.running = true; save(); notify('send');
  try {
    await ensureSession();
    await post('/ai/prompt', { sessionId: state.sessionId, text, profile: auth.profile, ...aiConfig() });
  } catch (e) {
    state.running = false;
    if (e.message === 'session_lost') { state.loadedHere = false; state.sessionId = null; }
    pushError(e.message, e.code);
  }
}

// ---------- Markdown (минимальный и безопасный: только текстовые узлы и разрешённые теги) ----------
function inline(text, parent) {
  const re = /(\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|`([^`]+)`|\*([^*\s][^*]*)\*)/g;
  let last = 0; let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    if (m[2]) parent.append(inline(m[2], h('b')));
    else if (m[3]) parent.append(link(m[3], m[4]));
    else if (m[5]) parent.append(h('code', null, m[5]));
    else if (m[6]) parent.append(inline(m[6], h('i')));
    last = re.lastIndex;
  }
  if (last < text.length) parent.append(text.slice(last));
  return parent;
}
function link(label, href) {
  const rel = /^anixart:\/\/release\/(\d+)/.exec(href);
  if (rel) return inline(label, h('a', { class: 'ai-rel-link', onclick: () => openRelease(releaseCache.get(Number(rel[1])) || { id: Number(rel[1]) }) }));
  if (/^https?:\/\//i.test(href)) return inline(label, h('a', { href, target: '_blank', rel: 'noopener noreferrer' }));
  return inline(label, h('span'));
}
export function markdown(src) {
  const root = h('div', { class: 'ai-md' });
  let list = null;
  for (const raw of String(src).split('\n')) {
    const line = raw.trimEnd();
    const ul = /^\s*[-*•]\s+(.*)$/.exec(line); const ol = /^\s*(\d+)[.)]\s+(.*)$/.exec(line); const hd = /^(#{1,3})\s+(.*)$/.exec(line);
    if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tagName.toLowerCase() !== tag) { list = h(tag); root.append(list); }
      list.append(inline(ul ? ul[1] : ol[2], h('li')));
      continue;
    }
    list = null;
    if (!line.trim()) continue;
    if (hd) root.append(inline(hd[2], h('h4')));
    else root.append(inline(line, h('p')));
  }
  return root;
}

// Карточки релизов, на которые сослался помощник
function releaseCards(text) {
  const ids = [...new Set([...String(text).matchAll(/anixart:\/\/release\/(\d+)/g)].map((x) => Number(x[1])))];
  if (!ids.length) return null;
  const row = h('div', { class: 'hscroll ai-cards' });
  for (const id of ids.slice(0, 12)) {
    const card = h('div', { class: 'release-card ai-card', onclick: () => openRelease(releaseCache.get(id) || { id }) });
    const fill = (r) => card.replaceChildren(h('div', { class: 'poster' }, img(r.image)), h('div', { class: 't clamp2' }, r.title_ru || r.title || '—'),
      h('div', { class: 'meta' }, [r.year, r.vote_count > 50 ? `★ ${gradeText(r.grade)}` : ''].filter(Boolean).join(' • ')));
    const c = releaseCache.get(id);
    if (c && c.image) fill(c);
    else {
      card.append(h('div', { class: 'poster sk' }), h('div', { class: 'sk sk-line', style: { width: '80%' } }));
      A.release(id, false).then((r) => { if (r.release) { releaseCache.set(id, { ...(releaseCache.get(id) || {}), ...r.release }); fill(r.release); } else card.remove(); }).catch(() => card.remove());
    }
    row.append(card);
  }
  return row;
}

function paintTool(el, b) {
  const st = b.status === 'completed' ? 'done' : b.status === 'failed' ? 'failed' : 'run';
  const label = describeTool(b.name, b.args);
  if (el._st === st && el._label === label) return;
  el._st = st; el._label = label;
  el.className = `ai-tool ${st}`;
  el.replaceChildren(st === 'done' ? icon('ic_check', 'xs') : st === 'failed' ? icon('ic_close', 'xs') : h('span', { class: 'ai-spin' }), label);
}
function blockNode(b) {
  let el;
  if (b.kind === 'text') { el = markdown(b.text); el._text = b.text; } else if (b.kind === 'tool') { el = h('div'); paintTool(el, b); } else el = h('div', { class: 'ai-error' }, icon('ic_error', 'xs'), b.text);
  el.dataset.kind = b.kind;
  return el;
}
function syncBubble(bubble, m, live) {
  const kids = [...bubble.children].filter((k) => k.dataset.kind);
  const typing = bubble.querySelector('.ai-typing');
  m.blocks.forEach((b, i) => {
    const el = kids[i];
    if (!el || el.dataset.kind !== b.kind) {
      const n = blockNode(b);
      if (el) el.replaceWith(n); else bubble.insertBefore(n, typing);
      kids[i] = n;
    } else if (b.kind === 'text' && el._text !== b.text) {
      el._text = b.text; el.replaceChildren(...[...markdown(b.text).childNodes]);
    } else if (b.kind === 'tool') paintTool(el, b);
  });
  kids.slice(m.blocks.length).forEach((k) => k && k.remove());
  const needTyping = live && !m.blocks.some((b) => b.kind === 'text');
  if (needTyping && !typing) bubble.append(h('div', { class: 'ai-typing' }, h('span'), h('span'), h('span')));
  else if (!needTyping && typing) typing.remove();
}
function addCards(box, m) {
  if (box._cards) return;
  const cards = releaseCards(m.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('\n'));
  if (cards) { box.append(cards); box._cards = cards; }
}
function renderMessage(m, live) {
  if (m.role === 'user') return h('div', { class: 'ai-msg user' }, h('div', { class: 'bubble selectable' }, m.text));
  const bubble = h('div', { class: 'bubble selectable' });
  const box = h('div', { class: 'ai-msg assistant' }, bubble);
  box._bubble = bubble;
  syncBubble(bubble, m, live);
  if (!live) addCards(box, m);
  return box;
}

// ---------- экраны-ступени ----------
function gate(ic, title, text, buttons) {
  return h('div', { class: 'empty ai-gate center-gate' }, h('div', { class: 'ai-gate-ic' }, icon(ic, 'big')), h('div', { class: 'empty-title', style: { fontSize: '22px' } }, title),
    h('div', { class: 'empty-sub', style: { maxWidth: '460px', whiteSpace: 'pre-line' } }, text), h('div', { class: 'col', style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '14px', alignItems: 'center' } }, buttons));
}

function claudeGate(onReady, info) {
  const status = h('div', { class: 'muted', style: { fontSize: '13px', minHeight: '18px' } }, info || '');
  let timer = null;
  const poll = (left) => {
    clearTimeout(timer);
    if (!status.isConnected && left < 60) return;
    timer = setTimeout(async () => {
      const st = await post('/ai/status').catch(() => null);
      if (st?.claude?.loggedIn) { onReady(); return; }
      if (left > 0) poll(left - 1); else status.textContent = 'Не дождались входа. Нажмите «Проверить» после входа в браузере.';
    }, 3000);
  };
  const start = (kind) => { post('/ai/login', { kind }).catch(() => {}); status.textContent = 'Откроется окно входа: завершите вход в браузере — приложение подхватит его само.'; poll(60); };
  return h('div', null, gate('ic_ai', 'Подключите Claude',
    'Выбран провайдер Claude от Anthropic.\nВойдите в аккаунт Claude или переключитесь на Google Gemini / своего провайдера.',
    [h('button', { class: 'btn btn-primary lg', onclick: () => start('claudeai') }, 'Войти в Claude'),
      h('button', { class: 'btn btn-text', onclick: () => start('console') }, 'Войти через Anthropic Console (оплата по API)'),
      h('button', { class: 'btn btn-tonal', onclick: async () => { status.textContent = 'Проверяем…'; const st = await post('/ai/status').catch(() => null); if (st?.claude?.loggedIn) onReady(); else status.textContent = 'Вход в Claude пока не выполнен.'; } }, 'Проверить'),
      h('button', { class: 'btn btn-text', onclick: () => quickProviderMenu(onReady) }, 'Переключить провайдера AI'),
      status]));
}

function setupProviderGate(st, onReady) {
  connect();
  const custom = getCustomProviders();
  const statusEl = h('div', { class: 'muted', style: { fontSize: '13px', minHeight: '18px' } });
  const linkWrap = h('div', { class: 'ai-hub-linkwrap' });
  const startOr = async () => {
    statusEl.textContent = 'Открываем вход через Google / GitHub…';
    linkWrap.replaceChildren();
    try {
      const r = await post('/ai/oauth/openrouter/start', { origin: window.location.origin });
      if (!r.url || !r.state) throw new Error('Не удалось получить ссылку входа');
      openExternalLink(r.url);
      statusEl.textContent = 'Подтвердите вход в браузере — AI-помощник включится сам.';
      linkWrap.replaceChildren(
        h('a', { class: 'btn btn-tonal sm', href: r.url, target: '_blank', rel: 'noopener noreferrer' },
          icon('ic_open_in_new', 'xs'), 'Открыть страницу входа'));
      waitOpenRouterAuth(r.state, (ev) => {
        linkWrap.replaceChildren();
        if (ev && ev.ok && ev.key) {
          saveOpenRouterFromKey(ev.key);
          toast('OpenRouter подключён!', { ok: true });
          onReady();
        } else {
          statusEl.textContent = (ev && ev.error) || 'Вход не завершён.';
        }
      });
    } catch (e) {
      statusEl.textContent = `Ошибка: ${e.message}`;
    }
  };
  const isMobileNative = window.anixartNative?.platform === 'android' || window.anixartNative?.platform === 'ios';
  const btns = isMobileNative
    ? [h('button', { class: 'btn btn-primary lg', onclick: () => providersDialog(() => onReady()) }, 'Выбрать бесплатный провайдер')]
    : [
        h('button', { class: 'btn btn-primary lg', onclick: startOr }, 'Войти через Google / GitHub (бесплатно)'),
        h('button', { class: 'btn btn-tonal', onclick: () => providersDialog(() => onReady()) }, 'Выбрать другой бесплатный провайдер'),
      ];
  if (custom.length) {
    btns.push(h('button', { class: 'btn btn-text', onclick: () => { setActiveProvider(custom[0].id); onReady(); } }, `Использовать «${custom[0].name}»`));
  }
  if (st && st.claudeAvailable) {
    btns.push(h('button', { class: 'btn btn-text', onclick: () => { setActiveProvider('claude'); onReady(); } }, 'Войти в Claude'));
  }
  btns.push(statusEl, linkWrap);
  const msg = isMobileNative
    ? 'Подключите бесплатный AI-провайдер по API-ключу: OpenRouter (Gemini, Llama, DeepSeek), Groq, Mistral или GitHub Models.'
    : MOBILE
      ? 'Войдите через Google или GitHub в один клик (OpenRouter с бесплатными моделями Gemini, Llama, DeepSeek) — или выберите Groq, Mistral, GitHub Models.'
      : 'Войдите в 1 клик через Google / GitHub (OpenRouter — бесплатные Gemini, Llama 3.3, DeepSeek R1), подключите Groq / Mistral / GitHub Models или найдите локальный Ollama / LM Studio.';
  return h('div', null, gate('ic_ai', 'Быстрое подключение AI', msg, btns));
}

const SUGGESTIONS = [
  'Что посмотреть сегодня вечером? Учитывай мою историю',
  'Подбери что-то похожее на последнее, что я смотрел',
  'Что из моего списка «В планах» стоит начать первым?',
  'Какие онгоинги сейчас самые обсуждаемые?',
  'Что нового выходит на этой неделе из моих списков?',
];

function chatView(onProviderSwitched) {
  const list = h('div', { class: 'ai-list' });
  const scroller = h('div', { class: 'ai-scroll' }, list);
  const input = h('textarea', { class: 'input', rows: 1, placeholder: 'Спросите, что посмотреть…' });
  const sendBtn = h('button', { type: 'button', class: 'icon-btn ai-send', title: 'Отправить', 'aria-label': 'Отправить' }, icon('ic_send'));
  const stopBtn = h('button', { type: 'button', class: 'icon-btn ai-send', title: 'Остановить', 'aria-label': 'Остановить' }, icon('ic_close'));
  const sub = h('div', { class: 'muted ai-sub' }, configLabel());
  const provBtnLbl = h('span', { class: 'ellipsis' }, getActiveProvider().name);
  const provBtn = h('button', {
    type: 'button',
    class: 'ai-prov-btn',
    title: 'Сменить провайдера AI',
    onclick: () => quickProviderMenu(() => onProviderSwitched?.()),
  }, icon('ic_ai', 'xs'), provBtnLbl, icon('ic_arrow_drop_down', 'xs'));
  const view = h('div', { class: 'ai-chat' },
    h('div', { class: 'appbar' },
      h('div', { class: 'grow', style: { minWidth: 0 } }, h('div', { class: 'title small' }, 'AI-помощник'), sub),
      h('div', { class: 'actions' },
        provBtn,
        iconButton('ic_history', 'История бесед', () => historyDialog()),
        iconButton('ic_checklist', 'Память помощника', () => memoryDialog()),
        iconButton('ic_plus', 'Новый чат', () => newChat()))),
    scroller,
    h('div', { class: 'comment-input ai-composer' }, input, sendBtn, stopBtn));
  const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(160, input.scrollHeight + 2)}px`; };
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); go(); } });
  const go = () => { const v = input.value; if (!v.trim() || state.running) return; input.value = ''; autosize(); send(v); };
  sendBtn.onclick = go;
  stopBtn.onclick = cancelTurn;

  const atBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  const scrollDown = () => { scroller.scrollTop = scroller.scrollHeight; };
  const els = [];
  const isLive = (i) => state.running && i === state.messages.length - 1 && state.messages[i].role === 'assistant';
  const hello = () => h('div', { class: 'ai-hello' }, h('div', { class: 'ai-gate-ic' }, icon('ic_ai', 'big')),
    h('div', { class: 'empty-title' }, `Привет${auth.profile?.login ? `, ${auth.profile.login}` : ''}!`),
    h('div', { class: 'muted' }, 'Я вижу ваши списки, историю и оценки в Anixart и помогу выбрать, что посмотреть. Могу сам менять закладки и оценки и собирать коллекции — просто попросите.'),
    h('div', { class: 'ai-suggest' }, SUGGESTIONS.map((s) => h('button', { type: 'button', class: 'chip', onclick: () => send(s) }, s))));
  const full = () => {
    list.replaceChildren(); els.length = 0;
    if (!state.messages.length) list.append(hello());
    state.messages.forEach((m, i) => { const el = renderMessage(m, isLive(i)); el.classList.add('static'); els[i] = el; list.append(el); });
    requestAnimationFrame(scrollDown);
  };
  const appendNew = () => {
    list.querySelector('.ai-hello')?.remove();
    for (let i = els.length; i < state.messages.length; i++) { els[i] = renderMessage(state.messages[i], isLive(i)); list.append(els[i]); }
  };
  const paint = (what) => {
    sendBtn.style.display = state.running ? 'none' : ''; stopBtn.style.display = state.running ? '' : 'none';
    sub.textContent = configLabel();
    provBtnLbl.textContent = getActiveProvider().name;
    if (what === 'reset') return full();
    if (what === 'auth' || what === 'provider') return;
    const stick = atBottom() || what === 'send';
    appendNew();
    const i = state.messages.length - 1; const m = state.messages[i];
    if (m && m.role === 'assistant' && els[i]?._bubble) {
      syncBubble(els[i]._bubble, m, isLive(i));
      if (!isLive(i)) addCards(els[i], m);
    }
    if (stick) requestAnimationFrame(scrollDown);
  };
  let raf = 0;
  let disposed = false;
  const onState = (what) => { if (disposed) return; if (what === 'update') { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => paint('update')); } else { cancelAnimationFrame(raf); paint(what); } };
  state.listeners.add(onState);
  paint('reset');
  if (!MOBILE) setTimeout(() => input.focus(), 50);
  let saved = { top: 0, bottom: true };
  scroller.addEventListener('scroll', () => { if (scroller.isConnected && scroller.clientHeight) saved = { top: scroller.scrollTop, bottom: atBottom() }; }, { passive: true });
  const restoreScrollPos = () => { if (saved.bottom) scrollDown(); else scroller.scrollTop = saved.top; };
  view.restoreScroll = () => { restoreScrollPos(); requestAnimationFrame(restoreScrollPos); };
  let roRaf = 0;
  const ro = new ResizeObserver(() => {
    if (roRaf || disposed) return;
    roRaf = requestAnimationFrame(() => {
      roRaf = 0;
      if (!disposed && scroller.isConnected && saved.bottom) scrollDown();
    });
  });
  ro.observe(list);
  list.addEventListener('load', () => { if (scroller.isConnected && saved.bottom) scrollDown(); }, true);
  view.dispose = () => {
    disposed = true;
    cancelAnimationFrame(raf);
    cancelAnimationFrame(roRaf);
    ro.disconnect();
    state.listeners.delete(onState);
  };
  return view;
}

registerScreen('tab:ai', (_p, ctx) => {
  const root = h('div', { class: 'ai-root' });
  let chat = null;
  let seq = 0;
  const show = async ({ quiet = false } = {}) => {
    const my = ++seq;
    chat?.dispose?.(); chat = null;
    if (!auth.loggedIn) {
      root.replaceChildren(gate('ic_ai', 'Сначала войдите в Anixart',
        'Помощник подбирает аниме по вашим спискам, истории просмотров и оценкам и может менять закладки — для этого нужен аккаунт Anixart.',
        [h('button', { type: 'button', class: 'btn btn-primary lg', onclick: () => navigate('auth') }, 'Войти в Anixart')]));
      return;
    }
    if (!quiet) root.replaceChildren(h('div', { class: 'empty load-reveal center-gate' }, h('div', { class: 'ai-typing' }, h('span'), h('span'), h('span')), h('div', { class: 'muted' }, 'Подключаем AI-помощника…')));
    const st = await post('/ai/status').catch((e) => ({ error: e.message }));
    await skeletonSettled(root);
    if (my !== seq) return;
    if (st.error || !st.available) {
      root.replaceChildren(gate('ic_error', 'Помощник недоступен', st.error ? `Не удалось связаться с сервером приложения: ${st.error}` : 'AI-модуль недоступен в этой сборке.', [h('button', { type: 'button', class: 'btn btn-tonal', onclick: show }, 'Повторить')]));
      return;
    }
    state.serverStatus = st;
    // Если выбран встроенный Gemini, а он не настроен, но пользователь уже добавил свой провайдер — переключаемся на него
    let active = getActiveProvider(st);
    if (active.type === 'gemini' && !st.geminiAvailable) {
      const custom = getCustomProviders();
      if (custom.length) {
        setActiveProvider(custom[0].id);
        active = getActiveProvider(st);
      } else {
        root.replaceChildren(setupProviderGate(st, show));
        return;
      }
    }
    if (active.type === 'claude') {
      if (!st.claudeAvailable) {
        root.replaceChildren(setupProviderGate(st, show));
        return;
      }
      if (!st.claude?.loggedIn) {
        root.replaceChildren(claudeGate(show));
        return;
      }
      state.authLabel = st.authStatus?.label || (st.claude.subscriptionType ? `Claude ${st.claude.subscriptionType[0].toUpperCase()}${st.claude.subscriptionType.slice(1)}` : 'Claude');
    }
    restore(); connect();
    chat = chatView();
    root.replaceChildren(chat);
  };
  show();
  const onProvChange = () => { if (root.isConnected) show({ quiet: true }); };
  window.addEventListener('ai-provider-changed', onProvChange);
  ctx.setOnShow(({ returning }) => {
    if (!returning) return;
    if (!chat) show({ quiet: true }); else if (state.needLogin) { state.needLogin = false; show(); } else chat.restoreScroll?.();
  });
  ctx.setDispose(() => { window.removeEventListener('ai-provider-changed', onProvChange); chat?.dispose?.(); });
  return root;
});

window.addEventListener('auth-changed', () => { stopRunning(); state.profileId = -1; state.chatId = null; });
