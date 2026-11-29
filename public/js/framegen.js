// Генератор кадров (интерполяция в реальном времени на WebGL2):
// повышает плавность аниме (24 → 48 / 60 / частота экрана) отдельно или поверх нейросетевого апскейла.
//
// Конвейер на GPU:
//  1. При приходе нового кадра (из <video> или из холста апскейла через pushFrame):
//     - загружаем кадр в кольцевую пару текстур (texPrev / texCurr);
//     - считаем смену сцены по уменьшенной яркостной карте (16×12) — на склейках интерполяция мгновенно
//       отключается на один интервал, чтобы не было «призраков»;
//     - один раз на исходный кадр (24 раза/с) оцениваем поле движения (block matching на сетке ~160×90)
//       и сглаживаем его 3×3 фильтром, чтобы контуры аниме не рвались.
//  2. На requestAnimationFrame с целевой частотой рисуем промежуточный кадр:
//     - двунаправленный motion-compensated warp (prev → t ← curr);
//     - проверка фотометрической согласованности (защита от двоения при быстрых движениях);
//     - шторка сравнения (split) и удержание оригинала (C).
import { prefs } from './store.js';
import { has, ANDROID } from './platform.js';

export const FG_MODES = ['off', 'auto', 'x2', '60', 'display'];
export const FG_MODE_LABEL = {
  off: 'Выкл',
  auto: 'Авто',
  x2: '×2 (48 к/с)',
  '60': '60 к/с',
  display: 'Частота экрана',
};
export const FG_SMOOTH = ['balanced', 'smooth', 'sharp'];
export const FG_SMOOTH_LABEL = {
  balanced: 'Сбалансированная',
  smooth: 'Макс. плавность',
  sharp: 'Чёткие контуры',
};

const VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// Проход 1: оценка оптического потока (грубый + уточняющий поиск по 3×3 патчам яркости).
// Кодируем смещение (dx, dy) в диапазоне [-MAX_SHIFT, +MAX_SHIFT] в каналы RG, уверенность в B, локальный срез в A.
const FS_FLOW = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform vec2 uTexel;
uniform float uMaxShift;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

float patchSad(vec2 uv, vec2 shift) {
  float s = 0.0;
  vec2 p0 = clamp(uv - shift * 0.5, vec2(0.002), vec2(0.998));
  vec2 p1 = clamp(uv + shift * 0.5, vec2(0.002), vec2(0.998));
  // 5-точечный крест — быстро и устойчиво к шуму сжатия
  vec2 o = uTexel * 2.0;
  s += abs(luma(texture(uPrev, p0).rgb) - luma(texture(uCurr, p1).rgb)) * 2.0;
  s += abs(luma(texture(uPrev, p0 + vec2(o.x, 0.0)).rgb) - luma(texture(uCurr, p1 + vec2(o.x, 0.0)).rgb));
  s += abs(luma(texture(uPrev, p0 - vec2(o.x, 0.0)).rgb) - luma(texture(uCurr, p1 - vec2(o.x, 0.0)).rgb));
  s += abs(luma(texture(uPrev, p0 + vec2(0.0, o.y)).rgb) - luma(texture(uCurr, p1 + vec2(0.0, o.y)).rgb));
  s += abs(luma(texture(uPrev, p0 - vec2(0.0, o.y)).rgb) - luma(texture(uCurr, p1 - vec2(0.0, o.y)).rgb));
  return s / 6.0;
}

void main() {
  float zeroErr = patchSad(vUv, vec2(0.0));
  vec2 best = vec2(0.0);
  float bestErr = zeroErr;

  // Грубый поиск 5×5 (шаг 0.4 * uMaxShift)
  float step1 = uMaxShift * 0.4;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = vec2(float(x), float(y)) * step1;
      float e = patchSad(vUv, cand) + length(cand) * 0.12;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  // Уточнение 3×3 вокруг лучшего вектора
  float step2 = step1 * 0.42;
  vec2 center = best;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = clamp(center + vec2(float(x), float(y)) * step2, vec2(-uMaxShift), vec2(uMaxShift));
      float e = patchSad(vUv, cand) + length(cand) * 0.08;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  // На статичных кадрах или микро-шуме удерживаем нулевой вектор
  if (zeroErr < bestErr + 0.008) { best = vec2(0.0); bestErr = zeroErr; }

  float conf = clamp(1.0 - bestErr * 4.5, 0.0, 1.0);
  vec2 enc = clamp(best / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, conf, clamp(bestErr * 3.0, 0.0, 1.0));
}`;

// Проход 2: пространственное сглаживание поля движения (убирает рваные границы на контурах аниме)
const FS_SMOOTH = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uFlow;
uniform vec2 uFlowTexel;

void main() {
  vec4 acc = vec4(0.0);
  float wsum = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec4 s = texture(uFlow, vUv + vec2(float(x), float(y)) * uFlowTexel);
      float spatial = (x == 0 && y == 0) ? 2.5 : (x == 0 || y == 0) ? 1.25 : 0.75;
      float w = spatial * (0.25 + s.b);
      acc += s * w;
      wsum += w;
    }
  }
  frag = acc / max(wsum, 0.0001);
}`;

// Проход 3: синтез промежуточного кадра (двунаправленный warp + защита от артефактов на окклюзиях)
const FS_INTERP = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform sampler2D uFlow;
uniform float uAlpha;
uniform float uMaxShift;
uniform float uSplit;
uniform float uSceneCut;
uniform int uSmoothMode; // 0 = balanced, 1 = smooth, 2 = sharp

void main() {
  vec3 rawCurr = texture(uCurr, vUv).rgb;
  // Левее шторки — исходный кадр без интерполяции
  if (uSplit > 0.0 && vUv.x < uSplit) {
    frag = vec4(rawCurr, 1.0);
    return;
  }
  // Смена сцены или момент прихода реального кадра — показываем чистый кадр без смешивания
  if (uSceneCut > 0.5 || uAlpha >= 0.985) {
    frag = vec4(rawCurr, 1.0);
    return;
  }
  if (uAlpha <= 0.015) {
    frag = vec4(texture(uPrev, vUv).rgb, 1.0);
    return;
  }

  vec4 fl = texture(uFlow, vUv);
  vec2 v = (fl.rg - 0.5) * 2.0 * uMaxShift;
  float conf = fl.b;

  // Позиции выборки в предыдущем и текущем кадре вдоль вектора движения
  vec2 uv0 = clamp(vUv - v * uAlpha, vec2(0.001), vec2(0.999));
  vec2 uv1 = clamp(vUv + v * (1.0 - uAlpha), vec2(0.001), vec2(0.999));
  vec3 c0 = texture(uPrev, uv0).rgb;
  vec3 c1 = texture(uCurr, uv1).rgb;

  // Проверка фотометрической согласованности (если warped-пиксели сильно разошлись — окклюзия/быстрый рывок)
  float diff = length(c0 - c1) * 0.577;
  float thresh = uSmoothMode == 1 ? 0.32 : uSmoothMode == 2 ? 0.13 : 0.21;
  float trust = conf * (1.0 - smoothstep(thresh * 0.45, thresh, diff));

  vec3 warped = mix(c0, c1, uAlpha);
  vec3 fallback = uSmoothMode == 1
    ? mix(texture(uPrev, vUv).rgb, rawCurr, uAlpha)
    : (uAlpha < 0.5 ? texture(uPrev, vUv).rgb : rawCurr);

  // В режиме «Чёткие контуры» при низкой уверенности быстрее привязываемся к чёткому кадру
  float blendWeight = uSmoothMode == 2 ? smoothstep(0.15, 0.7, trust) : smoothstep(0.05, 0.55, trust);
  vec3 outCol = mix(fallback, warped, blendWeight);
  frag = vec4(clamp(outCol, 0.0, 1.0), 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const err = gl.getShaderInfoLog(s) || 'shader compile error';
    gl.deleteShader(s);
    throw new Error(err);
  }
  return s;
}

function linkProgram(gl, vsSrc, fsSrc) {
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const err = gl.getProgramInfoLog(p) || 'program link error';
    gl.deleteProgram(p);
    throw new Error(err);
  }
  return p;
}

function makeTex(gl) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

export function createFrameGen({
  video,
  stage,
  getSource = () => video,
  isExternalDriven = () => false,
  onChange = () => {},
  onNotice = () => {},
}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'fg-canvas';
  canvas.hidden = true;
  const anchor = stage.querySelector('.up-canvas') || video;
  anchor.after(canvas);

  let mode = has.framegen ? (prefs.get('FRAMEGEN_MODE') || 'off') : 'off';
  if (!FG_MODES.includes(mode)) mode = 'off';
  let smoothness = prefs.get('FRAMEGEN_SMOOTHNESS') || 'balanced';
  if (!FG_SMOOTH.includes(smoothness)) smoothness = 'balanced';

  let gl = null;
  let glFailed = false;
  let progFlow = null;
  let progSmooth = null;
  let progInterp = null;
  let uFlow = null;
  let uSmooth = null;
  let uInterp = null;
  let texA = null;
  let texB = null;
  let texFlow = null;
  let texFlowSmooth = null;
  let fboFlow = null;
  let fboSmooth = null;
  let flowW = 0;
  let flowH = 0;

  // Уменьшенный холст 16×12 для мгновенного детектора смены сцены
  const cutCanvas = document.createElement('canvas');
  cutCanvas.width = 16;
  cutCanvas.height = 12;
  const cutCtx = cutCanvas.getContext('2d', { willReadFrequently: true });
  let prevLuma = null;

  let currSlot = 0; // 0 => texCurr=texA, texPrev=texB; 1 => texCurr=texB, texPrev=texA
  let framesCount = 0;
  let isSceneCut = false;
  let split = 0;
  let holdOriginal = false;
  let destroyed = false;

  // Оценка частоты исходника и экрана
  let srcFps = 23.976;
  let displayHz = 60;
  let hzSamples = [];
  let lastRafTs = 0;
  let lastDrawTs = 0;
  let lastArrivalTs = 0;
  let lastMediaTime = 0;
  let lastPresentedFrames = 0;

  // Замеры нагрузки
  let msSamples = [];
  let lastMs = 0;
  let overloadSince = 0;
  let slowCapFps = 0;
  let slowNoticed = false;

  let rvfcId = 0;
  let rafId = 0;
  let status = { state: 'off', text: '', srcFps: 0, outFps: 0, ms: 0 };

  function setStatus(state, text, outFps = 0) {
    const next = { state, text, srcFps: Math.round(srcFps), outFps: Math.round(outFps), ms: Math.round(lastMs * 10) / 10 };
    if (status.state === next.state && status.text === next.text && status.outFps === next.outFps) return;
    status = next;
    onChange(status);
  }

  function initGl() {
    if (gl || glFailed) return !!gl;
    try {
      gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
      if (!gl) throw new Error('WebGL2 недоступен');
      progFlow = linkProgram(gl, VS, FS_FLOW);
      progSmooth = linkProgram(gl, VS, FS_SMOOTH);
      progInterp = linkProgram(gl, VS, FS_INTERP);
      uFlow = {
        prev: gl.getUniformLocation(progFlow, 'uPrev'),
        curr: gl.getUniformLocation(progFlow, 'uCurr'),
        texel: gl.getUniformLocation(progFlow, 'uTexel'),
        maxShift: gl.getUniformLocation(progFlow, 'uMaxShift'),
      };
      uSmooth = {
        flow: gl.getUniformLocation(progSmooth, 'uFlow'),
        texel: gl.getUniformLocation(progSmooth, 'uFlowTexel'),
      };
      uInterp = {
        prev: gl.getUniformLocation(progInterp, 'uPrev'),
        curr: gl.getUniformLocation(progInterp, 'uCurr'),
        flow: gl.getUniformLocation(progInterp, 'uFlow'),
        alpha: gl.getUniformLocation(progInterp, 'uAlpha'),
        maxShift: gl.getUniformLocation(progInterp, 'uMaxShift'),
        split: gl.getUniformLocation(progInterp, 'uSplit'),
        sceneCut: gl.getUniformLocation(progInterp, 'uSceneCut'),
        smoothMode: gl.getUniformLocation(progInterp, 'uSmoothMode'),
      };
      texA = makeTex(gl);
      texB = makeTex(gl);
      texFlow = makeTex(gl);
      texFlowSmooth = makeTex(gl);
      fboFlow = gl.createFramebuffer();
      fboSmooth = gl.createFramebuffer();
      canvas.addEventListener('webglcontextlost', onContextLost, false);
      return true;
    } catch (e) {
      glFailed = true;
      gl = null;
      console.warn('[framegen]', e && e.message);
      setStatus('error', 'Генератор кадров недоступен: нет WebGL2');
      return false;
    }
  }

  function onContextLost(e) {
    e.preventDefault();
    gl = null;
    glFailed = true;
    hide();
    setStatus('error', 'Контекст видеокарты потерян');
  }

  function ensureFlowTargets(srcW, srcH) {
    const fw = Math.min(ANDROID ? 128 : 176, Math.max(48, Math.round(srcW / 8)));
    const fh = Math.min(ANDROID ? 72 : 100, Math.max(32, Math.round(srcH / 8)));
    if (fw === flowW && fh === flowH) return;
    flowW = fw;
    flowH = fh;
    gl.bindTexture(gl.TEXTURE_2D, texFlow);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, fw, fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlow);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texFlow, 0);

    gl.bindTexture(gl.TEXTURE_2D, texFlowSmooth);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, fw, fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboSmooth);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texFlowSmooth, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function layout() {
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!sw || !sh || !vw || !vh) return null;
    const fitMode = ANDROID ? (video.style.objectFit || 'contain') : 'contain';
    let w = sw;
    let hh = sh;
    let left = 0;
    let top = 0;
    if (fitMode === 'contain') {
      const k = Math.min(sw / vw, sh / vh);
      w = vw * k;
      hh = vh * k;
      left = (sw - w) / 2;
      top = (sh - hh) / 2;
    } else if (fitMode === 'cover') {
      const k = Math.max(sw / vw, sh / vh);
      w = vw * k;
      hh = vh * k;
      left = (sw - w) / 2;
      top = (sh - hh) / 2;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, ANDROID ? 2 : 2.5);
    return { left, top, w, h: hh, pw: Math.max(2, Math.round(w * dpr)), ph: Math.max(2, Math.round(hh * dpr)) };
  }

  function placeCanvas() {
    const l = layout();
    if (!l) return false;
    Object.assign(canvas.style, { left: `${l.left}px`, top: `${l.top}px`, width: `${l.w}px`, height: `${l.h}px` });
    if (canvas.width !== l.pw || canvas.height !== l.ph) {
      canvas.width = l.pw;
      canvas.height = l.ph;
    }
    return true;
  }

  function targetFps() {
    const effSrc = srcFps * (video.playbackRate || 1);
    const hz = Math.max(30, Math.round(displayHz));
    let out = 0;
    if (mode === 'auto') {
      if (effSrc >= hz * 0.9 || effSrc >= 55) return 0; // уже плавно
      out = Math.min(hz, ANDROID ? 60 : Math.min(120, Math.round(effSrc * 2)));
    } else if (mode === 'x2') {
      out = Math.min(hz, Math.round(effSrc * 2));
    } else if (mode === '60') {
      out = Math.min(hz, 60);
    } else if (mode === 'display') {
      out = hz;
    }
    if (slowCapFps && out > slowCapFps) out = slowCapFps;
    return out > effSrc * 1.12 ? out : 0;
  }

  function detectSceneCut(sourceEl) {
    if (!cutCtx) return false;
    try {
      cutCtx.drawImage(sourceEl, 0, 0, 16, 12);
      const d = cutCtx.getImageData(0, 0, 16, 12).data;
      const cur = new Float32Array(192);
      for (let i = 0, j = 0; i < 192; i++, j += 4) {
        cur[i] = (d[j] * 0.2126 + d[j + 1] * 0.7152 + d[j + 2] * 0.0722) / 255;
      }
      if (!prevLuma) { prevLuma = cur; return true; }
      let mad = 0;
      for (let i = 0; i < 192; i++) mad += Math.abs(cur[i] - prevLuma[i]);
      mad /= 192;
      prevLuma = cur;
      const limit = smoothness === 'sharp' ? 0.14 : smoothness === 'smooth' ? 0.23 : 0.18;
      return mad > limit;
    } catch {
      return false;
    }
  }

  function computeFlow(srcW, srcH) {
    ensureFlowTargets(srcW, srcH);
    const prevTex = currSlot === 0 ? texB : texA;
    const currTex = currSlot === 0 ? texA : texB;
    const maxShift = smoothness === 'smooth' ? 0.065 : smoothness === 'sharp' ? 0.042 : 0.055;

    // Проход 1: поток
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlow);
    gl.viewport(0, 0, flowW, flowH);
    gl.useProgram(progFlow);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    gl.uniform1i(uFlow.prev, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, currTex);
    gl.uniform1i(uFlow.curr, 1);
    gl.uniform2f(uFlow.texel, 1 / Math.max(1, flowW), 1 / Math.max(1, flowH));
    gl.uniform1f(uFlow.maxShift, maxShift);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Проход 2: сглаживание потока
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboSmooth);
    gl.viewport(0, 0, flowW, flowH);
    gl.useProgram(progSmooth);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texFlow);
    gl.uniform1i(uSmooth.flow, 0);
    gl.uniform2f(uSmooth.texel, 1 / Math.max(1, flowW), 1 / Math.max(1, flowH));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function drawInterpolated(alpha) {
    if (!gl || framesCount < 2 || holdOriginal || mode === 'off') return;
    if (!placeCanvas()) return;
    const prevTex = currSlot === 0 ? texB : texA;
    const currTex = currSlot === 0 ? texA : texB;
    const maxShift = smoothness === 'smooth' ? 0.065 : smoothness === 'sharp' ? 0.042 : 0.055;
    const smIdx = smoothness === 'smooth' ? 1 : smoothness === 'sharp' ? 2 : 0;

    const t0 = performance.now();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(progInterp);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    gl.uniform1i(uInterp.prev, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, currTex);
    gl.uniform1i(uInterp.curr, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, texFlowSmooth);
    gl.uniform1i(uInterp.flow, 2);
    gl.uniform1f(uInterp.alpha, alpha);
    gl.uniform1f(uInterp.maxShift, maxShift);
    gl.uniform1f(uInterp.split, split);
    gl.uniform1f(uInterp.sceneCut, isSceneCut ? 1.0 : 0.0);
    gl.uniform1i(uInterp.smoothMode, smIdx);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const dt = performance.now() - t0;

    if (canvas.hidden && !holdOriginal) canvas.hidden = false;
    trackLoad(dt);
  }

  function trackLoad(dt) {
    msSamples.push(dt);
    if (msSamples.length > 30) msSamples.shift();
    if (msSamples.length < 8) return;
    const sorted = msSamples.slice().sort((a, b) => a - b);
    lastMs = sorted[sorted.length >> 1];
    const out = targetFps();
    if (!out) return;
    const budget = 1000 / out;
    if (lastMs > budget * 0.85) {
      const now = performance.now();
      if (!overloadSince) overloadSince = now;
      else if (now - overloadSince > 2200) {
        overloadSince = 0;
        if (!slowCapFps && out > 48) {
          slowCapFps = 48;
        } else if (ANDROID && mode === 'auto') {
          mode = 'off';
          prefs.set('FRAMEGEN_MODE', 'off');
          update();
          if (!slowNoticed) { slowNoticed = true; onNotice('Генератор кадров выключен: устройство не успевает'); }
          return;
        }
      }
    } else {
      overloadSince = 0;
    }
    const effSrc = Math.round(srcFps * (video.playbackRate || 1));
    setStatus('on', `${effSrc} → ${out} к/с · ${FG_SMOOTH_LABEL[smoothness]}${lastMs >= 0.5 ? ` · ${lastMs.toFixed(1)} мс` : ''}`, out);
  }

  function ingestFrame(sourceEl, mediaTime) {
    if (destroyed || mode === 'off' || holdOriginal || video.readyState < 2) return;
    if (!initGl()) return;
    const out = targetFps();
    if (!out) {
      hide();
      setStatus('idle', `Не требуется: уже ${Math.round(srcFps * (video.playbackRate || 1))} к/с`);
      return;
    }
    const sw = sourceEl.videoWidth || sourceEl.width || 0;
    const sh = sourceEl.videoHeight || sourceEl.height || 0;
    if (!sw || !sh) return;

    // Обновляем оценку исходного FPS по mediaTime
    if (mediaTime != null && lastMediaTime && mediaTime > lastMediaTime) {
      const dt = mediaTime - lastMediaTime;
      if (dt > 0.008 && dt < 0.25) {
        const inst = 1 / dt;
        if (inst >= 10 && inst <= 65) srcFps = srcFps * 0.88 + inst * 0.12;
      }
    }
    if (mediaTime != null) lastMediaTime = mediaTime;

    isSceneCut = detectSceneCut(sourceEl);
    currSlot = 1 - currSlot;
    const targetTex = currSlot === 0 ? texA : texB;
    try {
      gl.bindTexture(gl.TEXTURE_2D, targetTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
    } catch {
      return;
    }
    framesCount++;
    lastArrivalTs = performance.now();
    if (framesCount >= 2 && !isSceneCut) computeFlow(sw, sh);
    if (framesCount >= 2) drawInterpolated(isSceneCut ? 1.0 : 0.0);
  }

  function onVideoFrame(_now, meta) {
    rvfcId = 0;
    if (destroyed || mode === 'off') return;
    if (lastMediaTime && meta.presentedFrames > lastPresentedFrames && meta.mediaTime > lastMediaTime) {
      const f = (meta.presentedFrames - lastPresentedFrames) / (meta.mediaTime - lastMediaTime);
      if (f >= 10 && f <= 65) srcFps = srcFps * 0.88 + f * 0.12;
    }
    lastPresentedFrames = meta.presentedFrames;
    startRvfc();
    // Если WebGPU-апскейл активен, кадры приходят через pushFrame() напрямую с его холста
    if (isExternalDriven()) return;
    const src = getSource() || video;
    ingestFrame(src, meta.mediaTime);
  }

  function startRvfc() {
    if (rvfcId || destroyed || !video.requestVideoFrameCallback) return;
    rvfcId = video.requestVideoFrameCallback(onVideoFrame);
  }
  function stopRvfc() {
    if (rvfcId) video.cancelVideoFrameCallback(rvfcId);
    rvfcId = 0;
  }

  function onRaf(now) {
    rafId = 0;
    if (destroyed || mode === 'off') return;
    rafId = requestAnimationFrame(onRaf);

    if (lastRafTs) {
      const dt = now - lastRafTs;
      if (dt >= 3.5 && dt <= 40) {
        hzSamples.push(1000 / dt);
        if (hzSamples.length > 24) hzSamples.shift();
        if (hzSamples.length >= 6) {
          const s = hzSamples.slice().sort((a, b) => a - b);
          displayHz = Math.max(30, Math.min(240, s[s.length >> 1]));
        }
      }
    }
    lastRafTs = now;

    if (video.paused || video.ended || video.readyState < 2 || holdOriginal || framesCount < 2) {
      if (video.paused && !canvas.hidden && !holdOriginal) {
        // На паузе показываем точный текущий кадр без дрожания
        drawInterpolated(1.0);
      }
      return;
    }

    const out = targetFps();
    if (!out) { hide(); return; }

    const minInterval = (1000 / out) - 1.4;
    if (lastDrawTs && now - lastDrawTs < minInterval) return;

    const srcInterval = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
    const elapsed = Math.max(0, now - lastArrivalTs);
    // Не экстраполируем дальше 1.0 — если видео задержалось, держим свежий кадр
    const alpha = Math.min(1.0, elapsed / srcInterval);
    lastDrawTs = now;
    drawInterpolated(alpha);
  }

  function startLoops() {
    startRvfc();
    if (!rafId) rafId = requestAnimationFrame(onRaf);
  }
  function stopLoops() {
    stopRvfc();
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  function hide() {
    canvas.hidden = true;
  }

  function resetBuffers() {
    framesCount = 0;
    prevLuma = null;
    isSceneCut = false;
    lastMediaTime = 0;
    lastPresentedFrames = 0;
    msSamples = [];
    overloadSince = 0;
    hide();
  }

  function update() {
    if (destroyed) return;
    if (mode === 'off') {
      stopLoops();
      resetBuffers();
      setStatus('off', '');
      return;
    }
    if (!initGl()) return;
    slowCapFps = 0;
    slowNoticed = false;
    startLoops();
    const out = targetFps();
    if (!out) {
      hide();
      setStatus('idle', `Не требуется: уже ${Math.round(srcFps * (video.playbackRate || 1))} к/с`);
    } else {
      const effSrc = Math.round(srcFps * (video.playbackRate || 1));
      setStatus('on', `${effSrc} → ${out} к/с · ${FG_SMOOTH_LABEL[smoothness]}`, out);
    }
  }

  const ro = new ResizeObserver(() => {
    if (mode !== 'off' && framesCount >= 2 && !holdOriginal) drawInterpolated(video.paused ? 1.0 : 0.5);
  });
  ro.observe(stage);

  const onResetEvent = () => resetBuffers();
  const RESET_EVENTS = ['seeking', 'seeked', 'emptied', 'loadedmetadata'];
  for (const ev of RESET_EVENTS) video.addEventListener(ev, onResetEvent);
  const onPause = () => { if (mode !== 'off' && framesCount >= 2 && !holdOriginal) drawInterpolated(1.0); };
  video.addEventListener('pause', onPause);

  if (mode !== 'off') update();

  return {
    canvas,
    get mode() { return mode; },
    get smoothness() { return smoothness; },
    get split() { return split; },
    get status() { return status; },
    get active() { return mode !== 'off' && !canvas.hidden; },
    setMode(m) {
      if (!has.framegen || !FG_MODES.includes(m)) return;
      mode = m;
      prefs.set('FRAMEGEN_MODE', m);
      if (m !== 'off') prefs.set('FRAMEGEN_LAST', m);
      update();
    },
    setSmoothness(s) {
      if (!FG_SMOOTH.includes(s)) return;
      smoothness = s;
      prefs.set('FRAMEGEN_SMOOTHNESS', s);
      if (mode !== 'off') update();
    },
    setSplit(v) {
      split = v;
      if (mode !== 'off' && framesCount >= 2 && !holdOriginal) drawInterpolated(video.paused ? 1.0 : 0.5);
    },
    setHoldOriginal(v) {
      holdOriginal = !!v;
      if (holdOriginal || mode === 'off') hide();
      else if (framesCount >= 2) drawInterpolated(1.0);
    },
    relayout() {
      if (mode !== 'off' && framesCount >= 2 && !holdOriginal) drawInterpolated(video.paused ? 1.0 : 0.5);
    },
    pushFrame(sourceEl, mediaTime) {
      if (mode === 'off' || destroyed) return;
      ingestFrame(sourceEl, mediaTime);
    },
    destroy() {
      destroyed = true;
      stopLoops();
      ro.disconnect();
      for (const ev of RESET_EVENTS) video.removeEventListener(ev, onResetEvent);
      video.removeEventListener('pause', onPause);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      if (gl) {
        try {
          gl.deleteTexture(texA); gl.deleteTexture(texB);
          gl.deleteTexture(texFlow); gl.deleteTexture(texFlowSmooth);
          gl.deleteFramebuffer(fboFlow); gl.deleteFramebuffer(fboSmooth);
          gl.deleteProgram(progFlow); gl.deleteProgram(progSmooth); gl.deleteProgram(progInterp);
        } catch { /* ignore */ }
      }
      canvas.remove();
    },
  };
}
