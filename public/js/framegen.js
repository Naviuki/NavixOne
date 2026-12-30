// Генератор кадров v7 (Affine Rigid-First Zero-Jelly Anime Engine на WebGL2):
// повышает плавность (24 → 48 / 60 / частота экрана) отдельно или поверх апскейла
// с абсолютным приоритетом чистоты картинки: идеально плавные панорамы и наезды камеры (зум),
// жёсткие движущиеся слои, бритвенно-чёткие субпиксельные контуры и адаптивная реконструкция
// аниме-каденса (1s / 2s / 3s / 4s) без «желе», замыливания, ореолов и полупрозрачного двоения.
//
// Архитектура конвейера v7:
//  1. Высокоточный CPU-анализатор аффинного движения и каденса (80×45, <0.30 мс, без чтения с GPU):
//     - расширенный поиск глобального сдвига камеры (±12.5% экрана) + радиальный зум (наезд/отъезд камеры)
//       с подсчётом доли инлайеров, параболическим субпиксельным уточнением (gx, gy, gscale) и сглаживанием скорости;
//     - реконструктор аниме-каденса 1s/2s/3s/4s (плавное распределение фазы по всей длительности удержания кадра);
//     - детектор статичных сцен (движение только губ/глаз), монтажных склеек и стробоскопических вспышек.
//  2. Быстрый путь аффинного жёсткого движения камеры (Pure Rigid Pan & Zoom Fast-Path):
//     когда глобальный сдвиг + зум объясняют ≥78% кадра, обходит локальный поток и синтезирует
//     кристально чёткий жёсткий субпиксельный перенос (0% «желе», 0% ореолов, минимум нагрузки на GPU).
//  3. Блочно-жёсткая 3-уровневая пирамида (L0 → L1 → L2) с 9-точечным антиалиасингом, 3×3 пропагацией
//     внутрь плоских аниме-заливок, 2-кратной медианной очисткой, Forward-Backward верификацией и Halo Guard.
//  4. Полноразрешающий синтез Midpoint-Symmetric Zero-Jelly + Zero-Cost Sub-Pixel CAS:
//     - компенсирует билинейное замыливание промежуточных кадров без звона и без доп. выборок текстуры;
//     - окклюзионно-осознанный синтез раскрываемых краёв + блокировка чернильных линий (Ink-Outline Lock);
//     - защита статичных субтитров и интерфейса + узкий шлюз Zero-Half-Ghosting.
import { prefs } from './store.js';
import { has, MOBILE } from './platform.js';
import { computeVideoBox, applyCanvasBox } from './video-geometry.js';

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

// 9-точечный антиалиасинговый tent-даунсэмплинг
const FS_DOWN_AA = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uTex;
uniform vec2 uStep;
void main() {
  vec2 dx = vec2(uStep.x, 0.0);
  vec2 dy = vec2(0.0, uStep.y);
  vec3 c = texture(uTex, vUv).rgb * 4.0
         + (texture(uTex, vUv - dx).rgb + texture(uTex, vUv + dx).rgb
          + texture(uTex, vUv - dy).rgb + texture(uTex, vUv + dy).rgb) * 2.0
         + (texture(uTex, vUv - dx - dy).rgb + texture(uTex, vUv + dx - dy).rgb
          + texture(uTex, vUv - dx + dy).rgb + texture(uTex, vUv + dx + dy).rgb);
  frag = vec4(c * (1.0 / 16.0), 1.0);
}`;

// Грубый уровень пирамиды (L2): структурно-градиентный блочный поиск с жёстким якорем на 0 / uGlobalFlow
const FS_FLOW_COARSE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uSrc;
uniform sampler2D uDst;
uniform vec2 uTexel;
uniform float uMaxShift;
uniform vec2 uGlobalFlow;
uniform float uGlobalConf;

vec3 toYCbCr(vec3 c) {
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return vec3(y, (c.b - y) * 0.56, (c.r - y) * 0.68);
}

float cdist(vec3 a, vec3 b) {
  vec3 d = abs(toYCbCr(a) - toYCbCr(b));
  return d.x + (d.y + d.z) * 0.90;
}

float patchCost(vec2 uv, vec2 shift) {
  vec2 p0 = clamp(uv, vec2(0.008), vec2(0.992));
  vec2 p1 = clamp(uv + shift, vec2(0.008), vec2(0.992));
  vec2 ox = vec2(uTexel.x * 1.25, 0.0);
  vec2 oy = vec2(0.0, uTexel.y * 1.25);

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

  float s = cdist(aC, bC) * 2.2
          + cdist(aL, bL) + cdist(aR, bR)
          + cdist(aU, bU) + cdist(aD, bD);

  vec2 d1 = ox + oy;
  vec2 d2 = ox - oy;
  vec3 a1 = texture(uSrc, p0 + d1).rgb; vec3 b1 = texture(uDst, p1 + d1).rgb;
  vec3 a2 = texture(uSrc, p0 - d1).rgb; vec3 b2 = texture(uDst, p1 - d1).rgb;
  vec3 a3 = texture(uSrc, p0 + d2).rgb; vec3 b3 = texture(uDst, p1 + d2).rgb;
  vec3 a4 = texture(uSrc, p0 - d2).rgb; vec3 b4 = texture(uDst, p1 - d2).rgb;
  s += (cdist(a1, b1) + cdist(a2, b2) + cdist(a3, b3) + cdist(a4, b4)) * 0.85;

  vec2 ox2 = ox * 1.95;
  vec2 oy2 = oy * 1.95;
  s += (cdist(texture(uSrc, p0 - ox2).rgb, texture(uDst, p1 - ox2).rgb)
      + cdist(texture(uSrc, p0 + ox2).rgb, texture(uDst, p1 + ox2).rgb)
      + cdist(texture(uSrc, p0 - oy2).rgb, texture(uDst, p1 - oy2).rgb)
      + cdist(texture(uSrc, p0 + oy2).rgb, texture(uDst, p1 + oy2).rgb)) * 0.60;

  float gDiff = (length((aR - aL) - (bR - bL)) + length((aD - aU) - (bD - bU))) * 0.80;
  float structDiff = (length((a1 - aC) - (b1 - bC)) + length((a2 - aC) - (b2 - bC))
                    + length((a3 - aC) - (b3 - bC)) + length((a4 - aC) - (b4 - bC))) * 0.22;
  return s / 12.0 + gDiff + structDiff;
}

void main() {
  float zeroErr = patchCost(vUv, vec2(0.0));
  vec2 glob = clamp(uGlobalFlow, vec2(-uMaxShift), vec2(uMaxShift));
  float globErr = uGlobalConf > 0.20 ? patchCost(vUv, glob) : 99.0;

  vec2 anchor = vec2(0.0);
  float anchorErr = zeroErr;
  if (uGlobalConf > 0.30 && globErr + 0.008 < zeroErr) {
    anchor = glob;
    anchorErr = globErr;
  }

  // Если статика или чистый сдвиг камеры уже идеально объясняют блок — фиксируем сразу
  if (anchorErr < 0.011) {
    float conf = clamp(1.0 - anchorErr * 8.0, 0.0, 1.0);
    vec2 enc = clamp(anchor / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
    frag = vec4(enc, conf, clamp(anchorErr * 4.0, 0.0, 1.0));
    return;
  }

  vec2 best = anchor;
  float bestErr = anchorErr;

  for (int y = -4; y <= 4; y++) {
    for (int x = -4; x <= 4; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = clamp(anchor + vec2(float(x), float(y)) * uTexel, vec2(-uMaxShift), vec2(uMaxShift));
      float e = patchCost(vUv, cand) + length(cand - anchor) * 0.45;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  vec2 base = best;
  vec2 halfStep = uTexel * 0.5;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = clamp(base + vec2(float(x), float(y)) * halfStep, vec2(-uMaxShift), vec2(uMaxShift));
      float e = patchCost(vUv, cand) + length(cand - anchor) * 0.36;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  // Принимаем локальный сдвиг только если он существенно точнее жёсткого якоря
  if (anchorErr < bestErr * 1.32 + 0.026) {
    best = anchor;
    bestErr = anchorErr;
  }

  // Нежёсткие деформации с высокой остаточной ошибкой получают нулевое доверие
  float conf = bestErr > 0.072 ? 0.0 : clamp(1.0 - bestErr * 8.8, 0.0, 1.0);
  vec2 enc = clamp(best / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, conf, clamp(bestErr * 4.0, 0.0, 1.0));
}`;

// Уточнение потока L1 → L0 с 3×3 пропагацией от родителя (решает отрыв контура от плоской заливки)
const FS_FLOW_LEVEL = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uSrc;
uniform sampler2D uDst;
uniform sampler2D uPrevFlow;
uniform vec2 uTexel;
uniform vec2 uPrevFlowTexel;
uniform float uMaxShift;
uniform vec2 uGlobalFlow;
uniform float uGlobalConf;

vec3 toYCbCr(vec3 c) {
  float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
  return vec3(y, (c.b - y) * 0.56, (c.r - y) * 0.68);
}

float cdist(vec3 a, vec3 b) {
  vec3 d = abs(toYCbCr(a) - toYCbCr(b));
  return d.x + (d.y + d.z) * 0.90;
}

float patchCost(vec2 uv, vec2 shift) {
  vec2 p0 = clamp(uv, vec2(0.006), vec2(0.994));
  vec2 p1 = clamp(uv + shift, vec2(0.006), vec2(0.994));
  vec2 ox = vec2(uTexel.x * 1.25, 0.0);
  vec2 oy = vec2(0.0, uTexel.y * 1.25);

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

  float s = cdist(aC, bC) * 2.2
          + cdist(aL, bL) + cdist(aR, bR)
          + cdist(aU, bU) + cdist(aD, bD);

  vec2 d1 = ox + oy;
  vec2 d2 = ox - oy;
  vec3 a1 = texture(uSrc, p0 + d1).rgb; vec3 b1 = texture(uDst, p1 + d1).rgb;
  vec3 a2 = texture(uSrc, p0 - d1).rgb; vec3 b2 = texture(uDst, p1 - d1).rgb;
  vec3 a3 = texture(uSrc, p0 + d2).rgb; vec3 b3 = texture(uDst, p1 + d2).rgb;
  vec3 a4 = texture(uSrc, p0 - d2).rgb; vec3 b4 = texture(uDst, p1 - d2).rgb;
  s += (cdist(a1, b1) + cdist(a2, b2) + cdist(a3, b3) + cdist(a4, b4)) * 0.82;

  vec2 ox2 = ox * 1.90;
  vec2 oy2 = oy * 1.90;
  s += (cdist(texture(uSrc, p0 - ox2).rgb, texture(uDst, p1 - ox2).rgb)
      + cdist(texture(uSrc, p0 + ox2).rgb, texture(uDst, p1 + ox2).rgb)
      + cdist(texture(uSrc, p0 - oy2).rgb, texture(uDst, p1 - oy2).rgb)
      + cdist(texture(uSrc, p0 + oy2).rgb, texture(uDst, p1 + oy2).rgb)) * 0.52;

  float gDiff = (length((aR - aL) - (bR - bL)) + length((aD - aU) - (bD - bU))) * 0.80;
  float structDiff = (length((a1 - aC) - (b1 - bC)) + length((a2 - aC) - (b2 - bC))
                    + length((a3 - aC) - (b3 - bC)) + length((a4 - aC) - (b4 - bC))) * 0.20;
  return s / 11.6 + gDiff + structDiff;
}

vec2 dec(vec2 rg) { return (rg - 0.5) * 2.0 * uMaxShift; }

void main() {
  float zeroErr = patchCost(vUv, vec2(0.0));
  vec2 glob = clamp(uGlobalFlow, vec2(-uMaxShift), vec2(uMaxShift));
  float globErr = uGlobalConf > 0.25 ? patchCost(vUv, glob) : 99.0;

  vec2 rigid = vec2(0.0);
  float rigidErr = zeroErr;
  if (uGlobalConf > 0.30 && globErr + 0.006 < zeroErr) {
    rigid = glob;
    rigidErr = globErr;
  }

  if (rigidErr < 0.010) {
    float conf = clamp(1.0 - rigidErr * 8.5, 0.0, 1.0);
    vec2 enc = clamp(rigid / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
    frag = vec4(enc, conf, clamp(rigidErr * 4.0, 0.0, 1.0));
    return;
  }

  vec2 predCenter = dec(texture(uPrevFlow, clamp(vUv, vec2(0.004), vec2(0.996))).rg);

  // Кандидаты: жёсткая модель + все 9 соседей грубого уровня (когерентный перенос на плоские заливки)
  vec2 best = rigid;
  float bestErr = rigidErr;
  vec2 bestAnchor = rigid;

  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 puv = clamp(vUv + vec2(float(x), float(y)) * uPrevFlowTexel, vec2(0.004), vec2(0.996));
      vec4 pf = texture(uPrevFlow, puv);
      if (pf.b < 0.15) continue;
      vec2 pred = dec(pf.rg);
      float e = patchCost(vUv, pred) + length(pred - rigid) * 0.22;
      if (e < bestErr) { bestErr = e; best = pred; bestAnchor = pred; }
    }
  }

  // Текстурированность: на плоских заливках не ищем произвольный шум, оставляем лучший родительский блок
  float gX = length(texture(uSrc, vUv + vec2(uTexel.x, 0.0)).rgb - texture(uSrc, vUv - vec2(uTexel.x, 0.0)).rgb);
  float gY = length(texture(uSrc, vUv + vec2(0.0, uTexel.y)).rgb - texture(uSrc, vUv - vec2(0.0, uTexel.y)).rgb);
  float localTex = gX + gY;

  if (localTex >= 0.025) {
    vec2 base1 = best;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        if (x == 0 && y == 0) continue;
        vec2 cand = clamp(base1 + vec2(float(x), float(y)) * uTexel, vec2(-uMaxShift), vec2(uMaxShift));
        float e = patchCost(vUv, cand) + length(cand - rigid) * 0.20 + length(cand - bestAnchor) * 0.56;
        if (e < bestErr) { bestErr = e; best = cand; }
      }
    }

    // Параболическое субпиксельное уточнение
    float eC = patchCost(vUv, best);
    float eL = patchCost(vUv, clamp(best - vec2(uTexel.x * 0.5, 0.0), vec2(-uMaxShift), vec2(uMaxShift)));
    float eR = patchCost(vUv, clamp(best + vec2(uTexel.x * 0.5, 0.0), vec2(-uMaxShift), vec2(uMaxShift)));
    float eU = patchCost(vUv, clamp(best - vec2(0.0, uTexel.y * 0.5), vec2(-uMaxShift), vec2(uMaxShift)));
    float eD = patchCost(vUv, clamp(best + vec2(0.0, uTexel.y * 0.5), vec2(-uMaxShift), vec2(uMaxShift)));

    float denomX = (eL + eR - 2.0 * eC);
    float denomY = (eU + eD - 2.0 * eC);
    vec2 sub = vec2(0.0);
    if (denomX > 0.0035) sub.x = clamp(0.5 * (eL - eR) / denomX, -0.42, 0.42) * uTexel.x * 0.5;
    if (denomY > 0.0035) sub.y = clamp(0.5 * (eU - eD) / denomY, -0.42, 0.42) * uTexel.y * 0.5;
    vec2 subCand = clamp(best + sub, vec2(-uMaxShift), vec2(uMaxShift));
    float subErr = patchCost(vUv, subCand);
    if (subErr < eC - 0.0015) { best = subCand; bestErr = subErr; }
  }

  // Строгий порог отклонения от жёсткой модели
  if (rigidErr < bestErr * 1.28 + 0.022) {
    best = rigid;
    bestErr = rigidErr;
  }

  // Штраф за 1D-апертуру (скольжение вдоль прямых/диагональных линий без углов)
  float gMax = max(gX, gY);
  float gMin = min(gX, gY);
  float is1DLine = smoothstep(0.05, 0.20, gMax) * (1.0 - smoothstep(0.02, 0.09, gMin));
  float driftFromParent = length(best - predCenter);
  float aperturePenalty = is1DLine * smoothstep(uTexel.x * 0.25, uTexel.x * 1.2, driftFromParent) * 0.65;

  float conf = bestErr > 0.068 ? 0.0 : clamp((1.0 - bestErr * 8.6) * (1.0 - aperturePenalty), 0.0, 1.0);
  vec2 enc = clamp(best / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, conf, clamp(bestErr * 4.0, 0.0, 1.0));
}`;

// Покомпонентный 3×3 медианный фильтр потока
const FS_MEDIAN = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uFlow;
uniform vec2 uTexel;

float med9(float a[9]) {
  for (int i = 0; i < 5; i++) {
    for (int j = i + 1; j < 9; j++) {
      if (a[j] < a[i]) {
        float t = a[i]; a[i] = a[j]; a[j] = t;
      }
    }
  }
  return a[4];
}

void main() {
  float xs[9];
  float ys[9];
  float cs[9];
  float es[9];
  int k = 0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec4 s = texture(uFlow, clamp(vUv + vec2(float(x), float(y)) * uTexel, vec2(0.002), vec2(0.998)));
      xs[k] = s.r;
      ys[k] = s.g;
      cs[k] = s.b;
      es[k] = s.a;
      k++;
    }
  }
  frag = vec4(med9(xs), med9(ys), med9(cs), med9(es));
}`;

// Жёсткая Forward-Backward верификация + Shear/Divergence Guard (обнуляет деформации и «желе»)
const FS_FINAL_FLOW = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uFlowFwd;
uniform sampler2D uFlowBwd;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform vec2 uTexel;
uniform float uMaxShift;

vec2 dec(vec2 rg) { return (rg - 0.5) * 2.0 * uMaxShift; }

void main() {
  vec3 cPrev = texture(uPrev, vUv).rgb;
  vec3 cCurr = texture(uCurr, vUv).rgb;
  float staticDiff = length(cPrev - cCurr) * 0.577;
  if (staticDiff < 0.015) {
    frag = vec4(0.5, 0.5, 1.0, 0.5);
    return;
  }

  vec2 accV = vec2(0.0);
  float accConf = 0.0;
  float wsum = 0.0;
  vec2 vMin = vec2(1e9);
  vec2 vMax = vec2(-1e9);

  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 nuv = clamp(vUv + vec2(float(x), float(y)) * uTexel, vec2(0.002), vec2(0.998));
      vec4 sf = texture(uFlowFwd, nuv);
      vec2 nv = dec(sf.rg);
      vMin = min(vMin, nv);
      vMax = max(vMax, nv);

      vec3 ncC = texture(uCurr, nuv).rgb;
      vec3 ncP = texture(uPrev, nuv).rgb;
      float colSim = exp(-(length(ncC - cCurr) + length(ncP - cPrev)) * 13.0);
      float spatial = (x == 0 && y == 0) ? 4.0 : (x == 0 || y == 0) ? 1.1 : 0.45;
      float w = spatial * colSim * (0.04 + sf.b * sf.b);
      accV += nv * w;
      accConf += sf.b * w;
      wsum += w;
    }
  }

  vec2 vf = accV / max(wsum, 0.0001);
  float baseConf = accConf / max(wsum, 0.0001);

  // Строгий Shear Guard: любой разрыв/растяжение в 3×3 мгновенно обнуляет доверие
  float shear = length(vMax - vMin);
  float shearLimit = max(uTexel.x * 1.10, length(vf) * 0.16 + 0.0014);
  float shearTrust = 1.0 - smoothstep(shearLimit * 0.25, shearLimit, shear);

  // Строгая Forward-Backward согласованность
  vec4 sb = texture(uFlowBwd, clamp(vUv + vf, vec2(0.002), vec2(0.998)));
  vec2 vb = dec(sb.rg);
  float fbMismatch = length(vf + vb);
  float fbLimit = max(uTexel.x * 0.90, length(vf) * 0.13 + 0.0012);
  float fbTrust = 1.0 - smoothstep(fbLimit * 0.22, fbLimit, fbMismatch);

  vec2 vSym = mix(vf, (vf - vb) * 0.5, fbTrust * 0.60);

  float fwdErr = texture(uFlowFwd, vUv).a;
  float bwdErr = sb.a;
  float errTrust = 1.0 - smoothstep(0.14, 0.24, max(fwdErr, bwdErr));
  float occBias = clamp(0.5 + (bwdErr - fwdErr) * 2.0, 0.0, 1.0);

  // Защита статичных субтитров и UI
  vec3 cR = texture(uCurr, vUv + vec2(uTexel.x, 0.0)).rgb;
  vec3 cD = texture(uCurr, vUv + vec2(0.0, uTexel.y)).rgb;
  float edge = length(cCurr - cR) + length(cCurr - cD);
  if (edge > 0.22 && staticDiff < 0.055) {
    vSym = vec2(0.0);
    baseConf = 1.0;
    fbTrust = 1.0;
    shearTrust = 1.0;
    errTrust = 1.0;
  }

  float finalConf = clamp(baseConf * fbTrust * shearTrust * errTrust, 0.0, 1.0);
  vec2 enc = clamp(vSym / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, finalConf, occBias);
}`;

// Halo Guard v6: жёсткая морфологическая эрозия 3×3 + отсечение разнонаправленных и сдвиговых границ
const FS_FLOW_GUARD = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uFlow;
uniform vec2 uTexel;
uniform float uMaxShift;

vec2 dec(vec2 rg) { return (rg - 0.5) * 2.0 * uMaxShift; }

void main() {
  vec4 c = texture(uFlow, vUv);
  vec2 vc = dec(c.rg);
  float vcLen = length(vc);
  float minConf = c.b;
  float maxJump = 0.0;
  float badNeighbors = 0.0;

  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 nuv = clamp(vUv + vec2(float(x), float(y)) * uTexel, vec2(0.002), vec2(0.998));
      vec4 sn = texture(uFlow, nuv);
      vec2 vn = dec(sn.rg);
      float jump = length(vn - vc);
      maxJump = max(maxJump, jump);
      minConf = min(minConf, sn.b);

      float vnLen = length(vn);
      if (vcLen > uTexel.x * 0.45 && vnLen > uTexel.x * 0.45 && dot(vc, vn) < 0.0) {
        badNeighbors += 1.0;
      }
    }
  }

  float jumpCap = max(uTexel.x * 1.05, vcLen * 0.18 + 0.0014);
  float jumpTrust = 1.0 - smoothstep(jumpCap * 0.25, jumpCap, maxJump);
  float revTrust = 1.0 - clamp(badNeighbors * 0.65, 0.0, 1.0);

  // Сильная морфологическая эрозия по границе жёсткого объекта полностью исключает ореолы
  float erodedConf = mix(minConf, c.b, 0.12);
  float guardedConf = clamp(min(c.b, erodedConf) * jumpTrust * revTrust, 0.0, 1.0);

  frag = vec4(c.rg, guardedConf, c.a);
}`;

// Полноразрешающий безартефактный синтез кадра v7 (Affine Rigid-First Midpoint-Symmetric Zero-Jelly + CAS):
//  - uRigidMode == 2 (статика / разговор): мгновенный чистый опорный кадр без «желе» на губах и глазах;
//  - uRigidMode == 1 (чистое панорамирование / зум камеры): идеальный аффинный субпиксельный перенос + CAS-чёткость;
//  - uRigidMode == 0 (гибрид): симметричная выборка потока в средней точке t, 5-точечная проверка YCbCr/Sobel,
//    окклюзионно-осознанный синтез раскрываемых краёв, Ink-Outline Lock и узкий шлюз Zero-Half-Ghosting.
const FS_INTERP = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform sampler2D uFlow;
uniform sampler2D uOrig;
uniform vec2 uOutTexel;
uniform vec2 uFlowTexel;
uniform vec2 uGlobalFlow;
uniform float uGlobalScale;
uniform float uGlobalConf;
uniform float uAlpha;
uniform float uMaxShift;
uniform float uSplit;
uniform float uUseOrigSplit;
uniform float uSceneCut;
uniform int uSmoothMode; // 0 = balanced, 1 = smooth, 2 = sharp
uniform int uRigidMode;  // 0 = hybrid rigid-blocks, 1 = pure rigid global pan/zoom, 2 = pure static lock

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec2 dec(vec2 rg) { return (rg - 0.5) * 2.0 * uMaxShift; }

vec2 affineGlobal(vec2 uv) {
  return clamp(uGlobalFlow + (uv - 0.5) * uGlobalScale, vec2(-uMaxShift), vec2(uMaxShift));
}

float colorDelta(vec3 a, vec3 b) {
  float ya = luma(a); float yb = luma(b);
  vec3 d = abs(a - b);
  return abs(ya - yb) * 0.65 + (d.r + d.g + d.b) * 0.25;
}

float inkScore(vec3 c, vec3 cL, vec3 cR, vec3 cU, vec3 cD) {
  float yc = luma(c);
  float yMax = max(max(luma(cL), luma(cR)), max(luma(cU), luma(cD)));
  float drop = max(0.0, yMax - yc);
  float dark = 1.0 - smoothstep(0.14, 0.44, yc);
  return clamp(drop * 2.6 * (0.35 + 0.65 * dark), 0.0, 1.0);
}

// Бесплатное (0 доп. выборок) анти-звоновое CAS-подчёркивание субпиксельного кадра
vec3 crispSubpixel(vec3 c, vec3 cL, vec3 cR, vec3 cU, vec3 cD, float amt) {
  if (amt <= 0.001) return c;
  vec3 mn = min(c, min(min(cL, cR), min(cU, cD)));
  vec3 mx = max(c, max(max(cL, cR), max(cU, cD)));
  vec3 avg4 = (cL + cR + cU + cD) * 0.25;
  vec3 sharp = c + (c - avg4) * amt;
  return clamp(sharp, mn, mx);
}

// Полная 5-точечная проверка качества жёсткого сдвига v в точке vUv на моменте времени uAlpha
void verifyRigidShift(
  vec2 v,
  float localDelta,
  float occBias,
  vec2 ox,
  vec2 oy,
  out vec3 warped,
  out float matchTrust,
  out float warpEdge
) {
  vec2 uv0 = vUv - v * uAlpha;
  vec2 uv1 = vUv + v * (1.0 - uAlpha);

  // Защита краёв экрана: выходящий за рамку пиксель не растягиваем
  float inBounds0 = step(0.002, uv0.x) * step(uv0.x, 0.998) * step(0.002, uv0.y) * step(uv0.y, 0.998);
  float inBounds1 = step(0.002, uv1.x) * step(uv1.x, 0.998) * step(0.002, uv1.y) * step(uv1.y, 0.998);
  float inBounds = inBounds0 * inBounds1;

  vec2 cUv0 = clamp(uv0, vec2(0.001), vec2(0.999));
  vec2 cUv1 = clamp(uv1, vec2(0.001), vec2(0.999));
  vec3 c0 = texture(uPrev, cUv0).rgb;
  vec3 c1 = texture(uCurr, cUv1).rgb;

  vec2 sx = ox * 1.35;
  vec2 sy = oy * 1.35;
  vec3 c0L = texture(uPrev, cUv0 - sx).rgb; vec3 c0R = texture(uPrev, cUv0 + sx).rgb;
  vec3 c0U = texture(uPrev, cUv0 - sy).rgb; vec3 c0D = texture(uPrev, cUv0 + sy).rgb;
  vec3 c1L = texture(uCurr, cUv1 - sx).rgb; vec3 c1R = texture(uCurr, cUv1 + sx).rgb;
  vec3 c1U = texture(uCurr, cUv1 - sy).rgb; vec3 c1D = texture(uCurr, cUv1 + sy).rgb;

  float centerDiff = colorDelta(c0, c1);
  float ringDiff = (colorDelta(c0L, c1L) + colorDelta(c0R, c1R)
                  + colorDelta(c0U, c1U) + colorDelta(c0D, c1D)) * 0.25;
  float photoDiff = max(centerDiff, centerDiff * 0.55 + ringDiff * 0.55);

  float photoThresh = uSmoothMode == 1 ? 0.044 : uSmoothMode == 2 ? 0.022 : 0.032;
  float photoTrust = 1.0 - smoothstep(photoThresh * 0.25, photoThresh, photoDiff);

  float g0x = luma(c0R) - luma(c0L);
  float g0y = luma(c0D) - luma(c0U);
  float g1x = luma(c1R) - luma(c1L);
  float g1y = luma(c1D) - luma(c1U);
  float gradMismatch = abs(g0x - g1x) + abs(g0y - g1y);
  float gradThresh = uSmoothMode == 1 ? 0.076 : uSmoothMode == 2 ? 0.038 : 0.055;
  float gradTrust = 1.0 - smoothstep(gradThresh * 0.24, gradThresh, gradMismatch);

  // Ink-Outline Lock: тёмный контур обязан совпасть с тёмным контуром в обоих кадрах
  float ink0 = inkScore(c0, c0L, c0R, c0U, c0D);
  float ink1 = inkScore(c1, c1L, c1R, c1U, c1D);
  float inkMismatch = abs(ink0 - ink1);
  float inkCut = uSmoothMode == 1 ? 0.22 : uSmoothMode == 2 ? 0.12 : 0.16;
  float inkTrust = 1.0 - smoothstep(inkCut * 0.40, inkCut, inkMismatch);

  // Сдвиг обязан быть заметно точнее, чем неподвижная пара пикселей
  float improve = 1.0 - smoothstep(localDelta * 0.45, localDelta * 0.80 + 0.007, photoDiff);

  warpEdge = max(abs(g0x) + abs(g0y), abs(g1x) + abs(g1y));

  // Восстановление субпиксельной чёткости на промежуточных кадрах (убирает строб-замыливание при 48/60/120 к/с)
  float midPhase = 4.0 * uAlpha * (1.0 - uAlpha); // 0 на ключевых кадрах, 1 в середине
  float moveAmt = smoothstep(0.0003, 0.0018, length(v));
  float crispBase = uSmoothMode == 2 ? 0.46 : uSmoothMode == 1 ? 0.28 : 0.36;
  float crispAmt = crispBase * midPhase * moveAmt;
  vec3 s0 = crispSubpixel(c0, c0L, c0R, c0U, c0D, crispAmt);
  vec3 s1 = crispSubpixel(c1, c1L, c1R, c1U, c1D, crispAmt);

  // На тонких чернильных линиях подтягиваем вес к ближайшему кадру, чтобы линии оставались бритвенно чёткими
  float inkStrength = max(ink0, ink1);
  float sharpAlpha = mix(uAlpha, smoothstep(0.14, 0.86, uAlpha), clamp(inkStrength * 0.72 + (uSmoothMode == 2 ? 0.34 : 0.0), 0.0, 1.0));

  // Окклюзионно-осознанный синтез: на свежераскрытых / закрываемых краях берём неперекрытую сторону
  float occMag = abs(occBias - 0.5);
  float occUse = smoothstep(0.22, 0.44, occMag) * (1.0 - inkStrength * 0.65);
  float occAlpha = occBias > 0.5 ? mix(sharpAlpha, 1.0, occUse) : mix(sharpAlpha, 0.0, occUse);
  warped = mix(s0, s1, occAlpha);

  matchTrust = inBounds * photoTrust * gradTrust * inkTrust * mix(0.05, 1.0, improve);
}

void main() {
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

  vec3 fallback = uAlpha < 0.5 ? rawPrev : rawCurr;

  // Режим 2: статичный кадр с микро-анимацией (губы/моргание) — 100% чистый кадр без «желе»
  if (uRigidMode == 2) {
    frag = vec4(fallback, 1.0);
    return;
  }

  // Статичные области, титры и логотипы всегда остаются идеально неподвижными
  float localDelta = colorDelta(rawPrev, rawCurr);
  if (localDelta < 0.014) {
    frag = vec4(rawCurr, 1.0);
    return;
  }

  vec2 ox = vec2(uOutTexel.x, 0.0);
  vec2 oy = vec2(0.0, uOutTexel.y);
  vec3 rcL = texture(uCurr, vUv - ox).rgb; vec3 rcR = texture(uCurr, vUv + ox).rgb;
  vec3 rcU = texture(uCurr, vUv - oy).rgb; vec3 rcD = texture(uCurr, vUv + oy).rgb;
  vec3 rpL = texture(uPrev, vUv - ox).rgb; vec3 rpR = texture(uPrev, vUv + ox).rgb;
  vec3 rpU = texture(uPrev, vUv - oy).rgb; vec3 rpD = texture(uPrev, vUv + oy).rgb;

  float gCurr = abs(luma(rcR) - luma(rcL)) + abs(luma(rcD) - luma(rcU));
  float gPrev = abs(luma(rpR) - luma(rpL)) + abs(luma(rpD) - luma(rpU));
  float sharpEdge = max(gCurr, gPrev);
  if (sharpEdge > 0.22 && localDelta < 0.050) {
    frag = vec4(rawCurr, 1.0);
    return;
  }

  // Режим 1: Чистое аффинное движение камеры (Pure Rigid Global Pan & Zoom Fast-Path)
  if (uRigidMode == 1) {
    vec2 gv = affineGlobal(vUv);
    vec3 gWarp;
    float gTrust;
    float gEdge;
    verifyRigidShift(gv, localDelta, 0.5, ox, oy, gWarp, gTrust, gEdge);
    float trust = gTrust * clamp(uGlobalConf * 1.15, 0.0, 1.0);
    float cut = uSmoothMode == 2 ? 0.75 : uSmoothMode == 1 ? 0.60 : 0.68;
    float w = smoothstep(cut - 0.03, cut + 0.03, trust);
    frag = vec4(clamp(mix(fallback, gWarp, w), 0.0, 1.0), 1.0);
    return;
  }

  // Режим 0: Гибрид (аффинный сдвиг/зум камеры + проверенные жёсткие макро-блоки)
  // 1. Midpoint-Symmetric Lookup: компенсируем координату потока в момент t, чтобы убрать двоение краёв
  vec4 fHere = texture(uFlow, vUv);
  vec2 vHere = dec(fHere.rg);
  vec2 pullUv = clamp(vUv - vHere * uAlpha, vec2(0.002), vec2(0.998));
  vec4 fMid = texture(uFlow, pullUv);
  vec2 vMid = dec(fMid.rg);

  // Выбираем более согласованный локальный вектор из vHere / vMid
  vec2 vLocal = vHere;
  float confLocal = fHere.b;
  float occBias = fHere.a;
  if (fMid.b > fHere.b + 0.04) {
    vLocal = vMid;
    confLocal = fMid.b;
    occBias = fMid.a;
  }

  // Проверяем когерентность 2×2 ячейки вокруг выбранного вектора (исключаем рваные границы)
  vec2 sampleUv = fMid.b > fHere.b + 0.04 ? pullUv : vUv;
  vec2 flowCoord = sampleUv / uFlowTexel - 0.5;
  vec2 baseCell = floor(flowCoord);
  vec4 c00 = texture(uFlow, clamp((baseCell + vec2(0.5, 0.5)) * uFlowTexel, vec2(0.002), vec2(0.998)));
  vec4 c10 = texture(uFlow, clamp((baseCell + vec2(1.5, 0.5)) * uFlowTexel, vec2(0.002), vec2(0.998)));
  vec4 c01 = texture(uFlow, clamp((baseCell + vec2(0.5, 1.5)) * uFlowTexel, vec2(0.002), vec2(0.998)));
  vec4 c11 = texture(uFlow, clamp((baseCell + vec2(1.5, 1.5)) * uFlowTexel, vec2(0.002), vec2(0.998)));

  vec2 vc00 = dec(c00.rg); vec2 vc10 = dec(c10.rg);
  vec2 vc01 = dec(c01.rg); vec2 vc11 = dec(c11.rg);
  float cellSpread = length(max(max(vc00, vc10), max(vc01, vc11)) - min(min(vc00, vc10), min(vc01, vc11)));
  float minCellConf = min(min(c00.b, c10.b), min(c01.b, c11.b));
  float spreadCap = max(uFlowTexel.x * 0.95, length(vLocal) * 0.16 + 0.0012);
  float cellOk = 1.0 - smoothstep(spreadCap * 0.25, spreadCap, cellSpread);
  confLocal = min(confLocal, minCellConf) * cellOk;

  // Проверяем кандидата глобального панорамирования/зума (если камера движется)
  vec3 bestWarp = fallback;
  float bestTrust = 0.0;
  float bestEdge = sharpEdge;
  float usedGlobal = 0.0;

  vec2 gv = affineGlobal(vUv);
  if (uGlobalConf > 0.45 && length(gv) > 0.00050) {
    vec3 gWarp;
    float gTrust;
    float gEdge;
    verifyRigidShift(gv, localDelta, 0.5, ox, oy, gWarp, gTrust, gEdge);
    float gt = gTrust * clamp(uGlobalConf * 1.12, 0.0, 1.0);
    if (gt > bestTrust) {
      bestTrust = gt;
      bestWarp = gWarp;
      bestEdge = gEdge;
      usedGlobal = 1.0;
    }
  }

  // Проверяем локальный жёсткий блок (в режиме sharp — только при сверхвысокой когерентности блока)
  float minLocalConf = uSmoothMode == 2 ? 0.80 : uSmoothMode == 1 ? 0.54 : 0.66;
  if (length(vLocal) > 0.00055 && confLocal > minLocalConf) {
    vec3 lWarp;
    float lTrust;
    float lEdge;
    verifyRigidShift(vLocal, localDelta, occBias, ox, oy, lWarp, lTrust, lEdge);
    float lt = lTrust * confLocal;
    if (lt > bestTrust + 0.04) {
      bestTrust = lt;
      bestWarp = lWarp;
      bestEdge = lEdge;
      usedGlobal = 0.0;
    }
  }

  // Дополнительный запас надёжности на тонких локальных контурах (на глобальном панорамировании штраф почти 0)
  float anyEdge = max(sharpEdge, bestEdge);
  float edgePenalty = smoothstep(0.14, 0.40, anyEdge) * (uSmoothMode == 2 ? 0.22 : uSmoothMode == 1 ? 0.07 : 0.14);
  bestTrust = max(0.0, bestTrust - edgePenalty * (1.0 - usedGlobal * 0.85));

  // Опорный кадр с лёгким учётом окклюзии (без полупрозрачного смешивания)
  float snapPoint = clamp(0.5 + (0.5 - occBias) * 0.16, 0.38, 0.62);
  vec3 cleanFallback = uAlpha < snapPoint ? rawPrev : rawCurr;

  // Узкий бинарный шлюз Zero-Half-Ghosting: исключает полупрозрачное двоение на границах
  float gateCut = uSmoothMode == 2 ? 0.84 : uSmoothMode == 1 ? 0.68 : 0.77;
  float blendWeight = smoothstep(gateCut - 0.03, gateCut + 0.03, bestTrust);

  vec3 outCol = mix(cleanFallback, bestWarp, blendWeight);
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

function makeTex(gl, filter = null) {
  const t = gl.createTexture();
  const f = filter ?? gl.LINEAR;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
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
  let progCoarse = null;
  let progLevel = null;
  let progMedian = null;
  let progFinal = null;
  let progGuard = null;
  let progInterp = null;

  let uDown = null;
  let uCoarse = null;
  let uLevel = null;
  let uMedian = null;
  let uFinal = null;
  let uGuard = null;
  let uInterp = null;

  let texA = null;
  let texB = null;
  let texOrig = null;
  let texABW = 0;
  let texABH = 0;
  let texOrigW = 0;
  let texOrigH = 0;
  let cachedStageW = 0;
  let cachedStageH = 0;
  let lastPlacedKey = '';

  let pyrA = [null, null, null];
  let pyrB = [null, null, null];
  let fboPyrA = [null, null, null];
  let fboPyrB = [null, null, null];
  let pyrW = [0, 0, 0];
  let pyrH = [0, 0, 0];

  let flowFwd = [null, null, null];
  let flowBwd = [null, null, null];
  let fboFlowFwd = [null, null, null];
  let fboFlowBwd = [null, null, null];
  let texMedL1 = null;
  let fboMedL1 = null;
  let texMedFwd = null;
  let texMedBwd = null;
  let fboMedFwd = null;
  let fboMedBwd = null;
  let texFlowFinal = null;
  let fboFlowFinal = null;
  let texFlowGuarded = null;
  let fboFlowGuarded = null;

  let hasOrigTex = false;

  // Высокоточный CPU-анализатор <video> (80×45):
  // дубликаты 2s/3s/4s, статичные шоты, склейки, вспышки, аффинный сдвиг + зум камеры (gx, gy, gscale)
  const ANA_W = 80;
  const ANA_H = 45;
  const ANA_N = ANA_W * ANA_H;
  const cutCanvas = document.createElement('canvas');
  cutCanvas.width = ANA_W;
  cutCanvas.height = ANA_H;
  const cutCtx = cutCanvas.getContext('2d', { willReadFrequently: true });
  let lumaBufA = new Float32Array(ANA_N);
  let lumaBufB = new Float32Array(ANA_N);
  let hasPrevLuma = false;
  let globalFlowX = 0;
  let globalFlowY = 0;
  let globalScale = 0;
  let globalFlowConf = 0;
  let prevGlobalX = 0;
  let prevGlobalY = 0;
  let prevGlobalScale = 0;
  let prevRigidMode = 2;
  let rigidMode = 2; // 0 = hybrid rigid-blocks, 1 = pure rigid global pan/zoom, 2 = pure static lock

  let currSlot = 0;
  let framesCount = 0;
  let isSceneCut = false;
  let split = 0;
  let holdOriginal = false;
  let destroyed = false;

  let srcFps = 23.976;
  let cadenceMs = 1000 / 23.976;
  let activeSpanMs = 1000 / 23.976;
  let dupStreak = 0;
  let recentSpans = [];
  let displayHz = 60;
  let hzSamples = [];
  let lastRafTs = 0;
  let lastDrawTs = 0;
  let lastArrivalTs = 0;
  let lastMediaTime = 0;
  let lastPresentedFrames = 0;

  let msSamples = [];
  const sortScratch = new Float64Array(32);
  const medianInPlace = (arr) => {
    const n = arr.length;
    if (!n) return 0;
    for (let i = 0; i < n; i++) sortScratch[i] = arr[i];
    // Insertion sort — zero allocations and fastest for N <= 32
    for (let i = 1; i < n; i++) {
      const v = sortScratch[i];
      let j = i - 1;
      while (j >= 0 && sortScratch[j] > v) { sortScratch[j + 1] = sortScratch[j]; j--; }
      sortScratch[j + 1] = v;
    }
    return sortScratch[n >> 1];
  };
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
      const texs = [texA, texB, texOrig, ...pyrA, ...pyrB, ...flowFwd, ...flowBwd, texMedL1, texMedFwd, texMedBwd, texFlowFinal, texFlowGuarded];
      const fbos = [...fboPyrA, ...fboPyrB, ...fboFlowFwd, ...fboFlowBwd, fboMedL1, fboMedFwd, fboMedBwd, fboFlowFinal, fboFlowGuarded];
      const progs = [progDown, progCoarse, progLevel, progMedian, progFinal, progGuard, progInterp];
      for (const t of texs) if (t) gl.deleteTexture(t);
      for (const f of fbos) if (f) gl.deleteFramebuffer(f);
      for (const p of progs) if (p) gl.deleteProgram(p);
    } catch { /* ignore */ }
    texA = texB = texOrig = texMedL1 = texMedFwd = texMedBwd = texFlowFinal = texFlowGuarded = null;
    pyrA = [null, null, null];
    pyrB = [null, null, null];
    fboPyrA = [null, null, null];
    fboPyrB = [null, null, null];
    flowFwd = [null, null, null];
    flowBwd = [null, null, null];
    fboFlowFwd = [null, null, null];
    fboFlowBwd = [null, null, null];
    fboMedL1 = fboMedFwd = fboMedBwd = fboFlowFinal = fboFlowGuarded = null;
    progDown = progCoarse = progLevel = progMedian = progFinal = progGuard = progInterp = null;
    pyrW = [0, 0, 0];
    pyrH = [0, 0, 0];
    texABW = texABH = texOrigW = texOrigH = 0;
    lastPlacedKey = '';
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

      const extFloat = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
      useHalfFloat = !!extFloat;

      progDown = linkProgram(gl, VS, FS_DOWN_AA);
      progCoarse = linkProgram(gl, VS, FS_FLOW_COARSE);
      progLevel = linkProgram(gl, VS, FS_FLOW_LEVEL);
      progMedian = linkProgram(gl, VS, FS_MEDIAN);
      progFinal = linkProgram(gl, VS, FS_FINAL_FLOW);
      progGuard = linkProgram(gl, VS, FS_FLOW_GUARD);
      progInterp = linkProgram(gl, VS, FS_INTERP);

      uDown = {
        tex: gl.getUniformLocation(progDown, 'uTex'),
        step: gl.getUniformLocation(progDown, 'uStep'),
      };
      uCoarse = {
        src: gl.getUniformLocation(progCoarse, 'uSrc'),
        dst: gl.getUniformLocation(progCoarse, 'uDst'),
        texel: gl.getUniformLocation(progCoarse, 'uTexel'),
        maxShift: gl.getUniformLocation(progCoarse, 'uMaxShift'),
        globalFlow: gl.getUniformLocation(progCoarse, 'uGlobalFlow'),
        globalConf: gl.getUniformLocation(progCoarse, 'uGlobalConf'),
      };
      uLevel = {
        src: gl.getUniformLocation(progLevel, 'uSrc'),
        dst: gl.getUniformLocation(progLevel, 'uDst'),
        prevFlow: gl.getUniformLocation(progLevel, 'uPrevFlow'),
        texel: gl.getUniformLocation(progLevel, 'uTexel'),
        prevFlowTexel: gl.getUniformLocation(progLevel, 'uPrevFlowTexel'),
        maxShift: gl.getUniformLocation(progLevel, 'uMaxShift'),
        globalFlow: gl.getUniformLocation(progLevel, 'uGlobalFlow'),
        globalConf: gl.getUniformLocation(progLevel, 'uGlobalConf'),
      };
      uMedian = {
        flow: gl.getUniformLocation(progMedian, 'uFlow'),
        texel: gl.getUniformLocation(progMedian, 'uTexel'),
      };
      uFinal = {
        flowFwd: gl.getUniformLocation(progFinal, 'uFlowFwd'),
        flowBwd: gl.getUniformLocation(progFinal, 'uFlowBwd'),
        prev: gl.getUniformLocation(progFinal, 'uPrev'),
        curr: gl.getUniformLocation(progFinal, 'uCurr'),
        texel: gl.getUniformLocation(progFinal, 'uTexel'),
        maxShift: gl.getUniformLocation(progFinal, 'uMaxShift'),
      };
      uGuard = {
        flow: gl.getUniformLocation(progGuard, 'uFlow'),
        texel: gl.getUniformLocation(progGuard, 'uTexel'),
        maxShift: gl.getUniformLocation(progGuard, 'uMaxShift'),
      };
      uInterp = {
        prev: gl.getUniformLocation(progInterp, 'uPrev'),
        curr: gl.getUniformLocation(progInterp, 'uCurr'),
        flow: gl.getUniformLocation(progInterp, 'uFlow'),
        orig: gl.getUniformLocation(progInterp, 'uOrig'),
        outTexel: gl.getUniformLocation(progInterp, 'uOutTexel'),
        flowTexel: gl.getUniformLocation(progInterp, 'uFlowTexel'),
        globalFlow: gl.getUniformLocation(progInterp, 'uGlobalFlow'),
        globalScale: gl.getUniformLocation(progInterp, 'uGlobalScale'),
        globalConf: gl.getUniformLocation(progInterp, 'uGlobalConf'),
        alpha: gl.getUniformLocation(progInterp, 'uAlpha'),
        maxShift: gl.getUniformLocation(progInterp, 'uMaxShift'),
        split: gl.getUniformLocation(progInterp, 'uSplit'),
        useOrigSplit: gl.getUniformLocation(progInterp, 'uUseOrigSplit'),
        sceneCut: gl.getUniformLocation(progInterp, 'uSceneCut'),
        smoothMode: gl.getUniformLocation(progInterp, 'uSmoothMode'),
        rigidMode: gl.getUniformLocation(progInterp, 'uRigidMode'),
      };

      gl.useProgram(progDown); gl.uniform1i(uDown.tex, 0);
      gl.useProgram(progCoarse); gl.uniform1i(uCoarse.src, 0); gl.uniform1i(uCoarse.dst, 1);
      gl.useProgram(progLevel); gl.uniform1i(uLevel.src, 0); gl.uniform1i(uLevel.dst, 1); gl.uniform1i(uLevel.prevFlow, 2);
      gl.useProgram(progMedian); gl.uniform1i(uMedian.flow, 0);
      gl.useProgram(progFinal); gl.uniform1i(uFinal.flowFwd, 0); gl.uniform1i(uFinal.flowBwd, 1); gl.uniform1i(uFinal.prev, 2); gl.uniform1i(uFinal.curr, 3);
      gl.useProgram(progGuard); gl.uniform1i(uGuard.flow, 0);
      gl.useProgram(progInterp); gl.uniform1i(uInterp.prev, 0); gl.uniform1i(uInterp.curr, 1); gl.uniform1i(uInterp.flow, 2); gl.uniform1i(uInterp.orig, 3);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

      texA = makeTex(gl);
      texB = makeTex(gl);
      texOrig = makeTex(gl);
      for (let i = 0; i < 3; i++) {
        pyrA[i] = makeTex(gl);
        pyrB[i] = makeTex(gl);
        fboPyrA[i] = gl.createFramebuffer();
        fboPyrB[i] = gl.createFramebuffer();
        flowFwd[i] = makeTex(gl, gl.NEAREST);
        flowBwd[i] = makeTex(gl, gl.NEAREST);
        fboFlowFwd[i] = gl.createFramebuffer();
        fboFlowBwd[i] = gl.createFramebuffer();
      }
      texMedL1 = makeTex(gl, gl.NEAREST);
      fboMedL1 = gl.createFramebuffer();
      texMedFwd = makeTex(gl, gl.NEAREST);
      texMedBwd = makeTex(gl, gl.NEAREST);
      fboMedFwd = gl.createFramebuffer();
      fboMedBwd = gl.createFramebuffer();
      texFlowFinal = makeTex(gl, gl.NEAREST);
      fboFlowFinal = gl.createFramebuffer();
      texFlowGuarded = makeTex(gl, gl.NEAREST);
      fboFlowGuarded = gl.createFramebuffer();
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
      useHalfFloat = false;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
  }

  function ensureTargets(srcW, srcH) {
    const aspect = srcW / Math.max(1, srcH);
    // Умеренно-крупная макро-блочная сетка: не придумывает мелкое «желе» на тонких нарисованных линиях
    const w0 = Math.min(MOBILE ? 160 : 240, Math.max(112, Math.round(srcW / 6)));
    const h0 = Math.max(64, Math.round(w0 / Math.max(0.5, aspect)));
    const w1 = Math.max(56, Math.round(w0 / 2));
    const h1 = Math.max(32, Math.round(h0 / 2));
    const w2 = Math.max(36, Math.round(w1 / 2));
    const h2 = Math.max(20, Math.round(h1 / 2));
    const nextW = [w0, w1, w2];
    const nextH = [h0, h1, h2];

    if (nextW[0] === pyrW[0] && nextH[0] === pyrH[0]) return;
    pyrW = nextW;
    pyrH = nextH;

    for (let i = 0; i < 3; i++) {
      allocTarget(pyrA[i], fboPyrA[i], pyrW[i], pyrH[i], false);
      allocTarget(pyrB[i], fboPyrB[i], pyrW[i], pyrH[i], false);
      allocTarget(flowFwd[i], fboFlowFwd[i], pyrW[i], pyrH[i], true);
      allocTarget(flowBwd[i], fboFlowBwd[i], pyrW[i], pyrH[i], true);
    }
    allocTarget(texMedL1, fboMedL1, pyrW[1], pyrH[1], true);
    allocTarget(texMedFwd, fboMedFwd, pyrW[0], pyrH[0], true);
    allocTarget(texMedBwd, fboMedBwd, pyrW[0], pyrH[0], true);
    allocTarget(texFlowFinal, fboFlowFinal, pyrW[0], pyrH[0], true);
    allocTarget(texFlowGuarded, fboFlowGuarded, pyrW[0], pyrH[0], true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  let cachedDar = 0;
  function updateStageSize() {
    cachedStageW = stage.clientWidth;
    cachedStageH = stage.clientHeight;
    lastPlacedKey = '';
  }
  function layout() {
    const dpr = Math.min(window.devicePixelRatio || 1, MOBILE ? 2 : 2.5);
    const box = computeVideoBox({
      stageW: cachedStageW || stage.clientWidth,
      stageH: cachedStageH || stage.clientHeight,
      videoW: video.videoWidth,
      videoH: video.videoHeight,
      dar: cachedDar,
      fit: video.style.objectFit || 'contain',
      dpr,
    });
    return box ? { ...box, fitMode: box.fit } : null;
  }

  function placeCanvas() {
    const l = layout();
    if (!l) return false;
    const pKey = `${Math.round(l.left)}:${Math.round(l.top)}:${Math.round(l.w)}:${Math.round(l.h)}:${l.pw}:${l.ph}:${l.fitMode}:${l.dar.toFixed(3)}`;
    if (pKey !== lastPlacedKey) {
      lastPlacedKey = pKey;
      applyCanvasBox(canvas, l, l.fitMode);
      if (canvas.width !== l.pw || canvas.height !== l.ph) {
        canvas.width = l.pw;
        canvas.height = l.ph;
      }
    }
    return true;
  }

  function uploadOrigTex(el, fallbackW = 0, fallbackH = 0) {
    const vw = el.videoWidth || el.width || fallbackW;
    const vh = el.videoHeight || el.height || fallbackH;
    if (!vw || !vh) return;
    if (vw !== texOrigW || vh !== texOrigH) {
      if (texOrigW) { gl.deleteTexture(texOrig); texOrig = makeTex(gl); }
      gl.bindTexture(gl.TEXTURE_2D, texOrig);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, vw, vh);
      texOrigW = vw; texOrigH = vh;
    }
    gl.bindTexture(gl.TEXTURE_2D, texOrig);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, el);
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

  // Оценка глобального сдвига камеры (dx, dy) по 80×45 кадру + доля согласных инлайеров
  function shiftMetrics(prev, cur, dx, dy, stride) {
    const mx = 10;
    const my = 6;
    let sum = 0;
    let inliers = 0;
    let cnt = 0;
    for (let y = my; y < ANA_H - my; y += stride) {
      const y2 = y + dy;
      if (y2 < 0 || y2 >= ANA_H) continue;
      const row1 = y * ANA_W;
      const row2 = y2 * ANA_W;
      for (let x = mx; x < ANA_W - mx; x += stride) {
        const x2 = x + dx;
        if (x2 < 0 || x2 >= ANA_W) continue;
        const d = Math.abs(prev[row1 + x] - cur[row2 + x2]);
        sum += d;
        if (d < 0.032) inliers++;
        cnt++;
      }
    }
    if (!cnt) return { err: 1, inlier: 0 };
    return { err: sum / cnt, inlier: inliers / cnt };
  }

  // Билинейная оценка радиального зума камеры (наезд/отъезд) поверх сдвига (dx, dy)
  function zoomMetrics(prev, cur, dx, dy, scale, stride) {
    const mx = 10;
    const my = 6;
    const cx = (ANA_W - 1) * 0.5;
    const cy = (ANA_H - 1) * 0.5;
    let sum = 0;
    let inliers = 0;
    let cnt = 0;
    for (let y = my; y < ANA_H - my; y += stride) {
      const y2 = y + dy + (y - cy) * scale;
      const iy = Math.floor(y2);
      if (iy < 0 || iy >= ANA_H - 1) continue;
      const fy = y2 - iy;
      const row1 = y * ANA_W;
      const r0 = iy * ANA_W;
      const r1 = (iy + 1) * ANA_W;
      for (let x = mx; x < ANA_W - mx; x += stride) {
        const x2 = x + dx + (x - cx) * scale;
        const ix = Math.floor(x2);
        if (ix < 0 || ix >= ANA_W - 1) continue;
        const fx = x2 - ix;
        const v0 = cur[r0 + ix] * (1 - fx) + cur[r0 + ix + 1] * fx;
        const v1 = cur[r1 + ix] * (1 - fx) + cur[r1 + ix + 1] * fx;
        const d = Math.abs(prev[row1 + x] - (v0 * (1 - fy) + v1 * fy));
        sum += d;
        if (d < 0.032) inliers++;
        cnt++;
      }
    }
    if (!cnt) return { err: 1, inlier: 0 };
    return { err: sum / cnt, inlier: inliers / cnt };
  }

  function analyzeVideoFrame() {
    if (!cutCtx || video.readyState < 2 || !video.videoWidth) {
      return { cut: false, duplicate: false, gx: 0, gy: 0, gscale: 0, gconf: 0, rigid: 2 };
    }
    try {
      cutCtx.drawImage(video, 0, 0, ANA_W, ANA_H);
      const d = cutCtx.getImageData(0, 0, ANA_W, ANA_H).data;
      const cur = lumaBufB;
      let meanCur = 0;
      for (let i = 0, j = 0; i < ANA_N; i++, j += 4) {
        const y = (d[j] * 0.2126 + d[j + 1] * 0.7152 + d[j + 2] * 0.0722) / 255;
        cur[i] = y;
        meanCur += y;
      }
      meanCur /= ANA_N;
      if (!hasPrevLuma) {
        lumaBufA.set(cur);
        hasPrevLuma = true;
        return { cut: true, duplicate: false, gx: 0, gy: 0, gscale: 0, gconf: 0, rigid: 2 };
      }

      const prev = lumaBufA;
      let mad = 0;
      let maxDiff = 0;
      let changed = 0;
      let meanPrev = 0;
      for (let i = 0; i < ANA_N; i++) {
        meanPrev += prev[i];
        const diff = Math.abs(cur[i] - prev[i]);
        mad += diff;
        if (diff > maxDiff) maxDiff = diff;
        if (diff > 0.065) changed++;
      }
      mad /= ANA_N;
      meanPrev /= ANA_N;
      const changedFrac = changed / ANA_N;

      // Повтор кадра (аниме на 2s/3s/4s — 12/8/6 к/с внутри 24 к/с)
      if (mad < 0.0024 && maxDiff < 0.024) {
        return { cut: false, duplicate: true, gx: globalFlowX, gy: globalFlowY, gscale: globalScale, gconf: globalFlowConf, rigid: rigidMode };
      }

      // 1. Расширенный грубый поиск глобального сдвига камеры (±10px на 80×45 ≈ ±12.5% ширины) с шагом 2
      const zeroM = shiftMetrics(prev, cur, 0, 0, 1);
      let coarseDx = 0;
      let coarseDy = 0;
      let coarseErr = zeroM.err;
      for (let dy = -6; dy <= 6; dy += 2) {
        for (let dx = -10; dx <= 10; dx += 2) {
          if (dx === 0 && dy === 0) continue;
          const m = shiftMetrics(prev, cur, dx, dy, 2);
          const penalized = m.err + (Math.abs(dx) + Math.abs(dy)) * 0.0009;
          if (penalized < coarseErr) {
            coarseErr = penalized;
            coarseDx = dx;
            coarseDy = dy;
          }
        }
      }

      // 2. Точное 1px уточнение вокруг лучшего кандидата и вокруг (0, 0) на полной сетке
      let bestDx = 0;
      let bestDy = 0;
      let bestErr = zeroM.err;
      let bestRawErr = zeroM.err;
      let bestInlier = zeroM.inlier;

      const evalCand = (dx, dy) => {
        if (dx < -10 || dx > 10 || dy < -6 || dy > 6) return;
        const m = shiftMetrics(prev, cur, dx, dy, 1);
        const penalized = m.err + (Math.abs(dx) + Math.abs(dy)) * 0.00085;
        if (penalized < bestErr) {
          bestErr = penalized;
          bestRawErr = m.err;
          bestInlier = m.inlier;
          bestDx = dx;
          bestDy = dy;
        }
      };

      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          evalCand(ox, oy);
          if (coarseDx !== 0 || coarseDy !== 0) evalCand(coarseDx + ox, coarseDy + oy);
        }
      }

      let gx = 0;
      let gy = 0;
      let gscale = 0;
      let gconf = 0;
      let subX = 0;
      let subY = 0;

      const hasPan = (bestDx !== 0 || bestDy !== 0)
        && bestRawErr < zeroM.err * 0.65
        && bestRawErr < 0.045
        && bestInlier >= 0.66;

      if (hasPan) {
        // 3. Параболическое субпиксельное уточнение сдвига камеры
        const eC = bestRawErr;
        const eL = shiftMetrics(prev, cur, bestDx - 1, bestDy, 1).err;
        const eR = shiftMetrics(prev, cur, bestDx + 1, bestDy, 1).err;
        const eU = shiftMetrics(prev, cur, bestDx, bestDy - 1, 1).err;
        const eD = shiftMetrics(prev, cur, bestDx, bestDy + 1, 1).err;
        const denomX = eL + eR - 2 * eC;
        const denomY = eU + eD - 2 * eC;
        subX = denomX > 0.0016 ? Math.max(-0.46, Math.min(0.46, 0.5 * (eL - eR) / denomX)) : 0;
        subY = denomY > 0.0016 ? Math.max(-0.46, Math.min(0.46, 0.5 * (eU - eD) / denomY)) : 0;
        gx = (bestDx + subX) / ANA_W;
        gy = (bestDy + subY) / ANA_H;
        if (Math.hypot(gx, gy) < 0.00050) {
          gx = 0;
          gy = 0;
        } else {
          const errGain = Math.max(0, Math.min(1, 1 - eC / Math.max(0.014, zeroM.err * 0.70)));
          const inlierScore = Math.max(0, Math.min(1, (bestInlier - 0.55) / 0.35));
          gconf = Math.max(0, Math.min(1, errGain * 0.65 + inlierScore * 0.35));
        }
      }

      // 4. Радиальный зум (наезд/отъезд камеры — частый приём в аниме)
      if (zeroM.err > 0.008 && bestRawErr > 0.0045) {
        const refDx = hasPan ? (bestDx + subX) : 0;
        const refDy = hasPan ? (bestDy + subY) : 0;
        const baseZ = zoomMetrics(prev, cur, refDx, refDy, 0, 2);
        const scales = [-0.024, -0.015, -0.008, -0.004, 0.004, 0.008, 0.015, 0.024];
        let bestS = 0;
        let bestZErr = baseZ.err;
        let bestZInl = baseZ.inlier;
        for (let i = 0; i < scales.length; i++) {
          const sc = scales[i];
          const zm = zoomMetrics(prev, cur, refDx, refDy, sc, 2);
          const pen = zm.err + Math.abs(sc) * 0.06;
          if (pen < bestZErr) {
            bestZErr = pen;
            bestS = sc;
            bestZInl = zm.inlier;
          }
        }
        if (bestS !== 0 && bestZErr < baseZ.err * 0.76 && bestZErr < 0.042 && bestZInl >= 0.68) {
          const step = Math.abs(bestS) >= 0.012 ? 0.004 : 0.002;
          const zC = zoomMetrics(prev, cur, refDx, refDy, bestS, 1);
          const zL = zoomMetrics(prev, cur, refDx, refDy, bestS - step, 1);
          const zR = zoomMetrics(prev, cur, refDx, refDy, bestS + step, 1);
          const denomZ = zL.err + zR.err - 2 * zC.err;
          const subZ = denomZ > 0.0008 ? Math.max(-0.45, Math.min(0.45, 0.5 * (zL.err - zR.err) / denomZ)) * step : 0;
          gscale = bestS + subZ;
          bestRawErr = zC.err;
          bestInlier = Math.max(bestInlier, zC.inlier);
          const errGain = Math.max(0, Math.min(1, 1 - zC.err / Math.max(0.014, zeroM.err * 0.72)));
          const inlierScore = Math.max(0, Math.min(1, (zC.inlier - 0.55) / 0.35));
          gconf = Math.max(gconf, Math.max(0, Math.min(1, errGain * 0.65 + inlierScore * 0.35)));
        }
      }

      // Сохраняем текущий кадр как предыдущий (обмен буферов без выделения памяти)
      const tmp = lumaBufA;
      lumaBufA = lumaBufB;
      lumaBufB = tmp;

      // Склейка сцены или резкая вспышка яркости
      const flashJump = Math.abs(meanCur - meanPrev) > 0.125;
      const limit = smoothness === 'sharp' ? 0.098 : smoothness === 'smooth' ? 0.145 : 0.118;
      const cut = flashJump
        || (gconf < 0.50 && (mad > limit || (changedFrac > 0.52 && mad > limit * 0.54) || (bestInlier < 0.34 && mad > 0.058)));

      if (cut) {
        prevGlobalX = 0;
        prevGlobalY = 0;
        prevGlobalScale = 0;
        prevRigidMode = 2;
        return { cut: true, duplicate: false, gx: 0, gy: 0, gscale: 0, gconf: 0, rigid: 2 };
      }

      // Выбор оптимального жёсткого конвейера:
      // 1 = Pure Rigid Global Pan/Zoom (камера ровно едет/зумит — обходим локальный поток, 0% «желе»);
      // 2 = Pure Static Shot (движутся только мелкие губы/глаза <1.8% кадра — 0% «желе» на лицах);
      // 0 = Hybrid Rigid-Blocks (независимые жёсткие слои + аффинный глобальный якорь).
      const panInlierMin = smoothness === 'sharp' ? 0.74 : smoothness === 'smooth' ? 0.85 : 0.78;
      let rigid = 0;
      if (gconf >= 0.68 && bestInlier >= panInlierMin) {
        rigid = 1;
      } else if (gconf < 0.30 && changedFrac < 0.018 && mad < 0.0075) {
        rigid = 2;
      }

      // Лёгкое временное сглаживание скорости камеры на непрерывном панорамировании (убирает микро-джиттер 24 к/с)
      if (rigid === 1 && prevRigidMode === 1) {
        const sameDir = (gx * prevGlobalX + gy * prevGlobalY) >= 0;
        const diffSpeed = Math.hypot(gx - prevGlobalX, gy - prevGlobalY);
        const baseSpeed = Math.max(0.002, Math.hypot(gx, gy));
        if (sameDir && diffSpeed < baseSpeed * 0.38) {
          gx = gx * 0.76 + prevGlobalX * 0.24;
          gy = gy * 0.76 + prevGlobalY * 0.24;
        }
        if (gscale * prevGlobalScale > 0 && Math.abs(gscale - prevGlobalScale) < Math.max(0.003, Math.abs(gscale) * 0.4)) {
          gscale = gscale * 0.76 + prevGlobalScale * 0.24;
        }
      }
      prevGlobalX = gx;
      prevGlobalY = gy;
      prevGlobalScale = gscale;
      prevRigidMode = rigid;

      return { cut: false, duplicate: false, gx, gy, gscale, gconf, rigid };
    } catch {
      return { cut: false, duplicate: false, gx: 0, gy: 0, gscale: 0, gconf: 0, rigid: 2 };
    }
  }

  function maxShiftForMode() {
    return smoothness === 'smooth' ? 0.044 : smoothness === 'sharp' ? 0.032 : 0.038;
  }

  function downsampleStep(srcTex, dstFbo, dstW, dstH, srcW, srcH) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, dstW, dstH);
    gl.useProgram(progDown);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(uDown.tex, 0);
    gl.uniform2f(uDown.step, 1 / Math.max(1, srcW), 1 / Math.max(1, srcH));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function buildPyramid(fullTex, pyrTexs, pyrFbos, srcW, srcH) {
    downsampleStep(fullTex, pyrFbos[0], pyrW[0], pyrH[0], srcW, srcH);
    downsampleStep(pyrTexs[0], pyrFbos[1], pyrW[1], pyrH[1], pyrW[0], pyrH[0]);
    downsampleStep(pyrTexs[1], pyrFbos[2], pyrW[2], pyrH[2], pyrW[1], pyrH[1]);
  }

  function runMedianPass(srcFlowTex, dstFbo, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(progMedian);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcFlowTex);
    gl.uniform1i(uMedian.flow, 0);
    gl.uniform2f(uMedian.texel, 1 / Math.max(1, w), 1 / Math.max(1, h));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function runLevelStep(srcPyrTex, dstPyrTex, prevFlowTex, dstFbo, dstW, dstH, prevW, prevH, maxShift, gx, gy, gconf) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, dstW, dstH);
    gl.useProgram(progLevel);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcPyrTex);
    gl.uniform1i(uLevel.src, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, dstPyrTex);
    gl.uniform1i(uLevel.dst, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, prevFlowTex);
    gl.uniform1i(uLevel.prevFlow, 2);
    gl.uniform2f(uLevel.texel, 1 / Math.max(1, dstW), 1 / Math.max(1, dstH));
    gl.uniform2f(uLevel.prevFlowTexel, 1 / Math.max(1, prevW), 1 / Math.max(1, prevH));
    gl.uniform1f(uLevel.maxShift, maxShift);
    gl.uniform2f(uLevel.globalFlow, gx, gy);
    gl.uniform1f(uLevel.globalConf, gconf);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function runDirectionalFlow(srcPyr, dstPyr, outFlowTexs, outFlowFbos, maxShift, gx, gy, gconf) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, outFlowFbos[2]);
    gl.viewport(0, 0, pyrW[2], pyrH[2]);
    gl.useProgram(progCoarse);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcPyr[2]);
    gl.uniform1i(uCoarse.src, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, dstPyr[2]);
    gl.uniform1i(uCoarse.dst, 1);
    gl.uniform2f(uCoarse.texel, 1 / Math.max(1, pyrW[2]), 1 / Math.max(1, pyrH[2]));
    gl.uniform1f(uCoarse.maxShift, maxShift);
    gl.uniform2f(uCoarse.globalFlow, gx, gy);
    gl.uniform1f(uCoarse.globalConf, gconf);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    runLevelStep(srcPyr[1], dstPyr[1], outFlowTexs[2], outFlowFbos[1], pyrW[1], pyrH[1], pyrW[2], pyrH[2], maxShift, gx, gy, gconf);
    runMedianPass(outFlowTexs[1], fboMedL1, pyrW[1], pyrH[1]);
    runLevelStep(srcPyr[0], dstPyr[0], texMedL1, outFlowFbos[0], pyrW[0], pyrH[0], pyrW[1], pyrH[1], maxShift, gx, gy, gconf);
  }

  function computeFlow(srcW, srcH) {
    ensureTargets(srcW, srcH);
    const prevPyr = currSlot === 0 ? pyrB : pyrA;
    const currPyr = currSlot === 0 ? pyrA : pyrB;
    const maxShift = maxShiftForMode();

    // 1. Иерархический блочно-жёсткий двунаправленный поток с глобальным якорем камеры
    runDirectionalFlow(prevPyr, currPyr, flowFwd, fboFlowFwd, maxShift, globalFlowX, globalFlowY, globalFlowConf);
    runDirectionalFlow(currPyr, prevPyr, flowBwd, fboFlowBwd, maxShift, -globalFlowX, -globalFlowY, globalFlowConf);

    // 2. Медианная очистка на L0
    runMedianPass(flowFwd[0], fboMedFwd, pyrW[0], pyrH[0]);
    runMedianPass(flowBwd[0], fboMedBwd, pyrW[0], pyrH[0]);

    // 3. Строгая Forward-Backward верификация + Shear Guard
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlowFinal);
    gl.viewport(0, 0, pyrW[0], pyrH[0]);
    gl.useProgram(progFinal);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texMedFwd);
    gl.uniform1i(uFinal.flowFwd, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texMedBwd);
    gl.uniform1i(uFinal.flowBwd, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, prevPyr[0]);
    gl.uniform1i(uFinal.prev, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, currPyr[0]);
    gl.uniform1i(uFinal.curr, 3);
    gl.uniform2f(uFinal.texel, 1 / Math.max(1, pyrW[0]), 1 / Math.max(1, pyrH[0]));
    gl.uniform1f(uFinal.maxShift, maxShift);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 4. Halo Guard v6 (морфологическая эрозия вокруг границ жёстких объектов)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboFlowGuarded);
    gl.viewport(0, 0, pyrW[0], pyrH[0]);
    gl.useProgram(progGuard);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texFlowFinal);
    gl.uniform1i(uGuard.flow, 0);
    gl.uniform2f(uGuard.texel, 1 / Math.max(1, pyrW[0]), 1 / Math.max(1, pyrH[0]));
    gl.uniform1f(uGuard.maxShift, maxShift);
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
    gl.bindTexture(gl.TEXTURE_2D, texFlowGuarded);
    gl.uniform1i(uInterp.flow, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, hasOrigTex ? texOrig : currTex);
    gl.uniform1i(uInterp.orig, 3);
    gl.uniform2f(uInterp.outTexel, 1 / Math.max(1, canvas.width), 1 / Math.max(1, canvas.height));
    gl.uniform2f(uInterp.flowTexel, 1 / Math.max(1, pyrW[0] || 1), 1 / Math.max(1, pyrH[0] || 1));
    gl.uniform2f(uInterp.globalFlow, globalFlowX, globalFlowY);
    gl.uniform1f(uInterp.globalScale, globalScale);
    gl.uniform1f(uInterp.globalConf, globalFlowConf);
    gl.uniform1f(uInterp.alpha, alpha);
    gl.uniform1f(uInterp.maxShift, maxShift);
    gl.uniform1f(uInterp.split, split);
    gl.uniform1f(uInterp.useOrigSplit, hasOrigTex ? 1.0 : 0.0);
    gl.uniform1f(uInterp.sceneCut, isSceneCut ? 1.0 : 0.0);
    gl.uniform1i(uInterp.smoothMode, smIdx);
    gl.uniform1i(uInterp.rigidMode, rigidMode);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const dt = performance.now() - t0;

    if (canvas.hidden && !holdOriginal) canvas.hidden = false;
    trackLoad(dt);
  }

  function trackLoad(dt) {
    msSamples.push(dt);
    if (msSamples.length > 30) msSamples.shift();
    if (msSamples.length < 8) return;
    lastMs = medianInPlace(msSamples);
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

    if (mediaTime != null && lastMediaTime && mediaTime > lastMediaTime) {
      const dt = mediaTime - lastMediaTime;
      if (dt > 0.008 && dt < 0.25) {
        const inst = 1 / dt;
        if (inst >= 10 && inst <= 65) srcFps = srcFps * 0.88 + inst * 0.12;
      }
    }
    if (mediaTime != null) lastMediaTime = mediaTime;

    const baseMs = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
    const analysis = analyzeVideoFrame();
    if (analysis.duplicate && framesCount >= 2) {
      dupStreak = Math.min(4, dupStreak + 1);
      // Реконструкция 2s/3s/4s аниме-каденса: плавно продлеваем окно интерполяции, чтобы кадр не «залипал»
      if (!isSceneCut) {
        const targetSpan = baseMs * Math.min(4, dupStreak + 1.15);
        activeSpanMs = Math.max(activeSpanMs, targetSpan);
      }
      if (split > 0 && sourceEl !== video) {
        try {
          uploadOrigTex(video);
          hasOrigTex = true;
        } catch { /* ignore */ }
      }
      return;
    }

    globalFlowX = analysis.gx || 0;
    globalFlowY = analysis.gy || 0;
    globalScale = analysis.gscale || 0;
    globalFlowConf = analysis.gconf || 0;
    rigidMode = analysis.rigid ?? 0;

    const nowTs = performance.now();
    if (lastArrivalTs && !analysis.cut) {
      const realGap = nowTs - lastArrivalTs;
      if (realGap >= baseMs * 0.55 && realGap <= baseMs * 4.4) {
        recentSpans.push(realGap);
        if (recentSpans.length > 5) recentSpans.shift();
        const medGap = medianInPlace(recentSpans);
        // На чистых 24fps-панорамах (dupStreak === 0) быстро фиксируемся на 1× каденсе без задержки
        if (dupStreak === 0 && realGap < baseMs * 1.35) {
          cadenceMs = cadenceMs * 0.55 + realGap * 0.45;
          activeSpanMs = Math.max(baseMs * 0.92, Math.min(cadenceMs, baseMs * 1.35));
        } else {
          cadenceMs = cadenceMs * 0.62 + medGap * 0.38;
          activeSpanMs = Math.max(baseMs * 0.92, Math.min(cadenceMs, baseMs * 4.1));
        }
      }
    } else {
      recentSpans = [];
      cadenceMs = baseMs;
      activeSpanMs = baseMs;
    }
    dupStreak = 0;

    isSceneCut = analysis.cut;
    currSlot = 1 - currSlot;
    const targetPyrTexs = currSlot === 0 ? pyrA : pyrB;
    const targetPyrFbos = currSlot === 0 ? fboPyrA : fboPyrB;
    try {
      ensureTargets(sw, sh);
      if (sw !== texABW || sh !== texABH) {
        if (texABW) { gl.deleteTexture(texA); gl.deleteTexture(texB); texA = makeTex(gl); texB = makeTex(gl); }
        gl.bindTexture(gl.TEXTURE_2D, texA); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, sw, sh);
        gl.bindTexture(gl.TEXTURE_2D, texB); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, sw, sh);
        texABW = sw; texABH = sh;
      }
      const targetTex = currSlot === 0 ? texA : texB;
      gl.bindTexture(gl.TEXTURE_2D, targetTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
      // Всегда обновляем пирамиду (лёгкий проход), чтобы следующий гибридный кадр имел актуальный prevPyr
      buildPyramid(targetTex, targetPyrTexs, targetPyrFbos, sw, sh);

      if (split > 0 && sourceEl !== video) {
        uploadOrigTex(video, sw, sh);
        hasOrigTex = true;
      } else {
        hasOrigTex = false;
      }
    } catch {
      return;
    }
    framesCount++;
    lastArrivalTs = nowTs;

    // Пропускаем все 10+ проходов локального потока при чистом панорамировании (rigidMode === 1) и статике (rigidMode === 2)!
    if (framesCount >= 2 && !isSceneCut && rigidMode === 0) {
      computeFlow(sw, sh);
    }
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
    if (video.paused || video.ended) return; // на паузе rAF полностью спит (0% нагрузки на мобильный GPU и батарею)
    rafId = requestAnimationFrame(onRaf);

    if (lastRafTs) {
      const dt = now - lastRafTs;
      if (dt >= 3.5 && dt <= 40) {
        hzSamples.push(1000 / dt);
        if (hzSamples.length > 24) hzSamples.shift();
        if (hzSamples.length >= 6) {
          displayHz = Math.max(30, Math.min(240, medianInPlace(hzSamples)));
        }
      }
    }
    lastRafTs = now;

    if (video.readyState < 2 || holdOriginal || framesCount < 2) return;

    const out = targetFps();
    if (!out) { hide(); return; }

    const minInterval = (1000 / out) - 1.4;
    if (lastDrawTs && now - lastDrawTs < minInterval) return;

    const baseInterval = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
    const effInterval = Math.max(baseInterval * 0.9, Math.min(activeSpanMs || cadenceMs, baseInterval * 4.1));
    const elapsed = Math.max(0, now - lastArrivalTs);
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
    hasPrevLuma = false;
    globalFlowX = 0;
    globalFlowY = 0;
    globalScale = 0;
    globalFlowConf = 0;
    prevGlobalX = 0;
    prevGlobalY = 0;
    prevGlobalScale = 0;
    prevRigidMode = 2;
    rigidMode = 2;
    isSceneCut = false;
    hasOrigTex = false;
    lastMediaTime = 0;
    lastPresentedFrames = 0;
    lastArrivalTs = 0;
    dupStreak = 0;
    recentSpans = [];
    cadenceMs = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
    activeSpanMs = cadenceMs;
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

  let roRaf = 0;
  const onGeoEvent = () => {
    if (roRaf || destroyed) return;
    roRaf = requestAnimationFrame(() => {
      roRaf = 0;
      if (destroyed) return;
      updateStageSize();
      if (mode !== 'off' && framesCount >= 2 && !holdOriginal) drawInterpolated(video.paused ? 1.0 : 0.5);
    });
  };
  const ro = new ResizeObserver(onGeoEvent);
  ro.observe(stage);
  window.addEventListener('resize', onGeoEvent, { passive: true });
  window.addEventListener('orientationchange', onGeoEvent, { passive: true });
  window.addEventListener('viewport-orientation-changed', onGeoEvent);
  video.addEventListener('resize', onGeoEvent);
  updateStageSize();

  const onResetEvent = () => resetBuffers();
  const RESET_EVENTS = ['seeking', 'seeked', 'emptied', 'loadedmetadata'];
  for (const ev of RESET_EVENTS) video.addEventListener(ev, onResetEvent);
  const onPause = () => { if (mode !== 'off' && framesCount >= 2 && !holdOriginal) drawInterpolated(1.0); };
  const onPlay = () => { if (mode !== 'off' && !destroyed && !rafId) { lastRafTs = 0; rafId = requestAnimationFrame(onRaf); } };
  video.addEventListener('pause', onPause);
  video.addEventListener('play', onPlay);
  video.addEventListener('playing', onPlay);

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
      if (v === split && (!v || hasOrigTex)) return;
      split = v;
      if (v > 0 && gl && isExternalDriven() && video.readyState >= 2) {
        try {
          uploadOrigTex(video);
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
    relayout(opts) {
      if (opts && typeof opts.dar === 'number') cachedDar = opts.dar;
      updateStageSize();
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
      window.removeEventListener('resize', onGeoEvent);
      window.removeEventListener('orientationchange', onGeoEvent);
      window.removeEventListener('viewport-orientation-changed', onGeoEvent);
      video.removeEventListener('resize', onGeoEvent);
      for (const ev of RESET_EVENTS) video.removeEventListener(ev, onResetEvent);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('playing', onPlay);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      releaseGlObjects();
      gl = null;
      canvas.remove();
    },
  };
}
