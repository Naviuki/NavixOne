// Управление AI-провайдерами (Google Gemini по умолчанию, Claude ACP на ПК и любые кастомные провайдеры)
// + клиентский движок для Android (работает через LocalServer /__relay без CORS и без отдельного Node-сервера).
import { prefs } from './store.js';
import { MOBILE } from './platform.js';
import { h, icon, dialog, toast, confirmDialog } from './ui.js';

export const GEMINI_MODELS = [
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', sub: 'По умолчанию · быстрый и умный' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', sub: 'Максимальная скорость ответа' },
];

export const PROVIDER_PRESETS = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    type: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash:free',
    hint: 'Агрегатор сотен моделей, есть бесплатные (:free)',
  },
  {
    id: 'groq',
    name: 'Groq',
    type: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    hint: 'Сверхбыстрый облачный инференс с бесплатным тарифом',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    type: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    hint: 'Официальный API DeepSeek',
  },
  {
    id: 'ollama',
    name: 'Ollama (локально)',
    type: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    hint: 'Локальные модели на вашем ПК (ключ не нужен)',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (локально)',
    type: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    model: 'local-model',
    hint: 'Локальный сервер LM Studio (ключ не нужен)',
  },
  {
    id: 'gemini-custom',
    name: 'Свой Google Gemini API',
    type: 'gemini-custom',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-4-hydrogen',
    hint: 'Прямой вызов Google AI Studio со своим ключом (удобно для Android)',
  },
  {
    id: 'openai-custom',
    name: 'Другой OpenAI-совместимый',
    type: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    hint: 'Любой провайдер с поддержкой /chat/completions',
  },
];

export function getCustomProviders() {
  const list = prefs.get('AI_CUSTOM_PROVIDERS');
  return Array.isArray(list) ? list.filter((p) => p && p.id && p.baseUrl) : [];
}

export function saveCustomProviders(list) {
  prefs.set('AI_CUSTOM_PROVIDERS', list);
  window.dispatchEvent(new CustomEvent('ai-provider-changed'));
}

export function getActiveProviderId() {
  const saved = prefs.get('AI_PROVIDER_ID') || 'gemini';
  if (saved === 'gemini') return 'gemini';
  if (saved === 'claude' && !MOBILE) return 'claude';
  if (getCustomProviders().some((p) => p.id === saved)) return saved;
  return 'gemini';
}

export function setActiveProviderId(id) {
  prefs.set('AI_PROVIDER_ID', id);
  window.dispatchEvent(new CustomEvent('ai-provider-changed'));
}

export function getGeminiModel() {
  const m = prefs.get('AI_GEMINI_MODEL');
  return GEMINI_MODELS.some((x) => x.id === m) ? m : GEMINI_MODELS[0].id;
}

export function setGeminiModel(model) {
  prefs.set('AI_GEMINI_MODEL', model);
  window.dispatchEvent(new CustomEvent('ai-provider-changed'));
}

export function getActiveProvider() {
  const id = getActiveProviderId();
  if (id === 'gemini') {
    const model = getGeminiModel();
    const gm = GEMINI_MODELS.find((x) => x.id === model) || GEMINI_MODELS[0];
    return { id: 'gemini', type: 'gemini', name: 'Google Gemini', model, sub: `${gm.label} · бесплатно по умолчанию` };
  }
  if (id === 'claude') {
    return { id: 'claude', type: 'claude', name: 'Claude', model: prefs.get('AI_MODEL') || 'sonnet', sub: 'Claude Code (ПК)' };
  }
  const custom = getCustomProviders().find((p) => p.id === id);
  if (custom) {
    return { ...custom, sub: `${custom.model || 'модель'} · ${custom.type === 'gemini-custom' ? 'Gemini API' : 'OpenAI API'}` };
  }
  return { id: 'gemini', type: 'gemini', name: 'Google Gemini', model: getGeminiModel(), sub: 'По умолчанию' };
}

export function listAllProviders({ claudeAvailable = false } = {}) {
  const list = [
    {
      id: 'gemini',
      type: 'gemini',
      name: 'Google Gemini (по умолчанию)',
      sub: `${(GEMINI_MODELS.find((x) => x.id === getGeminiModel()) || GEMINI_MODELS[0]).label} · встроенный бесплатный`,
    },
  ];
  if (!MOBILE && claudeAvailable) {
    list.push({
      id: 'claude',
      type: 'claude',
      name: 'Claude (локальный агент)',
      sub: 'Подписка Claude Code на ПК',
    });
  }
  for (const p of getCustomProviders()) {
    list.push({
      ...p,
      sub: `${p.model || '—'} · ${p.baseUrl.replace(/^https?:\/\//, '').split('/')[0]}`,
    });
  }
  return list;
}

export function providerPayload(p = getActiveProvider()) {
  if (p.type === 'gemini') return { id: 'gemini', type: 'gemini', model: getGeminiModel() };
  if (p.type === 'claude') return { id: 'claude', type: 'claude' };
  return {
    id: p.id,
    type: p.type || 'openai',
    name: p.name,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey || '',
    model: p.model || '',
    supportsTools: p.supportsTools !== false,
  };
}

// Диалог добавления / редактирования кастомного AI-провайдера с тестом подключения и загрузкой списка моделей
export function customProviderDialog(existing = null, { onSaved } = {}) {
  const draft = existing ? { ...existing } : {
    id: `custom_${Date.now().toString(36)}`,
    name: '',
    type: 'openai',
    baseUrl: '',
    apiKey: '',
    model: '',
    supportsTools: true,
  };

  const nameIn = h('input', { type: 'text', placeholder: 'Например: OpenRouter или мой Ollama', value: draft.name });
  const typeSel = h('select', null,
    h('option', { value: 'openai', selected: draft.type !== 'gemini-custom' }, 'OpenAI-совместимый (/chat/completions)'),
    h('option', { value: 'gemini-custom', selected: draft.type === 'gemini-custom' }, 'Google Gemini API (свой ключ)'),
  );
  const urlIn = h('input', { type: 'url', placeholder: 'https://openrouter.ai/api/v1', value: draft.baseUrl });
  const keyIn = h('input', { type: 'password', placeholder: 'Необязательно для локальных серверов', value: draft.apiKey || '' });
  const modelIn = h('input', { type: 'text', placeholder: 'Название модели (например: llama-3.3-70b-versatile)', value: draft.model || '' });
  const toolsCb = h('input', { type: 'checkbox' });
  toolsCb.checked = draft.supportsTools !== false;

  const modelsWrap = h('div', { class: 'chips', style: 'margin-top:6px;display:none' });
  const statusEl = h('div', { class: 'sub', style: 'margin-top:8px;min-height:18px' });

  const presetsRow = !existing ? h('div', { class: 'chips', style: 'margin-bottom:12px' },
    ...PROVIDER_PRESETS.map((pr) => h('button', {
      type: 'button',
      class: 'chip',
      title: pr.hint,
      onclick: () => {
        nameIn.value = pr.name;
        typeSel.value = pr.type;
        urlIn.value = pr.baseUrl;
        modelIn.value = pr.model;
        statusEl.textContent = pr.hint;
      },
    }, pr.name))) : null;

  const readForm = () => ({
    id: draft.id,
    name: nameIn.value.trim() || 'Мой провайдер',
    type: typeSel.value,
    baseUrl: urlIn.value.trim().replace(/\/+$/, ''),
    apiKey: keyIn.value.trim(),
    model: modelIn.value.trim(),
    supportsTools: toolsCb.checked,
  });

  const loadModelsBtn = h('button', {
    type: 'button',
    class: 'btn tonal',
    onclick: async () => {
      const cfg = readForm();
      if (!cfg.baseUrl) { toast('Укажите адрес API (Base URL)', { err: true }); return; }
      loadModelsBtn.disabled = true;
      statusEl.textContent = 'Загружаем список моделей…';
      try {
        const r = await fetch('/ai/models', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: cfg }),
        }).then((res) => res.json());
        if (r.error) throw new Error(r.error);
        const list = (r.models || []).slice(0, 24);
        if (!list.length) {
          statusEl.textContent = 'Сервер не вернул список моделей — введите название вручную.';
        } else {
          modelsWrap.replaceChildren(...list.map((m) => h('button', {
            type: 'button',
            class: `chip${modelIn.value.trim() === m ? ' active' : ''}`,
            onclick: () => {
              modelIn.value = m;
              modelsWrap.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c.textContent === m));
            },
          }, m)));
          modelsWrap.style.display = '';
          statusEl.textContent = `Найдено моделей: ${r.models.length}${r.models.length > 24 ? ' (показаны первые 24)' : ''}`;
        }
      } catch (e) {
        statusEl.textContent = `Ошибка: ${e.message}`;
      } finally {
        loadModelsBtn.disabled = false;
      }
    },
  }, 'Загрузить модели');

  const testBtn = h('button', {
    type: 'button',
    class: 'btn tonal',
    onclick: async () => {
      const cfg = readForm();
      if (!cfg.baseUrl || !cfg.model) { toast('Заполните адрес API и модель', { err: true }); return; }
      testBtn.disabled = true;
      statusEl.textContent = 'Проверяем подключение…';
      try {
        const r = await fetch('/ai/test-provider', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: cfg }),
        }).then((res) => res.json());
        if (r.error) throw new Error(r.error);
        statusEl.textContent = `Подключение работает${r.reply ? `: «${String(r.reply).slice(0, 60)}»` : '!'}`;
        toast('Провайдер ответил успешно', { ok: true });
      } catch (e) {
        statusEl.textContent = `Ошибка проверки: ${e.message}`;
      } finally {
        testBtn.disabled = false;
      }
    },
  }, 'Проверить');

  const field = (label, el) => h('div', { class: 'ai-field' }, h('label', null, label), el);

  const actions = [];
  if (existing) {
    actions.push({
      label: 'Удалить',
      onClick: async () => {
        if (!(await confirmDialog('Удалить провайдера?', `«${existing.name}» будет удалён из списка.`, 'Удалить'))) return true;
        const next = getCustomProviders().filter((p) => p.id !== existing.id);
        saveCustomProviders(next);
        if (prefs.get('AI_PROVIDER_ID') === existing.id) setActiveProviderId('gemini');
        onSaved?.(null);
        toast('Провайдер удалён');
        return false;
      },
    });
  }
  actions.push({ label: 'Отмена' });
  actions.push({
    label: 'Сохранить',
    primary: true,
    onClick: () => {
      const cfg = readForm();
      if (!/^https?:\/\/[^/\s]+/i.test(cfg.baseUrl)) {
        toast('Укажите корректный URL (http:// или https://)', { err: true });
        return true;
      }
      if (!cfg.model) {
        toast('Укажите название модели', { err: true });
        return true;
      }
      const list = getCustomProviders();
      const idx = list.findIndex((p) => p.id === cfg.id);
      if (idx >= 0) list[idx] = cfg; else list.push(cfg);
      saveCustomProviders(list);
      setActiveProviderId(cfg.id);
      onSaved?.(cfg);
      toast(`Провайдер «${cfg.name}» сохранён`, { ok: true });
      return false;
    },
  });

  dialog({
    title: existing ? 'Редактировать провайдера' : 'Добавить AI-провайдера',
    cls: 'wide scroll-body',
    content: h('div', { class: 'ai-provider-form' },
      presetsRow ? h('div', { class: 'sub', style: 'margin-bottom:6px' }, 'Быстрый выбор пресета:') : null,
      presetsRow,
      field('Название', nameIn),
      field('Формат API', typeSel),
      field('Base URL', urlIn),
      field('API-ключ', keyIn),
      field('Модель', modelIn),
      modelsWrap,
      h('label', { class: 'menu-item', style: 'padding-left:0;padding-right:0' },
        icon('ic_tune_variant'),
        h('div', { class: 'grow' },
          h('div', null, 'Инструменты Anixart (поиск, закладки, рекомендации)'),
          h('div', { class: 'sub' }, 'Отключите, если выбранная модель не поддерживает tool calling')),
        h('span', { class: 'switch' }, toolsCb, h('span'))),
      h('div', { class: 'row', style: 'gap:8px;margin-top:8px;flex-wrap:wrap' }, loadModelsBtn, testBtn),
      statusEl),
    actions,
  });
}

// ==================== Клиентский движок AI для Android ====================
// На ПК и в вебе запросы обслуживает server/ai.js (с серверным GEMINI_API_KEY для Google Gemini по умолчанию).
// На Android приложение работает автономно без внешнего Node-сервера, поэтому android/web/shim.js
// перенаправляет /ai/* сюда, а сетевые запросы уходят через LocalServer /__relay (без CORS).

const ANDROID_MEM_KEY = 'anixart.ai.memory.v1';

function loadAndroidMem() {
  try {
    const raw = JSON.parse(localStorage.getItem(ANDROID_MEM_KEY) || 'null');
    if (raw && typeof raw === 'object') return raw;
  } catch { /* ignore */ }
  return { profile: '', taste: '', episodes: [] };
}

function saveAndroidMem(m) {
  try { localStorage.setItem(ANDROID_MEM_KEY, JSON.stringify(m)); } catch { /* ignore */ }
}

export function createAndroidAiEngine(relayFetch) {
  const sessions = new Map(); // id -> { history: [], systemPrompt, tools, provider, abort: null }
  const toolWaiters = new Map();
  const listeners = new Set();

  const emit = (ev) => {
    for (const fn of listeners) {
      try { fn(ev); } catch { /* ignore */ }
    }
  };

  function memoryContext() {
    const m = loadAndroidMem();
    const parts = [];
    if (m.profile) parts.push(`О пользователе:\n${m.profile}`);
    if (m.taste) parts.push(`Вкусы и предпочтения:\n${m.taste}`);
    if (m.episodes?.length) {
      parts.push(`Заметки прошлых бесед:\n${m.episodes.slice(-15).map((e) => `- ${e.date || ''}: ${e.note}`).join('\n')}`);
    }
    return parts.join('\n\n');
  }

  function callLocalMemoryTool(name, args) {
    const m = loadAndroidMem();
    if (name === 'memory_save') {
      const k = args.section === 'taste' ? 'taste' : 'profile';
      m[k] = String(args.text || '').trim().slice(0, 4000);
      saveAndroidMem(m);
      emit({ type: 'memory' });
      return { ok: true };
    }
    if (name === 'memory_note') {
      const note = String(args.note || '').trim().slice(0, 400);
      if (note) {
        m.episodes = [...(m.episodes || []).slice(-29), { id: Date.now().toString(36), date: new Date().toISOString().slice(0, 10), note }];
        saveAndroidMem(m);
        emit({ type: 'memory' });
      }
      return { ok: true };
    }
    return null;
  }

  const MEMORY_TOOLS = [
    {
      name: 'memory_save',
      description: 'Сохранить факты о пользователе (section: "profile" или "taste") в долгую память помощника.',
      inputSchema: {
        type: 'object',
        properties: {
          section: { type: 'string', enum: ['profile', 'taste'] },
          text: { type: 'string' },
        },
        required: ['section', 'text'],
      },
    },
    {
      name: 'memory_note',
      description: 'Записать короткую заметку о том, что обсуждали с пользователем.',
      inputSchema: {
        type: 'object',
        properties: { note: { type: 'string' } },
        required: ['note'],
      },
    },
  ];

  function callClientTool(name, args) {
    const memRes = callLocalMemoryTool(name, args);
    if (memRes) return Promise.resolve(memRes);
    const id = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { toolWaiters.delete(id); resolve({ error: 'Таймаут инструмента' }); }, 25000);
      toolWaiters.set(id, { resolve: (res) => { clearTimeout(timer); resolve(res); } });
      emit({ type: 'tool', id, name, args });
    });
  }

  async function runOpenAiTurn(sess, provider, signal) {
    const baseUrl = String(provider.baseUrl || '').replace(/\/+$/, '');
    const allTools = provider.supportsTools !== false ? [...(sess.tools || []), ...MEMORY_TOOLS] : [];
    const oaiTools = allTools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description || '', parameters: t.inputSchema || { type: 'object', properties: {} } },
    }));

    const headers = { 'content-type': 'application/json' };
    if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`;

    let useTools = oaiTools.length > 0;
    for (let step = 0; step < 8; step++) {
      if (signal.aborted) break;
      const body = {
        model: provider.model,
        messages: sess.history,
        stream: false,
      };
      if (useTools) body.tools = oaiTools;

      const res = await relayFetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      const txt = await res.text();
      if (!res.ok) {
        if (useTools && /tool|function/i.test(txt)) {
          useTools = false;
          continue;
        }
        throw new Error(`HTTP ${res.status}: ${txt.slice(0, 240)}`);
      }
      const data = JSON.parse(txt);
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('Пустой ответ модели');
      sess.history.push(msg);

      if (msg.content) {
        emit({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.content } } });
      }
      const calls = msg.tool_calls || [];
      if (!calls.length) break;

      for (const tc of calls) {
        if (signal.aborted) break;
        const name = tc.function?.name;
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { args = {}; }
        const callId = tc.id || `call_${Date.now()}`;
        emit({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: callId, title: name, status: 'in_progress' } });
        const result = await callClientTool(name, args);
        emit({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: callId, status: result?.error ? 'failed' : 'completed' } });
        let serialized = '';
        try {
          const seen = new WeakSet();
          serialized = JSON.stringify(result, (_k, v) => {
            if (v && typeof v === 'object') {
              if (seen.has(v)) return '[Circular]';
              seen.add(v);
            }
            return v;
          });
        } catch { serialized = String(result ?? ''); }
        sess.history.push({ role: 'tool', tool_call_id: callId, content: serialized.slice(0, 14000) });
      }
    }
  }

  async function runGeminiCustomTurn(sess, provider, signal) {
    const baseUrl = String(provider.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const model = provider.model || 'gemini-4-hydrogen';
    const apiKey = provider.apiKey || '';
    if (!apiKey) throw new Error('Для прямого вызова Google Gemini на Android укажите API-ключ в настройках провайдера');

    const allTools = provider.supportsTools !== false ? [...(sess.tools || []), ...MEMORY_TOOLS] : [];
    const decls = allTools.map((t) => ({
      name: t.name,
      description: t.description || '',
      parameters: t.inputSchema || { type: 'object', properties: {} },
    }));

    const sysMsg = sess.history.find((m) => m.role === 'system')?.content || '';
    for (let step = 0; step < 8; step++) {
      if (signal.aborted) break;
      const body = {
        contents: sess.geminiContents,
        systemInstruction: sysMsg ? { parts: [{ text: sysMsg }] } : undefined,
        tools: decls.length ? [{ functionDeclarations: decls }] : undefined,
      };
      const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await relayFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const txt = await res.text();
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${txt.slice(0, 240)}`);
      const data = JSON.parse(txt);
      const content = data.candidates?.[0]?.content;
      if (!content?.parts?.length) throw new Error('Пустой ответ Gemini');
      sess.geminiContents.push(content);

      const fnCalls = [];
      for (const part of content.parts) {
        if (part.text) {
          emit({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part.text } } });
        }
        if (part.functionCall) fnCalls.push(part.functionCall);
      }
      if (!fnCalls.length) break;

      const respParts = [];
      for (const fc of fnCalls) {
        if (signal.aborted) break;
        const callId = `gc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        emit({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: callId, title: fc.name, status: 'in_progress' } });
        const result = await callClientTool(fc.name, fc.args || {});
        emit({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: callId, status: result?.error ? 'failed' : 'completed' } });
        respParts.push({ functionResponse: { name: fc.name, response: typeof result === 'object' && result !== null ? result : { result } } });
      }
      sess.geminiContents.push({ role: 'user', parts: respParts });
    }
  }

  async function handle(pathname, method, body) {
    if (pathname === '/ai/status') {
      const custom = getCustomProviders();
      return {
        available: true,
        geminiAvailable: false, // на Android без облачного сервера нужен свой провайдер или ключ
        androidLocal: true,
        claudeAvailable: false,
        customCount: custom.length,
        loggedIn: true,
      };
    }
    if (pathname === '/ai/memory') {
      if (method === 'GET') {
        const m = loadAndroidMem();
        return {
          files: { 'profile.md': m.profile || '', 'taste.md': m.taste || '' },
          episodes: m.episodes || [],
          pending: [],
        };
      }
      if (method === 'DELETE') {
        saveAndroidMem({ profile: '', taste: '', episodes: [] });
        emit({ type: 'memory' });
        return { ok: true };
      }
    }
    if (pathname === '/ai/memory/file' && method === 'PUT') {
      const m = loadAndroidMem();
      if (body.name === 'taste.md') m.taste = String(body.text || '');
      else m.profile = String(body.text || '');
      saveAndroidMem(m);
      emit({ type: 'memory' });
      return { ok: true };
    }
    if (pathname.startsWith('/ai/memory/episode/') && method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/ai/memory/episode/'.length));
      const m = loadAndroidMem();
      m.episodes = (m.episodes || []).filter((e) => e.id !== id);
      saveAndroidMem(m);
      emit({ type: 'memory' });
      return { ok: true };
    }
    if (pathname === '/ai/session' && method === 'POST') {
      const id = `and_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const mem = memoryContext();
      const sys = [body.systemPrompt || '', mem ? `\n\nПамять о пользователе:\n${mem}` : ''].filter(Boolean).join('');
      sessions.set(id, {
        id,
        tools: body.tools || [],
        provider: body.provider || providerPayload(),
        history: sys ? [{ role: 'system', content: sys }] : [],
        geminiContents: [],
        abort: null,
      });
      return { sessionId: id };
    }
    if (pathname === '/ai/tool-result' && method === 'POST') {
      const w = toolWaiters.get(body.id);
      if (w) { toolWaiters.delete(body.id); w.resolve(body.result); }
      return { ok: true };
    }
    if (pathname === '/ai/cancel' && method === 'POST') {
      const s = sessions.get(body.sessionId);
      if (s?.abort) s.abort.abort();
      return { ok: true };
    }
    if (pathname === '/ai/prompt' && method === 'POST') {
      const s = sessions.get(body.sessionId);
      if (!s) return { error: 'Сессия не найдена' };
      const provider = body.provider || s.provider || providerPayload();
      if (provider.type === 'gemini') {
        return { error: 'На Android выберите или добавьте AI-провайдера (например, OpenRouter, Groq или свой Google Gemini API) в настройках AI.' };
      }
      const ctrl = new AbortController();
      s.abort = ctrl;
      const text = String(body.text || '');
      s.history.push({ role: 'user', content: text });
      s.geminiContents.push({ role: 'user', parts: [{ text }] });
      try {
        if (provider.type === 'gemini-custom') await runGeminiCustomTurn(s, provider, ctrl.signal);
        else await runOpenAiTurn(s, provider, ctrl.signal);
        emit({ type: 'done', sessionId: s.id });
        return { ok: true };
      } catch (e) {
        if (!ctrl.signal.aborted) emit({ type: 'error', message: e.message || String(e) });
        return { error: e.message || String(e) };
      } finally {
        s.abort = null;
      }
    }
    if (pathname === '/ai/models' && method === 'POST') {
      const p = body.provider || {};
      const base = String(p.baseUrl || '').replace(/\/+$/, '');
      if (p.type === 'gemini-custom') {
        const res = await relayFetch(`${base}/models?key=${encodeURIComponent(p.apiKey || '')}`);
        const d = await res.json();
        if (!res.ok) return { error: d.error?.message || `HTTP ${res.status}` };
        const models = (d.models || []).map((m) => String(m.name || '').replace(/^models\//, '')).filter((m) => /gemini/i.test(m));
        return { models };
      }
      const headers = p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {};
      const res = await relayFetch(`${base}/models`, { headers });
      const d = await res.json();
      if (!res.ok) return { error: d.error?.message || `HTTP ${res.status}` };
      const models = (d.data || d.models || []).map((m) => m.id || m.name).filter(Boolean);
      return { models };
    }
    if (pathname === '/ai/test-provider' && method === 'POST') {
      const p = body.provider || {};
      const base = String(p.baseUrl || '').replace(/\/+$/, '');
      if (p.type === 'gemini-custom') {
        const url = `${base}/models/${encodeURIComponent(p.model || 'gemini-4-hydrogen')}:generateContent?key=${encodeURIComponent(p.apiKey || '')}`;
        const res = await relayFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Ответь одним словом: ОК' }] }] }),
        });
        const d = await res.json();
        if (!res.ok) return { error: d.error?.message || `HTTP ${res.status}` };
        return { ok: true, reply: d.candidates?.[0]?.content?.parts?.[0]?.text || 'OK' };
      }
      const headers = { 'content-type': 'application/json' };
      if (p.apiKey) headers.authorization = `Bearer ${p.apiKey}`;
      const res = await relayFetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: p.model, messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 16 }),
      });
      const d = await res.json();
      if (!res.ok) return { error: d.error?.message || `HTTP ${res.status}` };
      return { ok: true, reply: d.choices?.[0]?.message?.content || 'OK' };
    }
    return { error: 'Неизвестный маршрут AI' };
  }

  return {
    handle,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
