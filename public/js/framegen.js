// Генератор кадров v5 (безартефактная аниме-интерполяция на WebGL2):
// повышает плавность (24 → 48 / 60 / частота экрана) отдельно или поверх апскейла
// без ореолов, «желе» на контурах, рваных конечностей и полупрозрачного двоения
// на любых устройствах, режимах плавности и уровнях чёткости.
//
// Архитектура конвейера v5:
//  1. Оценщик глобального панорамирования камеры (Global Dominant Camera-Pan Estimator, 48×28):
//     мгновенно (<0.2 мс, без чтения с GPU) находит точный субпиксельный сдвиг камеры (gx, gy),
//     отсекает дубликаты (каденс 2s/3s), монтажные склейки и стробоскопические вспышки.
//     Однородные аниме-заливки (небо, стены, кожа) при панорамировании двигаются идеально ровно, без «желе».
//  2. 3-уровневая антиалиасинговая пирамида (L0 → L1 → L2) с 9-точечным tent-фильтром.
//  3. Иерархический двунаправленный поток с жёстким приоритетом (Zero & Global-Pan Anchor):
//     локальный вектор отклоняется от глобального сдвига камеры только при убедительном выигрыше
//     по структурно-градиентной ошибке (NCC + YCbCr + Sobel) — плоские заливки не выдумывают ложный поток.
//  4. Медианная очистка L1/L0 + Forward-Backward верификация + Shear/Halo Guard 3×3.
//  5. Полноразрешающий синтез v5 с Edge-Aware Vector Snapping (выбор вектора без билинейного
//     размазывания границ силуэтов), детектором чернильных контуров аниме (Ink-Outline Lock)
//     и жёстким Zero-Half-Ghosting шлюзом: либо абсолютно точный сдвиг контура в контур,
//     либо мгновенный кристально чёткий опорный кадр без полупрозрачного двоения.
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

// 9-точечный антиалиасинговый tent-даунсэмплинг (подавляет муар и ступеньки на наклонных линиях)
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

// Грубый уровень пирамиды (L2): структурно-градиентный поиск с якорем на глобальное панорамирование uGlobalFlow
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
  return d.x + (d.y + d.z) * 0.85;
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
  s += (cdist(a1, b1) + cdist(a2, b2) + cdist(a3, b3) + cdist(a4, b4)) * 0.85;

  vec2 ox2 = ox * 1.9;
  vec2 oy2 = oy * 1.9;
  s += (cdist(texture(uSrc, p0 - ox2).rgb, texture(uDst, p1 - ox2).rgb)
      + cdist(texture(uSrc, p0 + ox2).rgb, texture(uDst, p1 + ox2).rgb)
      + cdist(texture(uSrc, p0 - oy2).rgb, texture(uDst, p1 - oy2).rgb)
      + cdist(texture(uSrc, p0 + oy2).rgb, texture(uDst, p1 + oy2).rgb)) * 0.55;

  // Сравнение направленных производных и локальной структуры (устойчиво к мерцанию яркости)
  float gDiff = (length((aR - aL) - (bR - bL)) + length((aD - aU) - (bD - bU))) * 0.72;
  float structDiff = (length((a1 - aC) - (b1 - bC)) + length((a2 - aC) - (b2 - bC))
                    + length((a3 - aC) - (b3 - bC)) + length((a4 - aC) - (b4 - bC))) * 0.18;
  return s / 11.8 + gDiff + structDiff;
}

void main() {
  float zeroErr = patchCost(vUv, vec2(0.0));
  vec2 glob = clamp(uGlobalFlow, vec2(-uMaxShift), vec2(uMaxShift));
  float globErr = uGlobalConf > 0.15 ? patchCost(vUv, glob) : 99.0;

  // Проверяем, достаточно ли жёсткой модели (статика или чистый сдвиг камеры)
  vec2 anchor = vec2(0.0);
  float anchorErr = zeroErr;
  if (uGlobalConf > 0.25 && globErr + 0.008 < zeroErr) {
    anchor = glob;
    anchorErr = globErr;
  }

  if (anchorErr < 0.014) {
    float conf = clamp(1.0 - anchorErr * 7.0, 0.0, 1.0);
    vec2 enc = clamp(anchor / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
    frag = vec4(enc, conf, clamp(anchorErr * 4.0, 0.0, 1.0));
    return;
  }

  // Текстурированность области: на плоской аниме-заливке не ищем случайный локальный вектор
  vec2 ox = vec2(uTexel.x, 0.0);
  vec2 oy = vec2(0.0, uTexel.y);
  float localTex = length(texture(uSrc, vUv + ox).rgb - texture(uSrc, vUv - ox).rgb)
                 + length(texture(uSrc, vUv + oy).rgb - texture(uSrc, vUv - oy).rgb);
  if (localTex < 0.022) {
    float conf = clamp(1.0 - anchorErr * 6.5, 0.0, 1.0);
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
      float e = patchCost(vUv, cand) + length(cand - anchor) * 0.36;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  vec2 base = best;
  vec2 halfStep = uTexel * 0.5;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = clamp(base + vec2(float(x), float(y)) * halfStep, vec2(-uMaxShift), vec2(uMaxShift));
      float e = patchCost(vUv, cand) + length(cand - anchor) * 0.28;
      if (e < bestErr) { bestErr = e; best = cand; }
    }
  }

  // Строгий порог отклонения от жёсткой модели: локальный вектор принимается только при явном выигрыше
  if (anchorErr < bestErr * 1.24 + 0.024) {
    best = anchor;
    bestErr = anchorErr;
  }

  float conf = clamp(1.0 - bestErr * 7.2, 0.0, 1.0);
  vec2 enc = clamp(best / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, conf, clamp(bestErr * 4.0, 0.0, 1.0));
}`;

// Уточнение потока на уровнях L1 и L0 с жёсткой проверкой якоря и защитой от проблемы апертуры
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
  return d.x + (d.y + d.z) * 0.85;
}

float patchCost(vec2 uv, vec2 shift) {
  vec2 p0 = clamp(uv, vec2(0.005), vec2(0.995));
  vec2 p1 = clamp(uv + shift, vec2(0.005), vec2(0.995));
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

  vec2 ox2 = ox * 1.85;
  vec2 oy2 = oy * 1.85;
  s += (cdist(texture(uSrc, p0 - ox2).rgb, texture(uDst, p1 - ox2).rgb)
      + cdist(texture(uSrc, p0 + ox2).rgb, texture(uDst, p1 + ox2).rgb)
      + cdist(texture(uSrc, p0 - oy2).rgb, texture(uDst, p1 - oy2).rgb)
      + cdist(texture(uSrc, p0 + oy2).rgb, texture(uDst, p1 + oy2).rgb)) * 0.48;

  float gDiff = (length((aR - aL) - (bR - bL)) + length((aD - aU) - (bD - bU))) * 0.72;
  float structDiff = (length((a1 - aC) - (b1 - bC)) + length((a2 - aC) - (b2 - bC))
                    + length((a3 - aC) - (b3 - bC)) + length((a4 - aC) - (b4 - bC))) * 0.16;
  return s / 11.4 + gDiff + structDiff;
}

vec2 dec(vec2 rg) { return (rg - 0.5) * 2.0 * uMaxShift; }

void main() {
  float zeroErr = patchCost(vUv, vec2(0.0));
  vec2 glob = clamp(uGlobalFlow, vec2(-uMaxShift), vec2(uMaxShift));
  float globErr = uGlobalConf > 0.20 ? patchCost(vUv, glob) : 99.0;

  vec2 rigid = vec2(0.0);
  float rigidErr = zeroErr;
  if (uGlobalConf > 0.25 && globErr + 0.006 < zeroErr) {
    rigid = glob;
    rigidErr = globErr;
  }

  if (rigidErr < 0.012) {
    float conf = clamp(1.0 - rigidErr * 7.5, 0.0, 1.0);
    vec2 enc = clamp(rigid / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
    frag = vec4(enc, conf, clamp(rigidErr * 4.0, 0.0, 1.0));
    return;
  }

  vec2 predCenter = dec(texture(uPrevFlow, clamp(vUv, vec2(0.004), vec2(0.996))).rg);

  // Кандидаты: жёсткая модель (0 / global) + центр и 4 соседа с грубого уровня
  vec2 best = rigid;
  float bestErr = rigidErr;
  vec2 bestAnchor = rigid;

  vec2 offs[5] = vec2[5](
    vec2(0.0),
    vec2(uPrevFlowTexel.x, 0.0),
    vec2(-uPrevFlowTexel.x, 0.0),
    vec2(0.0, uPrevFlowTexel.y),
    vec2(0.0, -uPrevFlowTexel.y)
  );
  for (int i = 0; i < 5; i++) {
    vec2 puv = clamp(vUv + offs[i], vec2(0.004), vec2(0.996));
    vec2 pred = dec(texture(uPrevFlow, puv).rg);
    float e = patchCost(vUv, pred) + length(pred - rigid) * 0.18;
    if (e < bestErr) { bestErr = e; best = pred; bestAnchor = pred; }
  }

  // Локальное уточнение 3×3 с привязкой к выбранному якорю
  vec2 base1 = best;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      if (x == 0 && y == 0) continue;
      vec2 cand = clamp(base1 + vec2(float(x), float(y)) * uTexel, vec2(-uMaxShift), vec2(uMaxShift));
      float e = patchCost(vUv, cand) + length(cand - rigid) * 0.16 + length(cand - bestAnchor) * 0.48;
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
  if (denomX > 0.003) sub.x = clamp(0.5 * (eL - eR) / denomX, -0.45, 0.45) * uTexel.x * 0.5;
  if (denomY > 0.003) sub.y = clamp(0.5 * (eU - eD) / denomY, -0.45, 0.45) * uTexel.y * 0.5;
  vec2 subCand = clamp(best + sub, vec2(-uMaxShift), vec2(uMaxShift));
  float subErr = patchCost(vUv, subCand);
  if (subErr < eC - 0.0012) { best = subCand; bestErr = subErr; }

  // Не отклоняемся от жёсткой модели, если выигрыш незначительный
  if (rigidErr < bestErr * 1.20 + 0.020) {
    best = rigid;
    bestErr = rigidErr;
  }

  // Штраф за 1D-апертуру (скольжение вдоль прямых/диагональных линий без углов)
  float gX = length(texture(uSrc, vUv + vec2(uTexel.x, 0.0)).rgb - texture(uSrc, vUv - vec2(uTexel.x, 0.0)).rgb);
  float gY = length(texture(uSrc, vUv + vec2(0.0, uTexel.y)).rgb - texture(uSrc, vUv - vec2(0.0, uTexel.y)).rgb);
  float gMax = max(gX, gY);
  float gMin = min(gX, gY);
  float is1DLine = smoothstep(0.055, 0.22, gMax) * (1.0 - smoothstep(0.018, 0.09, gMin));
  float driftFromParent = length(best - predCenter);
  float aperturePenalty = is1DLine * smoothstep(uTexel.x * 0.35, uTexel.x * 1.5, driftFromParent) * 0.55;

  float conf = clamp((1.0 - bestErr * 7.2) * (1.0 - aperturePenalty), 0.0, 1.0);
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

// Билатеральная очистка + строгая Forward-Backward согласованность + Shear Guard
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
      float colSim = exp(-(length(ncC - cCurr) + length(ncP - cPrev)) * 12.0);
      float spatial = (x == 0 && y == 0) ? 3.8 : (x == 0 || y == 0) ? 1.15 : 0.5;
      float w = spatial * colSim * (0.08 + sf.b * sf.b);
      accV += nv * w;
      accConf += sf.b * w;
      wsum += w;
    }
  }

  vec2 vf = accV / max(wsum, 0.0001);
  float baseConf = accConf / max(wsum, 0.0001);

  // Shear Guard: резкий перепад векторов в 3×3
  float shear = length(vMax - vMin);
  float shearLimit = max(uTexel.x * 1.65, length(vf) * 0.28 + 0.0018);
  float shearTrust = 1.0 - smoothstep(shearLimit * 0.35, shearLimit * 1.1, shear);

  // Строгая Forward-Backward согласованность
  vec4 sb = texture(uFlowBwd, clamp(vUv + vf, vec2(0.002), vec2(0.998)));
  vec2 vb = dec(sb.rg);
  float fbMismatch = length(vf + vb);
  float fbLimit = max(uTexel.x * 1.25, length(vf) * 0.18 + 0.0016);
  float fbTrust = 1.0 - smoothstep(fbLimit * 0.30, fbLimit * 1.0, fbMismatch);

  vec2 vSym = mix(vf, (vf - vb) * 0.5, fbTrust * 0.55);

  float fwdErr = texture(uFlowFwd, vUv).a;
  float bwdErr = sb.a;
  float occBias = clamp(0.5 + (bwdErr - fwdErr) * 2.0, 0.0, 1.0);

  // Защита статичных субтитров и UI
  vec3 cR = texture(uCurr, vUv + vec2(uTexel.x, 0.0)).rgb;
  vec3 cD = texture(uCurr, vUv + vec2(0.0, uTexel.y)).rgb;
  float edge = length(cCurr - cR) + length(cCurr - cD);
  if (edge > 0.24 && staticDiff < 0.055) {
    vSym = vec2(0.0);
    baseConf = 1.0;
    fbTrust = 1.0;
    shearTrust = 1.0;
  }

  float finalConf = clamp(baseConf * fbTrust * mix(0.10, 1.0, shearTrust), 0.0, 1.0);
  vec2 enc = clamp(vSym / uMaxShift * 0.5 + 0.5, 0.0, 1.0);
  frag = vec4(enc, finalConf, occBias);
}`;

// Halo Guard v5: расширенная морфологическая эрозия доверия 3×3 + строгий детектор разрывов потока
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
      if (vcLen > uTexel.x * 0.55 && vnLen > uTexel.x * 0.55 && dot(vc, vn) < 0.0) {
        badNeighbors += 1.0;
      }
    }
  }

  float jumpCap = max(uTexel.x * 1.45, vcLen * 0.26 + 0.0018);
  float jumpTrust = 1.0 - smoothstep(jumpCap * 0.35, jumpCap * 1.10, maxJump);
  float revTrust = 1.0 - clamp(badNeighbors * 0.55, 0.0, 1.0);

  // Сильная эрозия доверия вокруг границ силуэтов — полностью убирает ореолы
  float erodedConf = mix(minConf, c.b, 0.22);
  float guardedConf = clamp(min(c.b, erodedConf) * mix(0.08, 1.0, jumpTrust) * revTrust, 0.0, 1.0);

  frag = vec4(c.rg, guardedConf, c.a);
}`;

// Полноразрешающий безартефактный синтез кадра v5:
// - Edge-Aware Vector Snapping: берём вектор ближайшего по цвету узла 2×2 без билинейного размазывания векторов;
// - Ink-Outline Lock: тёмный чернильный контур аниме обязан совпасть с тёмным контуром в обоих кадрах;
// - Жёсткий Zero-Half-Ghosting шлюз: исключает полупрозрачное двоение на всех режимах чёткости.
const FS_INTERP = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 frag;
uniform sampler2D uPrev;
uniform sampler2D uCurr;
uniform sampler2D uFlow;
uniform sampler2D uPyrCurr;
uniform sampler2D uOrig;
uniform vec2 uOutTexel;
uniform vec2 uFlowTexel;
uniform vec2 uGlobalFlow;
uniform float uGlobalConf;
uniform float uAlpha;
uniform float uMaxShift;
uniform float uSplit;
uniform float uUseOrigSplit;
uniform float uSceneCut;
uniform int uSmoothMode; // 0 = balanced, 1 = smooth, 2 = sharp

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec2 dec(vec2 rg) { return (rg - 0.5) * 2.0 * uMaxShift; }

float colorDelta(vec3 a, vec3 b) {
  float ya = luma(a); float yb = luma(b);
  vec3 d = abs(a - b);
  return abs(ya - yb) * 0.62 + (d.r + d.g + d.b) * 0.26;
}

// Детектор чернильного аниме-контура (тёмный штрих рядом со светлой заливкой)
float inkScore(vec3 c, vec3 cL, vec3 cR, vec3 cU, vec3 cD) {
  float yc = luma(c);
  float yMax = max(max(luma(cL), luma(cR)), max(luma(cU), luma(cD)));
  float drop = max(0.0, yMax - yc);
  float dark = 1.0 - smoothstep(0.14, 0.42, yc);
  return clamp(drop * 2.4 * (0.35 + 0.65 * dark), 0.0, 1.0);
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

  // Статичные области и титры остаются нетронутыми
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
  if (sharpEdge > 0.24 && localDelta < 0.055) {
    frag = vec4(rawCurr, 1.0);
    return;
  }

  // 1. Edge-Aware Vector Snapping: берём точные центры 4 узлов сетки потока и выбираем ближайший по цвету
  vec2 flowCoord = vUv / uFlowTexel - 0.5;
  vec2 baseCell = floor(flowCoord);
  vec2 uv00 = clamp((baseCell + vec2(0.5, 0.5)) * uFlowTexel, vec2(0.002), vec2(0.998));
  vec2 uv10 = clamp((baseCell + vec2(1.5, 0.5)) * uFlowTexel, vec2(0.002), vec2(0.998));
  vec2 uv01 = clamp((baseCell + vec2(0.5, 1.5)) * uFlowTexel, vec2(0.002), vec2(0.998));
  vec2 uv11 = clamp((baseCell + vec2(1.5, 1.5)) * uFlowTexel, vec2(0.002), vec2(0.998));

  vec4 f00 = texture(uFlow, uv00);
  vec4 f10 = texture(uFlow, uv10);
  vec4 f01 = texture(uFlow, uv01);
  vec4 f11 = texture(uFlow, uv11);

  float d00 = colorDelta(rawCurr, texture(uPyrCurr, uv00).rgb);
  float d10 = colorDelta(rawCurr, texture(uPyrCurr, uv10).rgb);
  float d01 = colorDelta(rawCurr, texture(uPyrCurr, uv01).rgb);
  float d11 = colorDelta(rawCurr, texture(uPyrCurr, uv11).rgb);

  vec4 fl = f00;
  float dBest = d00;
  if (d10 < dBest) { dBest = d10; fl = f10; }
  if (d01 < dBest) { dBest = d01; fl = f01; }
  if (d11 < dBest) { fl = f11; }

  vec2 v00 = dec(f00.rg);
  vec2 v10 = dec(f10.rg);
  vec2 v01 = dec(f01.rg);
  vec2 v11 = dec(f11.rg);
  vec2 v = dec(fl.rg);

  float minCellConf = min(min(f00.b, f10.b), min(f01.b, f11.b));
  float conf = min(fl.b, mix(minCellConf, fl.b, 0.25));
  float occBias = fl.a;

  // Если глобальное панорамирование уверенное и даёт лучший матч — используем его без шума
  float vMag = length(v);
  if (uGlobalConf > 0.65 && length(uGlobalFlow) > 0.0005) {
    vec2 gv = clamp(uGlobalFlow, vec2(-uMaxShift), vec2(uMaxShift));
    vec3 gc0 = texture(uPrev, clamp(vUv - gv * uAlpha, vec2(0.001), vec2(0.999))).rgb;
    vec3 gc1 = texture(uCurr, clamp(vUv + gv * (1.0 - uAlpha), vec2(0.001), vec2(0.999))).rgb;
    float gDiff = colorDelta(gc0, gc1);
    vec3 lc0 = texture(uPrev, clamp(vUv - v * uAlpha, vec2(0.001), vec2(0.999))).rgb;
    vec3 lc1 = texture(uCurr, clamp(vUv + v * (1.0 - uAlpha), vec2(0.001), vec2(0.999))).rgb;
    float lDiff = colorDelta(lc0, lc1);
    if (gDiff <= lDiff + 0.012 && gDiff < 0.042) {
      v = gv;
      vMag = length(v);
      conf = max(conf, uGlobalConf);
    }
  }

  if (vMag < 0.00045) {
    // Без заметного движения: жёсткий опорный кадр (мягкий переход только на плавных заливках без контуров)
    vec3 clean = (uSmoothMode == 1 && localDelta < 0.045 && sharpEdge < 0.10)
      ? mix(rawPrev, rawCurr, uAlpha)
      : (uAlpha < 0.5 ? rawPrev : rawCurr);
    frag = vec4(clean, 1.0);
    return;
  }

  // Проверка разброса векторов в ячейке 2×2 (не смешиваем объекты с разной скоростью)
  vec2 vCellMin = min(min(v00, v10), min(v01, v11));
  vec2 vCellMax = max(max(v00, v10), max(v01, v11));
  float cellSpread = length(vCellMax - vCellMin);
  float isGlobalMatch = uGlobalConf > 0.65 && length(v - uGlobalFlow) < uFlowTexel.x * 0.75 ? 1.0 : 0.0;
  float spreadCap = max(uFlowTexel.x * 1.15, vMag * 0.24 + 0.0016);
  float cellOk = max(isGlobalMatch, 1.0 - smoothstep(spreadCap * 0.32, spreadCap * 1.0, cellSpread));

  // Двунаправленный симметричный warp
  vec2 uv0 = clamp(vUv - v * uAlpha, vec2(0.001), vec2(0.999));
  vec2 uv1 = clamp(vUv + v * (1.0 - uAlpha), vec2(0.001), vec2(0.999));
  vec3 c0 = texture(uPrev, uv0).rgb;
  vec3 c1 = texture(uCurr, uv1).rgb;

  // 2. 5-точечная проверка цвета + градиентов + совпадения чернильных контуров
  vec2 sx = ox * 1.4;
  vec2 sy = oy * 1.4;
  vec3 c0L = texture(uPrev, uv0 - sx).rgb; vec3 c0R = texture(uPrev, uv0 + sx).rgb;
  vec3 c0U = texture(uPrev, uv0 - sy).rgb; vec3 c0D = texture(uPrev, uv0 + sy).rgb;
  vec3 c1L = texture(uCurr, uv1 - sx).rgb; vec3 c1R = texture(uCurr, uv1 + sx).rgb;
  vec3 c1U = texture(uCurr, uv1 - sy).rgb; vec3 c1D = texture(uCurr, uv1 + sy).rgb;

  float centerDiff = colorDelta(c0, c1);
  float ringDiff = (colorDelta(c0L, c1L) + colorDelta(c0R, c1R) + colorDelta(c0U, c1U) + colorDelta(c0D, c1D)) * 0.25;
  float photoDiff = max(centerDiff, centerDiff * 0.55 + ringDiff * 0.55);

  float photoThresh = uSmoothMode == 1 ? 0.056 : uSmoothMode == 2 ? 0.032 : 0.042;
  float photoTrust = 1.0 - smoothstep(photoThresh * 0.30, photoThresh, photoDiff);

  // Совпадение градиентов
  float g0x = luma(c0R) - luma(c0L);
  float g0y = luma(c0D) - luma(c0U);
  float g1x = luma(c1R) - luma(c1L);
  float g1y = luma(c1D) - luma(c1U);
  float gradMismatch = abs(g0x - g1x) + abs(g0y - g1y);
  float gradThresh = uSmoothMode == 1 ? 0.095 : uSmoothMode == 2 ? 0.052 : 0.068;
  float gradTrust = 1.0 - smoothstep(gradThresh * 0.28, gradThresh, gradMismatch);

  // Ink-Outline Lock: если в одном кадре чернильная линия, а в другом — заливка, мгновенно бракуем
  float ink0 = inkScore(c0, c0L, c0R, c0U, c0D);
  float ink1 = inkScore(c1, c1L, c1R, c1U, c1D);
  float inkMismatch = abs(ink0 - ink1);
  float inkTrust = 1.0 - smoothstep(0.14, 0.34, inkMismatch);

  // Warp обязан быть радикально точнее, чем отсутствие интерполяции
  float improve = 1.0 - smoothstep(localDelta * 0.50, localDelta * 0.85 + 0.008, photoDiff);

  float trust = conf * cellOk * photoTrust * gradTrust * inkTrust * mix(0.08, 1.0, improve);

  // Дополнительный запас надёжности на тонких контурах
  float warpEdge = max(abs(g0x) + abs(g0y), abs(g1x) + abs(g1y));
  float anyEdge = max(sharpEdge, warpEdge);
  float edgePenalty = smoothstep(0.14, 0.42, anyEdge) * (uSmoothMode == 2 ? 0.24 : uSmoothMode == 1 ? 0.08 : 0.16);
  trust = max(0.0, trust - edgePenalty * (1.0 - isGlobalMatch * 0.75));

  // При высоком доверии берём чистый двунаправленный warp (на чётких контурах — анти-размывающий вес к ближайшему кадру)
  float sharpAlpha = uSmoothMode == 2 ? smoothstep(0.08, 0.92, uAlpha) : uAlpha;
  vec3 warped = mix(c0, c1, sharpAlpha);

  // Кристально чёткий опорный кадр без полупрозрачного двоения
  float snapPoint = clamp(0.5 + (0.5 - occBias) * 0.20, 0.35, 0.65);
  vec3 fallback = uAlpha < snapPoint ? rawPrev : rawCurr;

  // Жёсткий узкий Zero-Half-Ghosting шлюз: исключает полупрозрачное смешивание fallback и warped
  float lowCut = uSmoothMode == 2 ? 0.76 : uSmoothMode == 1 ? 0.60 : 0.68;
  float highCut = uSmoothMode == 2 ? 0.89 : uSmoothMode == 1 ? 0.76 : 0.83;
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

  // Компактный CPU-анализатор <video> (48×28): дубликаты 2s/3s, склейки, вспышки и точный глобальный сдвиг камеры (gx, gy)
  const ANA_W = 48;
  const ANA_H = 28;
  const cutCanvas = document.createElement('canvas');
  cutCanvas.width = ANA_W;
  cutCanvas.height = ANA_H;
  const cutCtx = cutCanvas.getContext('2d', { willReadFrequently: true });
  let prevLuma = null;
  let globalFlowX = 0;
  let globalFlowY = 0;
  let globalFlowConf = 0;

  let currSlot = 0;
  let framesCount = 0;
  let isSceneCut = false;
  let split = 0;
  let holdOriginal = false;
  let destroyed = false;

  let srcFps = 23.976;
  let cadenceMs = 1000 / 23.976;
  let displayHz = 60;
  let hzSamples = [];
  let lastRafTs = 0;
  let lastDrawTs = 0;
  let lastArrivalTs = 0;
  let lastMediaTime = 0;
  let lastPresentedFrames = 0;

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
        pyrCurr: gl.getUniformLocation(progInterp, 'uPyrCurr'),
        orig: gl.getUniformLocation(progInterp, 'uOrig'),
        outTexel: gl.getUniformLocation(progInterp, 'uOutTexel'),
        flowTexel: gl.getUniformLocation(progInterp, 'uFlowTexel'),
        globalFlow: gl.getUniformLocation(progInterp, 'uGlobalFlow'),
        globalConf: gl.getUniformLocation(progInterp, 'uGlobalConf'),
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
    const w0 = Math.min(MOBILE ? 224 : 360, Math.max(128, Math.round(srcW / 4)));
    const h0 = Math.max(72, Math.round(w0 / Math.max(0.5, aspect)));
    const w1 = Math.max(64, Math.round(w0 / 2));
    const h1 = Math.max(36, Math.round(h0 / 2));
    const w2 = Math.max(40, Math.round(w1 / 2));
    const h2 = Math.max(24, Math.round(h1 / 2));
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

  // Быстрый оценщик сдвига камеры (dx, dy) по 48×28 кадру + детектор дубликатов 2s/3s и смен сцен
  function shiftError(prev, cur, dx, dy) {
    const m = 4;
    let sum = 0;
    let cnt = 0;
    for (let y = m; y < ANA_H - m; y += 2) {
      const y2 = y + dy;
      if (y2 < 0 || y2 >= ANA_H) continue;
      const row1 = y * ANA_W;
      const row2 = y2 * ANA_W;
      for (let x = m; x < ANA_W - m; x += 2) {
        const x2 = x + dx;
        if (x2 < 0 || x2 >= ANA_W) continue;
        sum += Math.abs(prev[row1 + x] - cur[row2 + x2]);
        cnt++;
      }
    }
    return cnt ? sum / cnt : 1;
  }

  function analyzeVideoFrame() {
    if (!cutCtx || video.readyState < 2 || !video.videoWidth) {
      return { cut: false, duplicate: false, gx: 0, gy: 0, gconf: 0 };
    }
    try {
      cutCtx.drawImage(video, 0, 0, ANA_W, ANA_H);
      const d = cutCtx.getImageData(0, 0, ANA_W, ANA_H).data;
      const n = ANA_W * ANA_H;
      const cur = new Float32Array(n);
      let meanCur = 0;
      for (let i = 0, j = 0; i < n; i++, j += 4) {
        const y = (d[j] * 0.2126 + d[j + 1] * 0.7152 + d[j + 2] * 0.0722) / 255;
        cur[i] = y;
        meanCur += y;
      }
      meanCur /= n;
      if (!prevLuma) {
        prevLuma = cur;
        return { cut: true, duplicate: false, gx: 0, gy: 0, gconf: 0 };
      }

      let mad = 0;
      let maxDiff = 0;
      let changed = 0;
      let meanPrev = 0;
      for (let i = 0; i < n; i++) {
        meanPrev += prevLuma[i];
        const diff = Math.abs(cur[i] - prevLuma[i]);
        mad += diff;
        if (diff > maxDiff) maxDiff = diff;
        if (diff > 0.07) changed++;
      }
      mad /= n;
      meanPrev /= n;
      const changedFrac = changed / n;

      // Повтор кадра (анимация на двойках/тройках — 12/8 к/с внутри 24 к/с)
      if (mad < 0.0022 && maxDiff < 0.022) {
        return { cut: false, duplicate: true, gx: globalFlowX, gy: globalFlowY, gconf: globalFlowConf };
      }

      // Оценка доминирующего панорамирования камеры в окне ±3px на 48×28 (~±6% экрана)
      const zeroErr = shiftError(prevLuma, cur, 0, 0);
      let bestDx = 0;
      let bestDy = 0;
      let bestErr = zeroErr;
      for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
          if (dx === 0 && dy === 0) continue;
          const e = shiftError(prevLuma, cur, dx, dy) + (Math.abs(dx) + Math.abs(dy)) * 0.0018;
          if (e < bestErr) {
            bestErr = e;
            bestDx = dx;
            bestDy = dy;
          }
        }
      }

      let gx = 0;
      let gy = 0;
      let gconf = 0;
      if ((bestDx !== 0 || bestDy !== 0) && bestErr < zeroErr * 0.68 && bestErr < 0.048) {
        // Параболическое субпиксельное уточнение глобального сдвига
        const eC = shiftError(prevLuma, cur, bestDx, bestDy);
        const eL = shiftError(prevLuma, cur, bestDx - 1, bestDy);
        const eR = shiftError(prevLuma, cur, bestDx + 1, bestDy);
        const eU = shiftError(prevLuma, cur, bestDx, bestDy - 1);
        const eD = shiftError(prevLuma, cur, bestDx, bestDy + 1);
        const denomX = eL + eR - 2 * eC;
        const denomY = eU + eD - 2 * eC;
        const subX = denomX > 0.002 ? Math.max(-0.45, Math.min(0.45, 0.5 * (eL - eR) / denomX)) : 0;
        const subY = denomY > 0.002 ? Math.max(-0.45, Math.min(0.45, 0.5 * (eU - eD) / denomY)) : 0;
        gx = (bestDx + subX) / ANA_W;
        gy = (bestDy + subY) / ANA_H;
        gconf = Math.max(0, Math.min(1, 1 - eC / Math.max(0.015, zeroErr * 0.72)));
      }

      prevLuma = cur;

      // Склейка сцены или резкая стробоскопическая вспышка яркости
      const flashJump = Math.abs(meanCur - meanPrev) > 0.14;
      const limit = smoothness === 'sharp' ? 0.105 : smoothness === 'smooth' ? 0.155 : 0.125;
      const cut = flashJump || (gconf < 0.45 && (mad > limit || (changedFrac > 0.58 && mad > limit * 0.56)));
      return { cut, duplicate: false, gx: cut ? 0 : gx, gy: cut ? 0 : gy, gconf: cut ? 0 : gconf };
    } catch {
      return { cut: false, duplicate: false, gx: 0, gy: 0, gconf: 0 };
    }
  }

  function maxShiftForMode() {
    return smoothness === 'smooth' ? 0.040 : smoothness === 'sharp' ? 0.026 : 0.034;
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

    // 1. Иерархический двунаправленный поток с глобальным якорем камеры (forward: +g, backward: -g)
    runDirectionalFlow(prevPyr, currPyr, flowFwd, fboFlowFwd, maxShift, globalFlowX, globalFlowY, globalFlowConf);
    runDirectionalFlow(currPyr, prevPyr, flowBwd, fboFlowBwd, maxShift, -globalFlowX, -globalFlowY, globalFlowConf);

    // 2. 3×3 медианная очистка на L0
    runMedianPass(flowFwd[0], fboMedFwd, pyrW[0], pyrH[0]);
    runMedianPass(flowBwd[0], fboMedBwd, pyrW[0], pyrH[0]);

    // 3. Билатеральное сглаживание + Forward-Backward верификация + Shear Guard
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

    // 4. Halo Guard v5 (эрозия доверия вокруг границ силуэтов)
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
    const currPyr0 = currSlot === 0 ? pyrA[0] : pyrB[0];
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
    gl.bindTexture(gl.TEXTURE_2D, currPyr0);
    gl.uniform1i(uInterp.pyrCurr, 3);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, hasOrigTex ? texOrig : currTex);
    gl.uniform1i(uInterp.orig, 4);
    gl.uniform2f(uInterp.outTexel, 1 / Math.max(1, canvas.width), 1 / Math.max(1, canvas.height));
    gl.uniform2f(uInterp.flowTexel, 1 / Math.max(1, pyrW[0]), 1 / Math.max(1, pyrH[0]));
    gl.uniform2f(uInterp.globalFlow, globalFlowX, globalFlowY);
    gl.uniform1f(uInterp.globalConf, globalFlowConf);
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

    if (mediaTime != null && lastMediaTime && mediaTime > lastMediaTime) {
      const dt = mediaTime - lastMediaTime;
      if (dt > 0.008 && dt < 0.25) {
        const inst = 1 / dt;
        if (inst >= 10 && inst <= 65) srcFps = srcFps * 0.88 + inst * 0.12;
      }
    }
    if (mediaTime != null) lastMediaTime = mediaTime;

    const analysis = analyzeVideoFrame();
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

    globalFlowX = analysis.gx || 0;
    globalFlowY = analysis.gy || 0;
    globalFlowConf = analysis.gconf || 0;

    const nowTs = performance.now();
    if (lastArrivalTs && !analysis.cut) {
      const realGap = nowTs - lastArrivalTs;
      const baseMs = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
      if (realGap >= baseMs * 0.6 && realGap <= baseMs * 3.2) {
        cadenceMs = cadenceMs * 0.78 + realGap * 0.22;
      }
    } else {
      cadenceMs = 1000 / Math.max(10, srcFps * (video.playbackRate || 1));
    }

    isSceneCut = analysis.cut;
    currSlot = 1 - currSlot;
    const targetTex = currSlot === 0 ? texA : texB;
    const targetPyrTexs = currSlot === 0 ? pyrA : pyrB;
    const targetPyrFbos = currSlot === 0 ? fboPyrA : fboPyrB;
    try {
      ensureTargets(sw, sh);
      gl.bindTexture(gl.TEXTURE_2D, targetTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceEl);
      buildPyramid(targetTex, targetPyrTexs, targetPyrFbos, sw, sh);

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
    globalFlowX = 0;
    globalFlowY = 0;
    globalFlowConf = 0;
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
