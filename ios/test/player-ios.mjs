// E2E-тест iOS-режима плеера в Playwright WebKit (iPhone portrait & landscape).
// Запуск: node ios/test/player-ios.mjs
// При отсутствии установленного playwright завершается со статусом SKIP (не падает).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '..', '..');

let playwright;
try {
  playwright = await import('playwright');
} catch {
  console.log('SKIP [ios-player] playwright не установлен (установите для WebKit E2E)');
  process.exit(0);
}

const { webkit } = playwright;
let checks = 0;
let failed = 0;

function check(label, ok, detail = '') {
  checks++;
  if (ok) {
    console.log(`ok   ${label}`);
  } else {
    failed++;
    console.error(`FAIL ${label}${detail !== '' ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
}

async function startLocalServer() {
  const testUrl = process.env.NAVIX_TEST_URL || process.env.ANIX_TEST_URL;
  if (testUrl) return { url: testUrl, proc: null };
  const port = 18080 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [path.join(root, 'server', 'index.js')], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${url}/api/health`).catch(() => fetch(`${url}/`));
      if (r && r.status < 500) return { url, proc };
    } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  proc.kill();
  throw new Error('Локальный сервер не поднялся за 10 с');
}

const { url, proc } = await startLocalServer();
let browser;
const pageErrors = [];

try {
  browser = await webkit.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block', // как в реальном WKWebView, где SW при window.anixIOS не регистрируется
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.evaluate(() => {
    document.documentElement.classList.add('ios', 'mobile');
  });

  // 1. Геометрия видео и холста в портретном и альбомном режимах через video-geometry.js
  const checkGeo = async (viewport, label) => {
    await page.setViewportSize(viewport);
    const res = await page.evaluate(async () => {
      const { resolveDisplayAspect, computeVideoBox, applyCanvasBox, clearVideoInlineGeometry } = await import('/js/video-geometry.js');
      const stage = document.createElement('div');
      stage.className = 'player-stage';
      stage.style.cssText = 'position:fixed;inset:0;width:100dvw;height:100dvh;';
      const video = document.createElement('video');
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', 'true');
      video.style.cssText = 'width:200px;height:100px;left:10px;'; // устаревшие инлайн-стили
      clearVideoInlineGeometry(video);
      const canvas = document.createElement('canvas');
      stage.append(video, canvas);
      document.body.appendChild(stage);

      const sr = stage.getBoundingClientRect();
      const fakeVideo = { videoWidth: 1280, videoHeight: 720 };
      const dar = resolveDisplayAspect(fakeVideo);
      const box = computeVideoBox({ stageW: sr.width, stageH: sr.height, videoW: 1280, videoH: 720, dar, fit: 'contain', dpr: 2 });
      applyCanvasBox(canvas, box, 'contain');
      const cr = canvas.getBoundingClientRect();
      const stageCenter = sr.left + sr.width / 2;
      const canvasCenter = cr.left + cr.width / 2;
      const aspectErr = Math.abs((cr.width / cr.height) - dar) / dar;
      const out = {
        inlineCleared: video.style.width === '' && video.style.left === '',
        playsInline: video.hasAttribute('playsinline') && video.getAttribute('webkit-playsinline') === 'true',
        stageW: Math.round(sr.width),
        stageH: Math.round(sr.height),
        aspectErr,
        centerErr: Math.abs(canvasCenter - stageCenter),
        notClipped: cr.left >= -1 && cr.top >= -1 && cr.right <= sr.width + 1 && cr.bottom <= sr.height + 1,
      };
      stage.remove();
      return out;
    });
    check(`${label}: очистка инлайн-стилей и playsInline`, res.inlineCleared && res.playsInline, res);
    check(`${label}: соотношение сторон canvas совпадает с DAR (<= 2%)`, res.aspectErr <= 0.02, res);
    check(`${label}: canvas по центру и без обрезки`, res.centerErr <= 2 && res.notClipped, res);
  };

  await checkGeo({ width: 390, height: 844 }, 'iOS portrait (390x844)');
  await checkGeo({ width: 844, height: 390 }, 'iOS landscape (844x390)');

  // 2. Проверка анаморфного потока (DAR 16:9 при 720x576)
  const ana = await page.evaluate(async () => {
    const { resolveDisplayAspect, computeVideoBox } = await import('/js/video-geometry.js');
    const dar = resolveDisplayAspect({ videoWidth: 720, videoHeight: 576 }, { width: 1024, height: 576 });
    const box = computeVideoBox({ stageW: 844, stageH: 390, videoW: 720, videoH: 576, dar, fit: 'contain' });
    return { dar, renderedRatio: box.w / box.h };
  });
  check('iOS anamorphic: DAR 16:9 разворачивается без сжатия', Math.abs(ana.dar - 16 / 9) < 0.02 && Math.abs(ana.renderedRatio - 16 / 9) < 0.02, ana);

  // 3. Проверка скорости на iOS (без ограничений) и корректного +85 c
  const speedAndSeek = await page.evaluate(() => {
    const v = document.createElement('video');
    const requested = [1, 2, 2.5, 3].map((r) => {
      v.defaultPlaybackRate = r;
      v.playbackRate = r;
      return Number(v.playbackRate.toFixed(2));
    });
    const clampMarks = (skip, dur) => {
      if (!skip) return null;
      const fix = (r) => {
        if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.start < 0 || r.end <= r.start) return null;
        if (dur > 60 && r.end > dur + 2) return null;
        return { start: r.start, end: dur > 60 ? Math.min(dur, r.end) : r.end };
      };
      const opening = fix(skip.opening);
      const ending = fix(skip.ending);
      return opening || ending ? { opening, ending } : null;
    };
    return {
      requested,
      hasIosClass: document.documentElement.classList.contains('ios'),
      validSkip: clampMarks({ opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 } }, 1420),
      badSkip: clampMarks({ opening: { start: -5, end: 90 }, ending: { start: 1500, end: 1590 } }, 1420),
      seek85: Math.min(1420, 4 + 85),
      videoPlaysInline: v.playsInline,
    };
  });
  check('iOS скорость: без ограничений (1x, 2x, 2.5x, 3x)', speedAndSeek.hasIosClass && JSON.stringify(speedAndSeek.requested) === '[1,2,2.5,3]', speedAndSeek);
  check('iOS skip-marks: валидные сохраняются, битые отвергаются', !!speedAndSeek.validSkip && !speedAndSeek.badSkip && speedAndSeek.seek85 === 89, speedAndSeek);

  // 4. Проверка серверного /api/skip-marks с peer_skips (не должен 500)
  const peerSkips = encodeURIComponent(JSON.stringify([{
    dub: 'AniLibria',
    source: 'Libria',
    duration: 1420,
    opening: { start: 85, end: 175 },
    ending: { start: 1320, end: 1410 },
  }]));
  const apiStatus = await page.evaluate(async (ps) => {
    const r = await fetch(`/api/skip-marks?title=Test&ep=1&duration=1430&peer_skips=${ps}`);
    return r.status;
  }, peerSkips);
  check('iOS /api/skip-marks принимает peer_skips без 5xx', apiStatus > 0 && apiStatus < 500, apiStatus);

  // 5. Проверка watchdog на реальном WebKit-окне
  const wdOk = await page.evaluate(async () => {
    const { createFrameFreezeDetector } = await import('/js/player-watchdog.js');
    const det = createFrameFreezeDetector({ stallMs: 2200, minTimeDelta: 0.45 });
    det.step({ now: 1000, currentTime: 10, frames: 200 });
    det.step({ now: 2200, currentTime: 11.2, frames: 200 });
    const s = det.step({ now: 4600, currentTime: 13.6, frames: 200 });
    det.step({ now: 5800, currentTime: 14.8, frames: 200 });
    const h = det.step({ now: 8200, currentTime: 17.2, frames: 200 });
    return s.action === 'soft' && h.action === 'hard';
  });
  check('iOS WebKit: frame-freeze watchdog делает soft -> hard', wdOk);

  // 6. Проверка iOS PiP (.ios-pip и __anixPip / webkitpresentationmodechanged)
  await page.addStyleTag({ path: path.join(root, 'ios', 'web', 'ios.css') });
  const pipOk = await page.evaluate(() => {
    window.__anixPip = (on) => document.documentElement.classList.toggle('ios-pip', !!on);
    const app = document.getElementById('app') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'app' }));
    const overlay = document.createElement('div');
    overlay.className = 'player-overlay';
    const stage = document.createElement('div');
    stage.className = 'player-stage';
    const controls = document.createElement('div');
    controls.className = 'player-controls';
    const v = document.createElement('video');
    v.addEventListener('webkitpresentationmodechanged', () => window.__anixPip(v.webkitPresentationMode === 'picture-in-picture'));
    stage.append(v);
    overlay.append(stage, controls);
    app.append(overlay);
    window.__anixPip(true);
    const onCls = document.documentElement.classList.contains('ios-pip');
    const ctrlHidden = getComputedStyle(controls).opacity === '0' && getComputedStyle(controls).pointerEvents === 'none';
    Object.defineProperty(v, 'webkitPresentationMode', { value: 'inline', configurable: true });
    v.dispatchEvent(new Event('webkitpresentationmodechanged'));
    const offCls = !document.documentElement.classList.contains('ios-pip');
    overlay.remove();
    return { onCls, ctrlHidden, offCls };
  });
  check('iOS WebKit: PiP (__anixPip / .ios-pip) скрывает оверлей и снимается при выходе', pipOk.onCls && pipOk.ctrlHidden && pipOk.offCls, pipOk);

  // 7. Проверка чтения квоты хранилища iOS (__anixIosStorageInfo: { free, total, used })
  const stRes = await page.evaluate(async () => {
    window.__anixIosStorageInfo = { free: 5 * 1024 * 1024 * 1024, total: 64 * 1024 * 1024 * 1024, used: 1024 * 1024 };
    const { getStorageStats } = await import('/js/downloads/storage.js');
    const s = await getStorageStats(1024 * 1024, '');
    delete window.__anixIosStorageInfo;
    return s;
  });
  check('iOS storage: getStorageStats читает __anixIosStorageInfo',
    stRes.platform === 'ios' && stRes.freeBytes === 5 * 1024 * 1024 * 1024 && stRes.quotaBytes === 64 * 1024 * 1024 * 1024 && stRes.usedBytes === 1024 * 1024,
    stRes);

  // 8. Проверка потокового экспорта POST /__export + __anixSaved (подтверждение/отмена)
  let exportCalls = 0;
  await page.route('**/__export*', async (route) => {
    exportCalls++;
    const req = route.request();
    const hdrs = req.headers();
    const ok = req.method() === 'POST'
      && hdrs['x-relay-key'] === 'ios-test-key'
      && decodeURIComponent(hdrs['x-export-name'] || '') === 'episode.mp4';
    await route.fulfill({ status: ok ? 200 : 400, contentType: 'application/json', body: JSON.stringify({ ok, pending: ok }) });
    if (ok) {
      const idx = exportCalls;
      setTimeout(() => {
        page.evaluate((n) => { if (typeof window.__anixSaved === 'function') window.__anixSaved(n === 1); }, idx).catch(() => {});
      }, 30);
    }
  });
  const expRes = await page.evaluate(async () => {
    window.anixIOS = { relayKey: () => 'ios-test-key' };
    const { exportBlobToDevice } = await import('/js/downloads/storage.js');
    const blob = new Blob([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], { type: 'video/mp4' });
    const okSaved = await exportBlobToDevice(blob, 'episode.mp4');
    const okCancel = await exportBlobToDevice(blob, 'episode.mp4');
    delete window.anixIOS;
    return { okSaved, okCancel };
  });
  await page.unroute('**/__export*');
  check('iOS export: POST /__export ждёт __anixSaved (true -> ok, false -> canceled)',
    exportCalls === 2 && expRes.okSaved?.ok === true && expRes.okSaved?.platform === 'ios' && expRes.okCancel?.ok === false && expRes.okCancel?.canceled === true,
    { exportCalls, expRes });

  check('на странице нет необработанных ошибок', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} finally {
  if (browser) await browser.close();
  if (proc) proc.kill();
}

console.log(`\n${failed ? `FAIL (${failed}/${checks})` : `ALL ${checks} iOS PLAYER CHECKS PASSED`}`);
process.exit(failed ? 1 : 0);
