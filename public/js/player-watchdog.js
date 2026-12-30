// Watchdog зависания видеокадров (iOS WKWebView / Android WebView / Desktop):
// отслеживает ситуацию, когда audio/currentTime идёт вперёд, а декодированные кадры
// (totalVideoFrames / requestVideoFrameCallback) не обновляются > stallMs (по умолчанию 2200 мс).
// При первом зависании выполняет мягкое восстановление (микро-сик +0.01 с),
// при повторном зависании — жёсткий перезапуск потока/HLS-буфера с сохранением позиции.

export function readVideoFrameCount(video, fallbackFrames = 0) {
  try {
    if (video && typeof video.getVideoPlaybackQuality === 'function') {
      const q = video.getVideoPlaybackQuality();
      if (q && Number.isFinite(q.totalVideoFrames) && q.totalVideoFrames >= 0) {
        return q.totalVideoFrames;
      }
    }
  } catch { /* ignore */ }
  return fallbackFrames;
}

/**
 * Суммирует приросты обоих счётчиков кадров (getVideoPlaybackQuality.totalVideoFrames и
 * requestVideoFrameCallback): в некоторых WebView один из них может не расти, пока второй жив.
 * Значение монотонно растёт и сбрасывается только при смене источника/сбросе базовых линий.
 */
export function createFrameCounter(readQuality) {
  let lastQuality = null;
  let lastRvfc = 0;
  let total = 0;
  function sample(rvfcFrames = 0) {
    if (typeof readQuality === 'function') {
      try {
        const q = readQuality();
        const tf = q && Number.isFinite(q.totalVideoFrames) && q.totalVideoFrames >= 0 ? q.totalVideoFrames : null;
        if (tf != null) {
          if (lastQuality == null) lastQuality = tf;
          else if (tf > lastQuality) {
            total += tf - lastQuality;
            lastQuality = tf;
          } else if (tf < lastQuality) {
            lastQuality = tf;
          }
        }
      } catch { /* ignore */ }
    }
    const rv = Number(rvfcFrames);
    if (Number.isFinite(rv)) {
      if (rv > lastRvfc) {
        total += rv - lastRvfc;
        lastRvfc = rv;
      } else if (rv < lastRvfc) {
        lastRvfc = rv;
      }
    }
    return total;
  }
  return {
    sample,
    reset(rvfcFrames = 0) {
      lastQuality = null;
      lastRvfc = Number.isFinite(Number(rvfcFrames)) ? Number(rvfcFrames) : 0;
    },
  };
}

/**
 * Создаёт детерминированный детектор зависания кадров (удобен для юнит-тестов).
 */
export function createFrameFreezeDetector({
  stallMs = 2200,
  minTimeDelta = 0.45,
  repeatWindowMs = 12000,
  softCooldownMs = 2000,
} = {}) {
  let hasBaseline = false;
  let lastTime = 0;
  let lastFrames = 0;
  let frozenSince = 0;
  let lastSoftAt = 0;
  let softAttempts = 0;
  let hardRecoveries = 0;

  function reset(now = 0, currentTime = 0, frames = 0) {
    hasBaseline = false;
    lastTime = Number(currentTime) || 0;
    lastFrames = Number(frames) || 0;
    frozenSince = 0;
    if (!now) {
      lastSoftAt = 0;
      softAttempts = 0;
    }
  }

  function step({
    now,
    currentTime,
    frames,
    paused = false,
    ended = false,
    seeking = false,
    loading = false,
    recovering = false,
    hidden = false,
    readyState = 4,
    hasFrameMetric = true,
  }) {
    if (!hasFrameMetric || paused || ended || seeking || loading || recovering || hidden || readyState < 2) {
      reset(now, currentTime, frames);
      return { action: 'none', frozenForMs: 0, softAttempts, hardRecoveries };
    }

    const ct = Number(currentTime) || 0;
    const fr = Number(frames) || 0;

    if (!hasBaseline) {
      hasBaseline = true;
      lastTime = ct;
      lastFrames = fr;
      frozenSince = 0;
      return { action: 'none', frozenForMs: 0, softAttempts, hardRecoveries };
    }

    // Если пришли новые кадры или позиция сбросилась/перемоталась назад — декодер жив
    if (fr > lastFrames || ct < lastTime - 0.1) {
      lastFrames = fr;
      lastTime = ct;
      frozenSince = 0;
      if (lastSoftAt && now - lastSoftAt > repeatWindowMs) softAttempts = 0;
      return { action: 'none', frozenForMs: 0, softAttempts, hardRecoveries };
    }

    const dt = ct - lastTime;
    if (dt < minTimeDelta) {
      return { action: 'none', frozenForMs: frozenSince ? Math.max(0, now - frozenSince) : 0, softAttempts, hardRecoveries };
    }

    // currentTime идёт вперёд, а счётчик кадров не растёт
    if (!frozenSince) {
      frozenSince = now;
      return { action: 'none', frozenForMs: 0, softAttempts, hardRecoveries };
    }

    const frozenForMs = Math.max(0, now - frozenSince);
    if (frozenForMs < stallMs) {
      return { action: 'none', frozenForMs, softAttempts, hardRecoveries };
    }

    if (lastSoftAt && now - lastSoftAt < softCooldownMs) {
      return { action: 'none', frozenForMs, softAttempts, hardRecoveries };
    }

    // Повторное зависание после мягкого микро-сика -> перезапуск буфера/источника
    if (softAttempts >= 1 && now - lastSoftAt <= repeatWindowMs) {
      hardRecoveries++;
      softAttempts = 0;
      lastSoftAt = now;
      frozenSince = 0;
      lastTime = ct;
      lastFrames = fr;
      return { action: 'hard', frozenForMs, softAttempts, hardRecoveries, targetTime: ct };
    }

    // Первое зависание -> мягкий микро-сик +0.01 с
    softAttempts++;
    lastSoftAt = now;
    frozenSince = 0;
    lastTime = ct;
    lastFrames = fr;
    return { action: 'soft', frozenForMs, softAttempts, hardRecoveries, targetTime: ct + 0.01 };
  }

  return {
    step,
    reset,
    get state() {
      return { hasBaseline, lastTime, lastFrames, frozenSince, lastSoftAt, softAttempts, hardRecoveries };
    },
  };
}

/**
 * Подключает периодический Frame-Freeze Watchdog к HTMLVideoElement.
 */
export function attachFrameFreezeWatchdog(video, {
  intervalMs = 1200,
  stallMs = 2200,
  isActive = () => true,
  isBusy = () => false,
  onSoftRecover = () => {},
  onHardRecover = () => {},
  now = () => Date.now(),
} = {}) {
  let rvfcFrames = 0;
  let rvfcId = 0;
  let hasRvfc = false;
  let stopped = false;
  const detector = createFrameFreezeDetector({ stallMs });

  const canUseQuality = () => {
    try {
      return typeof video.getVideoPlaybackQuality === 'function';
    } catch { return false; }
  };

  function startRvfc() {
    if (stopped || !video.requestVideoFrameCallback || rvfcId) return;
    hasRvfc = true;
    rvfcId = video.requestVideoFrameCallback(() => {
      rvfcId = 0;
      rvfcFrames++;
      if (!stopped && !video.paused && !video.ended) startRvfc();
    });
  }
  function stopRvfc() {
    if (rvfcId && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(rvfcId);
    rvfcId = 0;
  }

  const counter = createFrameCounter(canUseQuality() ? () => video.getVideoPlaybackQuality() : null);

  const onPlay = () => startRvfc();
  const onReset = () => {
    counter.reset(rvfcFrames);
    detector.reset(now(), video.currentTime || 0, getFrames());
  };

  function getFrames() {
    return counter.sample(rvfcFrames);
  }

  video.addEventListener('play', onPlay);
  video.addEventListener('playing', onPlay);
  video.addEventListener('seeked', onReset);
  video.addEventListener('emptied', onReset);
  video.addEventListener('loadedmetadata', onReset);
  if (!video.paused) startRvfc();

  const timer = setInterval(() => {
    if (stopped || !isActive()) {
      detector.reset(now(), video.currentTime || 0, getFrames());
      return;
    }
    const metricOk = canUseQuality() || hasRvfc;
    const res = detector.step({
      now: now(),
      currentTime: video.currentTime || 0,
      frames: getFrames(),
      paused: !!video.paused,
      ended: !!video.ended,
      seeking: !!video.seeking,
      loading: !!isBusy(),
      recovering: !!isBusy(),
      hidden: typeof document !== 'undefined' ? !!document.hidden : false,
      readyState: Number(video.readyState || 0),
      hasFrameMetric: metricOk,
    });
    if (res.action === 'soft') {
      const dur = Number(video.duration || 0);
      const next = dur > 0 ? Math.min(Math.max(0, dur - 0.1), res.targetTime) : res.targetTime;
      onSoftRecover(next, res);
    } else if (res.action === 'hard') {
      onHardRecover(res.targetTime, res);
    }
  }, intervalMs);

  return {
    reset: onReset,
    dispose() {
      stopped = true;
      clearInterval(timer);
      stopRvfc();
      video.removeEventListener('play', onPlay);
      video.removeEventListener('playing', onPlay);
      video.removeEventListener('seeked', onReset);
      video.removeEventListener('emptied', onReset);
      video.removeEventListener('loadedmetadata', onReset);
    },
  };
}
