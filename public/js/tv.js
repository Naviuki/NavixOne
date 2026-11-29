// Пространственная навигация с пульта (D-pad) и адаптация под Android TV.
// Работает автоматически в режиме Android TV (настройка «Авто» на ТВ-устройствах или «Вкл»),
// а также при управлении стрелками с пульта.
import { isTvModeActive } from './layout.js';
import { getSeekStep } from './hotkeys.js';
import { markHardwareKeyboard } from './platform.js';

const FOCUSABLE = [
  'button:not(:disabled)',
  'a[href]',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
  '.nav-item',
  '.tab',
  '.settings-tab',
  '.menu-item:not(.off)',
  '.sheet-item:not(:disabled)',
  '.release-card',
  '.release-row',
  '.ep-row',
  '.type-row',
  '.collection-card',
  '.banner',
  '.tile',
  '.searchbar',
  '.chip',
  '.wchip',
  '.p-chip:not(:disabled)',
  '.p-ep',
  '.pm-row:not(:disabled)',
  '.pm-head',
  '.pop-item:not(:disabled)',
].join(',');

let currentFocus = null;
let initialized = false;
const screenFocusMemory = new Map();

function isVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden || el.closest('[hidden], .closing, [inert]')) return false;
  const st = getComputedStyle(el);
  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 4 && r.height > 4;
}

// Верхний активный слой интерфейса (фокус-ловушка для диалогов, поповеров, меню плеера и плеера)
function activeScope() {
  const dlg = [...document.querySelectorAll('.backdrop:not(.closing)')].pop();
  if (dlg) return dlg;
  const pop = [...document.querySelectorAll('.popover:not(.closing)')].pop();
  if (pop) return pop;
  const pm = document.querySelector('.player-menu');
  if (pm && isVisible(pm)) return pm;
  const player = document.querySelector('.player-overlay:not(.mini):not(.pip)');
  if (player) return player;
  return document.getElementById('app') || document.body;
}

function candidatesIn(scope) {
  return [...scope.querySelectorAll(FOCUSABLE)].filter((el) => {
    if (el.closest('.switch')) return false;
    return isVisible(el);
  });
}

function clearFocusVisual() {
  if (currentFocus) currentFocus.classList.remove('tv-focus');
  currentFocus = null;
}

export function focusElement(el, { scroll = true } = {}) {
  if (!el || !isVisible(el)) return false;
  if (currentFocus && currentFocus !== el) currentFocus.classList.remove('tv-focus');
  if (!el.hasAttribute('tabindex') && !/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
    el.setAttribute('tabindex', '-1');
  }
  currentFocus = el;
  el.classList.add('tv-focus');
  try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
  if (scroll) {
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); } catch {
      try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* ignore */ }
    }
  }
  const scr = document.body.dataset.screen;
  if (scr && el.closest('#viewport')) screenFocusMemory.set(scr, el);
  return true;
}

function findNext(from, dir, scope) {
  const list = candidatesIn(scope).filter((el) => el !== from);
  if (!list.length) return null;
  if (!from || !scope.contains(from) || !isVisible(from)) {
    return list.find((el) => el.classList.contains('active') || el.classList.contains('cur')) || list[0];
  }
  const a = from.getBoundingClientRect();
  const acx = a.left + a.width / 2;
  const acy = a.top + a.height / 2;

  let best = null;
  let bestScore = Infinity;

  for (const el of list) {
    const b = el.getBoundingClientRect();
    const bcx = b.left + b.width / 2;
    const bcy = b.top + b.height / 2;
    const dx = bcx - acx;
    const dy = bcy - acy;

    let primary = 0;
    let ortho = 0;
    let overlap = false;

    if (dir === 'ArrowRight') {
      if (dx <= 4) continue;
      primary = Math.max(0, b.left - a.right) + dx * 0.25;
      ortho = Math.abs(dy);
      overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0;
    } else if (dir === 'ArrowLeft') {
      if (dx >= -4) continue;
      primary = Math.max(0, a.left - b.right) + Math.abs(dx) * 0.25;
      ortho = Math.abs(dy);
      overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0;
    } else if (dir === 'ArrowDown') {
      if (dy <= 4) continue;
      primary = Math.max(0, b.top - a.bottom) + dy * 0.25;
      ortho = Math.abs(dx);
      overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0;
    } else if (dir === 'ArrowUp') {
      if (dy >= -4) continue;
      primary = Math.max(0, a.top - b.bottom) + Math.abs(dy) * 0.25;
      ortho = Math.abs(dx);
      overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0;
    } else {
      continue;
    }

    // Элементы в одной строке/колонке получают существенный приоритет
    const penalty = overlap ? ortho * 0.8 : ortho * 3.2 + 240;
    const score = primary + penalty;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

function isTextInput(el) {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') {
    const t = (el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'range', 'button', 'submit'].includes(t);
  }
  return !!el.isContentEditable;
}

function handleTvKey(e) {
  const key = e.key;
  const tvActive = isTvModeActive();
  const isNavKey = key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight';
  const isSelectKey = key === 'Enter' || key === ' ' || key === 'Select';
  const isBackKey = key === 'Escape' || key === 'Backspace' || key === 'GoBack' || key === 'BrowserBack';

  // Любое нажатие аппаратных стрелок/клавиш отмечаем для player.js на Android
  if (e.isTrusted && (isNavKey || isSelectKey || (e.code && e.code !== 'Unidentified'))) {
    markHardwareKeyboard();
  }

  if (!tvActive) return;

  // Не мешаем вводу текста (кроме стрелок вверх/вниз для выхода из поля и Escape)
  const ae = document.activeElement;
  if (isTextInput(ae)) {
    if (key === 'Escape') { ae.blur(); e.preventDefault(); }
    return;
  }

  // Плеер на весь экран: отдельное, максимально удобное управление пультом
  const player = document.querySelector('.player-overlay:not(.mini):not(.pip)');
  const hasModal = !!document.querySelector('.backdrop:not(.closing), .popover:not(.closing), .player-menu');
  if (player && !hasModal) {
    const isIdle = player.classList.contains('idle');
    if (isIdle) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        // Прямая перемотка на настроенный шаг без показа лишнего фокуса
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvSeek?.(key === 'ArrowLeft' ? -getSeekStep() : getSeekStep());
        return;
      }
      if (isSelectKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvTogglePlay?.();
        return;
      }
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.();
        const target = player.querySelector('.player-controls .icon-btn, .seek');
        if (target) focusElement(target, { scroll: false });
        return;
      }
      if (isBackKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvBack?.();
        return;
      }
    } else {
      // Панель плеера открыта: навигация пультом по кнопкам, на таймлайне ←/→ перематывают
      if (currentFocus && currentFocus.classList.contains('seek') && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvSeek?.(key === 'ArrowLeft' ? -getSeekStep() : getSeekStep());
        return;
      }
      if (isBackKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvBack?.();
        return;
      }
      if (isNavKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.();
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

  // Навигация вне плеера (или внутри диалога/меню)
  if (isNavKey) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const scope = activeScope();
    const next = findNext(currentFocus, key, scope);
    if (next) focusElement(next);
    return;
  }

  if (isSelectKey && currentFocus && isVisible(currentFocus)) {
    // На нативных кнопках Enter сам кликнет, но для div-карточек и элементов списка вызываем click явно
    if (!/^(BUTTON|A|INPUT|SELECT)$/.test(currentFocus.tagName)) {
      e.preventDefault();
      currentFocus.click();
    }
    return;
  }

  if (isBackKey && key !== 'Escape') {
    // Backspace / GoBack как «Назад» на пульте Android TV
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

function ensureInitialFocus() {
  if (!isTvModeActive()) return;
  const scope = activeScope();
  if (currentFocus && scope.contains(currentFocus) && isVisible(currentFocus)) return;
  const scr = document.body.dataset.screen;
  const mem = scr && screenFocusMemory.get(scr);
  if (mem && scope.contains(mem) && isVisible(mem)) { focusElement(mem); return; }
  const first = candidatesIn(scope).find((el) => el.closest('#viewport')) || candidatesIn(scope)[0];
  if (first) focusElement(first);
}

export function initTvNavigation() {
  if (initialized) return;
  initialized = true;
  // Захватываем на фазе capture до локальных обработчиков, чтобы пульт в TV-режиме всегда предсказуемо работал
  document.addEventListener('keydown', handleTvKey, true);
  // При касании/клике мышью убираем визуальное кольцо ТВ-фокуса
  document.addEventListener('pointerdown', clearFocusVisual, { passive: true });
  window.addEventListener('screen-shown', () => setTimeout(ensureInitialFocus, 60));
  window.addEventListener('layout-changed', () => {
    if (isTvModeActive()) setTimeout(ensureInitialFocus, 60);
    else clearFocusVisual();
  });
  // Диалоги и поповеры автоматически получают фокус при появлении в TV-режиме
  new MutationObserver(() => {
    if (!isTvModeActive()) return;
    const scope = activeScope();
    if (currentFocus && !scope.contains(currentFocus)) {
      const first = candidatesIn(scope)[0];
      if (first) focusElement(first);
    }
  }).observe(document.body, { childList: true });
}
