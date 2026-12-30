// Улучшение картинки на телефоне (как «720p +» в Anixart): резкость контуров без увеличения разрешения — AMD FidelityFX
// CAS (MIT), один проход WebGL2 по кадру в его собственном размере; до экрана растягивает браузер. В Anixart то же
// делает фильтр Media3 (AnixAnime4KShaderProgram — лапласиан и нерезкая маска); CAS даёт ту же чёткость с меньшими
// ореолами и за 9 выборок (roadmap.md, пункт 11). Апскейл с нейросетями (upscale/) на телефоне не включается: тяжёлый.
// Холст — над <video> и с тем же object-fit (режим кадра и щипок работают). Кадры — по requestVideoFrameCallback:
// на паузе GPU не работает. Только для источника до 720p и когда кадр на экране не меньше источника (в мини-плеере
// резкость не нужна). Нет WebGL2, кадр нельзя прочитать или контекст потерян — холст прячется, видео как есть.
import { computeVideoBox, applyCanvasBox } from './video-geometry.js';

const VS = `#version 300 es
in vec2 p; out vec2 uv;
void main() { uv = p * 0.5 + 0.5; uv.y = 1.0 - uv.y; gl_Position = vec4(p, 0.0, 1.0); }`;
const FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc; uniform vec2 uTexel; uniform float uAmt;
in vec2 uv; out vec4 o;
vec3 T(vec2 q) { return texture(uSrc, q).rgb; }
void main() {
  vec2 d = uTexel;
  vec3 a = T(uv + vec2(-d.x, -d.y)), b = T(uv + vec2(0.0, -d.y)), c = T(uv + vec2(d.x, -d.y));
  vec3 dd = T(uv + vec2(-d.x, 0.0)), e = T(uv), f = T(uv + vec2(d.x, 0.0));
  vec3 g = T(uv + vec2(-d.x, d.y)), h = T(uv + vec2(0.0, d.y)), i = T(uv + vec2(d.x, d.y));
  vec3 mn = min(min(min(dd, e), min(f, b)), h); mn += min(mn, min(min(a, c), min(g, i)));
  vec3 mx = max(max(max(dd, e), max(f, b)), h); mx += max(mx, max(max(a, c), max(g, i)));
  vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, 1e-5), 0.0, 1.0));
  vec3 w = amp * (-1.0 / mix(8.0, 5.0, uAmt));
  o = vec4(clamp(((b + dd + f + h) * w + e) / (1.0 + 4.0 * w), 0.0, 1.0), 1.0);
}`;
// сила CAS по режиму (настройка PLAYER_SHARPEN)
export const SHARPEN_MODES = { off: 0, soft: 0.45, strong: 0.85 };
export const SHARPEN_LABEL = { off: 'Выкл', soft: 'Чётче', strong: 'Сильнее' };
const MAX_SOURCE_PX = 1280 * 960; // источник до 720p (и 4:3 — 1280×960): 1080p и так чёткий

export function createSharpen(video, { onFail } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = 'sharpen-canvas';
  canvas.hidden = true;
  let gl = null; let prog = null; let tex = null; let vbo = null; let uTexel = null; let uAmt = null;
  let amt = 0; let failed = false; let disposed = false; let frameReq = 0; let rafReq = 0;
  let texW = 0; let texH = 0; let cachedRectW = 0; let cachedRectH = 0; let cachedFit = '';
  let cachedDar = 0; let lastBoxKey = '';
  let lastMediaTime = -1; let lastPresented = -1;

  const getContainer = () => canvas.parentElement || video.parentElement || video;
  const updateRect = () => {
    const el = getContainer();
    const w = el?.clientWidth || 0;
    const h = el?.clientHeight || 0;
    if (w > 0 && h > 0) { cachedRectW = w; cachedRectH = h; }
    else {
      const r = video.getBoundingClientRect();
      cachedRectW = r.width; cachedRectH = r.height;
    }
    lastBoxKey = '';
  };
  const rectRo = typeof ResizeObserver === 'function' ? new ResizeObserver(updateRect) : null;
  if (rectRo) rectRo.observe(getContainer());

  function setupTex() {
    tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  }
  function init() {
    gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, premultipliedAlpha: false, powerPreference: 'low-power', desynchronized: true });
    if (!gl) throw new Error('нет WebGL2');
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const msg = gl.getShaderInfoLog(s) || 'шейдер';
        gl.deleteShader(s);
        throw new Error(msg);
      }
      return s;
    };
    prog = gl.createProgram();
    let vs = null; let fs = null;
    try {
      vs = sh(gl.VERTEX_SHADER, VS); fs = sh(gl.FRAGMENT_SHADER, FS);
      gl.attachShader(prog, vs); gl.attachShader(prog, fs);
      gl.bindAttribLocation(prog, 0, 'p'); gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'программа');
    } catch (e) {
      gl.deleteProgram(prog); prog = null;
      throw e;
    } finally {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
    }
    gl.useProgram(prog);
    gl.uniform1i(gl.getUniformLocation(prog, 'uSrc'), 0);
    uTexel = gl.getUniformLocation(prog, 'uTexel'); uAmt = gl.getUniformLocation(prog, 'uAmt');
    vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    setupTex();
  }
  const fail = (why) => {
    if (failed) return;
    failed = true; stop(); canvas.hidden = true;
    if (onFail) onFail(why);
  };
  const onCtxLost = (e) => {
    if (disposed) return;
    e.preventDefault();
    stop();
    canvas.hidden = true;
    gl = null; prog = null; tex = null; vbo = null; uTexel = null; uAmt = null; texW = 0; texH = 0;
  };
  const onCtxRestored = () => {
    if (disposed || failed || !amt) return;
    lastMediaTime = -1; lastPresented = -1; lastBoxKey = '';
    updateRect(); draw(); loop();
  };
  canvas.addEventListener('webglcontextlost', onCtxLost);
  canvas.addEventListener('webglcontextrestored', onCtxRestored);

  // нужно ли сейчас: режим включён, источник до 720p, кадр на экране не меньше источника
  function wanted() {
    if (!amt || failed || !video.videoWidth) return false;
    if (video.videoWidth * video.videoHeight > MAX_SOURCE_PX) return false;
    if (!cachedRectW || !cachedRectH) updateRect();
    const k = Math.min(cachedRectW / video.videoWidth, cachedRectH / video.videoHeight) * (window.devicePixelRatio || 1);
    return k >= 0.9;
  }
  function syncCanvasPlacement() {
    const el = getContainer();
    const fit = cachedFit || video.dataset?.fit || video.style.objectFit || 'contain';
    const box = computeVideoBox({
      stageW: el?.clientWidth || cachedRectW || 0,
      stageH: el?.clientHeight || cachedRectH || 0,
      videoW: video.videoWidth,
      videoH: video.videoHeight,
      dar: cachedDar,
      fit,
      dpr: window.devicePixelRatio || 1,
    });
    if (!box) return;
    const bk = `${Math.round(box.left)}:${Math.round(box.top)}:${Math.round(box.w)}:${Math.round(box.h)}:${fit}:${box.dar.toFixed(3)}`;
    if (bk !== lastBoxKey || cachedFit !== fit) {
      lastBoxKey = bk;
      cachedFit = fit;
      applyCanvasBox(canvas, box, fit);
    }
  }
  function draw() {
    if (!wanted() || video.readyState < 2) { canvas.hidden = true; return; }
    try {
      if (!gl) init();
      const w = video.videoWidth; const hgt = video.videoHeight;
      if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }
      gl.viewport(0, 0, canvas.width, canvas.height);
      if (w !== texW || hgt !== texH) {
        if (texW) { gl.deleteTexture(tex); setupTex(); }
        gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, hgt);
        texW = w; texH = hgt;
        gl.uniform2f(uTexel, 1 / w, 1 / hgt);
      }
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, video);
      gl.uniform1f(uAmt, amt);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      syncCanvasPlacement();
      if (canvas.hidden) canvas.hidden = false;
    } catch (e) { fail(String(e && e.message || e)); }
  }
  // каждый новый кадр видео; нет requestVideoFrameCallback — по кадрам экрана, пока играет
  function loop(_now, meta) {
    if (!amt || failed) return;
    if (meta && meta.presentedFrames != null) {
      if (meta.presentedFrames === lastPresented && meta.mediaTime === lastMediaTime) {
        if (video.requestVideoFrameCallback) frameReq = video.requestVideoFrameCallback(loop);
        return;
      }
      lastPresented = meta.presentedFrames;
      lastMediaTime = meta.mediaTime;
      draw();
    } else {
      const ct = video.currentTime;
      if (ct !== lastMediaTime) { lastMediaTime = ct; draw(); }
      if (video.paused || video.ended) { rafReq = 0; return; }
    }
    if (!amt || failed) return;
    if (video.requestVideoFrameCallback) frameReq = video.requestVideoFrameCallback(loop);
    else rafReq = requestAnimationFrame(loop);
  }
  function stop() {
    if (frameReq && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(frameReq);
    if (rafReq) cancelAnimationFrame(rafReq);
    frameReq = 0; rafReq = 0;
  }
  const onStaticDraw = () => { if (amt && !failed) { updateRect(); draw(); } };
  const onPlayResume = () => { if (amt && !failed && !frameReq && !rafReq) loop(); };
  video.addEventListener('seeked', onStaticDraw);
  video.addEventListener('loadeddata', onStaticDraw);
  video.addEventListener('loadedmetadata', onStaticDraw);
  video.addEventListener('resize', onStaticDraw);
  video.addEventListener('play', onPlayResume);
  video.addEventListener('playing', onPlayResume);
  window.addEventListener('resize', onStaticDraw, { passive: true });
  window.addEventListener('orientationchange', onStaticDraw, { passive: true });
  window.addEventListener('viewport-orientation-changed', onStaticDraw);

  return {
    canvas,
    setMode(mode) {
      amt = SHARPEN_MODES[mode] || 0;
      stop(); lastMediaTime = -1; lastPresented = -1; lastBoxKey = '';
      if (amt && !failed) { updateRect(); draw(); loop(); } else canvas.hidden = true;
    },
    redraw(opts) {
      if (opts && typeof opts.dar === 'number') cachedDar = opts.dar;
      if (opts && typeof opts.fit === 'string') { cachedFit = opts.fit; lastBoxKey = ''; }
      if (amt && !failed) { updateRect(); draw(); }
    },
    relayout(opts) {
      if (opts && typeof opts.dar === 'number') cachedDar = opts.dar;
      if (opts && typeof opts.fit === 'string') { cachedFit = opts.fit; lastBoxKey = ''; }
      updateRect();
      if (amt && !failed && !canvas.hidden) syncCanvasPlacement();
    },
    active: () => !canvas.hidden,
    // закрыли плеер — видеокарту освобождаем сами: событие «контекст потерян» после этого — не сбой (без тоста)
    dispose() {
      disposed = true; stop(); amt = 0; failed = true;
      rectRo?.disconnect();
      video.removeEventListener('seeked', onStaticDraw);
      video.removeEventListener('loadeddata', onStaticDraw);
      video.removeEventListener('loadedmetadata', onStaticDraw);
      video.removeEventListener('resize', onStaticDraw);
      video.removeEventListener('play', onPlayResume);
      video.removeEventListener('playing', onPlayResume);
      window.removeEventListener('resize', onStaticDraw);
      window.removeEventListener('orientationchange', onStaticDraw);
      window.removeEventListener('viewport-orientation-changed', onStaticDraw);
      canvas.removeEventListener('webglcontextlost', onCtxLost);
      canvas.removeEventListener('webglcontextrestored', onCtxRestored);
      const curGl = gl;
      gl = null;
      if (curGl) {
        try {
          if (tex) curGl.deleteTexture(tex);
          if (vbo) curGl.deleteBuffer(vbo);
          if (prog) curGl.deleteProgram(prog);
          curGl.getExtension('WEBGL_lose_context')?.loseContext();
        } catch { /* ignore */ }
      }
      tex = null; vbo = null; prog = null; uTexel = null; uAmt = null;
      canvas.width = 0; canvas.height = 0;
      canvas.remove();
    },
  };
}
