'use strict';
// Юнит-тесты детектора зависания видеокадров (public/js/player-watchdog.js).
// Запускаются без сети, Electron и браузера: node test/player-watchdog.js
const assert = require('assert');
const path = require('path');
const { pathToFileURL } = require('url');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok  ', name);
  } catch (err) {
    console.error('FAIL', name);
    throw err;
  }
}

(async () => {
  const modUrl = pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'player-watchdog.js')).href;
  const { createFrameFreezeDetector, readVideoFrameCount, createFrameCounter } = await import(modUrl);

  test('normal playback: currentTime и totalVideoFrames растут — действий нет', () => {
    const det = createFrameFreezeDetector({ stallMs: 2200, minTimeDelta: 0.45 });
    assert.strictEqual(det.step({ now: 1000, currentTime: 10.0, frames: 240 }).action, 'none');
    assert.strictEqual(det.step({ now: 2200, currentTime: 11.2, frames: 269 }).action, 'none');
    assert.strictEqual(det.step({ now: 3400, currentTime: 12.4, frames: 298 }).action, 'none');
    assert.strictEqual(det.step({ now: 4600, currentTime: 13.6, frames: 327 }).action, 'none');
    assert.strictEqual(det.state.softAttempts, 0);
    assert.strictEqual(det.state.hardRecoveries, 0);
  });

  test('freeze detection: currentTime идёт (>= 0.45с), кадры стоят >= 2200мс -> soft micro-seek +0.01с', () => {
    const det = createFrameFreezeDetector({ stallMs: 2200, minTimeDelta: 0.45, repeatWindowMs: 12000, softCooldownMs: 2000 });
    assert.strictEqual(det.step({ now: 1000, currentTime: 20.0, frames: 500 }).action, 'none');
    // Первый замер с растущим currentTime и тем же числом кадров фиксирует frozenSince
    assert.strictEqual(det.step({ now: 2200, currentTime: 21.2, frames: 500 }).action, 'none');
    // Ещё прошло только 1200мс < 2200мс
    assert.strictEqual(det.step({ now: 3400, currentTime: 22.4, frames: 500 }).action, 'none');
    // Прошло 2400мс >= 2200мс -> soft
    const res = det.step({ now: 4600, currentTime: 23.6, frames: 500 });
    assert.strictEqual(res.action, 'soft');
    assert.strictEqual(res.softAttempts, 1);
    assert.strictEqual(res.hardRecoveries, 0);
    assert.ok(Math.abs(res.targetTime - 23.61) < 1e-6);
  });

  test('repeated freeze within 12s -> hard recovery (перезапуск HLS/источника)', () => {
    const det = createFrameFreezeDetector({ stallMs: 2200, minTimeDelta: 0.45, repeatWindowMs: 12000, softCooldownMs: 2000 });
    det.step({ now: 1000, currentTime: 30.0, frames: 700 });
    det.step({ now: 2200, currentTime: 31.2, frames: 700 });
    const soft = det.step({ now: 4600, currentTime: 33.6, frames: 700 });
    assert.strictEqual(soft.action, 'soft');

    // Повторное зависание в пределах 12 с после мягкого восстановления
    det.step({ now: 5800, currentTime: 34.8, frames: 700 });
    const hard = det.step({ now: 8200, currentTime: 37.2, frames: 700 });
    assert.strictEqual(hard.action, 'hard');
    assert.strictEqual(hard.hardRecoveries, 1);
    assert.strictEqual(hard.softAttempts, 0);
    assert.ok(Math.abs(hard.targetTime - 37.2) < 1e-6);
  });

  test('cooldown suppresses duplicate trigger immediately after soft recovery', () => {
    const det = createFrameFreezeDetector({ stallMs: 1000, minTimeDelta: 0.4, repeatWindowMs: 12000, softCooldownMs: 5000 });
    det.step({ now: 1000, currentTime: 10.0, frames: 100 });
    det.step({ now: 2000, currentTime: 11.0, frames: 100 });
    assert.strictEqual(det.step({ now: 3100, currentTime: 12.1, frames: 100 }).action, 'soft');

    // Прошло всего 2000мс < softCooldownMs (5000мс)
    det.step({ now: 4000, currentTime: 13.0, frames: 100 });
    assert.strictEqual(det.step({ now: 5200, currentTime: 14.2, frames: 100 }).action, 'none');

    // После окончания cooldown и нового stall -> hard
    assert.strictEqual(det.step({ now: 8500, currentTime: 17.5, frames: 100 }).action, 'hard');
  });

  test('reset on pause / seek / hidden / low readyState / missing metric', () => {
    const det = createFrameFreezeDetector({ stallMs: 2000, minTimeDelta: 0.4 });
    det.step({ now: 1000, currentTime: 50.0, frames: 1000 });
    det.step({ now: 2200, currentTime: 51.2, frames: 1000 });
    // Пауза сбрасывает frozenSince и baseline
    assert.strictEqual(det.step({ now: 3500, currentTime: 52.5, frames: 1000, paused: true }).action, 'none');
    assert.strictEqual(det.state.hasBaseline, false);

    det.step({ now: 4000, currentTime: 52.5, frames: 1000 });
    det.step({ now: 5200, currentTime: 53.7, frames: 1000 });
    // Seek
    assert.strictEqual(det.step({ now: 6500, currentTime: 55.0, frames: 1000, seeking: true }).action, 'none');
    assert.strictEqual(det.state.hasBaseline, false);

    det.step({ now: 7000, currentTime: 120.0, frames: 1000 });
    det.step({ now: 8200, currentTime: 121.2, frames: 1000 });
    // Скрытая вкладка
    assert.strictEqual(det.step({ now: 10500, currentTime: 123.5, frames: 1000, hidden: true }).action, 'none');
    // readyState < 2
    assert.strictEqual(det.step({ now: 11000, currentTime: 123.5, frames: 1000, readyState: 1 }).action, 'none');
    // нет метрики кадров
    assert.strictEqual(det.step({ now: 12000, currentTime: 124.5, frames: 0, hasFrameMetric: false }).action, 'none');
  });

  test('new frame arriving after repeatWindowMs resets softAttempts', () => {
    const det = createFrameFreezeDetector({ stallMs: 2000, minTimeDelta: 0.4, repeatWindowMs: 10000, softCooldownMs: 1000 });
    det.step({ now: 1000, currentTime: 10.0, frames: 10 });
    det.step({ now: 2000, currentTime: 11.0, frames: 10 });
    assert.strictEqual(det.step({ now: 4100, currentTime: 13.1, frames: 10 }).action, 'soft');
    assert.strictEqual(det.state.softAttempts, 1);

    // Декодер снова жив спустя 15 с (> repeatWindowMs)
    assert.strictEqual(det.step({ now: 19500, currentTime: 28.0, frames: 400 }).action, 'none');
    assert.strictEqual(det.state.softAttempts, 0);
  });

  test('readVideoFrameCount: читает getVideoPlaybackQuality и безопасно падает на fallback', () => {
    assert.strictEqual(readVideoFrameCount({ getVideoPlaybackQuality: () => ({ totalVideoFrames: 42 }) }, 7), 42);
    assert.strictEqual(readVideoFrameCount({ getVideoPlaybackQuality: () => ({ totalVideoFrames: -1 }) }, 7), 7);
    assert.strictEqual(readVideoFrameCount({ getVideoPlaybackQuality: () => { throw new Error('boom'); } }, 9), 9);
    assert.strictEqual(readVideoFrameCount(null, 5), 5);
  });

  test('createFrameCounter: складывает приросты totalVideoFrames и rVFC, переживает замерший totalVideoFrames', () => {
    const quality = { totalVideoFrames: 500 };
    const counter = createFrameCounter(() => quality);
    // Базовая линия: оба счётчика ещё без прироста
    assert.strictEqual(counter.sample(10), 10);
    // totalVideoFrames замер (WebView), но rVFC растёт — счётчик обязан расти
    assert.strictEqual(counter.sample(14), 14);
    assert.strictEqual(counter.sample(18), 18);
    // totalVideoFrames снова растёт — прирост тоже учитывается
    quality.totalVideoFrames = 506;
    assert.strictEqual(counter.sample(18), 24);
    // Сброс (новый источник/seek): базовая линия заново, без ухода назад
    quality.totalVideoFrames = 0;
    counter.reset(18);
    assert.strictEqual(counter.sample(18), 24);
    assert.strictEqual(counter.sample(20), 26);
    assert.strictEqual(counter.sample(20), 26);
  });

  console.log(`ALL ${passed} PLAYER-WATCHDOG UNIT TESTS PASSED`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
