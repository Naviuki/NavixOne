// Кастомизация навигации (сбоку / снизу / плавающий док / сверху) и режим Android TV.
// Следит за фактическими размерами панелей (--bottomnav-h, --topnav-h), чтобы тосты, мини-плеер и липкие шапки
// никогда не перекрывали навигацию и системные кнопки окна Windows.
import { prefs } from './store.js';
import { ANDROID, MOBILE, allowedNavLayouts, defaultNavLayout, resolveTvMode } from './platform.js';

export const NAV_LABELS = {
  side: 'Боковая панель',
  bottom: 'Нижняя панель',
  dock: 'Плавающий док',
  top: 'Верхняя панель',
};

export const NAV_DESC = {
  side: 'Классическая боковая панель слева',
  bottom: 'Панель во всю ширину внизу экрана',
  dock: 'Компактная парящая панель над контентом',
  top: 'Навигация в верхней части окна',
};

const listeners = new Set();
export const onLayoutChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

export function isTvModeActive() {
  return resolveTvMode(prefs.get('TV_MODE') || 'auto');
}

export function effectiveNavLayout() {
  const tv = isTvModeActive();
  const allowed = allowedNavLayouts(tv);
  const saved = prefs.get('NAV_LAYOUT');
  if (saved && saved !== 'auto' && allowed.includes(saved)) return saved;
  return defaultNavLayout(tv);
}
export const getNavLayout = effectiveNavLayout;

export function setNavLayout(mode) {
  prefs.set('NAV_LAYOUT', mode);
  applyLayout();
}

export function setTvMode(mode) {
  prefs.set('TV_MODE', mode);
  applyLayout();
}

function measureBars() {
  const root = document.documentElement;
  const nav = root.dataset.nav || 'side';
  const bn = document.getElementById('bottomnav');
  const tn = document.getElementById('topnav');
  const bnH = bn && bn.offsetHeight ? bn.offsetHeight : 0;
  // Плавающий док поднят над нижним краем экрана — тост и мини-плеер должны вставать выше него
  const dockExtra = nav === 'dock' && bnH > 0 ? 18 : 0;
  root.style.setProperty('--bottomnav-h', `${bnH + dockExtra}px`);
  const tnH = tn && tn.offsetHeight ? tn.offsetHeight : 0;
  root.style.setProperty('--topnav-h', `${tnH}px`);
}

export function applyLayout() {
  const root = document.documentElement;
  const tv = isTvModeActive();
  const nav = effectiveNavLayout();
  root.dataset.nav = nav;
  root.classList.toggle('tv-mode', tv);
  root.classList.toggle('no-tv-hints', prefs.get('TV_HINTS') === false);
  const compactAllowed = nav === 'bottom' || nav === 'dock';
  root.classList.toggle('compact-nav', compactAllowed && !!prefs.get('COMPACT_NAV'));
  // Быстрый кэш для скрипта в index.html до загрузки модулей (без FOUC)
  try {
    localStorage.setItem('anixart.nav.resolved', nav);
    localStorage.setItem('anixart.tv.resolved', tv ? '1' : '0');
  } catch { /* ignore */ }
  requestAnimationFrame(measureBars);
  const detail = { nav, tv, android: ANDROID, mobile: MOBILE };
  listeners.forEach((fn) => { try { fn(detail); } catch { /* ignore */ } });
  window.dispatchEvent(new CustomEvent('layout-changed', { detail }));
  return detail;
}

export function initLayout() {
  const bn = document.getElementById('bottomnav');
  const tn = document.getElementById('topnav');
  const ro = new ResizeObserver(measureBars);
  if (bn) ro.observe(bn);
  if (tn) ro.observe(tn);
  window.addEventListener('resize', measureBars);
  applyLayout();
}
