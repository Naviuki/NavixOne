// Сезонное оформление для всех 4 времён года (Зима, Весна, Лето, Осень):
// в режиме «Авто» автоматически подстраивается под текущий календарный сезон:
//   Зима  (декабрь — февраль): мягкое сияние + нить-гирлянда (1 SVG) + 3-плановый снегопад со снежинками
//   Весна (март — май):        рассвет сакуры + тонкие угловые ветви + 3-плановые лепестки сакуры
//   Лето  (июнь — август):     золотые солнечные лучи + 3-плановые светлячки и солнечные блики
//   Осень (сентябрь — ноябрь): закатный янтарный свет + кленовые веточки + 3-плановый листопад
//
// Ультра-лёгкая архитектура:
// — Все частицы рисуются на ОДНОМ <canvas id="season-canvas"> из заранее кэшированных спрайтов (1 слой GPU вместо 40+).
// — Адаптивный FPS (30 к/с на мобильных, 45 к/с на ПК), ограниченный DPR (≤1.5), полная остановка rAF на паузе (0% CPU/GPU).
// — Никаких верхних полос на .appbar; полная обратная совместимость с WINTER_MODE / initWinter.
import { prefs } from './store.js';
import { MOBILE } from './platform.js';
import { TabSnowEngine } from './tab-snow.js';

export const SEASON_MODES = ['auto', 'winter', 'spring', 'summer', 'autumn', 'off'];

export const SEASON_NAMES = {
  winter: 'Зима',
  spring: 'Весна',
  summer: 'Лето',
  autumn: 'Осень',
};

export const SEASON_LABELS = {
  auto: 'Авто (по сезону)',
  winter: 'Зима — сияние, гирлянда и снег',
  spring: 'Весна — рассвет и лепестки сакуры',
  summer: 'Лето — солнечные лучи и светлячки',
  autumn: 'Осень — закат и листопад',
  off: 'Выключено',
};

export const SEASON_SHORT = {
  auto: 'Авто',
  winter: 'Зима',
  spring: 'Весна',
  summer: 'Лето',
  autumn: 'Осень',
  off: 'Выкл',
};

// Обратная совместимость
export const WINTER_LABELS = {
  auto: 'Авто (1 декабря — 31 января)',
  on: 'Всегда включено',
  off: 'Выключено',
};

export function detectSeason(now = new Date()) {
  const m = now.getMonth(); // 0..11
  if (m === 11 || m === 0 || m === 1) return 'winter';
  if (m >= 2 && m <= 4) return 'spring';
  if (m >= 5 && m <= 7) return 'summer';
  return 'autumn';
}

export function isWinterSeason(now = new Date()) {
  const m = now.getMonth();
  return m === 11 || m === 0 || m === 1;
}

export function getSeasonMode() {
  let raw = null;
  try { raw = localStorage.getItem('anixart.pref.SEASON_MODE'); } catch { /* ignore */ }
  if (raw != null) {
    const v = prefs.get('SEASON_MODE');
    if (SEASON_MODES.includes(v)) return v;
  }
  const legacy = prefs.get('WINTER_MODE');
  if (legacy === 'off') return 'off';
  if (legacy === 'on') return 'winter';
  return 'auto';
}

export function getActiveSeason(now = new Date()) {
  const mode = getSeasonMode();
  if (mode === 'off') return null;
  if (mode === 'auto') return detectSeason(now);
  return SEASON_NAMES[mode] ? mode : detectSeason(now);
}

export function getWinterMode() {
  const m = getSeasonMode();
  if (m === 'off') return 'off';
  if (m === 'winter') return 'on';
  return 'auto';
}

export function isWinterActive() {
  return getActiveSeason() === 'winter';
}

const PHI = 0.61803398875;
const TAU = Math.PI * 2;
const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function isLightTheme() {
  return document.documentElement.dataset.theme === 'light';
}

// ---------- Слой 1: Мягкая верхняя атмосфера (#season-atmo, чистый CSS-градиент без blur-фильтров) ----------
function createAtmoLayer(season) {
  const el = document.createElement('div');
  el.id = 'season-atmo';
  el.className = `season-layer season-${season}`;
  el.setAttribute('aria-hidden', 'true');
  if (season === 'summer') {
    for (let i = 1; i <= 3; i++) {
      const ray = document.createElement('span');
      ray.className = `sa-ray sa-r${i}`;
      el.appendChild(ray);
    }
  }
  return el;
}

// ---------- Слой 2: Ультра-лёгкий верхний декор (1 SVG для зимы/весны/осени; у лета без верхней полосы) ----------
function garlandWidth() {
  const cw = document.documentElement.clientWidth || 0;
  return Math.max(320, Math.round(cw || window.innerWidth || 1280));
}

function buildGarlandSvg(w) {
  const compact = w <= 680;
  const vbW = Math.max(320, Math.round(w));
  const vbH = 34;
  // Строго 1:1 по пикселям (никакого preserveAspectRatio="none" — лампочки и провод идеально круглые и чёткие)
  const svg = svgEl('svg', {
    class: 'wg-svg',
    viewBox: `0 0 ${vbW} ${vbH}`,
    preserveAspectRatio: 'xMidYMin slice',
    'shape-rendering': 'geometricPrecision',
  });
  svg.dataset.vw = String(vbW);

  const defs = svgEl('defs');
  // [id, coreWhite, glassColor, haloColor, haloOuter]
  const tones = [
    ['warm', '#fffef4', '#ffd87a', '#ffbe4f', 'rgba(255,190,79,0)'],
    ['ice', '#f5fcff', '#8fd8ff', '#5cc2ff', 'rgba(92,194,255,0)'],
    ['pearl', '#ffffff', '#e8f4ff', '#cbe4ff', 'rgba(203,228,255,0)'],
    ['gold', '#fffef2', '#ffe285', '#ffca57', 'rgba(255,202,87,0)'],
    ['mint', '#f0fffe', '#8bf0df', '#52dfc9', 'rgba(82,223,201,0)'],
  ];
  for (const [id, cCore, cGlass, cHalo, cZero] of tones) {
    const rg = svgEl('radialGradient', { id: `wg-h-${id}` });
    rg.append(
      svgEl('stop', { offset: '0%', 'stop-color': cHalo, 'stop-opacity': '0.46' }),
      svgEl('stop', { offset: '42%', 'stop-color': cHalo, 'stop-opacity': '0.16' }),
      svgEl('stop', { offset: '100%', 'stop-color': cZero, 'stop-opacity': '0' }),
    );
    defs.appendChild(rg);

    const bg = svgEl('radialGradient', { id: `wg-b-${id}`, cx: '38%', cy: '32%', r: '66%' });
    bg.append(
      svgEl('stop', { offset: '0%', 'stop-color': cCore }),
      svgEl('stop', { offset: '55%', 'stop-color': cGlass }),
      svgEl('stop', { offset: '100%', 'stop-color': cHalo }),
    );
    defs.appendChild(bg);
  }
  svg.appendChild(defs);

  // Ровный естественный провис провода на реальную ширину экрана (шаг ~128px на десктопе, ~98px на мобильном)
  const targetSpan = compact ? 98 : 132;
  const arches = Math.max(3, Math.round(vbW / targetSpan));
  const span = vbW / arches;
  const sag = compact ? 10.5 : 12.5;
  const topY = 1.5;

  let d = `M0,${topY}`;
  for (let i = 0; i < arches; i++) {
    const x0 = i * span;
    const xm = x0 + span * 0.5;
    const x1 = x0 + span;
    // Квадратичная кривая Безье: в середине дуги реальная глубина = topY + sag * 0.5
    d += ` Q${xm.toFixed(1)},${(topY + sag * 2).toFixed(1)} ${x1.toFixed(1)},${topY}`;
  }
  svg.appendChild(svgEl('path', { class: 'wg-wire-path', d }));

  // 3 группы мерцания (3 GPU opacity-анимации вместо десятков отдельных)
  const groups = [0, 1, 2].map((g) => svgEl('g', { class: `wg-grp wg-grp-${g}` }));
  const sockets = svgEl('g', { class: 'wg-sockets' });

  // По 2–3 лампочки на пролёт (на кривой Безье y(u) = topY + 4 * u * (1 - u) * sag)
  const perArch = compact ? 2 : 3;
  const total = arches * perArch;
  for (let i = 0; i < total; i++) {
    const archIdx = Math.floor(i / perArch);
    const localIdx = i % perArch;
    const u = (localIdx + 0.5) / perArch; // 0.25 / 0.75 или 0.167 / 0.5 / 0.833
    const cx = archIdx * span + u * span;
    const wireY = topY + 4 * u * (1 - u) * sag;
    const tone = tones[i % tones.length][0];
    const grp = groups[i % 3];

    // Миниатюрный цоколь прямо на проводе
    sockets.appendChild(svgEl('rect', {
      x: (cx - 1.3).toFixed(1),
      y: (wireY - 0.3).toFixed(1),
      width: '2.6',
      height: '2.4',
      rx: '0.7',
    }));

    const bulbY = wireY + 5.1;
    // Мягкий воздушный ореол
    grp.appendChild(svgEl('circle', {
      class: 'wg-halo',
      cx: cx.toFixed(1),
      cy: bulbY.toFixed(1),
      r: compact ? '9.5' : '11',
      fill: `url(#wg-h-${tone})`,
    }));
    // Чёткая стеклянная каплевидная лампочка
    grp.appendChild(svgEl('ellipse', {
      class: 'wg-bulb',
      cx: cx.toFixed(1),
      cy: bulbY.toFixed(1),
      rx: compact ? '2.2' : '2.45',
      ry: compact ? '3.1' : '3.4',
      fill: `url(#wg-b-${tone})`,
    }));
    // Точечный блик нити накаливания для кристальной чёткости
    grp.appendChild(svgEl('circle', {
      class: 'wg-core',
      cx: (cx - 0.45).toFixed(1),
      cy: (bulbY - 0.75).toFixed(1),
      r: '0.85',
    }));
  }

  svg.appendChild(sockets);
  for (const g of groups) svg.appendChild(g);
  return svg;
}

function createWinterGarland() {
  const bar = document.createElement('div');
  bar.id = 'season-top';
  bar.className = 'season-layer season-winter st-garland';
  bar.setAttribute('aria-hidden', 'true');
  bar.appendChild(buildGarlandSvg(garlandWidth()));
  return bar;
}

function refreshWinterGarland() {
  const bar = document.getElementById('season-top');
  if (!bar || !bar.classList.contains('st-garland')) return;
  const nextW = garlandWidth();
  const curW = Number(bar.firstElementChild?.dataset?.vw || 0);
  if (Math.abs(nextW - curW) < 32) return;
  bar.replaceChildren(buildGarlandSvg(nextW));
}

function createCornerBranches(season) {
  const bar = document.createElement('div');
  bar.id = 'season-top';
  bar.className = `season-layer season-${season} st-branches`;
  bar.setAttribute('aria-hidden', 'true');

  const makeBranch = (side) => {
    const svg = svgEl('svg', {
      class: `sb-twig sb-${side}`,
      viewBox: '0 0 220 92',
      preserveAspectRatio: 'xMinYMin meet',
    });
    svg.appendChild(svgEl('path', {
      class: 'sb-stem',
      d: 'M-4,6 C34,14 68,26 112,24 C144,22 172,12 204,16 M58,20 C76,34 94,46 124,48 M126,23 C144,32 160,39 182,36',
    }));

    if (season === 'spring') {
      const blooms = [
        [36, 16, 4.6, 1], [66, 25, 5.4, 2], [96, 25, 4.2, 1],
        [116, 46, 5.0, 2], [146, 20, 4.8, 1], [176, 34, 4.0, 2], [198, 17, 4.4, 1],
      ];
      for (const [cx, cy, r, k] of blooms) {
        svg.appendChild(svgEl('circle', { class: `sb-bloom sb-b${k}`, cx, cy, r }));
        svg.appendChild(svgEl('circle', { class: 'sb-core', cx, cy, r: (r * 0.34).toFixed(1) }));
      }
    } else {
      const leaves = [
        [40, 17, 18, 1], [72, 27, -24, 2], [100, 25, 14, 3],
        [120, 46, 28, 1], [150, 21, -18, 2], [180, 35, 22, 3], [202, 17, -12, 1],
      ];
      for (const [x, y, rot, k] of leaves) {
        const g = svgEl('g', { transform: `translate(${x} ${y}) rotate(${rot})` });
        g.appendChild(svgEl('path', {
          class: `sb-leaf sb-l${k}`,
          d: 'M0,-6 C3,-4 5,-1 4,3 C2,5 0,6 0,6 C0,6 -2,5 -4,3 C-5,-1 -3,-4 0,-6 Z',
        }));
        svg.appendChild(g);
      }
    }
    return svg;
  };

  bar.append(makeBranch('left'), makeBranch('right'));
  return bar;
}

function createTopLayer(season) {
  if (season === 'winter') return createWinterGarland();
  if (season === 'spring' || season === 'autumn') return createCornerBranches(season);
  return null; // Для лета нет верхней полосы — только мягкое сияние, лучи и светлячки
}

// ---------- Слой 3: Один GPU-холст (#season-canvas) с кэшированными спрайтами ----------
const spriteCache = new Map();

function makeSprite(size, drawFn) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext?.('2d');
  if (!g) return null;
  drawFn(g, size);
  return c;
}

function getSprites(season, light) {
  const key = `${season}:${light ? 'l' : 'd'}`;
  if (spriteCache.has(key)) return spriteCache.get(key);
  const list = [];

  if (season === 'winter') {
    // 0: мягкая снежинка-точка
    list.push(makeSprite(24, (g, s) => {
      const r = s / 2;
      const gr = g.createRadialGradient(r * 0.85, r * 0.85, 0, r, r, r);
      if (light) {
        gr.addColorStop(0, 'rgba(255,255,255,0.98)');
        gr.addColorStop(0.5, 'rgba(116,178,240,0.72)');
        gr.addColorStop(1, 'rgba(110,174,236,0)');
      } else {
        gr.addColorStop(0, 'rgba(255,255,255,0.98)');
        gr.addColorStop(0.48, 'rgba(208,236,255,0.74)');
        gr.addColorStop(1, 'rgba(168,218,255,0)');
      }
      g.fillStyle = gr;
      g.fillRect(0, 0, s, s);
    }));
    // 1..3: 3 кристаллические снежинки
    const stroke = light ? 'rgba(92,156,226,0.88)' : 'rgba(232,246,255,0.94)';
    for (let kind = 0; kind < 3; kind++) {
      list.push(makeSprite(36, (g, s) => {
        const c = s / 2;
        g.translate(c, c);
        g.strokeStyle = stroke;
        g.fillStyle = stroke;
        g.lineCap = 'round';
        g.lineWidth = kind === 2 ? 1.7 : 1.9;
        for (let a = 0; a < 6; a++) {
          g.save();
          g.rotate((a * Math.PI) / 3);
          g.beginPath();
          g.moveTo(0, 0);
          g.lineTo(0, -c + 3);
          g.stroke();
          if (kind === 0) {
            g.beginPath();
            g.moveTo(0, -c * 0.56); g.lineTo(-3.5, -c * 0.78);
            g.moveTo(0, -c * 0.56); g.lineTo(3.5, -c * 0.78);
            g.stroke();
          } else if (kind === 1) {
            g.beginPath();
            g.moveTo(-3.5, -c * 0.42); g.lineTo(0, -c * 0.55); g.lineTo(3.5, -c * 0.42);
            g.stroke();
          } else {
            g.beginPath();
            g.arc(0, -c * 0.65, 1.8, 0, TAU);
            g.fill();
          }
          g.restore();
        }
      }));
    }
  } else if (season === 'spring') {
    // 0: весенняя пыльца
    list.push(makeSprite(20, (g, s) => {
      const r = s / 2;
      const gr = g.createRadialGradient(r, r, 0, r, r, r);
      gr.addColorStop(0, 'rgba(255,244,248,0.96)');
      gr.addColorStop(0.5, light ? 'rgba(236,124,168,0.68)' : 'rgba(255,188,214,0.62)');
      gr.addColorStop(1, 'rgba(255,188,214,0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, s, s);
    }));
    // 1..3: 3 лепестка сакуры с характерной выемкой
    const palettes = light
      ? [['#ffc2da', '#e872a4'], ['#ffd6e6', '#ef8cb6'], ['#ffc8bc', '#e57e9f']]
      : [['#ffe8f2', '#f692bc'], ['#fff6f9', '#f9a8ca'], ['#ffeee6', '#f29ab8']];
    for (let k = 0; k < 3; k++) {
      list.push(makeSprite(34, (g, s) => {
        const c = s / 2;
        const gr = g.createLinearGradient(4, 4, s - 4, s - 4);
        gr.addColorStop(0, palettes[k][0]);
        gr.addColorStop(1, palettes[k][1]);
        g.fillStyle = gr;
        g.beginPath();
        g.moveTo(c, s - 3);
        g.bezierCurveTo(c - 10, s - 9, 4, 14, 9 + k * 0.6, 7);
        g.quadraticCurveTo(c - 2.5, 4, c, 9.5);
        g.quadraticCurveTo(c + 2.5, 4, s - 9 - k * 0.4, 7);
        g.bezierCurveTo(s - 4, 14, c + 10, s - 9, c, s - 3);
        g.closePath();
        g.fill();
      }));
    }
  } else if (season === 'summer') {
    // 0: золото, 1: лайм, 2: аква, 3: тёплое боке
    const specs = light
      ? [
          ['#fff4c6', '#efa630', 'rgba(236,158,42,0)'],
          ['#eef8ba', '#98c236', 'rgba(146,188,44,0)'],
          ['#e2f9ff', '#3ab6d2', 'rgba(56,182,212,0)'],
          ['rgba(255,232,168,0.84)', 'rgba(246,182,78,0.34)', 'rgba(246,182,78,0)'],
        ]
      : [
          ['#fffce4', '#ffd87a', 'rgba(255,198,86,0)'],
          ['#fbffe6', '#d8f288', 'rgba(188,230,108,0)'],
          ['#f0feff', '#98eaf6', 'rgba(102,222,242,0)'],
          ['rgba(255,244,202,0.80)', 'rgba(255,206,114,0.28)', 'rgba(255,206,114,0)'],
        ];
    for (const [c0, c1, c2] of specs) {
      list.push(makeSprite(28, (g, s) => {
        const r = s / 2;
        const gr = g.createRadialGradient(r, r, 0, r, r, r);
        gr.addColorStop(0, c0);
        gr.addColorStop(0.4, c1);
        gr.addColorStop(1, c2);
        g.fillStyle = gr;
        g.fillRect(0, 0, s, s);
      }));
    }
  } else {
    // Осень: 0 — тёплая искра, 1..4 — кленовые и веерные листья в 4 оттенках
    list.push(makeSprite(20, (g, s) => {
      const r = s / 2;
      const gr = g.createRadialGradient(r, r, 0, r, r, r);
      gr.addColorStop(0, 'rgba(255,240,204,0.95)');
      gr.addColorStop(0.52, 'rgba(244,162,78,0.60)');
      gr.addColorStop(1, 'rgba(244,162,78,0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, s, s);
    }));
    const tones = [
      ['#ffd37e', '#ee8e36'],
      ['#f78868', '#c84440'],
      ['#ffe496', '#dea036'],
      ['#efa064', '#b65436'],
    ];
    for (let k = 0; k < 4; k++) {
      list.push(makeSprite(36, (g, s) => {
        const c = s / 2;
        const gr = g.createLinearGradient(4, 4, s - 4, s - 4);
        gr.addColorStop(0, tones[k][0]);
        gr.addColorStop(1, tones[k][1]);
        g.fillStyle = gr;
        g.beginPath();
        if (k % 3 === 0) {
          // Кленовый лист (момидзи)
          const pts = [[18,3],[21,11],[29,8],[25,16],[32,19],[24,22],[26,28],[19,25],[18.8,33],[17.2,33],[17,25],[10,28],[12,22],[4,19],[11,16],[7,8],[15,11]];
          g.moveTo(pts[0][0], pts[0][1]);
          for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
          g.closePath();
        } else if (k % 3 === 1) {
          // Гинкго (веерный лист)
          g.moveTo(c, 32);
          g.lineTo(c - 1, 24);
          g.bezierCurveTo(6, 23, 5, 11, 11, 7);
          g.quadraticCurveTo(15, 6, c, 12);
          g.quadraticCurveTo(21, 6, 25, 7);
          g.bezierCurveTo(31, 11, 30, 23, c + 1, 24);
          g.closePath();
        } else {
          // Осенний заострённый лист
          g.moveTo(c, 4);
          g.bezierCurveTo(28, 10, 28, 22, c, 31);
          g.bezierCurveTo(8, 22, 8, 10, c, 4);
          g.closePath();
        }
        g.fill();
      }));
    }
  }

  spriteCache.set(key, list);
  return list;
}

class SeasonCanvasEngine {
  constructor(season) {
    this.season = season;
    this.canvas = document.createElement('canvas');
    this.canvas.id = 'season-canvas';
    this.canvas.className = `season-layer season-${season}`;
    this.canvas.setAttribute('aria-hidden', 'true');
    this.ctx = null;
    try {
      this.ctx = this.canvas.getContext?.('2d', { alpha: true, desynchronized: true }) || this.canvas.getContext?.('2d') || null;
    } catch { this.ctx = null; }
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.particles = [];
    this.sprites = [];
    this.raf = 0;
    this.lastTs = 0;
    this.lastDraw = 0;
    this.paused = false;
    this.resize();
    this.refreshSprites();
    this.seed();
  }

  refreshSprites() {
    this.sprites = getSprites(this.season, isLightTheme());
  }

  resize() {
    const w = Math.max(320, window.innerWidth || 1024);
    const h = Math.max(320, window.innerHeight || 768);
    // Ограничение DPR экономит fill-rate на HiDPI и слабых GPU при сохранении чёткости частиц
    const lowEnd = (navigator.hardwareConcurrency || 4) <= 4 || w <= 680;
    const dpr = Math.min(window.devicePixelRatio || 1, lowEnd ? 1 : 1.25);
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (this.ctx) this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  seed() {
    const compact = this.w <= 680;
    const count = this.season === 'winter'
      ? (compact ? 22 : 34)
      : this.season === 'summer'
        ? (compact ? 18 : 28)
        : (compact ? 16 : 26);

    const out = [];
    for (let i = 0; i < count; i++) {
      const depth = i % 5 === 0 ? 2 : (i % 2 === 0 ? 1 : 0);
      const u1 = (i * PHI + 0.13) % 1;
      const u2 = ((i * 0.7548776662) + 0.37) % 1;
      const u3 = ((i * 0.569840291) + 0.19) % 1;
      const p = {
        x: u1 * this.w,
        y: u2 * this.h,
        depth,
        phase: u3 * TAU,
        rot: u1 * TAU,
        spin: 0,
        flip: u2 * TAU,
        flipSpd: 0,
        swayAmp: 0,
        swaySpd: 0,
        vx: 0,
        vy: 0,
        size: 6,
        alpha: 0.4,
        pulseSpd: 0,
        spriteIdx: 0,
      };

      if (this.season === 'winter') {
        const isCrystal = (depth === 2 && i % 5 === 0) || (depth === 1 && i % 7 === 0);
        p.spriteIdx = isCrystal ? (1 + (i % 3)) : 0;
        p.size = isCrystal
          ? (depth === 2 ? (compact ? 12 : 15) + u2 * 5 : (compact ? 9 : 11) + u2 * 3)
          : (depth === 0 ? 3.2 + u2 * 2 : depth === 1 ? 5.2 + u2 * 2.6 : 7.8 + u2 * 3.4);
        p.vy = depth === 0 ? 24 + u3 * 16 : depth === 1 ? 38 + u3 * 22 : 54 + u3 * 24;
        p.swayAmp = 14 + u3 * 24;
        p.swaySpd = 0.45 + u2 * 0.55;
        p.spin = isCrystal ? (i % 2 === 0 ? 1 : -1) * (0.28 + u2 * 0.45) : 0;
        p.alpha = depth === 0 ? 0.24 + u2 * 0.16 : depth === 1 ? 0.38 + u2 * 0.20 : 0.44 + u2 * 0.22;
      } else if (this.season === 'spring') {
        const isPetal = depth >= 1 || i % 3 === 0;
        p.spriteIdx = isPetal ? (1 + (i % 3)) : 0;
        p.size = isPetal
          ? (depth === 2 ? (compact ? 12 : 14.5) + u2 * 5 : (compact ? 8.5 : 10.5) + u2 * 3.6)
          : 3.4 + u2 * 2.6;
        p.vy = depth === 0 ? 22 + u3 * 14 : depth === 1 ? 32 + u3 * 18 : 44 + u3 * 20;
        p.vx = (compact ? 12 : 20) + u3 * (compact ? 12 : 22);
        p.swayAmp = 16 + u2 * 22;
        p.swaySpd = 0.7 + u3 * 0.65;
        p.spin = isPetal ? (i % 2 === 0 ? 1 : -1) * (0.5 + u2 * 0.7) : 0;
        p.flipSpd = isPetal ? 1.2 + u3 * 1.1 : 0;
        p.alpha = depth === 0 ? 0.26 + u2 * 0.16 : depth === 1 ? 0.44 + u2 * 0.20 : 0.54 + u2 * 0.20;
      } else if (this.season === 'summer') {
        const isBokeh = depth === 2 && i % 2 === 0;
        p.spriteIdx = isBokeh ? 3 : (i % 5 === 0 ? 2 : (i % 3 === 0 ? 1 : 0));
        p.size = isBokeh
          ? (compact ? 11 : 15) + u2 * 6
          : (depth === 0 ? 4.4 + u2 * 2.4 : depth === 1 ? 6.8 + u2 * 3.2 : 9.4 + u2 * 3.8);
        p.vx = (i % 2 === 0 ? 1 : -1) * (4 + u3 * 10);
        p.vy = -(6 + u2 * 13);
        p.swayAmp = 14 + u2 * 24;
        p.swaySpd = 0.45 + u3 * 0.55;
        p.pulseSpd = 0.85 + u3 * 1.15;
        p.alpha = depth === 0 ? 0.28 + u2 * 0.20 : depth === 1 ? 0.46 + u2 * 0.24 : 0.52 + u2 * 0.24;
      } else {
        const isLeaf = depth >= 1 || i % 3 === 0;
        p.spriteIdx = isLeaf ? (1 + (i % 4)) : 0;
        p.size = isLeaf
          ? (depth === 2 ? (compact ? 13 : 16.5) + u2 * 5.5 : (compact ? 9.5 : 11.5) + u2 * 4)
          : 3.6 + u2 * 2.6;
        p.vy = depth === 0 ? 24 + u3 * 14 : depth === 1 ? 35 + u3 * 18 : 48 + u3 * 22;
        p.vx = (i % 3 === 0 ? -1 : 1) * ((compact ? 10 : 18) + u3 * (compact ? 12 : 20));
        p.swayAmp = 18 + u2 * 24;
        p.swaySpd = 0.65 + u3 * 0.6;
        p.spin = isLeaf ? (i % 2 === 0 ? 1 : -1) * (0.45 + u2 * 0.75) : 0;
        p.flipSpd = isLeaf ? 1.1 + u2 * 1.0 : 0;
        p.alpha = depth === 0 ? 0.26 + u2 * 0.16 : depth === 1 ? 0.44 + u2 * 0.20 : 0.54 + u2 * 0.20;
      }
      out.push(p);
    }
    this.particles = out;
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) {
      if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
      return;
    }
    if (!this.raf && this.ctx) {
      this.lastTs = 0;
      this.raf = requestAnimationFrame(this.tick);
    }
  }

  tick = (ts) => {
    this.raf = 0;
    if (this.paused || !this.ctx || !this.canvas.isConnected) return;
    // Адаптивный лимит FPS: ~30 к/с на мобильных, ~45 к/с на ПК
    const minFrameMs = this.w <= 680 ? 32 : 22;
    if (this.lastDraw && ts - this.lastDraw < minFrameMs) {
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    const dt = this.lastTs ? Math.min(0.06, Math.max(0.008, (ts - this.lastTs) / 1000)) : 0.024;
    this.lastTs = ts;
    this.lastDraw = ts;

    const ctx = this.ctx;
    const w = this.w;
    const h = this.h;
    ctx.clearRect(0, 0, w, h);

    const sprites = this.sprites;
    const list = this.particles;
    const isSummer = this.season === 'summer';
    const pad = 28;

    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      p.phase += p.swaySpd * dt;
      p.x += (p.vx + Math.cos(p.phase) * p.swayAmp * 0.45) * dt;
      p.y += p.vy * dt;
      if (p.spin) p.rot += p.spin * dt;
      if (p.flipSpd) p.flip += p.flipSpd * dt;

      if (isSummer) {
        if (p.y < -pad) { p.y = h + pad * 0.6; p.x = Math.random() * w; }
        if (p.x < -pad) p.x = w + pad * 0.5;
        else if (p.x > w + pad) p.x = -pad * 0.5;
      } else {
        if (p.y > h + pad) { p.y = -pad * 0.6; p.x = Math.random() * w; }
        if (p.x > w + pad) p.x = -pad * 0.5;
        else if (p.x < -pad) p.x = w + pad * 0.5;
      }

      const sp = sprites[p.spriteIdx];
      if (!sp) continue;

      const alpha = isSummer
        ? p.alpha * (0.28 + 0.72 * (0.5 + 0.5 * Math.sin(ts * 0.001 * p.pulseSpd + p.phase)))
        : p.alpha;
      ctx.globalAlpha = alpha;

      const half = p.size * 0.5;
      if (p.spin || p.flipSpd) {
        ctx.save();
        ctx.translate(p.x, p.y);
        if (p.spin) ctx.rotate(p.rot);
        if (p.flipSpd) ctx.scale(0.52 + 0.48 * Math.cos(p.flip), 1);
        ctx.drawImage(sp, -half, -half, p.size, p.size);
        ctx.restore();
      } else {
        ctx.drawImage(sp, p.x - half, p.y - half, p.size, p.size);
      }
    }
    ctx.globalAlpha = 1;
    this.raf = requestAnimationFrame(this.tick);
  };

  destroy() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    this.canvas.remove();
  }
}

let mountedSeason = null;
let engine = null;
let tabSnow = null;
let cachedPaused = null;
let cachedInPlayer = null;
let resizeTimer = 0;
let scrollPaused = false;
let scrollResumeTimer = 0;

function prefersReducedMotion() {
  try { return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

function syncPauseState() {
  const root = document.documentElement;
  const inPlayer = !!document.querySelector('.player-overlay:not(.mini)');
  const paused = document.hidden
    || inPlayer
    || prefersReducedMotion()
    || root.classList.contains('reduced-fx')
    || root.classList.contains('economy')
    || root.classList.contains('no-animations');
  if (paused === cachedPaused && inPlayer === cachedInPlayer) {
    engine?.setPaused(paused || scrollPaused);
    tabSnow?.setPaused(paused);
    return;
  }
  cachedPaused = paused;
  cachedInPlayer = inPlayer;
  root.classList.toggle('winter-paused', paused);
  root.classList.toggle('season-paused', paused);
  for (const id of ['season-atmo', 'season-top', 'season-canvas', 'season-tab-snow']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.classList.toggle('paused', paused);
    el.classList.toggle('hide-in-player', inPlayer);
  }
  engine?.setPaused(paused || scrollPaused);
  tabSnow?.setPaused(paused);
}

function removeLayers() {
  if (engine) { engine.destroy(); engine = null; }
  if (tabSnow) { tabSnow.destroy(); tabSnow = null; }
  for (const id of ['season-atmo', 'season-top', 'season-canvas', 'season-tab-snow', 'season-particles', 'winter-aurora', 'winter-snow', 'winter-garland']) {
    document.getElementById(id)?.remove();
  }
  document.documentElement.classList.remove('season-scrolling', 'has-garland');
  mountedSeason = null;
  cachedPaused = null;
  cachedInPlayer = null;
}

function isFxDisabled() {
  const root = document.documentElement;
  return root.classList.contains('reduced-fx') || root.classList.contains('economy');
}

export function applySeason() {
  const season = getActiveSeason();
  const root = document.documentElement;
  const fxOff = isFxDisabled();
  root.classList.toggle('seasonal-theme', !!season && !fxOff);
  root.classList.toggle('winter-theme', season === 'winter' && !fxOff);
  root.classList.toggle('has-garland', season === 'winter' && !fxOff);
  if (season && !fxOff) root.dataset.season = season;
  else delete root.dataset.season;

  if (!season || fxOff) {
    removeLayers();
    root.classList.remove('winter-paused', 'season-paused');
    return null;
  }

  if (mountedSeason !== season || !engine || !engine.canvas.isConnected) {
    removeLayers();
    const frag = document.createDocumentFragment();
    frag.appendChild(createAtmoLayer(season));
    const top = createTopLayer(season);
    if (top) frag.appendChild(top);
    engine = new SeasonCanvasEngine(season);
    frag.appendChild(engine.canvas);
    if (season === 'winter') {
      tabSnow = new TabSnowEngine();
      frag.appendChild(tabSnow.canvas);
    }
    document.body.appendChild(frag);
    mountedSeason = season;
  }
  syncPauseState();
  return season;
}

export function setSeasonMode(mode) {
  const m = SEASON_MODES.includes(mode) ? mode : 'auto';
  prefs.set('SEASON_MODE', m);
  prefs.set('WINTER_MODE', m === 'off' ? 'off' : m === 'winter' ? 'on' : 'auto');
  const active = applySeason();
  try { window.dispatchEvent(new CustomEvent('season-changed', { detail: { mode: m, season: active } })); } catch { /* ignore */ }
  return active;
}

export function applyWinter() {
  return applySeason() === 'winter';
}

export function setWinterMode(mode) {
  const m = mode === 'on' ? 'winter' : mode === 'off' ? 'off' : 'auto';
  return setSeasonMode(m) === 'winter';
}

let inited = false;
export function initWinter() {
  applySeason();
  if (inited) return;
  inited = true;
  document.addEventListener('visibilitychange', syncPauseState);
  window.addEventListener('animations-changed', syncPauseState);
  window.addEventListener('effects-changed', () => applySeason());
  window.addEventListener('layout-changed', syncPauseState);
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      engine?.resize();
      tabSnow?.resize();
      refreshWinterGarland();
    }, 160);
  }, { passive: true });
  // На мобильных (Android/iOS) приостанавливаем canvas и сезонные CSS-анимации во время активного скролла,
  // чтобы GPU-компоновщик WebView не сбрасывал кэш backdrop-filter и отдавал 100% ресурсов плавной прокрутке
  if (MOBILE) {
    const onScroll = () => {
      if (!engine) return;
      if (!scrollPaused) {
        scrollPaused = true;
        document.documentElement.classList.add('season-scrolling');
        engine.setPaused(true);
      }
      if (scrollResumeTimer) clearTimeout(scrollResumeTimer);
      scrollResumeTimer = setTimeout(() => {
        scrollResumeTimer = 0;
        scrollPaused = false;
        document.documentElement.classList.remove('season-scrolling');
        engine?.setPaused(!!cachedPaused);
      }, 220);
    };
    const vp = document.getElementById('viewport');
    if (vp) vp.addEventListener('scroll', onScroll, { passive: true });
  }
  window.addEventListener('uiscale-changed', () => {
    requestAnimationFrame(() => {
      engine?.resize();
      tabSnow?.resize();
      refreshWinterGarland();
    });
  });
  try {
    const mq = matchMedia('(prefers-reduced-motion: reduce)');
    if (mq.addEventListener) mq.addEventListener('change', syncPauseState);
  } catch { /* ignore */ }
  // При смене светлой/тёмной темы обновляем спрайты; при переключении economy / reduced-fx монтируем или полностью выгружаем сезонные слои
  let lastFxOff = isFxDisabled();
  new MutationObserver((records) => {
    for (let i = 0; i < records.length; i++) {
      const attr = records[i].attributeName;
      if (attr === 'data-theme') {
        engine?.refreshSprites();
        tabSnow?.refreshTheme();
      }
      if (attr === 'class') {
        const nowOff = isFxDisabled();
        if (nowOff !== lastFxOff) {
          lastFxOff = nowOff;
          applySeason();
        } else {
          syncPauseState();
        }
      }
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  // Реагируем только на появление/скрытие оверлея плеера
  const hasPlayerNode = (list) => {
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.nodeType === 1 && n.classList?.contains('player-overlay')) return true;
    }
    return false;
  };
  new MutationObserver((records) => {
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (hasPlayerNode(r.addedNodes) || hasPlayerNode(r.removedNodes)) {
        syncPauseState();
        return;
      }
    }
  }).observe(document.body, { childList: true });
}

export const initSeason = initWinter;
