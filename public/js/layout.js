// Кастомизация навигации (сбоку / снизу / плавающий док / сверху), редактор кнопок панели,
// режим «Жидкое стекло» (пресеты + точные ползунки), масштаб интерфейса, размер карточек и панели,
// анимации и режим Android TV.
import { prefs } from './store.js';
import { localBox, localSize } from './ui.js';
import { ANDROID, MOBILE, APPLE, PLATFORM_ID, has, allowedNavLayouts, defaultNavLayout, resolveTvMode, systemPrefersLiquidGlass, getSystemGlassInfo } from './platform.js';

export const NAV_LABELS = {
  side: 'Боковая панель',
  bottom: 'Нижняя панель',
  dock: 'Плавающий док',
  capsule: 'Капсульный док',
  top: 'Верхняя панель',
};

export const NAV_DESC = {
  side: 'Боковая панель слева в едином стиле темы',
  bottom: 'Закреплённая нижняя панель во всю ширину',
  dock: 'Компактный плавающий док снизу с пружинным индикатором',
  capsule: 'Плавающая капсула с раскрытием вкладки, отдельной кнопкой поиска и компактной шапкой',
  top: 'Горизонтальная панель навигации сверху',
};

export const NAV_SIZE_LABELS = {
  compact: 'Компактная',
  normal: 'Обычная',
  large: 'Крупная',
};

export const CARD_SIZE_LABELS = {
  compact: 'Компактные',
  normal: 'Обычные',
  large: 'Крупные',
};

export const GLASS_PRESET_LABELS = {
  auto: 'Авто (как в системе)',
  off: 'Выкл',
  soft: 'Мягкое стекло',
  liquid: 'Жидкое стекло',
  custom: 'Своя настройка',
};

export const GLASS_PRESETS = {
  off: { blur: 0, alpha: 100, refract: 0, sat: 100 },
  soft: { blur: 12, alpha: 64, refract: 36, sat: 140 },
  liquid: { blur: 18, alpha: 42, refract: 66, sat: 175 },
};

export const GLASS_TINT_PRESETS = [
  { id: 'none', label: 'Бесцветное', color: '' },
  { id: '#8ab4f8', label: 'Лёд', color: '#8ab4f8' },
  { id: '#4f86f7', label: 'Сапфир', color: '#4f86f7' },
  { id: '#34c785', label: 'Изумруд', color: '#34c785' },
  { id: '#a77bfa', label: 'Аметист', color: '#a77bfa' },
  { id: '#f5b041', label: 'Янтарь', color: '#f5b041' },
  { id: '#f04e5c', label: 'Рубин', color: '#f04e5c' },
];

export const DEFAULT_NAV_TABS = [
  { tab: 'home', titleKey: 'home', icon: 'ic_home', iconOn: 'ic_home_filled' },
  { tab: 'discover', titleKey: 'discover', icon: 'ic_discover', iconOn: 'ic_discover_filled' },
  { tab: 'bookmarks', titleKey: 'bookmarks', icon: 'ic_bookmarks', iconOn: 'ic_bookmarks_filled' },
  { tab: 'feed', titleKey: 'feed', icon: 'ic_feed', iconOn: 'ic_feed_filled' },
  { tab: 'profile', titleKey: 'profile', icon: 'ic_profile', iconOn: 'ic_profile_filled' },
  { tab: 'ai', label: 'AI', icon: 'ic_ai', iconOn: 'ic_ai_filled' },
];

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

// ---------- Гибкий размер панели навигации (70%–140%) и карточек аниме (65%–145%) ----------
export const NAV_SCALE_MIN = 70;
export const NAV_SCALE_MAX = 140;
export const NAV_SCALE_STEP = 5;
export const NAV_SCALE_PRESETS = [
  [80, 'Компактная'],
  [100, 'Обычная'],
  [115, 'Крупная'],
  [135, 'Макси'],
];

export function clampNavScale(v) {
  const n = Math.round(Number(v) / NAV_SCALE_STEP) * NAV_SCALE_STEP;
  if (!Number.isFinite(n)) return 100;
  return Math.max(NAV_SCALE_MIN, Math.min(NAV_SCALE_MAX, n));
}

export function getNavScale() {
  try {
    const raw = localStorage.getItem('anixart.pref.NAV_SCALE');
    if (raw != null) return clampNavScale(JSON.parse(raw));
  } catch { /* ignore */ }
  const legacy = prefs.get('NAV_SIZE');
  if (legacy === 'compact') return 85;
  if (legacy === 'large') return 118;
  return clampNavScale(prefs.get('NAV_SCALE') ?? 100);
}

export function navSizeBucket(pct = getNavScale()) {
  if (pct <= 90) return 'compact';
  if (pct >= 112) return 'large';
  return 'normal';
}

export function getNavSize() {
  return navSizeBucket(getNavScale());
}

export function applyNavScale(pct = getNavScale()) {
  const s = clampNavScale(pct);
  const bucket = navSizeBucket(s);
  const root = document.documentElement;
  root.style.setProperty('--nav-scale', (s / 100).toFixed(2));
  root.dataset.navSize = bucket;
  try {
    localStorage.setItem('anixart.navscale.resolved', String(s));
    localStorage.setItem('anixart.navsize.resolved', bucket);
  } catch { /* ignore */ }
  requestAnimationFrame(() => {
    measureBars();
    syncDockIndicator(false);
    setTimeout(() => { measureBars(); syncDockIndicator(false); }, 60);
  });
  window.dispatchEvent(new CustomEvent('nav-scale-changed', { detail: { scale: s, size: bucket } }));
  return s;
}

export function setNavScale(pct) {
  const s = clampNavScale(pct);
  prefs.set('NAV_SCALE', s);
  prefs.set('NAV_SIZE', navSizeBucket(s));
  return applyNavScale(s);
}

export function applyNavSize(size = getNavSize()) {
  if (arguments.length && (size === 'compact' || size === 'normal' || size === 'large')) {
    const mapped = size === 'compact' ? 85 : size === 'large' ? 115 : 100;
    return applyNavScale(mapped);
  }
  return applyNavScale(getNavScale());
}

export function setNavSize(size) {
  const s = size === 'compact' || size === 'large' ? size : 'normal';
  const mapped = s === 'compact' ? 85 : s === 'large' ? 115 : 100;
  setNavScale(mapped);
  return s;
}

export const CARD_SCALE_MIN = 65;
export const CARD_SCALE_MAX = 145;
export const CARD_SCALE_STEP = 5;
export const CARD_SCALE_PRESETS = [
  [75, 'Компактные'],
  [100, 'Обычные'],
  [120, 'Крупные'],
  [140, 'Макси'],
];

export function clampCardScale(v) {
  const n = Math.round(Number(v) / CARD_SCALE_STEP) * CARD_SCALE_STEP;
  if (!Number.isFinite(n)) return 100;
  return Math.max(CARD_SCALE_MIN, Math.min(CARD_SCALE_MAX, n));
}

export function getCardScale() {
  try {
    const raw = localStorage.getItem('anixart.pref.CARD_SCALE');
    if (raw != null) return clampCardScale(JSON.parse(raw));
  } catch { /* ignore */ }
  const legacy = prefs.get('CARD_SIZE');
  if (legacy === 'compact') return 80;
  if (legacy === 'large') return 125;
  return clampCardScale(prefs.get('CARD_SCALE') ?? 100);
}

export function cardSizeBucket(pct = getCardScale()) {
  if (pct <= 88) return 'compact';
  if (pct >= 115) return 'large';
  return 'normal';
}

export function getCardSize() {
  return cardSizeBucket(getCardScale());
}

export function applyCardScale(pct = getCardScale()) {
  const s = clampCardScale(pct);
  const bucket = cardSizeBucket(s);
  const root = document.documentElement;
  root.style.setProperty('--card-scale', (s / 100).toFixed(2));
  root.dataset.cardSize = bucket;
  try {
    localStorage.setItem('anixart.cardscale.resolved', String(s));
    localStorage.setItem('anixart.cardsize.resolved', bucket);
  } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent('cardsize-changed', { detail: { scale: s, size: bucket } }));
  return s;
}

export function setCardScale(pct) {
  const s = clampCardScale(pct);
  prefs.set('CARD_SCALE', s);
  prefs.set('CARD_SIZE', cardSizeBucket(s));
  return applyCardScale(s);
}

export function applyCardSize(size = getCardSize()) {
  if (arguments.length && (size === 'compact' || size === 'normal' || size === 'large')) {
    const mapped = size === 'compact' ? 80 : size === 'large' ? 125 : 100;
    return applyCardScale(mapped);
  }
  return applyCardScale(getCardScale());
}

export function setCardSize(size) {
  const s = size === 'compact' || size === 'large' ? size : 'normal';
  const mapped = s === 'compact' ? 80 : s === 'large' ? 125 : 100;
  setCardScale(mapped);
  return s;
}

// ---------- Редактор кнопок панели навигации (порядок + видимость) ----------
export function availableNavDefs() {
  return DEFAULT_NAV_TABS.filter((n) => n.tab !== 'ai' || has.ai);
}

function navTabsPrefKey(nav = effectiveNavLayout()) {
  return nav === 'capsule' ? 'NAV_TABS_CAPSULE' : 'NAV_TABS';
}

function defaultTabHidden(tab, nav) {
  return nav === 'capsule' && tab === 'profile';
}

export function getNavConfig(nav = effectiveNavLayout()) {
  const defs = availableNavDefs();
  const byTab = new Map(defs.map((d) => [d.tab, d]));
  const saved = prefs.get(navTabsPrefKey(nav));
  const out = [];
  const seen = new Set();
  if (Array.isArray(saved)) {
    for (const entry of saved) {
      const tab = typeof entry === 'string' ? entry : entry?.tab;
      if (!tab || seen.has(tab) || !byTab.has(tab)) continue;
      seen.add(tab);
      out.push({ ...byTab.get(tab), hidden: !!entry?.hidden });
    }
  }
  for (const d of defs) {
    if (!seen.has(d.tab)) out.push({ ...d, hidden: defaultTabHidden(d.tab, nav) });
  }
  // Гарантируем, что хотя бы 2 вкладки видимы (чтобы пользователь не заблокировал навигацию)
  const visible = out.filter((x) => !x.hidden);
  if (visible.length < 2) {
    for (const item of out) {
      if (item.hidden) {
        item.hidden = false;
        if (out.filter((x) => !x.hidden).length >= 2) break;
      }
    }
  }
  return out;
}

export function getVisibleNavTabs(nav = effectiveNavLayout()) {
  return getNavConfig(nav).filter((x) => !x.hidden);
}

export function setNavConfig(items, nav = effectiveNavLayout()) {
  const clean = items.map((x) => ({ tab: x.tab, hidden: !!x.hidden }));
  if (clean.filter((x) => !x.hidden).length < 2) return false;
  prefs.set(navTabsPrefKey(nav), clean);
  window.dispatchEvent(new CustomEvent('nav-tabs-changed', { detail: { tabs: getNavConfig(nav), nav } }));
  requestAnimationFrame(() => { measureBars(); syncDockIndicator(false); });
  return true;
}

export function resetNavConfig(nav = effectiveNavLayout()) {
  prefs.set(navTabsPrefKey(nav), null);
  window.dispatchEvent(new CustomEvent('nav-tabs-changed', { detail: { tabs: getNavConfig(nav), nav } }));
  requestAnimationFrame(() => { measureBars(); syncDockIndicator(false); });
}

// ---------- Режим «Жидкое стекло» (Liquid Glass) ----------
const clamp = (v, min, max, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
};

const normalizeTint = (v) => {
  if (!v || v === 'none') return 'none';
  const s = String(v).trim();
  return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : 'none';
};

export function getGlassSettings() {
  const rawPreset = prefs.get('GLASS_PRESET') || 'auto';
  const preset = ['auto', 'off', 'soft', 'liquid', 'custom'].includes(rawPreset) ? rawPreset : 'auto';
  const sysInfo = getSystemGlassInfo();
  const resolved = preset === 'auto' ? (sysInfo.enabled ? 'liquid' : 'off') : preset;
  const active = resolved !== 'off';
  const base = GLASS_PRESETS[resolved] || GLASS_PRESETS.liquid;
  const tint = normalizeTint(prefs.get('GLASS_TINT'));
  const tintStrength = clamp(prefs.get('GLASS_TINT_STRENGTH'), 0, 80, 28);
  return {
    preset,
    resolved,
    active,
    apple: APPLE,
    platform: PLATFORM_ID,
    systemEnabled: sysInfo.enabled,
    systemReason: sysInfo.reason,
    blur: clamp(prefs.get('GLASS_BLUR'), 0, 40, base.blur),
    alpha: clamp(prefs.get('GLASS_ALPHA'), 10, 90, base.alpha),
    refract: clamp(prefs.get('GLASS_REFRACT'), 0, 100, base.refract),
    sat: clamp(prefs.get('GLASS_SAT'), 100, 220, base.sat),
    tint,
    tintStrength,
  };
}

let glassPersistTimer = 0;
function persistGlassResolved(settings, active, hasTint) {
  try {
    localStorage.setItem('anixart.glass.resolved', JSON.stringify({
      preset: active ? settings.resolved : 'off',
      blur: settings.blur,
      alpha: settings.alpha,
      refract: settings.refract,
      sat: settings.sat,
      tint: hasTint ? settings.tint : 'none',
      tintStrength: hasTint ? settings.tintStrength : 0,
    }));
  } catch { /* ignore */ }
}

export function applyGlass(settings = getGlassSettings(), { live = false } = {}) {
  const root = document.documentElement;
  const active = !!settings.active;
  const hasTint = active && settings.tint && settings.tint !== 'none' && settings.tintStrength > 0;
  root.dataset.glass = active ? settings.resolved : 'off';
  root.dataset.glassTint = hasTint ? '1' : '0';
  root.style.setProperty('--glass-blur', `${settings.blur}px`);
  root.style.setProperty('--glass-alpha', `${settings.alpha}%`);
  root.style.setProperty('--glass-refract', (settings.refract / 100).toFixed(2));
  root.style.setProperty('--glass-sat', `${settings.sat}%`);
  root.style.setProperty('--glass-tint', hasTint ? settings.tint : 'transparent');
  root.style.setProperty('--glass-tint-strength', `${hasTint ? settings.tintStrength : 0}%`);
  if (glassPersistTimer) { clearTimeout(glassPersistTimer); glassPersistTimer = 0; }
  if (live) {
    glassPersistTimer = setTimeout(() => {
      glassPersistTimer = 0;
      persistGlassResolved(settings, active, hasTint);
    }, 160);
  } else {
    persistGlassResolved(settings, active, hasTint);
    window.dispatchEvent(new CustomEvent('glass-changed', { detail: settings }));
  }
  return settings;
}

export function setGlassPreset(preset) {
  const p = ['auto', 'off', 'soft', 'liquid', 'custom'].includes(preset) ? preset : 'auto';
  prefs.set('GLASS_PRESET', p);
  if (p === 'soft' || p === 'liquid') {
    const vals = GLASS_PRESETS[p];
    prefs.set('GLASS_BLUR', vals.blur);
    prefs.set('GLASS_ALPHA', vals.alpha);
    prefs.set('GLASS_REFRACT', vals.refract);
    prefs.set('GLASS_SAT', vals.sat);
  }
  return applyGlass(getGlassSettings());
}

export function setGlassParam(key, value, opts = {}) {
  const map = {
    blur: ['GLASS_BLUR', 0, 40, 18],
    alpha: ['GLASS_ALPHA', 10, 90, 42],
    refract: ['GLASS_REFRACT', 0, 100, 66],
    sat: ['GLASS_SAT', 100, 220, 175],
    tintStrength: ['GLASS_TINT_STRENGTH', 0, 80, 28],
  };
  const spec = map[key];
  if (!spec) return getGlassSettings();
  const [prefKey, min, max, fb] = spec;
  prefs.set(prefKey, clamp(value, min, max, fb));
  if (key !== 'tintStrength') {
    const cur = prefs.get('GLASS_PRESET') || 'auto';
    if (cur === 'off' || (cur === 'auto' && !systemPrefersLiquidGlass())) {
      prefs.set('GLASS_PRESET', 'custom');
    } else if (cur !== 'auto') {
      prefs.set('GLASS_PRESET', 'custom');
    }
  }
  return applyGlass(getGlassSettings(), opts);
}

export function setGlassTint(color, opts = {}) {
  prefs.set('GLASS_TINT', normalizeTint(color));
  return applyGlass(getGlassSettings(), opts);
}

// ---------- Масштаб интерфейса (80%–130%) ----------
export function clampUiScale(v) {
  const n = Math.round(Number(v) / 5) * 5;
  if (!Number.isFinite(n)) return 100;
  return Math.max(80, Math.min(130, n));
}

export function getUiScale() {
  return clampUiScale(prefs.get('UI_SCALE') ?? 100);
}

let lastVw = -1;
let lastVh = -1;
let lastRawW = -1;
let lastRawH = -1;
let lastLandscapePhone = null;
export function syncViewportMetrics(ratio = getUiScale() / 100) {
  const root = document.documentElement;
  const scale = ratio > 0 ? ratio : 1;
  const rawW = Math.round(window.visualViewport?.width || window.innerWidth || 360);
  const rawH = Math.round(window.visualViewport?.height || window.innerHeight || 640);
  const cw = root.clientWidth || 0;
  const ch = root.clientHeight || 0;
  const scaledW = Math.floor(rawW / scale);
  const scaledH = Math.floor(rawH / scale);
  const effW = Math.max(240, cw > 0 ? Math.min(cw, scaledW) : scaledW);
  const effH = Math.max(240, ch > 0 ? Math.min(ch, scaledH) : scaledH);
  // Адаптивные брейкпоинты считаем по физическим размерам экрана (ширина + высота),
  // чтобы общий масштаб (UI_SCALE) и поворот телефона в ландшафт не раздували панели и карточки.
  const kbOpen = root.classList.contains('kb-open');
  if (rawW !== lastRawW || rawH !== lastRawH) {
    lastRawW = rawW;
    lastRawH = rawH;
    if (rawW <= 720) root.dataset.narrow = '1'; else delete root.dataset.narrow;
    if (rawW <= 460) root.dataset.compactW = '1'; else delete root.dataset.compactW;
    if (rawW <= 355) root.dataset.tinyW = '1'; else delete root.dataset.tinyW;
    if (!kbOpen) {
      if (rawH <= 520) root.dataset.short = '1'; else delete root.dataset.short;
      const isLandPhone = rawH <= 500 && rawW > rawH && (MOBILE || rawW <= 1024);
      if (isLandPhone !== lastLandscapePhone) {
        lastLandscapePhone = isLandPhone;
        if (isLandPhone) root.dataset.landscapePhone = '1'; else delete root.dataset.landscapePhone;
      }
    }
  }
  if (effW !== lastVw) {
    lastVw = effW;
    root.style.setProperty('--vw', `${effW}px`);
  }
  if (effH !== lastVh) {
    lastVh = effH;
    root.style.setProperty('--vh', `${effH}px`);
  }
  return { effW, effH, rawW, rawH };
}

export function applyUiScale(pct = getUiScale()) {
  const s = clampUiScale(pct);
  const ratio = s / 100;
  // Полная обратная компенсация zoom (1 / ratio) для панели навигации и карточек аниме —
  // их физический размер на экране определяется только их собственными ползунками и не «уезжает» от общего масштаба.
  const scaleComp = 1 / ratio;
  const root = document.documentElement;
  root.style.setProperty('--ui-scale', String(ratio));
  root.style.setProperty('--scale-comp', scaleComp.toFixed(4));
  if (s === 100) {
    root.style.zoom = '';
    delete root.dataset.scaled;
  } else {
    root.style.zoom = String(ratio);
    root.dataset.scaled = '1';
  }
  syncViewportMetrics(ratio);
  let uiSettleTimer = applyUiScale._t || 0;
  clearTimeout(uiSettleTimer);
  try { localStorage.setItem('anixart.uiscale.resolved', String(s)); } catch { /* ignore */ }
  requestAnimationFrame(() => {
    syncViewportMetrics(ratio);
    measureBars();
    syncDockIndicator(false);
    window.dispatchEvent(new CustomEvent('uiscale-changed', { detail: { scale: s, ratio, scaleComp } }));
  });
  applyUiScale._t = setTimeout(() => {
    syncViewportMetrics(ratio);
    measureBars();
    syncDockIndicator(false);
    window.dispatchEvent(new CustomEvent('uiscale-changed', { detail: { scale: s, ratio, scaleComp } }));
  }, 60);
  window.dispatchEvent(new CustomEvent('uiscale-changed', { detail: { scale: s, ratio, scaleComp } }));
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

// Скользящий индикатор активной вкладки внутри плавающего и капсульного дока (кэш геометрии — ноль лишних перерисовок)
export function syncDockIndicator(animate = true) {
  const bn = document.getElementById('bottomnav');
  if (!bn) return;
  const ind = bn.querySelector('.dock-indicator');
  if (!ind) return;
  const root = document.documentElement;
  const nav = root.dataset.nav;
  const isDock = nav === 'dock' || nav === 'capsule';
  const active = bn.querySelector('.nav-item.active');
  const host = ind.offsetParent || (nav === 'capsule' ? bn.querySelector('.dock-pill') : bn) || bn;
  const box = (isDock && active && host) ? localBox(active, host) : null;
  if (!isDock || !box || box.w < 1 || box.h < 1) {
    if (ind._vis !== false) {
      ind.style.opacity = '0';
      ind._vis = false;
    }
    return;
  }
  const x = Math.round(box.x * 100) / 100;
  const y = Math.round(box.y * 100) / 100;
  const w = Math.round(box.w * 100) / 100;
  const h = Math.round(box.h * 100) / 100;
  if (ind._vis === true && ind._x === x && ind._y === y && ind._w === w && ind._h === h) return;
  const allowAnim = animate && ind.dataset.ready === '1'
    && !root.classList.contains('no-animations')
    && !root.classList.contains('economy');
  ind.classList.toggle('spring', allowAnim);
  if (ind._w !== w) ind.style.width = `${w}px`;
  if (ind._h !== h) ind.style.height = `${h}px`;
  if (ind._x !== x || ind._y !== y) ind.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  if (ind._vis !== true) ind.style.opacity = '1';
  ind._x = x;
  ind._y = y;
  ind._w = w;
  ind._h = h;
  ind._vis = true;
  ind.dataset.ready = '1';
}

let lastBnH = -1;
let lastTnH = -1;
export function measureBars() {
  const root = document.documentElement;
  const nav = root.dataset.nav || 'side';
  const bn = document.getElementById('bottomnav');
  const tn = document.getElementById('topnav');
  const bnH = bn ? Math.round(localSize(bn).h) : 0;
  let dockExtra = 0;
  if ((nav === 'dock' || nav === 'capsule') && bnH > 0) {
    const cs = getComputedStyle(bn);
    const parsedBot = parseFloat(cs.bottom);
    const bot = Number.isFinite(parsedBot) ? parsedBot : 14;
    dockExtra = Math.ceil(bot + 10);
  }
  const totalBn = bnH + dockExtra;
  const usesBottomBar = nav === 'bottom' || nav === 'dock' || nav === 'capsule';
  if ((totalBn > 0 || !usesBottomBar) && totalBn !== lastBnH) {
    lastBnH = totalBn;
    root.style.setProperty('--bottomnav-h', `${totalBn}px`);
  }
  const tnH = tn ? Math.round(localSize(tn).h) : 0;
  if (tnH !== lastTnH) {
    lastTnH = tnH;
    root.style.setProperty('--topnav-h', `${tnH}px`);
  }
  syncDockIndicator(false);
}

export function applyLayout() {
  const root = document.documentElement;
  const tv = isTvModeActive();
  const nav = effectiveNavLayout();
  root.dataset.nav = nav;
  root.classList.toggle('tv-mode', tv);
  root.classList.toggle('no-tv-hints', prefs.get('TV_HINTS') === false);
  const isCompact = !tv && !!prefs.get('COMPACT_NAV');
  root.classList.toggle('compact-nav', isCompact);
  root.dataset.compactNav = isCompact ? '1' : '0';
  try {
    localStorage.setItem('anixart.nav.resolved', nav);
    localStorage.setItem('anixart.tv.resolved', tv ? '1' : '0');
    localStorage.setItem('anixart.compactnav.resolved', isCompact ? '1' : '0');
  } catch { /* ignore */ }
  const ind = document.querySelector('#bottomnav .dock-indicator');
  if (ind) { ind._x = ind._y = ind._w = ind._h = -1; }
  requestAnimationFrame(() => {
    measureBars();
    syncDockIndicator(false);
    setTimeout(() => { measureBars(); syncDockIndicator(false); }, 60);
    setTimeout(() => { measureBars(); syncDockIndicator(false); }, 180);
  });
  const detail = { nav, tv, compact: isCompact, android: ANDROID, mobile: MOBILE };
  listeners.forEach((fn) => { try { fn(detail); } catch { /* ignore */ } });
  window.dispatchEvent(new CustomEvent('layout-changed', { detail }));
  return detail;
}

export function initLayout() {
  const bn = document.getElementById('bottomnav');
  const tn = document.getElementById('topnav');
  let resizeRaf = 0;
  let barRaf = 0;
  const onResize = () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      syncViewportMetrics();
      measureBars();
    });
  };
  const onBarResize = () => {
    if (barRaf) return;
    barRaf = requestAnimationFrame(() => {
      barRaf = 0;
      measureBars();
    });
  };
  let orientT1 = 0;
  let orientT2 = 0;
  const onOrientation = () => {
    clearTimeout(orientT1);
    clearTimeout(orientT2);
    const settle = () => {
      syncViewportMetrics();
      measureBars();
      syncDockIndicator(false);
      window.dispatchEvent(new CustomEvent('viewport-orientation-changed'));
    };
    requestAnimationFrame(settle);
    orientT1 = setTimeout(settle, 120);
    orientT2 = setTimeout(settle, 320);
  };
  const ro = new ResizeObserver(onBarResize);
  if (bn) {
    ro.observe(bn);
    bn.addEventListener('transitionend', (e) => {
      if (document.documentElement.dataset.nav === 'capsule' && e.target.closest?.('.nav-item')) {
        syncDockIndicator(false);
      }
    });
  }
  if (tn) ro.observe(tn);
  window.addEventListener('resize', onResize, { passive: true });
  window.visualViewport?.addEventListener('resize', onResize, { passive: true });
  window.addEventListener('orientationchange', onOrientation, { passive: true });
  window.addEventListener('screen-shown', onBarResize);
  try { window.screen?.orientation?.addEventListener?.('change', onOrientation); } catch { /* ignore */ }
  // Живая синхронизация с системным режимом прозрачности/размытия на всех платформах (Android/Pixel, iOS, macOS, Windows, Linux)
  const syncAutoGlass = () => {
    if ((prefs.get('GLASS_PRESET') || 'auto') === 'auto') applyGlass();
  };
  for (const query of ['(prefers-reduced-transparency: reduce)', '(prefers-contrast: more)']) {
    try {
      const mq = matchMedia(query);
      if (mq.addEventListener) mq.addEventListener('change', syncAutoGlass);
      else if (mq.addListener) mq.addListener(syncAutoGlass);
    } catch { /* ignore */ }
  }
  window.__anixSystemGlassChanged = syncAutoGlass;
  try { window.anixartNative?.onSystemGlass?.((on) => { window.__ANIX_SYSTEM_GLASS__ = !!on; syncAutoGlass(); }); } catch { /* ignore */ }
  applyAnimations();
  applyGlass();
  applyNavSize();
  applyCardSize();
  applyUiScale();
  applyLayout();
  // После подгрузки веб-шрифтов (в том числе ленивых кириллических начертаний Google Sans 500/600)
  // пересчитываем ширину кнопок дока, вкладок и шапки
  let fontRaf = 0;
  const onFontsSettled = () => {
    if (fontRaf) return;
    fontRaf = requestAnimationFrame(() => {
      fontRaf = 0;
      syncViewportMetrics();
      measureBars();
      syncDockIndicator(false);
      window.dispatchEvent(new CustomEvent('fonts-loaded'));
    });
  };
  document.fonts?.ready?.then(onFontsSettled).catch(() => {});
  try { document.fonts?.addEventListener?.('loadingdone', onFontsSettled); } catch { /* ignore */ }
}
