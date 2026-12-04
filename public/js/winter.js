// Сезонное зимнее / новогоднее оформление:
// включается автоматически с 1 декабря по 31 января и отключается после окончания периода;
// пользователь может принудительно включить или выключить его в настройках (Авто / Вкл / Выкл).
// Снег (3 плана глубины + редкие кристаллические снежинки) и деликатная верхняя гирлянда
// работают на чистом GPU-композитингом (transform + opacity) без JS-цикла, автоматически
// останавливаются при сворачивании, открытии плеера, режиме экономии или упрощённых эффектах.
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

// Золотое сечение и квазислучайная последовательность: снежинки распределены равномерно по всей высоте и ширине
// с разными периодами и фазами — они никогда не выстраиваются в один горизонтальный ряд.
const PHI = 0.61803398875;

function createSnowLayer() {
  const layer = document.createElement('div');
  layer.id = 'winter-snow';
  layer.setAttribute('aria-hidden', 'true');

  const compact = window.innerWidth <= 680;
  const count = compact ? 24 : 36;

  for (let i = 0; i < count; i++) {
    const flake = document.createElement('span');
    // 3 плана глубины: 0 — дальняя пыльца, 1 — средние хлопья, 2 — ближние мягкие / кристаллы
    const depth = i % 5 === 0 ? 2 : (i % 2 === 0 ? 1 : 0);
    const isCrystal = depth === 2 && (i % 10 === 0);

    flake.className = `winter-flake wf-d${depth}${isCrystal ? ' wf-crystal' : ''}`;

    const u1 = (i * PHI + 0.13) % 1;
    const u2 = ((i * 0.7548776662) + 0.37) % 1;
    const u3 = ((i * 0.569840291) + 0.19) % 1;

    const x = 2 + u1 * 96;
    const size = isCrystal
      ? (compact ? 11 : 13) + u2 * 4
      : depth === 0
        ? 2.2 + u2 * 1.4
        : depth === 1
          ? 3.6 + u2 * 2.0
          : 5.2 + u2 * 2.4;

    const dur = depth === 0
      ? 16 + u3 * 8.5
      : depth === 1
        ? 11.5 + u3 * 6.5
        : 8.5 + u3 * 4.5;

    // Отрицательная задержка по всему периоду [0, dur) — в момент открытия снег уже равномерно заполняет весь экран
    const delay = -(((i * 0.381966011 + u2 * 0.618) % 1) * dur);
    const drift = (i % 2 === 0 ? 1 : -1) * (14 + u3 * 34);
    const op = depth === 0
      ? 0.24 + u2 * 0.18
      : depth === 1
        ? 0.42 + u2 * 0.26
        : (isCrystal ? 0.52 + u2 * 0.22 : 0.48 + u2 * 0.24);

    flake.style.setProperty('--fx', `${x.toFixed(2)}%`);
    flake.style.setProperty('--fs', `${size.toFixed(1)}px`);
    flake.style.setProperty('--fd', `${dur.toFixed(2)}s`);
    flake.style.setProperty('--fdel', `${delay.toFixed(2)}s`);
    flake.style.setProperty('--fdrift', `${drift.toFixed(1)}px`);
    flake.style.setProperty('--fo', op.toFixed(2));
    if (isCrystal) {
      flake.textContent = '❄';
      flake.style.setProperty('--frot', `${(i % 2 === 0 ? 1 : -1) * (160 + Math.round(u2 * 180))}deg`);
    }
    layer.appendChild(flake);
  }
  return layer;
}

// Деликатная новогодняя гирлянда вдоль верхнего края — мягкое свечение без нагрузки на CPU
function createGarlandLayer() {
  const bar = document.createElement('div');
  bar.id = 'winter-garland';
  bar.setAttribute('aria-hidden', 'true');
  const count = window.innerWidth <= 680 ? 11 : 19;
  const tones = ['warm', 'ice', 'rose', 'gold'];
  for (let i = 0; i < count; i++) {
    const bulb = document.createElement('span');
    bulb.className = `wg-bulb wg-${tones[i % tones.length]}`;
    const dur = 3.2 + ((i * PHI) % 1) * 2.8;
    const delay = -(((i * 0.71) % 1) * dur);
    bulb.style.setProperty('--gd', `${dur.toFixed(2)}s`);
    bulb.style.setProperty('--gdel', `${delay.toFixed(2)}s`);
    bar.appendChild(bulb);
  }
  return bar;
}

function syncPauseState() {
  const snow = document.getElementById('winter-snow');
  const garland = document.getElementById('winter-garland');
  const root = document.documentElement;
  const inPlayer = !!document.querySelector('.player-overlay:not(.mini)');
  const paused = document.hidden
    || inPlayer
    || root.classList.contains('reduced-fx')
    || root.classList.contains('economy')
    || root.classList.contains('no-animations');
  root.classList.toggle('winter-paused', paused);
  if (snow) {
    snow.classList.toggle('paused', paused);
    snow.classList.toggle('hide-in-player', inPlayer);
  }
  if (garland) {
    garland.classList.toggle('paused', paused);
    garland.classList.toggle('hide-in-player', inPlayer);
  }
}

export function applyWinter() {
  const active = isWinterActive();
  document.documentElement.classList.toggle('winter-theme', active);
  let snow = document.getElementById('winter-snow');
  let garland = document.getElementById('winter-garland');
  if (active) {
    if (!snow) {
      snow = createSnowLayer();
      document.body.appendChild(snow);
    }
    if (!garland) {
      garland = createGarlandLayer();
      document.body.appendChild(garland);
    }
    syncPauseState();
  } else {
    snow?.remove();
    garland?.remove();
    document.documentElement.classList.remove('winter-paused');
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
  const mo = new MutationObserver(syncPauseState);
  mo.observe(document.body, { childList: true });
}
