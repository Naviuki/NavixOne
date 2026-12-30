// Интерактивный «лёгкий снежок» на верхних капсулах вкладок (.tabbar) для зимней темы.
// — Единый лёгкий <canvas id="season-tab-snow"> с pointer-events: none (не мешает кликам и прокрутке).
// — Физика сугроба на Float32Array (WeakMap по элементам .tabbar): плавное накопление до мягкого максимума,
//   выравнивание склонов (без пиков), сметaние курсором мыши или пальцем (со сдвигом снега в сторону и пушистыми частицами).
// — Учёт скругления капсулы, темы (светлая/тёмная), zoom интерфейса, липкого .appbar и автопаузы (0% CPU/GPU на паузе).

const BIN = 4;
const MAX_PUFFS = 88;
const MAX_FLAKES = 26;
const TAU = Math.PI * 2;

// ---------- Чистая геометрия и физика сугроба (тестируется в Node без DOM) ----------
export function computeCapsuleRidgeY(u, width, height) {
  const r = Math.min(height * 0.5, width * 0.5);
  if (r <= 0.5) return 0;
  if (u < r) {
    const dx = r - u;
    return r - Math.sqrt(Math.max(0, r * r - dx * dx));
  }
  if (u > width - r) {
    const dx = u - (width - r);
    return r - Math.sqrt(Math.max(0, r * r - dx * dx));
  }
  return 0;
}

export function createDriftProfile(width, height, { maxH = 6.8, seed = 0 } = {}) {
  const bins = Math.max(12, Math.ceil(width / BIN) + 1);
  const cap = new Float32Array(bins);
  const r = Math.min(height * 0.5, width * 0.5);
  // Держим снег аккуратно в пределах плоской вершины и плавных плеч капсулы (без вылета за углы)
  const inset = Math.max(8, r * 0.44);
  const span = Math.max(1, width - inset * 2);
  const ph1 = seed * 1.73 + 0.4;
  const ph2 = seed * 2.91 + 1.1;
  const ph3 = seed * 4.13 + 0.7;

  for (let i = 0; i < bins; i++) {
    const x = Math.min(width, i * BIN);
    if (x <= inset || x >= width - inset) {
      cap[i] = 0;
      continue;
    }
    const t = (x - inset) / span; // 0..1
    // Мягкий сход к нулю на краях — никаких резких ступенек
    const edge = Math.sin(t * Math.PI);
    const envelope = Math.pow(Math.max(0, edge), 0.85);
    // Природные мягкие перепады вместо плоской полосы
    const waves = 0.62
      + 0.22 * Math.sin(t * Math.PI * 3.0 + ph1)
      + 0.11 * Math.cos(t * Math.PI * 6.2 + ph2)
      + 0.05 * Math.sin(t * Math.PI * 9.5 + ph3);
    cap[i] = Math.max(0, maxH * envelope * waves);
  }
  return cap;
}

export function relaxSnowHeights(heights, caps, maxSlope = 0.9, rate = 0.24) {
  const n = heights.length;
  for (let i = 0; i < n - 1; i++) {
    const d = heights[i] - heights[i + 1];
    if (d > maxSlope) {
      const shift = Math.min((d - maxSlope) * rate, heights[i] * 0.35);
      heights[i] -= shift;
      const room = Math.max(0, caps[i + 1] * 1.18 - heights[i + 1]);
      heights[i + 1] += Math.min(shift, room + shift * 0.12);
    }
  }
  for (let i = n - 1; i > 0; i--) {
    const d = heights[i] - heights[i - 1];
    if (d > maxSlope) {
      const shift = Math.min((d - maxSlope) * rate, heights[i] * 0.35);
      heights[i] -= shift;
      const room = Math.max(0, caps[i - 1] * 1.18 - heights[i - 1]);
      heights[i - 1] += Math.min(shift, room + shift * 0.12);
    }
  }
}

export function isPointOnSnow(heights, localX, py, top, width, height, { padY = 4, minSnow = 0.22 } = {}) {
  const n = heights.length;
  if (!n || localX < 0 || localX > width) return false;
  const bi = Math.max(0, Math.min(n - 1, Math.round(localX / BIN)));
  const localH = heights[bi];
  if (localH < minSnow) return false;
  const ridgeY = top + computeCapsuleRidgeY(localX, width, height);
  const snowTop = ridgeY - localH;
  const snowBot = ridgeY + 2;
  return py >= snowTop - padY && py <= snowBot + padY;
}

export function sweepSnowColumn(heights, caps, localX, radius, strength, dirX, { py = null, top = 0, width = 0, height = 0, padY = 4 } = {}) {
  const n = heights.length;
  if (!n || radius <= 0) return 0;
  const start = Math.max(0, Math.floor((localX - radius) / BIN));
  const end = Math.min(n - 1, Math.ceil((localX + radius) / BIN));
  let swept = 0;
  for (let i = start; i <= end; i++) {
    const cur = heights[i];
    if (cur <= 0.14) continue;
    const x = i * BIN;
    const dist = Math.abs(x - localX);
    if (dist >= radius) continue;
    // Если передана Y-координата указателя, сметаем только те колонки, которых он реально касается
    if (py !== null && width > 0 && height > 0) {
      const rY = top + computeCapsuleRidgeY(Math.min(width, x), width, height);
      if (py < rY - cur - padY || py > rY + 2 + padY) continue;
    }
    const k = Math.cos((dist / radius) * Math.PI * 0.5);
    const amount = cur * Math.min(0.96, k * k * strength);
    if (amount <= 0.02) continue;
    heights[i] = Math.max(0, cur - amount);
    swept += amount;
    // Небольшой сдвиг части снега в сторону взмаха — ощущение живого сметания
    if (dirX !== 0) {
      const pushIdx = i + (dirX > 0 ? 3 : -3);
      if (pushIdx >= 0 && pushIdx < n && caps[pushIdx] > 0.25) {
        const limit = caps[pushIdx] * 1.15;
        heights[pushIdx] = Math.min(limit, heights[pushIdx] + amount * 0.20);
      }
    }
  }
  return swept;
}

// ---------- Спрайт мягкой снежинки/пуха (1 offscreen canvas) ----------
function createPuffSprite(light) {
  const s = 24;
  const c = document.createElement('canvas');
  c.width = s;
  c.height = s;
  const g = c.getContext?.('2d');
  if (!g) return null;
  const r = s * 0.5;
  const gr = g.createRadialGradient(r * 0.9, r * 0.9, 0, r, r, r);
  if (light) {
    gr.addColorStop(0, 'rgba(255,255,255,0.98)');
    gr.addColorStop(0.55, 'rgba(182,212,242,0.72)');
    gr.addColorStop(1, 'rgba(150,190,232,0)');
  } else {
    gr.addColorStop(0, 'rgba(255,255,255,0.98)');
    gr.addColorStop(0.52, 'rgba(218,240,255,0.74)');
    gr.addColorStop(1, 'rgba(182,222,255,0)');
  }
  g.fillStyle = gr;
  g.fillRect(0, 0, s, s);
  return c;
}

function getDocZoom() {
  return parseFloat(document.documentElement.style.zoom) || 1;
}

function isLightTheme() {
  return document.documentElement.dataset.theme === 'light';
}

export class TabSnowEngine {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.id = 'season-tab-snow';
    this.canvas.className = 'season-layer season-winter';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.ctx = null;
    try {
      this.ctx = this.canvas.getContext?.('2d', { alpha: true, desynchronized: true }) || this.canvas.getContext?.('2d') || null;
    } catch { this.ctx = null; }

    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.paused = false;
    this.light = isLightTheme();
    this.sprite = createPuffSprite(this.light);

    this.drifts = new WeakMap(); // tabbar Element -> drift state
    this.seedCounter = 1;
    this.visibleTabs = []; // cached visible .tabbar elements
    this.lastScan = 0;

    this.puffs = [];
    this.flakes = [];
    this.raf = 0;
    this.lastTs = 0;
    this.lastDraw = 0;
    this.burstUntil = 0; // до этого момента рисуем на полном FPS (плавное сметание)

    this.prevPtr = null; // { x, y, t, touch }
    this.boundPointerMove = (e) => this.onPointerMove(e);
    this.boundPointerDown = (e) => this.onPointerDown(e);
    this.boundPointerUp = () => { this.prevPtr = null; };
    this.boundTouchMove = (e) => this.onTouchMove(e);
    this.boundTouchEnd = () => { this.prevPtr = null; };
    this.boundScreenShown = () => { this.lastScan = 0; this.wake(); };
    this.boundScroll = () => { this.onViewportScroll(); };

    this.resize();
    this.attachListeners();
  }

  attachListeners() {
    window.addEventListener('pointermove', this.boundPointerMove, { passive: true });
    window.addEventListener('pointerdown', this.boundPointerDown, { passive: true });
    window.addEventListener('pointerup', this.boundPointerUp, { passive: true });
    window.addEventListener('pointercancel', this.boundPointerUp, { passive: true });
    window.addEventListener('touchmove', this.boundTouchMove, { passive: true });
    window.addEventListener('touchend', this.boundTouchEnd, { passive: true });
    window.addEventListener('touchcancel', this.boundTouchEnd, { passive: true });
    window.addEventListener('screen-shown', this.boundScreenShown);
    const vp = document.getElementById('viewport');
    if (vp) vp.addEventListener('scroll', this.boundScroll, { passive: true });
    this._vp = vp;
  }

  refreshTheme() {
    const next = isLightTheme();
    if (next === this.light && this.sprite) return;
    this.light = next;
    this.sprite = createPuffSprite(next);
  }

  resize() {
    const z = getDocZoom();
    const w = Math.max(320, Math.round((window.innerWidth || 1024) / z));
    const h = Math.max(320, Math.round((window.innerHeight || 768) / z));
    const lowEnd = (navigator.hardwareConcurrency || 4) <= 4 || w <= 680;
    const dpr = Math.min(window.devicePixelRatio || 1, lowEnd ? 1 : 1.5);
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (this.ctx) this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.lastScan = 0;
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) {
      if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
      return;
    }
    this.wake();
  }

  wake() {
    if (this.paused || !this.ctx || !this.canvas.isConnected) return;
    if (!this.raf) {
      this.lastTs = 0;
      this.raf = requestAnimationFrame(this.tick);
    }
  }

  onViewportScroll() {
    if (this.paused || !this.ctx || !this.canvas.isConnected) return;
    // Мгновенно перерисовываем сугроб вслед за липкой полосой вкладок (без задержки rAF-троттлинга)
    this.lastDraw = 0;
    this.wake();
  }

  scanTabs(now) {
    const z = getDocZoom();
    if (now - this.lastScan > 350 || !this.visibleTabs.length) {
      this.lastScan = now;
      const all = document.querySelectorAll('.tabbar');
      const next = [];
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        if (el.offsetParent === null) continue;
        next.push(el);
      }
      this.visibleTabs = next;
    }
    const items = [];
    for (let i = 0; i < this.visibleTabs.length; i++) {
      const el = this.visibleTabs[i];
      if (!el.isConnected || el.offsetParent === null) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 16) continue;
      const left = r.left / z;
      const top = r.top / z;
      const width = r.width / z;
      const height = r.height / z;
      if (top + height < -24 || top > this.h + 32 || left + width < 0 || left > this.w) continue;
      const drift = this.ensureDrift(el, width, height);
      items.push({ el, left, top, width, height, drift });
    }
    return items;
  }

  ensureDrift(el, width, height) {
    const compact = this.w <= 680 || height <= 38;
    // Всегда умещается в верхний зазор капсулы (8px) без срезания под шапкой .appbar
    const maxH = compact ? 5.2 : 6.8;
    let d = this.drifts.get(el);
    const needBins = Math.max(12, Math.ceil(width / BIN) + 1);
    if (!d) {
      const seed = this.seedCounter++;
      const cap = createDriftProfile(width, height, { maxH, seed });
      const h = new Float32Array(cap.length);
      // Лёгкое начальное припорошение (~24%), чтобы снежок сразу был заметен и плавно нарастал
      for (let i = 0; i < h.length; i++) h[i] = cap[i] * 0.24;
      const sparkles = [];
      for (let k = 0; k < Math.max(3, Math.floor(width / 85)); k++) {
        sparkles.push({ u: 0.08 + ((k * 0.6180339 + seed * 0.17) % 0.84), ph: k * 2.1 + seed });
      }
      d = {
        w: width,
        h: height,
        maxH,
        seed,
        cap,
        heights: h,
        sparkles,
        cooldown: new Float32Array(cap.length), // пауза перед новым засыпанием после сметания
      };
      this.drifts.set(el, d);
    } else if (Math.abs(d.w - width) > 2 || Math.abs(d.h - height) > 2 || d.cap.length !== needBins) {
      const nextCap = createDriftProfile(width, height, { maxH, seed: d.seed });
      const nextH = new Float32Array(nextCap.length);
      const nextCool = new Float32Array(nextCap.length);
      const oldLen = d.heights.length;
      for (let i = 0; i < nextH.length; i++) {
        const src = Math.min(oldLen - 1, Math.round((i / Math.max(1, nextH.length - 1)) * Math.max(0, oldLen - 1)));
        nextH[i] = Math.min(nextCap[i] * 1.15, d.heights[src]);
      }
      d.w = width;
      d.h = height;
      d.maxH = maxH;
      d.cap = nextCap;
      d.heights = nextH;
      d.cooldown = nextCool;
    }
    return d;
  }

  getClipBounds() {
    let minX = 0;
    let maxX = this.w;
    let minY = 0;
    const z = getDocZoom();
    const vp = this._vp && this._vp.isConnected ? this._vp : document.getElementById('viewport');
    this._vp = vp;
    if (vp) {
      const vr = vp.getBoundingClientRect();
      minX = Math.max(0, vr.left / z);
      maxX = Math.min(this.w, vr.right / z);
      minY = Math.max(0, vr.top / z);
    }
    return { minX, maxX, minY };
  }

  spawnPuff(x, y, vx, vy, size, alpha) {
    if (this.puffs.length >= MAX_PUFFS) this.puffs.shift();
    this.puffs.push({
      x,
      y,
      vx,
      vy,
      size,
      alpha,
      life: 0,
      maxLife: 0.45 + Math.random() * 0.52,
      sway: Math.random() * TAU,
    });
  }

  applySweepSegment(x0, y0, x1, y1, touch) {
    if (this.paused || !this.visibleTabs.length) return;
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dist = Math.hypot(dx, dy);
    const radius = touch ? 24 : 18;
    const padY = touch ? 7 : 4;
    const steps = Math.max(1, Math.min(10, Math.ceil(dist / 10)));
    const strength = Math.min(0.90, 0.34 + dist * 0.02);
    const dirX = Math.abs(dx) > 1.2 ? (dx > 0 ? 1 : -1) : 0;
    const z = getDocZoom();
    let anyHit = false;

    for (let t = 0; t < this.visibleTabs.length; t++) {
      const el = this.visibleTabs[t];
      if (!el.isConnected || el.offsetParent === null) continue;
      const r = el.getBoundingClientRect();
      const left = r.left / z;
      const top = r.top / z;
      const width = r.width / z;
      const height = r.height / z;
      if (width < 40 || height < 16) continue;
      const drift = this.drifts.get(el);
      if (!drift) continue;

      // Быстрое отсечение вне самой полосы снега (касания кнопок/подписей ниже никогда не трогают сугроб)
      const minY = top - drift.maxH - padY - 2;
      const maxY = top + Math.min(height * 0.34, Math.min(height * 0.5, width * 0.5) * 0.45) + padY + 2;
      const segMinY = Math.min(y0, y1);
      const segMaxY = Math.max(y0, y1);
      const segMinX = Math.min(x0, x1);
      const segMaxX = Math.max(x0, x1);
      if (segMaxY < minY || segMinY > maxY || segMaxX < left - padY || segMinX > left + width + padY) continue;

      for (let s = 0; s <= steps; s++) {
        const f = s / steps;
        const px = x0 + dx * f;
        const py = y0 + dy * f;
        const localX = px - left;
        if (!isPointOnSnow(drift.heights, localX, py, top, width, height, { padY })) continue;

        const swept = sweepSnowColumn(drift.heights, drift.cap, localX, radius, strength / Math.sqrt(steps), dirX, {
          py,
          top,
          width,
          height,
          padY,
        });
        if (swept > 0.14) {
          anyHit = true;
          // Короткая пауза перед тем как снег снова начнёт ложиться в очищенную полосу
          const cStart = Math.max(0, Math.floor((localX - radius * 0.85) / BIN));
          const cEnd = Math.min(drift.cooldown.length - 1, Math.ceil((localX + radius * 0.85) / BIN));
          for (let ci = cStart; ci <= cEnd; ci++) drift.cooldown[ci] = 1.9;

          const count = Math.min(5, Math.max(1, Math.round(swept * 0.55)));
          const ridgeY = top + computeCapsuleRidgeY(Math.max(0, Math.min(width, localX)), width, height);
          for (let k = 0; k < count; k++) {
            const pvx = dx * 5.0 + (Math.random() - 0.5) * 76;
            const pvy = Math.min(-26, dy * 3.4 - 30 - Math.random() * 54);
            this.spawnPuff(
              px + (Math.random() - 0.5) * 14,
              ridgeY - Math.random() * 4.5,
              pvx,
              pvy,
              3.4 + Math.random() * 4.2,
              0.70 + Math.random() * 0.24,
            );
          }
        }
      }
    }

    if (anyHit) {
      this.burstUntil = performance.now() + 950;
      this.wake();
    }
  }

  onPointerMove(e) {
    if (this.paused) return;
    const z = getDocZoom();
    const x = e.clientX / z;
    const y = e.clientY / z;
    const touch = e.pointerType === 'touch';
    const now = performance.now();
    if (this.prevPtr && now - this.prevPtr.t < 110) {
      this.applySweepSegment(this.prevPtr.x, this.prevPtr.y, x, y, touch);
    } else {
      this.applySweepSegment(x - 1, y, x, y, touch);
    }
    this.prevPtr = { x, y, t: now, touch };
  }

  onPointerDown(e) {
    if (this.paused) return;
    const z = getDocZoom();
    const x = e.clientX / z;
    const y = e.clientY / z;
    const touch = e.pointerType === 'touch';
    this.prevPtr = { x, y, t: performance.now(), touch };
    this.applySweepSegment(x - 6, y, x + 6, y, touch);
  }

  onTouchMove(e) {
    if (this.paused || !e.touches || !e.touches.length) return;
    const t0 = e.touches[0];
    const z = getDocZoom();
    const x = t0.clientX / z;
    const y = t0.clientY / z;
    const now = performance.now();
    if (this.prevPtr && now - this.prevPtr.t < 120) {
      this.applySweepSegment(this.prevPtr.x, this.prevPtr.y, x, y, true);
    } else {
      this.applySweepSegment(x - 2, y, x + 2, y, true);
    }
    this.prevPtr = { x, y, t: now, touch: true };
  }

  updateFlakes(items, dt) {
    if (!items.length) {
      this.flakes.length = 0;
      return;
    }
    const desired = Math.min(MAX_FLAKES, items.length * 10);
    while (this.flakes.length < desired) {
      const target = items[Math.floor(Math.random() * items.length)];
      this.flakes.push({
        u: 0.04 + Math.random() * 0.92,
        yOff: -12 - Math.random() * 54,
        vy: 15 + Math.random() * 19,
        vx: (Math.random() - 0.5) * 14,
        ph: Math.random() * TAU,
        size: 2.2 + Math.random() * 2.6,
        alpha: 0.42 + Math.random() * 0.42,
        tabIdx: items.indexOf(target),
      });
    }
    if (this.flakes.length > desired) this.flakes.length = desired;

    for (let i = 0; i < this.flakes.length; i++) {
      const f = this.flakes[i];
      const item = items[f.tabIdx % items.length];
      f.ph += 1.6 * dt;
      f.yOff += f.vy * dt;
      f.u += ((f.vx + Math.sin(f.ph) * 7) * dt) / Math.max(40, item.width);
      const localX = f.u * item.width;
      if (f.u < 0.02 || f.u > 0.98) {
        f.u = 0.05 + Math.random() * 0.9;
        f.yOff = -16 - Math.random() * 44;
        continue;
      }
      const ridgeLocal = computeCapsuleRidgeY(localX, item.width, item.height);
      const bin = Math.max(0, Math.min(item.drift.heights.length - 1, Math.round(localX / BIN)));
      const snowTop = ridgeLocal - item.drift.heights[bin];
      if (f.yOff >= snowTop) {
        // Мягкое приземление снежинки: небольшая горка с колоколообразным профилем
        const d = item.drift;
        const add = 0.36 + Math.random() * 0.28;
        for (let k = -2; k <= 2; k++) {
          const j = bin + k;
          if (j < 0 || j >= d.heights.length || d.cap[j] <= 0.1 || d.cooldown[j] > 0) continue;
          const wgt = 1 - Math.abs(k) / 3;
          d.heights[j] = Math.min(d.cap[j], d.heights[j] + add * wgt * 0.55);
        }
        // Микро-искра при попадании
        if (Math.random() < 0.35) {
          this.spawnPuff(item.left + localX, item.top + snowTop - 1, (Math.random() - 0.5) * 16, -12 - Math.random() * 14, 2.8, 0.5);
        }
        f.tabIdx = Math.floor(Math.random() * items.length);
        f.u = 0.05 + Math.random() * 0.9;
        f.yOff = -18 - Math.random() * 52;
      }
    }
  }

  drawDrift(ctx, item, ts) {
    const { left, top, width, height, drift } = item;
    const hArr = drift.heights;
    const n = hArr.length;
    if (n < 3) return;

    // Пропускаем совсем пустой сугроб
    let maxVal = 0;
    for (let i = 0; i < n; i++) if (hArr[i] > maxVal) maxVal = hArr[i];
    if (maxVal < 0.22) return;

    // Разбиваем сугроб на отдельные непустые островки, игнорируя микроскопические пылинки (никаких резких «линий»)
    const runs = [];
    let i = 0;
    while (i < n) {
      if (hArr[i] < 0.24) { i++; continue; }
      const s0 = Math.max(0, i - 2);
      let peak = 0;
      while (i < n && hArr[i] >= 0.24) {
        if (hArr[i] > peak) peak = hArr[i];
        i++;
      }
      const s1 = Math.min(n - 1, i + 1);
      if (peak >= 0.45 && s1 - s0 >= 3) runs.push([s0, s1]);
    }
    if (!runs.length) return;

    const gTop = Math.round((top - drift.maxH - 0.5) * 2) * 0.5;
    const gBot = Math.round((top + 4.5) * 2) * 0.5;
    const gradKey = `${gTop}|${gBot}|${this.light ? 1 : 0}`;
    let fill = drift._gradKey === gradKey ? drift._grad : null;
    if (!fill) {
      fill = ctx.createLinearGradient(0, gTop, 0, gBot);
      if (this.light) {
        fill.addColorStop(0, 'rgba(255, 255, 255, 0.99)');
        fill.addColorStop(0.55, 'rgba(241, 248, 255, 0.94)');
        fill.addColorStop(1, 'rgba(182, 212, 240, 0.56)');
      } else {
        fill.addColorStop(0, 'rgba(248, 252, 255, 0.96)');
        fill.addColorStop(0.58, 'rgba(218, 237, 254, 0.84)');
        fill.addColorStop(1, 'rgba(176, 212, 246, 0.08)');
      }
      drift._gradKey = gradKey;
      drift._grad = fill;
    }

    ctx.fillStyle = fill;
    ctx.shadowColor = this.light ? 'rgba(94, 138, 186, 0.28)' : 'rgba(182, 224, 255, 0.16)';
    ctx.shadowBlur = this.light ? 3.5 : 3;
    ctx.shadowOffsetY = 0.6;

    for (let r = 0; r < runs.length; r++) {
      const [s0, s1] = runs[r];
      const topPts = [];
      const botPts = [];
      for (let k = s0; k <= s1; k++) {
        const edgeFade = k === s0 || k === s1 ? 0 : (k === s0 + 1 || k === s1 - 1 ? 0.55 : 1);
        const val = hArr[k] * edgeFade;
        const u = Math.min(width, k * BIN);
        const rY = top + computeCapsuleRidgeY(u, width, height);
        const lip = Math.min(1.5, val * 0.26);
        topPts.push([left + u, rY - val]);
        botPts.push([left + u, rY + lip]);
      }
      ctx.beginPath();
      ctx.moveTo(topPts[0][0], topPts[0][1]);
      for (let k = 1; k < topPts.length - 1; k++) {
        const mx = (topPts[k][0] + topPts[k + 1][0]) * 0.5;
        const my = (topPts[k][1] + topPts[k + 1][1]) * 0.5;
        ctx.quadraticCurveTo(topPts[k][0], topPts[k][1], mx, my);
      }
      const last = topPts.length - 1;
      ctx.lineTo(topPts[last][0], topPts[last][1]);
      for (let k = last - 1; k > 0; k--) {
        const mx = (botPts[k][0] + botPts[k - 1][0]) * 0.5;
        const my = (botPts[k][1] + botPts[k - 1][1]) * 0.5;
        ctx.quadraticCurveTo(botPts[k][0], botPts[k][1], mx, my);
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;

    // Тонкий морозный блик-мерцание по гребню сугроба
    const sec = ts * 0.0022;
    ctx.fillStyle = this.light ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.92)';
    for (let s = 0; s < drift.sparkles.length; s++) {
      const sp = drift.sparkles[s];
      const u = sp.u * width;
      const bi = Math.max(0, Math.min(n - 1, Math.round(u / BIN)));
      const hv = hArr[bi];
      if (hv < 2.2) continue;
      const tw = Math.max(0, Math.sin(sec + sp.ph));
      if (tw < 0.65) continue;
      const sx = left + u;
      const sy = top + computeCapsuleRidgeY(u, width, height) - hv + 1.2;
      ctx.globalAlpha = (tw - 0.65) * 2.4;
      ctx.beginPath();
      ctx.arc(sx, sy, 1.15, 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  tick = (ts) => {
    this.raf = 0;
    if (this.paused || !this.ctx || !this.canvas.isConnected) return;
    const isBurst = ts < this.burstUntil || this.puffs.length > 0;
    const minFrameMs = isBurst ? 14 : (this.w <= 680 ? 34 : 28);
    if (this.lastDraw && ts - this.lastDraw < minFrameMs) {
      this.raf = requestAnimationFrame(this.tick);
      return;
    }
    const dt = this.lastTs ? Math.min(0.06, Math.max(0.008, (ts - this.lastTs) / 1000)) : 0.024;
    this.lastTs = ts;
    this.lastDraw = ts;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);

    const items = this.scanTabs(ts);

    // Обновляем сугробы (плавное накопление + выравнивание склонов)
    for (let i = 0; i < items.length; i++) {
      const d = items[i].drift;
      const hArr = d.heights;
      const cap = d.cap;
      const cool = d.cooldown;
      const fillRate = dt * 0.28; // мягкое равномерное заполнение до максимума (~18–26 сек)
      for (let j = 0; j < hArr.length; j++) {
        if (cool[j] > 0) cool[j] = Math.max(0, cool[j] - dt);
        else if (cap[j] > 0.1 && hArr[j] < cap[j]) {
          hArr[j] = Math.min(cap[j], hArr[j] + fillRate * (0.45 + 0.55 * (cap[j] / d.maxH)));
        }
      }
      relaxSnowHeights(hArr, cap, 1.15, 0.22);
    }

    this.updateFlakes(items, dt);

    // Обновляем частицы сметаемого снега
    if (this.puffs.length) {
      const sp = this.sprite;
      for (let i = this.puffs.length - 1; i >= 0; i--) {
        const p = this.puffs[i];
        p.life += dt;
        if (p.life >= p.maxLife) {
          this.puffs.splice(i, 1);
          continue;
        }
        p.sway += 4.2 * dt;
        p.vx *= Math.pow(0.28, dt);
        p.vy += 170 * dt;
        p.x += (p.vx + Math.sin(p.sway) * 14) * dt;
        p.y += p.vy * dt;
      }
      if (sp) {
        const clip = this.getClipBounds();
        ctx.save();
        ctx.beginPath();
        ctx.rect(clip.minX, clip.minY, Math.max(0, clip.maxX - clip.minX), Math.max(0, this.h - clip.minY));
        ctx.clip();
        for (let i = 0; i < this.puffs.length; i++) {
          const p = this.puffs[i];
          const fade = 1 - p.life / p.maxLife;
          ctx.globalAlpha = p.alpha * fade * fade;
          const half = p.size * 0.5;
          ctx.drawImage(sp, p.x - half, p.y - half, p.size, p.size);
        }
        ctx.restore();
        ctx.globalAlpha = 1;
      }
    }

    if (items.length) {
      const clip = this.getClipBounds();
      ctx.save();
      ctx.beginPath();
      ctx.rect(clip.minX, clip.minY, Math.max(0, clip.maxX - clip.minX), Math.max(0, this.h - clip.minY));
      ctx.clip();

      // Лёгкие падающие снежинки прямо над капсулами
      if (this.sprite) {
        for (let i = 0; i < this.flakes.length; i++) {
          const f = this.flakes[i];
          const item = items[f.tabIdx % items.length];
          const fx = item.left + f.u * item.width;
          const fy = item.top + f.yOff;
          if (fy < clip.minY - 6 || fy > this.h) continue;
          ctx.globalAlpha = f.alpha;
          const half = f.size * 0.5;
          ctx.drawImage(this.sprite, fx - half, fy - half, f.size, f.size);
        }
        ctx.globalAlpha = 1;
      }

      // Сами сугробы на каждой видимой полосе вкладок
      for (let i = 0; i < items.length; i++) {
        this.drawDrift(ctx, items[i], ts);
      }
      ctx.restore();
    }

    this.raf = requestAnimationFrame(this.tick);
  };

  destroy() {
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = 0; }
    window.removeEventListener('pointermove', this.boundPointerMove);
    window.removeEventListener('pointerdown', this.boundPointerDown);
    window.removeEventListener('pointerup', this.boundPointerUp);
    window.removeEventListener('pointercancel', this.boundPointerUp);
    window.removeEventListener('touchmove', this.boundTouchMove);
    window.removeEventListener('touchend', this.boundTouchEnd);
    window.removeEventListener('touchcancel', this.boundTouchEnd);
    window.removeEventListener('screen-shown', this.boundScreenShown);
    this._vp?.removeEventListener('scroll', this.boundScroll);
    this.canvas.remove();
  }
}
