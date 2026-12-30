'use strict';
// Комплексный кроссплатформенный тест NavixOne:
// Windows, macOS, Linux, Android, iOS, iPadOS + бенчмарк параллельной многопоточной загрузки.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok ', name);
  } catch (e) {
    failed++;
    console.log('  FAIL', name, '—', e && e.message ? e.message : e);
  }
}

function evalPlatform(env) {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/platform.js'), 'utf8')
    .replace(/^export\s+(const|let|function)\s+/gm, '$1 ')
    .replace(/if\s*\(typeof document !== 'undefined'\)[\s\S]*?\n\}/, '');
  const sandbox = {
    window: env.window || {},
    navigator: env.navigator || { userAgent: '' },
    document: undefined,
    matchMedia: env.matchMedia || (() => ({ matches: false })),
    CSS: env.CSS || { supports: () => true },
    CustomEvent: class CustomEvent { constructor(t, d) { this.type = t; this.detail = d?.detail; } },
    Promise,
    Number,
  };
  return vm.runInNewContext(`${src}\n;({ ANDROID, IOS, MOBILE, MAC, LINUX, WINDOWS, APPLE, PLATFORM_ID, isSystemReduceTransparency, getSystemGlassInfo, has, allowedNavLayouts, defaultNavLayout, isTvDevice })`, sandbox);
}

(async () => {
  console.log('=== Cross-platform detection matrix (Windows/macOS/Linux/Android/iOS/iPadOS) ===');

  await check('Windows desktop detected accurately with system glass support', () => {
    const p = evalPlatform({
      window: { anixartNative: { platform: 'win32', systemGlass: () => true } },
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', hardwareConcurrency: 8, deviceMemory: 8 },
    });
    assert.strictEqual(p.PLATFORM_ID, 'windows');
    assert.strictEqual(p.WINDOWS, true);
    assert.strictEqual(p.APPLE, false);
    assert.strictEqual(p.MOBILE, false);
    assert.strictEqual(p.getSystemGlassInfo().enabled, true);
    assert.strictEqual(p.has.externalPlayer, true);
    assert.strictEqual(p.has.upscale, true);
  });

  await check('macOS desktop detected accurately with Apple glass & Reduce Transparency', () => {
    const pOn = evalPlatform({
      window: { anixartNative: { platform: 'darwin' } },
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)', hardwareConcurrency: 8 },
    });
    assert.strictEqual(pOn.PLATFORM_ID, 'macos');
    assert.strictEqual(pOn.MAC, true);
    assert.strictEqual(pOn.APPLE, true);
    assert.strictEqual(pOn.getSystemGlassInfo().enabled, true);
    assert.strictEqual(pOn.getSystemGlassInfo().reason, 'apple');

    const pReduced = evalPlatform({
      window: { anixartNative: { platform: 'darwin', systemGlass: () => false } },
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)', hardwareConcurrency: 8 },
      matchMedia: (q) => ({ matches: q.includes('prefers-reduced-transparency') }),
    });
    assert.strictEqual(pReduced.isSystemReduceTransparency(), true);
    assert.strictEqual(pReduced.getSystemGlassInfo().enabled, false);
  });

  await check('Linux desktop detected accurately (native glass false on X11/Mint)', () => {
    const p = evalPlatform({
      window: { anixartNative: { platform: 'linux', systemGlass: () => false } },
      navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', hardwareConcurrency: 8 },
    });
    assert.strictEqual(p.PLATFORM_ID, 'linux');
    assert.strictEqual(p.LINUX, true);
    assert.strictEqual(p.WINDOWS, false);
    assert.strictEqual(p.getSystemGlassInfo().enabled, false);
    assert.strictEqual(p.getSystemGlassInfo().reason, 'native-off');
  });

  await check('Android mobile and Android TV detected accurately', () => {
    const pPhone = evalPlatform({
      window: { anixAndroid: { systemGlass: () => 1 } },
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)', hardwareConcurrency: 8 },
    });
    assert.strictEqual(pPhone.PLATFORM_ID, 'android');
    assert.strictEqual(pPhone.ANDROID, true);
    assert.strictEqual(pPhone.MOBILE, true);
    assert.strictEqual(pPhone.getSystemGlassInfo().enabled, true);
    assert.strictEqual(pPhone.has.sharpen, true);
    assert.strictEqual(pPhone.defaultNavLayout(false), 'bottom');

    const pTv = evalPlatform({
      window: { anixAndroid: { isTvDevice: () => true } },
      navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 12; BRAVIA TV)', hardwareConcurrency: 4 },
    });
    assert.strictEqual(pTv.isTvDevice(), true);
    assert.strictEqual(pTv.getSystemGlassInfo().enabled, false);
    assert.deepStrictEqual(Array.from(pTv.allowedNavLayouts(true)), ['side', 'top']);
  });

  await check('iOS iPhone and iPadOS (MacIntel + maxTouchPoints) detected accurately', () => {
    const pIphone = evalPlatform({
      window: { anixIOS: { reduceTransparency: () => false } },
      navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)', hardwareConcurrency: 6 },
    });
    assert.strictEqual(pIphone.PLATFORM_ID, 'ios');
    assert.strictEqual(pIphone.IOS, true);
    assert.strictEqual(pIphone.APPLE, true);
    assert.strictEqual(pIphone.MOBILE, true);
    assert.strictEqual(pIphone.getSystemGlassInfo().enabled, true);

    const pIpad = evalPlatform({
      window: { anixIOS: { reduceTransparency: () => true } },
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5, hardwareConcurrency: 8 },
    });
    assert.strictEqual(pIpad.APPLE, true);
    assert.strictEqual(pIpad.isSystemReduceTransparency(), true);
    assert.strictEqual(pIpad.getSystemGlassInfo().enabled, false);
  });

  console.log('\n=== Electron (Windows / macOS / Linux) hardening ===');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');

  await check('Electron shortcuts use physical key codes (KeyI/KeyR) for RU/non-Latin layouts', () => {
    assert.ok(mainSrc.includes("input.code === 'KeyI'"), 'DevTools shortcut must use input.code KeyI');
    assert.ok(mainSrc.includes("input.code === 'KeyR'"), 'macOS reload shortcut must use input.code KeyR');
    assert.ok(!mainSrc.includes("input.key.toLowerCase() === 'r'"), 'old layout-dependent KeyR check must be gone');
  });

  await check('Electron safeDownloadFilename sanitizes Windows reserved names & trailing dots', () => {
    const match = mainSrc.match(/const WIN_RESERVED_NAMES =[\s\S]*?function safeDownloadFilename[\s\S]*?\n\}/);
    assert.ok(match, 'safeDownloadFilename not found');
    const safeFn = vm.runInNewContext(`${match[0]}; safeDownloadFilename`, { path });
    assert.strictEqual(safeFn('CON.mp4'), 'episode.mp4');
    assert.strictEqual(safeFn('nul'), 'episode.mp4');
    assert.strictEqual(safeFn('COM1.ts'), 'episode.ts');
    assert.strictEqual(safeFn('lpt9.mp4'), 'episode.mp4');
    assert.strictEqual(safeFn('Show Name...   '), 'Show Name');
    assert.strictEqual(safeFn('../../evil/clip.mp4'), 'clip.mp4');
  });

  await check('Electron uses atomic .part write, ArrayBuffer.isView check, macOS hiddenInset/Edit menu, Linux VAAPI/ozone', () => {
    assert.ok(mainSrc.includes('async function writeFileAtomic('), 'missing atomic export writer');
    assert.ok(mainSrc.includes('fs.promises.rename(partPath, targetPath)'), 'missing atomic rename');
    assert.ok(mainSrc.includes('ArrayBuffer.isView(rawBytes)'), 'missing ArrayBuffer.isView check');
    assert.ok(mainSrc.includes("titleBarStyle = 'hiddenInset'"), 'missing macOS hiddenInset');
    assert.ok(mainSrc.includes("label: 'Правка'"), 'missing macOS Edit menu');
    assert.ok(mainSrc.includes("appendSwitch('ozone-platform-hint', 'auto')"), 'missing Linux ozone hint');
    assert.ok(mainSrc.includes('VaapiVideoDecodeLinuxGL'), 'missing Linux VAAPI decode flag');
  });

  console.log('\n=== Apple iOS native LocalServer.swift & WebViewController.swift ===');
  const swiftSrv = fs.readFileSync(path.join(ROOT, 'ios/AnixApp/LocalServer.swift'), 'utf8');
  const swiftWv = fs.readFileSync(path.join(ROOT, 'ios/AnixApp/WebViewController.swift'), 'utf8');

  await check('LocalServer.swift enables TCP_NODELAY, HTTP/1.1 keep-alive, .video traffic class, and /stream retries', () => {
    assert.ok(swiftSrv.includes('.noDelay = true'), 'missing TCP_NODELAY');
    assert.ok(swiftSrv.includes('Keep-Alive: timeout=20, max=128') || swiftSrv.includes('keep-alive'), 'missing HTTP/1.1 keep-alive');
    assert.ok(swiftSrv.includes('streamRetryDelays'), 'missing /stream upstream retry');
    assert.ok(swiftSrv.includes('networkServiceType = .video'), 'missing .video networkServiceType');
    assert.ok(swiftSrv.includes('httpMaximumConnectionsPerHost = 16'), 'missing stream connection cap');
    assert.ok(swiftSrv.includes('binarySegmentExtensions'), 'missing binary segment M3U8 sniff skip');
    assert.ok(swiftSrv.includes('guard !ctx.closed else { return }'), 'missing sendStreamChunk closed guard');
  });

  await check('LocalServer.swift includes media MIME types and authenticated POST /__export', () => {
    for (const mime of ['webmanifest', 'm3u8', 'ts', 'mp4', 'm4s']) {
      assert.ok(swiftSrv.includes(`"${mime}"`), `missing MIME entry for .${mime}`);
    }
    assert.ok(swiftSrv.includes('/__export'), 'missing POST /__export route');
    assert.ok(swiftSrv.includes('x-relay-key'), 'POST /__export must verify x-relay-key');
    assert.ok(swiftSrv.includes('onExportFile'), 'missing onExportFile callback');
  });

  await check('WebViewController.swift wires Files export picker and real APFS storage info', () => {
    assert.ok(swiftWv.includes('srv.onExportFile'), 'missing srv.onExportFile wiring');
    assert.ok(swiftWv.includes('UIDocumentPickerViewController'), 'missing UIDocumentPickerViewController');
    assert.ok(swiftWv.includes('volumeAvailableCapacityForImportantUsageKey'), 'missing APFS available capacity query');
    assert.ok(swiftWv.includes('refreshStorageInfo'), 'missing refreshStorageInfo bridge');
    assert.ok(swiftWv.includes('__anixIosStorageInfo'), 'missing initial __anixIosStorageInfo injection');
  });

  console.log('\n=== Android native LocalServer.kt & MainActivity.kt ===');
  const ktSrv = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/arigandores/anix/LocalServer.kt'), 'utf8');
  const ktMain = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/arigandores/anix/MainActivity.kt'), 'utf8');

  await check('Android LocalServer.kt tunes OkHttp pool and MainActivity.kt exposes StatFs downloadsStorageInfo', () => {
    assert.ok(ktSrv.includes('maxRequests = 96') && ktSrv.includes('maxRequestsPerHost = 24'), 'missing OkHttp dispatcher tuning');
    assert.ok(ktSrv.includes('ConnectionPool(32, 5, TimeUnit.MINUTES)'), 'missing OkHttp connection pool');
    assert.ok(ktSrv.includes('b.header("If-Range", it)'), 'missing If-Range forwarding');
    assert.ok(ktSrv.includes('ETag, Last-Modified'), 'missing ETag/Last-Modified expose header');
    assert.ok(ktMain.includes('fun downloadsStorageInfo(): String'), 'missing downloadsStorageInfo JS bridge');
    assert.ok(ktMain.includes('StatFs('), 'downloadsStorageInfo must use StatFs');
  });

  console.log('\n=== Download Manager & Storage cross-platform optimizations ===');
  const mgrSrc = fs.readFileSync(path.join(ROOT, 'public/js/downloads/manager.js'), 'utf8');
  const stSrc = fs.readFileSync(path.join(ROOT, 'public/js/downloads/storage.js'), 'utf8');

  await check('manager.js implements abort-aware sleepMs, adaptive HLS timeout, any-worker expansion, and O(1) MP4 queue', () => {
    assert.ok(mgrSrc.includes('function sleepMs(ms, signal)'), 'missing sleepMs helper');
    assert.ok(!mgrSrc.includes('await new Promise((r) => setTimeout(r,'), 'raw unabortable setTimeout sleep left in manager.js');
    assert.ok(mgrSrc.includes('adaptiveSegTimeout()'), 'missing adaptive HLS segment timeout');
    assert.ok(!mgrSrc.includes('workerId === 0 && targetRays > spawnedCount'), 'pool expansion should work from any worker');
    assert.ok(mgrSrc.includes('const minChunkBytes = Math.max('), 'missing adaptive MP4 chunk sizing');
    assert.ok(mgrSrc.includes('let rangeCursor = 0;') && mgrSrc.includes('const retryRanges = [];'), 'missing O(1) MP4 cursor queue');
    assert.ok(!mgrSrc.includes('pending.shift()'), 'MP4 worker must not use O(N) pending.shift()');
  });

  await check('storage.js integrates iOS/Android /__export and Electron chunked export with strict integrity checks', () => {
    assert.ok(stSrc.includes("window.anixIOS?.refreshStorageInfo?.()"), 'getStorageStats should trigger iOS storage refresh');
    assert.ok(stSrc.includes("fetch('/__export'"), 'exportBlobToDevice should POST to /__export on iOS/Android');
    assert.ok(stSrc.includes("'X-Relay-Key': relayKey"), 'native export must send X-Relay-Key');
    assert.ok(stSrc.includes('startExport') && stSrc.includes('writeExportChunk') && stSrc.includes('finishExport'), 'missing Electron chunked export');
    assert.ok(stSrc.includes("record.status !== 'completed'"), 'assembleExportBlob must reject incomplete records');
    assert.ok(mgrSrc.includes("rec.status !== 'completed'"), 'exportEpisode must reject incomplete records');
    assert.ok(stSrc.includes('awaitNativeSaved'), 'native export must wait for __anixSaved confirmation');
  });

  await check('iOS PiP, exportQueue, real storage measurement, Android streaming export, and .section-more touch target', () => {
    assert.ok(swiftSrv.includes('streamExportBody'), 'LocalServer.swift must stream export body to disk');
    assert.ok(swiftWv.includes('exportQueue') && swiftWv.includes('measureDirBytes'), 'WebViewController.swift missing exportQueue or measureDirBytes');
    const iosCss = fs.readFileSync(path.join(ROOT, 'ios/web/ios.css'), 'utf8');
    const iosShim = fs.readFileSync(path.join(ROOT, 'ios/web/shim.js'), 'utf8');
    assert.ok(iosCss.includes('.ios-pip'), 'ios.css missing .ios-pip rules');
    assert.ok(iosShim.includes('webkitpresentationmodechanged'), 'ios/web/shim.js missing webkitpresentationmodechanged listener');
    assert.ok(ktSrv.includes('handleExportStream'), 'LocalServer.kt must stream export body to disk');
    assert.ok(ktMain.includes('REQ_EXPORT') && ktMain.includes('exportPendingQueue'), 'MainActivity.kt missing REQ_EXPORT queue');
    const appCss = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
    assert.ok(/\.section-more\s*\{[^}]*min-height:\s*32px/.test(appCss), '.section-more must have min-height: 32px');
  });

  console.log('\n=== Node proxy server SSRF, DNS cache, and parallel segment benchmark ===');
  const srvSrc = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');

  await check('server/index.js caches DNS validation safely for 30s with bounded LRU size', () => {
    assert.ok(srvSrc.includes('DNS_CACHE_TTL_MS = 30000'), 'missing DNS cache TTL');
    assert.ok(srvSrc.includes('DNS_CACHE_MAX = 256'), 'missing DNS cache size cap');
    assert.ok(srvSrc.includes('dnsValidationCache'), 'missing dnsValidationCache');
  });

  await check('Live SSRF protection blocks loopback, metadata, and IPv6 loopback on /stream', async () => {
    const { start } = require('../server');
    const info = await start(0);
    try {
      for (const bad of [
        'http://127.0.0.1:80/secret',
        'http://169.254.169.254/latest/meta-data/',
        'http://localhost/admin',
        'http://[::1]/secret',
      ]) {
        const base = info.url.replace(/\/+$/, '');
        const res = await fetch(`${base}/stream?url=${encodeURIComponent(bad)}`);
        assert.strictEqual(res.status, 403, `expected 403 for ${bad}, got ${res.status}`);
      }
    } finally {
      info.server.close();
    }
  });

  await check('Parallel multi-segment benchmark beats sequential download with byte-exact integrity', async () => {
    const segCount = 12;
    const segSize = 64 * 1024;
    const latencyMs = 45;
    const segments = Array.from({ length: segCount }, (_, i) => {
      const b = Buffer.alloc(segSize, (i * 19 + 7) & 0xff);
      return b;
    });
    const expectedHash = crypto.createHash('sha256').update(Buffer.concat(segments)).digest('hex');

    const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    const cdn = http.createServer((req, res) => {
      const m = /^\/seg_(\d+)\.ts$/.exec(req.url || '');
      if (!m) { res.writeHead(404); return res.end(); }
      const idx = Number(m[1]);
      if (!segments[idx]) { res.writeHead(404); return res.end(); }
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': segSize });
        res.end(segments[idx]);
      }, latencyMs);
    });
    await new Promise((ok) => cdn.listen(0, '127.0.0.1', ok));
    const port = cdn.address().port;

    const getSeg = (idx) => new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: `/seg_${idx}.ts`, agent }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', reject);
    });

    try {
      // Sequential baseline (1 thread)
      const seqStart = Date.now();
      const seqParts = [];
      for (let i = 0; i < segCount; i++) seqParts.push(await getSeg(i));
      const seqMs = Date.now() - seqStart;

      // Parallel cursor-queue pool (6 rays, matching cross-platform HTTP/1.1 keep-alive cap)
      const parStart = Date.now();
      const parParts = new Array(segCount);
      let cursor = 0;
      const worker = async () => {
        while (cursor < segCount) {
          const idx = cursor++;
          parParts[idx] = await getSeg(idx);
        }
      };
      await Promise.all(Array.from({ length: 6 }, () => worker()));
      const parMs = Date.now() - parStart;

      const seqHash = crypto.createHash('sha256').update(Buffer.concat(seqParts)).digest('hex');
      const parHash = crypto.createHash('sha256').update(Buffer.concat(parParts)).digest('hex');
      assert.strictEqual(seqHash, expectedHash, 'sequential hash mismatch');
      assert.strictEqual(parHash, expectedHash, 'parallel hash mismatch');
      const speedup = seqMs / Math.max(1, parMs);
      console.log(`       benchmark: seq=${seqMs}ms, par(6x)=${parMs}ms, speedup=${speedup.toFixed(2)}x`);
      assert.ok(speedup >= 3.0, `expected >= 3.0x speedup, got ${speedup.toFixed(2)}x`);
    } finally {
      agent.destroy();
      cdn.close();
    }
  });

  console.log(`\nCROSS-PLATFORM TESTS: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
