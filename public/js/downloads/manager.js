// Единый менеджер очереди загрузок NavixOne (MP4 и HLS, пауза/продолжение, чекпоинты, повторы, экспорт).
// Работает одинаково в вебе/PWA, Electron, Android и iOS поверх storage.js.
import { prefs } from '../store.js';
import { resolveEpisode } from '../player.js';
import {
  DEFAULT_MIN_CHUNK_BYTES,
  SAFETY_FREE_BYTES,
  buildEpisodeFileName,
  computeHostConcurrency,
  createDynamicRanges,
  estimateStorageState,
  extractHost,
  makeDownloadId,
  normalizeRaysCount,
  normalizeStreamKind,
  parseHlsPlaylist,
  pickDownloadQuality,
  pickHlsVariant,
  proxiedStreamUrl,
  pushSpeedSample,
  recordHostOutcome,
  rewriteOfflinePlaylist,
  stealHalfRange,
  summarizeSegmentStates,
} from './core.js';
import {
  assembleExportBlob,
  clearAllOfflineStorage,
  createOfflinePlaybackUrl,
  deleteAssetsById,
  deleteRecord,
  exportBlobToDevice,
  getAssetBlob,
  getStorageStats,
  listRecords,
  offlineAssetUrl,
  putAsset,
  putRecord,
} from './storage.js';

const listeners = new Set();
const records = new Map(); // id -> record
const controllers = new Map(); // id -> AbortController
const liveTelemetry = new Map(); // id -> { raysActive, raysTarget, host, hostCap, speedHistory, mapStates, mode }
const hostLimits = new Map(); // host -> { cap, okStreak, errStreak, throttledAt }
const metaSaveTimers = new Map(); // id -> timeout
let initPromise = null;
let lastEmitAt = 0;
let emitTimer = null;
let storageCache = { usedBytes: 0, freeBytes: null, quotaBytes: null, ratio: 0 };
let lastStorageCheckAt = 0;
let queueSeq = 0;

const isActiveStatus = (s) => s === 'queued' || s === 'preparing' || s === 'downloading';
const DL_FETCH_HEADERS = Object.freeze({ 'X-Navix-Bypass-SW': '1' });

function withBypassHeaders(extra) {
  return extra ? { ...DL_FETCH_HEADERS, ...extra } : DL_FETCH_HEADERS;
}

function isMobileRuntime() {
  return typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
}

function getTargetRays() {
  return normalizeRaysCount(prefs.get('DOWNLOAD_RAYS'), { isMobile: isMobileRuntime() });
}

function isAdaptiveHost() {
  return prefs.get('DOWNLOAD_ADAPTIVE_HOST') !== false;
}

function getHostCap(host, baseLimit) {
  if (!host || !isAdaptiveHost()) return baseLimit;
  return computeHostConcurrency(baseLimit, hostLimits.get(host), true);
}

function trackHostResult(host, ok, status, baseLimit) {
  if (!host || !isAdaptiveHost()) return baseLimit;
  const next = recordHostOutcome(hostLimits.get(host), { ok, status, baseLimit });
  hostLimits.set(host, next);
  return next.cap;
}

function computeUsedBytes() {
  let sum = 0;
  for (const r of records.values()) sum += Math.max(0, Number(r.downloadedBytes || 0));
  return sum;
}

function enrichRecord(r) {
  const lt = liveTelemetry.get(r.id);
  if (!lt) return { ...r, speedHistory: Array.isArray(r.speedHistory) ? r.speedHistory : [] };
  return {
    ...r,
    raysActive: lt.raysActive || 0,
    raysTarget: lt.raysTarget || 0,
    hostName: lt.host || '',
    hostCap: lt.hostCap || 0,
    transferMode: lt.mode || r.kind,
    speedHistory: lt.speedHistory ? lt.speedHistory.slice() : [],
    mapStates: lt.mapStates ? lt.mapStates.slice() : [],
  };
}

function buildSnapshot() {
  const active = [];
  const completed = [];
  let totalSpeedBps = 0;
  for (const r of records.values()) {
    if (r.status === 'completed') completed.push({ ...r });
    else {
      const enriched = enrichRecord(r);
      if (enriched.status === 'downloading') totalSpeedBps += Math.max(0, Number(enriched.speedBps || 0));
      active.push(enriched);
    }
  }
  active.sort((a, b) => {
    const ao = Number.isFinite(Number(a.queueOrder)) ? Number(a.queueOrder) : Number(a.createdAt || 0);
    const bo = Number.isFinite(Number(b.queueOrder)) ? Number(b.queueOrder) : Number(b.createdAt || 0);
    if (ao !== bo) return ao - bo;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
  completed.sort((a, b) => (b.completedAt || b.updatedAt || 0) - (a.completedAt || a.updatedAt || 0));
  const runningCount = active.filter((r) => r.status === 'preparing' || r.status === 'downloading').length;
  const queuedCount = active.filter((r) => r.status === 'queued').length;
  const pausedCount = active.filter((r) => r.status === 'paused').length;
  const errorCount = active.filter((r) => r.status === 'error').length;
  const usedBytes = computeUsedBytes();
  const storage = estimateStorageState(usedBytes, storageCache.freeBytes, storageCache.quotaBytes);
  return {
    active,
    completed,
    runningCount,
    queuedCount,
    pausedCount,
    errorCount,
    activeTotal: active.length,
    completedTotal: completed.length,
    totalSpeedBps,
    allPaused: active.length > 0 && runningCount === 0 && queuedCount === 0 && pausedCount > 0,
    usedBytes: storage.usedBytes,
    freeBytes: storage.freeBytes,
    quotaBytes: storage.quotaBytes,
    storageRatio: storage.ratio,
    raysSetting: prefs.get('DOWNLOAD_RAYS') || 'auto',
    targetRays: getTargetRays(),
    hostCaps: Object.fromEntries([...hostLimits.entries()].map(([h, s]) => [h, s.cap])),
  };
}

let lastFgState = '';
function syncNativeForeground(snap) {
  const fn = window.anixartNative?.setDownloadForeground;
  if (typeof fn !== 'function') return;
  const active = snap.runningCount > 0;
  const text = active
    ? (snap.runningCount === 1
      ? `Скачивается 1 серия${snap.queuedCount ? ` (в очереди: ${snap.queuedCount})` : ''}`
      : `Скачиваются серии: ${snap.runningCount}${snap.queuedCount ? ` (в очереди: ${snap.queuedCount})` : ''}`)
    : '';
  const key = `${active ? 1 : 0}:${text}`;
  if (key === lastFgState) return;
  lastFgState = key;
  try { fn(active, text); } catch { /* ignore */ }
}

function emit(immediate = false) {
  const now = Date.now();
  const fire = () => {
    emitTimer = null;
    lastEmitAt = Date.now();
    const snap = buildSnapshot();
    syncNativeForeground(snap);
    for (const fn of listeners) {
      try { fn(snap); } catch { /* ignore */ }
    }
    try { window.dispatchEvent(new CustomEvent('downloads-changed', { detail: snap })); } catch { /* ignore */ }
  };
  if (immediate || now - lastEmitAt >= 240) {
    if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; }
    fire();
  } else if (!emitTimer) {
    emitTimer = setTimeout(fire, 240 - (now - lastEmitAt));
  }
}

export async function refreshStorageStats() {
  const used = computeUsedBytes();
  const st = await getStorageStats(used, prefs.get('DOWNLOAD_EXPORT_DIR') || '');
  storageCache = {
    usedBytes: used,
    freeBytes: st.freeBytes,
    quotaBytes: st.quotaBytes,
    ratio: estimateStorageState(used, st.freeBytes, st.quotaBytes).ratio,
  };
  lastStorageCheckAt = Date.now();
  emit(true);
  return storageCache;
}

export function initDownloads() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const saved = await listRecords();
    for (const rec of saved) {
      if (!rec || !rec.id) continue;
      // Незавершённые задачи после перезапуска безопасно ставим на паузу (чекпоинты сохранены)
      if (rec.status === 'downloading' || rec.status === 'preparing' || rec.status === 'queued') {
        rec.status = 'paused';
        rec.speedBps = 0;
        rec.updatedAt = Date.now();
        await putRecord(rec).catch(() => {});
      }
      if (Number.isFinite(Number(rec.queueOrder))) queueSeq = Math.max(queueSeq, Number(rec.queueOrder));
      records.set(rec.id, rec);
    }
    await refreshStorageStats();
    return buildSnapshot();
  })();
  return initPromise;
}

export function getDownloadsSnapshot() {
  return buildSnapshot();
}

export function subscribeDownloads(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  try { fn(buildSnapshot()); } catch { /* ignore */ }
  return () => { listeners.delete(fn); };
}

export function findDownloadForEpisode(releaseId, sourceId, position) {
  let best = null;
  for (const r of records.values()) {
    if (String(r.releaseId) !== String(releaseId)) continue;
    if (sourceId != null && String(r.sourceId) !== String(sourceId)) continue;
    if (String(r.position) !== String(position)) continue;
    if (!best || r.status === 'completed' || (isActiveStatus(r.status) && best.status !== 'completed')) best = r;
  }
  return best ? { ...best } : null;
}

export async function getOfflinePlayback(releaseId, sourceId, position) {
  await initDownloads();
  let match = null;
  for (const r of records.values()) {
    if (r.status !== 'completed') continue;
    if (String(r.releaseId) !== String(releaseId)) continue;
    if (sourceId != null && String(r.sourceId) !== String(sourceId)) continue;
    if (String(r.position) !== String(position)) continue;
    match = r;
    break;
  }
  if (!match) return null;
  const play = await createOfflinePlaybackUrl(match);
  if (!play) return null;
  return { record: { ...match }, ...play };
}

function getConcurrency() {
  const n = Number(prefs.get('DOWNLOAD_CONCURRENCY') || 2);
  if (!Number.isFinite(n)) return 2;
  return Math.max(1, Math.min(3, Math.round(n)));
}

function saveMeta(rec, { immediate = true } = {}) {
  records.set(rec.id, rec);
  if (immediate) {
    const t = metaSaveTimers.get(rec.id);
    if (t) { clearTimeout(t); metaSaveTimers.delete(rec.id); }
    putRecord({ ...rec }).catch(() => {});
    return;
  }
  if (metaSaveTimers.has(rec.id)) return;
  metaSaveTimers.set(rec.id, setTimeout(() => {
    metaSaveTimers.delete(rec.id);
    const cur = records.get(rec.id);
    if (cur) putRecord({ ...cur }).catch(() => {});
  }, 650));
}

function sleepMs(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithRetry(url, { signal, headers, retries = 2, timeoutMs = 20000 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const localCtrl = new AbortController();
    const onAbort = () => localCtrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => localCtrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: localCtrl.signal, headers });
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (res.ok || res.status === 206) return res;
      if ((res.status === 502 || res.status === 503 || res.status === 504 || res.status === 429) && attempt < retries) {
        await sleepMs(400 * (attempt + 1), signal);
        continue;
      }
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    } catch (e) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      lastErr = e;
      if (attempt < retries) {
        await sleepMs(450 * (attempt + 1), signal);
        continue;
      }
    }
  }
  throw lastErr || new Error('Ошибка сети при скачивании');
}

function selectSourceUrl(resolved, desiredQuality) {
  const playback = resolved?.qualities || {};
  const download = resolved?.download || {};
  const avail = [...new Set([...Object.keys(download), ...Object.keys(playback)])];
  const quality = pickDownloadQuality(avail, desiredQuality || prefs.get('DOWNLOAD_QUALITY') || 'highest');
  const dlUrl = quality ? download[quality] : null;
  const pbUrl = quality ? playback[quality] : null;
  // Для Kodik download отдаёт прямой MP4; для Libria/Liberty — HLS .m3u8
  const url = dlUrl || pbUrl;
  return { quality, url, kind: normalizeStreamKind(url), referer: resolved?.referer || '', cookie: resolved?.cookie || '' };
}

async function resolveFreshUrl(rec) {
  const ep = {
    releaseId: rec.releaseId,
    sourceId: rec.sourceId,
    position: rec.position,
    url: rec.episodeUrl || '',
    _fallbackUrl: rec.fallbackUrl || undefined,
    source: { name: rec.sourceName || '' },
  };
  const resolved = await resolveEpisode(ep);
  return { resolved, picked: selectSourceUrl(resolved, rec.quality) };
}

async function checkDiskSpace() {
  if (Date.now() - lastStorageCheckAt > 15000) await refreshStorageStats();
  if (storageCache.freeBytes != null && storageCache.freeBytes < SAFETY_FREE_BYTES) {
    throw new Error('Недостаточно свободного места (нужно не менее 150 МБ)');
  }
}

function startSpeedMeter(rec, lt, getBytes) {
  let prevBytes = getBytes();
  let prevAt = Date.now();
  const id = setInterval(() => {
    const now = Date.now();
    const dt = (now - prevAt) / 1000;
    if (dt < 0.25) return;
    const curBytes = getBytes();
    const delta = Math.max(0, curBytes - prevBytes);
    const inst = Math.round(delta / dt);
    rec.speedBps = rec.speedBps > 0 ? Math.round(rec.speedBps * 0.45 + inst * 0.55) : inst;
    lt.speedHistory = pushSpeedSample(lt.speedHistory, rec.speedBps, 32);
    prevBytes = curBytes;
    prevAt = now;
    emit(false);
  }, 450);
  return () => clearInterval(id);
}

async function downloadHls(rec, picked, signal) {
  const proxyBase = proxiedStreamUrl(picked.url, picked.referer, picked.cookie);
  let plRes = await fetchWithRetry(proxyBase, { signal, headers: DL_FETCH_HEADERS, timeoutMs: 18000 });
  let plText = await plRes.text();
  let manifestUrl = picked.url;
  let parsed = parseHlsPlaylist(plText, manifestUrl);
  if (!parsed.valid) throw new Error('Некорректный HLS-плейлист');
  if (parsed.type === 'master') {
    const pref = rec.quality || prefs.get('DOWNLOAD_QUALITY') || 'highest';
    const v = pickHlsVariant(parsed.variants, pref);
    if (!v || !v.uri) throw new Error('Не найден поток внутри плейлиста');
    manifestUrl = v.uri;
    plRes = await fetchWithRetry(proxiedStreamUrl(v.uri, picked.referer, picked.cookie), { signal, headers: DL_FETCH_HEADERS, timeoutMs: 18000 });
    plText = await plRes.text();
    parsed = parseHlsPlaylist(plText, manifestUrl);
    if (!parsed.valid || parsed.type !== 'media' || !parsed.segments.length) {
      throw new Error('Пустой список сегментов HLS');
    }
  }
  const totalSegs = parsed.segments.length;
  if (!totalSegs) throw new Error('В потоке нет видеосегментов');

  const host = extractHost(parsed.segments[0]?.uri || manifestUrl);
  const baseRays = getTargetRays();
  const doneSet = new Set(Array.isArray(rec.doneSegments) ? rec.doneSegments : []);
  const segStates = Array.from({ length: totalSegs }, (_, i) => (doneSet.has(i) ? 'done' : 'idle'));
  const lt = {
    raysActive: 0,
    raysTarget: baseRays,
    host,
    hostCap: getHostCap(host, baseRays),
    speedHistory: [],
    mapStates: summarizeSegmentStates(segStates, 48),
    mode: 'hls-parallel',
  };
  liveTelemetry.set(rec.id, lt);

  rec.kind = 'hls';
  rec.segmentsTotal = totalSegs;
  rec.durationSec = Math.round(parsed.duration || 0);
  rec.status = 'downloading';
  rec.segmentsDone = doneSet.size;
  rec.updatedAt = Date.now();
  saveMeta(rec);
  emit(true);

  // Параллельная предзагрузка init.mp4 и ключа шифрования enc.key
  let initSaved = !!rec.initSaved;
  let keySaved = !!rec.keySaved;
  const setupTasks = [];
  if (parsed.initUri && !initSaved) {
    setupTasks.push((async () => {
      const ir = await fetchWithRetry(proxiedStreamUrl(parsed.initUri, picked.referer, picked.cookie), { signal, headers: DL_FETCH_HEADERS, timeoutMs: 20000 });
      const ib = await ir.arrayBuffer();
      await putAsset(rec.id, 'init.mp4', ib, 'video/mp4');
      initSaved = true;
      rec.initSaved = true;
      rec.downloadedBytes = (rec.downloadedBytes || 0) + ib.byteLength;
    })());
  }
  if (parsed.key && parsed.key.uri && !keySaved) {
    setupTasks.push((async () => {
      const kr = await fetchWithRetry(proxiedStreamUrl(parsed.key.uri, picked.referer, picked.cookie), { signal, headers: DL_FETCH_HEADERS, timeoutMs: 15000 });
      const kb = await kr.arrayBuffer();
      await putAsset(rec.id, 'enc.key', kb, 'application/octet-stream');
      keySaved = true;
      rec.keySaved = true;
    })());
  }
  if (setupTasks.length) {
    await Promise.all(setupTasks);
    saveMeta(rec);
  }

  // O(1) очередь на основе монотонного курсора + отдельная очередь повторов (без Array.shift)
  const pendingIds = [];
  for (let i = 0; i < totalSegs; i++) if (!doneSet.has(i)) pendingIds.push(i);
  let nextCursor = 0;
  const retryQueue = [];
  let retryCursor = 0;
  const takeNextIdx = () => {
    if (nextCursor < pendingIds.length) return pendingIds[nextCursor++];
    if (retryCursor < retryQueue.length) return retryQueue[retryCursor++];
    return undefined;
  };
  const hasRemaining = () => nextCursor < pendingIds.length || retryCursor < retryQueue.length;

  let fatalErr = null;
  let activeWorkers = 0;
  let liveBytes = rec.downloadedBytes || 0;
  let doneDirty = false;
  let lastDoneFlushAt = Date.now();
  let lastMapAt = Date.now();
  let mapDirty = false;
  const maxPendingWrites = isMobileRuntime() ? 4 : 6;
  const segAttempts = new Map(); // idx -> soft retry count
  const pendingWrites = new Set(); // bounded async Cache/IDB writes
  let segMsEwma = 0;
  let segSamples = 0;
  const adaptiveSegTimeout = () => (segSamples >= 4
    ? Math.max(6000, Math.min(20000, Math.round(segMsEwma * 4.5)))
    : 20000);
  const stopMeter = startSpeedMeter(rec, lt, () => liveBytes);

  const flushMap = (force = false) => {
    if (!force && !mapDirty) return;
    const now = Date.now();
    if (!force && now - lastMapAt < 180) return;
    lastMapAt = now;
    mapDirty = false;
    lt.mapStates = summarizeSegmentStates(segStates, 48);
  };

  const flushDoneMeta = (immediate = false) => {
    if (!doneDirty && !immediate) return;
    const now = Date.now();
    if (!immediate && now - lastDoneFlushAt < 900) return;
    lastDoneFlushAt = now;
    doneDirty = false;
    rec.doneSegments = [...doneSet];
    rec.segmentsDone = doneSet.size;
    rec.updatedAt = now;
    saveMeta(rec, { immediate });
  };

  const enqueueWrite = (idx, buf, mime) => {
    const p = putAsset(rec.id, `seg_${idx}.ts`, buf, mime).then(() => {
      if (signal.aborted) return;
      doneSet.add(idx);
      segStates[idx] = 'done';
      rec.segmentsDone = doneSet.size;
      doneDirty = true;
      mapDirty = true;
      flushDoneMeta(false);
    }).catch((e) => {
      if (!fatalErr && !signal.aborted) fatalErr = e;
    }).finally(() => {
      pendingWrites.delete(p);
      flushMap(false);
    });
    pendingWrites.add(p);
    return p;
  };

  const segMime = parsed.initUri ? 'video/mp4' : 'video/mp2t';
  const activePool = new Set();
  let spawnedCount = 0;

  const maybeExpandPool = (target) => {
    const desired = Math.min(pendingIds.length - nextCursor + (retryQueue.length - retryCursor), target);
    while (spawnedCount < desired && hasRemaining() && !signal.aborted && !fatalErr) {
      const id = spawnedCount++;
      const wp = workerLoop(id).finally(() => activePool.delete(wp));
      activePool.add(wp);
    }
  };

  const workerLoop = async (workerId) => {
    while (!signal.aborted && !fatalErr) {
      const targetRays = getTargetRays();
      const cap = getHostCap(host, targetRays);
      lt.raysTarget = targetRays;
      lt.hostCap = cap;
      if (targetRays > spawnedCount && hasRemaining()) maybeExpandPool(targetRays);
      if (workerId >= cap) {
        if (!hasRemaining()) break;
        await sleepMs(240, signal);
        continue;
      }
      const idx = takeNextIdx();
      if (idx === undefined) break;
      const seg = parsed.segments[idx];
      segStates[idx] = 'active';
      activeWorkers++;
      lt.raysActive = activeWorkers;
      mapDirty = true;
      flushMap(false);
      const segStartAt = Date.now();
      try {
        const headers = withBypassHeaders(seg.byteRange ? { Range: `bytes=${seg.byteRange.start}-${seg.byteRange.end}` } : null);
        const segUrl = proxiedStreamUrl(seg.uri, picked.referer, picked.cookie);
        // 1 быстрый внутренний повтор + до 2 мягких повторов через очередь (без шторма 3x3=9 попыток)
        const sr = await fetchWithRetry(segUrl, { signal, headers, retries: 1, timeoutMs: adaptiveSegTimeout() });
        const buf = await sr.arrayBuffer();
        if (!buf.byteLength) throw new Error(`Пустой сегмент #${idx + 1}`);
        const segElapsed = Math.max(10, Date.now() - segStartAt);
        segMsEwma = segSamples === 0 ? segElapsed : (segMsEwma * 0.72 + segElapsed * 0.28);
        segSamples++;
        lt.hostCap = trackHostResult(host, true, sr.status, getTargetRays());
        liveBytes += buf.byteLength;
        rec.downloadedBytes = liveBytes;
        const doneEst = doneSet.size + pendingWrites.size + 1;
        const avg = liveBytes / Math.max(1, doneEst);
        rec.totalBytes = Math.max(liveBytes, Math.round(avg * totalSegs));
        // Конвейерная запись с ограничением глубины, чтобы не раздувать RAM
        if (pendingWrites.size >= maxPendingWrites) {
          await Promise.race(pendingWrites);
        }
        enqueueWrite(idx, buf, segMime);
      } catch (e) {
        if (signal.aborted || e?.name === 'AbortError') break;
        const st = Number(e?.status || 0);
        const retryable = !st || st === 429 || st === 502 || st === 503 || st === 504 || st === 508;
        const tried = (segAttempts.get(idx) || 0) + 1;
        segAttempts.set(idx, tried);
        lt.hostCap = trackHostResult(host, false, st, getTargetRays());
        if (retryable && tried <= 2) {
          segStates[idx] = 'idle';
          retryQueue.push(idx);
          mapDirty = true;
          await sleepMs(300 * tried, signal);
        } else {
          segStates[idx] = 'error';
          mapDirty = true;
          if (!fatalErr) fatalErr = e;
        }
      } finally {
        activeWorkers--;
        lt.raysActive = activeWorkers;
        flushMap(false);
        emit(false);
      }
    }
  };

  try {
    const initialPool = Math.min(Math.max(1, pendingIds.length), Math.max(baseRays, getTargetRays()));
    maybeExpandPool(initialPool);
    while (activePool.size > 0) {
      await Promise.all([...activePool]);
    }
    if (pendingWrites.size) await Promise.all([...pendingWrites]);
    flushMap(true);
    flushDoneMeta(true);
  } finally {
    stopMeter();
  }
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  if (fatalErr) throw fatalErr;
  if (doneSet.size < totalSegs) throw new Error('Скачаны не все сегменты потока');

  const localManifest = rewriteOfflinePlaylist(parsed, {
    segmentUrl: (i) => offlineAssetUrl(rec.id, `seg_${i}.ts`),
    initUrl: initSaved ? offlineAssetUrl(rec.id, 'init.mp4') : null,
    keyUrl: keySaved ? offlineAssetUrl(rec.id, 'enc.key') : null,
  });
  await putAsset(rec.id, 'index.m3u8', new TextEncoder().encode(localManifest), 'application/vnd.apple.mpegurl');
  rec.totalBytes = rec.downloadedBytes;
  rec.speedBps = 0;
  saveMeta(rec, { immediate: true });
}

async function downloadMp4Single(rec, url, signal, lt) {
  const res = await fetchWithRetry(url, { signal, headers: DL_FETCH_HEADERS, retries: 2, timeoutMs: 30000 });
  const total = Number(res.headers.get('content-length') || 0);
  rec.totalBytes = total > 0 ? total : (rec.totalBytes || 0);
  rec.downloadedBytes = 0;
  lt.mode = 'mp4-single';
  lt.raysActive = 1;
  lt.raysTarget = 1;
  saveMeta(rec);
  emit(true);

  const chunks = [];
  let loaded = 0;
  const stopMeter = startSpeedMeter(rec, lt, () => loaded);
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      while (true) {
        if (signal.aborted) { try { await reader.cancel(); } catch { /* ignore */ } throw new DOMException('Aborted', 'AbortError'); }
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        rec.downloadedBytes = loaded;
        if (rec.totalBytes > 0 && loaded > rec.totalBytes) rec.totalBytes = loaded;
        lt.mapStates = [loaded > 0 ? 'active' : 'idle'];
      }
    } else {
      const buf = await res.arrayBuffer();
      chunks.push(new Uint8Array(buf));
      loaded = buf.byteLength;
      rec.downloadedBytes = loaded;
    }
  } finally {
    stopMeter();
    lt.raysActive = 0;
  }
  const blob = new Blob(chunks, { type: 'video/mp4' });
  await putAsset(rec.id, 'video.mp4', blob, 'video/mp4');
  rec.downloadedBytes = blob.size;
  rec.totalBytes = blob.size;
  rec.speedBps = 0;
}

async function probeMp4Capabilities(url, signal) {
  try {
    const r = await fetch(url, { method: 'HEAD', headers: DL_FETCH_HEADERS, signal });
    if (r.ok) {
      const len = Number(r.headers.get('content-length') || 0);
      const accept = String(r.headers.get('accept-ranges') || '').toLowerCase();
      return {
        totalBytes: len > 0 ? len : 0,
        acceptRanges: accept.includes('bytes'),
        etag: r.headers.get('etag') || '',
        lastModified: r.headers.get('last-modified') || '',
      };
    }
  } catch { /* fallback below */ }
  try {
    const r = await fetch(url, { method: 'GET', headers: withBypassHeaders({ Range: 'bytes=0-0' }), signal });
    if (r.status === 206) {
      const cr = String(r.headers.get('content-range') || '');
      const m = /\/(\d+)$/.exec(cr);
      const total = m ? Number(m[1]) : 0;
      r.body?.cancel?.().catch(() => {});
      return {
        totalBytes: total > 0 ? total : 0,
        acceptRanges: total > 0,
        etag: r.headers.get('etag') || '',
        lastModified: r.headers.get('last-modified') || '',
      };
    }
    r.body?.cancel?.().catch(() => {});
  } catch { /* fallback */ }
  return { totalBytes: 0, acceptRanges: false, etag: '', lastModified: '' };
}

async function downloadMp4(rec, picked, signal) {
  const url = proxiedStreamUrl(picked.url, picked.referer, picked.cookie);
  const host = extractHost(picked.url);
  const baseRays = getTargetRays();
  const lt = {
    raysActive: 0,
    raysTarget: baseRays,
    host,
    hostCap: getHostCap(host, baseRays),
    speedHistory: [],
    mapStates: [],
    mode: 'mp4-probe',
  };
  liveTelemetry.set(rec.id, lt);
  rec.kind = 'mp4';
  rec.status = 'downloading';
  rec.updatedAt = Date.now();
  emit(true);

  const probe = await probeMp4Capabilities(url, signal);
  const effectiveRays = Math.max(1, getHostCap(host, baseRays));
  const minMultiBytes = DEFAULT_MIN_CHUNK_BYTES * 4; // >= 1 МБ

  if (!probe.acceptRanges || probe.totalBytes < minMultiBytes || effectiveRays <= 1) {
    await downloadMp4Single(rec, url, signal, lt);
    return;
  }

  // Prism-style: динамическая сегментация + «кража» половины самого большого оставшегося куска
  const totalBytes = probe.totalBytes;
  const validator = probe.etag || probe.lastModified || '';
  const minChunkBytes = Math.max(
    DEFAULT_MIN_CHUNK_BYTES,
    Math.min(2 * 1024 * 1024, Math.floor(totalBytes / (effectiveRays * 8))),
  );
  rec.totalBytes = totalBytes;
  rec.downloadedBytes = 0;
  lt.mode = 'mp4-rays';
  lt.raysTarget = effectiveRays;
  const ranges = createDynamicRanges(totalBytes, effectiveRays, minChunkBytes);
  const partMap = new Map(); // range.id -> Uint8Array[]
  const rangeAttempts = new Map(); // range.id -> retry count
  let rangeCursor = 0;
  const retryRanges = [];
  let retryCursor = 0;
  const hasQueuedRanges = () => rangeCursor < ranges.length || retryCursor < retryRanges.length;
  const takeNextRange = () => {
    if (rangeCursor < ranges.length) return ranges[rangeCursor++];
    if (retryCursor < retryRanges.length) return retryRanges[retryCursor++];
    return undefined;
  };
  let liveBytes = 0;
  let activeWorkers = 0;
  let fatalErr = null;
  let serverRejectedRange = false;
  let mapDirty = true;
  let lastMapAt = 0;

  const updateMap = (force = false) => {
    if (!force && !mapDirty) return;
    const now = Date.now();
    if (!force && now - lastMapAt < 150) return;
    lastMapAt = now;
    mapDirty = false;
    const ordered = ranges.slice().sort((a, b) => a.start - b.start);
    lt.mapStates = ordered.map((r) => r.state);
  };
  updateMap(true);

  const stopMeter = startSpeedMeter(rec, lt, () => liveBytes);

  const hasSplittableTail = () => ranges.some((r) => {
    if (!r || r.state === 'done') return false;
    const rem = r.end - (r.start + Math.max(0, Number(r.downloaded) || 0)) + 1;
    return rem >= minChunkBytes * 2;
  });

  const runRangeWorker = async (workerId) => {
    while (!signal.aborted && !fatalErr && !serverRejectedRange) {
      const cap = getHostCap(host, getTargetRays());
      lt.raysTarget = getTargetRays();
      lt.hostCap = cap;
      if (workerId >= cap) {
        if (!hasQueuedRanges() && !hasSplittableTail()) break;
        await sleepMs(240, signal);
        continue;
      }
      let range = takeNextRange();
      if (!range) {
        // Все начальные фрагменты в работе — забираем половину самого крупного оставшегося «хвоста»
        range = stealHalfRange(ranges, minChunkBytes);
        if (!range) break;
      }
      if (range.state === 'done') continue;
      const reqStart = range.start + range.downloaded;
      if (reqStart > range.end) { range.state = 'done'; continue; }
      range.state = 'active';
      activeWorkers++;
      lt.raysActive = activeWorkers;
      mapDirty = true;
      updateMap(false);
      const chunks = partMap.get(range.id) || [];
      partMap.set(range.id, chunks);
      try {
        const rangeHeaders = { Range: `bytes=${reqStart}-${range.end}` };
        if (validator) rangeHeaders['If-Range'] = validator;
        const headers = withBypassHeaders(rangeHeaders);
        const res = await fetchWithRetry(url, { signal, headers, retries: 1, timeoutMs: 22000 });
        if (res.status === 200) {
          serverRejectedRange = true;
          res.body?.cancel?.().catch(() => {});
          break;
        }
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          while (true) {
            if (signal.aborted) { try { await reader.cancel(); } catch { /* ignore */ } throw new DOMException('Aborted', 'AbortError'); }
            const remBefore = (range.end - range.start + 1) - range.downloaded;
            if (remBefore <= 0) { try { await reader.cancel(); } catch { /* ignore */ } break; }
            const { done, value } = await reader.read();
            if (done) break;
            const remNow = (range.end - range.start + 1) - range.downloaded;
            if (remNow <= 0) { try { await reader.cancel(); } catch { /* ignore */ } break; }
            const slice = value.byteLength > remNow ? value.subarray(0, remNow) : value;
            chunks.push(slice);
            range.downloaded += slice.byteLength;
            liveBytes += slice.byteLength;
            rec.downloadedBytes = liveBytes;
            if (slice.byteLength >= remNow) {
              try { await reader.cancel(); } catch { /* ignore */ }
              break;
            }
          }
        } else {
          const ab = new Uint8Array(await res.arrayBuffer());
          const remNow = (range.end - range.start + 1) - range.downloaded;
          const slice = ab.byteLength > remNow ? ab.subarray(0, remNow) : ab;
          chunks.push(slice);
          range.downloaded += slice.byteLength;
          liveBytes += slice.byteLength;
          rec.downloadedBytes = liveBytes;
        }
        const needed = range.end - range.start + 1;
        if (range.downloaded >= needed) {
          range.state = 'done';
          mapDirty = true;
          lt.hostCap = trackHostResult(host, true, res.status, getTargetRays());
        } else {
          range.state = 'idle';
          mapDirty = true;
          retryRanges.push(range);
        }
      } catch (e) {
        if (signal.aborted || e?.name === 'AbortError') break;
        const st = Number(e?.status || 0);
        const retryable = !st || st === 429 || st === 502 || st === 503 || st === 504 || st === 508;
        const tried = (rangeAttempts.get(range.id) || 0) + 1;
        rangeAttempts.set(range.id, tried);
        lt.hostCap = trackHostResult(host, false, st, getTargetRays());
        if (retryable && tried <= 2) {
          range.state = 'idle';
          retryRanges.push(range);
          mapDirty = true;
          await sleepMs(350 * tried, signal);
        } else {
          range.state = 'error';
          mapDirty = true;
          if (!fatalErr) fatalErr = e;
        }
      } finally {
        activeWorkers--;
        lt.raysActive = activeWorkers;
        updateMap(false);
        emit(false);
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: effectiveRays }, (_, i) => runRangeWorker(i)));
    updateMap(true);
  } finally {
    stopMeter();
  }

  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  if (serverRejectedRange) {
    partMap.clear();
    await downloadMp4Single(rec, url, signal, lt);
    return;
  }
  if (fatalErr) throw fatalErr;

  // Склеиваем фрагменты в строгом порядке смещений
  const ordered = ranges.slice().sort((a, b) => a.start - b.start);
  const allParts = [];
  let cursor = 0;
  for (const r of ordered) {
    if (r.start !== cursor || r.state !== 'done') {
      throw new Error('Нарушена целостность сегментированной загрузки');
    }
    const list = partMap.get(r.id) || [];
    for (const p of list) allParts.push(p);
    cursor = r.end + 1;
  }
  if (cursor !== totalBytes) {
    throw new Error('Неполный размер файла после сборки');
  }
  const blob = new Blob(allParts, { type: 'video/mp4' });
  await putAsset(rec.id, 'video.mp4', blob, 'video/mp4');
  rec.downloadedBytes = blob.size;
  rec.totalBytes = blob.size;
  rec.speedBps = 0;
  saveMeta(rec, { immediate: true });
}

async function runJob(rec) {
  const ctrl = new AbortController();
  controllers.set(rec.id, ctrl);
  rec.status = 'preparing';
  rec.error = '';
  rec.speedBps = 0;
  rec.updatedAt = Date.now();
  saveMeta(rec);
  emit(true);

  try {
    await checkDiskSpace();
    let picked;
    let resolved;
    try {
      const fresh = await resolveFreshUrl(rec);
      resolved = fresh.resolved;
      picked = fresh.picked;
    } catch (e) {
      if (rec.resolvedUrl) {
        picked = { url: rec.resolvedUrl, quality: rec.quality, kind: normalizeStreamKind(rec.resolvedUrl), referer: rec.referer || '', cookie: rec.cookie || '' };
      } else {
        throw e;
      }
    }
    if (!picked?.url) throw new Error('Источник не вернул ссылку для скачивания');
    rec.quality = picked.quality || rec.quality;
    rec.resolvedUrl = picked.url;
    rec.referer = picked.referer || '';
    rec.cookie = picked.cookie || '';
    if (resolved?.skip && !rec.skip) rec.skip = resolved.skip;
    saveMeta(rec);

    if (picked.kind === 'hls') {
      await downloadHls(rec, picked, ctrl.signal);
    } else {
      await downloadMp4(rec, picked, ctrl.signal);
    }

    if (ctrl.signal.aborted) return;

    rec.status = 'completed';
    rec.completedAt = Date.now();
    rec.updatedAt = Date.now();
    rec.speedBps = 0;
    rec.error = '';
    saveMeta(rec);
    // Мгновенное обновление значков и индикаторов на всех платформах до медленного экспорта/пересчёта диска
    emit(true);

    if (rec.exportMode === 'system' || rec.exportMode === 'both') {
      let exp;
      try {
        exp = await exportEpisode(rec.id);
      } catch (e) {
        exp = { ok: false, error: String(e?.message || e) };
        rec.exportError = exp.error;
        rec.updatedAt = Date.now();
        saveMeta(rec);
      }
      if (rec.exportMode === 'system' && exp?.ok) {
        await deleteAssetsById(rec.id);
        await deleteRecord(rec.id);
        records.delete(rec.id);
        emit(true);
      }
    }
    await refreshStorageStats();
    emit(true);
  } catch (e) {
    if (ctrl.signal.aborted || e?.name === 'AbortError') {
      if (records.has(rec.id) && records.get(rec.id).status !== 'completed') {
        rec.status = 'paused';
        rec.speedBps = 0;
        rec.updatedAt = Date.now();
        saveMeta(rec);
      }
    } else {
      rec.status = 'error';
      rec.speedBps = 0;
      rec.error = String(e?.message || 'Не удалось скачать серию');
      rec.updatedAt = Date.now();
      saveMeta(rec);
    }
    emit(true);
  } finally {
    controllers.delete(rec.id);
    liveTelemetry.delete(rec.id);
    pumpQueue();
  }
}

function pumpQueue() {
  const limit = getConcurrency();
  let running = 0;
  for (const r of records.values()) {
    if (r.status === 'preparing' || r.status === 'downloading') running++;
  }
  if (running >= limit) return;
  const queued = [...records.values()]
    .filter((r) => r.status === 'queued')
    .sort((a, b) => {
      const ao = Number.isFinite(Number(a.queueOrder)) ? Number(a.queueOrder) : Number(a.createdAt || 0);
      const bo = Number.isFinite(Number(b.queueOrder)) ? Number(b.queueOrder) : Number(b.createdAt || 0);
      if (ao !== bo) return ao - bo;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  for (const rec of queued) {
    if (running >= limit) break;
    running++;
    runJob(rec);
  }
}

export async function enqueueDownloads(items, { quality = 'highest', exportMode = 'builtin' } = {}) {
  await initDownloads();
  const added = [];
  for (const item of items || []) {
    if (!item || item.releaseId == null || item.position == null) continue;
    const q = quality || prefs.get('DOWNLOAD_QUALITY') || 'highest';
    const id = makeDownloadId(item.releaseId, item.sourceId, item.position, q);
    const existing = records.get(id);
    if (existing) {
      if (existing.status === 'paused' || existing.status === 'error') {
        existing.status = 'queued';
        existing.error = '';
        existing.exportMode = exportMode;
        existing.updatedAt = Date.now();
        saveMeta(existing);
        added.push(existing);
      }
      continue;
    }
    const now = Date.now();
    const rec = {
      id,
      releaseId: item.releaseId,
      releaseTitle: item.releaseTitle || 'Аниме',
      poster: item.poster || '',
      typeId: item.typeId ?? null,
      typeName: item.typeName || '',
      sourceId: item.sourceId ?? 0,
      sourceName: item.sourceName || '',
      position: item.position,
      epName: item.epName || `${item.position} серия`,
      episodeUrl: item.episodeUrl || '',
      fallbackUrl: item.fallbackUrl || '',
      quality: q,
      kind: 'hls',
      exportMode,
      status: 'queued',
      downloadedBytes: 0,
      totalBytes: 0,
      segmentsDone: 0,
      segmentsTotal: 0,
      doneSegments: [],
      initSaved: false,
      keySaved: false,
      speedBps: 0,
      error: '',
      skip: item.skip || null,
      createdAt: now,
      queueOrder: ++queueSeq,
      updatedAt: now,
      completedAt: 0,
    };
    saveMeta(rec);
    added.push(rec);
  }
  emit(true);
  pumpQueue();
  return added;
}

export function pauseDownload(id) {
  const rec = records.get(id);
  if (!rec) return false;
  const ctrl = controllers.get(id);
  if (ctrl) ctrl.abort();
  if (rec.status !== 'completed') {
    rec.status = 'paused';
    rec.speedBps = 0;
    rec.updatedAt = Date.now();
    saveMeta(rec);
    emit(true);
  }
  return true;
}

export function resumeDownload(id) {
  const rec = records.get(id);
  if (!rec || rec.status === 'completed') return false;
  if (rec.status === 'preparing' || rec.status === 'downloading') return true;
  rec.status = 'queued';
  rec.error = '';
  rec.updatedAt = Date.now();
  saveMeta(rec);
  emit(true);
  pumpQueue();
  return true;
}

export function pauseAllDownloads() {
  for (const r of records.values()) {
    if (isActiveStatus(r.status)) pauseDownload(r.id);
  }
}

export function resumeAllDownloads() {
  for (const r of records.values()) {
    if (r.status === 'paused' || r.status === 'error') {
      r.status = 'queued';
      r.error = '';
      r.updatedAt = Date.now();
      saveMeta(r);
    }
  }
  emit(true);
  pumpQueue();
}

export async function removeDownload(id) {
  const ctrl = controllers.get(id);
  if (ctrl) ctrl.abort();
  records.delete(id);
  await deleteAssetsById(id);
  await deleteRecord(id);
  await refreshStorageStats();
  emit(true);
  pumpQueue();
}

export async function removeReleaseDownloads(releaseId, { onlyActive = false, onlyCompleted = false } = {}) {
  const ids = [...records.values()]
    .filter((r) => String(r.releaseId) === String(releaseId))
    .filter((r) => (onlyActive ? r.status !== 'completed' : onlyCompleted ? r.status === 'completed' : true))
    .map((r) => r.id);
  for (const id of ids) {
    const ctrl = controllers.get(id);
    if (ctrl) ctrl.abort();
    records.delete(id);
    await deleteAssetsById(id);
    await deleteRecord(id);
  }
  await refreshStorageStats();
  emit(true);
  pumpQueue();
}

export async function clearCompletedDownloads() {
  const ids = [...records.values()].filter((r) => r.status === 'completed').map((r) => r.id);
  for (const id of ids) {
    records.delete(id);
    await deleteAssetsById(id);
    await deleteRecord(id);
  }
  await refreshStorageStats();
  emit(true);
}

export async function clearAllDownloads() {
  for (const ctrl of controllers.values()) ctrl.abort();
  controllers.clear();
  records.clear();
  await clearAllOfflineStorage();
  await refreshStorageStats();
  emit(true);
}

export async function exportEpisode(id) {
  const rec = records.get(id);
  if (!rec) return { ok: false, error: 'Запись не найдена' };
  if (rec.status !== 'completed') return { ok: false, error: 'Серия ещё не скачана полностью' };
  const built = await assembleExportBlob(rec);
  if (!built) return { ok: false, error: 'Файлы серии повреждены или не найдены в хранилище' };
  const filename = buildEpisodeFileName(rec.releaseTitle, rec.position, rec.quality, built.ext);
  const res = await exportBlobToDevice(built.blob, filename, { exportDir: prefs.get('DOWNLOAD_EXPORT_DIR') || '' });
  if (res?.ok) {
    if (rec.exportError) {
      rec.exportError = '';
      rec.updatedAt = Date.now();
      saveMeta(rec);
      emit(false);
    }
  } else if (!res?.canceled) {
    const err = String(res?.error || 'Не удалось сохранить файл');
    if (rec.exportError !== err) {
      rec.exportError = err;
      rec.updatedAt = Date.now();
      saveMeta(rec);
      emit(false);
    }
  }
  return res;
}

export async function getOfflineAssetText(id, name) {
  const blob = await getAssetBlob(id, name);
  return blob ? blob.text() : null;
}

export function moveDownload(id, direction) {
  const ordered = [...records.values()]
    .filter((r) => r.status !== 'completed')
    .sort((a, b) => {
      const ao = Number.isFinite(Number(a.queueOrder)) ? Number(a.queueOrder) : Number(a.createdAt || 0);
      const bo = Number.isFinite(Number(b.queueOrder)) ? Number(b.queueOrder) : Number(b.createdAt || 0);
      if (ao !== bo) return ao - bo;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  const idx = ordered.findIndex((r) => r.id === id);
  const targetIdx = idx + (direction < 0 ? -1 : 1);
  if (idx < 0 || targetIdx < 0 || targetIdx >= ordered.length) return false;
  const [moved] = ordered.splice(idx, 1);
  ordered.splice(targetIdx, 0, moved);
  ordered.forEach((r, i) => {
    r.queueOrder = i + 1;
    saveMeta(r, { immediate: true });
  });
  queueSeq = ordered.length;
  emit(true);
  return true;
}

export function onConcurrencyChanged() {
  pumpQueue();
}

export function onRaysChanged() {
  hostLimits.clear();
  emit(true);
}

