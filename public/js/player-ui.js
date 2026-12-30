// Полная кастомизация интерфейса видеоплеера + пресеты, сохранённые шаблоны и экспорт/импорт для всех платформ.
// Настройки хранятся в prefs ('PLAYER_UI_CONFIG', 'PLAYER_UI_TEMPLATES') и применяются к плееру мгновенно.
import { prefs } from './store.js';
import { MOBILE, touch } from './platform.js';

export const PLAYER_UI_SCALE_MIN = 75;
export const PLAYER_UI_SCALE_MAX = 135;
export const PLAYER_UI_SCALE_STEP = 5;
export const PLAYER_TEMPLATES_MAX = 24;
export const PLAYER_UI_DEFAULTS_VER = 3;

export const PLAYER_HIDE_DELAYS = [
  [1500, '1,5 сек'],
  [2500, '2,5 сек'],
  [3500, '3,5 сек'],
  [5000, '5 сек'],
  [0, 'Не скрывать'],
];

export const PLAYER_CENTER_MODES = [
  ['pause-only', 'Только на паузе (ПК)'],
  ['play', 'Пауза по центру'],
  ['transport', 'Серии и пауза (YouTube)'],
  ['seek', '±10с и пауза'],
  ['full', 'Полный блок (серии · ±10с · пауза)'],
  ['off', 'Скрыть'],
];

export const PLAYER_BOTTOM_LAYOUTS = [
  ['classic', 'Классический (ПК)'],
  ['youtube', 'Как в YouTube'],
  ['mobile', 'Мобильный (свободный низ)'],
  ['centered', 'Управление по центру'],
  ['minimal', 'Минимализм'],
];

export const PLAYER_TOP_STYLES = [
  ['full', 'Полная шапка'],
  ['compact', 'Компактная'],
  ['minimal', 'Минимальная'],
];

export const PLAYER_CHIPS_POSITIONS = [
  ['top-center', 'По центру шапки'],
  ['top-row', 'Отдельной строкой сверху'],
  ['bottom', 'В нижней панели'],
  ['menu', 'В меню настроек'],
];

export const PLAYER_SEEK_POSITIONS = [
  ['above', 'Над кнопками'],
  ['bottom', 'У нижнего края'],
  ['inline', 'В одну строку с кнопками'],
];

export const PLAYER_SEEK_HEIGHTS = [
  ['slim', 'Тонкая'],
  ['normal', 'Обычная'],
  ['thick', 'Крупная (под палец)'],
];

export const PLAYER_TAP_ACTIONS = [
  ['auto', 'Авто (тап скрывает на телефоне, пауза мышью)'],
  ['toggle-hud', 'Всегда показывать / скрывать интерфейс'],
  ['play-pause', 'Всегда пауза / воспроизведение'],
];

export const PLAYER_DIM_LEVELS = [
  ['none', 'Без затемнения'],
  ['soft', 'Мягкое'],
  ['strong', 'Насыщенное'],
];

export const PLAYER_BUTTON_META = [
  ['prevNext', 'Предыдущая / следующая серия'],
  ['seekStep', 'Кнопки перемотки ±10 с'],
  ['speedBtn', 'Быстрая кнопка скорости (1x)'],
  ['volume', 'Регулятор громкости'],
  ['lock', 'Блокировка экрана от нажатий'],
  ['fit', 'Масштаб кадра (вписать / заполнить)'],
  ['pip', 'Картинка в картинке (PiP)'],
  ['mini', 'Свернуть в мини-плеер'],
  ['fullscreen', 'Полный экран'],
  ['party', 'Кнопка «Смотреть вместе»'],
  ['skipOp', 'Кнопка перемотки опенинга (+1:25)'],
];

const VALID_CENTER = new Set(PLAYER_CENTER_MODES.map(([k]) => k));
const VALID_BOTTOM = new Set(PLAYER_BOTTOM_LAYOUTS.map(([k]) => k));
const VALID_TOP = new Set(PLAYER_TOP_STYLES.map(([k]) => k));
const VALID_CHIPS = new Set(PLAYER_CHIPS_POSITIONS.map(([k]) => k));
const VALID_SEEK_POS = new Set(PLAYER_SEEK_POSITIONS.map(([k]) => k));
const VALID_SEEK_H = new Set(PLAYER_SEEK_HEIGHTS.map(([k]) => k));
const VALID_TAP = new Set(PLAYER_TAP_ACTIONS.map(([k]) => k));
const VALID_DIM = new Set(PLAYER_DIM_LEVELS.map(([k]) => k));
const BUTTON_KEYS = PLAYER_BUTTON_META.map(([k]) => k);

const isTouchFirst = () => MOBILE || (touch && matchMedia('(hover: none)').matches);

function desktopBase() {
  return {
    scale: 100,
    centerMode: 'pause-only',
    bottomLayout: 'classic',
    topStyle: 'full',
    chipsPos: 'top-center',
    seekPos: 'above',
    seekHeight: 'normal',
    tapAction: 'auto',
    hideDelay: 2500,
    dimLevel: 'soft',
    miniProgress: false,
    buttons: {
      prevNext: true,
      seekStep: false,
      speedBtn: false,
      volume: true,
      lock: false,
      fit: false,
      pip: true,
      mini: true,
      fullscreen: true,
      party: true,
      skipOp: true,
    },
  };
}

function mobileBase() {
  return {
    scale: 95,
    centerMode: 'seek',
    bottomLayout: 'mobile',
    topStyle: 'compact',
    chipsPos: 'top-center',
    seekPos: 'above',
    seekHeight: 'thick',
    tapAction: 'toggle-hud',
    hideDelay: 3000,
    dimLevel: 'soft',
    miniProgress: true,
    buttons: {
      prevNext: true,
      seekStep: false,
      speedBtn: true,
      volume: false,
      lock: true,
      fit: true,
      pip: true,
      mini: true,
      fullscreen: false,
      party: true,
      skipOp: false,
    },
  };
}

export const PLAYER_PRESETS = [
  {
    id: 'auto',
    name: 'Авто (под устройство)',
    short: 'Авто',
    desc: 'Капсульный мобильный плеер с центральным управлением на телефоне и классический на ПК',
    build: () => (isTouchFirst() ? mobileBase() : desktopBase()),
  },
  {
    id: 'youtube',
    name: 'Как в YouTube',
    short: 'Как в YouTube',
    desc: 'Чистая шапка, шкала над кнопками, на телефоне — центральный блок как в YouTube',
    build: () => ({
      scale: isTouchFirst() ? 105 : 100,
      centerMode: isTouchFirst() ? 'transport' : 'pause-only',
      bottomLayout: 'youtube',
      topStyle: 'compact',
      chipsPos: isTouchFirst() ? 'top-row' : 'top-center',
      seekPos: 'above',
      seekHeight: isTouchFirst() ? 'thick' : 'normal',
      tapAction: 'auto',
      hideDelay: 2500,
      dimLevel: 'soft',
      miniProgress: false,
      buttons: {
        prevNext: true,
        seekStep: false,
        speedBtn: false,
        volume: !isTouchFirst(),
        lock: isTouchFirst(),
        fit: isTouchFirst(),
        pip: true,
        mini: true,
        fullscreen: true,
        party: true,
        skipOp: true,
      },
    }),
  },
  {
    id: 'desktop',
    name: 'ПК',
    short: 'ПК',
    desc: 'Стандартная раскладка для ПК: громкость, PiP и «+85 с»',
    build: () => ({
      ...desktopBase(),
      scale: isTouchFirst() ? 90 : 100,
      chipsPos: isTouchFirst() ? 'top-row' : 'top-center',
      seekHeight: 'normal',
      tapAction: 'auto',
      buttons: {
        ...desktopBase().buttons,
        volume: true,
        lock: isTouchFirst(),
        fullscreen: true,
      },
    }),
  },
  {
    id: 'mobile',
    name: 'Мобильный комфорт',
    short: 'Мобильный',
    desc: 'Без лишних рамок, чистая шапка, пред./след. серия и пауза по центру, распределённая нижняя панель и скорость',
    build: () => {
      const base = mobileBase();
      return {
        ...base,
        centerMode: 'transport',
        buttons: { ...base.buttons, mini: false },
      };
    },
  },
  {
    id: 'cinema',
    name: 'Кинотеатр',
    short: 'Кинотеатр',
    desc: 'Минимум элементов на экране, тонкая линия прогресса и быстрое скрытие интерфейса',
    build: () => ({
      scale: 95,
      centerMode: isTouchFirst() ? 'play' : 'pause-only',
      bottomLayout: 'minimal',
      topStyle: 'minimal',
      chipsPos: 'menu',
      seekPos: 'bottom',
      seekHeight: 'slim',
      tapAction: isTouchFirst() ? 'toggle-hud' : 'auto',
      hideDelay: 1500,
      dimLevel: 'soft',
      miniProgress: true,
      buttons: {
        prevNext: false,
        seekStep: false,
        speedBtn: false,
        volume: !isTouchFirst(),
        lock: isTouchFirst(),
        fit: false,
        pip: false,
        mini: false,
        fullscreen: !isTouchFirst(),
        party: true,
        skipOp: true,
      },
    }),
  },
  {
    id: 'pro',
    name: 'Всё под рукой (Pro)',
    short: 'Pro',
    desc: 'Все быстрые кнопки: скорость, масштаб кадра, блокировка, озвучка и постоянная полоса прогресса',
    build: () => ({
      scale: 100,
      centerMode: 'seek',
      bottomLayout: 'classic',
      topStyle: 'full',
      chipsPos: isTouchFirst() ? 'top-row' : 'top-center',
      seekPos: 'above',
      seekHeight: 'thick',
      tapAction: 'auto',
      hideDelay: 3500,
      dimLevel: 'strong',
      miniProgress: true,
      buttons: {
        prevNext: true,
        seekStep: true,
        speedBtn: true,
        volume: true,
        lock: true,
        fit: true,
        pip: true,
        mini: true,
        fullscreen: true,
        party: true,
        skipOp: true,
      },
    }),
  },
];

export const PLAYER_PRESET_MAP = Object.fromEntries(PLAYER_PRESETS.map((p) => [p.id, p]));

function clampScale(v) {
  const n = Math.round(Number(v) / PLAYER_UI_SCALE_STEP) * PLAYER_UI_SCALE_STEP;
  if (!Number.isFinite(n)) return 100;
  return Math.max(PLAYER_UI_SCALE_MIN, Math.min(PLAYER_UI_SCALE_MAX, n));
}

function clampDelay(v, fallback = 2500) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(60000, Math.round(n));
}

function isPlainObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function cleanStr(v, max = 48) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function validateButtons(rawBtns, fallbackBtns) {
  const out = {};
  for (const k of BUTTON_KEYS) {
    out[k] = rawBtns && Object.prototype.hasOwnProperty.call(rawBtns, k) ? !!rawBtns[k] : !!fallbackBtns[k];
  }
  return out;
}

export function sanitizePlayerUiConfig(raw, baseFallback = null) {
  const base = baseFallback || (isTouchFirst() ? mobileBase() : desktopBase());
  const r = isPlainObj(raw) ? raw : {};
  const presetId = typeof r.preset === 'string' && (r.preset === 'custom' || PLAYER_PRESET_MAP[r.preset]) ? r.preset : 'auto';
  if (presetId !== 'custom') {
    const def = PLAYER_PRESET_MAP[presetId] || PLAYER_PRESET_MAP.auto;
    const built = def.build();
    return {
      preset: presetId,
      ...built,
      buttons: { ...built.buttons },
    };
  }
  return {
    preset: 'custom',
    defaultsVer: Number.isFinite(Number(r.defaultsVer)) ? Number(r.defaultsVer) : undefined,
    templateId: typeof r.templateId === 'string' ? cleanStr(r.templateId, 48) : undefined,
    templateName: typeof r.templateName === 'string' ? cleanStr(r.templateName, 40) : undefined,
    scale: r.scale != null ? clampScale(r.scale) : base.scale,
    centerMode: VALID_CENTER.has(r.centerMode) ? r.centerMode : base.centerMode,
    bottomLayout: VALID_BOTTOM.has(r.bottomLayout) ? r.bottomLayout : base.bottomLayout,
    topStyle: VALID_TOP.has(r.topStyle) ? r.topStyle : base.topStyle,
    chipsPos: VALID_CHIPS.has(r.chipsPos) ? r.chipsPos : base.chipsPos,
    seekPos: VALID_SEEK_POS.has(r.seekPos) ? r.seekPos : base.seekPos,
    seekHeight: VALID_SEEK_H.has(r.seekHeight) ? r.seekHeight : base.seekHeight,
    tapAction: VALID_TAP.has(r.tapAction) ? r.tapAction : base.tapAction,
    hideDelay: r.hideDelay != null ? clampDelay(r.hideDelay, base.hideDelay) : base.hideDelay,
    dimLevel: VALID_DIM.has(r.dimLevel) ? r.dimLevel : base.dimLevel,
    miniProgress: r.miniProgress != null ? !!r.miniProgress : !!base.miniProgress,
    buttons: validateButtons(isPlainObj(r.buttons) ? r.buttons : null, base.buttons),
  };
}

export function getPlayerUiRaw() {
  const raw = prefs.get('PLAYER_UI_CONFIG');
  if (isPlainObj(raw)) {
    if (raw.preset === 'custom' && (Number(raw.defaultsVer) || 0) < PLAYER_UI_DEFAULTS_VER) {
      const nextButtons = { ...(isPlainObj(raw.buttons) ? raw.buttons : {}), speedBtn: false };
      if (isTouchFirst()) nextButtons.fullscreen = false;
      else nextButtons.fit = false;
      const migrated = {
        ...raw,
        buttons: nextButtons,
        defaultsVer: PLAYER_UI_DEFAULTS_VER,
        updatedAt: Date.now(),
      };
      prefs.set('PLAYER_UI_CONFIG', migrated);
      return migrated;
    }
    return raw;
  }
  return { preset: 'auto' };
}

export function getPlayerUi() {
  return sanitizePlayerUiConfig(getPlayerUiRaw());
}

function saveAndNotify(next) {
  const stamped = isPlainObj(next) ? { ...next, defaultsVer: next.defaultsVer ?? PLAYER_UI_DEFAULTS_VER } : next;
  prefs.set('PLAYER_UI_CONFIG', stamped);
  try { window.dispatchEvent(new CustomEvent('player-ui-changed', { detail: getPlayerUi() })); } catch { /* ignore */ }
}

export function setPlayerUiPreset(presetId) {
  if (!PLAYER_PRESET_MAP[presetId]) presetId = 'auto';
  saveAndNotify({ preset: presetId, updatedAt: Date.now() });
  return getPlayerUi();
}

export function patchPlayerUi(patch) {
  const cur = getPlayerUi();
  const safePatch = isPlainObj(patch) ? patch : {};
  const next = sanitizePlayerUiConfig({
    ...cur,
    ...safePatch,
    preset: 'custom',
    templateId: undefined,
    templateName: undefined,
    scale: safePatch.scale != null ? clampScale(safePatch.scale) : cur.scale,
    buttons: { ...cur.buttons, ...(isPlainObj(safePatch.buttons) ? safePatch.buttons : {}) },
  });
  next.updatedAt = Date.now();
  saveAndNotify(next);
  return getPlayerUi();
}

export function setPlayerUiButton(key, on) {
  if (!BUTTON_KEYS.includes(key)) return getPlayerUi();
  return patchPlayerUi({ buttons: { [key]: !!on } });
}

export function resetPlayerUi() {
  return setPlayerUiPreset('auto');
}

export function playerUiPresetLabel(id, cfg = null) {
  if (id === 'custom') {
    const tName = cfg?.templateName;
    return tName ? `Шаблон: ${tName}` : 'Свой';
  }
  return PLAYER_PRESET_MAP[id]?.name || 'Авто (под устройство)';
}

export function playerUiSummary(cfg = getPlayerUi()) {
  const name = cfg.preset === 'custom'
    ? (cfg.templateName || 'Свой')
    : (PLAYER_PRESET_MAP[cfg.preset]?.short || 'Авто');
  return `${name} · ${cfg.scale}%`;
}

// ---------- Именованные пользовательские шаблоны, экспорт/импорт и синхронизация ----------

function sanitizeTemplateEntry(entry) {
  if (!isPlainObj(entry)) return null;
  const id = cleanStr(entry.id, 48) || `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const name = cleanStr(entry.name, 40);
  if (!name) return null;
  const rawCfg = isPlainObj(entry.cfg) ? entry.cfg : entry;
  const cfg = sanitizePlayerUiConfig({ ...rawCfg, preset: 'custom', templateId: id, templateName: name });
  const updatedAt = Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) > 0 ? Math.round(Number(entry.updatedAt)) : Date.now();
  return { id, name, updatedAt, cfg };
}

export function getPlayerTemplatesState() {
  const raw = prefs.get('PLAYER_UI_TEMPLATES');
  if (!isPlainObj(raw) || !Array.isArray(raw.list)) return { list: [], updatedAt: 0 };
  const list = [];
  const seen = new Set();
  for (const item of raw.list) {
    const clean = sanitizeTemplateEntry(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    list.push(clean);
    if (list.length >= PLAYER_TEMPLATES_MAX) break;
  }
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Math.round(Number(raw.updatedAt)) : 0;
  return { list, updatedAt };
}

export function listPlayerTemplates() {
  return getPlayerTemplatesState().list;
}

function writeTemplatesState(list, updatedAt = Date.now()) {
  const next = { list: list.slice(0, PLAYER_TEMPLATES_MAX), updatedAt };
  prefs.set('PLAYER_UI_TEMPLATES', next);
  try { window.dispatchEvent(new CustomEvent('player-ui-templates-changed', { detail: next })); } catch { /* ignore */ }
  return next;
}

export function savePlayerTemplate(name, cfg = getPlayerUi(), existingId = null) {
  const cleanName = cleanStr(name, 40);
  if (!cleanName) return null;
  const state = getPlayerTemplatesState();
  const list = [...state.list];
  const idx = existingId ? list.findIndex((t) => t.id === existingId) : -1;
  const id = idx >= 0 ? list[idx].id : `tpl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const now = Date.now();
  const safeCfg = sanitizePlayerUiConfig({ ...(isPlainObj(cfg) ? cfg : getPlayerUi()), preset: 'custom', templateId: id, templateName: cleanName });
  const entry = { id, name: cleanName, updatedAt: now, cfg: safeCfg };
  if (idx >= 0) list[idx] = entry;
  else {
    list.unshift(entry);
    if (list.length > PLAYER_TEMPLATES_MAX) list.length = PLAYER_TEMPLATES_MAX;
  }
  writeTemplatesState(list, now);
  return entry;
}

export function applyPlayerTemplate(id) {
  const tpl = listPlayerTemplates().find((x) => x.id === id);
  if (!tpl) return null;
  const next = sanitizePlayerUiConfig({ ...tpl.cfg, preset: 'custom', defaultsVer: PLAYER_UI_DEFAULTS_VER, templateId: tpl.id, templateName: tpl.name });
  next.updatedAt = Date.now();
  saveAndNotify(next);
  return getPlayerUi();
}

export function renamePlayerTemplate(id, newName) {
  const cleanName = cleanStr(newName, 40);
  if (!cleanName) return null;
  const state = getPlayerTemplatesState();
  const idx = state.list.findIndex((x) => x.id === id);
  if (idx < 0) return null;
  const now = Date.now();
  const list = [...state.list];
  const prev = list[idx];
  list[idx] = {
    ...prev,
    name: cleanName,
    updatedAt: now,
    cfg: { ...prev.cfg, templateId: prev.id, templateName: cleanName },
  };
  writeTemplatesState(list, now);
  const rawActive = getPlayerUiRaw();
  if (rawActive.preset === 'custom' && rawActive.templateId === id) {
    saveAndNotify({ ...rawActive, templateName: cleanName, updatedAt: now });
  }
  return list[idx];
}

export function deletePlayerTemplate(id) {
  const state = getPlayerTemplatesState();
  const nextList = state.list.filter((x) => x.id !== id);
  if (nextList.length === state.list.length) return false;
  const now = Date.now();
  writeTemplatesState(nextList, now);
  const rawActive = getPlayerUiRaw();
  if (rawActive.preset === 'custom' && rawActive.templateId === id) {
    const updated = { ...rawActive, updatedAt: now };
    delete updated.templateId;
    delete updated.templateName;
    saveAndNotify(updated);
  }
  return true;
}

export function mergeCloudPlayerUi(remote) {
  if (!isPlainObj(remote)) return false;
  let changed = false;
  if (isPlainObj(remote.active)) {
    const localAt = Number(getPlayerUiRaw().updatedAt || 0);
    const remoteAt = Number(remote.active.updatedAt || remote.at || 0);
    if (remoteAt > localAt) {
      const cleaned = sanitizePlayerUiConfig(remote.active);
      cleaned.updatedAt = remoteAt;
      saveAndNotify(cleaned);
      changed = true;
    }
  }
  if (Array.isArray(remote.templates)) {
    const state = getPlayerTemplatesState();
    const map = new Map(state.list.map((t) => [t.id, t]));
    let tplChanged = false;
    for (const r of remote.templates) {
      const clean = sanitizeTemplateEntry(r);
      if (!clean) continue;
      const cur = map.get(clean.id);
      if (!cur || clean.updatedAt > cur.updatedAt) {
        map.set(clean.id, clean);
        tplChanged = true;
      }
    }
    if (tplChanged) {
      const merged = [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, PLAYER_TEMPLATES_MAX);
      writeTemplatesState(merged, Math.max(state.updatedAt, Number(remote.at || 0) || Date.now()));
      changed = true;
    }
  }
  return changed;
}

function toB64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64Url(b64) {
  const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 ? '='.repeat(4 - (norm.length % 4)) : '';
  const bin = atob(norm + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function safeJsonParse(text) {
  return JSON.parse(text, (key, val) => (key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : val));
}

export function exportPlayerUiBundle({ includeTemplates = true, compactCode = false } = {}) {
  const bundle = {
    v: 1,
    app: 'NavixOne',
    kind: 'player-ui-bundle',
    exportedAt: Date.now(),
    active: getPlayerUi(),
    templates: includeTemplates ? listPlayerTemplates() : [],
  };
  const json = JSON.stringify(bundle, null, compactCode ? 0 : 2);
  return compactCode ? `NX1:${toB64Url(json)}` : json;
}

export function importPlayerUiBundle(rawText, { applyActive = true } = {}) {
  if (typeof rawText !== 'string') throw new Error('Ожидается текст шаблона');
  const trimmed = rawText.trim();
  if (!trimmed) throw new Error('Пустой ввод');
  if (trimmed.length > 65536) throw new Error('Файл шаблона слишком большой');
  let jsonText = trimmed;
  if (trimmed.startsWith('NX1:')) {
    try { jsonText = fromB64Url(trimmed.slice(4).trim()); }
    catch { throw new Error('Некорректный код шаблона NX1'); }
  }
  let parsed;
  try { parsed = safeJsonParse(jsonText); }
  catch { throw new Error('Не удалось прочитать JSON шаблона'); }
  if (!isPlainObj(parsed)) throw new Error('Некорректный формат шаблона');

  const importedTemplates = [];
  if (Array.isArray(parsed.templates)) {
    for (const item of parsed.templates) {
      const clean = sanitizeTemplateEntry(item);
      if (clean) importedTemplates.push(clean);
      if (importedTemplates.length >= PLAYER_TEMPLATES_MAX) break;
    }
  } else if (isPlainObj(parsed.cfg) && parsed.name) {
    const clean = sanitizeTemplateEntry(parsed);
    if (clean) importedTemplates.push(clean);
  }

  let activeApplied = false;
  const activeCandidate = isPlainObj(parsed.active)
    ? parsed.active
    : (!Array.isArray(parsed.templates) && (parsed.centerMode || parsed.bottomLayout || parsed.buttons) ? parsed : null);

  if (importedTemplates.length) {
    const state = getPlayerTemplatesState();
    const map = new Map(state.list.map((t) => [t.id, t]));
    const now = Date.now();
    for (const tpl of importedTemplates) {
      map.set(tpl.id, { ...tpl, updatedAt: now });
    }
    const merged = [...map.values()].slice(0, PLAYER_TEMPLATES_MAX);
    writeTemplatesState(merged, now);
  }

  if (applyActive && activeCandidate) {
    const sanitized = sanitizePlayerUiConfig(activeCandidate);
    sanitized.updatedAt = Date.now();
    saveAndNotify(sanitized);
    activeApplied = true;
  }

  if (!importedTemplates.length && !activeApplied) {
    throw new Error('В данных не найдены настройки плеера или шаблоны');
  }
  return { count: importedTemplates.length, activeApplied };
}
