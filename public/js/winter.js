// Сезонное зимнее / новогоднее оформление:
// включается автоматически с 1 декабря по 31 января и отключается после окончания периода;
// пользователь может принудительно включить или выключить его в настройках (Авто / Вкл / Выкл).
// Снег реализован чистым GPU-композитингом (transform + opacity) без JS-цикла, автоматически
// останавливается при сворачивании, открытии плеера, режиме экономии или упрощённых эффектах.
import { prefs } from './store.js';

export const WINTER_LABELS = {
  auto: 'Авто (1 декабря — 31 января)',
  on: 'Всегда включено',
  off: 'Выключено',
};

export function isWinterSeason(now = new Date()) {
  const m = now.getMonth(); // 11 = декабрь, 0 = январь
  return m === 11 || m === 0;
}

export function getWinterMode() {
  const v = prefs.get('WINTER_MODE') || 'auto';
  return v === 'on' || v === 'off' ? v : 'auto';
}

export function isWinterActive() {
  const mode = getWinterMode();
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  return isWinterSeason();
}

function createSnowLayer() {
  const layer = document.createElement('div');
  layer.id = 'winter-snow';
  layer.setAttribute('aria-hidden', 'true');
  // 20 лёгких снежинок с детерминированным распределением (без Math.random на каждом кадре)
  const count = window.innerWidth <= 640 ? 14 : 22;
  for (let i = 0; i < count; i++) {
    const flake = document.createElement('span');
    flake.className = 'winter-flake';
    const x = ((i * 37 + 11) % 96) + 2;
    const size = 2.6 + (i % 4) * 1.15;
    const dur = 11 + (i % 7) * 2.4;
    const delay = -((i * 1.9) % dur);
    const drift = ((i % 2 === 0 ? 1 : -1) * (12 + (i % 5) * 7));
    const op = (0.28 + (i % 4) * 0.14).toFixed(2);
    flake.style.left = `${x}%`;
    flake.style.width = `${size.toFixed(1)}px`;
    flake.style.height = `${size.toFixed(1)}px`;
    flake.style.setProperty('--sf-dur', `${dur.toFixed(1)}s`);
    flake.style.setProperty('--sf-delay', `${delay.toFixed(1)}s`);
    flake.style.setProperty('--sf-drift', `${drift}px`);
    flake.style.setProperty('--sf-op', op);
    layer.appendChild(flake);
  }
  return layer;
}

function syncPauseState() {
  const layer = document.getElementById('winter-snow');
  if (!layer) return;
  const root = document.documentElement;
  const paused = document.hidden
    || !!document.querySelector('.player-overlay:not(.mini)')
    || root.classList.contains('reduced-fx')
    || root.classList.contains('economy')
    || root.classList.contains('no-animations');
  layer.classList.toggle('paused', paused);
}

export function applyWinter() {
  const active = isWinterActive();
  document.documentElement.classList.toggle('winter-theme', active);
  let layer = document.getElementById('winter-snow');
  if (active) {
    if (!layer) {
      layer = createSnowLayer();
      document.body.appendChild(layer);
    }
    syncPauseState();
  } else if (layer) {
    layer.remove();
  }
  return active;
}

export function setWinterMode(mode) {
  const m = mode === 'on' || mode === 'off' ? mode : 'auto';
  prefs.set('WINTER_MODE', m);
  return applyWinter();
}

let inited = false;
export function initWinter() {
  applyWinter();
  if (inited) return;
  inited = true;
  document.addEventListener('visibilitychange', syncPauseState);
  window.addEventListener('animations-changed', syncPauseState);
  // Лёгкий наблюдатель за появлением полноэкранного плеера
  const mo = new MutationObserver(syncPauseState);
  mo.observe(document.body, { childList: true });
}
