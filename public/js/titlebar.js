// Шапка окна в приложении для Windows / macOS (electron/main.js). На Linux используется системная рамка окна.
//  · Windows: системные кнопки справа (Window Controls Overlay), цвет подстраивается под тему, плеер и диалоги.
//  · macOS: светофор слева (hiddenInset), в .tb-mac резервируется отступ слева, цвета кнопок управляет сама macOS.
const nat = window.anixartNative && window.anixartNative.titlebar;
const plat = (window.anixartNative && window.anixartNative.platform) || 'win32';
const isMac = plat === 'darwin';

const STRIP_H = isMac ? 38 : 32; // полоса над плеером, просмотром и в узком окне (--tb-h в app.css)
const INLINE_H = 63; // в строке шапки экрана: 64 px без её нижней линии (у .appbar.bordered она видна и под кнопками)
const CAPSULE_H = 55; // в строке шапки при капсульном доке (--appbar-h: 56px)
const TOPNAV_H = 55; // в строке верхней панели навигации (data-nav="top")
const NARROW = '(max-width: 720px)'; // как в app.css: узкое окно
const DIM = 0.45; // затемнение диалога (.backdrop в app.css)
const PLAYER_BG = '#000000';
const VIEWER_BG = '#09090b'; // .iv: rgba(8,8,10,.94) поверх экрана
const SYMBOL = { dark: '#9e9e9e', light: '#616161' }; // значки кнопок окна: --text2 тёмной темы; в светлой — темнее (контраст)

const dim = (c) => `#${[1, 3, 5].map((i) => Math.round(parseInt(c.slice(i, i + 2), 16) * (1 - DIM)).toString(16).padStart(2, '0')).join('')}`;
const narrow = matchMedia(NARROW);

// ширина кнопок окна — из Window Controls Overlay (зависит от системы), иначе три по 46 px
function controlsWidth() {
  if (isMac) return 78;
  const r = navigator.windowControlsOverlay && navigator.windowControlsOverlay.getTitlebarAreaRect();
  const w = r && r.width ? Math.round(innerWidth - r.x - r.width) : 0;
  return w > 40 && w < 400 ? w : 138;
}

let last = '';
let paintRaf = 0;
function paint() {
  paintRaf = 0;
  const root = document.documentElement;
  const over = document.querySelector('.iv:not(.closing)') ? VIEWER_BG
    : document.querySelector('.player-overlay:not(.mini):not(.pip)') ? PLAYER_BG : null;
  const nav = root.dataset.nav || 'side';
  const topNav = nav === 'top';
  // у экрана нет шапки («Войдите» на вкладках без входа) — не за что тянуть окно: полоса; при верхней панели тянем за неё
  const screen = document.querySelector('#viewport > .screen:last-child');
  const inline = !over && !narrow.matches && (topNav || !!(screen && screen.querySelector('.appbar')));
  const bg = over || getComputedStyle(root).getPropertyValue('--bg').trim().toLowerCase();
  const symbol = over || root.dataset.theme !== 'light' ? SYMBOL.dark : SYMBOL.light;
  const dialog = !!document.querySelector('.backdrop:not(.closing)');
  root.classList.toggle('tb-over', !!over);
  root.classList.toggle('tb-inline', inline);
  root.classList.toggle('tb-dialog', dialog);
  root.style.setProperty('--tb-bg', bg);
  root.style.setProperty('--wc-w', `${controlsWidth()}px`);
  if (isMac) {
    root.style.setProperty('--tb-h', `${STRIP_H}px`);
    return;
  }
  const height = !inline ? STRIP_H : topNav ? TOPNAV_H : nav === 'capsule' ? CAPSULE_H : INLINE_H;
  const o = { color: dialog ? dim(bg) : bg, symbolColor: dialog ? dim(symbol) : symbol, height };
  const key = `${o.color}${o.symbolColor}${o.height}`;
  if (key === last || !/^#[0-9a-f]{6}$/.test(bg)) return;
  last = key;
  nat.setColors?.(o)?.catch?.(() => {});
}
function schedulePaint() {
  if (!paintRaf) paintRaf = requestAnimationFrame(paint);
}

const OVERLAY_SEL = '.player-overlay, .backdrop, .iv';
export function initTitlebar() {
  if (!nat) return;
  const root = document.documentElement;
  root.classList.add('tb'); // index.html ставит его до отрисовки; здесь — на случай, если тот скрипт не сработал
  if (isMac) root.classList.add('tb-mac');
  nat.onFullscreen?.((on) => root.classList.toggle('fs', !!on));
  // Следим только за верхнеуровневыми оверлеями (плеер, диалоги, просмотр фото), а не за каждым class в DOM
  const classObs = new MutationObserver(schedulePaint);
  const watchOverlay = (node) => {
    if (node && node.nodeType === 1 && node.matches(OVERLAY_SEL)) {
      classObs.observe(node, { attributes: true, attributeFilter: ['class'] });
    }
  };
  document.querySelectorAll(OVERLAY_SEL).forEach(watchOverlay);
  new MutationObserver((list) => {
    for (const m of list) m.addedNodes.forEach(watchOverlay);
    schedulePaint();
  }).observe(document.body, { childList: true });
  const vp = document.getElementById('viewport');
  if (vp) new MutationObserver(schedulePaint).observe(vp, { childList: true });
  new MutationObserver(schedulePaint).observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-nav'] });
  window.addEventListener('layout-changed', schedulePaint);
  window.addEventListener('screen-shown', schedulePaint);
  narrow.addEventListener('change', schedulePaint);
  if (navigator.windowControlsOverlay) navigator.windowControlsOverlay.addEventListener('geometrychange', schedulePaint);
  paint();
}

