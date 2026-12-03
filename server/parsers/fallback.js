'use strict';
// Резервный поиск серий для лицензированных/ограниченных релизов (если Anixart скрыл озвучки/серии)
// и фоновый добор таймкодов опенинга/эндинга (AniSkip + AniLibria), когда источник их не отдал.
const { skipFromLibriaEpisode } = require('./skip-marks');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const fallbackCache = new Map(); // key -> { at, data }
const skipCache = new Map(); // key -> { at, data }
const malCache = new Map(); // title -> { at, id }
const TTL = 15 * 60 * 1000;

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

function tokenSim(a, b) {
  const na = norm(a); const nb = norm(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.85;
  const sa = new Set(na.split(' ').filter((w) => w.length > 1));
  const sb = new Set(nb.split(' ').filter((w) => w.length > 1));
  if (!sa.size || !sb.size) return 0;
  let hit = 0;
  for (const w of sa) if (sb.has(w)) hit++;
  return (2 * hit) / (sa.size + sb.size);
}

async function fetchJson(url, timeoutMs = 9000) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) return null;
  return r.json();
}

function scoreLibriaItem(item, queries, year) {
  const names = [
    item?.name?.main,
    item?.name?.english,
    item?.name?.alternative,
    item?.alias?.replace(/-/g, ' '),
  ].filter(Boolean);
  let best = 0;
  for (const q of queries) {
    for (const n of names) {
      const s = tokenSim(q, n);
      if (s > best) best = s;
    }
  }
  if (year && item?.year && Math.abs(Number(item.year) - Number(year)) <= 1) best += 0.08;
  return best;
}

async function searchLibriaRelease({ title, orig, alt, year }) {
  const queries = [...new Set([title, orig, alt].map((s) => String(s || '').trim()).filter((s) => s.length >= 2))];
  if (!queries.length) return null;
  let bestItem = null;
  let bestScore = 0;
  for (const q of queries.slice(0, 2)) {
    try {
      const list = await fetchJson(`https://anilibria.top/api/v1/app/search/releases?query=${encodeURIComponent(q)}`);
      if (!Array.isArray(list)) continue;
      for (const it of list.slice(0, 8)) {
        const sc = scoreLibriaItem(it, queries, year);
        if (sc > bestScore) { bestScore = sc; bestItem = it; }
      }
      if (bestScore >= 0.85) break;
    } catch { /* пробуем следующий запрос */ }
  }
  if (!bestItem || bestScore < 0.45) return null;
  try {
    return await fetchJson(`https://anilibria.top/api/v1/anime/releases/${bestItem.id}`);
  } catch { return null; }
}

// Резервные серии (AniLibria) — возвращают структуру, совместимую с экраном серий и встроенным плеером
async function findFallbackEpisodes({ title = '', orig = '', alt = '', year = 0 } = {}) {
  const key = `${norm(title)}|${norm(orig)}|${year || 0}`;
  const cached = fallbackCache.get(key);
  if (cached && Date.now() - cached.at < TTL) return cached.data;

  const rel = await searchLibriaRelease({ title, orig, alt, year });
  const rawEps = Array.isArray(rel?.episodes) ? rel.episodes : [];
  if (!rawEps.length) {
    const empty = { found: false, types: [], sources: [], episodes: [] };
    fallbackCache.set(key, { at: Date.now(), data: empty });
    return empty;
  }

  const libriaId = rel.id;
  const typeId = -9001;
  const sourceId = -9001;
  const typeObj = {
    id: typeId,
    name: 'AniLibria (резервный источник)',
    workers: 'AniLiberty / AniLibria',
    episodes_count: rawEps.length,
    view_count: 0,
    is_sub: false,
    _fallback: true,
  };
  const sourceObj = {
    id: sourceId,
    name: 'Libria',
    episodes_count: rawEps.length,
    type: typeObj,
    _fallback: true,
  };
  const episodes = rawEps
    .slice()
    .sort((a, b) => Number(a.ordinal || 0) - Number(b.ordinal || 0))
    .map((e, idx) => {
      const pos = Number(e.ordinal) || (idx + 1);
      return {
        position: pos,
        name: e.name ? `${pos} серия — ${e.name}` : `${pos} серия`,
        url: `https://anilibria.top/?id=${libriaId}&ep=${pos}`,
        iframe: false,
        is_watched: false,
        is_filler: false,
        source: sourceObj,
        sourceId,
        _fallbackUrl: true,
        _skip: skipFromLibriaEpisode(e),
      };
    });

  const data = { found: true, provider: 'AniLibria', types: [typeObj], sources: [sourceObj], episodes };
  fallbackCache.set(key, { at: Date.now(), data });
  return data;
}

// Поиск MAL ID через Jikan API (для AniSkip)
async function resolveMalId({ title, orig, year }) {
  const key = norm(orig || title);
  if (!key) return null;
  const c = malCache.get(key);
  if (c && Date.now() - c.at < TTL * 4) return c.id;
  const queries = [...new Set([orig, title].map((s) => String(s || '').trim()).filter((s) => s.length >= 2))];
  for (const q of queries) {
    try {
      const j = await fetchJson(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(q)}&limit=5&sfw=false`, 7000);
      const items = Array.isArray(j?.data) ? j.data : [];
      let best = null; let bestSc = 0;
      for (const it of items) {
        const names = [it.title, it.title_english, it.title_japanese, ...(it.title_synonyms || [])].filter(Boolean);
        let sc = 0;
        for (const n of names) sc = Math.max(sc, tokenSim(q, n));
        if (year && it.year && Math.abs(Number(it.year) - Number(year)) <= 1) sc += 0.1;
        if (sc > bestSc) { bestSc = sc; best = it; }
      }
      if (best && bestSc >= 0.45 && best.mal_id) {
        malCache.set(key, { at: Date.now(), id: best.mal_id });
        return best.mal_id;
      }
    } catch { /* сеть/лимит Jikan */ }
  }
  malCache.set(key, { at: Date.now(), id: null });
  return null;
}

// Внешние таймкоды опенинга и эндинга (AniSkip + резервный AniLibria)
async function lookupExternalSkipMarks({ title = '', orig = '', episode = 1, duration = 0, year = 0, malId = 0 } = {}) {
  const epNum = Number(episode);
  if (!Number.isFinite(epNum) || epNum <= 0) return null;
  const key = `${malId || norm(orig || title)}:${epNum}`;
  const cached = skipCache.get(key);
  if (cached && Date.now() - cached.at < TTL * 2) return cached.data;

  let opening = null;
  let ending = null;

  // 1. AniSkip (самая полная база таймкодов OP/ED для всех аниме)
  try {
    const id = Number(malId) || await resolveMalId({ title, orig, year });
    if (id) {
      const len = Number(duration) > 60 ? `&episodeLength=${Math.round(Number(duration))}` : '&episodeLength=0';
      const j = await fetchJson(`https://api.aniskip.com/v2/skip-times/${id}/${epNum}?types[]=op&types[]=ed${len}`, 7000);
      if (j && j.found && Array.isArray(j.results)) {
        for (const r of j.results) {
          const iv = r.interval;
          if (!iv || !(iv.endTime - iv.startTime >= 5)) continue;
          const range = { start: Number(iv.startTime), end: Number(iv.endTime) };
          if (r.skipType === 'op' && !opening) opening = range;
          if (r.skipType === 'ed' && !ending) ending = range;
        }
      }
    }
  } catch { /* AniSkip недоступен */ }

  // 2. Если чего-то не хватает — пробуем AniLibria (у многих тайтлов точные метки под русские релизы)
  if (!opening || !ending) {
    try {
      const rel = await searchLibriaRelease({ title, orig, year });
      const ep = (rel?.episodes || []).find((o) => Number(o.ordinal) === epNum);
      const libSkip = skipFromLibriaEpisode(ep);
      if (libSkip) {
        if (!opening && libSkip.opening) opening = libSkip.opening;
        if (!ending && libSkip.ending) ending = libSkip.ending;
      }
    } catch { /* игнор */ }
  }

  const out = opening || ending ? { opening, ending } : null;
  skipCache.set(key, { at: Date.now(), data: out });
  return out;
}

module.exports = { findFallbackEpisodes, lookupExternalSkipMarks };
