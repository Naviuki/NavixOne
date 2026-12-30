'use strict';
// Unit- и контрактные тесты подсистемы загрузок оффлайн-серий (core.js, sw.js /__offline/ Range,
// иконки, Electron IPC, player.js оффлайн-режим, store.js).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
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

(async () => {
  const core = await import(pathToFileURL(path.join(ROOT, 'public/js/downloads/core.js')).href);

  console.log('=== downloads/core.js ===');

  await check('stripBom removes leading UTF-8 BOM', () => {
    assert.strictEqual(core.stripBom('\uFEFF#EXTM3U\n'), '#EXTM3U\n');
    assert.strictEqual(core.stripBom('#EXTM3U\n'), '#EXTM3U\n');
  });

  await check('formatBytes & formatSpeed format RU units cleanly', () => {
    assert.strictEqual(core.formatBytes(0), '0 Б');
    assert.strictEqual(core.formatBytes(512), '512 Б');
    assert.strictEqual(core.formatBytes(2048), '2 КБ');
    assert.strictEqual(core.formatBytes(12.3 * 1024 * 1024), '12,3 МБ');
    assert.strictEqual(core.formatBytes(215 * 1024 * 1024), '215 МБ');
    assert.strictEqual(core.formatBytes(1.6 * 1024 * 1024 * 1024), '1,60 ГБ');
    assert.strictEqual(core.formatSpeed(2.4 * 1024 * 1024), '2,4 МБ/с');
    assert.strictEqual(core.formatSpeed(0), '');
  });

  await check('sanitizeFilename prevents path traversal & illegal chars', () => {
    assert.strictEqual(core.sanitizeFilename('../../etc/passwd'), 'etc passwd');
    assert.strictEqual(core.sanitizeFilename('Anime: "Test" <1>?'), 'Anime Test 1');
    assert.strictEqual(core.sanitizeFilename('CON'), 'video');
    assert.strictEqual(core.sanitizeFilename('Клинок, рассекающий демонов'), 'Клинок, рассекающий демонов');
    assert.ok(core.sanitizeFilename('a'.repeat(300)).length <= 140);
  });

  await check('buildEpisodeFileName builds readable safe filename', () => {
    assert.strictEqual(
      core.buildEpisodeFileName('Провожающая в последний путь Фрирен', 1, '1080p', 'ts'),
      'Провожающая в последний путь Фрирен - 1 серия (1080p).ts',
    );
    assert.strictEqual(
      core.buildEpisodeFileName('Test/Show', 12, 'Default', '.mp4'),
      'Test Show - 12 серия.mp4',
    );
  });

  await check('makeDownloadId creates stable key', () => {
    const id = core.makeDownloadId(123, 45, 7, '1080p');
    assert.strictEqual(id, '123_45_7_1080p');
    assert.strictEqual(core.makeDownloadId('12/3', '4..5', '7', '720p'), '123_45_7_720p');
  });

  await check('normalizeStreamKind distinguishes HLS vs MP4', () => {
    assert.strictEqual(core.normalizeStreamKind('https://cdn.example/video/1080.m3u8?hash=abc'), 'hls');
    assert.strictEqual(core.normalizeStreamKind('https://kodik.example/stream:hls:manifest.m3u8'), 'hls');
    assert.strictEqual(core.normalizeStreamKind('https://cdn.example/file.mp4'), 'mp4');
  });

  await check('pickDownloadQuality respects lowest/highest/exact/fallback', () => {
    const avail = ['1080p', '480p', '720p'];
    assert.strictEqual(core.pickDownloadQuality(avail, 'lowest'), '480p');
    assert.strictEqual(core.pickDownloadQuality(avail, 'highest'), '1080p');
    assert.strictEqual(core.pickDownloadQuality(avail, 'ask'), '1080p');
    assert.strictEqual(core.pickDownloadQuality(avail, '720p'), '720p');
    assert.strictEqual(core.pickDownloadQuality(['480p', '1080p'], '720p'), '480p');
    assert.strictEqual(core.pickDownloadQuality([], 'highest'), null);
  });

  await check('proxiedStreamUrl encodes url/referer/cookie and avoids double-wrapping', () => {
    const s = core.proxiedStreamUrl('https://a.example/v.m3u8?x=1', 'https://ref.example/', 'a=b');
    assert.ok(s.startsWith('/stream?url='));
    assert.ok(s.includes('&referer='));
    assert.ok(s.includes('&cookie='));
    assert.strictEqual(core.proxiedStreamUrl(s, 'https://other.example/'), s);
  });

  await check('parseHlsPlaylist unwraps server-rewritten /stream?url=... URIs', () => {
    const rewritten = [
      '#EXTM3U',
      '#EXTINF:4.0,',
      `/stream?url=${encodeURIComponent('https://cdn.example/seg0.ts')}&referer=${encodeURIComponent('https://kodik.example/')}`,
      '#EXT-X-ENDLIST',
    ].join('\n');
    const p = core.parseHlsPlaylist(rewritten, 'https://kodik.example/list.m3u8');
    assert.strictEqual(p.valid, true);
    assert.strictEqual(p.segments[0].uri, 'https://cdn.example/seg0.ts');
  });

  await check('parseHlsPlaylist parses master playlist and sorts by bandwidth', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480',
      '480/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080',
      '1080/index.m3u8',
    ].join('\n');
    const p = core.parseHlsPlaylist(master, 'https://cdn.example/ep1/master.m3u8');
    assert.strictEqual(p.valid, true);
    assert.strictEqual(p.type, 'master');
    assert.strictEqual(p.variants.length, 2);
    assert.strictEqual(p.variants[0].uri, 'https://cdn.example/ep1/1080/index.m3u8');
    assert.strictEqual(p.variants[1].uri, 'https://cdn.example/ep1/480/index.m3u8');

    assert.strictEqual(core.pickHlsVariant(p.variants, 'highest').uri, 'https://cdn.example/ep1/1080/index.m3u8');
    assert.strictEqual(core.pickHlsVariant(p.variants, 'lowest').uri, 'https://cdn.example/ep1/480/index.m3u8');
    assert.strictEqual(core.pickHlsVariant(p.variants, '1080p').uri, 'https://cdn.example/ep1/1080/index.m3u8');
    assert.strictEqual(core.pickHlsVariant(p.variants, '720p').uri, 'https://cdn.example/ep1/480/index.m3u8');
    assert.strictEqual(core.pickHlsVariant(p.variants, '480p').uri, 'https://cdn.example/ep1/480/index.m3u8');
    assert.strictEqual(core.pickHlsVariant([{ bandwidth: 800, uri: 'lo' }, { bandwidth: 3000, uri: 'hi' }], 'lowest').uri, 'lo');
    assert.strictEqual(core.pickHlsVariant([{ bandwidth: 800, uri: 'lo' }, { bandwidth: 3000, uri: 'hi' }], 'highest').uri, 'hi');
    assert.strictEqual(core.pickHlsVariant([], 'highest'), null);
  });

  await check('parseHlsPlaylist handles BOM, MAP, KEY, BYTERANGE and relative URLs', () => {
    const media = '\uFEFF' + [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-MEDIA-SEQUENCE:10',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-KEY:METHOD=AES-128,URI="keys/k.bin",IV=0x01',
      '#EXTINF:4.5,',
      '#EXT-X-BYTERANGE:100@20',
      'seg1.m4s',
      '#EXTINF:5.0,',
      '#EXT-X-BYTERANGE:50',
      'seg1.m4s',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:3.0,',
      'seg2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const p = core.parseHlsPlaylist(media, 'https://cdn.example/hls/list.m3u8');
    assert.strictEqual(p.valid, true);
    assert.strictEqual(p.type, 'media');
    assert.strictEqual(p.initUri, 'https://cdn.example/hls/init.mp4');
    assert.strictEqual(p.segments.length, 3);
    assert.strictEqual(p.segments[0].seq, 10);
    assert.deepStrictEqual(p.segments[0].byteRange, { start: 20, end: 119, length: 100 });
    assert.deepStrictEqual(p.segments[1].byteRange, { start: 120, end: 169, length: 50 });
    assert.strictEqual(p.segments[0].key.uri, 'https://cdn.example/hls/keys/k.bin');
    assert.strictEqual(p.segments[2].key, null);
    assert.strictEqual(p.duration, 12.5);

    const invalid = core.parseHlsPlaylist('<html>not m3u8</html>', 'https://cdn.example/');
    assert.strictEqual(invalid.valid, false);
  });

  await check('rewriteOfflinePlaylist outputs valid VOD playlist with local MAP/KEY/segments', () => {
    const media = [
      '#EXTM3U',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXT-X-KEY:METHOD=AES-128,URI="k.key",IV=0xAA',
      '#EXTINF:4.2,',
      'a.ts',
      '#EXTINF:5.8,',
      'b.ts',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:2.0,',
      'c.ts',
    ].join('\n');
    const p = core.parseHlsPlaylist(media, 'https://cdn.example/list.m3u8');
    const rewritten = core.rewriteOfflinePlaylist(p, {
      segmentUrl: (i) => `/__offline/id1/seg_${i}.ts`,
      initUrl: '/__offline/id1/init.mp4',
      keyUrl: '/__offline/id1/enc.key',
    });
    assert.ok(rewritten.startsWith('#EXTM3U\n'));
    assert.ok(rewritten.includes('#EXT-X-PLAYLIST-TYPE:VOD'));
    assert.ok(rewritten.includes('#EXT-X-TARGETDURATION:6'));
    assert.ok(rewritten.includes('#EXT-X-MAP:URI="/__offline/id1/init.mp4"'));
    assert.ok(rewritten.includes('#EXT-X-KEY:METHOD=AES-128,URI="/__offline/id1/enc.key",IV=0xAA'));
    assert.ok(rewritten.includes('#EXT-X-KEY:METHOD=NONE'));
    assert.ok(rewritten.includes('/__offline/id1/seg_0.ts'));
    assert.ok(rewritten.includes('/__offline/id1/seg_2.ts'));
    assert.ok(rewritten.includes('#EXT-X-ENDLIST'));
  });

  await check('formatEta, countLabel, and estimateStorageState', () => {
    assert.strictEqual(core.formatEta(1000, 500), '~2 с');
    assert.strictEqual(core.formatEta(125 * 1000, 1000), '~2 м 5 с');
    assert.strictEqual(core.formatEta(3600 * 2 * 1000, 1000), '~2 ч 0 м');
    assert.strictEqual(core.countLabel(1, 'серия', 'серии', 'серий'), '1 серия');
    assert.strictEqual(core.countLabel(2, 'серия', 'серии', 'серий'), '2 серии');
    assert.strictEqual(core.countLabel(5, 'серия', 'серии', 'серий'), '5 серий');
    assert.strictEqual(core.countLabel(11, 'серия', 'серии', 'серий'), '11 серий');
    assert.strictEqual(core.countLabel(21, 'серия', 'серии', 'серий'), '21 серия');
    const st = core.estimateStorageState(200, 800, 1000);
    assert.strictEqual(st.ratio, 0.2);
  });

  console.log('\n=== sw.js /__offline/ & Range ===');
  const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');

  await check('sw.js preserves navix-offline-media-v1 across activate & CLEAR_ALL_CACHES', () => {
    assert.ok(swSrc.includes("const OFFLINE_CACHE_NAME = 'navix-offline-media-v1';"));
    assert.ok(swSrc.includes('OFFLINE_CACHE_NAME'));
    assert.ok(/ACTIVE_CACHES\s*=\s*new Set\([^)]*OFFLINE_CACHE_NAME/.test(swSrc));
    assert.ok(swSrc.includes('includeOffline || k !== OFFLINE_CACHE_NAME'));
  });

  await check('sw.js handles /__offline/ BEFORE skipping range requests', () => {
    const offIdx = swSrc.indexOf("url.pathname.startsWith('/__offline/')");
    const rngIdx = swSrc.indexOf("if (req.headers.has('range')) return;");
    assert.ok(offIdx > 0 && rngIdx > 0 && offIdx < rngIdx, '/__offline/ must run before range bypass');
  });

  await check('sw.js serveOfflineAsset supports 200, 206 (closed/open/suffix), 404, 416', async () => {
    const match = swSrc.match(/async function serveOfflineAsset[\s\S]*?\n\}/);
    assert.ok(match, 'serveOfflineAsset not found');
    const payload = Buffer.from('abcdefghijklmnopqrstuvwxyz');
    const store = new Map([['/__offline/test/video.mp4', new Response(payload, { status: 200, headers: { 'Content-Type': 'video/mp4' } })]]);
    const sandbox = {
      OFFLINE_CACHE_NAME: 'navix-offline-media-v1',
      Response,
      caches: {
        async open() {
          return {
            async match(k) {
              const r = store.get(k);
              return r ? r.clone() : undefined;
            },
          };
        },
      },
    };
    const fn = vm.runInNewContext(`(${match[0]})`, sandbox);

    const r404 = await fn({ headers: new Headers() }, new URL('http://localhost/__offline/test/missing.mp4'));
    assert.strictEqual(r404.status, 404);

    const r200 = await fn({ headers: new Headers() }, new URL('http://localhost/__offline/test/video.mp4'));
    assert.strictEqual(r200.status, 200);
    assert.strictEqual(await r200.text(), 'abcdefghijklmnopqrstuvwxyz');

    const r206 = await fn({ headers: new Headers({ range: 'bytes=0-9' }) }, new URL('http://localhost/__offline/test/video.mp4'));
    assert.strictEqual(r206.status, 206);
    assert.strictEqual(r206.headers.get('content-range'), 'bytes 0-9/26');
    assert.strictEqual(r206.headers.get('content-length'), '10');
    assert.strictEqual(await r206.text(), 'abcdefghij');

    const rOpen = await fn({ headers: new Headers({ range: 'bytes=20-' }) }, new URL('http://localhost/__offline/test/video.mp4'));
    assert.strictEqual(rOpen.status, 206);
    assert.strictEqual(await rOpen.text(), 'uvwxyz');

    const rSuf = await fn({ headers: new Headers({ range: 'bytes=-4' }) }, new URL('http://localhost/__offline/test/video.mp4'));
    assert.strictEqual(rSuf.status, 206);
    assert.strictEqual(await rSuf.text(), 'wxyz');

    const r416 = await fn({ headers: new Headers({ range: 'bytes=100-200' }) }, new URL('http://localhost/__offline/test/video.mp4'));
    assert.strictEqual(r416.status, 416);
  });

  console.log('\n=== Integration contracts ===');

  await check('All icons referenced by downloads UI exist in public/icons/', () => {
    const files = [
      'public/js/downloads/ui.js',
      'public/js/screens/downloads.js',
      'public/js/screens/episodes.js',
    ];
    const missing = [];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      for (const m of src.matchAll(/['"](ic_[a-z0-9_]+)['"]/g)) {
        const iconPath = path.join(ROOT, 'public/icons', `${m[1]}.svg`);
        if (!fs.existsSync(iconPath)) missing.push(`${f}: ${m[1]}`);
      }
    }
    assert.deepStrictEqual(missing, []);
  });

  await check('Electron main.js & preload.js expose all 4 downloads IPC handlers', () => {
    const main = fs.readFileSync(path.join(ROOT, 'electron/main.js'), 'utf8');
    const preload = fs.readFileSync(path.join(ROOT, 'electron/preload.js'), 'utf8');
    for (const ch of ['downloads-storage-info', 'downloads-save-blob', 'downloads-choose-dir', 'downloads-open-dir']) {
      assert.ok(main.includes(`'${ch}'`), `main.js missing ${ch}`);
      assert.ok(preload.includes(`'${ch}'`), `preload.js missing ${ch}`);
    }
    assert.ok(preload.includes("exposeInMainWorld('anixDownloads'"));
  });

  await check('store.js contains DOWNLOAD_* defaults including DOWNLOAD_RAYS & DOWNLOAD_ADAPTIVE_HOST', () => {
    const store = fs.readFileSync(path.join(ROOT, 'public/js/store.js'), 'utf8');
    for (const k of ['DOWNLOAD_METHOD', 'DOWNLOAD_QUALITY', 'DOWNLOAD_ASK_QUALITY', 'DOWNLOAD_CONCURRENCY', 'DOWNLOAD_EXPORT_DIR', 'DOWNLOAD_RAYS', 'DOWNLOAD_ADAPTIVE_HOST']) {
      assert.ok(store.includes(`${k}:`), `store.js missing ${k}`);
    }
  });

  await check('server/index.js forwards If-Range and exposes ETag & Last-Modified', () => {
    const srv = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
    assert.ok(srv.includes("'if-range'") || srv.includes('if-range'), 'server missing If-Range forwarding');
    assert.ok(srv.includes('If-Range'), 'server missing If-Range header set');
    assert.ok(srv.includes('ETag') && srv.includes('Last-Modified'), 'server missing ETag/Last-Modified exposure');
  });

  console.log('\n=== Multi-connection acceleration (Prism-style) ===');

  await check('normalizeRaysCount handles auto, clamping, and invalid values', () => {
    assert.strictEqual(core.normalizeRaysCount('auto', { isMobile: false }), 8);
    assert.strictEqual(core.normalizeRaysCount('auto', { isMobile: true }), 6);
    assert.strictEqual(core.normalizeRaysCount(null, { isMobile: false }), 8);
    assert.strictEqual(core.normalizeRaysCount(12), 12);
    assert.strictEqual(core.normalizeRaysCount(99), 16);
    assert.strictEqual(core.normalizeRaysCount(0), 8);
    assert.strictEqual(core.normalizeRaysCount('bad'), 8);
  });

  await check('extractHost unwraps /stream?url=... and lowercases hostname', () => {
    assert.strictEqual(core.extractHost('https://CDN.Example.COM/video.mp4'), 'cdn.example.com');
    assert.strictEqual(
      core.extractHost(`/stream?url=${encodeURIComponent('https://Media.Anilibria.Top/hls/1080.m3u8')}`),
      'media.anilibria.top',
    );
    assert.strictEqual(core.extractHost('not a url'), '');
  });

  await check('createDynamicRanges covers exact byte range without gaps or overlaps', () => {
    const total = 10 * 1024 * 1024 + 137;
    const ranges = core.createDynamicRanges(total, 8, 256 * 1024);
    assert.strictEqual(ranges.length, 8);
    let cursor = 0;
    for (const r of ranges) {
      assert.strictEqual(r.start, cursor);
      assert.ok(r.end >= r.start);
      cursor = r.end + 1;
    }
    assert.strictEqual(cursor, total);

    const small = core.createDynamicRanges(400 * 1024, 8, 256 * 1024);
    assert.strictEqual(small.length, 1);
    assert.strictEqual(small[0].start, 0);
    assert.strictEqual(small[0].end, 400 * 1024 - 1);
  });

  await check('stealHalfRange splits largest remaining tail cleanly without gaps/overlaps', () => {
    const total = 4 * 1024 * 1024;
    const ranges = core.createDynamicRanges(total, 2, 256 * 1024);
    ranges[0].state = 'done';
    ranges[0].downloaded = ranges[0].end - ranges[0].start + 1;
    ranges[1].state = 'active';
    ranges[1].downloaded = 512 * 1024;

    const stolen = core.stealHalfRange(ranges, 256 * 1024);
    assert.ok(stolen, 'expected a stolen range');
    const ordered = ranges.slice().sort((a, b) => a.start - b.start);
    let cursor = 0;
    for (const r of ordered) {
      assert.strictEqual(r.start, cursor);
      assert.ok(r.end >= r.start);
      cursor = r.end + 1;
    }
    assert.strictEqual(cursor, total);

    // Tiny remaining chunk cannot be split
    const tiny = [{ id: 0, start: 0, end: 300 * 1024 - 1, downloaded: 0, state: 'active' }];
    assert.strictEqual(core.stealHalfRange(tiny, 256 * 1024), null);
  });

  await check('computeHostConcurrency & recordHostOutcome adapt to 429/503 and recover', () => {
    let st = core.recordHostOutcome(null, { ok: false, status: 429, baseLimit: 8 });
    assert.ok(st.cap < 8 && st.cap >= 1, `expected throttled cap, got ${st.cap}`);
    assert.strictEqual(core.computeHostConcurrency(8, st, true), st.cap);
    assert.strictEqual(core.computeHostConcurrency(8, st, false), 8);

    const lowCap = st.cap;
    for (let i = 0; i < 10; i++) st = core.recordHostOutcome(st, { ok: true, status: 200, baseLimit: 8 });
    assert.strictEqual(st.cap, lowCap + 1);
  });

  await check('pushSpeedSample & buildSpeedSparklinePoints produce valid SVG coordinates', () => {
    let hist = [];
    for (let i = 1; i <= 40; i++) hist = core.pushSpeedSample(hist, i * 1000, 32);
    assert.strictEqual(hist.length, 32);
    assert.strictEqual(hist[0], 9000);
    const pts = core.buildSpeedSparklinePoints(hist, 200, 40);
    assert.ok(pts.line.includes(','), 'missing polyline points');
    assert.ok(pts.area.startsWith('M0,40 ') && pts.area.endsWith('Z'), 'invalid area path');
    assert.strictEqual(pts.peak, 40000);
    assert.ok(pts.avg > 0);
  });

  await check('summarizeSegmentStates downsamples preserving error, done, active, idle', () => {
    const states = ['done', 'done', 'active', 'idle', 'error', 'idle', 'done', 'done'];
    const buckets = core.summarizeSegmentStates(states, 4);
    assert.deepStrictEqual(buckets, ['done', 'active', 'error', 'done']);
  });

  await check('All named imports across downloads modules resolve cleanly', () => {
    const targets = [
      'public/js/downloads/core.js',
      'public/js/downloads/storage.js',
      'public/js/downloads/manager.js',
      'public/js/downloads/ui.js',
      'public/js/screens/downloads.js',
    ];
    const exportMap = new Map();
    const parseExports = (filePath) => {
      if (exportMap.has(filePath)) return exportMap.get(filePath);
      const src = fs.readFileSync(filePath, 'utf8');
      const set = new Set();
      for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) set.add(m[1]);
      for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const part of m[1].split(',')) {
          const clean = part.trim().split(/\s+as\s+/i).pop().trim();
          if (clean) set.add(clean);
        }
      }
      exportMap.set(filePath, set);
      return set;
    };
    const missing = [];
    for (const rel of targets) {
      const abs = path.join(ROOT, rel);
      const src = fs.readFileSync(abs, 'utf8');
      for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
        const dep = path.resolve(path.dirname(abs), m[2]);
        if (!fs.existsSync(dep)) { missing.push(`${rel}: missing file ${m[2]}`); continue; }
        const exps = parseExports(dep);
        for (const raw of m[1].split(',')) {
          const name = raw.trim().split(/\s+as\s+/i)[0].trim();
          if (name && !exps.has(name)) missing.push(`${rel}: ${m[2]} missing export '${name}'`);
        }
      }
    }
    assert.deepStrictEqual(missing, []);
  });

  await check('player.js bypasses /stream for /__offline/ and blob: URLs and supports kind hint', () => {
    const player = fs.readFileSync(path.join(ROOT, 'public/js/player.js'), 'utf8');
    assert.ok(player.includes('/^\\/__offline\\//.test(url)'));
    assert.ok(player.includes("kind === 'hls'"));
    assert.ok(player.includes('dm.getOfflinePlayback'));
    assert.ok(player.includes('_offlineRevoke'));
  });

  await check('storage.js replaces /__offline/ URIs in Blob manifest fallback', () => {
    const st = fs.readFileSync(path.join(ROOT, 'public/js/downloads/storage.js'), 'utf8');
    assert.ok(st.includes('line.includes(base)'));
    assert.ok(!/const out = \[\];[\s\S]{0,160}const out = \[\];/.test(st), 'duplicate const out');
  });

  await check('app.css supports data-glass & live animations for downloads manager, settings, and switches', () => {
    const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
    let depth = 0;
    for (const ch of css) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    assert.strictEqual(depth, 0, `CSS brace mismatch: ${depth}`);
    for (const sel of ['.dls-hero', '.dls-card', '.dls-kpi', '.dls-seg', '.dls-seg-btn.is-active', '.dls-btn.is-primary', '.dlp-panel', '.dl-item', '.switch span', '.fold-inner', '.scale-step', '.scale-reset']) {
      assert.ok(css.includes(sel), `missing selector ${sel}`);
    }
    assert.ok(css.includes('@keyframes dl-bar-shimmer'), 'missing dl-bar-shimmer animation');
    assert.ok(css.includes('@keyframes dl-live-dot'), 'missing dl-live-dot animation');
    assert.ok(css.includes('@keyframes dl-item-in'), 'missing dl-item-in animation');
    assert.ok(css.includes('@keyframes dl-drawer-in'), 'missing dl-drawer-in animation');
    assert.ok(css.includes('@keyframes dl-arrow-bob'), 'missing dl-arrow-bob animation');
    // Check bottom clearance on .dls-root so floating dock never overlaps
    assert.ok(css.includes('calc(var(--bottomnav-h, 0px) + 96px'), 'missing .dls-root bottom dock clearance');
    // Extended Settings data-glass selectors
    for (const sel of ['.pui-toggle', '.pui-tpl-row', '.pui-subtab:not(.on)', '.pui-subtab.on', '.pui-input', '.pui-code-area', '.nav-ed-row', '.nav-ed-step', '.glass-tint-box']) {
      assert.ok(css.includes(sel), `missing extended glass selector ${sel}`);
    }
  });

  await check('storage.js caches mediaCachePromise and resets it on clearAllOfflineStorage', () => {
    const st = fs.readFileSync(path.join(ROOT, 'public/js/downloads/storage.js'), 'utf8');
    assert.ok(st.includes('let mediaCachePromise = null;'), 'missing mediaCachePromise cache');
    assert.ok(st.includes('if (!mediaCachePromise)'), 'openMediaCache must reuse cached promise');
    const clearIdx = st.indexOf('export async function clearAllOfflineStorage');
    assert.ok(clearIdx > 0, 'missing clearAllOfflineStorage');
    const clearBody = st.slice(clearIdx, clearIdx + 600);
    assert.ok(clearBody.includes('mediaCachePromise = null'), 'clearAllOfflineStorage must reset mediaCachePromise');
  });

  await check('server/index.js uses zero-copy Buffer view in handleStream', () => {
    const srv = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
    assert.ok(
      srv.includes('Buffer.from(value.buffer, value.byteOffset, value.byteLength)'),
      'handleStream should avoid per-chunk Buffer copy',
    );
  });

  await check('manager.js uses HLS write pipelining, soft retries, and MP4 tail stealing', () => {
    const mgr = fs.readFileSync(path.join(ROOT, 'public/js/downloads/manager.js'), 'utf8');
    assert.ok(mgr.includes('const pendingWrites = new Set()'), 'missing HLS pendingWrites pipeline');
    assert.ok(mgr.includes('enqueueWrite('), 'missing enqueueWrite helper');
    assert.ok(mgr.includes('const segAttempts = new Map()'), 'missing HLS soft retry map');
    assert.ok(mgr.includes('const hasSplittableTail = ()'), 'missing MP4 hasSplittableTail guard');
    assert.ok(mgr.includes('!hasQueuedRanges() && !hasSplittableTail()'), 'recovered MP4 workers must stay alive for splittable tails');
  });

  await check('ui.js uses ic_download on manager button, clamps popover, and memoizes static prefs', () => {
    const ui = fs.readFileSync(path.join(ROOT, 'public/js/downloads/ui.js'), 'utf8');
    const btnMatch = ui.match(/const openMgrBtn = h\([\s\S]{0,280}Открыть менеджер/);
    assert.ok(btnMatch, 'openMgrBtn not found');
    assert.ok(btnMatch[0].includes("icon('ic_download'"), 'openMgrBtn must use ic_download');
    assert.ok(!btnMatch[0].includes('ic_download_done'), 'openMgrBtn must not use ic_download_done');
    assert.ok(ui.includes('const maxRight = Math.max(12, window.innerWidth - popW - 12);'), 'desktop popover right offset must clamp to viewport');
    assert.ok(ui.includes('grabber.hidden = false;') && ui.includes('grabber.hidden = true;'), 'sheet grabber must toggle cleanly on resize');
    assert.ok(ui.includes('if (staticKeyNow() !== lastStaticKey) paintStatic();'), 'downloadsSection must memoize static pref sync');
  });

  await check('All named imports across public/js/**/*.js resolve cleanly', () => {
    const walk = (dir) => {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (entry.name.endsWith('.js')) out.push(full);
      }
      return out;
    };
    const exportMap = new Map();
    const parseExports = (filePath) => {
      if (exportMap.has(filePath)) return exportMap.get(filePath);
      const src = fs.readFileSync(filePath, 'utf8');
      const set = new Set();
      for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) set.add(m[1]);
      for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const part of m[1].split(',')) {
          const clean = part.trim().split(/\s+as\s+/i).pop().trim();
          if (clean) set.add(clean);
        }
      }
      exportMap.set(filePath, set);
      return set;
    };
    const missing = [];
    for (const abs of walk(path.join(ROOT, 'public/js'))) {
      const src = fs.readFileSync(abs, 'utf8');
      const rel = path.relative(ROOT, abs);
      for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
        const dep = path.resolve(path.dirname(abs), m[2]);
        if (!fs.existsSync(dep)) { missing.push(`${rel}: missing file ${m[2]}`); continue; }
        const exps = parseExports(dep);
        for (const raw of m[1].split(',')) {
          const name = raw.trim().split(/\s+as\s+/i)[0].trim();
          if (name && !exps.has(name)) missing.push(`${rel}: ${m[2]} missing export '${name}'`);
        }
      }
    }
    assert.deepStrictEqual(missing, []);
  });

  await check('Topbar downloads button is enlarged with white inner icon in dark theme', () => {
    const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
    const ui = fs.readFileSync(path.join(ROOT, 'public/js/downloads/ui.js'), 'utf8');
    assert.ok(css.includes('.dl-topbar-btn.has-active { color: #fff; }'), 'missing white active icon color');
    assert.ok(css.includes('width: 46px;') && css.includes('height: 46px;'), 'missing enlarged .dl-topbar-btn dimensions');
    assert.ok(css.includes('.dl-topbar-ic {') && css.includes('color: #fff;'), 'missing white .dl-topbar-ic');
    assert.ok(css.includes('#season-tab-snow'), 'missing #season-tab-snow CSS rule');
    assert.ok(ui.includes('size: 36, stroke: 2.5'), 'circularProgressRing should use size 36 / stroke 2.5');
    assert.ok(!ui.includes('ic_download_done'), 'ui.js must use ic_download instead of ic_download_done');
    const eps = fs.readFileSync(path.join(ROOT, 'public/js/screens/episodes.js'), 'utf8');
    assert.ok(!eps.includes('ic_download_done'), 'episodes.js must use ic_download instead of ic_download_done');
    const mgr = fs.readFileSync(path.join(ROOT, 'public/js/downloads/manager.js'), 'utf8');
    assert.ok(/rec\.status = 'completed';[\s\S]{0,260}emit\(true\);[\s\S]{0,120}if \(rec\.exportMode/.test(mgr), 'manager.js must emit immediately on completion before export');
  });

  await check('tab-snow.js capsule geometry, drift relaxation, and sweeping physics work cleanly', async () => {
    const tsnow = await import(pathToFileURL(path.join(ROOT, 'public/js/tab-snow.js')).href);
    // Flat middle of pill has y=0, rounded ends curve smoothly downward
    assert.strictEqual(tsnow.computeCapsuleRidgeY(150, 300, 46), 0);
    assert.ok(tsnow.computeCapsuleRidgeY(4, 300, 46) > 8);
    assert.ok(tsnow.computeCapsuleRidgeY(296, 300, 46) > 8);

    const cap = tsnow.createDriftProfile(320, 46, { maxH: 10, seed: 1 });
    assert.strictEqual(cap[0], 0);
    assert.strictEqual(cap[cap.length - 1], 0);
    const mid = cap[Math.floor(cap.length / 2)];
    assert.ok(mid > 5 && mid <= 10.5, `unexpected mid drift cap: ${mid}`);

    const h = Float32Array.from(cap);
    const before = h[Math.floor(h.length / 2)];
    // Touching the panel center (py = 24px down inside a 46px tabbar) MUST NOT match or sweep snow
    assert.strictEqual(tsnow.isPointOnSnow(h, 160, 24, 0, 320, 46, { padY: 7 }), false, 'panel tap must not hit snow');
    // Touching the snow crest itself MUST match
    assert.strictEqual(tsnow.isPointOnSnow(h, 160, -2, 0, 320, 46, { padY: 4 }), true, 'snow crest touch must hit snow');
    const sweptMiss = tsnow.sweepSnowColumn(h, cap, 160, 24, 0.85, 1, { py: 24, top: 0, width: 320, height: 46, padY: 7 });
    assert.strictEqual(sweptMiss, 0, 'sweeping on panel below snow must remove 0 snow');

    const swept = tsnow.sweepSnowColumn(h, cap, 160, 24, 0.85, 1, { py: -2, top: 0, width: 320, height: 46, padY: 4 });
    assert.ok(swept > 1, 'sweep on snow crest should remove snow');
    assert.ok(h[Math.floor(h.length / 2)] < before * 0.5, 'center bin should be carved down');
    // Fully cleared center no longer counts as snow
    h[Math.floor(h.length / 2)] = 0;
    assert.strictEqual(tsnow.isPointOnSnow(h, 160, -1, 0, 320, 46, { padY: 4 }), false);

    // Relaxation lowers artificial spikes
    const spike = new Float32Array(cap.length);
    spike[20] = 10;
    tsnow.relaxSnowHeights(spike, cap, 1, 0.3);
    assert.ok(spike[20] < 10 && spike[21] > 0, 'relaxation must smooth spike into neighbor');

    // Verify glass-off borderless CSS rules cover tabbars, dock/capsule nav, search circle, and quick-continue
    const css = fs.readFileSync(path.join(ROOT, 'public/css/app.css'), 'utf8');
    assert.ok(css.includes(':root[data-glass="off"]'), 'missing glass-off selector');
    for (const sel of ['.tabbar', '#bottomnav .dock-pill', '#bottomnav .dock-search-btn', '.qc-card', '.qc-pin.on', '.qc-play']) {
      const idx = css.lastIndexOf('border-color: transparent !important;');
      assert.ok(idx > 0 && css.slice(idx - 480, idx).includes(sel), `glass-off rule missing ${sel}`);
    }
  });

  await check('manager.js uses O(1) HLS cursor queue, parallel init/key, deferred doneSegments, soft MP4 retries, and SW bypass', () => {
    const src = fs.readFileSync(path.join(ROOT, 'public/js/downloads/manager.js'), 'utf8');
    assert.ok(src.includes("'X-Navix-Bypass-SW': '1'"), 'missing SW bypass header');
    assert.ok(!src.includes('pendingQueue.shift()'), 'HLS queue must not use O(N) pendingQueue.shift()');
    assert.ok(src.includes('nextCursor') && src.includes('retryQueue'), 'HLS queue must use monotonic cursor + retryQueue');
    assert.ok(src.includes('Promise.all(setupTasks)'), 'init.mp4 and enc.key should fetch in parallel');
    assert.ok(src.includes('flushDoneMeta'), 'doneSegments should be serialized lazily via flushDoneMeta');
    assert.ok(src.includes('flushMap'), 'HLS map summary should be throttled');
    assert.ok(src.includes('maybeExpandPool'), 'HLS worker pool should expand dynamically when rays increase');
    assert.ok(src.includes('maxPendingWrites = isMobileRuntime() ? 4 : 6'), 'bounded write pipeline should scale for desktop/mobile');
    assert.ok(src.includes('rangeAttempts'), 'MP4 range worker should support soft transient retries');
  });

  await check('storage.js batches parallel reads, ui.js memoizes done list and footer, tab-snow.js caches gradient', () => {
    const storageSrc = fs.readFileSync(path.join(ROOT, 'public/js/downloads/storage.js'), 'utf8');
    assert.ok(storageSrc.includes('READ_BATCH_SIZE = 12'), 'storage.js missing batch read constant');
    assert.ok((storageSrc.match(/Promise\.all\(/g) || []).length >= 2, 'storage.js should batch both fallback HLS and export reads');

    const uiSrc = fs.readFileSync(path.join(ROOT, 'public/js/downloads/ui.js'), 'utf8');
    assert.ok(uiSrc.includes('lastDoneKey'), 'toggleDownloadsPanel should memoize completed rows');
    assert.ok(uiSrc.includes('lastToolbarKey'), 'toggleDownloadsPanel should memoize toolbar buttons');
    assert.ok(uiSrc.includes('footBarFill.style.width'), 'toggleDownloadsPanel should patch footer bar in place');

    const snowSrc = fs.readFileSync(path.join(ROOT, 'public/js/tab-snow.js'), 'utf8');
    assert.ok(snowSrc.includes('drift._gradKey') && snowSrc.includes('drift._grad'), 'tab-snow.js should cache linear gradient');
  });

  await check('sw.js bypasses download-manager fetches and streams offline ranges via Blob.slice', () => {
    const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    assert.ok(swSrc.includes("req.headers.get('x-navix-bypass-sw') === '1'"), 'sw.js missing bypass header check');
    assert.ok(swSrc.includes('await hit.blob()') && swSrc.includes('blob.slice('), 'serveOfflineAsset should use Blob.slice');
    assert.ok(!swSrc.includes('const buf = await hit.arrayBuffer()'), 'serveOfflineAsset should not buffer whole MP4 via arrayBuffer()');
  });

  await check('Node, Android, and iOS local servers expose ETag/Last-Modified, forward If-Range, and tune concurrency', () => {
    const nodeSrv = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
    assert.ok(nodeSrv.includes('STREAM_CORS_HEADERS'), 'server/index.js missing hoisted STREAM_CORS_HEADERS');
    assert.ok(nodeSrv.includes('BROTLI_PARAM_QUALITY]: 4'), 'server/index.js should use brotli quality 4');
    assert.ok(nodeSrv.includes("Buffer.from(value.buffer, value.byteOffset, value.byteLength)"), 'server/index.js should keep zero-copy stream writes');

    const kt = fs.readFileSync(path.join(ROOT, 'android/app/src/main/java/com/arigandores/anix/LocalServer.kt'), 'utf8');
    assert.ok(kt.includes('maxRequests = 96') && kt.includes('maxRequestsPerHost = 24'), 'LocalServer.kt missing tuned OkHttp dispatcher');
    assert.ok(kt.includes('ConnectionPool(32, 5, TimeUnit.MINUTES)'), 'LocalServer.kt missing tuned connection pool');
    assert.ok(kt.includes('b.header("If-Range", it)'), 'LocalServer.kt missing If-Range forwarding');
    assert.ok(kt.includes('Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified'), 'LocalServer.kt missing ETag/Last-Modified expose header');

    const sw = fs.readFileSync(path.join(ROOT, 'ios/AnixApp/LocalServer.swift'), 'utf8');
    assert.ok(sw.includes('streamCfg.httpMaximumConnectionsPerHost = 16'), 'LocalServer.swift missing stream connection cap');
    assert.ok(sw.includes('streamCfg.timeoutIntervalForRequest = 15'), 'LocalServer.swift missing tightened stream timeout');
    assert.ok(sw.includes('forHTTPHeaderField: "If-Range"'), 'LocalServer.swift missing If-Range forwarding');
    assert.ok(sw.includes('Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified'), 'LocalServer.swift missing ETag/Last-Modified expose header');
    assert.ok(sw.includes('private static let m3u8UriRegex'), 'LocalServer.swift should hoist m3u8UriRegex');
  });

  console.log(`\nDOWNLOADS TESTS: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
