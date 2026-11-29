// Вкладка «AI»: мультипровайдерный помощник (Google Gemini по умолчанию,
// любые кастомные OpenAI-совместимые / Gemini провайдеры и Claude на ПК).
import { h, icon, iconButton, img, dialog, confirmDialog, sheet, toast, timeAgo, skeletonSettled } from '../ui.js';
import { auth, A } from '../api.js';
import { registerScreen, navigate } from '../router.js';
import { openRelease, gradeText } from './common.js';
import { toolSpecs, runTool, describeTool, releaseCache } from '../ai-tools.js';
import { prefs } from '../store.js';
import { ANDROID } from '../platform.js';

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

// Пресеты для быстрого добавления кастомного провайдера
export const AI_PROVIDER_PRESETS = [
  { id: 'openrouter', name: 'OpenRouter', type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.5-flash', keyHint: 'sk-or-v1-…' },
  { id: 'groq', name: 'Groq', type: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', keyHint: 'gsk_…' },
  { id: 'deepseek', name: 'DeepSeek', type: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', keyHint: 'sk-…' },
  { id: 'ollama', name: 'Ollama (локально)', type: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', keyHint: 'не нужен' },
  { id: 'lmstudio', name: 'LM Studio (локально)', type: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model', keyHint: 'не нужен' },
  { id: 'gemini-custom', name: 'Свой Gemini API', type: 'gemini-custom', baseUrl: '', model: 'gemini-4-hydrogen', keyHint: 'AIza…' },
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
    available: status ? !!status.geminiAvailable : !ANDROID,
  });
  for (const cp of getCustomProviders()) {
    list.push({
      ...cp,
      builtin: false,
      available: true,
      sub: [cp.model || 'модель не задана', cp.type === 'gemini-custom' ? 'Gemini API' : hostOf(cp.baseUrl)].filter(Boolean).join(' · '),
    });
  }
  if (!ANDROID && (!status || status.claudeAvailable !== false)) {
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

// ---------- диалог управления кастомными провайдерами ----------
function providerEditorDialog(existing, onSaved) {
  const isEdit = !!existing;
  const draft = existing
    ? { ...existing }
    : { id: `cp-${Date.now().toString(36)}`, name: '', type: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKey: '', model: '' };

  const nameIn = h('input', { class: 'input', type: 'text', placeholder: 'Например: OpenRouter или мой Ollama', value: draft.name });
  const typeSel = h('select', { class: 'input' },
    h('option', { value: 'openai', selected: draft.type !== 'gemini-custom' }, 'OpenAI-совместимый API (OpenRouter, Groq, DeepSeek, Ollama, LM Studio…)'),
    h('option', { value: 'gemini-custom', selected: draft.type === 'gemini-custom' }, 'Google Gemini API (со своим ключом / прокси)'));
  const urlIn = h('input', { class: 'input', type: 'url', placeholder: 'https://api.openai.com/v1', value: draft.baseUrl || '' });
  const keyIn = h('input', { class: 'input', type: 'password', placeholder: 'API-ключ (для локального Ollama можно оставить пустым)', value: draft.apiKey || '', autocomplete: 'off' });
  const modelIn = h('input', { class: 'input', type: 'text', placeholder: 'Название модели (например: gpt-4o-mini, deepseek-chat)', value: draft.model || '' });
  const statusEl = h('div', { class: 'muted', style: { fontSize: '12px', minHeight: '16px' } });
  const urlWrap = h('div', { class: 'ai-prov-field' }, h('label', null, 'Адрес API (Base URL)'), urlIn);

  const syncTypeUi = () => {
    const isGem = typeSel.value === 'gemini-custom';
    urlIn.placeholder = isGem ? 'Оставьте пустым для стандартного Gemini API или укажите прокси URL' : 'https://openrouter.ai/api/v1';
    modelIn.placeholder = isGem ? 'gemini-4-hydrogen или gemini-3.1-flash-lite' : 'Название модели (например: deepseek-chat)';
  };
  typeSel.onchange = syncTypeUi;
  syncTypeUi();

  const presetsRow = !isEdit ? h('div', { class: 'ai-prov-presets' },
    ...AI_PROVIDER_PRESETS.map((pr) => h('button', {
      type: 'button',
      class: 'chip',
      onclick: () => {
        nameIn.value = pr.name;
        typeSel.value = pr.type;
        urlIn.value = pr.baseUrl;
        modelIn.value = pr.model;
        keyIn.placeholder = pr.keyHint ? `API-ключ (${pr.keyHint})` : 'API-ключ';
        syncTypeUi();
      },
    }, pr.name))) : null;

  const currentPayload = () => ({
    id: draft.id,
    name: nameIn.value.trim(),
    type: typeSel.value === 'gemini-custom' ? 'gemini-custom' : 'openai',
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
        if (!list.length) { statusEl.textContent = 'Список моделей пуст — введите модель вручную.'; return; }
        statusEl.textContent = `Найдено моделей: ${list.length}`;
        sheet('Выберите модель', list.slice(0, 60).map((m) => ({
          label: m,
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
      if (p.type === 'openai' && !p.baseUrl) { statusEl.textContent = 'Укажите Base URL'; return; }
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
    h('div', { class: 'ai-prov-field' }, h('label', null, 'Формат API'), typeSel),
    urlWrap,
    h('div', { class: 'ai-prov-field' }, h('label', null, 'API-ключ'), keyIn),
    h('div', { class: 'ai-prov-field' },
      h('div', { class: 'row', style: { alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' } },
        h('label', { style: { margin: 0 } }, 'Модель'),
        fetchModelsBtn),
      modelIn),
    h('div', { class: 'row', style: { alignItems: 'center', gap: '10px', marginTop: '4px' } }, testBtn, statusEl));

  dialog({
    title: isEdit ? 'Редактировать провайдера' : 'Добавить AI-провайдера',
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
          if (p.type === 'openai' && !p.baseUrl) { toast('Укажите адрес API (Base URL)'); return true; }
          if (p.baseUrl && !/^https?:\/\//i.test(p.baseUrl)) { toast('URL должен начинаться с http:// или https://'); return true; }
          if (!p.model) { toast('Укажите название модели'); return true; }
          const list = getCustomProviders();
          const idx = list.findIndex((x) => x.id === p.id);
          if (idx >= 0) list[idx] = p; else list.push(p);
          saveCustomProviders(list);
          setActiveProvider(p.id);
          toast(`Провайдер «${p.name}» сохранён`, { ok: true });
          onSaved?.(p);
          return false;
        },
      },
    ],
  });
}

export function providersDialog(onChanged) {
  const box = h('div', { class: 'ai-prov-list' });
  const paint = () => {
    const activeId = getActiveProvider().id;
    const all = getProviders();
    box.replaceChildren(
      h('p', { class: 'muted', style: { margin: '0 0 10px', fontSize: '13px' } },
        'Выберите активного провайдера для AI-помощника или добавьте любой OpenAI-совместимый / Gemini API (OpenRouter, Groq, DeepSeek, Ollama, LM Studio и др.).'),
      ...all.map((p) => {
        const isAct = p.id === activeId;
        return h('div', {
          class: `ai-prov-row ${isAct ? 'active' : ''}`,
          onclick: () => { setActiveProvider(p.id); paint(); onChanged?.(p); },
        },
        icon(isAct ? 'ic_check' : 'ic_ai', 'sm'),
        h('div', { class: 'grow' },
          h('div', { class: 'ai-prov-name' }, p.name, !p.builtin ? h('span', { class: 'ai-prov-tag' }, p.type === 'gemini-custom' ? 'Gemini' : 'OpenAI') : null),
          h('div', { class: 'muted', style: { fontSize: '12px' } }, p.sub)),
        !p.builtin ? h('div', { class: 'row', style: { gap: '2px' } },
          iconButton('ic_edit_outline', 'Редактировать', (e) => { e.stopPropagation(); providerEditorDialog(p, () => { paint(); onChanged?.(); }); }, 'sm'),
          iconButton('ic_trash_outline', 'Удалить', async (e) => {
            e.stopPropagation();
            if (!(await confirmDialog('Удалить провайдера', `Удалить «${p.name}»?`, 'Удалить'))) return;
            const next = getCustomProviders().filter((x) => x.id !== p.id);
            saveCustomProviders(next);
            if (prefs.get('AI_PROVIDER_ID') === p.id) setActiveProvider('gemini');
            paint();
            onChanged?.();
          }, 'sm')) : null);
      }));
  };
  paint();
  return dialog({
    title: 'Провайдеры AI',
    content: box,
    cls: 'wide',
    actions: [
      { label: 'Добавить провайдера', onClick: () => { providerEditorDialog(null, () => { paint(); onChanged?.(); }); return true; } },
      { label: 'Готово', primary: true },
    ],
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
      label: 'Управление провайдерами…',
      sub: 'Добавить OpenRouter, Groq, Ollama, свой Gemini API и др.',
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
  const custom = getCustomProviders();
  const btns = [
    h('button', { class: 'btn btn-primary lg', onclick: () => providerEditorDialog(null, () => onReady()) }, 'Добавить AI-провайдера'),
  ];
  if (custom.length) {
    btns.push(h('button', { class: 'btn btn-tonal', onclick: () => { setActiveProvider(custom[0].id); onReady(); } }, `Использовать «${custom[0].name}»`));
  }
  if (st && st.claudeAvailable) {
    btns.push(h('button', { class: 'btn btn-text', onclick: () => { setActiveProvider('claude'); onReady(); } }, 'Использовать Claude'));
  }
  const msg = ANDROID
    ? 'В автономном Android-приложении подключите своего провайдера — например бесплатный ключ Google Gemini API, OpenRouter, Groq, DeepSeek или локальный сервер.'
    : 'На сервере не задан встроенный ключ Google Gemini.\nДобавьте любого своего провайдера (OpenRouter, Groq, DeepSeek, Ollama, LM Studio или свой Gemini API) — или переключитесь на Claude.';
  return h('div', null, gate('ic_ai', 'Настройте AI-помощника', msg, btns));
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
  const sendBtn = h('button', { class: 'icon-btn ai-send', title: 'Отправить', 'aria-label': 'Отправить' }, icon('ic_send'));
  const stopBtn = h('button', { class: 'icon-btn ai-send', title: 'Остановить', 'aria-label': 'Остановить' }, icon('ic_close'));
  const sub = h('div', { class: 'muted ai-sub' }, configLabel());
  const provBtnLbl = h('span', { class: 'ellipsis' }, getActiveProvider().name);
  const provBtn = h('button', {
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
    h('div', { class: 'ai-suggest' }, SUGGESTIONS.map((s) => h('button', { class: 'chip', onclick: () => send(s) }, s))));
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
  if (!ANDROID) setTimeout(() => input.focus(), 50);
  let saved = { top: 0, bottom: true };
  scroller.addEventListener('scroll', () => { if (scroller.isConnected && scroller.clientHeight) saved = { top: scroller.scrollTop, bottom: atBottom() }; }, { passive: true });
  const restoreScrollPos = () => { if (saved.bottom) scrollDown(); else scroller.scrollTop = saved.top; };
  view.restoreScroll = () => { restoreScrollPos(); requestAnimationFrame(restoreScrollPos); };
  new ResizeObserver(() => { if (scroller.isConnected && saved.bottom) scrollDown(); }).observe(list);
  list.addEventListener('load', () => { if (scroller.isConnected && saved.bottom) scrollDown(); }, true);
  view.dispose = () => { disposed = true; state.listeners.delete(onState); };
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
        [h('button', { class: 'btn btn-primary lg', onclick: () => navigate('auth') }, 'Войти в Anixart')]));
      return;
    }
    if (!quiet) root.replaceChildren(h('div', { class: 'empty load-reveal center-gate' }, h('div', { class: 'ai-typing' }, h('span'), h('span'), h('span')), h('div', { class: 'muted' }, 'Подключаем AI-помощника…')));
    const st = await post('/ai/status').catch((e) => ({ error: e.message }));
    await skeletonSettled(root);
    if (my !== seq) return;
    if (st.error || !st.available) {
      root.replaceChildren(gate('ic_error', 'Помощник недоступен', st.error ? `Не удалось связаться с сервером приложения: ${st.error}` : 'AI-модуль недоступен в этой сборке.', [h('button', { class: 'btn btn-tonal', onclick: show }, 'Повторить')]));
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
