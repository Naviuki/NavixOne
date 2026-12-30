// Чистая логика загрузок без привязки к DOM/браузеру (удобно покрывается Node-автотестами).
// Поддерживает разбор HLS (master/media, #EXT-X-MAP, #EXT-X-KEY, UTF-8 BOM), MP4, санитизацию имён файлов и подбор качества.

export const QUALITY_ORDER = ['360p', '480p', '720p', '1080p', '1440p', '2160p'];
export const SAFETY_FREE_BYTES = 150 * 1024 * 1024; // минимум 150 МБ свободного места перед стартом

export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 Б';
  if (n < 1024) return `${Math.round(n)} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} КБ`;
  if (n < 1024 * 1024 * 1024) {
    const mb = n / (1024 * 1024);
    return `${(mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)).replace('.', ',')} МБ`;
  }
  const gb = n / (1024 * 1024 * 1024);
  return `${(gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)).replace('.', ',').replace(/,0$/, '')} ГБ`;
}

export function formatSpeed(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `${formatBytes(n)}/с`;
}

export function sanitizeFilename(name, fallback = 'video') {
  let s = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\.\.+/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (s.length > 140) s = s.slice(0, 140).trim().replace(/[.\s]+$/g, '');
  if (!s || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) return fallback;
  return s;
}

export function buildEpisodeFileName(releaseTitle, position, quality, ext = 'mp4') {
  const title = sanitizeFilename(releaseTitle, 'Anime');
  const posPart = position != null ? ` - ${position} серия` : '';
  const qPart = quality && quality !== 'Default' ? ` (${sanitizeFilename(quality, '')})` : '';
  const cleanExt = String(ext || 'mp4').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';
  return sanitizeFilename(`${title}${posPart}${qPart}`, `episode-${position || 1}`) + `.${cleanExt}`;
}

export function makeDownloadId(releaseId, sourceId, position, quality = '') {
  const rid = String(releaseId ?? '0').replace(/[^a-zA-Z0-9_-]/g, '');
  const sid = String(sourceId ?? '0').replace(/[^a-zA-Z0-9_-]/g, '');
  const pos = String(position ?? '0').replace(/[^a-zA-Z0-9._-]/g, '');
  const q = String(quality ?? 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  return `${rid}_${sid}_${pos}_${q}`;
}

export function normalizeStreamKind(url) {
  const u = String(url || '');
  if (/(?:\.m3u8|:hls:manifest\.m3u8)(?:[?#]|$)/i.test(u)) return 'hls';
  return 'mp4';
}

export function sortQualities(list) {
  const rank = (q) => {
    const i = QUALITY_ORDER.indexOf(String(q));
    return i >= 0 ? i : 99;
  };
  return [...new Set((list || []).filter(Boolean))].sort((a, b) => rank(a) - rank(b));
}

export function pickDownloadQuality(available, pref = 'highest') {
  const sorted = sortQualities(available);
  if (!sorted.length) return null;
  if (!pref || pref === 'ask' || pref === 'highest') return sorted[sorted.length - 1];
  if (pref === 'lowest') return sorted[0];
  if (sorted.includes(pref)) return pref;
  const targetIdx = QUALITY_ORDER.indexOf(pref);
  if (targetIdx < 0) return sorted[sorted.length - 1];
  // Ближайшее качество не выше желаемого, иначе минимальное доступное выше
  let best = sorted[0];
  for (const q of sorted) {
    const qi = QUALITY_ORDER.indexOf(q);
    if (qi >= 0 && qi <= targetIdx) best = q;
  }
  return best;
}

function hlsVariantHeight(v) {
  const m = /^\d+x(\d+)$/i.exec(String(v?.resolution || '').trim());
  if (m) return Number(m[1]) || 0;
  const q = /^(\d+)p$/i.exec(String(v?.quality || '').trim());
  return q ? (Number(q[1]) || 0) : 0;
}

// Выбор варианта master-плейлиста HLS под настройку качества («highest»/«lowest»/«720p»/…):
// по высоте кадра, при равенстве/отсутствии высоты — по полосе пропускания.
export function pickHlsVariant(variants, pref = 'highest') {
  const list = Array.isArray(variants) ? variants.filter(Boolean) : [];
  if (!list.length) return null;
  const bw = (v) => Number(v.bandwidth) || 0;
  const withHeight = list.filter((v) => hlsVariantHeight(v) > 0);
  const p = String(pref || 'highest').trim().toLowerCase();
  if (p === 'lowest') {
    if (!withHeight.length) return [...list].sort((a, b) => bw(a) - bw(b))[0];
    return [...withHeight].sort((a, b) => hlsVariantHeight(a) - hlsVariantHeight(b) || bw(a) - bw(b))[0];
  }
  const exact = /^(\d+)p$/.exec(p);
  if (exact && withHeight.length) {
    const target = Number(exact[1]);
    const notAbove = withHeight
      .filter((v) => hlsVariantHeight(v) <= target)
      .sort((a, b) => hlsVariantHeight(b) - hlsVariantHeight(a) || bw(b) - bw(a));
    if (notAbove.length) return notAbove[0];
    return [...withHeight].sort((a, b) => hlsVariantHeight(a) - hlsVariantHeight(b) || bw(b) - bw(a))[0];
  }
  if (withHeight.length) {
    return [...withHeight].sort((a, b) => hlsVariantHeight(b) - hlsVariantHeight(a) || bw(b) - bw(a))[0];
  }
  return [...list].sort((a, b) => bw(b) - bw(a))[0];
}

export function proxiedStreamUrl(rawUrl, referer = '', cookie = '') {
  if (typeof rawUrl === 'string' && /^\/stream\?/i.test(rawUrl)) return rawUrl;
  let s = `/stream?url=${encodeURIComponent(rawUrl)}`;
  if (referer) s += `&referer=${encodeURIComponent(referer)}`;
  if (cookie) s += `&cookie=${encodeURIComponent(cookie)}`;
  return s;
}

export function resolveAbsoluteUrl(ref, baseUrl) {
  if (!ref) return '';
  const trimmed = String(ref).trim();
  if (/^\/stream\?/i.test(trimmed)) {
    try {
      const inner = new URL(trimmed, 'http://local').searchParams.get('url');
      if (inner) return inner;
    } catch { /* fall through */ }
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

function parseAttrUri(line) {
  const m = /URI="([^"]+)"/i.exec(line);
  return m ? m[1] : '';
}

function parseByteRange(line) {
  const m = /#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/i.exec(line);
  if (!m) return null;
  return { length: Number(m[1]), offset: m[2] != null ? Number(m[2]) : null };
}

export function parseHlsPlaylist(rawText, baseUrl = '') {
  const text = stripBom(rawText).trim();
  if (!text.startsWith('#EXTM3U')) {
    return { valid: false, type: 'invalid', variants: [], segments: [], initUri: null, key: null, duration: 0, lines: [] };
  }
  const lines = text.split(/\r?\n/);

  // Master playlist?
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'))) {
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const bw = Number((/BANDWIDTH=(\d+)/i.exec(line) || [])[1] || 0);
      const res = (/RESOLUTION=(\d+x\d+)/i.exec(line) || [])[1] || '';
      const next = lines.slice(i + 1).find((x) => x.trim() && !x.trim().startsWith('#'));
      if (next) variants.push({ bandwidth: bw, resolution: res, uri: resolveAbsoluteUrl(next.trim(), baseUrl) });
    }
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    return { valid: true, type: 'master', variants, segments: [], initUri: null, key: null, duration: 0, lines };
  }

  // Media playlist
  const segments = [];
  let initUri = null;
  let key = null;
  let duration = 0;
  let pendingDur = 0;
  let pendingRange = null;
  let lastRangeEnd = 0;
  let seq = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      seq = Number(line.split(':')[1]) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const u = parseAttrUri(line);
      if (u) initUri = resolveAbsoluteUrl(u, baseUrl);
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const method = ((/METHOD=([^,\s]+)/i.exec(line) || [])[1] || 'NONE').toUpperCase();
      if (method === 'NONE') {
        key = null;
      } else {
        const u = parseAttrUri(line);
        const iv = (/IV=([^,\s]+)/i.exec(line) || [])[1] || '';
        key = { method, uri: u ? resolveAbsoluteUrl(u, baseUrl) : '', iv };
      }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      pendingDur = parseFloat(line.slice(8).split(',')[0]) || 0;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = parseByteRange(line);
      continue;
    }
    if (line.startsWith('#')) continue;
    const uri = resolveAbsoluteUrl(line, baseUrl);
    let byteRange = null;
    if (pendingRange) {
      const start = pendingRange.offset != null ? pendingRange.offset : lastRangeEnd;
      byteRange = { start, end: start + pendingRange.length - 1, length: pendingRange.length };
      lastRangeEnd = start + pendingRange.length;
      pendingRange = null;
    }
    segments.push({ index: segments.length, seq: seq + segments.length, duration: pendingDur, uri, byteRange, key });
    duration += pendingDur;
    pendingDur = 0;
  }
  return { valid: true, type: 'media', variants: [], segments, initUri, key, duration, lines };
}

export function rewriteOfflinePlaylist(parsed, { segmentUrl, initUrl = null, keyUrl = null }) {
  if (!parsed || !parsed.valid || parsed.type !== 'media') return '';
  let maxDur = 1;
  for (const s of parsed.segments) if (s.duration > maxDur) maxDur = s.duration;
  const out = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(maxDur))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  if (parsed.initUri && initUrl) {
    out.push(`#EXT-X-MAP:URI="${initUrl}"`);
  }
  let curKeyUri = '';
  for (let i = 0; i < parsed.segments.length; i++) {
    const seg = parsed.segments[i];
    if (seg.key && seg.key.uri && keyUrl) {
      const kUrl = typeof keyUrl === 'function' ? keyUrl(seg.key, i) : keyUrl;
      if (kUrl && kUrl !== curKeyUri) {
        const ivPart = seg.key.iv ? `,IV=${seg.key.iv}` : '';
        out.push(`#EXT-X-KEY:METHOD=${seg.key.method},URI="${kUrl}"${ivPart}`);
        curKeyUri = kUrl;
      }
    } else if (!seg.key && curKeyUri) {
      out.push('#EXT-X-KEY:METHOD=NONE');
      curKeyUri = '';
    }
    out.push(`#EXTINF:${(seg.duration || 4).toFixed(3)},`);
    out.push(segmentUrl(i, seg));
  }
  out.push('#EXT-X-ENDLIST');
  return out.join('\n') + '\n';
}

export function formatEta(remainingBytes, speedBps) {
  const r = Number(remainingBytes);
  const s = Number(speedBps);
  if (!Number.isFinite(r) || !Number.isFinite(s) || r <= 0 || s <= 0) return '';
  const sec = Math.ceil(r / s);
  if (sec < 60) return `~${sec} с`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem > 0 ? `~${min} м ${rem} с` : `~${min} м`;
  const hr = Math.floor(min / 60);
  return `~${hr} ч ${min % 60} м`;
}

export function countLabel(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return `${n} ${many}`;
  if (b > 1 && b < 5) return `${n} ${few}`;
  if (b === 1) return `${n} ${one}`;
  return `${n} ${many}`;
}

export function estimateStorageState(usedBytes, freeBytes, quotaBytes) {
  const used = Math.max(0, Number(usedBytes) || 0);
  const free = freeBytes != null && Number.isFinite(Number(freeBytes)) ? Math.max(0, Number(freeBytes)) : null;
  const quota = quotaBytes != null && Number.isFinite(Number(quotaBytes)) && Number(quotaBytes) > 0 ? Number(quotaBytes) : null;
  const total = quota || (free != null ? used + free : 0);
  const ratio = total > 0 ? Math.min(1, used / total) : 0;
  return { usedBytes: used, freeBytes: free, quotaBytes: quota, ratio };
}

// ---------- Многопоточное ускорение (Prism-style: dynamic segmentation + adaptive host cap) ----------
export const RAY_OPTIONS = ['auto', 4, 8, 12, 16];
export const DEFAULT_MIN_CHUNK_BYTES = 256 * 1024; // 256 КБ минимум для деления хвоста

export function normalizeRaysCount(raw, { isMobile = false } = {}) {
  if (raw === 'auto' || raw == null || raw === '') return isMobile ? 6 : 8;
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return isMobile ? 6 : 8;
  return Math.max(1, Math.min(16, n));
}

export function extractHost(rawUrl) {
  try {
    const raw = String(rawUrl || '').trim();
    if (!raw) return '';
    const u = new URL(raw, 'http://local');
    if (u.pathname === '/stream') {
      const inner = u.searchParams.get('url');
      if (inner) return new URL(inner).hostname.toLowerCase();
      return '';
    }
    const host = u.hostname.toLowerCase();
    return host === 'local' && !/^https?:\/\/local\b/i.test(raw) ? '' : host;
  } catch {
    return '';
  }
}

export function createDynamicRanges(totalBytes, desiredConnections = 8, minChunkBytes = DEFAULT_MIN_CHUNK_BYTES) {
  const total = Math.floor(Number(totalBytes) || 0);
  if (total <= 0) return [];
  const maxBySize = Math.max(1, Math.floor(total / Math.max(1, minChunkBytes)));
  const count = Math.max(1, Math.min(16, Math.floor(Number(desiredConnections) || 1), maxBySize));
  const chunkSize = Math.floor(total / count);
  const ranges = [];
  let start = 0;
  for (let i = 0; i < count; i++) {
    const end = i === count - 1 ? total - 1 : (start + chunkSize - 1);
    ranges.push({
      id: i,
      start,
      end,
      downloaded: 0,
      state: 'idle', // 'idle' | 'active' | 'done' | 'error'
    });
    start = end + 1;
  }
  return ranges;
}

// Когда один поток завершился раньше остальных, он «забирает» вторую половину самого большого
// оставшегося незавершённого фрагмента, чтобы убрать медленный «хвост» и держать канал загруженным.
export function stealHalfRange(ranges, minChunkBytes = DEFAULT_MIN_CHUNK_BYTES) {
  if (!Array.isArray(ranges) || !ranges.length) return null;
  let best = null;
  let bestRem = 0;
  for (const r of ranges) {
    if (!r || r.state === 'done') continue;
    const cursor = r.start + Math.max(0, Number(r.downloaded) || 0);
    const rem = r.end - cursor + 1;
    if (rem > bestRem) {
      bestRem = rem;
      best = r;
    }
  }
  if (!best || bestRem < minChunkBytes * 2) return null;
  const cursor = best.start + Math.max(0, Number(best.downloaded) || 0);
  const splitStart = cursor + Math.floor(bestRem / 2);
  if (splitStart <= cursor || splitStart > best.end) return null;
  const newRange = {
    id: ranges.length,
    start: splitStart,
    end: best.end,
    downloaded: 0,
    state: 'idle',
  };
  best.end = splitStart - 1;
  ranges.push(newRange);
  return newRange;
}

export function computeHostConcurrency(baseLimit, hostState, adaptive = true) {
  const base = Math.max(1, Math.min(16, Math.round(Number(baseLimit) || 8)));
  if (!adaptive || !hostState) return base;
  const cap = Number(hostState.cap);
  if (Number.isFinite(cap) && cap >= 1) return Math.max(1, Math.min(base, Math.round(cap)));
  return base;
}

export function recordHostOutcome(hostState, { ok = true, status = 0, baseLimit = 8 } = {}) {
  const st = hostState || { cap: baseLimit, okStreak: 0, errStreak: 0, throttledAt: 0 };
  const base = Math.max(1, Math.min(16, Math.round(Number(baseLimit) || 8)));
  if (!Number.isFinite(st.cap) || st.cap < 1) st.cap = base;
  if (ok) {
    st.errStreak = 0;
    st.okStreak = (st.okStreak || 0) + 1;
    if (st.cap < base && st.okStreak >= 10) {
      st.cap = Math.min(base, st.cap + 1);
      st.okStreak = 0;
    }
  } else {
    st.okStreak = 0;
    st.errStreak = (st.errStreak || 0) + 1;
    const isThrottle = status === 429 || status === 503 || status === 508 || status === 502;
    if (isThrottle || st.errStreak >= 2) {
      const nextCap = Math.max(1, Math.floor(Math.min(st.cap, base) * 0.6));
      st.cap = Math.min(st.cap, Math.max(1, nextCap));
      st.errStreak = 0;
      st.throttledAt = Date.now();
    }
  }
  return st;
}

export function pushSpeedSample(history, bps, maxSamples = 32) {
  const arr = Array.isArray(history) ? history.slice() : [];
  const val = Math.max(0, Math.round(Number(bps) || 0));
  arr.push(val);
  if (arr.length > maxSamples) return arr.slice(arr.length - maxSamples);
  return arr;
}

export function buildSpeedSparklinePoints(history, width = 180, height = 40) {
  const arr = Array.isArray(history) ? history.filter((n) => Number.isFinite(Number(n)) && Number(n) >= 0).map(Number) : [];
  if (!arr.length) return { line: '', area: '', peak: 0, avg: 0 };
  const peak = Math.max(...arr, 1);
  const avg = Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
  const w = Math.max(10, Number(width) || 180);
  const h = Math.max(10, Number(height) || 40);
  const pad = 2;
  const step = arr.length > 1 ? w / (arr.length - 1) : w;
  const pts = arr.map((v, i) => {
    const x = arr.length > 1 ? i * step : w / 2;
    const y = h - pad - (v / peak) * (h - pad * 2);
    return [Number(x.toFixed(1)), Number(y.toFixed(1))];
  });
  if (pts.length === 1) {
    const [x, y] = pts[0];
    return {
      line: `0,${y} ${w},${y}`,
      area: `M0,${h} L0,${y} L${w},${y} L${w},${h} Z`,
      peak,
      avg,
    };
  }
  const line = pts.map(([x, y]) => `${x},${y}`).join(' ');
  const area = `M0,${h} ` + pts.map(([x, y]) => `L${x},${y}`).join(' ') + ` L${w},${h} Z`;
  return { line, area, peak, avg };
}

export function summarizeSegmentStates(states, buckets = 48) {
  const arr = Array.isArray(states) ? states : [];
  const total = arr.length;
  if (!total) return [];
  if (total <= buckets) return arr.slice();
  const out = [];
  for (let i = 0; i < buckets; i++) {
    const from = Math.floor((i * total) / buckets);
    const to = Math.max(from + 1, Math.floor(((i + 1) * total) / buckets));
    let done = 0; let active = 0; let error = 0;
    for (let j = from; j < to; j++) {
      const s = arr[j];
      if (s === 2 || s === 'done') done++;
      else if (s === 1 || s === 'active') active++;
      else if (s === 3 || s === 'error') error++;
    }
    const len = to - from;
    if (error > 0) out.push('error');
    else if (done === len) out.push('done');
    else if (active > 0 || done > 0) out.push('active');
    else out.push('idle');
  }
  return out;
}

