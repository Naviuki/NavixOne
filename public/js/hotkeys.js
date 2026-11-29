// Горячие клавиши плеера и шаг перемотки (с шагом 5 с: 5, 10, 15, 20, 25, 30, 45, 60).
// Привязки хранятся по физическим кодам клавиш (KeyboardEvent.code), поэтому работают в любой раскладке (RU/EN).
import { prefs } from './store.js';
import { h, icon, dialog, toast } from './ui.js';
import { has } from './platform.js';

export const SEEK_STEPS = [5, 10, 15, 20, 25, 30, 45, 60];

export function getSeekStep() {
  const v = Number(prefs.get('PLAYER_SEEK_STEP'));
  return Number.isFinite(v) && v >= 5 && v <= 300 ? v : 10;
}

export function setSeekStep(sec) {
  const n = Math.max(5, Math.min(300, Math.round(Number(sec) / 5) * 5));
  prefs.set('PLAYER_SEEK_STEP', n);
  window.dispatchEvent(new CustomEvent('player-prefs-changed'));
  return n;
}

// Все управляемые действия встроенного плеера
export const PLAYER_ACTIONS = [
  { id: 'playPause', label: 'Пауза / Воспроизведение', defaultKeys: ['Space', 'KeyK'] },
  { id: 'seekBack', label: 'Перемотка назад', defaultKeys: ['ArrowLeft', 'KeyJ'] },
  { id: 'seekForward', label: 'Перемотка вперёд', defaultKeys: ['ArrowRight', 'KeyL'] },
  { id: 'skipOpening', label: 'Пропустить опенинг / эндинг', defaultKeys: ['KeyS'] },
  { id: 'nextEpisode', label: 'Следующая серия', defaultKeys: ['KeyN'] },
  { id: 'prevEpisode', label: 'Предыдущая серия', defaultKeys: ['KeyP'] },
  { id: 'volUp', label: 'Громкость выше', defaultKeys: ['ArrowUp'] },
  { id: 'volDown', label: 'Громкость ниже', defaultKeys: ['ArrowDown'] },
  { id: 'mute', label: 'Выключить / включить звук', defaultKeys: ['KeyM'] },
  { id: 'fullscreen', label: 'На весь экран', defaultKeys: ['KeyF'] },
  { id: 'pip', label: 'Картинка в картинке', defaultKeys: ['KeyI'] },
  { id: 'speedDown', label: 'Уменьшить скорость', defaultKeys: ['BracketLeft'] },
  { id: 'speedUp', label: 'Увеличить скорость', defaultKeys: ['BracketRight'] },
  { id: 'upscale', label: 'Апскейлер (вкл / выкл)', defaultKeys: ['KeyU'], when: () => has.upscale },
  { id: 'framegen', label: 'Генератор кадров (вкл / выкл)', defaultKeys: ['KeyG'], when: () => has.framegen },
  { id: 'holdOriginal', label: 'Удерживать оригинал (сравнение)', defaultKeys: ['KeyC'], when: () => has.upscale || has.framegen },
  { id: 'close', label: 'Закрыть плеер', defaultKeys: ['Escape'] },
];

const CODE_NAMES = {
  Space: 'Пробел',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Escape: 'Esc',
  Enter: 'Enter',
  NumpadEnter: 'Num Enter',
  Backspace: 'Backspace',
  Tab: 'Tab',
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
  Minus: '−',
  Equal: '=',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  Home: 'Home',
  End: 'End',
  Delete: 'Del',
};

const MOD_CODES = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);

// Обратное соответствие для случаев, когда WebView/Android присылает e.key без e.code
const KEY_FALLBACK_CODE = {
  ' ': 'Space',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  escape: 'Escape',
  enter: 'Enter',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  'х': 'BracketLeft',
  'ъ': 'BracketRight',
  k: 'KeyK', 'л': 'KeyK',
  j: 'KeyJ', 'о': 'KeyJ',
  l: 'KeyL', 'д': 'KeyL',
  s: 'KeyS', 'ы': 'KeyS',
  n: 'KeyN', 'т': 'KeyN',
  p: 'KeyP', 'з': 'KeyP',
  m: 'KeyM', 'ь': 'KeyM',
  f: 'KeyF', 'а': 'KeyF',
  i: 'KeyI', 'ш': 'KeyI',
  u: 'KeyU', 'г': 'KeyU',
  g: 'KeyG', 'п': 'KeyG',
  c: 'KeyC', 'с': 'KeyC',
};

export function normalizeCode(e) {
  if (e.code && e.code !== 'Unidentified') return e.code;
  const k = String(e.key || '').toLowerCase();
  if (KEY_FALLBACK_CODE[k]) return KEY_FALLBACK_CODE[k];
  if (/^[a-z]$/.test(k)) return `Key${k.toUpperCase()}`;
  if (/^[0-9]$/.test(k)) return `Digit${k}`;
  return e.key || '';
}

export function comboFromEvent(e) {
  const code = normalizeCode(e);
  if (!code || MOD_CODES.has(code)) return '';
  const parts = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(code);
  return parts.join('+');
}

export function formatCombo(combo) {
  if (!combo) return 'Не назначено';
  return String(combo).split('+').map((part) => {
    if (CODE_NAMES[part]) return CODE_NAMES[part];
    if (part.startsWith('Key')) return part.slice(3);
    if (part.startsWith('Digit')) return part.slice(5);
    if (part.startsWith('Numpad')) return `Num ${part.slice(6)}`;
    return part;
  }).join(' + ');
}

export function getHotkeys() {
  const saved = prefs.get('PLAYER_HOTKEYS') || {};
  const map = {};
  for (const a of PLAYER_ACTIONS) {
    const custom = saved[a.id];
    map[a.id] = Array.isArray(custom) ? custom.filter(Boolean) : a.defaultKeys.slice();
  }
  return map;
}

export function getActionKeys(id) {
  return getHotkeys()[id] || [];
}

export function hotkeyHint(id) {
  const keys = getActionKeys(id);
  return keys.length ? formatCombo(keys[0]) : '';
}

export function setActionKey(id, combo) {
  const saved = { ...(prefs.get('PLAYER_HOTKEYS') || {}) };
  // Если эта комбинация уже назначена на другое действие — снимаем конфликт с того действия
  let displaced = null;
  if (combo) {
    const all = getHotkeys();
    for (const a of PLAYER_ACTIONS) {
      if (a.id === id) continue;
      if (all[a.id].includes(combo)) {
        saved[a.id] = all[a.id].filter((k) => k !== combo);
        displaced = a.label;
      }
    }
  }
  saved[id] = combo ? [combo] : [];
  prefs.set('PLAYER_HOTKEYS', saved);
  window.dispatchEvent(new CustomEvent('player-prefs-changed'));
  return { displaced };
}

export function resetActionKey(id) {
  const saved = { ...(prefs.get('PLAYER_HOTKEYS') || {}) };
  delete saved[id];
  prefs.set('PLAYER_HOTKEYS', saved);
  window.dispatchEvent(new CustomEvent('player-prefs-changed'));
}

export function resetHotkeys() {
  prefs.set('PLAYER_HOTKEYS', null);
  window.dispatchEvent(new CustomEvent('player-prefs-changed'));
}

// Сопоставление события клавиатуры с действием плеера (учитывает аппаратные медиа-клавиши)
const MEDIA_MAP = {
  MediaPlayPause: 'playPause',
  MediaPlay: 'playPause',
  MediaPause: 'playPause',
  MediaRewind: 'seekBack',
  MediaFastForward: 'seekForward',
  MediaTrackNext: 'nextEpisode',
  MediaTrackPrevious: 'prevEpisode',
};

export function matchPlayerAction(e) {
  if (MEDIA_MAP[e.key]) return MEDIA_MAP[e.key];
  if (MEDIA_MAP[e.code]) return MEDIA_MAP[e.code];
  const combo = comboFromEvent(e);
  if (!combo) return null;
  const map = getHotkeys();
  for (const a of PLAYER_ACTIONS) {
    if (a.when && !a.when()) continue;
    if (map[a.id]?.includes(combo)) return a.id;
  }
  return null;
}

export function matchesActionCode(e, actionId) {
  const code = normalizeCode(e);
  if (!code) return false;
  const keys = getActionKeys(actionId);
  return keys.some((c) => c === code || c.endsWith(`+${code}`));
}

// Диалог переназначения горячих клавиш в настройках
export function hotkeyEditorDialog() {
  const list = h('div', { class: 'hk-list' });
  let listening = null; // { id, btn }
  const stopListen = () => {
    if (!listening) return;
    listening.btn.classList.remove('listening');
    listening = null;
    window.removeEventListener('keydown', onCapture, true);
  };
  const onCapture = (e) => {
    if (!listening) return;
    e.preventDefault();
    e.stopPropagation();
    const combo = comboFromEvent(e);
    if (!combo) return; // только модификатор — ждём основную клавишу
    const targetId = listening.id;
    // Escape без модификаторов отменяет запись (кроме действия «Закрыть плеер», где Esc можно назначить)
    if (combo === 'Escape' && targetId !== 'close') {
      stopListen();
      paint();
      return;
    }
    stopListen();
    const { displaced } = setActionKey(targetId, combo);
    paint();
    if (displaced) toast(`Клавиша перенесена с «${displaced}»`);
  };

  function paint() {
    const map = getHotkeys();
    list.replaceChildren();
    for (const a of PLAYER_ACTIONS) {
      if (a.when && !a.when()) continue;
      const keys = map[a.id] || [];
      const isDef = keys.join('|') === a.defaultKeys.join('|');
      const keyBtn = h('button', {
        class: 'hk-key',
        title: 'Нажмите, чтобы переназначить клавишу',
        onclick: () => {
          if (listening && listening.id === a.id) { stopListen(); paint(); return; }
          stopListen();
          keyBtn.textContent = 'Нажмите клавишу…';
          keyBtn.classList.add('listening');
          listening = { id: a.id, btn: keyBtn };
          window.addEventListener('keydown', onCapture, true);
        },
      }, keys.length ? keys.map(formatCombo).join(' / ') : 'Не назначено');
      const clearBtn = keys.length ? h('button', {
        class: 'icon-btn sm', title: 'Очистить',
        onclick: () => { stopListen(); setActionKey(a.id, ''); paint(); },
      }, icon('ic_close', 'xs')) : null;
      const defBtn = !isDef ? h('button', {
        class: 'icon-btn sm', title: 'Сбросить по умолчанию',
        onclick: () => { stopListen(); resetActionKey(a.id); paint(); },
      }, icon('ic_history', 'xs')) : null;
      list.append(h('div', { class: 'hk-row' },
        h('div', { class: 'grow' }, a.label),
        h('div', { class: 'hk-ctrl' }, keyBtn, defBtn, clearBtn)));
    }
  }
  paint();

  dialog({
    title: 'Горячие клавиши плеера',
    cls: 'wide scroll-body',
    content: h('div', null,
      h('p', null, 'Нажмите на кнопку справа и выберите любую клавишу или сочетание (работает в любой раскладке клавиатуры). На Android работает при подключении клавиатуры или пульта.'),
      list),
    actions: [
      { label: 'Сбросить все', onClick: () => { stopListen(); resetHotkeys(); paint(); toast('Клавиши сброшены по умолчанию', { ok: true }); return true; } },
      { label: 'Готово', primary: true },
    ],
    onClose: stopListen,
  });
}
