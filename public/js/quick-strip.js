// Адаптивная стеклянная лента быстрого доступа к закладкам:
// - при боковой панели (side): вертикально прямо внутри #rail сразу за основными кнопками навигации;
// - при верхней панели (top): горизонтально прямо внутри #topnav справа от основных кнопок;
// - при нижней панели, плавающем и капсульном доке (bottom/dock/capsule): отдельной стеклянной
//   вертикальной полосой у левого края экрана (на широких и горизонтальных экранах).
// При наведении (или долгом нажатии на сенсоре) показывает всплывающую стеклянную карточку с постером и названием.
import { h, icon, img, sheet } from './ui.js';
import { A, auth } from './api.js';
import { prefs } from './store.js';
import { openRelease } from './screens/common.js';
import { touch } from './platform.js';

export const QUICK_STRIP_LISTS = [
  ['1', 'Смотрю', 'var(--green)'],
  ['2', 'В планах', 'var(--purple)'],
  ['3', 'Просмотрено', 'var(--blue)'],
  ['4', 'Отложено', 'var(--yellow)'],
  ['5', 'Брошено', 'var(--red)'],
  ['fav', 'Избранное', 'var(--carmine)'],
];

const CACHE_TTL = 2 * 60 * 1000;
const listCache = new Map(); // `${uid}:${listId}` -> { at, items, inflight }

let stripEl = null;
let popEl = null;
let popTimer = 0;
let currentMode = 'hidden'; // 'hidden' | 'rail' | 'topnav' | 'left'
let currentScreen = '';
let currentItems = [];
let lastLoadKey = '';

function activeListId() {
  const v = String(prefs.get('QUICK_STRIP_LIST') || '1');
  return QUICK_STRIP_LISTS.some((x) => x[0] === v) ? v : '1';
}

function activeListMeta() {
  const id = activeListId();
  return QUICK_STRIP_LISTS.find((x) => x[0] === id) || QUICK_STRIP_LISTS[0];
}

function computeMode() {
  if (!prefs.get('QUICK_STRIP_ENABLED')) return 'hidden';
  if (!auth.loggedIn) return 'hidden';
  if (currentScreen === 'auth') return 'hidden';
  const root = document.documentElement;
  const scale = parseFloat(getComputedStyle(root).getPropertyValue('--ui-scale')) || 1;
  const w = Math.floor((window.visualViewport?.width || window.innerWidth || 0) / scale);
  const hPx = Math.floor((window.visualViewport?.height || window.innerHeight || 0) / scale);
  // Только широкие и горизонтальные экраны — на вертикальных телефонах и узких окнах скрыто полностью
  if (w < 640) return 'hidden';
  if (w < 880 && hPx >= w) return 'hidden';
  const nav = root.dataset.nav || 'side';
  if (nav === 'side') {
    // При узком окне (<= 720px без TV-режима) боковая панель схлопывается в нижнюю — выводим слева
    if (w <= 720 && !root.classList.contains('tv-mode')) return 'left';
    return 'rail';
  }
  if (nav === 'top') return 'topnav';
  // bottom / dock / capsule — парящая стеклянная вертикальная полоса у левого края экрана
  return 'left';
}

function hidePopover() {
  clearTimeout(popTimer);
  if (popEl) {
    popEl.classList.remove('show');
    popEl.setAttribute('aria-hidden', 'true');
  }
}

function showPopover(rel, anchor) {
  if (!popEl || !anchor || !rel) return;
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

  const z = parseFloat(document.documentElement.style.zoom) || 1;
  const r = anchor.getBoundingClientRect();
  const rl = r.left / z; const rr = r.right / z; const rt = r.top / z; const rb = r.bottom / z;
  const rw = r.width / z; const rh = r.height / z;
  const pw = popEl.offsetWidth || 244;
  const ph = popEl.offsetHeight || 88;
  const vw = window.innerWidth / z;
  const vh = window.innerHeight / z;
  let left; let top;
  if (currentMode === 'topnav') {
    left = Math.max(10, Math.min(vw - pw - 10, rl + (rw - pw) / 2));
    top = Math.min(vh - ph - 10, rb + 10);
  } else {
    // rail и left расположены у левого края — карточка раскрывается вправо
    left = Math.min(vw - pw - 10, rr + 12);
    top = Math.max(10, Math.min(vh - ph - 10, rt + (rh - ph) / 2));
  }
  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top = `${Math.round(top)}px`;
}

let stripOpen = false;
let closeTimer = 0;

function isPinned() {
  return !!prefs.get('QUICK_STRIP_PINNED');
}

function setStripOpen(open) {
  if (!stripEl) return;
  const pinned = isPinned();
  stripOpen = pinned ? true : !!open;
  stripEl.classList.toggle('qs-open', stripOpen);
  stripEl.classList.toggle('qs-pinned', pinned);
  if (!stripOpen) hidePopover();
}

function scheduleClose(ms = 240) {
  clearTimeout(closeTimer);
  if (isPinned() || currentMode !== 'left') return;
  closeTimer = setTimeout(() => {
    if (!stripEl || isPinned() || currentMode !== 'left') return;
    if (stripEl.matches(':hover') || stripEl.contains(document.activeElement)) return;
    setStripOpen(false);
  }, ms);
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
  } else if (mode === 'left' && app) {
    if (stripEl.parentElement !== app || app.lastElementChild !== stripEl) app.append(stripEl);
  }
  stripEl.classList.toggle('qs-rail', mode === 'rail');
  stripEl.classList.toggle('qs-topnav', mode === 'topnav');
  stripEl.classList.toggle('qs-left', mode === 'left');
  if (mode === 'left') setStripOpen(isPinned() || stripOpen);
  else {
    stripOpen = false;
    stripEl.classList.remove('qs-open', 'qs-pinned');
  }
  document.documentElement.dataset.qstrip = mode === 'hidden' || !currentItems.length ? 'off' : mode;
}

function openListPicker() {
  hidePopover();
  const cur = activeListId();
  sheet('Быстрая лента закладок', QUICK_STRIP_LISTS.map(([id, label, dot]) => ({
    label,
    dot,
    checked: id === cur,
    onClick: () => {
      prefs.set('QUICK_STRIP_LIST', id);
      window.dispatchEvent(new CustomEvent('quick-strip-changed'));
    },
  })));
}

function render() {
  if (!stripEl) return;
  hidePopover();
  const mode = computeMode();
  currentMode = mode;
  if (mode === 'hidden' || !currentItems.length) {
    stripEl.hidden = true;
    stripEl.classList.remove('qs-rail', 'qs-topnav', 'qs-left', 'qs-open', 'qs-pinned');
    document.documentElement.dataset.qstrip = 'off';
    return;
  }

  placeStrip(mode);
  stripEl.hidden = false;
  const [, listLabel, listColor] = activeListMeta();
  const isHorizontal = mode === 'topnav';
  const isLeft = mode === 'left';
  const pinned = isPinned();

  const switchBtn = h('button', {
    class: 'qs-switch',
    type: 'button',
    title: `Список: ${listLabel} (нажмите, чтобы сменить)`,
    'aria-label': `Список: ${listLabel}`,
    onclick: openListPicker,
  },
  h('span', { class: 'qs-dot', style: { background: listColor } }),
  isHorizontal ? h('span', { class: 'qs-switch-lbl' }, listLabel) : null,
  isHorizontal ? icon('ic_arrow_drop_down', 'xs') : null);

  const itemsWrap = h('div', { class: 'qs-items', role: 'list' }, currentItems.map((rel) => {
    const title = rel.title_ru || rel.title_original || '';
    const btn = h('button', {
      class: 'qs-item',
      type: 'button',
      role: 'listitem',
      'aria-label': title,
      onclick: () => { hidePopover(); if (isLeft && !isPinned()) setStripOpen(false); openRelease(rel); },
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
    btn.addEventListener('focus', () => { if (isLeft) setStripOpen(true); showPopover(rel, btn); });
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

  const pinBtn = isLeft ? h('button', {
    class: `qs-pin ${pinned ? 'on' : ''}`,
    type: 'button',
    title: pinned ? 'Скрывать автоматически' : 'Закрепить панель',
    'aria-label': pinned ? 'Скрывать автоматически' : 'Закрепить панель',
    'aria-pressed': String(pinned),
    onclick: () => {
      const next = !isPinned();
      prefs.set('QUICK_STRIP_PINNED', next);
      setStripOpen(next);
      render();
    },
  }, icon('ic_pin', 'xs')) : null;

  const handleBtn = isLeft ? h('button', {
    class: 'qs-handle',
    type: 'button',
    title: `Быстрые закладки: ${listLabel}`,
    'aria-label': `Быстрые закладки: ${listLabel}`,
    onclick: (e) => {
      e.stopPropagation();
      setStripOpen(!stripOpen);
    },
  },
  h('span', { class: 'qs-handle-dot', style: { background: listColor } }),
  h('span', { class: 'qs-handle-bar', 'aria-hidden': 'true' })) : null;

  const tray = h('div', { class: 'qs-tray' }, switchBtn, itemsWrap, pinBtn);
  stripEl.replaceChildren(...[divider, handleBtn, tray].filter(Boolean));
}

async function loadList(force = false) {
  const mode = computeMode();
  currentMode = mode;
  if (mode === 'hidden') {
    if (stripEl) stripEl.hidden = true;
    document.documentElement.dataset.qstrip = 'off';
    return;
  }
  const uid = auth.profileId || 'me';
  const listId = activeListId();
  const key = `${uid}:${listId}`;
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

  const req = (listId === 'fav' ? A.favorites(0, 1, 0) : A.profileList(Number(listId), 0, 1, 0))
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
  currentScreen = document.body.dataset.screen || '';
  stripEl = h('aside', { id: 'quick-strip', class: 'quick-strip', hidden: true, 'aria-label': 'Быстрые закладки' });
  popEl = h('div', { class: 'qs-pop', role: 'tooltip', 'aria-hidden': 'true' });
  document.body.append(popEl);

  if (!touch) {
    stripEl.addEventListener('pointerenter', () => {
      if (currentMode !== 'left') return;
      clearTimeout(closeTimer);
      setStripOpen(true);
    });
    stripEl.addEventListener('pointerleave', () => {
      if (currentMode !== 'left') return;
      scheduleClose(240);
    });
  }
  stripEl.addEventListener('focusout', () => {
    if (currentMode !== 'left') return;
    scheduleClose(180);
  });
  document.addEventListener('pointerdown', (e) => {
    if (currentMode !== 'left' || !stripOpen || isPinned()) return;
    if (stripEl.contains(e.target)) return;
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
  window.addEventListener('layout-changed', () => {
    const next = computeMode();
    if (next !== 'hidden' && !currentItems.length) loadList(false);
    else render();
  });
  window.addEventListener('nav-rebuilt', () => {
    if (currentMode !== 'hidden' && currentItems.length) render();
  });
  window.addEventListener('uiscale-changed', onResize);
  window.addEventListener('quick-strip-changed', () => loadList(false));
  window.addEventListener('release-changed', () => {
    listCache.clear();
    if (computeMode() !== 'hidden') loadList(true);
  });
  window.addEventListener('auth-changed', () => {
    listCache.clear();
    currentItems = [];
    lastLoadKey = '';
    loadList(true);
  });
  window.addEventListener('screen-shown', (e) => {
    currentScreen = e.detail?.name || document.body.dataset.screen || '';
    const next = computeMode();
    if (next !== currentMode) {
      if (next !== 'hidden' && !currentItems.length) loadList(false);
      else render();
    } else {
      hidePopover();
    }
  });

  loadList(false);
}
