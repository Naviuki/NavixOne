// Общая геометрия видео и холстов улучшения/генерации кадров (iOS, Android, Electron, Web).
// Учитывает режимы fit ('contain' | 'cover' | 'fill') и анаморфные потоки (SAR != 1:1 / DAR).

const ANAMORPHIC_DIFF_RATIO = 0.04;

/**
 * Определяет реальное соотношение сторон (DAR) потока.
 * Использует video.videoWidth / video.videoHeight, а если в метаданных HLS-уровня
 * указано явно другое соотношение сторон (> 4% расхождение), берёт DAR из метаданных.
 * Настоящие 4:3 тайтлы без анаморфного флага не искажаются.
 */
export function resolveDisplayAspect(video, hlsLevel = null) {
  const vw = Number(video?.videoWidth || 0);
  const vh = Number(video?.videoHeight || 0);
  if (!(vw > 0) || !(vh > 0)) return 0;
  const coded = vw / vh;
  if (hlsLevel) {
    const lw = Number(hlsLevel.width || 0);
    const lh = Number(hlsLevel.height || 0);
    if (lw > 0 && lh > 0) {
      const sameLines = Math.abs(lh - vh) <= Math.max(4, vh * 0.02);
      const manifestDar = lw / lh;
      if (sameLines && Number.isFinite(manifestDar) && manifestDar >= 0.4 && manifestDar <= 4.0) {
        if (Math.abs(manifestDar - coded) / manifestDar > ANAMORPHIC_DIFF_RATIO) return manifestDar;
      }
    }
    const sar = Number(hlsLevel.pixelAspectRatio || hlsLevel.sar || 0);
    if (Number.isFinite(sar) && sar > 0 && Math.abs(sar - 1) > ANAMORPHIC_DIFF_RATIO) {
      const sarDar = coded * sar;
      if (sarDar >= 0.4 && sarDar <= 4.0) return sarDar;
    }
  }
  return coded;
}

/**
 * Проверяет, отличается ли переданный DAR от пиксельного videoWidth/videoHeight более чем на 4%.
 */
export function isAnamorphic(video, dar) {
  const vw = Number(video?.videoWidth || 0);
  const vh = Number(video?.videoHeight || 0);
  if (!(vw > 0) || !(vh > 0) || !(dar > 0) || !Number.isFinite(dar)) return false;
  const coded = vw / vh;
  return Math.abs(dar - coded) / dar > ANAMORPHIC_DIFF_RATIO;
}

/**
 * Вычисляет прямоугольник отображения кадра внутри контейнера stage.
 */
export function computeVideoBox({ stageW, stageH, videoW, videoH, dar = 0, fit = 'contain', dpr = 1 }) {
  const sw = Number(stageW || 0);
  const sh = Number(stageH || 0);
  const vw = Number(videoW || 0);
  const vh = Number(videoH || 0);
  if (!(sw > 0) || !(sh > 0) || !(vw > 0) || !(vh > 0)) return null;

  const effDar = Number.isFinite(dar) && dar > 0 ? dar : (vw / vh);
  const safeFit = fit === 'cover' || fit === 'fill' ? fit : 'contain';
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;

  let w = sw;
  let h = sh;
  let left = 0;
  let top = 0;

  if (safeFit === 'contain') {
    if (sw / sh > effDar) {
      h = sh;
      w = sh * effDar;
    } else {
      w = sw;
      h = sw / effDar;
    }
    left = (sw - w) / 2;
    top = (sh - h) / 2;
  } else if (safeFit === 'cover') {
    if (sw / sh > effDar) {
      w = sw;
      h = sw / effDar;
    } else {
      h = sh;
      w = sh * effDar;
    }
    left = (sw - w) / 2;
    top = (sh - h) / 2;
  }

  return {
    left,
    top,
    w,
    h,
    pw: Math.max(2, Math.round(w * safeDpr)),
    ph: Math.max(2, Math.round(h * safeDpr)),
    dar: effDar,
    fit: safeFit,
  };
}

/**
 * Применяет вычисленный прямоугольник к холсту поверх видео (не полагаясь на капризный object-fit у canvas в WebKit).
 */
export function applyCanvasBox(canvas, box, fit) {
  if (!canvas || !box) return;
  canvas.style.inset = 'auto';
  canvas.style.right = 'auto';
  canvas.style.bottom = 'auto';
  canvas.style.left = `${box.left.toFixed(2)}px`;
  canvas.style.top = `${box.top.toFixed(2)}px`;
  canvas.style.width = `${box.w.toFixed(2)}px`;
  canvas.style.height = `${box.h.toFixed(2)}px`;
  canvas.style.maxWidth = 'none';
  canvas.style.maxHeight = 'none';
  canvas.style.margin = '0';
  if (fit) canvas.style.objectFit = fit;
}

/**
 * Сбрасывает устаревшие инлайн-стили геометрии у элемента <video>.
 */
export function clearVideoInlineGeometry(video) {
  if (!video?.style) return;
  video.style.width = '';
  video.style.height = '';
  video.style.left = '';
  video.style.top = '';
  video.style.right = '';
  video.style.bottom = '';
  video.style.margin = '';
  video.style.maxWidth = '';
  video.style.maxHeight = '';
  video.style.aspectRatio = '';
  video.style.inset = '';
}
