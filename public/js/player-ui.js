// Полная кастомизация интерфейса видеоплеера + готовые пресеты для всех платформ (ПК, веб, Android, iOS).
// Настройки хранятся в prefs ('PLAYER_UI_CONFIG') и применяются к открытому плееру мгновенно через 'player-ui-changed'.
import { prefs } from './store.js';
import { MOBILE, touch } from './platform.js';

export const PLAYER_UI_SCALE_MIN = 75;
export const PLAYER_UI_SCALE_MAX = 135;
export const PLAYER_UI_SCALE_STEP = 5;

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

const isTouchFirst = () => MOBILE || touch;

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
      seekStep: true,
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
    scale: 105,
    centerMode: 'full',
    bottomLayout: 'mobile',
    topStyle: 'full',
    chipsPos: 'top-row',
    seekPos: 'above',
    seekHeight: 'thick',
    tapAction: 'toggle-hud',
    hideDelay: 3000,
    dimLevel: 'soft',
    miniProgress: false,
    buttons: {
      prevNext: true,
      seekStep: true,
      speedBtn: true,
      volume: false,
      lock: true,
      fit: true,
      pip: true,
      mini: true,
      fullscreen: false,
      party: true,
      skipOp: true,
    },
  };
}

export const PLAYER_PRESETS = [
  {
    id: 'auto',
    name: 'Авто (под устройство)',
    short: 'Авто',
    desc: 'Сенсорный плеер с крупным центром на телефоне и классическая панель на ПК',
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
        speedBtn: isTouchFirst(),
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
    name: 'Как на ПК',
    short: 'Как на ПК',
    desc: 'Все кнопки управления в одной нижней панели без центрального блока — удобно и на телефоне',
    build: () => ({
      ...desktopBase(),
      scale: isTouchFirst() ? 90 : 100,
      chipsPos: isTouchFirst() ? 'top-row' : 'top-center',
      seekHeight: isTouchFirst() ? 'normal' : 'normal',
      tapAction: 'auto',
      buttons: {
        ...desktopBase().buttons,
        volume: true,
        fit: isTouchFirst(),
        lock: isTouchFirst(),
        fullscreen: true,
      },
    }),
  },
  {
    id: 'mobile',
    name: 'Мобильный комфорт',
    short: 'Мобильный',
    desc: 'Крупные кнопки по центру экрана, удобная шкала под палец, замок от нажатий и скрытие в 1 тап',
    build: () => mobileBase(),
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

export function getPlayerUiRaw() {
  const raw = prefs.get('PLAYER_UI_CONFIG');
  if (raw && typeof raw === 'object') return raw;
  return { preset: 'auto' };
}

export function getPlayerUi() {
  const raw = getPlayerUiRaw();
  const presetId = raw.preset || 'auto';
  const presetDef = PLAYER_PRESET_MAP[presetId] || PLAYER_PRESET_MAP.auto;
  const base = presetDef.build();
  if (presetId !== 'custom') {
    return {
      preset: presetId,
      ...base,
      buttons: { ...base.buttons },
    };
  }
  const customButtons = { ...base.buttons, ...(raw.buttons || {}) };
  return {
    preset: 'custom',
    scale: raw.scale != null ? clampScale(raw.scale) : base.scale,
    centerMode: raw.centerMode || base.centerMode,
    bottomLayout: raw.bottomLayout || base.bottomLayout,
    topStyle: raw.topStyle || base.topStyle,
    chipsPos: raw.chipsPos || base.chipsPos,
    seekPos: raw.seekPos || base.seekPos,
    seekHeight: raw.seekHeight || base.seekHeight,
    tapAction: raw.tapAction || base.tapAction,
    hideDelay: raw.hideDelay != null ? Number(raw.hideDelay) : base.hideDelay,
    dimLevel: raw.dimLevel || base.dimLevel,
    miniProgress: raw.miniProgress != null ? !!raw.miniProgress : base.miniProgress,
    buttons: customButtons,
  };
}

function saveAndNotify(next) {
  prefs.set('PLAYER_UI_CONFIG', next);
  try { window.dispatchEvent(new CustomEvent('player-ui-changed', { detail: getPlayerUi() })); } catch { /* ignore */ }
}

export function setPlayerUiPreset(presetId) {
  if (!PLAYER_PRESET_MAP[presetId]) presetId = 'auto';
  saveAndNotify({ preset: presetId });
  return getPlayerUi();
}

export function patchPlayerUi(patch) {
  const cur = getPlayerUi();
  const next = {
    ...cur,
    ...patch,
    preset: 'custom',
    scale: clampScale(patch.scale != null ? patch.scale : cur.scale),
    buttons: { ...cur.buttons, ...(patch.buttons || {}) },
  };
  saveAndNotify(next);
  return getPlayerUi();
}

export function setPlayerUiButton(key, on) {
  return patchPlayerUi({ buttons: { [key]: !!on } });
}

export function resetPlayerUi() {
  return setPlayerUiPreset('auto');
}

export function playerUiPresetLabel(id) {
  if (id === 'custom') return 'Свой';
  return PLAYER_PRESET_MAP[id]?.name || 'Авто (под устройство)';
}

export function playerUiSummary(cfg = getPlayerUi()) {
  const name = cfg.preset === 'custom' ? 'Свой' : (PLAYER_PRESET_MAP[cfg.preset]?.short || 'Авто');
  return `${name} · ${cfg.scale}%`;
}
