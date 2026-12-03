// Кастомизация навигации (сбоку / снизу / плавающий док / сверху), масштаб интерфейса, анимации и режим Android TV.
// Следит за фактическими размерами панелей (--bottomnav-h, --topnav-h) и пружинным индикатором плавающего дока,
// чтобы контент, тосты, мини-плеер и липкие шапки никогда не перекрывали навигацию и системные кнопки окна.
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
  dock: 'Адаптивный стеклянный док с пружинной анимацией',
  top: 'Навигация в верхней части окна',
};

export const UI_SCALES = [80, 85, 90, 95, 100, 105, 110, 115, 120, 125, 130];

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

export function clampUiScale(v) {
  const n = Math.round(Number(v) / 5) * 5;
  if (!Number.isFinite(n)) return 100;
  return Math.max(80, Math.min(130, n));
}

export function getUiScale() {
  return clampUiScale(prefs.get('UI_SCALE') ?? 100);
}

export function syncViewportMetrics(ratio = getUiScale() / 100) {
  const root = document.documentElement;
  const scale = ratio > 0 ? ratio : 1;
  const rawW = window.visualViewport?.width || window.innerWidth || 360;
  const rawH = window.visualViewport?.height || window.innerHeight || 640;
  const cw = root.clientWidth || 0;
  const ch = root.clientHeight || 0;
  const scaledW = Math.floor(rawW / scale);
  const scaledH = Math.floor(rawH / scale);
  // Берём точную логическую ширину в координатах zoom, чтобы фиксированные панели никогда не выходили за края экрана
  const effW = Math.max(240, cw > 0 ? Math.min(cw, scaledW) : scaledW);
  const effH = Math.max(300, ch > 0 ? Math.min(ch, scaledH) : scaledH);
  root.style.setProperty('--vw', `${effW}px`);
  root.style.setProperty('--vh', `${effH}px`);
  if (effW <= 680) root.dataset.narrow = '1'; else delete root.dataset.narrow;
  if (effW <= 460) root.dataset.compactW = '1'; else delete root.dataset.compactW;
  if (effW <= 355) root.dataset.tinyW = '1'; else delete root.dataset.tinyW;
  return { effW, effH };
}

export function applyUiScale(pct = getUiScale()) {
  const s = clampUiScale(pct);
  const ratio = s / 100;
  const root = document.documentElement;
  root.style.setProperty('--ui-scale', String(ratio));
  if (s === 100) {
    root.style.zoom = '';
    delete root.dataset.scaled;
  } else {
    root.style.zoom = String(ratio);
    root.dataset.scaled = '1';
  }
  syncViewportMetrics(ratio);
  try { localStorage.setItem('anixart.uiscale.resolved', String(s)); } catch { /* ignore */ }
  requestAnimationFrame(() => {
    syncViewportMetrics(ratio);
    measureBars();
    syncDockIndicator(false);
  });
  window.dispatchEvent(new CustomEvent('uiscale-changed', { detail: { scale: s, ratio } }));
  return s;
}

export function setUiScale(pct) {
  const s = clampUiScale(pct);
  prefs.set('UI_SCALE', s);
  return applyUiScale(s);
}

export function getAnimationsEnabled() {
  return prefs.get('UI_ANIMATIONS') !== false && !prefs.get('ECONOMY_MODE');
}

export function applyAnimations(on = prefs.get('UI_ANIMATIONS') !== false) {
  const enabled = !!on;
  document.documentElement.classList.toggle('no-animations', !enabled);
  try { localStorage.setItem('anixart.anim.resolved', enabled ? '1' : '0'); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent('animations-changed', { detail: { enabled } }));
  return enabled;
}

export function setAnimationsEnabled(on) {
  prefs.set('UI_ANIMATIONS', !!on);
  return applyAnimations(!!on);
}

// Скользящий стеклянный индикатор активной вкладки внутри плавающего дока
export function syncDockIndicator(animate = true) {
  const bn = document.getElementById('bottomnav');
  if (!bn) return;
  const ind = bn.querySelector('.dock-indicator');
  if (!ind) return;
  const isDock = document.documentElement.dataset.nav === 'dock';
  const active = bn.querySelector('.nav-item.active');
  if (!isDock || !active || !active.offsetWidth) {
    ind.style.opacity = '0';
    return;
  }
  const x = active.offsetLeft;
  const y = active.offsetTop;
  const w = active.offsetWidth;
  const h = active.offsetHeight;
  const allowAnim = animate && ind.dataset.ready === '1'
    && !document.documentElement.classList.contains('no-animations')
    && !document.documentElement.classList.contains('economy');
  ind.classList.toggle('spring', allowAnim);
  ind.style.width = `${w}px`;
  ind.style.height = `${h}px`;
  ind.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  ind.style.opacity = '1';
  ind.dataset.ready = '1';
}

function measureBars() {
  const root = document.documentElement;
  const nav = root.dataset.nav || 'side';
  const bn = document.getElementById('bottomnav');
  const tn = document.getElementById('topnav');
  const bnH = bn && bn.offsetHeight ? bn.offsetHeight : 0;
  // Плавающий док приподнят над нижним краем экрана (с учётом safe-area на мобильных):
  // оставляем запас, чтобы контент, тост и мини-плеер всегда находились выше дока
  let dockExtra = 0;
  if (nav === 'dock' && bnH > 0) {
    const cs = getComputedStyle(bn);
    const bot = parseFloat(cs.bottom) || 14;
    dockExtra = Math.ceil(bot + 10);
  }
  root.style.setProperty('--bottomnav-h', `${bnH + dockExtra}px`);
  const tnH = tn && tn.offsetHeight ? tn.offsetHeight : 0;
  root.style.setProperty('--topnav-h', `${tnH}px`);
  syncDockIndicator(false);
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
  requestAnimationFrame(() => {
    measureBars();
    syncDockIndicator(false);
  });
  const detail = { nav, tv, android: ANDROID, mobile: MOBILE };
  listeners.forEach((fn) => { try { fn(detail); } catch { /* ignore */ } });
  window.dispatchEvent(new CustomEvent('layout-changed', { detail }));
  return detail;
}

export function initLayout() {
  const bn = document.getElementById('bottomnav');
  const tn = document.getElementById('topnav');
  const onResize = () => {
    syncViewportMetrics();
    measureBars();
  };
  const ro = new ResizeObserver(measureBars);
  if (bn) ro.observe(bn);
  if (tn) ro.observe(tn);
  window.addEventListener('resize', onResize);
  window.visualViewport?.addEventListener('resize', onResize);
  applyAnimations();
  applyUiScale();
  applyLayout();
}
