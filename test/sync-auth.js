'use strict';
// Автоматизированные модульные тесты синхронизации прогресса, авторизации/API и Service Worker v5.
// Запускаются напрямую через Node.js без Electron и без внешних сетевых запросов:
//   node test/sync-auth.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');

function makeStorage() {
  const m = new Map();
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
    setItem: (k, v) => { m.set(String(k), String(v)); },
    removeItem: (k) => { m.delete(String(k)); },
    clear: () => { m.clear(); },
  };
}

class FakeWindow extends EventTarget {
  constructor() {
    super();
    this.location = { origin: 'http://127.0.0.1:3000', protocol: 'http:', hostname: '127.0.0.1', href: 'http://127.0.0.1:3000/' };
    this.__anixSyncTiming = { push: 20, pushPip: 20, quick: 10, pullGap: 0, pullEvery: 999999, timeout: 1000, retry: 40, retryMax: 200, leave: 50 };
    this.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  }
}

class FakeDocument extends EventTarget {
  constructor() {
    super();
    this.visibilityState = 'visible';
    this.documentElement = {
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
      dataset: {},
      style: { setProperty() {} },
    };
    this.head = { appendChild() {} };
  }
}

const fakeWindow = new FakeWindow();
const fakeDoc = new FakeDocument();
const localStorage = makeStorage();
const sessionStorage = makeStorage();

globalThis.window = fakeWindow;
globalThis.document = fakeDoc;
globalThis.localStorage = localStorage;
globalThis.sessionStorage = sessionStorage;
globalThis.location = fakeWindow.location;
globalThis.matchMedia = fakeWindow.matchMedia;
globalThis.HTMLVideoElement = class HTMLVideoElement {};
if (!globalThis.navigator) {
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true, userAgent: 'NavixTest/1.2.9' }, configurable: true });
} else {
  Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
}
globalThis.CustomEvent = class CustomEvent extends Event {
  constructor(type, init = {}) { super(type); this.detail = init.detail; }
};

let fetchHandler = async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (url, init) => fetchHandler(String(url), init || {});

let passed = 0;
let failed = 0;
const queue = [];
const test = (name, fn) => queue.push({ name, fn });

async function runTests() {
  const syncMerge = await import(pathToFileURL(path.join(ROOT, 'public/js/sync-merge.js')).href);
  const storeMod = await import(pathToFileURL(path.join(ROOT, 'public/js/store.js')).href);
  const apiMod = await import(pathToFileURL(path.join(ROOT, 'public/js/api.js')).href);
  const syncMod = await import(pathToFileURL(path.join(ROOT, 'public/js/sync.js')).href);

  const { mergeRelease, epKey, epAt, lastAt } = syncMerge;
  const { db, prefs } = storeMod;
  const { auth, A, ApiError, toMirror, resolveRefs } = apiMod;

  const resetAll = () => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('anixart.sync.url', 'https://sync.test.local');
    prefs.set('SYNC_HISTORY', true);
    auth.clear();
  };

  // --- sync-merge.js ---
  test('sync-merge: более свежая запись серии побеждает (savedAt / at)', () => {
    const k = epKey(462, 5);
    const local = { last: { position: 5, timestamp: 100 }, eps: { [k]: { playbackPosition: 120000, savedAt: 10000 } } };
    const remote = { last: { position: 6, timestamp: 200 }, eps: { [k]: { playbackPosition: 240000, savedAt: 20000 } } };
    const { rel, changed, lastChanged } = mergeRelease(local, remote);
    assert.equal(changed, true);
    assert.equal(lastChanged, true);
    assert.equal(rel.last.position, 6);
    assert.equal(rel.eps[k].playbackPosition, 240000);
  });

  test('sync-merge: устаревшая удалённая запись не перезаписывает локальную позицию', () => {
    const k = epKey(462, 5);
    const local = { last: { position: 7, at: 50000 }, eps: { [k]: { playbackPosition: 450000, at: 50000 } } };
    const remote = { last: { position: 5, at: 20000 }, eps: { [k]: { playbackPosition: 10000, at: 20000 } } };
    const { rel, changed, lastChanged } = mergeRelease(local, remote);
    assert.equal(changed, false);
    assert.equal(lastChanged, false);
    assert.equal(rel.last.position, 7);
    assert.equal(rel.eps[k].playbackPosition, 450000);
  });

  test('sync-merge: отметка из Anixart (markedAt в сек) корректно сравнивается с savedAt (мс)', () => {
    assert.equal(epAt({ markedAt: 1700000000 }), 1700000000000);
    assert.equal(lastAt({ timestamp: 1700000005 }), 1700000005000);
    const k = epKey(10, 1);
    const local = { eps: { [k]: { playbackPosition: 320000, savedAt: 1700000500000 } } };
    const oldMark = { eps: { [k]: { isWatched: true, markedAt: 1700000100 } } };
    const { rel, changed } = mergeRelease(local, oldMark);
    assert.equal(changed, false);
    assert.equal(rel.eps[k].playbackPosition, 320000);
  });

  // --- api.js / auth ---
  test('auth: save/profile/loggedIn/clear и событие auth-changed', () => {
    resetAll();
    let events = 0;
    const onAuth = () => { events++; };
    fakeWindow.addEventListener('auth-changed', onAuth);
    const before = events;
    auth.save('tok_abc', { id: 777, login: 'hero', avatar: 'https://cdn/a.png', extraSecret: 'drop' });
    assert.equal(auth.loggedIn, true);
    assert.equal(auth.token, 'tok_abc');
    assert.equal(auth.profileId, 777);
    assert.deepEqual(auth.profile, { id: 777, login: 'hero', avatar: 'https://cdn/a.png' });
    assert.ok(events > before);
    auth.clear();
    assert.equal(auth.loggedIn, false);
    assert.equal(auth.token, '');
    assert.equal(auth.profileId, 0);
    assert.equal(auth.profile, null);
    fakeWindow.removeEventListener('auth-changed', onAuth);
  });

  test('auth: signIn отправляет form-urlencoded без старого токена, signInByToken не кэшируется', async () => {
    resetAll();
    auth.save('old_tok', { id: 1, login: 'old' });
    const calls = [];
    fetchHandler = async (url, init) => {
      calls.push({ url, init });
      if (url.includes('auth/signIn')) return new Response(JSON.stringify({ code: 0, profileToken: { token: 'new_tok' }, profile: { id: 42 } }), { status: 200 });
      return new Response(JSON.stringify({ code: 0, profile: { id: 42 } }), { status: 200 });
    };
    const res = await A.signIn('u', 'p');
    assert.equal(res.profileToken.token, 'new_tok');
    assert.ok(!calls[0].url.includes('token=old_tok'), 'signIn не должен подставлять старый токен');
    assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(calls[0].init.body, 'login=u&password=p');

    await A.signInByToken('fresh_tok');
    await A.signInByToken('fresh_tok');
    assert.equal(calls.filter((c) => c.url.includes('profile/0')).length, 2, 'signInByToken обязан обходить кэш');
  });

  test('api: 401/403 выбрасывают ApiError без повторов, а 502/503 повторяются', async () => {
    resetAll();
    let count401 = 0;
    fetchHandler = async () => {
      count401++;
      return new Response(JSON.stringify({ code: 401, message: 'unauthorized' }), { status: 401 });
    };
    await assert.rejects(() => A.release(101), (e) => e instanceof ApiError && e.status === 401);
    assert.equal(count401, 1);

    let count502 = 0;
    fetchHandler = async () => {
      count502++;
      if (count502 < 3) return new Response('bad gateway', { status: 502 });
      return new Response(JSON.stringify({ code: 0, release: { id: 102 } }), { status: 200 });
    };
    const r = await A.release(102);
    assert.equal(r.release.id, 102);
    assert.equal(count502, 3);
  });

  test('api: toMirror переписывает хосты Anixart идемпотентно и resolveRefs чинит @id', () => {
    const m1 = toMirror('https://s.anixmirai.com/posters/1.jpg');
    assert.equal(m1, 'https://mirror-s.anixmirai.com/posters/1.jpg');
    assert.equal(toMirror(m1), m1);
    assert.equal(toMirror('https://example.com/a.jpg'), 'https://example.com/a.jpg');

    const obj = { items: [{ '@id': 1, name: 'A' }, 1] };
    const out = resolveRefs(obj);
    assert.equal(out.items[0], out.items[1]);
  });

  // --- sync.js ---
  test('sync: очередь изменений отправляется после входа и не теряется при 500', async () => {
    resetAll();
    syncMod.initSync();

    // Симулируем сбой сервера: очередь должна сохраниться
    const pushUrls = [];
    let failPush = true;
    fetchHandler = async (url, init) => {
      if (url.includes('/v1/pull')) {
        return new Response(JSON.stringify({ releases: {}, cursor: '1:0:', more: false, now: Date.now() }), { status: 200 });
      }
      if (url.includes('/v1/push')) {
        pushUrls.push({ url, body: JSON.parse(init.body), token: init.headers['X-Anix-Token'] });
        if (failPush) return new Response('server error', { status: 500 });
        return new Response(JSON.stringify({ ok: true, now: Date.now() }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    // Локальная история создана до входа
    db.putEpisode(20024, 462, 1, { playbackPosition: 95000, duration: 1440000, savedAt: Date.now() });
    auth.save('tok_sync_1', { id: 901, login: 'user1' });
    await new Promise((r) => setTimeout(r, 80));
    await syncMod.flush();
    assert.ok(pushUrls.length >= 1, 'ожидалась отправка на /v1/push');
    assert.equal(pushUrls[0].token, 'tok_sync_1');
    const dirtyAfterFail = JSON.parse(localStorage.getItem('anixart.sync.dirty') || '{}');
    assert.ok(dirtyAfterFail['20024'], 'при 500 запись обязана остаться в dirty-очереди');

    // Повтор после восстановления сервера — очередь должна очиститься
    failPush = false;
    await syncMod.flush();
    const dirtyAfterOk = JSON.parse(localStorage.getItem('anixart.sync.dirty') || '{}');
    assert.equal(dirtyAfterOk['20024'], undefined, 'после успешного /v1/push dirty-очередь должна очиститься');
  });

  test('sync: смена аккаунта изолирует dirty-очередь и не отправляет чужую историю', async () => {
    resetAll();
    const sentPids = [];
    fetchHandler = async (url, init) => {
      if (url.includes('/v1/pull')) {
        return new Response(JSON.stringify({ releases: {}, cursor: '1:0:', more: false, now: Date.now() }), { status: 200 });
      }
      if (url.includes('/v1/push')) {
        const b = JSON.parse(init.body);
        sentPids.push({ pid: b.pid, rids: Object.keys(b.releases || {}) });
        return new Response('offline', { status: 503 });
      }
      return new Response('{}', { status: 200 });
    };
    localStorage.setItem('anixart.sync.state', JSON.stringify({ owner: 1001, cursors: {}, skew: 0 }));
    localStorage.setItem('anixart.sync.dirty', JSON.stringify({ '555': { n: 1, all: true, keys: [] } }));
    auth.save('tok_user_2', { id: 2002, login: 'user2' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sentPids.some((s) => s.pid === 2002 && s.rids.includes('555')), false, 'чужой релиз 555 не должен уходить в аккаунт 2002');
  });

  test('sync: 403 блокирует повторные запросы до смены токена', async () => {
    resetAll();
    let calls = 0;
    fetchHandler = async () => {
      calls++;
      return new Response('forbidden', { status: 403 });
    };
    localStorage.setItem('anixart.sync.state', JSON.stringify({ owner: 3003, cursors: {}, skew: 0 }));
    localStorage.setItem('anixart.sync.dirty', JSON.stringify({ '777': { n: 1, all: true, keys: [] } }));
    db.putEpisode(777, 1, 1, { playbackPosition: 50000, duration: 1200000, savedAt: Date.now() });
    auth.save('tok_bad', { id: 3003, login: 'user3' });
    await new Promise((r) => setTimeout(r, 60));
    const afterFirst = calls;
    await syncMod.flush();
    await syncMod.syncPull({ force: true });
    assert.equal(calls, afterFirst, 'после 403 запросы с тем же токеном должны блокироваться');
  });

  // --- public/sw.js v5 ---
  test('sw.js v5: классификация HLS/прогрессивного видео, Range-байпас, лимиты и cache stats', async () => {
    const swCode = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    const listeners = {};
    const store = new Map();
    const cachesMock = {
      async open(name) {
        if (!store.has(name)) store.set(name, new Map());
        const map = store.get(name);
        return {
          async match(req) { return map.get(typeof req === 'string' ? req : req.url) || undefined; },
          async put(req, res) { map.set(typeof req === 'string' ? req : req.url, res); },
          async delete(req) { return map.delete(typeof req === 'string' ? req : req.url); },
          async keys() { return [...map.keys()].map((url) => ({ url })); },
        };
      },
      async keys() { return [...store.keys()]; },
      async delete(name) { return store.delete(name); },
    };
    const ctx = {
      URL, Request, Response, Headers, Map, Set, Array, Object, Math, Number, String, Date, Promise, Error, RegExp, AbortController, setTimeout, clearTimeout,
      console,
      caches: cachesMock,
      location: { origin: 'http://127.0.0.1:3000' },
      navigator: { onLine: true, connection: { effectiveType: '4g', saveData: false } },
      clients: { matchAll: async () => [], claim: async () => {} },
      registration: {},
      skipWaiting: async () => {},
      addEventListener: (type, fn) => { listeners[type] = fn; },
      fetch: async () => new Response('segment-bytes', { status: 200, headers: { 'Content-Type': 'video/mp2t', 'Content-Length': '13' } }),
    };
    ctx.self = ctx;
    vm.runInNewContext(swCode, ctx, { filename: 'public/sw.js' });

    const dispatchFetch = (url, headers = {}) => {
      let responded = false;
      let promise = null;
      const ev = {
        request: new Request(url, { method: 'GET', headers }),
        respondWith(p) { responded = true; promise = p; },
      };
      listeners.fetch(ev);
      return { responded, promise };
    };

    assert.equal(dispatchFetch('http://127.0.0.1:3000/stream?url=' + encodeURIComponent('https://cdn.example/video.mp4')).responded, false, 'прогрессивный mp4 не перехватывается');
    assert.equal(dispatchFetch('http://127.0.0.1:3000/stream?url=' + encodeURIComponent('https://cdn.example/seg1.ts'), { Range: 'bytes=0-100' }).responded, false, 'Range не перехватывается');
    assert.equal(dispatchFetch('http://127.0.0.1:3000/api/auth/signIn').responded, false, 'auth не перехватывается');
    assert.equal(dispatchFetch('http://127.0.0.1:3000/api/favorite/add/123').responded, false, 'мутирующий GET не перехватывается');

    const seg = dispatchFetch('http://127.0.0.1:3000/stream?url=' + encodeURIComponent('https://cdn.example/seg1.ts'));
    assert.equal(seg.responded, true, 'HLS сегмент должен кэшироваться');
    const segRes = await seg.promise;
    assert.equal(segRes.status, 200);

    // Повторное обращение — попадание в кэш
    const seg2 = dispatchFetch('http://127.0.0.1:3000/stream?url=' + encodeURIComponent('https://cdn.example/seg1.ts'));
    assert.equal((await seg2.promise).status, 200);

    let statsMsg = null;
    await new Promise((resolve) => {
      listeners.message({
        data: { type: 'GET_CACHE_STATS' },
        ports: [{ postMessage: (m) => { statsMsg = m; resolve(); } }],
        waitUntil: () => {},
      });
    });
    assert.equal(statsMsg.version, 'v5');
    assert.equal(statsMsg.entries.hlsSegments, 1);
    assert.equal(statsMsg.hlsHits, 1);
    assert.equal(statsMsg.hlsMisses, 1);
  });

  for (const t of queue) {
    try {
      await t.fn();
      passed++;
      console.log(`PASS  ${t.name}`);
    } catch (e) {
      failed++;
      console.error(`FAIL  ${t.name}\n  ${e.stack || e.message}`);
    }
  }
  console.log(`\nИтого: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

runTests().catch((e) => {
  console.error(e);
  process.exit(1);
});
