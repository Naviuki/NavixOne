// Генератор кадров v2 (интерполяция аниме в реальном времени на WebGL2):
// повышает плавность (24 → 48 / 60 / частота экрана) отдельно или поверх нейросетевого апскейла
// с приоритетом на минимум артефактов, чёткие контуры и защиту субтитров.
//
// Конвейер на GPU:
//  1. При приходе нового кадра:
//     - Детектор дубликатов (адаптация к 2s/3s-каденсу аниме: 12 и 8 к/с внутри 24 к/с — без рывков и откатов)
//       и структурный детектор смены сцен / вспышек;
//     - Загрузка в кольцевую пару текстур (texPrev / texCurr) + даунсэмплинг в пирамиду (0.5×);
//     - Двунаправленная оценка оптического потока (Forward prev→curr и Backward curr→prev)
//       по яркости + цвету + градиенту контура в полуточной текстуре RGBA16F (фолбэк RGBA8);
//     - Проверка согласованности Forward-Backward (маска окклюзий), защита неподвижных областей
//       и контурно-чувствительное (билатеральное) сглаживание потока, не перетекающее через чёрные линии.
//  2. На requestAnimationFrame синтезируем промежуточный кадр:
//     - Полноразрешающая защита субтитров и статичных элементов интерфейса;
//     - Окклюзионно-безопасный warp (при окклюзии выбирается чистый кадр вместо двоения);
//     - Единая шторка сравнения (split) с исходным кадром видео и удержание оригинала (C).
import { prefs } from './store.js';
import { has, MOBILE } from './platform.js';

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

// Проход 0: даунсэмплинг в пирамиду (4-точечный бокс-фильтр снимает шум сжатия перед оценкой потока)
const FS_DOWN = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uTex;
uniform vec2 uHalfTexel;
void main() {
  vec3 c = texture(uTex, vUv + vec2(-uHalfTexel.x, -uHalfTexel.y)).rgb
         + texture(uTex, vUv + vec2( uHalfTexel.x, -uHalfTexel.y)).rgb
         + texture(uTex, vUv + vec2(-uHalfTexel.x,  uHalfTexel.y)).rgb
         + texture(uTex, vUv + vec2( uHalfTexel.x,  uHalfTexel.y)).rgb;
  frag = vec4(c * 0.25, 1.0);
}`;

// Проход 1: двунаправленный оптический поток на пирамиде (Яркость + Цвет + Градиент контура).
// Направление задаётся обменом uSrc / uDst: forward (prev→curr) и backward (curr→prev).
const FS_FLOW = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uSrc;
uniform sampler2D uDst;
uniform vec2 uTexel;
uniform float uMaxShift;

vec3 toYCbCr(vec3 c) {
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return vec3(y, (c.b - y) * 0.54, (c.r - y) * 0.64);
}

float colorDist(vec3 a, vec3 b) {
  vec3 ya = toYCbCr(a);
  vec3 yb = toYCbCr(b);
  vec3 d = abs(ya - yb);
  return d.x + (d.y + d.z) * 0.65;
}

// 9-точечный структурный патч (центр + крест + диагонали) + разность локального градиента
float patchCost(vec2 uv, vec2 shift) {
  vec2 p0 = clamp(uv, vec2(0.002), vec2(0.998));
  vec2 p1 = clamp(uv + shift, vec2(0.002), vec2(0.998));
  vec2 ox = vec2(uTexel.x * 1.5, 0.0);
  vec2 oy = vec2(0.0, uTexel.y * 1.5);

  vec3 aC = texture(uSrc, p0).rgb;
  vec3 bC = texture(uDst, p1).rgb;
  vec3 aL = texture(uSrc, p0 - ox).rgb;
  vec3 aR = texture(uSrc, p0 + ox).rgb;
  vec3 aU = texture(uSrc, p0 - oy).rgb;
  vec3 aD = texture(uSrc, p0 + oy).rgb;
  vec3 bL = texture(uDst, p1 - ox).rgb;
  vec3 bR = texture(uDst, p1 + ox).rgb;
  vec3 bU = texture(uDst, p1 - oy).rgb;
  vec3 bD = texture(uDst, p1 + oy).rgb;

  float s = colorDist(aC, bC) * 2.2
          + colorDist(aL, bL) + colorDist(aR, bR)
          + colorDist(aU, bU) + colorDist(aD, bD);

  // Диагонали — стабильность на наклонных контурах и волосах
  vec2 od1 = (ox + oy) * 1.1;
  vec2 od2 = (ox - oy) * 1.1;
  s += (colorDist(texture(uSrc, p0 + od1).rgb, texture(uDst, p1 + od1).rgb)
      + colorDist(texture(uSrc, p0 - od1).rgb, texture(uDst, p1 - od1).rgb)
      + colorDist(texture(uSrc, p0 + od2).rgb, texture(uDst, p1 + od2).rgb)
      + colorDist(texture(uSrc, p0 - od2).rgb, texture(uDst, p1 - od2).rgb)) * 0.7;

  // Структурный градиент (контур аниме) — не даёт патчу скользить по ровным заливкам
  vec3 gAx = aR - aL; vec3 gAy = aD - aU;
  vec3 gBx = bR - bL; vec3 gBy = bD - bU;
  float gradDiff = (length(gAx - gBx) + length(gAy - gBy)) * 0.45;

  return s / 9.0 + gradDiff;
}

void main() {
  float zeroErr = patchCost(vUv, vec2(0.0));
  // Абсолютно неподвижный участок — экономим шаги и исключаем дрожание субтитров/фона
  if (zeroErr < 0.012) {
    frag = vec4(0.5, 0.5, 1.0, 0.0);
    return;
  }

  vec2 best = vec2(0.0);
  float bestErr = zeroErr;

  // 1. Грубый поиск 5×5
  float step1 = uMaxShift * 0.42;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = vec2(float(x), float(y)) * step1;
      float e = patchCost(vUv, cand) + length(cand) * 0.22;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  // 2. Среднее уточнение 3×3
  float step2 = step1 * 0.45;
  vec2 c1 = best;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = clamp(c1 + vec2(float(x), float(y)) * step2, vec2(-uMaxShift), vec2(uMaxShift));
      float e = patchCost(vUv, cand) + length(cand) * 0.14;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  // 3. Субпиксельное уточнение 3×3
  float step3 = step2 * 0.45;
  vec2 c2 = best;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = clamp(c2 + vec2(float(x), float(y)) * step3, vec2(-uMaxShift), vec2(uMaxShift));
      float e = patchCost(vUv, cand) + length(cand) * 0.10;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  // Порог гистерезиса в пользу нуля — на статичном фоне и субтитрах вектор не «плавает»
  if (zeroErr < bestErr + 0.018) { best = vec2(0.0); bestErr = zeroErr; }

  float conf = clamp(1.0 - bestErr * 5.2, 0.0, 1.0);
  vec2 enc = clamp(best / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, conf, clamp(bestErr * 3.5, 0.0, 1.0));
}`;

// Проход 2: проверка согласованности Forward-Backward + контурно-чувствительное (билатеральное) сглаживание
// Кодируем: RG = сглаженный вектор (prev→curr), B = итоговая уверенность с учётом F-B, A = смещение окклюзии (0.5 — норма)
const FS_REFINE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uFlowFwd;
uniform sampler2D uFlowBwd;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform vec2 uFlowTexel;
uniform float uMaxShift;

vec2 dec(vec2 rg) { return (rg - 0.5) * 2.0 * uMaxShift; }

void main() {
  vec3 cPrev = texture(uPrev, vUv).rgb;
  vec3 cCurr = texture(uCurr, vUv).rgb;

  // Защита статичных областей и субтитров на уровне сетки потока
  float staticDiff = length(cPrev - cCurr) * 0.577;
  if (staticDiff < 0.014) {
    frag = vec4(0.5, 0.5, 1.0, 0.5);
    return;
  }

  // Билатеральное 3×3 сглаживание: вес зависит от расстояния, уверенности и схожести цвета в uCurr
  // (векторы персонажа НЕ перетекают через чёрный контур на неподвижный фон и текст)
  vec2 accV = vec2(0.0);
  float accConf = 0.0;
  float wsum = 0.0;

  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 nuv = clamp(vUv + vec2(float(x), float(y)) * uFlowTexel, vec2(0.002), vec2(0.998));
      vec4 sf = texture(uFlowFwd, nuv);
      vec3 nc = texture(uCurr, nuv).rgb;
      float colSim = exp(-length(nc - cCurr) * 14.0);
      float spatial = (x == 0 && y == 0) ? 2.8 : (x == 0 || y == 0) ? 1.2 : 0.65;
      float w = spatial * colSim * (0.15 + sf.b * sf.b);
      accV += dec(sf.rg) * w;
      accConf += sf.b * w;
      wsum += w;
    }
  }

  vec2 vf = accV / max(wsum, 0.0001);
  float baseConf = accConf / max(wsum, 0.0001);

  // Проверка Forward-Backward: если prev→curr в точке vUv и curr→prev в точке vUv+vf не компенсируются — это окклюзия
  vec4 sb = texture(uFlowBwd, clamp(vUv + vf, vec2(0.002), vec2(0.998)));
  vec2 vb = dec(sb.rg);
  float fbMismatch = length(vf + vb);
  float fbLimit = max(uFlowTexel.x * 2.2, length(vf) * 0.35 + 0.0035);
  float fbTrust = 1.0 - smoothstep(fbLimit * 0.45, fbLimit * 1.4, fbMismatch);

  // Какой кадр надёжнее в зоне окклюзии (по локальной ошибке forward vs backward)
  float fwdErr = texture(uFlowFwd, vUv).a;
  float bwdErr = sb.a;
  float occBias = clamp(0.5 + (bwdErr - fwdErr) * 1.5, 0.0, 1.0);

  // Защита нижней и верхней полос субтитров: если рядом резкий контрастный край и малая разность — обнуляем поток
  vec3 cR = texture(uCurr, vUv + vec2(uFlowTexel.x, 0.0)).rgb;
  vec3 cD = texture(uCurr, vUv + vec2(0.0, uFlowTexel.y)).rgb;
  float edge = length(cCurr - cR) + length(cCurr - cD);
  if (edge > 0.35 && staticDiff < 0.045) {
    vf = vec2(0.0);
    baseConf = 1.0;
    fbTrust = 1.0;
  }

  float finalConf = clamp(baseConf * fbTrust, 0.0, 1.0);
  vec2 enc = clamp(vf / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, finalConf, occBias);
}`;

// Проход 3: окклюзионно-безопасный синтез кадра с полноразрешающей защитой субтитров и единой шторкой сравнения
const FS_INTERP = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform sampler2D uFlow;
uniform sampler2D uOrig;
uniform vec2 uOutTexel;
uniform float uAlpha;
uniform float uMaxShift;
uniform float uSplit;
uniform float uUseOrigSplit;
uniform float uSceneCut;
uniform int uSmoothMode; // 0 = balanced, 1 = smooth, 2 = sharp

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

void main() {
  // Левее шторки — настоящий исходный кадр (без апскейла и без генерации кадров)
  if (uSplit > 0.0 && vUv.x < uSplit) {
    vec3 origCol = uUseOrigSplit > 0.5 ? texture(uOrig, vUv).rgb : texture(uCurr, vUv).rgb;
    frag = vec4(origCol, 1.0);
    return;
  }

  vec3 rawCurr = texture(uCurr, vUv).rgb;
  if (uSceneCut > 0.5 || uAlpha >= 0.985) {
    frag = vec4(rawCurr, 1.0);
    return;
  }
  vec3 rawPrev = texture(uPrev, vUv).rgb;
  if (uAlpha <= 0.015) {
    frag = vec4(rawPrev, 1.0);
    return;
  }

  // Полноразрешающая защита статичных пикселей, субтитров и логотипов:
  // даже если тонкая буква субтитров попала в ячейку с движущимся фоном, локально она неподвижна — не искажаем её!
  float localDelta = length(rawPrev - rawCurr) * 0.577;
  if (localDelta < 0.012) {
    frag = vec4(rawCurr, 1.0);
    return;
  }

  // Защита тонких высококонтрастных субтитров и резких статичных линий
  float gX = abs(luma(texture(uCurr, vUv + vec2(uOutTexel.x, 0.0)).rgb) - luma(texture(uCurr, vUv - vec2(uOutTexel.x, 0.0)).rgb));
  float gY = abs(luma(texture(uCurr, vUv + vec2(0.0, uOutTexel.y)).rgb) - luma(texture(uCurr, vUv - vec2(0.0, uOutTexel.y)).rgb));
  float sharpEdge = gX + gY;
  if (sharpEdge > 0.32 && localDelta < 0.045) {
    frag = vec4(rawCurr, 1.0);
    return;
  }

  vec4 fl = texture(uFlow, vUv);
  vec2 v = (fl.rg - 0.5) * 2.0 * uMaxShift;
  float conf = fl.b;
  float occBias = fl.a;

  // При околонулевом векторе — чистый кадр без лишнего сэмплинга
  float vMag = length(v);
  if (vMag < 0.0004) {
    vec3 clean = uSmoothMode == 1 ? mix(rawPrev, rawCurr, uAlpha) : (uAlpha < 0.5 ? rawPrev : rawCurr);
    frag = vec4(clean, 1.0);
    return;
  }

  // Двунаправленный motion-compensated warp вдоль вектора prev→curr
  vec2 uv0 = clamp(vUv - v * uAlpha, vec2(0.001), vec2(0.999));
  vec2 uv1 = clamp(vUv + v * (1.0 - uAlpha), vec2(0.001), vec2(0.999));
  vec3 c0 = texture(uPrev, uv0).rgb;
  vec3 c1 = texture(uCurr, uv1).rgb;

  // Фотометрическая согласованность в точке warp (если цвета разошлись — окклюзия или ошибка потока)
  float diff = length(c0 - c1) * 0.577;
  float thresh = uSmoothMode == 1 ? 0.16 : uSmoothMode == 2 ? 0.075 : 0.11;
  float photoTrust = 1.0 - smoothstep(thresh * 0.35, thresh, diff);

  // Дополнительно проверяем: не хуже ли warp, чем исходная разность (защита от «желе» на быстрых сценах)
  float improve = 1.0 - smoothstep(localDelta * 0.85, localDelta * 1.15 + 0.02, diff);
  float trust = conf * photoTrust * mix(0.35, 1.0, improve);

  // На резких чёрных контурах аниме в режимах balanced/sharp требуем более высокую уверенность
  float edgePenalty = uSmoothMode == 1 ? 0.0 : smoothstep(0.18, 0.5, sharpEdge) * (uSmoothMode == 2 ? 0.25 : 0.12);
  trust = max(0.0, trust - edgePenalty);

  vec3 warped = mix(c0, c1, uAlpha);

  // Окклюзионно-безопасный фолбэк: вместо размазанного двоения выбираем ближайший чистый кадр
  // (в режиме smooth допускается лёгкое смягчение только на очень малых перепадах)
  float snapPoint = clamp(0.5 + (0.5 - occBias) * 0.25, 0.3, 0.7);
  vec3 crispFallback = uAlpha < snapPoint ? rawPrev : rawCurr;
  vec3 fallback = (uSmoothMode == 1 && localDelta < 0.12) ? mix(rawPrev, rawCurr, uAlpha) : crispFallback;

  float lowCut = uSmoothMode == 2 ? 0.38 : uSmoothMode == 1 ? 0.16 : 0.28;
  float highCut = uSmoothMode == 2 ? 0.78 : uSmoothMode == 1 ? 0.58 : 0.68;
  float blendWeight = smoothstep(lowCut, highCut, trust);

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
  let useHalfFloat = false;
  let progDown = null;
  let progFlow = null;
  let progRefine = null;
  let progInterp = null;
  let uDown = null;
  let uFlow = null;
  let uRefine = null;
  let uInterp = null;

  let texA = null;
  let texB = null;
  let texOrig = null;
  let texHalfA = null;
  let texHalfB = null;
  let texFlowFwd = null;
  let texFlowBwd = null;
  let texFlowRef = null;
  let fboHalfA = null;
  let fboHalfB = null;
  let fboFlowFwd = null;
  let fboFlowBwd = null;
  let fboFlowRef = null;

  let halfW = 0;
  let halfH = 0;
  let flowW = 0;
  let flowH = 0;
  let hasOrigTex = false;

  // Уменьшенный холст 24×16 для детектора дубликатов (2s/3s аниме-каденс) и смены сцен/вспышек
  const ANA_W = 24;
  const ANA_H = 16;
  const cutCanvas = document.createElement('canvas');
  cutCanvas.width = ANA_W;
  cutCanvas.height = ANA_H;
  const cutCtx = cutCanvas.getContext('2d', { willReadFrequently: true });
  let prevLuma = null;

  let currSlot = 0; // 0 => texCurr=texA, texPrev=texB; 1 => texCurr=texB, texPrev=texA
  let framesCount = 0;
  let isSceneCut = false;
  let split = 0;
  let holdOriginal = false;
  let destroyed = false;

  // Оценка частоты контейнера, реального каденса уникальных кадров и частоты экрана
  let srcFps = 23.976;
  let cadenceMs = 1000 / 23.976;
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

  function releaseGlObjects() {
    if (!gl) return;
    try {
      for (const t of [texA, texB, texOrig, texHalfA, texHalfB, texFlowFwd, texFlowBwd, texFlowRef]) if (t) gl.deleteTexture(t);
      for (const f of [fboHalfA, fboHalfB, fboFlowFwd, fboFlowBwd, fboFlowRef]) if (f) gl.deleteFramebuffer(f);
      for (const p of [progDown, progFlow, progRefine, progInterp]) if (p) gl.deleteProgram(p);
    } catch { /* ignore */ }
    texA = texB = texOrig = texHalfA = texHalfB = texFlowFwd = texFlowBwd = texFlowRef = null;
    fboHalfA = fboHalfB = fboFlowFwd = fboFlowBwd = fboFlowRef = null;
    progDown = progFlow = progRefine = progInterp = null;
    halfW = halfH = flowW = flowH = 0;
    hasOrigTex = false;
  }

  function initGl() {
    if (gl || glFailed) return !!gl;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: true, antialias: false, depth: false, stencil: false,
        preserveDrawingBuffer: false, powerPreference: 'high-performance',
      });
      if (!gl) throw new Error('WebGL2 недоступен');

      // Полуточные текстуры (RGBA16F) убирают 8-битную ступенчатость векторов движения
      const extFloat = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
      useHalfFloat = !!extFloat;

      progDown = linkProgram(gl, VS, FS_DOWN);
      progFlow = linkProgram(gl, VS, FS_FLOW);
      progRefine = linkProgram(gl, VS, FS_REFINE);
      progInterp = linkProgram(gl, VS, FS_INTERP);

      uDown = {
        tex: gl.getUniformLocation(progDown, 'uTex'),
        halfTexel: gl.getUniformLocation(progDown, 'uHalfTexel'),
      };
      uFlow = {
        src: gl.getUniformLocation(progFlow, 'uSrc'),
        dst: gl.getUniformLocation(progFlow, 'uDst'),
        texel: gl.getUniformLocation(progFlow, 'uTexel'),
        maxShift: gl.getUniformLocation(progFlow, 'uMaxShift'),
      };
      uRefine = {
        flowFwd: gl.getUniformLocation(progRefine, 'uFlowFwd'),
        flowBwd: gl.getUniformLocation(progRefine, 'uFlowBwd'),
        prev: gl.getUniformLocation(progRefine, 'uPrev'),
        curr: gl.getUniformLocation(progRefine, 'uCurr'),
        texel: gl.getUniformLocation(progRefine, 'uFlowTexel'),
        maxShift: gl.getUniformLocation(progRefine, 'uMaxShift'),
      };
      uInterp = {
        prev: gl.getUniformLocation(progInterp, 'uPrev'),
        curr: gl.getUniformLocation(progInterp, 'uCurr'),
        flow: gl.getUniformLocation(progInterp, 'uFlow'),
        orig: gl.getUniformLocation(progInterp, 'uOrig'),
        outTexel: gl.getUniformLocation(progInterp, 'uOutTexel'),
        alpha: gl.getUniformLocation(progInterp, 'uAlpha'),
        maxShift: gl.getUniformLocation(progInterp, 'uMaxShift'),
        split: gl.getUniformLocation(progInterp, 'uSplit'),
        useOrigSplit: gl.getUniformLocation(progInterp, 'uUseOrigSplit'),
        sceneCut: gl.getUniformLocation(progInterp, 'uSceneCut'),
        smoothMode: gl.getUniformLocation(progInterp, 'uSmoothMode'),
      };

      texA = makeTex(gl);
      texB = makeTex(gl);
      texOrig = makeTex(gl);
      texHalfA = makeTex(gl);
      texHalfB = makeTex(gl);
      texFlowFwd = makeTex(gl);
      texFlowBwd = makeTex(gl);
      texFlowRef = makeTex(gl);

      fboHalfA = gl.createFramebuffer();
      fboHalfB = gl.createFramebuffer();
      fboFlowFwd = gl.createFramebuffer();
      fboFlowBwd = gl.createFramebuffer();
      fboFlowRef = gl.createFramebuffer();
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
    releaseGlObjects();
    gl = null;
    framesCount = 0;
    hide();
    setStatus('error', 'Контекст видеокарты потерян — восстанавливаю…');
  }

  function onContextRestored() {
    if (destroyed) return;
    glFailed = false;
    resetBuffers();
    if (mode !== 'off') update();
  }

  canvas.addEventListener('webglcontextlost', onContextLost, false);
  canvas.addEventListener('webglcontextrestored', onContextRestored, false);

  function allocTarget(tex, fbo, w, h, floatPreferred) {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (floatPreferred && useHalfFloat) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (floatPreferred && useHalfFloat && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      // Драйвер объявил расширение, но не принял RGBA16F — безопасно откатываемся на RGBA8
      useHalfFloat = false;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
  }

  function ensureTargets(srcW, srcH) {
    const hw = Math.min(MOBILE ? 240 : 384, Math.max(96, Math.round(srcW / 4)));
    const hh = Math.min(MOBILE ? 136 : 216, Math.max(64, Math.round(srcH / 4)));
    const fw = Math.min(MOBILE ? 144 : 224, Math.max(64, Math.round(srcW / 6)));
    const fh = Math.min(MOBILE ? 82 : 126, Math.max(40, Math.round(srcH / 6)));

    if (hw !== halfW || hh !== halfH) {
      halfW = hw; halfH = hh;
      allocTarget(texHalfA, fboHalfA, hw, hh, false);
      allocTarget(texHalfB, fboHalfB, hw, hh, false);
    }
    if (fw !== flowW || fh !== flowH) {
      flowW = fw; flowH = fh;
      allocTarget(texFlowFwd, fboFlowFwd, fw, fh, true);
      allocTarget(texFlowBwd, fboFlowBwd, fw, fh, true);
      allocTarget(texFlowRef, fboFlowRef, fw, fh, true);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function layout() {
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!sw || !sh || !vw || !vh) return null;
    const fitMode = video.style.objectFit || 'contain';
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
    const dpr = Math.min(window.devicePixelRatio || 1, MOBILE ? 2 : 2.5);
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
      if (effSrc >= hz * 0.9 || effSrc >= 55) return 0;
      out = Math.min(hz, MOBILE ? 60 : Math.min(120, Math.round(effSrc * 2)));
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

  // Анализ кадра: различаем дубликат (12/8 к/с анимация), обычное движение и смену сцены/вспышку
  function analyzeFrame(sourceEl) {
    if (!cutCtx) return { cut: false, duplicate: false };
    try {
      cutCtx.drawImage(sourceEl, 0, 0, ANA_W, ANA_H);
      const d = cutCtx.getImageData(0, 0, ANA_W, ANA_H).data;
      const n = ANA_W * ANA_H;
      const cur = new Float32Array(n);
      for (let i = 0, j = 0; i < n; i++, j += 4) {
        cur[i] = (d[j] * 0.2126 + d[j + 1] * 0.7152 + d[j + 2] * 0.0722) / 255;
      }
      if (!prevLuma) { prevLuma = cur; return { cut: true, duplicate: false }; }
      let mad = 0;
      let maxDiff = 0;
      let changed = 0;
      for (let i = 0; i < n; i++) {
        const diff = Math.abs(cur[i] - prevLuma[i]);
        mad += diff;
        if (diff > maxDiff) maxDiff = diff;
        if (diff > 0.08) changed++;
      }
      mad /= n;
      const changedFrac = changed / n;

      // Повтор кадра (анимация на двойках/тройках): пропускаем обновление пары, чтобы не сбивать фазу интерполяции
      if (mad < 0.0022 && maxDiff < 0.024) {
        return { cut: false, duplicate: true };
      }

      prevLuma = cur;
      const limit = smoothness === 'sharp' ? 0.13 : smoothness === 'smooth' ? 0.21 : 0.16;
      const cut = mad > limit || (changedFrac > 0.68 && mad > limit * 0.62);
      return { cut, duplicate: false };
    } catch {
      return { cut: false, duplicate: false };
    }
  }

  function maxShiftForMode() {
    return smoothness === 'smooth' ? 0.055 : smoothness === 'sharp' ? 0.036 : 0.046;
  }

  function downsampleTo(srcTex, dstFbo, srcW, srcH) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, halfW, halfH);
    gl.useProgram(progDown);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(uDown.tex, 0);
    gl.uniform2f(uDown.halfTexel, 0.5 / Math.max(1, srcW), 0.5 / Math.max(1, srcH));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function runFlowPass(srcHalfTex, dstHalfTex, targetFbo, maxShift) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, flowW, flowH);
    gl.useProgram(progFlow);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcHalfTex);
    gl.uniform1i(uFlow.src, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, dstHalfTex);
    gl.uniform1i(uFlow.dst, 1);
    gl.uniform2f(uFlow.texel, 1 / Math.max(1, halfW), 1 / Math.max(1, halfH));
    gl.uniform1f(uFlow.maxShift, maxShift);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function computeFlow(srcW, srcH) {
    ensureTargets(srcW, srcH);
    const prevHalf = currSlot === 0 ? texHalfB : texHalfA;
    const currHalf = currSlot === 0 ? texHalfA : texHalfB;
    const maxShift = maxShiftForMode();

    // Проход 1A: Forward flow (prev → curr)
    runFlowPass(prevHalf, currHalf, fboFlowFwd, maxShift);
    // Проход 1B: Backward flow (curr → prev) для обнаружения окклюзий
    runFlowPass(currHalf, prevHalf, fboFlowBwd, maxShift);

    // Проход 2: проверка согласованности F-B + билатеральное сглаживание по цвету + защита субтитров
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlowRef);
    gl.viewport(0, 0, flowW, flowH);
    gl.useProgram(progRefine);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texFlowFwd);
    gl.uniform1i(uRefine.flowFwd, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texFlowBwd);
    gl.uniform1i(uRefine.flowBwd, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, prevHalf);
    gl.uniform1i(uRefine.prev, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, currHalf);
    gl.uniform1i(uRefine.curr, 3);
    gl.uniform2f(uRefine.texel, 1 / Math.max(1, flowW), 1 / Math.max(1, flowH));
    gl.uniform1f(uRefine.maxShift, maxShift);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function drawInterpolated(alpha) {
    if (!gl || framesCount < 2 || holdOriginal || mode === 'off') return;
    if (!placeCanvas()) return;
    const prevTex = currSlot === 0 ? texB : texA;
    const currTex = currSlot === 0 ? texA : texB;
    const maxShift = maxShiftForMode();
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
    gl.bindTexture(gl.TEXTURE_2D, texFlowRef);
    gl.uniform1i(uInterp.flow, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, hasOrigTex ? texOrig : currTex);
    gl.uniform1i(uInterp.orig, 3);
    gl.uniform2f(uInterp.outTexel, 1 / Math.max(1, canvas.width), 1 / Math.max(1, canvas.height));
    gl.uniform1f(uInterp.alpha, alpha);
    gl.uniform1f(uInterp.maxShift, maxShift);
    gl.uniform1f(uInterp.split, split);
    gl.uniform1f(uInterp.useOrigSplit, hasOrigTex ? 1.0 : 0.0);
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
        } else if (MOBILE && mode === 'auto') {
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

    // Обновляем оценку исходного FPS контейнера по mediaTime
    if (mediaTime != null && lastMediaTime && mediaTime > lastMediaTime) {
      const dt = mediaTime - lastMediaTime;
      if (dt > 0.008 && dt < 0.25) {
        const inst = 1 / dt;
        if (inst >= 10 && inst <= 65) srcFps = srcFps * 0.88 + inst * 0.12;
      }
    }
    if (mediaTime != null) lastMediaTime = mediaTime;

    const analysis = analyzeFrame(sourceEl);
    // Дубликат кадра (2s/3s-каденс аниме): сохраняем актуальный оригинал для шторки, но не сбрасываем пару текстур и alpha
    if (analysis.duplicate && framesCount >= 2) {
      if (split > 0 && sourceEl !== video) {
        try {
          gl.bindTexture(gl.TEXTURE_2D, texOrig);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
          hasOrigTex = true;
        } catch { /* ignore */ }
      }
      return;
    }

    const nowTs = performance.now();
    if (lastArrivalTs && !analysis.cut) {
      const realGap = nowTs - lastArrivalTs;
      const baseMs = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
      // Плавная адаптация к реальному интервалу между уникальными кадрами (от 1× до 3× базового интервала)
      if (realGap >= baseMs * 0.6 && realGap <= baseMs * 3.2) {
        cadenceMs = cadenceMs * 0.78 + realGap * 0.22;
      }
    } else {
      cadenceMs = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
    }

    isSceneCut = analysis.cut;
    currSlot = 1 - currSlot;
    const targetTex = currSlot === 0 ? texA : texB;
    const targetHalfFbo = currSlot === 0 ? fboHalfA : fboHalfB;
    try {
      ensureTargets(sw, sh);
      gl.bindTexture(gl.TEXTURE_2D, targetTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
      downsampleTo(targetTex, targetHalfFbo, sw, sh);

      if (split > 0 && sourceEl !== video) {
        gl.bindTexture(gl.TEXTURE_2D, texOrig);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        hasOrigTex = true;
      } else {
        hasOrigTex = false;
      }
    } catch {
      return;
    }
    framesCount++;
    lastArrivalTs = nowTs;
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
        drawInterpolated(1.0);
      }
      return;
    }

    const out = targetFps();
    if (!out) { hide(); return; }

    const minInterval = (1000 / out) - 1.4;
    if (lastDrawTs && now - lastDrawTs < minInterval) return;

    const baseInterval = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
    const effInterval = Math.max(baseInterval * 0.9, Math.min(cadenceMs, baseInterval * 2.5));
    const elapsed = Math.max(0, now - lastArrivalTs);
    // Никогда не экстраполируем дальше 1.0 — если декодер задержался, держим свежий кадр
    const alpha = Math.min(1.0, elapsed / effInterval);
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
    hasOrigTex = false;
    lastMediaTime = 0;
    lastPresentedFrames = 0;
    lastArrivalTs = 0;
    cadenceMs = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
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
      if (v > 0 && gl && isExternalDriven() && video.readyState >= 2) {
        try {
          gl.bindTexture(gl.TEXTURE_2D, texOrig);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
          hasOrigTex = true;
        } catch { /* ignore */ }
      } else if (!v) {
        hasOrigTex = false;
      }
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
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      releaseGlObjects();
      gl = null;
      canvas.remove();
    },
  };
}
