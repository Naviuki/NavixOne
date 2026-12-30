// Кроссплатформенный слой хранения оффлайн-серий:
// - IndexedDB ('navixone-downloads-v1') хранит метаданные задач и резервный бинарный стор;
// - Cache API ('navix-offline-media-v1') хранит манифесты и сегменты/MP4 для маршрута /__offline/<id>/... в sw.js;
// - Electron (window.anixDownloads), Android (window.anixAndroid.downloads*), iOS (window.anixIOS.downloads*)
//   подключаются автоматически для реального места на диске и экспорта в пользовательскую папку.

export const OFFLINE_CACHE_NAME = 'navix-offline-media-v1';
const DB_NAME = 'navixone-downloads-v1';
const DB_VERSION = 1;
const STORE_RECORDS = 'records';
const STORE_BLOBS = 'blobs';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB недоступен'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_RECORDS)) {
        const s = db.createObjectStore(STORE_RECORDS, { keyPath: 'id' });
        s.createIndex('releaseId', 'releaseId', { unique: false });
        s.createIndex('status', 'status', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error || new Error('Ошибка IndexedDB')); };
  });
  return dbPromise;
}

function idbTx(store, mode, run) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let result;
    try { result = run(os, tx); } catch (e) { reject(e); return; }
    if (result && typeof result.onsuccess === 'object' || (result && 'readyState' in result)) {
      result.onsuccess = () => resolve(result.result);
      result.onerror = () => reject(result.error);
    } else {
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Транзакция отменена'));
    }
  }));
}

export function offlineBasePath(id) {
  return `/__offline/${encodeURIComponent(id)}`;
}

export function offlineAssetUrl(id, name) {
  return `${offlineBasePath(id)}/${name}`;
}

let mediaCachePromise = null;
function openMediaCache() {
  if (typeof caches === 'undefined') return Promise.resolve(null);
  if (!mediaCachePromise) {
    mediaCachePromise = caches.open(OFFLINE_CACHE_NAME).catch(() => {
      mediaCachePromise = null;
      return null;
    });
  }
  return mediaCachePromise;
}

export async function listRecords() {
  try {
    const rows = await idbTx(STORE_RECORDS, 'readonly', (s) => s.getAll());
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

export async function getRecord(id) {
  try { return await idbTx(STORE_RECORDS, 'readonly', (s) => s.get(id)) || null; } catch { return null; }
}

export async function putRecord(record) {
  await idbTx(STORE_RECORDS, 'readwrite', (s) => s.put(record));
  return record;
}

export async function deleteRecord(id) {
  await idbTx(STORE_RECORDS, 'readwrite', (s) => s.delete(id)).catch(() => {});
}

export async function putAsset(id, name, data, contentType = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type: contentType });
  const cache = await openMediaCache();
  const url = offlineAssetUrl(id, name);
  if (cache) {
    try {
      const headers = new Headers({
        'Content-Type': contentType,
        'Content-Length': String(blob.size),
        'Accept-Ranges': 'bytes',
      });
      await cache.put(url, new Response(blob, { status: 200, headers }));
      return blob.size;
    } catch {
      // Fall back to IndexedDB blob store when Cache API quota/policy fails
    }
  }
  await idbTx(STORE_BLOBS, 'readwrite', (s) => s.put(blob, `${id}/${name}`));
  return blob.size;
}

export async function getAssetBlob(id, name) {
  const cache = await openMediaCache();
  const url = offlineAssetUrl(id, name);
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) return await hit.blob();
    } catch { /* fallback to IDB */ }
  }
  try {
    return await idbTx(STORE_BLOBS, 'readonly', (s) => s.get(`${id}/${name}`)) || null;
  } catch {
    return null;
  }
}

export async function hasAsset(id, name) {
  const cache = await openMediaCache();
  if (cache) {
    try {
      const hit = await cache.match(offlineAssetUrl(id, name));
      if (hit) return true;
    } catch { /* fallback */ }
  }
  try {
    const val = await idbTx(STORE_BLOBS, 'readonly', (s) => s.getKey(`${id}/${name}`));
    return val !== undefined;
  } catch {
    return false;
  }
}

export async function deleteAssetsById(id) {
  const prefix = `${offlineBasePath(id)}/`;
  const cache = await openMediaCache();
  if (cache) {
    try {
      const keys = await cache.keys();
      await Promise.allSettled(keys.filter((r) => {
        try { return new URL(r.url).pathname.startsWith(prefix); } catch { return false; }
      }).map((r) => cache.delete(r)));
    } catch { /* ignore */ }
  }
  try {
    await openDb().then((db) => new Promise((resolve) => {
      const tx = db.transaction(STORE_BLOBS, 'readwrite');
      const os = tx.objectStore(STORE_BLOBS);
      const idPrefix = `${id}/`;
      const req = os.openKeyCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        if (String(cur.key).startsWith(idPrefix)) os.delete(cur.key);
        cur.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    }));
  } catch { /* ignore */ }
}

export async function clearAllOfflineStorage() {
  mediaCachePromise = null;
  try { await caches.delete(OFFLINE_CACHE_NAME); } catch { /* ignore */ }
  try {
    await idbTx(STORE_RECORDS, 'readwrite', (s) => s.clear());
    await idbTx(STORE_BLOBS, 'readwrite', (s) => s.clear());
  } catch { /* ignore */ }
  if (typeof window !== 'undefined' && window.anixDownloads?.clearAll) {
    try { await window.anixDownloads.clearAll(); } catch { /* ignore */ }
  }
}

export async function getStorageStats(usedBytesHint = 0, dir = '') {
  // Electron: реальное свободное место диска
  if (typeof window !== 'undefined' && typeof window.anixDownloads?.storageInfo === 'function') {
    try {
      const info = await window.anixDownloads.storageInfo(dir || undefined);
      if (info && typeof info.free === 'number') {
        return {
          usedBytes: Number(info.used || usedBytesHint || 0),
          freeBytes: Math.max(0, Number(info.free)),
          quotaBytes: Number(info.total || 0) || null,
          platform: 'electron',
        };
      }
    } catch { /* fallback */ }
  }
  // Android: StatFs через нативный мост
  if (typeof window !== 'undefined' && typeof window.anixAndroid?.downloadsStorageInfo === 'function') {
    try {
      const info = JSON.parse(window.anixAndroid.downloadsStorageInfo() || 'null');
      if (info && typeof info.free === 'number') {
        return {
          usedBytes: Number(usedBytesHint || info.used || 0),
          freeBytes: Math.max(0, Number(info.free)),
          quotaBytes: Number(info.total || 0) || null,
          platform: 'android',
        };
      }
    } catch { /* fallback */ }
  }
  // iOS: FileManager через нативный мост (кэшированное значение + фоновое обновление)
  if (typeof window !== 'undefined' && typeof window.__anixIosStorageInfo === 'object' && window.__anixIosStorageInfo) {
    try { window.anixIOS?.refreshStorageInfo?.(); } catch { /* ignore */ }
    const info = window.__anixIosStorageInfo;
    if (typeof info.free === 'number') {
      return {
        usedBytes: Number(usedBytesHint || info.used || 0),
        freeBytes: Math.max(0, Number(info.free)),
        quotaBytes: Number(info.total || 0) || null,
        platform: 'ios',
      };
    }
  }
  // Web / PWA: navigator.storage.estimate()
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      const quota = Number(est.quota || 0);
      const usage = Number(est.usage || 0);
      return {
        usedBytes: Math.max(0, Number(usedBytesHint || 0)),
        freeBytes: quota > 0 ? Math.max(0, quota - usage) : null,
        quotaBytes: quota > 0 ? quota : null,
        platform: 'web',
      };
    } catch { /* ignore */ }
  }
  return { usedBytes: Math.max(0, Number(usedBytesHint || 0)), freeBytes: null, quotaBytes: null, platform: 'web' };
}

export function isSwControlling() {
  return typeof navigator !== 'undefined' && !!navigator.serviceWorker?.controller;
}

const READ_BATCH_SIZE = 12;

export async function createOfflinePlaybackUrl(record) {
  if (!record || record.status !== 'completed') return null;
  if (record.kind === 'hls') {
    if (isSwControlling()) {
      return { url: offlineAssetUrl(record.id, 'index.m3u8'), revoke: null, kind: 'hls' };
    }
    // Запасной вариант без SW: собираем локальные сегменты в Blob-манифест (параллельным пакетом)
    const blob = await getAssetBlob(record.id, 'index.m3u8');
    if (!blob) return null;
    const text = await blob.text();
    const lines = text.split('\n');
    const base = `${offlineBasePath(record.id)}/`;
    const baseRe = new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([a-zA-Z0-9._-]+)`, 'g');
    const needed = new Set();
    for (const line of lines) {
      if (!line.includes(base)) continue;
      for (const m of line.matchAll(baseRe)) needed.add(m[1]);
    }
    const urls = [];
    const assetUrls = new Map();
    const names = [...needed];
    for (let i = 0; i < names.length; i += READ_BATCH_SIZE) {
      const batch = names.slice(i, i + READ_BATCH_SIZE);
      const blobs = await Promise.all(batch.map((name) => getAssetBlob(record.id, name)));
      for (let j = 0; j < batch.length; j++) {
        const sb = blobs[j];
        if (!sb) continue;
        const u = URL.createObjectURL(sb);
        assetUrls.set(batch[j], u);
        urls.push(u);
      }
    }
    const out = lines.map((line) => {
      if (!line.includes(base)) return line;
      return line.replace(baseRe, (full, assetName) => assetUrls.get(assetName) || full);
    });
    const mUrl = URL.createObjectURL(new Blob([out.join('\n')], { type: 'application/vnd.apple.mpegurl' }));
    urls.push(mUrl);
    return { url: mUrl, revoke: () => urls.forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* ignore */ } }), kind: 'hls' };
  }
  // MP4
  if (isSwControlling()) {
    return { url: offlineAssetUrl(record.id, 'video.mp4'), revoke: null, kind: 'mp4' };
  }
  const blob = await getAssetBlob(record.id, 'video.mp4');
  if (!blob) return null;
  const u = URL.createObjectURL(blob);
  return { url: u, revoke: () => { try { URL.revokeObjectURL(u); } catch { /* ignore */ } }, kind: 'mp4' };
}

export async function assembleExportBlob(record) {
  if (!record || record.status !== 'completed') return null;
  if (record.kind === 'mp4') {
    const blob = await getAssetBlob(record.id, 'video.mp4');
    return blob ? { blob, ext: 'mp4', mime: 'video/mp4' } : null;
  }
  // HLS -> склеенный Transport Stream (.ts) или fragmented MP4 (.mp4 при наличии init-сегмента)
  const parts = [];
  let hasInit = false;
  const initPromise = record.initSaved ? getAssetBlob(record.id, 'init.mp4') : Promise.resolve(null);
  const total = Number(record.segmentsTotal || 0);
  if (total <= 0) return null;
  const initBlob = await initPromise;
  if (record.initSaved && !initBlob) return null;
  if (initBlob) { parts.push(initBlob); hasInit = true; }
  for (let i = 0; i < total; i += READ_BATCH_SIZE) {
    const end = Math.min(total, i + READ_BATCH_SIZE);
    const batch = [];
    for (let j = i; j < end; j++) batch.push(getAssetBlob(record.id, `seg_${j}.ts`));
    const blobs = await Promise.all(batch);
    for (const segBlob of blobs) {
      if (!segBlob) return null; // не экспортируем битый/укороченный файл
      parts.push(segBlob);
    }
  }
  if (!parts.length) return null;
  const ext = hasInit ? 'mp4' : 'ts';
  const mime = hasInit ? 'video/mp4' : 'video/mp2t';
  return { blob: new Blob(parts, { type: mime }), ext, mime };
}

const EXPORT_CHUNK_BYTES = 4 * 1024 * 1024; // 4 МиБ на один IPC-чанк в Electron

function awaitNativeSaved(timeoutMs = 120000) {
  return new Promise((resolve) => {
    const prev = window.__anixSaved;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (window.__anixSaved === onSaved) window.__anixSaved = prev;
      resolve(!!ok);
    };
    const onSaved = (ok) => {
      finish(ok);
      if (typeof prev === 'function') { try { prev(ok); } catch { /* ignore */ } }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    window.__anixSaved = onSaved;
  });
}

export async function exportBlobToDevice(blob, filename, { exportDir = '' } = {}) {
  if (!blob) return { ok: false, error: 'Файл не найден' };
  // Electron: потоковый экспорт чанками по 4 МиБ (безопасно для файлов 1–2+ ГБ)
  if (typeof window !== 'undefined' && typeof window.anixDownloads?.startExport === 'function') {
    let sessionId = null;
    try {
      const start = await window.anixDownloads.startExport({ filename, exportDir: exportDir || '' });
      if (!start || !start.ok) return start || { ok: false, canceled: true };
      sessionId = start.id;
      for (let offset = 0; offset < blob.size; offset += EXPORT_CHUNK_BYTES) {
        const slice = blob.slice(offset, Math.min(blob.size, offset + EXPORT_CHUNK_BYTES));
        const chunk = new Uint8Array(await slice.arrayBuffer());
        const wr = await window.anixDownloads.writeExportChunk({ id: sessionId, bytes: chunk });
        if (!wr || !wr.ok) throw new Error(wr?.error || 'Ошибка записи файла');
      }
      const fin = await window.anixDownloads.finishExport({ id: sessionId });
      sessionId = null;
      return fin || { ok: false, error: 'Не удалось завершить сохранение' };
    } catch (e) {
      if (sessionId) { try { await window.anixDownloads.cancelExport?.({ id: sessionId }); } catch { /* ignore */ } }
      return { ok: false, error: String(e?.message || e) };
    }
  }
  // Electron (совместимость со старым preload): единичный вызов
  if (typeof window !== 'undefined' && typeof window.anixDownloads?.saveBlob === 'function') {
    try {
      const buf = await blob.arrayBuffer();
      const res = await window.anixDownloads.saveBlob({ filename, bytes: new Uint8Array(buf), exportDir: exportDir || '' });
      return res || { ok: false, canceled: true };
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }
  // iOS WKWebView / Android WebView: потоковый POST /__export -> системный пикер файлов с реальным подтверждением
  if (typeof window !== 'undefined') {
    const iosKey = typeof window.anixIOS?.relayKey === 'function' ? window.anixIOS.relayKey() : '';
    const androidKey = typeof window.anixAndroid?.relayKey === 'function' ? window.anixAndroid.relayKey() : '';
    const relayKey = iosKey || androidKey;
    const nativePlatform = iosKey ? 'ios' : (androidKey ? 'android' : '');
    if (relayKey) {
      const savedPromise = awaitNativeSaved();
      try {
        const res = await fetch('/__export', {
          method: 'POST',
          headers: {
            'X-Relay-Key': relayKey,
            'X-Export-Name': encodeURIComponent(filename),
            'Content-Type': blob.type || 'application/octet-stream',
          },
          body: blob,
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data && data.pending) {
            const saved = await savedPromise;
            if (saved === true) return { ok: true, filename, platform: nativePlatform };
            if (saved === false) return { ok: false, canceled: true, platform: nativePlatform };
            return { ok: true, filename, unverified: true, platform: nativePlatform };
          }
          if (data && data.ok === false) return { ok: false, error: data.error || 'Не удалось экспортировать файл' };
          return { ok: true, filename, platform: nativePlatform };
        }
        return { ok: false, error: `HTTP ${res.status}` };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    }
  }
  // Web fallback: стандартный <a download> не подтверждает фактическое сохранение
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    setTimeout(() => {
      a.remove();
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }, 15000);
    return { ok: true, filename, unverified: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export async function pickElectronExportDir() {
  if (typeof window !== 'undefined' && typeof window.anixDownloads?.chooseDir === 'function') {
    try { return await window.anixDownloads.chooseDir(); } catch { return null; }
  }
  return null;
}

export async function openElectronDownloadsDir(dir = '') {
  if (typeof window !== 'undefined' && typeof window.anixDownloads?.openDir === 'function') {
    try { return await window.anixDownloads.openDir(dir || undefined); } catch { return false; }
  }
  return false;
}
