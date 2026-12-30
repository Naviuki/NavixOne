// Клиентский анализатор дорожек субтитров и огибающей звука для точного автоопределения OP/ED.
// Работает на всех платформах (веб, ПК, Android WebView, iOS WKWebView) без нагрузки на CPU/GPU
// и не перехватывает аудиопоток <video> (не мешает audio.js и кросс-доменному воспроизведению).

const OP_RE = /(?:^|[\s\[\(\-_:])(?:op|opening|op\s*\d|intro\s+song|theme\s+song|опенинг|заставк[а-я]*)(?:$|[\s\]\)\-_:0-9])/i;
const ED_RE = /(?:^|[\s\[\(\-_:])(?:ed|ending|ed\s*\d|outro\s+song|credits?|end\s+theme|эндинг|титры|концовк[а-я]*)(?:$|[\s\]\)\-_:0-9])/i;
const LYRIC_RE = /(?:[♪♫♬♩]|karaoke|romaji|lyrics?|song|песн|караоке)/i;

function usableRange(start, end, duration = 0) {
  const a = Number(start);
  const b = Number(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a || b - a < 2) return null;
  const d = Number(duration);
  if (Number.isFinite(d) && d > 60 && b > d + 2) return null;
  return { start: Math.round(a * 10) / 10, end: Math.round((d > 60 ? Math.min(d, b) : b) * 10) / 10 };
}

function mergeClusters(items, maxGap = 15) {
  if (!items.length) return [];
  const sorted = items.slice().sort((a, b) => a.start - b.start);
  const out = [{ start: sorted[0].start, end: sorted[0].end, count: 1 }];
  for (let i = 1; i < sorted.length; i++) {
    const prev = out[out.length - 1];
    const cur = sorted[i];
    if (cur.start - prev.end <= maxGap) {
      prev.end = Math.max(prev.end, cur.end);
      prev.count++;
    } else {
      out.push({ start: cur.start, end: cur.end, count: 1 });
    }
  }
  return out;
}

function pickBestCluster(clusters, minDur, maxDur, minCount = 1, duration = 0) {
  const valid = clusters.filter((cl) => {
    const len = cl.end - cl.start;
    return cl.count >= minCount && len >= minDur && len <= maxDur;
  });
  if (!valid.length) return null;
  valid.sort((a, b) => {
    const da = Math.abs((a.end - a.start) - 90);
    const db = Math.abs((b.end - b.start) - 90);
    return (da - b.count * 2) - (db - a.count * 2);
  });
  return usableRange(valid[0].start, valid[0].end, duration);
}

// Анализ загруженных субтитров (<video>.textTracks) по тегам, стилям и музыкальным кластерам (♪/♫/♬)
export function analyzeTextTrackCues(cues, duration = 0) {
  if (!Array.isArray(cues) || cues.length < 2) return null;
  const normalized = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const start = Number(c.startTime ?? c.start);
    const end = Number(c.endTime ?? c.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    normalized.push({ start, end, text: String(c.text || ''), style: String(c.id || c.style || '') });
  }
  if (normalized.length < 2) return null;
  normalized.sort((a, b) => a.start - b.start);

  const maxEnd = normalized[normalized.length - 1].end;
  const d = Number(duration) > 60 ? Number(duration) : (maxEnd > 180 ? maxEnd : 0);
  const edFloor = d > 60 ? d * 0.48 : 600;
  const opCeil = d > 60 ? d * 0.55 : 720;

  const opTagged = [];
  const edTagged = [];
  const lyricCues = [];
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    const meta = `${c.style} ${c.text}`;
    if (OP_RE.test(meta)) opTagged.push(c);
    else if (ED_RE.test(meta)) edTagged.push(c);
    if (LYRIC_RE.test(meta)) lyricCues.push(c);
  }

  let opening = pickBestCluster(mergeClusters(opTagged.filter((c) => c.start < opCeil), 18), 45, 160, 1, d);
  let ending = pickBestCluster(mergeClusters(edTagged.filter((c) => c.start >= edFloor), 18), 40, 180, 1, d);

  if (!opening) opening = pickBestCluster(mergeClusters(lyricCues, 15).filter((cl) => cl.start < opCeil), 55, 130, 3, d);
  if (!ending) ending = pickBestCluster(mergeClusters(lyricCues, 15).filter((cl) => cl.start >= edFloor), 50, 145, 3, d);

  return (opening || ending) ? { opening, ending } : null;
}

// Сравнение нечёткой огибающей звуковой энергии/спектрального потока (Float32Array) вокруг предполагаемых границ OP/ED.
// Возвращает уточнённые границы только при выраженном акустическом переходе (высокое отношение сигнал/шум).
export function refineRangeByAudioEnvelope(env, stepSec, range, windowSec = 6) {
  if (!env || !env.length || !(stepSec > 0) || !range) return null;
  const n = env.length;
  const findSharpEdge = (targetSec) => {
    const center = Math.round(targetSec / stepSec);
    const radius = Math.max(1, Math.round(windowSec / stepSec));
    const lo = Math.max(2, center - radius);
    const hi = Math.min(n - 3, center + radius);
    if (lo >= hi) return null;
    let sumAbs = 0;
    let cnt = 0;
    let bestIdx = -1;
    let bestDelta = 0;
    for (let i = lo; i <= hi; i++) {
      const before = (env[i - 2] + env[i - 1]) * 0.5;
      const after = (env[i] + env[i + 1]) * 0.5;
      const delta = Math.abs(after - before);
      sumAbs += delta;
      cnt++;
      if (delta > bestDelta) { bestDelta = delta; bestIdx = i; }
    }
    const mean = cnt ? sumAbs / cnt : 0;
    if (bestIdx < 0 || mean <= 1e-4 || bestDelta < mean * 2.2) return null;
    return Math.round(bestIdx * stepSec * 10) / 10;
  };
  const s = findSharpEdge(range.start);
  const e = findSharpEdge(range.end);
  if (s == null && e == null) return null;
  return usableRange(s ?? range.start, e ?? range.end);
}

// Неблокирующий наблюдатель субтитров <video> (0 мс накладных расходов, автоматическая очистка)
export function createLiveSkipProbe(video, { onSubtitles } = {}) {
  let disposed = false;
  let lastKey = '';
  let timer = 0;
  const watchedTracks = new Set();

  const scan = () => {
    if (disposed || !video || !video.textTracks) return;
    const allCues = [];
    for (let i = 0; i < video.textTracks.length; i++) {
      const tr = video.textTracks[i];
      if (!tr || (tr.kind !== 'subtitles' && tr.kind !== 'captions' && tr.kind !== 'chapters')) continue;
      if (!tr.cues || !tr.cues.length) continue;
      for (let j = 0; j < tr.cues.length; j++) allCues.push(tr.cues[j]);
    }
    if (allCues.length < 2) return;
    const dur = Number.isFinite(video.duration) && video.duration > 60 ? video.duration : 0;
    const res = analyzeTextTrackCues(allCues, dur);
    if (!res) return;
    const key = `${res.opening ? `${res.opening.start}-${res.opening.end}` : 'x'}|${res.ending ? `${res.ending.start}-${res.ending.end}` : 'x'}`;
    if (key === lastKey) return;
    lastKey = key;
    if (onSubtitles) onSubtitles(res);
  };

  const scheduleScan = () => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(scan, 120);
  };

  const bindTrack = (tr) => {
    if (!tr || watchedTracks.has(tr)) return;
    watchedTracks.add(tr);
    try { tr.addEventListener('cuechange', scheduleScan); } catch { /* old WebView */ }
  };

  const onAddTrack = (ev) => {
    if (ev?.track) bindTrack(ev.track);
    scheduleScan();
  };

  const tl = video?.textTracks;
  if (tl) {
    for (let i = 0; i < tl.length; i++) bindTrack(tl[i]);
    try { tl.addEventListener('addtrack', onAddTrack); } catch { /* old WebView */ }
  }

  return {
    getLast: () => {
      if (!video?.textTracks) return null;
      const all = [];
      for (let i = 0; i < video.textTracks.length; i++) {
        const tr = video.textTracks[i];
        if (!tr?.cues?.length) continue;
        for (let j = 0; j < tr.cues.length; j++) all.push(tr.cues[j]);
      }
      const dur = Number.isFinite(video.duration) && video.duration > 60 ? video.duration : 0;
      return analyzeTextTrackCues(all, dur);
    },
    scanNow: scan,
    reset() { lastKey = ''; clearTimeout(timer); },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      if (tl) {
        try { tl.removeEventListener('addtrack', onAddTrack); } catch { /* ignore */ }
      }
      for (const tr of watchedTracks) {
        try { tr.removeEventListener('cuechange', scheduleScan); } catch { /* ignore */ }
      }
      watchedTracks.clear();
    },
  };
}
