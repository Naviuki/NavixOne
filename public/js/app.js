import { h, icon, centerEmpties, toast } from './ui.js';
import { A, auth, forgetRecent } from './api.js';
import { loadStrings, t, prefs, applyTheme } from './store.js';
import { initRouter, switchTab, navigate, TABS, resetAllTabs, backTab } from './router.js';
import { warmCoreScreens } from './screens/index.js';
import { initDragScroll } from './dragscroll.js';
import { preloadLottie, navIcon } from './lottie.js';
import { startupUpdateCheck } from './update.js';
import { initTitlebar } from './titlebar.js';
import { has, touch, haptic, MOBILE, launchLink } from './platform.js';
import { pullToRefresh } from './pull.js';
import { initLinks } from './links.js';
import { initPush } from './push.js';
import { initSync } from './sync.js'; // история просмотра — общая для ПК и телефона
import { hideBarOnScroll } from './hidebar.js';
import {
  initLayout, measureBars, syncDockIndicator, getVisibleNavTabs, syncViewportMetrics, getNavLayout,
  applyLayout, applyGlass, applyNavSize, applyCardSize, applyUiScale, applyAnimations,
} from './layout.js';
import { initTvNavigation } from './tv.js';

let activeTab = '';
let lastNotifCount = 0;
let capsuleSyncTimer = 0;
let lastNavLayout = '';

function buildNav(container, withLogo) {
  if (!container) return;
  container.replaceChildren();
  if (withLogo) container.append(h('div', { class: 'logo' }, icon('logo', 'logo')));
  const isBottom = container.id === 'bottomnav';
  const host = isBottom ? h('div', { class: 'dock-pill' }) : container;
  if (isBottom) {
    host.append(h('span', { class: 'dock-indicator', 'aria-hidden': 'true' }));
    container.append(host);
  }
  for (const n of getVisibleNavTabs()) {
    const label = n.label || t(n.titleKey);
    const isActive = n.tab === activeTab;
    const btn = h('button', {
      type: 'button',
      class: `nav-item${isActive ? ' active' : ''}`,
      dataset: { tab: n.tab },
      title: label,
      'aria-label': label,
      'aria-current': isActive ? 'page' : null,
      onclick: () => switchTab(n.tab),
    },
    h('span', { class: 'pill' }, icon(n.icon, 'off'), navIcon(n.tab, n.iconOn, 'on')), // залитая — с жестом «выбрано» (lottie.js)
    h('span', { class: 'nav-lbl' }, label));
    if (activeTab) btn.dataset.seen = '1';
    host.append(btn);
  }
  if (isBottom) {
    container.append(h('button', {
      class: 'dock-search-btn',
      type: 'button',
      title: t('search_bar_text') || 'Поиск',
      'aria-label': t('search_bar_text') || 'Поиск',
      onclick: () => navigate('search', {}),
    }, icon('ic_search')));
  }
}

function paintNotifBadge(n) {
  lastNotifCount = n || 0;
  document.querySelectorAll('.nav-item[data-tab="profile"] .dot').forEach((d) => d.remove());
  if (lastNotifCount > 0) {
    document.querySelectorAll('.nav-item[data-tab="profile"]').forEach((b) => b.append(h('span', { class: 'dot' }, lastNotifCount > 99 ? '99+' : String(lastNotifCount))));
  }
  window.dispatchEvent(new CustomEvent('notif-count-updated', { detail: { count: lastNotifCount } }));
}

function rebuildAllNavs() {
  lastNavLayout = getNavLayout();
  buildNav(document.getElementById('rail'), true);
  buildNav(document.getElementById('topnav'), true);
  buildNav(document.getElementById('bottomnav'), false);
  paintNotifBadge(lastNotifCount);
  const vis = getVisibleNavTabs().map((x) => x.tab);
  const keepProfileInCapsule = lastNavLayout === 'capsule' && activeTab === 'profile';
  if (activeTab && vis.length && !vis.includes(activeTab) && !keepProfileInCapsule) {
    switchTab(vis[0]);
  } else {
    syncDockIndicator(false);
  }
  window.dispatchEvent(new CustomEvent('nav-rebuilt'));
}

function onTabChange(tab) {
  activeTab = tab;
  try { sessionStorage.setItem('anixart.lastTab', tab); } catch { /* ignore */ }
  document.querySelectorAll('.nav-item').forEach((b) => {
    const on = b.dataset.tab === tab;
    // жест «выбрано» — только при переходе на вкладку (не при запуске и не при повторном выборе той же)
    if (on && !b.classList.contains('active') && b.dataset.seen) b.querySelector('.lt.on')?.select();
    b.dataset.seen = '1';
    b.classList.toggle('active', on); // иконки переключает CSS (.nav-item.active .ic.on)
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  syncDockIndicator(true);
  if (document.documentElement.dataset.nav === 'capsule') {
    clearTimeout(capsuleSyncTimer);
    requestAnimationFrame(() => syncDockIndicator(true));
    capsuleSyncTimer = setTimeout(() => syncDockIndicator(true), 280);
  }
}

async function refreshNotifBadge() {
  if (!auth.loggedIn) { paintNotifBadge(0); return; }
  try {
    const r = await A.notifCount();
    paintNotifBadge(r.count || 0);
  } catch { /* ignore */ }
}

// Диагностика живости DOM для мобильных WebView (Android/iOS при возврате из фона)
window.__anixAlive = () => {
  const vp = document.getElementById('viewport');
  return !!(vp && vp.childElementCount > 0 && document.body && document.body.offsetHeight > 0);
};

async function main() {
  applyTheme();
  initTitlebar(); // шапка окна в приложении для Windows: полоса и кнопки окна в цвет экрана
  if (prefs.get('ECONOMY_MODE')) document.documentElement.classList.add('economy'); // режим экономии: без анимаций
  if (prefs.get('REDUCED_FX')) document.documentElement.classList.add('reduced-fx'); // упрощённые эффекты: без blur/теней
  initDragScroll(); // ЛКМ + движение = прокрутка, как пальцем в мобильном приложении
  // Показываем рамку фокуса только при реальной навигации с клавиатуры — клики мышью и касания её мгновенно снимают
  const clearKbdFocus = () => document.documentElement.classList.remove('kbd-nav');
  document.addEventListener('pointerdown', clearKbdFocus, { capture: true, passive: true });
  document.addEventListener('mousedown', clearKbdFocus, { capture: true, passive: true });
  document.addEventListener('touchstart', clearKbdFocus, { capture: true, passive: true });
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Tab') {
      document.documentElement.classList.add('kbd-nav');
    } else if (/^Arrow(Up|Down|Left|Right)$/.test(e.key)) {
      const tag = document.activeElement?.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        document.documentElement.classList.add('kbd-nav');
      }
    }
  }, true);
  const pressed = (el) => el.closest('button, a, label, [role="button"], [role="tab"], .menu-item') || el;
  let lastClick = null;
  document.addEventListener('click', (e) => {
    const was = lastClick; const el = pressed(e.target);
    if (e.isTrusted) lastClick = el;
    if (e.detail > 1 && was && (was === el || !was.isConnected) && !e.target.closest('.player-overlay, input, textarea, select, [contenteditable]')) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  document.addEventListener('animationend', (e) => {
    if (/^(content-in|card-in|screen-fade|screen-forward|screen-back)$/.test(e.animationName) && !e.target.classList.contains('screen')) e.target.classList.add('appeared');
  }, true);
  await loadStrings();
  initLayout(); // стиль панели, Жидкое стекло, масштаб, размер карточек и режим Android TV — до сборки кнопок
  // Восстановление вкладки после перезапуска WebView (или первая доступная видимая вкладка)
  const visTabs = getVisibleNavTabs().map((x) => x.tab);
  let startTab = visTabs[0] || TABS[0];
  try {
    const savedTab = sessionStorage.getItem('anixart.lastTab');
    if (savedTab && visTabs.includes(savedTab)) startTab = savedTab;
  } catch { /* ignore */ }
  activeTab = startTab;
  rebuildAllNavs();
  window.addEventListener('nav-tabs-changed', rebuildAllNavs);
  window.addEventListener('layout-changed', (e) => {
    const nextNav = e.detail?.nav || getNavLayout();
    if (nextNav !== lastNavLayout) rebuildAllNavs();
  });
  initTvNavigation(); // пространственная навигация D-pad / пульта и поддержка клавиатуры на Android
  initRouter(document.getElementById('viewport'), onTabChange);
  window.__anixTabBack = backTab; // системная «Назад» на корне вкладки (android/web/shim.js)
  if (touch) pullToRefresh(document.getElementById('viewport')); // обновление свайпом вниз (телефон)
  if (MOBILE) window.addEventListener('screen-shown', hideBarOnScroll(document.getElementById('viewport'))); // шапка прячется при прокрутке
  document.addEventListener('contextmenu', (e) => setTimeout(() => { if (e.defaultPrevented) haptic('long'); }), true);
  centerEmpties(document.getElementById('viewport')); // пустые экраны — по центру окна (ui.js)

  switchTab(startTab);
  requestAnimationFrame(() => {
    measureBars();
    syncDockIndicator(false);
  });

  // Мягкое обновление метрик и перерисовка при возврате окна из фона (Web / Desktop / Mobile)
  let lastBadgeSync = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestAnimationFrame(() => {
        syncViewportMetrics();
        measureBars();
        syncDockIndicator(false);
      });
      const now = Date.now();
      if (now - lastBadgeSync >= 20000) {
        lastBadgeSync = now;
        refreshNotifBadge();
      }
    }
  });

  initLinks(); // ссылки на Anixart — в приложении (links.js)
  if (MOBILE && window.anixartNative?.onDeepLink) {
    const diag = (u) => { if (/^(?:anixdesktop|navix):\/\/upscale-diag/.test(u || '')) import('./upscale/diag.js').then((m) => m.runDiag()).catch((e) => window.__anixLog?.(`diag: ${e && e.message}`)); };
    window.anixartNative.onDeepLink(diag); launchLink().then(diag);
  }
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 120));
  // Фоновые подсистемы и некритичные панели подгружаются после первой отрисовки — первый экран появляется мгновенно
  requestAnimationFrame(() => {
    A.toggles().then((tg) => { prefs.applyToggles(tg); window.__toggles = tg; }).catch(() => {});
    refreshNotifBadge();
    import('./quick-continue.js').then((m) => m.initQuickContinue()).catch(() => {});
    import('./quick-strip.js').then((m) => m.initQuickStrip()).catch(() => {});
    import('./downloads/manager.js').then((m) => m.initDownloads()).catch(() => {});
    if (!prefs.get('ECONOMY_MODE') && !prefs.get('REDUCED_FX') && prefs.get('SEASON_MODE') !== 'off' && prefs.get('WINTER_MODE') !== 'off') {
      import('./winter.js').then((m) => m.initWinter()).catch(() => {});
    }
    initPush(); // телефон: уведомления Anixart системными (push.js)
    initOfflineBanner();
    try { initSync(); } catch { /* история с других устройств — дополнение: без неё приложение работает как раньше */ }
  });
  idle(() => {
    warmCoreScreens(); // мягкий прогрев основных вкладок в idle-простое (на слабых ПК пропускается)
    if (!prefs.get('ECONOMY_MODE') && !prefs.get('REDUCED_FX') && prefs.get('UI_ANIMATIONS') !== false) {
      preloadLottie(); // анимации интерфейса — заранее, в простое
    }
    preloadIcons(); // иконки страницы аниме и шапок — заранее
    if (!window.anixartNative) {
      import('./sw-register.js').then((m) => m.initServiceWorker()).catch(() => {}); // кэш для браузерной веб-версии (ПК и телефоны)
    }
  });
  setTimeout(startupUpdateCheck, 2200); // вышла ли новая версия — когда первый экран загрузился (update.js)
  setInterval(() => { if (document.visibilityState === 'visible') refreshNotifBadge(); }, 120000);
}

// Баннер оффлайн-режима: появляется при потере соединения (navigator.onLine или Service Worker)
// и кратко сообщает о восстановлении сети.
function initOfflineBanner() {
  let banner = null;
  let hideTimer = 0;
  let isOffline = navigator.onLine === false;

  const ensureBanner = () => {
    if (banner && banner.isConnected) return banner;
    const dot = h('span', { class: 'net-dot', 'aria-hidden': 'true' });
    const text = h('span', { class: 'net-txt' });
    banner = h('div', { class: 'net-banner', role: 'status', 'aria-live': 'polite' }, dot, text);
    banner._txt = text;
    document.body.append(banner);
    return banner;
  };

  const showState = (offline, reason = '') => {
    clearTimeout(hideTimer);
    if (offline) {
      isOffline = true;
      const el = ensureBanner();
      el._txt.textContent = reason === 'timeout'
        ? 'Слабое соединение — работаем из кэша'
        : 'Нет соединения — показаны кэшированные данные';
      el.classList.remove('online');
      el.classList.add('offline');
      requestAnimationFrame(() => el.classList.add('show'));
      return;
    }
    if (!isOffline) return;
    isOffline = false;
    const el = ensureBanner();
    el._txt.textContent = 'Соединение восстановлено';
    el.classList.remove('offline');
    el.classList.add('online', 'show');
    hideTimer = setTimeout(() => el.classList.remove('show'), 2600);
  };

  window.addEventListener('offline', () => showState(true, 'offline'));
  window.addEventListener('online', () => showState(false, 'online'));
  window.addEventListener('sw-net-status', (ev) => {
    const d = ev?.detail || {};
    if (d.offline) showState(true, d.reason || 'sw');
    else if (navigator.onLine !== false) showState(false, 'sw-ok');
  });

  if (navigator.onLine === false) {
    setTimeout(() => { if (navigator.onLine === false) showState(true, 'offline'); }, 350);
  }
}

// Защита от необработанных промисов: сетевые сбои и отмены (AbortError) не превращаются в системные ошибки
window.addEventListener('unhandledrejection', (e) => {
  const err = e.reason;
  if (!err) return;
  if (err.name === 'AbortError' || err.status === 502 || err.status === 503 || err.status === 504) {
    e.preventDefault();
  }
});

function preloadIcons() {
  const names = [
    'logo', 'ic_home', 'ic_home_filled', 'ic_discover', 'ic_discover_filled', 'ic_bookmarks', 'ic_bookmarks_filled',
    'ic_feed', 'ic_feed_filled', 'ic_profile', 'ic_profile_filled', 'ic_ai', 'ic_ai_filled', 'ic_back',
    'ic_more', 'ic_search', 'ic_bell', 'ic_settings', 'ic_person_add', 'ic_favorite_border', 'ic_favorite',
    'ic_comment_outline', 'ic_play', 'ic_episodes', 'ic_schedule', 'ic_studio', 'ic_source', 'ic_tune_variant',
    'ic_voice', 'ic_calendar', 'ic_star_rate', 'ic_info_outline', 'ic_chevron_end', 'ic_group', 'ic_collection',
    'ic_collection_add', 'ic_export_variant', 'ic_sort', 'ic_close',
  ];
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 48));
  let idx = 0;
  const pump = () => {
    const end = Math.min(idx + 8, names.length);
    for (; idx < end; idx++) {
      const i = new Image();
      i.decoding = 'async';
      i.src = `/icons/${names[idx]}.svg`;
    }
    if (idx < names.length) idle(pump, { timeout: 900 });
  };
  pump();
}

// Мгновенное применение изменений настроек между вкладками/окнами и при возврате эффектов без перезапуска
const maybeLoadWinter = () => {
  if (!prefs.get('ECONOMY_MODE') && !prefs.get('REDUCED_FX') && prefs.get('SEASON_MODE') !== 'off' && prefs.get('WINTER_MODE') !== 'off') {
    import('./winter.js').then((m) => m.initWinter()).catch(() => {});
  }
};
const maybeLoadLottie = () => {
  if (!prefs.get('ECONOMY_MODE') && !prefs.get('REDUCED_FX') && prefs.get('UI_ANIMATIONS') !== false) {
    preloadLottie();
  }
};
window.addEventListener('effects-changed', () => { maybeLoadWinter(); maybeLoadLottie(); });
window.addEventListener('animations-changed', () => { maybeLoadLottie(); });
window.addEventListener('pref-storage-changed', (e) => {
  const k = e.detail?.key || '*';
  const all = k === '*';
  if (all || k === 'ECONOMY_MODE') {
    const on = !!prefs.get('ECONOMY_MODE');
    document.documentElement.classList.toggle('economy', on);
    window.dispatchEvent(new CustomEvent('animations-changed', { detail: { enabled: !on && prefs.get('UI_ANIMATIONS') !== false } }));
    window.dispatchEvent(new CustomEvent('effects-changed', { detail: { economy: on } }));
  }
  if (all || k === 'REDUCED_FX') {
    const on = !!prefs.get('REDUCED_FX');
    document.documentElement.classList.toggle('reduced-fx', on);
    try { localStorage.setItem('anixart.reducedfx.resolved', on ? '1' : '0'); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent('effects-changed', { detail: { reducedFx: on } }));
  }
  if (all || k === 'UI_ANIMATIONS') applyAnimations();
  if (all || k.startsWith('GLASS_')) applyGlass();
  if (all || k === 'NAV_LAYOUT' || k === 'TV_MODE' || k === 'COMPACT_NAV') applyLayout();
  if (all || k === 'NAV_SIZE' || k === 'NAV_SCALE') applyNavSize();
  if (all || k === 'CARD_SIZE' || k === 'CARD_SCALE') applyCardSize();
  if (all || k === 'UI_SCALE') applyUiScale();
  if (all || k === 'NAV_TABS' || k === 'NAV_TABS_CAPSULE') rebuildAllNavs();
  if (all || k === 'VIEW_TYPE') window.dispatchEvent(new CustomEvent('view-type-changed', { detail: { viewType: prefs.get('VIEW_TYPE') || 0 } }));
  if (all || k === 'TV_HINTS') {
    document.documentElement.classList.toggle('no-tv-hints', prefs.get('TV_HINTS') === false);
    window.dispatchEvent(new CustomEvent('tv-hints-changed'));
  }
  if (all || k === 'PLAYER_UI_CONFIG') {
    import('./player-ui.js').then((m) => window.dispatchEvent(new CustomEvent('player-ui-changed', { detail: m.getPlayerUi() }))).catch(() => {});
  }
  if (all || k === 'SEASON_MODE' || k === 'WINTER_MODE') maybeLoadWinter();
  if (all || k === 'FORCE_SHOULD_USE_MIRROR_URLS') {
    forgetRecent();
    window.dispatchEvent(new CustomEvent('mirror-changed', { detail: { enabled: !!prefs.get('FORCE_SHOULD_USE_MIRROR_URLS') } }));
  }
});
window.addEventListener('sw-updated', () => {
  toast('Обновление загружено — новые модули уже активны', { ok: true, ms: 3400 });
});

window.addEventListener('auth-changed', () => { resetAllTabs(); refreshNotifBadge(); });
window.addEventListener('notifications-read', () => paintNotifBadge(0));
main();
