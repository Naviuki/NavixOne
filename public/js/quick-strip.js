// Адаптивная лента быстрого доступа к закладкам: показывает компактные постеры из выбранного списка
// на широких и горизонтальных экранах (сверху над контентом или вертикальной полосой справа при верхней
// навигации / в горизонтальной ориентации телефона). При наведении показывает всплывающую карточку с постером и названием.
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
let currentMode = 'hidden'; // 'hidden' | 'top' | 'side'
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
  // В горизонтальной ориентации на компактной высоте или при верхней панели — вертикальная полоса справа
  if (nav === 'top' || hPx < 540) return 'side';
  return 'top';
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

  const r = anchor.getBoundingClientRect();
  const pr = popEl.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left; let top;
  if (currentMode === 'side') {
    left = Math.max(10, r.left - pr.width - 10);
    top = Math.max(10, Math.min(vh - pr.height - 10, r.top + (r.height - pr.height) / 2));
  } else {
    left = Math.max(10, Math.min(vw - pr.width - 10, r.left + (r.width - pr.width) / 2));
    top = Math.min(vh - pr.height - 10, r.bottom + 10);
  }
  popEl.style.left = `${Math.round(left)}px`;
  popEl.style.top = `${Math.round(top)}px`;
}

function placeStrip(mode) {
  if (!stripEl) return;
  const app = document.getElementById('app');
  const main = document.getElementById('main');
  const vp = document.getElementById('viewport');
  if (mode === 'side') {
    if (app && stripEl.parentElement !== app) app.append(stripEl);
  } else if (main && vp && (stripEl.parentElement !== main || stripEl.nextElementSibling !== vp)) {
    main.insertBefore(stripEl, vp);
  }
  stripEl.classList.toggle('qs-top', mode === 'top');
  stripEl.classList.toggle('qs-side', mode === 'side');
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
    document.documentElement.dataset.qstrip = 'off';
    return;
  }

  placeStrip(mode);
  stripEl.hidden = false;
  const [, listLabel, listColor] = activeListMeta();

  const switchBtn = h('button', {
    class: 'qs-switch',
    type: 'button',
    title: `Список: ${listLabel} (нажмите, чтобы сменить)`,
    'aria-label': `Список: ${listLabel}`,
    onclick: openListPicker,
  },
  h('span', { class: 'qs-dot', style: { background: listColor } }),
  mode === 'top' ? h('span', { class: 'qs-switch-lbl' }, listLabel) : null,
  mode === 'top' ? icon('ic_arrow_drop_down', 'xs') : null);

  const itemsWrap = h('div', { class: 'qs-items', role: 'list' }, currentItems.map((rel) => {
    const title = rel.title_ru || rel.title_original || '';
    const btn = h('button', {
      class: 'qs-item',
      type: 'button',
      role: 'listitem',
      'aria-label': title,
      onclick: () => { hidePopover(); openRelease(rel); },
    }, img(rel.image, 'qs-img', title));

    if (!touch) {
      btn.addEventListener('pointerenter', () => {
        clearTimeout(popTimer);
        popTimer = setTimeout(() => showPopover(rel, btn), 110);
      });
      btn.addEventListener('pointerleave', hidePopover);
    }
    btn.addEventListener('focus', () => showPopover(rel, btn));
    btn.addEventListener('blur', hidePopover);
    return btn;
  }));

  itemsWrap.addEventListener('scroll', hidePopover, { passive: true });
  if (mode === 'top') {
    itemsWrap.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && itemsWrap.scrollWidth > itemsWrap.clientWidth) {
        itemsWrap.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
  }

  stripEl.replaceChildren(switchBtn, itemsWrap);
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
  stripEl = h('aside', { id: 'quick-strip', class: 'quick-strip', hidden: true, 'aria-label': 'Быстрые закладки' });
  popEl = h('div', { class: 'qs-pop', role: 'tooltip', 'aria-hidden': 'true' });
  document.body.append(popEl);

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
    currentScreen = e.detail?.name || '';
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
