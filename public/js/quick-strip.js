// Адаптивная стеклянная лента быстрого доступа к закладкам:
// - по умолчанию ('auto'):
//   * боковая панель (side) на широких экранах — внутри #rail сразу под кнопками;
//   * верхняя панель (top) на широких экранах — внутри #topnav справа от кнопок;
//   * нижняя панель / док / капсульный док, а также вертикальные телефоны — выезжающая стеклянная полоса у левого края;
// - пользователь может выбрать любое своё положение ('left' | 'right' | 'bottom' | 'top'),
//   отдельный размер (75–140%, не зависящий от общего масштаба интерфейса) и закрепление (pin).
// На ПК выезжает по наведению, на телефоне — тапом или свайпом по стеклянному язычку у края экрана.
import { h, icon, img, sheet, cssZoom, localSize, animationsOff } from './ui.js';
import { A, auth } from './api.js';
import { prefs } from './store.js';
import { openRelease } from './screens/common.js';
import { getCustomFilter, formToRequest } from './screens/home.js';
import { touch } from './platform.js';

export const QUICK_STRIP_LISTS = [
  ['1', 'Смотрю', 'var(--green)'],
  ['2', 'В планах', 'var(--purple)'],
  ['3', 'Просмотрено', 'var(--blue)'],
  ['4', 'Отложено', 'var(--yellow)'],
  ['5', 'Брошено', 'var(--red)'],
  ['fav', 'Избранное', 'var(--carmine)'],
  ['history', 'История', '#f59e0b'],
  ['custom', 'Моя вкладка', '#38bdf8'],
];

export function quickStripListLabel(id) {
  if (id === 'custom') return prefs.get('HOME_CUSTOM_FILTER_TAB_NAME') || 'Моя вкладка';
  const entry = QUICK_STRIP_LISTS.find((x) => x[0] === id);
  return entry ? entry[1] : QUICK_STRIP_LISTS[0][1];
}

export const QUICK_STRIP_POSITIONS = [
  ['auto', 'Авто'],
  ['left', 'Слева'],
  ['right', 'Справа'],
  ['bottom', 'Снизу'],
  ['top', 'Сверху'],
];

export const QUICK_STRIP_SCALE_MIN = 75;
export const QUICK_STRIP_SCALE_MAX = 140;
export const QUICK_STRIP_SCALE_STEP = 5;
export const QUICK_STRIP_SCALE_PRESETS = [
  [85, 'Компактно'],
  [100, 'Обычно'],
  [115, 'Крупно'],
  [130, 'Максимум'],
];

const VALID_POS = new Set(['auto', 'left', 'right', 'bottom', 'top']);
const FLOATING_MODES = new Set(['left', 'right', 'bottom', 'top']);
const CACHE_TTL = 2 * 60 * 1000;
const listCache = new Map(); // `${uid}:${listId}` -> { at, items, inflight }

let stripEl = null;
let popEl = null;
let popTimer = 0;
let currentMode = 'hidden'; // 'hidden' | 'rail' | 'topnav' | 'left' | 'right' | 'bottom' | 'top'
let currentScreen = '';
let currentItems = [];
let lastLoadKey = '';
let stripOpen = false;
let closeTimer = 0;
let introDone = false;
let introActive = false;
let introTimer = 0;
let introEndTimer = 0;
let introRaf = 0;
let previewOnSettings = false;

export function clampQuickStripScale(v) {
  const n = Math.round(Number(v) / QUICK_STRIP_SCALE_STEP) * QUICK_STRIP_SCALE_STEP;
  if (!Number.isFinite(n)) return 100;
  return Math.max(QUICK_STRIP_SCALE_MIN, Math.min(QUICK_STRIP_SCALE_MAX, n));
}

export function getQuickStripScale() {
  return clampQuickStripScale(prefs.get('QUICK_STRIP_SCALE') ?? 100);
}

export function applyQuickStripScale(pct = getQuickStripScale()) {
  const s = clampQuickStripScale(pct);
  document.documentElement.style.setProperty('--qs-scale', String(s / 100));
  try { localStorage.setItem('anixart.qstrip.scale', String(s)); } catch { /* ignore */ }
  return s;
}

export function setQuickStripScale(pct) {
  const s = clampQuickStripScale(pct);
  prefs.set('QUICK_STRIP_SCALE', s);
  applyQuickStripScale(s);
  window.dispatchEvent(new CustomEvent('quick-strip-changed'));
  return s;
}

export function getQuickStripPos() {
  const raw = String(prefs.get('QUICK_STRIP_POS') || 'auto');
  return VALID_POS.has(raw) ? raw : 'auto';
}

export function setQuickStripPos(pos) {
  const next = VALID_POS.has(pos) ? pos : 'auto';
  prefs.set('QUICK_STRIP_POS', next);
  window.dispatchEvent(new CustomEvent('quick-strip-changed'));
  return next;
}

export function isQuickStripPinned() {
  return !!prefs.get('QUICK_STRIP_PINNED');
}

export function setQuickStripPinned(on) {
  const next = !!on;
  cancelIntro();
  prefs.set('QUICK_STRIP_PINNED', next);
  if (stripEl) setStripOpen(next);
  window.dispatchEvent(new CustomEvent('quick-strip-changed'));
  return next;
}

export function resetQuickStripSettings() {
  cancelIntro();
  prefs.set('QUICK_STRIP_POS', 'auto');
  prefs.set('QUICK_STRIP_SCALE', 100);
  prefs.set('QUICK_STRIP_PINNED', false);
  applyQuickStripScale(100);
  if (stripEl) setStripOpen(false);
  window.dispatchEvent(new CustomEvent('quick-strip-changed'));
}

function activeListId() {
  const v = String(prefs.get('QUICK_STRIP_LIST') || '1');
  return QUICK_STRIP_LISTS.some((x) => x[0] === v) ? v : '1';
}

function activeListMeta() {
  const id = activeListId();
  const entry = QUICK_STRIP_LISTS.find((x) => x[0] === id) || QUICK_STRIP_LISTS[0];
  return [entry[0], quickStripListLabel(entry[0]), entry[2]];
}

function isFloating(mode) {
  return FLOATING_MODES.has(mode);
}

const AUTH_HIDDEN_SCREENS = new Set(['auth', 'signup', 'verify', 'restore', 'restore-verify', 'social-register']);
const FLOAT_HIDDEN_SCREENS = new Set(['comments', 'replies', 'collection-editor']);

function computeMode() {
  if (!prefs.get('QUICK_STRIP_ENABLED')) return 'hidden';
  const listId = activeListId();
  if (!auth.loggedIn && listId !== 'custom') return 'hidden';
  if (AUTH_HIDDEN_SCREENS.has(currentScreen)) return 'hidden';
  if (document.querySelector('.player-overlay:not(.mini)')) return 'hidden';
  const pos = getQuickStripPos();
  const resolveMode = () => {
    if (pos !== 'auto') return pos;
    const root = document.documentElement;
    const rawW = Math.round(window.visualViewport?.width || window.innerWidth || 0);
    const nav = root.dataset.nav || 'side';
    if (nav === 'side') {
      // На узком экране (<= 720px без ТВ-режима) боковая панель схлопывается в нижнюю — выводим выезжающую полосу слева
      if (rawW <= 720 && !root.classList.contains('tv-mode')) return 'left';
      return 'rail';
    }
    if (nav === 'top') {
      if (rawW < 640) return 'left';
      return 'topnav';
    }
    // bottom / dock / capsule (включая вертикальный и горизонтальный телефон) — выезжающая стеклянная полоса слева
    return 'left';
  };
  const mode = resolveMode();
  if (isFloating(mode) && FLOAT_HIDDEN_SCREENS.has(currentScreen)) return 'hidden';
  return mode;
}

function hidePopover() {
  clearTimeout(popTimer);
  if (popEl) {
    popEl.classList.remove('show');
    popEl.setAttribute('aria-hidden', 'true');
  }
}

function showPopover(rel, anchor) {
  if (!popEl || !anchor || !rel || document.querySelector('.backdrop')) return;
  clearTimeout(popTimer);
  const title = rel.title_ru || rel.title_original || '';
  const ep = rel.episodes_released != null
    ? (rel.episodes_total ? `${rel.episodes_released} / ${rel.episodes_total} эп.` : `${rel.episodes_released} эп.`)
    : '';
  popEl.replaceChildren(
    h('div', { class: 'qs-pop-poster' }, img(rel.image, '', title)),
    h('div', { class: 'qs-pop-body' },
      h('div', { class: 'qs-pop-title' }, title),
      ep ? h('div', { class: 'qs-pop-sub' }, ep) : null));
  popEl.classList.add('show');
  popEl.removeAttribute('aria-hidden');

  const z = cssZoom(popEl);
  const r = anchor.getBoundingClientRect();
  const rl = r.left / z; const rr = r.right / z; const rt = r.top / z; const rb = r.bottom / z;
  const rw = r.width / z; const rh = r.height / z;
  const sz = localSize(popEl);
  const pw = sz.w || 244;
  const ph = sz.h || 88;
  const vw = window.innerWidth / z;
  const vh = window.innerHeight / z;
  let left; let top;
  if (currentMode === 'topnav' || currentMode === 'top') {
    left = Math.max(10, Math.min(vw - pw - 10, rl + (rw - pw) / 2));
    top = Math.min(vh - ph - 10, rb + 10);
  } else if (currentMode === 'bottom') {
    left = Math.max(10, Math.min(vw - pw - 10, rl + (rw - pw) / 2));
    top = Math.max(10, rt - ph - 10);
  } else if (currentMode === 'right') {
    left = Math.max(10, rl - pw - 12);
    top = Math.max(10, Math.min(vh - ph - 10, rt + (rh - ph) / 2));
  } else {
    // rail и left расположены у левого края — карточка раскрывается вправо
    left = Math.min(vw - pw - 10, rr + 12);
    top = Math.max(10, Math.min(vh - ph - 10, rt + (rh - ph) / 2));
  }
  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top = `${Math.round(top)}px`;
}

function syncRootFlags() {
  const root = document.documentElement;
  const active = currentMode !== 'hidden' && currentItems.length > 0;
  const floating = active && isFloating(currentMode);
  const pinned = floating && isQuickStripPinned();
  root.dataset.qstrip = active ? currentMode : 'off';
  root.dataset.qstripOpen = floating && (stripOpen || pinned) ? '1' : '0';
  root.dataset.qstripPinned = pinned ? '1' : '0';
}

function cancelIntro() {
  clearTimeout(introTimer);
  clearTimeout(introEndTimer);
  cancelAnimationFrame(introRaf);
  introTimer = 0;
  introEndTimer = 0;
  introRaf = 0;
  introActive = false;
  if (stripEl) stripEl.classList.remove('qs-intro', 'qs-folding', 'qs-handle-ping');
}

function isPreviewing() {
  return previewOnSettings && currentScreen === 'settings';
}

function maybeRunStartupIntro(mode) {
  if (introDone || !stripEl || !isFloating(mode) || !currentItems.length || currentScreen === 'settings' || previewOnSettings) return;
  introDone = true;
  // Закреплённая панель остаётся на месте без стартовой анимации сворачивания
  if (isQuickStripPinned() || animationsOff()) return;
  introActive = true;
  stripEl.classList.add('qs-intro');
  setStripOpen(false);
  introRaf = requestAnimationFrame(() => {
    introRaf = requestAnimationFrame(() => {
      introRaf = 0;
      if (!introActive || !stripEl || !isFloating(currentMode) || isQuickStripPinned()) { cancelIntro(); return; }
      setStripOpen(true);
      introTimer = setTimeout(() => {
        introTimer = 0;
        if (!introActive || !stripEl || !isFloating(currentMode) || isQuickStripPinned()) { cancelIntro(); return; }
        if (stripEl.matches(':hover') || stripEl.contains(document.activeElement)) { cancelIntro(); return; }
        stripEl.classList.add('qs-folding', 'qs-handle-ping');
        setStripOpen(false);
        introEndTimer = setTimeout(() => { cancelIntro(); }, 950);
      }, 1580);
    });
  });
}

function setStripOpen(open) {
  if (!stripEl) return;
  const pinned = isQuickStripPinned();
  stripOpen = (pinned || isPreviewing()) ? true : !!open;
  stripEl.classList.toggle('qs-open', stripOpen);
  stripEl.classList.toggle('qs-pinned', pinned);
  if (!stripOpen) hidePopover();
  syncRootFlags();
}

function scheduleClose(ms = 240) {
  clearTimeout(closeTimer);
  if (isQuickStripPinned() || isPreviewing() || !isFloating(currentMode)) return;
  closeTimer = setTimeout(() => {
    if (!stripEl || isQuickStripPinned() || isPreviewing() || !isFloating(currentMode)) return;
    if (stripEl.matches(':hover') || stripEl.contains(document.activeElement)) return;
    setStripOpen(false);
  }, ms);
}

function attachEdgeSwipe(handleEl, trayEl, mode) {
  let sx = 0; let sy = 0; let active = false;
  handleEl.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
    active = true;
  }, { passive: true });
  handleEl.addEventListener('touchmove', (e) => {
    if (!active || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - sx;
    const dy = e.touches[0].clientY - sy;
    const open = (mode === 'left' && dx > 16)
      || (mode === 'right' && dx < -16)
      || (mode === 'bottom' && dy < -16)
      || (mode === 'top' && dy > 16);
    if (open) {
      active = false;
      cancelIntro();
      setStripOpen(true);
    }
  }, { passive: true });
  handleEl.addEventListener('touchend', () => { active = false; }, { passive: true });
  handleEl.addEventListener('touchcancel', () => { active = false; }, { passive: true });

  let tsx = 0; let tsy = 0; let tActive = false;
  trayEl.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || isQuickStripPinned() || isPreviewing()) return;
    tsx = e.touches[0].clientX;
    tsy = e.touches[0].clientY;
    tActive = true;
  }, { passive: true });
  trayEl.addEventListener('touchend', (e) => {
    if (!tActive || isQuickStripPinned() || isPreviewing()) { tActive = false; return; }
    tActive = false;
    const pt = e.changedTouches?.[0];
    if (!pt) return;
    const dx = pt.clientX - tsx;
    const dy = pt.clientY - tsy;
    const close = (mode === 'left' && dx < -34 && Math.abs(dx) > Math.abs(dy) * 1.35)
      || (mode === 'right' && dx > 34 && Math.abs(dx) > Math.abs(dy) * 1.35)
      || (mode === 'bottom' && dy > 34 && Math.abs(dy) > Math.abs(dx) * 1.35)
      || (mode === 'top' && dy < -34 && Math.abs(dy) > Math.abs(dx) * 1.35);
    if (close) setStripOpen(false);
  }, { passive: true });
  trayEl.addEventListener('touchcancel', () => { tActive = false; }, { passive: true });
}

function placeStrip(mode) {
  if (!stripEl) return;
  const rail = document.getElementById('rail');
  const topnav = document.getElementById('topnav');
  const app = document.getElementById('app');
  if (mode === 'rail' && rail) {
    if (stripEl.parentElement !== rail || rail.lastElementChild !== stripEl) rail.append(stripEl);
  } else if (mode === 'topnav' && topnav) {
    if (stripEl.parentElement !== topnav || topnav.lastElementChild !== stripEl) topnav.append(stripEl);
  } else if (isFloating(mode) && app) {
    if (stripEl.parentElement !== app || app.lastElementChild !== stripEl) app.append(stripEl);
  }
  const floating = isFloating(mode);
  stripEl.classList.toggle('qs-rail', mode === 'rail');
  stripEl.classList.toggle('qs-topnav', mode === 'topnav');
  stripEl.classList.toggle('qs-float', floating);
  stripEl.classList.toggle('qs-left', mode === 'left');
  stripEl.classList.toggle('qs-right', mode === 'right');
  stripEl.classList.toggle('qs-bottom', mode === 'bottom');
  stripEl.classList.toggle('qs-top', mode === 'top');
  if (floating) setStripOpen(isQuickStripPinned() || stripOpen);
  else {
    stripOpen = false;
    stripEl.classList.remove('qs-open', 'qs-pinned');
    syncRootFlags();
  }
}

function openListPicker() {
  hidePopover();
  const cur = activeListId();
  sheet('Быстрая лента закладок', QUICK_STRIP_LISTS.map(([id, , dot]) => {
    const locked = !auth.loggedIn && id !== 'custom';
    return {
      label: quickStripListLabel(id),
      sub: locked ? 'Доступно после входа в аккаунт' : undefined,
      disabled: locked,
      dot,
      checked: id === cur,
      onClick: () => {
        prefs.set('QUICK_STRIP_LIST', id);
        window.dispatchEvent(new CustomEvent('quick-strip-changed'));
      },
    };
  }));
}

function render() {
  if (!stripEl) return;
  hidePopover();
  const mode = computeMode();
  currentMode = mode;
  if (mode === 'hidden' || !currentItems.length) {
    cancelIntro();
    stripEl.hidden = true;
    stripEl.classList.remove('qs-rail', 'qs-topnav', 'qs-float', 'qs-left', 'qs-right', 'qs-bottom', 'qs-top', 'qs-open', 'qs-pinned');
    syncRootFlags();
    return;
  }
  if (!isFloating(mode)) cancelIntro();

  placeStrip(mode);
  stripEl.hidden = false;
  const [, listLabel, listColor] = activeListMeta();
  const floating = isFloating(mode);
  const isHorizontal = mode === 'topnav' || mode === 'top' || mode === 'bottom';
  const pinned = isQuickStripPinned();

  const switchBtn = h('button', {
    class: 'qs-switch',
    type: 'button',
    title: `Список: ${listLabel} (нажмите, чтобы сменить)`,
    'aria-label': `Список: ${listLabel}`,
    onclick: openListPicker,
  },
  h('span', { class: 'qs-dot', style: { background: listColor } }),
  mode === 'topnav' ? h('span', { class: 'qs-switch-lbl' }, listLabel) : null,
  mode === 'topnav' ? icon('ic_arrow_drop_down', 'xs') : null);

  const itemsWrap = h('div', { class: 'qs-items', role: 'list' }, currentItems.map((rel) => {
    const title = rel.title_ru || rel.title_original || '';
    const btn = h('button', {
      class: 'qs-item',
      type: 'button',
      role: 'listitem',
      'aria-label': title,
      onclick: () => { hidePopover(); if (floating && !isQuickStripPinned()) setStripOpen(false); openRelease(rel); },
    }, img(rel.image, 'qs-img', title));

    if (!touch) {
      btn.addEventListener('pointerenter', () => {
        clearTimeout(popTimer);
        popTimer = setTimeout(() => showPopover(rel, btn), 100);
      });
      btn.addEventListener('pointerleave', hidePopover);
    } else {
      let holdTimer = 0;
      btn.addEventListener('pointerdown', () => {
        clearTimeout(holdTimer);
        holdTimer = setTimeout(() => showPopover(rel, btn), 320);
      }, { passive: true });
      const cancelHold = () => { clearTimeout(holdTimer); };
      btn.addEventListener('pointerup', cancelHold, { passive: true });
      btn.addEventListener('pointercancel', cancelHold, { passive: true });
      btn.addEventListener('pointermove', cancelHold, { passive: true });
    }
    btn.addEventListener('focus', () => { if (floating) setStripOpen(true); showPopover(rel, btn); });
    btn.addEventListener('blur', hidePopover);
    return btn;
  }));

  itemsWrap.addEventListener('scroll', hidePopover, { passive: true });
  if (isHorizontal) {
    itemsWrap.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && itemsWrap.scrollWidth > itemsWrap.clientWidth) {
        itemsWrap.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
  }

  const divider = mode === 'rail' || mode === 'topnav'
    ? h('span', { class: 'qs-divider', 'aria-hidden': 'true' })
    : null;

  const pinBtn = floating ? h('button', {
    class: `qs-pin ${pinned ? 'on' : ''}`,
    type: 'button',
    title: pinned ? 'Скрывать автоматически' : 'Закрепить панель',
    'aria-label': pinned ? 'Скрывать автоматически' : 'Закрепить панель',
    'aria-pressed': String(pinned),
    onclick: (e) => {
      e.stopPropagation();
      setQuickStripPinned(!isQuickStripPinned());
    },
  }, icon('ic_pin', 'xs')) : null;

  const handleBtn = floating ? h('button', {
    class: 'qs-handle',
    type: 'button',
    title: `Быстрые закладки: ${listLabel}`,
    'aria-label': `Быстрые закладки: ${listLabel}`,
    onclick: (e) => {
      e.stopPropagation();
      cancelIntro();
      setStripOpen(true);
    },
  },
  h('span', { class: 'qs-handle-dot', style: { background: listColor } }),
  h('span', { class: 'qs-handle-bar', 'aria-hidden': 'true' })) : null;

  const tray = h('div', { class: 'qs-tray' }, switchBtn, itemsWrap, pinBtn);
  if (floating && handleBtn) attachEdgeSwipe(handleBtn, tray, mode);
  stripEl.replaceChildren(...[divider, handleBtn, tray].filter(Boolean));
  syncRootFlags();
  maybeRunStartupIntro(mode);
}

async function loadList(force = false) {
  const mode = computeMode();
  currentMode = mode;
  if (mode === 'hidden') {
    if (stripEl) stripEl.hidden = true;
    syncRootFlags();
    return;
  }
  const uid = auth.profileId || 'me';
  const listId = activeListId();
  const customFilter = listId === 'custom' ? getCustomFilter() : null;
  const cfSig = listId === 'custom' ? `:${customFilter ? JSON.stringify(customFilter) : 'default'}` : '';
  const key = `${uid}:${listId}${cfSig}`;
  const cached = listCache.get(key);
  if (!force && cached && !cached.inflight && Date.now() - cached.at < CACHE_TTL) {
    currentItems = cached.items;
    lastLoadKey = key;
    render();
    return;
  }
  if (cached?.inflight) {
    await cached.inflight;
    return;
  }

  let promise;
  if (listId === 'fav') promise = A.favorites(0, 1, 0);
  else if (listId === 'history') promise = A.history(0);
  else if (listId === 'custom') promise = A.filter(0, formToRequest(customFilter), true);
  else promise = A.profileList(Number(listId), 0, 1, 0);

  const req = promise
    .then((r) => {
      const items = (r?.content || []).filter((x) => x && x.id).slice(0, 24);
      listCache.set(key, { at: Date.now(), items, inflight: null });
      if (activeListId() === listId && (auth.profileId || 'me') === uid) {
        currentItems = items;
        lastLoadKey = key;
        render();
      }
    })
    .catch(() => {
      listCache.delete(key);
      if (lastLoadKey !== key) {
        currentItems = [];
        render();
      }
    });

  listCache.set(key, { at: 0, items: cached?.items || [], inflight: req });
  await req;
}

export function refreshQuickStrip(force = false) {
  if (!stripEl) return;
  if (force) listCache.clear();
  loadList(force);
}

export function initQuickStrip() {
  if (stripEl) return;
  applyQuickStripScale();
  currentScreen = document.body.dataset.screen || '';
  stripEl = h('aside', { id: 'quick-strip', class: 'quick-strip', hidden: true, 'aria-label': 'Быстрые закладки' });
  popEl = h('div', { class: 'qs-pop', role: 'tooltip', 'aria-hidden': 'true' });
  document.body.append(popEl);

  if (!touch) {
    stripEl.addEventListener('pointerenter', () => {
      if (introActive) cancelIntro();
      if (!isFloating(currentMode)) return;
      clearTimeout(closeTimer);
      setStripOpen(true);
    });
    stripEl.addEventListener('pointerleave', () => {
      if (!isFloating(currentMode)) return;
      scheduleClose(240);
    });
  }
  stripEl.addEventListener('pointerdown', () => { if (introActive) cancelIntro(); }, { passive: true });
  stripEl.addEventListener('focusin', () => { if (introActive) cancelIntro(); });
  stripEl.addEventListener('focusout', () => {
    if (!isFloating(currentMode)) return;
    scheduleClose(180);
  });
  document.addEventListener('pointerdown', (e) => {
    if (!isFloating(currentMode) || !stripOpen || isQuickStripPinned() || isPreviewing()) return;
    if (stripEl.contains(e.target)) return;
    if (introActive) cancelIntro();
    setStripOpen(false);
  }, { passive: true });

  let resizeTimer = 0;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const next = computeMode();
      if (next !== currentMode) {
        if (next !== 'hidden' && !currentItems.length) loadList(false);
        else render();
      } else {
        hidePopover();
      }
    }, 90);
  };

  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  window.addEventListener('viewport-orientation-changed', onResize);
  window.addEventListener('layout-changed', () => {
    const next = computeMode();
    if (next !== 'hidden' && !currentItems.length) loadList(false);
    else render();
  });
  window.addEventListener('nav-rebuilt', () => {
    if (currentMode !== 'hidden' && currentItems.length) render();
  });
  window.addEventListener('uiscale-changed', onResize);
  window.addEventListener('quick-strip-changed', () => {
    applyQuickStripScale();
    loadList(false);
  });
  window.addEventListener('release-changed', () => {
    listCache.clear();
    if (computeMode() !== 'hidden') loadList(true);
  });
  window.addEventListener('custom-filter-changed', () => {
    for (const k of [...listCache.keys()]) if (k.includes(':custom')) listCache.delete(k);
    if (activeListId() === 'custom' && computeMode() !== 'hidden') loadList(true);
  });
  const onHistoryEvent = () => {
    if (activeListId() !== 'history') return;
    for (const k of [...listCache.keys()]) if (k.endsWith(':history')) listCache.delete(k);
    if (computeMode() !== 'hidden') loadList(true);
  };
  for (const ev of ['watch-updated', 'watch-changed', 'watch-synced', 'player-closed']) {
    window.addEventListener(ev, onHistoryEvent);
  }
  window.addEventListener('auth-changed', () => {
    listCache.clear();
    currentItems = [];
    lastLoadKey = '';
    loadList(true);
  });
  window.addEventListener('quick-strip-preview', (e) => {
    const next = !!e.detail?.active;
    previewOnSettings = next;
    if (next && introActive) cancelIntro();
    if (!next && !isQuickStripPinned()) stripOpen = false;
    if (isFloating(currentMode)) setStripOpen(next ? true : isQuickStripPinned());
  });
  window.addEventListener('screen-shown', (e) => {
    currentScreen = e.detail?.name || document.body.dataset.screen || '';
    if (currentScreen !== 'settings' && previewOnSettings) {
      previewOnSettings = false;
      if (!isQuickStripPinned() && isFloating(currentMode)) setStripOpen(false);
    }
    if (currentScreen === 'settings' && introActive) cancelIntro();
    const next = computeMode();
    if (next !== currentMode) {
      if (next !== 'hidden' && !currentItems.length) loadList(false);
      else render();
    } else {
      hidePopover();
    }
  });

  // Скрываем полосу при открытии встроенного полноэкранного плеера и сразу возвращаем при сворачивании в мини-плеер
  let playerClassMo = null;
  let watchedPlayer = null;
  const syncForPlayer = () => {
    const next = computeMode();
    if (next !== currentMode) {
      if (next !== 'hidden' && !currentItems.length) loadList(false);
      else render();
    }
  };
  const bindPlayerClassObserver = () => {
    const p = document.querySelector('.player-overlay');
    if (p === watchedPlayer) return;
    if (playerClassMo) { playerClassMo.disconnect(); playerClassMo = null; }
    watchedPlayer = p;
    if (p) {
      playerClassMo = new MutationObserver(syncForPlayer);
      playerClassMo.observe(p, { attributes: true, attributeFilter: ['class'] });
    }
  };
  const hasPlayer = (nodes) => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType === 1 && n.classList?.contains('player-overlay')) return true;
    }
    return false;
  };
  const mo = new MutationObserver((records) => {
    for (let i = 0; i < records.length; i++) {
      if (hasPlayer(records[i].addedNodes) || hasPlayer(records[i].removedNodes)) {
        bindPlayerClassObserver();
        syncForPlayer();
        return;
      }
    }
  });
  mo.observe(document.body, { childList: true });
  bindPlayerClassObserver();

  loadList(false);
}
