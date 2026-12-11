// Пространственная навигация с пульта (D-pad) и кинотеатральная адаптация под Android TV (v2).
// Особенности:
// — Сверхбыстрый движок без layout-thrashing (один проход чтения геометрии за нажатие, без getComputedStyle на каждый элемент).
// — Умная навигация по горизонтальным каруселям, сеткам по колонкам, двухколоночным настройкам и быстрой ленте.
// — Память фокуса рельс↔контент, раздел настроек↔содержимое и стек возврата после диалогов/поповеров.
// — Долгое нажатие OK или кнопка Меню на карточке аниме → быстрое меню статусов/избранного без выхода из сетки.
// — Листание длинных сеток страницами (Ch+/Ch−, PageUp/PageDown), выход стрелками ↑/↓ из поля поиска,
//   управление ползунками стрелками ←/→, контекстные подсказки пульта (#tv-hints) и автофокус пропуска опенинга.
import { isTvModeActive } from './layout.js';
import { getSeekStep } from './hotkeys.js';
import { markHardwareKeyboard } from './platform.js';
import { prefs } from './store.js';
import { cssZoom } from './ui.js';

const FOCUSABLE = [
  'button:not(:disabled)',
  'a[href]',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
  '[data-tv-focusable]',
  '.nav-item',
  '.tab',
  '.settings-tab',
  '.fold-head',
  'label.menu-item',
  '.menu-item:not(.off)',
  '.sheet-item:not(:disabled)',
  '.release-card',
  '.release-row',
  '.ep-row',
  '.type-row',
  '.collection-card',
  '.banner',
  '.tile',
  '.stat.clickable',
  '.searchbar',
  '.chip',
  '.wchip',
  '.p-chip:not(:disabled)',
  '.p-ep',
  '.pm-row:not(:disabled)',
  '.pm-head',
  '.pop-item:not(:disabled)',
  '.skip-go',
  '.skip-watch',
  '.op-btn',
  '.qc-body',
  '.qc-play',
  '.qc-pin',
  '.qc-close',
  '.qc-handle',
  '.qs-switch',
  '.qs-pin',
  '.qs-handle',
  '.qs-item',
  '.ai-hub-card',
  '.ai-prov-row',
  '.ai-prov-btn',
  '.scale-chip',
  '.glass-swatch',
].join(',');

const HORIZ_STRIP_SEL = '.hscroll, .banners, .screens, .wchips, .tabbar, .scale-presets, .glass-swatches, .qs-topnav .qs-items, .qs-bottom .qs-items, .qs-top .qs-items';
const CARD_CTX_SEL = '.release-card, .release-row, .comment';

let currentFocus = null;
let initialized = false;
let hintBar = null;
let lastHintKey = '';
const screenFocusMemory = new Map();
const railReturnMap = new Map();
const settingsReturnMap = new Map();
const scopeRestoreStack = [];

// Ускоренная перемотка при удержании ← / → на пульте (×1 → ×2 → ×4 → ×8)
const holdSeek = { dir: null, startedAt: 0 };
function resetHoldSeek() {
  holdSeek.dir = null;
  holdSeek.startedAt = 0;
}
function seekMultiplier(dir, isRepeat) {
  const now = performance.now();
  if (!isRepeat || holdSeek.dir !== dir) {
    holdSeek.dir = dir;
    holdSeek.startedAt = now;
    return 1;
  }
  const held = now - holdSeek.startedAt;
  if (held > 2400) return 8;
  if (held > 1300) return 4;
  if (held > 520) return 2;
  return 1;
}

// Долгое нажатие OK на карточке → быстрое контекстное меню
const longOk = { el: null, timer: 0, fired: false };
function resetLongOk() {
  clearTimeout(longOk.timer);
  longOk.el = null;
  longOk.timer = 0;
  longOk.fired = false;
}

function triggerContextMenu(el) {
  if (!el || !el.isConnected) return false;
  const r = el.getBoundingClientRect();
  const ev = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: Math.round(r.left + r.width / 2),
    clientY: Math.round(r.top + r.height / 2),
  });
  return !el.dispatchEvent(ev); // true если обработчик сделал preventDefault()
}

// Быстрая проверка видимости без лишних вызовов getComputedStyle на каждый элемент сетки
function isVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden || el.disabled) return false;
  if (el.closest('[hidden], .closing, [inert]')) return false;
  if (el.offsetParent === null) {
    // offsetParent === null бывает у fixed-элементов и у display:none — проверяем только для них
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
  }
  const r = el.getBoundingClientRect();
  return r.width > 4 && r.height > 4;
}

function activePlayer() {
  return document.querySelector('.player-overlay:not(.mini):not(.pip)');
}

// Верхний активный слой интерфейса (фокус-ловушка для диалогов, поповеров, просмотрщика картинок, меню и плеера)
function activeScope() {
  const iv = document.querySelector('.iv');
  if (iv && isVisible(iv)) return iv;
  const dlgs = document.querySelectorAll('.backdrop:not(.closing)');
  if (dlgs.length) return dlgs[dlgs.length - 1];
  const pops = document.querySelectorAll('.popover:not(.closing)');
  if (pops.length) return pops[pops.length - 1];
  const pm = document.querySelector('.player-menu');
  if (pm && isVisible(pm)) return pm;
  const player = activePlayer();
  if (player) return player;
  return document.getElementById('app') || document.body;
}

function shouldSkipCandidate(el) {
  // Скрытый чекбокс внутри .switch или .glass-color-native — фокусируем саму строку label.menu-item / .glass-swatch
  if (el.closest('.switch') || el.classList.contains('glass-color-native')) return true;
  // Кнопка «Ещё» внутри строки релиза — в ТВ-режиме её заменяет удержание OK / кнопка Меню
  if (el.classList.contains('icon-btn') && el.closest('.release-row')) return true;
  // Внутренний button внутри .fold-head, когда он скрыт (например, кнопка «Сброс»)
  if (el.hidden) return true;
  return false;
}

// Единый проход чтения геометрии (ноль чередующихся DOM-чтений/записей)
function collectCandidates(scope) {
  const nodes = scope.querySelectorAll(FOCUSABLE);
  const out = [];
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (shouldSkipCandidate(el)) continue;
    if (el.disabled || el.closest('[hidden], .closing, [inert]')) continue;
    if (el.offsetParent === null) {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 4 || r.height <= 4) continue;
    out.push({
      el,
      l: r.left,
      r: r.right,
      t: r.top,
      b: r.bottom,
      w: r.width,
      h: r.height,
      cx: r.left + r.width * 0.5,
      cy: r.top + r.height * 0.5,
    });
  }
  return out;
}

function clearFocusVisual() {
  resetLongOk();
  if (currentFocus) currentFocus.classList.remove('tv-focus');
  currentFocus = null;
  updateHintBar();
}

// Мягкая комфортная прокрутка с учётом липкой шапки и нижней полосы подсказок пульта
function tvScrollIntoView(el) {
  const calm = document.documentElement.classList.contains('economy') || document.documentElement.classList.contains('no-animations');
  const behavior = calm ? 'auto' : 'smooth';

  // 1. Горизонтальная прокрутка внутри карусели / полосы вкладок
  const hStrip = el.closest(HORIZ_STRIP_SEL);
  if (hStrip && hStrip.scrollWidth > hStrip.clientWidth + 2) {
    const hz = cssZoom(hStrip);
    const sr = hStrip.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const margin = Math.min(72 * hz, sr.width * 0.14);
    if (er.left < sr.left + margin || er.right > sr.right - margin) {
      const targetLeft = hStrip.scrollLeft + ((er.left + er.width / 2) - (sr.left + sr.width / 2)) / hz;
      hStrip.scrollTo({ left: Math.max(0, targetLeft), behavior });
    }
  }

  // 2. Вертикальная прокрутка внутри #viewport, .settings-body, .dialog-content, .popover, #rail
  const scroller = el.closest('.dialog-content, .popover, .player-menu, .qs-rail .qs-items, .qs-left .qs-items, .qs-right .qs-items, #viewport');
  if (scroller && scroller.scrollHeight > scroller.clientHeight + 2) {
    const vz = cssZoom(scroller);
    const sr = scroller.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    let topPad = 24 * vz;
    let botPad = 36 * vz;
    if (scroller.id === 'viewport') {
      const appbar = scroller.querySelector('.screen > * > .appbar, .appbar');
      const tabbar = scroller.querySelector('.tabbar:not(.static)');
      topPad = ((appbar?.offsetHeight || 0) + (tabbar?.offsetHeight || 0) + 28) * vz;
      botPad = (document.documentElement.classList.contains('no-tv-hints') ? 44 : 84) * vz;
    }
    const safeTop = sr.top + topPad;
    const safeBot = sr.bottom - botPad;
    if (er.top < safeTop) {
      const delta = (er.top - safeTop - Math.min(48 * vz, (safeBot - safeTop) * 0.15)) / vz;
      scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior });
    } else if (er.bottom > safeBot) {
      const delta = (er.bottom - safeBot + Math.min(56 * vz, (safeBot - safeTop) * 0.18)) / vz;
      scroller.scrollTo({ top: scroller.scrollTop + delta, behavior });
    }
    return;
  }

  try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior }); } catch { /* ignore */ }
}

export function focusElement(el, { scroll = true } = {}) {
  if (!el || !isVisible(el) || !isTvModeActive()) return false;
  if (currentFocus && currentFocus !== el) currentFocus.classList.remove('tv-focus');
  if (!el.hasAttribute('tabindex') && !/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
    el.setAttribute('tabindex', '-1');
  }
  currentFocus = el;
  el.classList.add('tv-focus');
  try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
  if (scroll) tvScrollIntoView(el);

  const scr = document.body.dataset.screen;
  if (scr && el.closest('#viewport')) {
    screenFocusMemory.set(scr, el);
    railReturnMap.set(scr, el);
    if (el.closest('.settings-body')) {
      const activeSt = document.querySelector('.settings-tab.active');
      if (activeSt) settingsReturnMap.set(activeSt.textContent?.trim() || 's', el);
    }
  }
  updateHintBar();
  return true;
}

// Шаг влево/вправо строго по элементам горизонтальной карусели (включая слегка выходящие за край экрана)
function stepInHorizStrip(from, dir) {
  const strip = from.closest(HORIZ_STRIP_SEL);
  if (!strip) return { handled: false, el: null };
  const items = [...strip.querySelectorAll(FOCUSABLE)].filter((el) => !shouldSkipCandidate(el) && isVisible(el));
  const idx = items.indexOf(from);
  if (idx < 0) return { handled: false, el: null };
  if (dir === 'ArrowRight' && idx + 1 < items.length) return { handled: true, el: items[idx + 1] };
  if (dir === 'ArrowLeft' && idx > 0) return { handled: true, el: items[idx - 1] };
  return { handled: false, el: null, atStart: idx === 0, atEnd: idx === items.length - 1 };
}

function findNext(from, dir, scope) {
  const items = collectCandidates(scope);
  if (!items.length) return null;

  if (!from || !scope.contains(from) || !isVisible(from)) {
    const pref = items.find((c) => c.el.classList.contains('cur') || c.el.classList.contains('on') || c.el.classList.contains('active'));
    return (pref || items[0]).el;
  }

  // 1. Внутри горизонтальной полосы/карусели — последовательный переход без перепрыгивания через карточки
  if (dir === 'ArrowLeft' || dir === 'ArrowRight') {
    const stripRes = stepInHorizStrip(from, dir);
    if (stripRes.handled && stripRes.el) return stripRes.el;
  }

  const rail = document.getElementById('rail');
  const scr = document.body.dataset.screen;
  const inAppScope = scope.id === 'app' || scope === document.body;

  // 2. Двухколоночные настройки: мгновенный переход Разделы ↔ Параметры ↔ Боковая панель
  if (inAppScope && scr === 'settings') {
    const stTab = from.closest('.settings-tab');
    const stBody = from.closest('.settings-body');
    if (stTab && dir === 'ArrowRight') {
      const activeKey = stTab.textContent?.trim() || 's';
      const mem = settingsReturnMap.get(activeKey);
      if (mem && scope.contains(mem) && isVisible(mem)) return mem;
      const bodyItem = items.find((c) => c.el.closest('.settings-body'));
      if (bodyItem) return bodyItem.el;
    }
    if (stTab && dir === 'ArrowLeft' && rail && isVisible(rail)) {
      const activeNav = rail.querySelector('.nav-item.active') || rail.querySelector('.nav-item');
      if (activeNav && isVisible(activeNav)) return activeNav;
    }
    if (stBody && dir === 'ArrowLeft') {
      // Если элемент находится у левого края .settings-body — переходим сразу на активный раздел настроек
      const fromRect = from.getBoundingClientRect();
      const bodyLeft = stBody.getBoundingClientRect().left;
      const hasLeftInBody = items.some((c) => c.el !== from && c.el.closest('.settings-body') && c.cx < fromRect.left - 4 && Math.abs(c.cy - (fromRect.top + fromRect.height / 2)) < fromRect.height * 0.9);
      if (!hasLeftInBody || fromRect.left - bodyLeft < 48) {
        const activeSt = document.querySelector('.settings-tab.active') || document.querySelector('.settings-tab');
        if (activeSt && isVisible(activeSt)) return activeSt;
      }
    }
  }

  // 3. Память рельса ↔ контента
  if (inAppScope && rail && isVisible(rail)) {
    if (dir === 'ArrowRight' && rail.contains(from)) {
      const remembered = scr && railReturnMap.get(scr);
      if (remembered && scope.contains(remembered) && !rail.contains(remembered) && isVisible(remembered)) {
        return remembered;
      }
      const firstContent = items.find((c) => c.el.closest('#viewport'));
      if (firstContent) return firstContent.el;
    }
    // Внутри самого рельса (кнопки навигации + быстрая лента закладок) ходим вертикально строго внутри рельса
    if ((dir === 'ArrowUp' || dir === 'ArrowDown') && rail.contains(from)) {
      const railItems = items.filter((c) => rail.contains(c.el));
      const rIdx = railItems.findIndex((c) => c.el === from);
      if (rIdx >= 0) {
        if (dir === 'ArrowDown' && rIdx + 1 < railItems.length) return railItems[rIdx + 1].el;
        if (dir === 'ArrowUp' && rIdx > 0) return railItems[rIdx - 1].el;
        return null; // Не выпрыгиваем случайно из рельса в контент по вертикали
      }
    }
  }

  // 4. Взвешенный пространственный поиск (единый кеш прямоугольников)
  const a = from.getBoundingClientRect();
  const acx = a.left + a.width * 0.5;
  const acy = a.top + a.height * 0.5;
  const inGrid = !!from.closest('.grid');

  let best = null;
  let bestScore = Infinity;

  for (let i = 0; i < items.length; i++) {
    const c = items[i];
    if (c.el === from) continue;
    // Из рельса не уходим налево, из контента при ↑/↓ не прыгаем в рельс
    if (rail && (dir === 'ArrowUp' || dir === 'ArrowDown') && !rail.contains(from) && rail.contains(c.el)) continue;

    const dx = c.cx - acx;
    const dy = c.cy - acy;

    let primary = 0;
    let ortho = 0;
    let overlap = false;

    if (dir === 'ArrowRight') {
      if (dx <= 4) continue;
      primary = Math.max(0, c.l - a.right) + dx * 0.22;
      ortho = Math.abs(dy);
      overlap = Math.min(a.bottom, c.b) - Math.max(a.top, c.t) > 2;
    } else if (dir === 'ArrowLeft') {
      if (dx >= -4) continue;
      primary = Math.max(0, a.left - c.r) + Math.abs(dx) * 0.22;
      ortho = Math.abs(dy);
      overlap = Math.min(a.bottom, c.b) - Math.max(a.top, c.t) > 2;
    } else if (dir === 'ArrowDown') {
      if (dy <= 4) continue;
      primary = Math.max(0, c.t - a.bottom) + dy * 0.22;
      ortho = Math.abs(dx);
      overlap = Math.min(a.right, c.r) - Math.max(a.left, c.l) > 2;
    } else if (dir === 'ArrowUp') {
      if (dy >= -4) continue;
      primary = Math.max(0, a.top - c.b) + Math.abs(dy) * 0.22;
      ortho = Math.abs(dx);
      overlap = Math.min(a.right, c.r) - Math.max(a.left, c.l) > 2;
    } else {
      continue;
    }

    // В сетках (.grid) строго держим колонку при ↑/↓, а в строках — приоритет элементам на той же линии
    const orthoMul = inGrid && (dir === 'ArrowUp' || dir === 'ArrowDown')
      ? (overlap ? 0.45 : 4.2)
      : (overlap ? 0.72 : 3.0);
    const penalty = overlap ? ortho * orthoMul : ortho * orthoMul + 220;
    const score = primary + penalty;
    if (score < bestScore) {
      bestScore = score;
      best = c.el;
    }
  }

  // При нажатии ← с левого края контента — сразу переводим фокус на активную вкладку рельса
  if (dir === 'ArrowLeft' && rail && isVisible(rail) && !rail.contains(from) && (!best || rail.contains(best))) {
    if (scr && from.closest('#viewport')) railReturnMap.set(scr, from);
    const activeNav = rail.querySelector('.nav-item.active') || rail.querySelector('.nav-item');
    if (activeNav && isVisible(activeNav)) return activeNav;
  }

  // Если при ↑ вверху контента ничего выше не нашлось — пробуем докрутить #viewport до самого верха
  if (dir === 'ArrowUp' && !best && from.closest('#viewport')) {
    const vp = document.getElementById('viewport');
    if (vp && vp.scrollTop > 8) {
      vp.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  return best;
}

// Быстрое постраничное листание длинных сеток/списков (ChannelUp/Down, PageUp/Down)
function pageJump(dir) {
  const vp = document.getElementById('viewport');
  if (!vp || vp.scrollHeight <= vp.clientHeight + 20) return false;
  const step = Math.round(vp.clientHeight * 0.76) * dir;
  vp.scrollBy({ top: step, behavior: 'auto' });
  const scope = activeScope();
  const list = collectCandidates(scope).filter((c) => c.el.closest('#viewport'));
  if (!list.length) return true;
  const vr = vp.getBoundingClientRect();
  const targetY = vr.top + vr.height * 0.42;
  const curX = currentFocus ? (currentFocus.getBoundingClientRect().left + currentFocus.getBoundingClientRect().width / 2) : (vr.left + vr.width * 0.3);
  let best = null;
  let bestDist = Infinity;
  for (const c of list) {
    if (c.b < vr.top + 20 || c.t > vr.bottom - 20) continue;
    const d = Math.abs(c.cy - targetY) * 1.4 + Math.abs(c.cx - curX) * 0.5;
    if (d < bestDist) { bestDist = d; best = c.el; }
  }
  if (best) focusElement(best, { scroll: false });
  return true;
}

function isTextInput(el) {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') {
    const t = (el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'range', 'button', 'submit', 'color'].includes(t);
  }
  return !!el.isContentEditable;
}

function isRangeInput(el) {
  return el && el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'range';
}

function activateElement(el) {
  if (!el || !isVisible(el)) return;
  if (el.tagName === 'LABEL' && el.classList.contains('menu-item')) {
    const cb = el.querySelector('input[type="checkbox"]');
    if (cb && !cb.disabled) {
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
  }
  if (isTextInput(el)) {
    el.focus();
    return;
  }
  el.click();
}

// ---------- Контекстная строка подсказок кнопок пульта (#tv-hints) ----------
function ensureHintBar() {
  if (hintBar && hintBar.isConnected) return hintBar;
  hintBar = document.createElement('div');
  hintBar.id = 'tv-hints';
  hintBar.setAttribute('aria-hidden', 'true');
  document.body.append(hintBar);
  return hintBar;
}

function renderHints(pairs) {
  const key = pairs.map(([k, l]) => `${k}:${l}`).join('|');
  if (key === lastHintKey) return;
  lastHintKey = key;
  const bar = ensureHintBar();
  bar.replaceChildren(...pairs.map(([k, label]) => {
    const item = document.createElement('span');
    item.className = 'tv-hint';
    const kbd = document.createElement('kbd');
    kbd.textContent = k;
    const txt = document.createElement('span');
    txt.textContent = label;
    item.append(kbd, txt);
    return item;
  }));
}

function updateHintBar() {
  if (!isTvModeActive() || prefs.get('TV_HINTS') === false) {
    if (hintBar) hintBar.hidden = true;
    return;
  }
  const bar = ensureHintBar();
  const dlg = document.querySelector('.backdrop:not(.closing)');
  const pop = document.querySelector('.popover:not(.closing)');
  const pm = document.querySelector('.player-menu');
  const player = activePlayer();

  if (player && !dlg && !pop && !(pm && isVisible(pm))) {
    const skipBtn = player.__tvSkipBtn?.();
    const isIdle = player.classList.contains('idle');
    if (isIdle && !skipBtn) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    bar.classList.add('in-player');
    if (skipBtn && currentFocus === skipBtn) {
      renderHints([
        ['OK', skipBtn.textContent?.trim() || 'Пропустить'],
        ['← →', 'Перемотка'],
        ['↑', 'Серии и озвучка'],
        ['Назад', 'Скрыть'],
      ]);
    } else {
      renderHints([
        ['OK', 'Выбрать'],
        ['← → (удерж.)', 'Быстрая перемотка'],
        ['Меню', 'Серии / Озвучка'],
        ['Назад', 'Скрыть'],
      ]);
    }
    return;
  }

  bar.hidden = false;
  bar.classList.toggle('in-player', !!player);

  if (pop) {
    renderHints([
      ['↑ ↓ ← →', 'Выбор'],
      ['OK', 'Применить'],
      ['Назад', 'Закрыть'],
    ]);
    return;
  }
  if (dlg || (pm && isVisible(pm))) {
    renderHints([
      ['↑ ↓', 'Перемещение'],
      ['OK', 'Выбрать'],
      ['Назад', 'Закрыть'],
    ]);
    return;
  }

  const depth = Number(document.body.dataset.depth || 1);
  if (isRangeInput(currentFocus)) {
    renderHints([
      ['← →', 'Изменить значение'],
      ['↑ ↓', 'Другой пункт'],
      ['Назад', 'Назад'],
    ]);
    return;
  }
  if (currentFocus?.closest('#rail')) {
    renderHints([
      ['↑ ↓', 'Разделы'],
      ['OK', 'Открыть'],
      ['→', 'К контенту'],
    ]);
    return;
  }
  if (currentFocus?.matches?.('label.menu-item')) {
    renderHints([
      ['OK', 'Переключить'],
      ['←', 'Разделы'],
      ['Назад', 'Вернуться'],
    ]);
    return;
  }
  if (currentFocus?.matches?.(CARD_CTX_SEL)) {
    const items = [
      ['OK', 'Открыть'],
      ['Удерж. OK', 'Быстрое меню'],
      ['←', 'Панель'],
    ];
    if (depth > 1) items.push(['Назад', 'Вернуться']);
    renderHints(items);
    return;
  }

  const items = [
    ['↑ ↓ ← →', 'Навигация'],
    ['OK', 'Выбрать'],
    ['Меню', 'Панель'],
  ];
  if (depth > 1) items.push(['Назад', 'Вернуться']);
  renderHints(items);
}

function handleTvKey(e) {
  const key = e.key;
  const tvActive = isTvModeActive();
  const isNavKey = key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight';
  const isSelectKey = key === 'Enter' || key === ' ' || key === 'Select';
  const isBackKey = key === 'Escape' || key === 'Backspace' || key === 'GoBack' || key === 'BrowserBack';
  const isMenuKey = key === 'ContextMenu' || key === 'Menu' || key === 'F10' || key === 'Info';

  if (e.isTrusted && (isNavKey || isSelectKey || (e.code && e.code !== 'Unidentified'))) {
    markHardwareKeyboard();
  }

  if (!tvActive) return;

  // Удобный выход из однострочного поля ввода стрелками ↑ / ↓ или Escape на ТВ
  const ae = document.activeElement;
  if (isTextInput(ae)) {
    if (key === 'Escape' || key === 'GoBack') {
      ae.blur();
      e.preventDefault();
      return;
    }
    if (ae.tagName === 'INPUT' && (key === 'ArrowDown' || key === 'ArrowUp')) {
      e.preventDefault();
      ae.blur();
      const scope = activeScope();
      const next = findNext(ae, key, scope);
      if (next) focusElement(next);
      return;
    }
    return;
  }

  // Ползунок (<input type="range">): ←/→ меняют значение плавно, ↑/↓ переходят к соседнему пункту
  if (isRangeInput(currentFocus) && (key === 'ArrowLeft' || key === 'ArrowRight')) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const step = Number(currentFocus.step) || 1;
    const min = currentFocus.min !== '' ? Number(currentFocus.min) : 0;
    const max = currentFocus.max !== '' ? Number(currentFocus.max) : 100;
    const val = Number(currentFocus.value) || 0;
    const next = Math.max(min, Math.min(max, val + (key === 'ArrowRight' ? step : -step)));
    if (next !== val) {
      currentFocus.value = String(next);
      currentFocus.dispatchEvent(new Event('input', { bubbles: true }));
      currentFocus.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return;
  }

  const player = activePlayer();
  const hasModal = !!document.querySelector('.backdrop:not(.closing), .popover:not(.closing), .player-menu, .iv');

  // Быстрое переключение «Серии ↔ Озвучка» кнопкой Меню в плеере
  if (player && isMenuKey && !document.querySelector('.backdrop:not(.closing)')) {
    e.preventDefault();
    e.stopImmediatePropagation();
    player.__tvQuickMenu?.('auto');
    updateHintBar();
    return;
  }

  // Кинотеатральное управление в полноэкранном плеере
  if (player && !hasModal) {
    if (key === 'MediaPlayPause' || key === 'MediaPlay' || key === 'MediaPause') {
      e.preventDefault(); e.stopImmediatePropagation();
      player.__tvTogglePlay?.();
      return;
    }
    if (key === 'MediaFastForward' || key === 'MediaRewind') {
      e.preventDefault(); e.stopImmediatePropagation();
      const dir = key === 'MediaRewind' ? -1 : 1;
      const mult = seekMultiplier(key, e.repeat);
      player.__tvSeek?.(dir * getSeekStep() * mult, { mult });
      return;
    }
    if (key === 'MediaTrackNext' || key === 'ChannelUp') {
      e.preventDefault(); e.stopImmediatePropagation();
      player.__tvNextEp?.();
      return;
    }
    if (key === 'MediaTrackPrevious' || key === 'ChannelDown') {
      e.preventDefault(); e.stopImmediatePropagation();
      player.__tvPrevEp?.();
      return;
    }

    const isIdle = player.classList.contains('idle');
    const skipBtn = player.__tvSkipBtn?.();

    if (skipBtn && currentFocus === skipBtn && isSelectKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      skipBtn.click();
      return;
    }

    if (isIdle) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const mult = seekMultiplier(key, e.repeat);
        const delta = (key === 'ArrowLeft' ? -1 : 1) * getSeekStep() * mult;
        player.__tvSeek?.(delta, { mult });
        return;
      }
      if (isSelectKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (skipBtn && isVisible(skipBtn)) skipBtn.click();
        else player.__tvTogglePlay?.();
        return;
      }
      if (key === 'ArrowUp') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const chip = player.__tvOpenChips?.();
        if (chip && isVisible(chip)) focusElement(chip, { scroll: false });
        updateHintBar();
        return;
      }
      if (key === 'ArrowDown') {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.(5000);
        const target = player.querySelector('.seek, .player-controls .icon-btn');
        if (target) focusElement(target, { scroll: false });
        updateHintBar();
        return;
      }
      if (isBackKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvBack?.();
        updateHintBar();
        return;
      }
    } else {
      if (currentFocus && currentFocus.classList.contains('seek') && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.(5000);
        const mult = seekMultiplier(key, e.repeat);
        const delta = (key === 'ArrowLeft' ? -1 : 1) * getSeekStep() * mult;
        player.__tvSeek?.(delta, { mult });
        return;
      }
      if (isBackKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvBack?.();
        updateHintBar();
        return;
      }
      if (isNavKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.(5000);
        const next = findNext(currentFocus, key, player);
        if (next) focusElement(next, { scroll: false });
        return;
      }
      if (isSelectKey && currentFocus && player.contains(currentFocus)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        currentFocus.click();
        return;
      }
    }
    return;
  }

  // Вне плеера: быстрые клавиши пульта (страницы, Home, Search, Menu)
  if (!hasModal) {
    if (key === 'ChannelDown' || key === 'PageDown') {
      e.preventDefault();
      e.stopImmediatePropagation();
      pageJump(1);
      return;
    }
    if (key === 'ChannelUp' || key === 'PageUp') {
      e.preventDefault();
      e.stopImmediatePropagation();
      pageJump(-1);
      return;
    }
    if (key === 'BrowserHome' || key === 'Guide') {
      const homeBtn = document.querySelector('#rail .nav-item[data-tab="home"]');
      if (homeBtn) { e.preventDefault(); homeBtn.click(); return; }
    }
    if (key === 'BrowserSearch' || key === 'F2') {
      const sb = document.querySelector('.searchbar');
      if (sb) { e.preventDefault(); sb.click(); return; }
    }
    if (isMenuKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (currentFocus?.matches?.(CARD_CTX_SEL) && triggerContextMenu(currentFocus)) return;
      const rail = document.getElementById('rail');
      if (rail && isVisible(rail)) {
        if (currentFocus && rail.contains(currentFocus)) {
          const next = findNext(currentFocus, 'ArrowRight', activeScope());
          if (next) focusElement(next);
        } else {
          const activeNav = rail.querySelector('.nav-item.active') || rail.querySelector('.nav-item');
          if (activeNav) focusElement(activeNav);
        }
      }
      return;
    }
  }

  // Пространственная D-pad навигация
  if (isNavKey) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const scope = activeScope();
    const next = findNext(currentFocus, key, scope);
    if (next) focusElement(next);
    return;
  }

  // Выбор элемента (OK / Enter) + долгое нажатие на карточке аниме для контекстного меню
  if (isSelectKey && currentFocus && isVisible(currentFocus)) {
    if (e.isTrusted && currentFocus.matches(CARD_CTX_SEL)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      resetLongOk();
      const target = currentFocus;
      longOk.el = target;
      longOk.timer = setTimeout(() => {
        if (longOk.el === target && isVisible(target)) {
          longOk.fired = true;
          triggerContextMenu(target);
        }
      }, 460);
      return;
    }
    if (!/^(BUTTON|A|INPUT|SELECT)$/.test(currentFocus.tagName)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      activateElement(currentFocus);
    }
    return;
  }

  if (isBackKey && key !== 'Escape') {
    e.preventDefault();
    if (typeof window.__anixBack === 'function') {
      window.__anixBack();
    } else {
      (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      if (!document.querySelector('.backdrop:not(.closing), .popover:not(.closing)') && Number(document.body.dataset.depth || 1) > 1) {
        history.back();
      }
    }
  }
}

function handleTvKeyUp(e) {
  if (e.key === holdSeek.dir) resetHoldSeek();
  const isSelectKey = e.key === 'Enter' || e.key === ' ' || e.key === 'Select';
  if (isSelectKey && longOk.el) {
    const target = longOk.el;
    const wasLong = longOk.fired;
    resetLongOk();
    if (!wasLong && isTvModeActive() && isVisible(target)) {
      target.click();
    }
  }
}

function ensureInitialFocus() {
  if (!isTvModeActive()) {
    updateHintBar();
    return;
  }
  const scope = activeScope();
  if (currentFocus && scope.contains(currentFocus) && isVisible(currentFocus)) {
    updateHintBar();
    return;
  }
  while (scopeRestoreStack.length) {
    const saved = scopeRestoreStack.pop();
    if (saved && scope.contains(saved) && isVisible(saved)) {
      focusElement(saved, { scroll: !saved.closest('.player-overlay') });
      return;
    }
  }
  const scr = document.body.dataset.screen;
  const mem = scr && screenFocusMemory.get(scr);
  if (mem && scope.contains(mem) && isVisible(mem)) { focusElement(mem); return; }
  const cands = collectCandidates(scope);
  const first = cands.find((c) => c.el.closest('#viewport'))?.el || cands[0]?.el;
  if (first) focusElement(first);
  else updateHintBar();
}

// Нативный мост для кнопки Меню/Инфо на пульте Android TV (MainActivity.kt)
window.__anixTvMenu = () => {
  if (!isTvModeActive()) return false;
  const player = activePlayer();
  if (player && !document.querySelector('.backdrop:not(.closing)')) {
    player.__tvQuickMenu?.('auto');
    updateHintBar();
    return true;
  }
  if (currentFocus?.matches?.(CARD_CTX_SEL) && triggerContextMenu(currentFocus)) return true;
  const rail = document.getElementById('rail');
  if (rail && isVisible(rail)) {
    const activeNav = rail.querySelector('.nav-item.active') || rail.querySelector('.nav-item');
    if (activeNav) { focusElement(activeNav); return true; }
  }
  return false;
};

export function initTvNavigation() {
  if (initialized) return;
  initialized = true;

  document.addEventListener('keydown', handleTvKey, true);
  document.addEventListener('keyup', handleTvKeyUp, true);
  window.addEventListener('blur', () => { resetHoldSeek(); resetLongOk(); });

  document.addEventListener('pointerdown', clearFocusVisual, { passive: true });
  window.addEventListener('screen-shown', () => setTimeout(ensureInitialFocus, 60));
  window.addEventListener('tv-hints-changed', updateHintBar);
  window.addEventListener('layout-changed', () => {
    if (isTvModeActive()) setTimeout(ensureInitialFocus, 60);
    else clearFocusVisual();
    updateHintBar();
  });

  window.addEventListener('player-skip-shown', (ev) => {
    if (!isTvModeActive()) return;
    const hasModal = !!document.querySelector('.backdrop:not(.closing), .popover:not(.closing), .player-menu');
    if (hasModal) return;
    const btn = ev.detail?.btn;
    if (btn && isVisible(btn)) {
      if (currentFocus && currentFocus !== btn) scopeRestoreStack.push(currentFocus);
      focusElement(btn, { scroll: false });
    }
    updateHintBar();
  });
  window.addEventListener('player-skip-hidden', () => {
    if (!isTvModeActive()) return;
    const player = activePlayer();
    if (currentFocus && currentFocus.closest('.skip-row')) {
      currentFocus.classList.remove('tv-focus');
      currentFocus = null;
      if (player && !player.classList.contains('idle')) {
        const playBtn = player.querySelector('.player-controls .icon-btn, .seek');
        if (playBtn && isVisible(playBtn)) focusElement(playBtn, { scroll: false });
      }
    }
    updateHintBar();
  });

  // Лёгкий наблюдатель только за прямыми оверлеями body (диалоги, поповеры, плеер, iv) — 0% CPU при скролле
  let lastScope = null;
  let mutRaf = 0;
  const OVERLAY_SEL = '.backdrop, .popover, .player-overlay, .player-menu, .iv';
  const onDomShift = () => {
    mutRaf = 0;
    if (!isTvModeActive()) return;
    const scope = activeScope();
    if (scope !== lastScope) {
      const enteringModal = scope.matches('.backdrop, .popover, .player-menu, .iv');
      if (enteringModal && currentFocus && isVisible(currentFocus) && !scope.contains(currentFocus)) {
        scopeRestoreStack.push(currentFocus);
      }
      lastScope = scope;
    }
    if (currentFocus && (!scope.contains(currentFocus) || !isVisible(currentFocus))) {
      const preferred = scope.querySelector('.p-ep.cur, .pop-item.on, .sheet-item.checked, .pm-opt.on');
      if (preferred && isVisible(preferred)) {
        focusElement(preferred, { scroll: true });
      } else if (scopeRestoreStack.length && !scope.matches('.backdrop, .popover, .player-menu, .iv')) {
        ensureInitialFocus();
      } else {
        const first = collectCandidates(scope)[0]?.el;
        if (first) focusElement(first, { scroll: !scope.matches('.player-overlay') });
      }
    }
    updateHintBar();
  };

  const hasOverlay = (nodes) => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType === 1 && n.matches?.(OVERLAY_SEL)) return true;
    }
    return false;
  };
  new MutationObserver((records) => {
    if (!isTvModeActive() || mutRaf) return;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (hasOverlay(r.addedNodes) || hasOverlay(r.removedNodes)) {
        mutRaf = requestAnimationFrame(onDomShift);
        return;
      }
    }
  }).observe(document.body, { childList: true });

  updateHintBar();
}
