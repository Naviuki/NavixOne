import { h, icon, centerEmpties } from './ui.js';
import { A, auth } from './api.js';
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
import { initLayout, measureBars, syncDockIndicator, getVisibleNavTabs, syncViewportMetrics, getNavLayout } from './layout.js';
import { initTvNavigation } from './tv.js';
import { initWinter } from './winter.js';
import { initQuickContinue } from './quick-continue.js';
import { initQuickStrip } from './quick-strip.js';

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
    if (/^(content-in|screen-fade|screen-forward|screen-back)$/.test(e.animationName) && !e.target.classList.contains('screen')) e.target.classList.add('appeared');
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
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      requestAnimationFrame(() => {
        syncViewportMetrics();
        measureBars();
        syncDockIndicator(false);
      });
    }
  });

  initLinks(); // ссылки на Anixart — в приложении (links.js)
  initQuickContinue(); // плавающая панель «Продолжить просмотр»
  initQuickStrip(); // адаптивная быстрая лента закладок (широкие и горизонтальные экраны)
  if (MOBILE && window.anixartNative?.onDeepLink) {
    const diag = (u) => { if (/^(?:anixdesktop|navix):\/\/upscale-diag/.test(u || '')) import('./upscale/diag.js').then((m) => m.runDiag()).catch((e) => window.__anixLog?.(`diag: ${e && e.message}`)); };
    window.anixartNative.onDeepLink(diag); launchLink().then(diag);
  }
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 120));
  // Фоновые подсистемы стартуют после первой отрисовки — первый экран появляется мгновенно
  requestAnimationFrame(() => {
    A.toggles().then((tg) => { prefs.applyToggles(tg); window.__toggles = tg; }).catch(() => {});
    refreshNotifBadge();
    initWinter(); // автоматическое зимнее оформление (1 декабря — 31 января)
    initPush(); // телефон: уведомления Anixart системными (push.js)
    try { initSync(); } catch { /* история с других устройств — дополнение: без неё приложение работает как раньше */ }
  });
  idle(() => {
    warmCoreScreens(); // мягкий прогрев основных вкладок в idle-простое (на слабых ПК пропускается)
    if (!prefs.get('ECONOMY_MODE') && !prefs.get('REDUCED_FX') && prefs.get('UI_ANIMATIONS') !== false) {
      preloadLottie(); // анимации интерфейса — заранее, в простое
    }
    preloadIcons(); // иконки страницы аниме и шапок — заранее
  });
  setTimeout(startupUpdateCheck, 2200); // вышла ли новая версия — когда первый экран загрузился (update.js)
  setInterval(refreshNotifBadge, 120000);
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

window.addEventListener('auth-changed', () => { resetAllTabs(); refreshNotifBadge(); });
window.addEventListener('notifications-read', () => paintNotifBadge(0));
main();
