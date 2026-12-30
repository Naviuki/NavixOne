'use strict';
// Резервный поиск серий для лицензированных/ограниченных релизов (если Anixart скрыл озвучки/серии)
// и быстрый точный добор таймкодов опенинга/эндинга (параллельно AniList + Shikimori -> AniSkip [op/mixed-op/ed/mixed-ed]
// + кэшируемый AniLibria) с учётом сезона, части, формата, озвучки и точной калибровки бампера/преролла.
const {
  skipFromLibriaEpisode,
  sanitizeSkipMarks,
  inferConsistentEnding,
  inferConsistentOpening,
  rangesAgree,
  verifySpanOffset,
  computeSkipChecksum,
  fuzzySimilarity,
  fuzzyRangeScore,
  classifyDubProfile,
  resolveSkipMarksCascade,
} = require('./skip-marks');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const SHIKI_UA = 'NavixOne/1.3.1';
const LIBRIA_HOSTS = ['https://anilibria.top', 'https://aniliberty.top'];

let customLibriaRequest = null;
function setLibriaRequest(fn) {
  customLibriaRequest = typeof fn === 'function' ? fn : null;
}

const fallbackCache = new Map(); // key -> { at, data }
const rawSkipCache = new Map(); // key -> { at, data: { aniSkip, libria, malId } }
const aniSkipLenCache = new Map(); // malId:ep:roundedLen -> { at, results }
const malCache = new Map(); // key -> { at, id }
const libriaReleaseCache = new Map(); // key -> { at, rel }

// Дедупликация одновременных сетевых запросов (ранний прогрев + добор после loadedmetadata не дублируют HTTP)
const inflightMal = new Map();
const inflightLibria = new Map();
const inflightRawSkip = new Map();

const TTL = 15 * 60 * 1000;
const LIBRIA_TTL = 30 * 60 * 1000;
const MAL_TTL = 60 * 60 * 1000;
const MAX_CACHE = 250;
const MAX_SKIP_CACHE = 500;

function pruneMap(map, limit = MAX_CACHE) {
  while (map.size > limit) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

const STOP_WORDS = new Set([
  'о', 'об', 'в', 'во', 'на', 'с', 'со', 'и', 'к', 'ко', 'по', 'из', 'за', 'от', 'до', 'для', 'про', 'под', 'над', 'при',
  'моем', 'моей', 'мое', 'мой', 'моя', 'мои', 'его', 'ее', 'их', 'это', 'эта', 'этот', 'как', 'что', 'где', 'когда',
  'the', 'of', 'in', 'to', 'a', 'an', 'and', 'or', 'for', 'as', 'at', 'by', 'on', 'with', 'from', 'that', 'this', 'my', 'i', 'got', 'was',
  'no', 'wa', 'ga', 'ni', 'wo', 'de', 'to', 'mo', 'kara', 'made',
  'tv', 'тв', 'anime', 'аниме', 'season', 'сезон', 'part', 'часть', 'cour', 'кур',
  'nd', 'rd', 'th', 'st', 'й', 'я', 'е', 'го', 'ый', 'ий', 'ой', 'ая', 'ое',
]);

const ROMAN_MAP = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
const ORDINAL_WORDS = {
  second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6,
  второй: 2, вторая: 2, третий: 3, третья: 3, четвертый: 4, четвертая: 4, пятый: 5, пятая: 5,
};

function parseNumOrRoman(tok) {
  if (!tok) return null;
  if (/^\d+$/.test(tok)) return Number(tok);
  return ROMAN_MAP[tok] || ORDINAL_WORDS[tok] || null;
}

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[’'`]/g, '')
    .replace(/(\d+)\s*-\s*(?:й|я|е|го|ый|ий|ой|ая|ое|st|nd|rd|th)(?![a-zа-я0-9])/gi, '$1')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

// Извлекаем сезон, часть, финал, формат (фильм/OVA/спин-офф) и очищенные смысловые токены названия
// Внимание: в JS \b не работает с кириллицей, поэтому на нормализованной строке (слова через пробел) используем (^|\s) и (?=\s|$).
function parseTitleMeta(raw) {
  const s = norm(raw);
  if (!s) return { raw: '', clean: '', tokens: [], season: null, part: null, isFinal: false, format: 'tv' };

  let format = 'tv';
  if (/(?:^|\s)(?:movie|film|gekijouban|фильм|полнометраж[a-zа-я0-9]*)(?=\s|$)/.test(s)) format = 'movie';
  else if (/(?:^|\s)(?:ova|oad|ona|special|recap|спэшл|спешл|ова|дайджест|дневник[a-zа-я0-9]*|nikki|diaries|coleus|колейус)(?=\s|$)/.test(s)) format = 'special';

  let season = null;
  let part = null;
  const isFinal = /(?:^|\s)(?:final\s+season|the\s+final|финальн[a-zа-я0-9]*\s+сезон|заключител[a-zа-я0-9]*\s+сезон|финал)(?=\s|$)/.test(s);

  // Часть / кур: "part 2", "part ii", "часть 2", "2 часть", "cour 2", "2-я часть", "вторая часть"
  const partM = s.match(/(?:^|\s)(?:part|cour|часть|кур)\s+(\d+|ii|iii|iv|v|vi|vii|viii|ix|x)(?=\s|$)/)
    || s.match(/(?:^|\s)(\d+|вторая|третья|четвертая|пятая)(?:st|nd|rd|th)?\s+(?:part|cour|часть|кур)(?=\s|$)/);
  if (partM) part = parseNumOrRoman(partM[1]);

  // Явный сезон: "4th season", "second season", "season 4", "4 сезон", "второй сезон", "s4", "tv 2", "season ii"
  const seasonM = s.match(/(?:^|\s)(\d+|second|third|fourth|fifth|sixth|второй|третий|четвертый|пятый)(?:st|nd|rd|th)?\s+(?:season|сезон)(?=\s|$)/)
    || s.match(/(?:^|\s)(?:season|сезон|tv|тв)\s+(\d+)(?=\s|$)/)
    || s.match(/(?:^|\s)s(\d+)(?=\s|$)/);
  if (seasonM) {
    season = parseNumOrRoman(seasonM[1]);
  } else {
    const seasonRomanM = s.match(/(?:^|\s)(?:season|сезон)\s+(ii|iii|iv|v|vi|vii|viii|ix|x)(?=\s|$)/);
    if (seasonRomanM) {
      season = ROMAN_MAP[seasonRomanM[1]] || null;
    } else {
      // Римская цифра или одиночное число в конце названия ("Слизь 4", "Overlord IV", "Меч 2")
      const withoutPart = s
        .replace(/(?:^|\s)(?:part|cour|часть|кур)\s+(?:\d+|ii|iii|iv|v|vi|vii|viii|ix|x)(?=\s|$)/g, ' ')
        .replace(/(?:^|\s)(?:\d+|вторая|третья|четвертая|пятая)(?:st|nd|rd|th)?\s+(?:part|cour|часть|кур)(?=\s|$)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const tailNum = withoutPart.match(/(?:^|\s)([2-9]|1\d)$/);
      if (tailNum) {
        season = Number(tailNum[1]);
      } else {
        const tailRoman = withoutPart.match(/(?:^|\s)(ii|iii|iv|v|vi|vii|viii|ix|x)$/);
        if (tailRoman) season = ROMAN_MAP[tailRoman[1]] || null;
      }
    }
  }

  // Убираем маркеры сезона/части/формата из текста перед токенизацией
  const stripped = s
    .replace(/(?:^|\s)(?:\d+|second|third|fourth|fifth|sixth|второй|третий|четвертый|пятый|вторая|третья|четвертая|пятая)(?:st|nd|rd|th)?\s+(?:season|сезон|part|часть|cour|кур)(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)(?:season|сезон|part|часть|cour|кур|tv|тв)\s+(?:\d+|ii|iii|iv|v|vi|vii|viii|ix|x)(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)(?:final\s+season|the\s+final|финальн[a-zа-я0-9]*\s+сезон|заключител[a-zа-я0-9]*\s+сезон|финал)(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)s\d+(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)(?:movie|film|gekijouban|фильм|ova|oad|special|спэшл|спешл|ова|tv|тв)(?=\s|$)/g, ' ')
    .replace(/(?:^|\s)(?:[2-9]|1\d|ii|iii|iv|v|vi|vii|viii|ix|x)(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const allTokens = stripped.split(' ').filter((w) => w.length > 1);
  const meaningful = allTokens.filter((w) => !STOP_WORDS.has(w));
  const tokens = meaningful.length ? meaningful : allTokens;

  return { raw: s, clean: stripped, tokens, season, part, isFinal, format };
}

// Строгое сравнение двух названий с учётом сезона, части, финала, формата и ключевых слов
function compareTitles(queryMeta, candMeta) {
  if (!queryMeta.tokens.length || !candMeta.tokens.length) return 0;

  // Разные форматы (ТВ vs фильм/OVA/спин-офф вроде «Дневники слизи») — жёсткий отказ
  if (queryMeta.format !== candMeta.format) return 0;

  // Строгая проверка сезона: если указаны разные сезоны — отказ (исключение: Final Season без номера против пронумерованного финала)
  const qS = queryMeta.season || 1;
  const cS = candMeta.season || 1;
  const finalCompatible = (queryMeta.isFinal && candMeta.isFinal)
    || (queryMeta.isFinal && !queryMeta.season && cS >= 2)
    || (candMeta.isFinal && !candMeta.season && qS >= 2);
  if (qS !== cS && !finalCompatible) return 0;

  // Если обе стороны явно указали часть (Part 1 vs Part 2) — должны совпадать
  if (queryMeta.part && candMeta.part && queryMeta.part !== candMeta.part) return 0;

  if (queryMeta.clean === candMeta.clean && queryMeta.clean.length >= 3) return 1.0;

  const fullSim = (queryMeta.clean.length >= 8 && candMeta.clean.length >= 8)
    ? fuzzySimilarity(queryMeta.clean, candMeta.clean)
    : 0;
  if (fullSim >= 0.85) {
    let score = Math.min(0.94, fullSim * 0.96);
    if (queryMeta.season && candMeta.season === queryMeta.season) score += 0.03;
    if (queryMeta.part && candMeta.part === queryMeta.part) score += 0.03;
    if (queryMeta.isFinal && candMeta.isFinal) score += 0.04;
    return Math.min(1, score);
  }

  const sa = new Set(queryMeta.tokens);
  const sb = new Set(candMeta.tokens);
  let hit = 0;
  let fuzzyHit = 0;
  const unmatchedB = [...sb];
  for (const w of sa) {
    if (sb.has(w)) {
      hit++;
      fuzzyHit += 1;
    } else if (w.length >= 5) {
      let bestSim = 0;
      for (const bw of unmatchedB) {
        if (bw.length < 5 || sa.has(bw)) continue;
        const sim = fuzzySimilarity(w, bw);
        if (sim > bestSim) bestSim = sim;
      }
      if (bestSim >= 0.78) fuzzyHit += bestSim * 0.92;
    }
  }
  if (!fuzzyHit) return 0;

  const union = sa.size + sb.size - fuzzyHit;
  const jaccard = fuzzyHit / Math.max(1, union);
  const dice = (2 * fuzzyHit) / (sa.size + sb.size);

  // Префиксное совпадение с подзаголовком ("Title" vs "Title: Subtitle") при >= 2 совпавших смысловых словах
  const isSubsetMatch = (hit === sa.size && sa.size >= 2 && candMeta.clean.startsWith(queryMeta.clean + ' '))
    || (hit === sb.size && sb.size >= 2 && queryMeta.clean.startsWith(candMeta.clean + ' '));

  if (sa.size <= 3 && fuzzyHit < sa.size && fuzzyHit / sa.size < 0.75) {
    return Math.min(jaccard, 0.45);
  }
  if (sb.size <= 3 && fuzzyHit < sb.size && fuzzyHit / sb.size < 0.75) {
    return Math.min(jaccard, 0.45);
  }

  let score = 0.55 * dice + 0.45 * jaccard;
  if (isSubsetMatch) score = Math.max(score, 0.78);
  if (queryMeta.season && candMeta.season === queryMeta.season) score += 0.04;
  if (queryMeta.part && candMeta.part === queryMeta.part) score += 0.04;
  if (queryMeta.isFinal && candMeta.isFinal) score += 0.05;
  return Math.min(1, score);
}

function scoreCandidateNames(candNames, queryMetas, candYear, queryYear, candFormat = null, candEpisodes = 0, queryEpisodes = 0) {
  if (!candNames.length || !queryMetas.length) return 0;
  const qFormat = queryMetas[0].format;
  if (candFormat) {
    const f = String(candFormat).toUpperCase();
    const isMovie = f === 'MOVIE';
    const isSpecial = f === 'OVA' || f === 'ONA' || f === 'SPECIAL' || f === 'MUSIC';
    if (qFormat === 'tv' && (isMovie || isSpecial)) {
      if (f !== 'ONA') return 0;
    }
    if (qFormat === 'movie' && !isMovie) return 0;
  }

  const candMetas = candNames.map(parseTitleMeta).filter((m) => m.tokens.length);
  let best = 0;
  for (const qm of queryMetas) {
    for (const cm of candMetas) {
      const s = compareTitles(qm, cm);
      if (s > best) best = s;
    }
  }
  if (best <= 0) return 0;

  const qy = Number(queryYear) || 0;
  const cy = Number(candYear) || 0;
  if (qy && cy) {
    const diff = Math.abs(cy - qy);
    if (diff === 0) best += 0.08;
    else if (diff === 1) best += 0.03;
    else if (diff >= 2) best -= 0.30;
  }

  // Дополнительный ти-брейкер по количеству серий (различает основной сезон и OVA/спэшлы того же года)
  const qe = Number(queryEpisodes) || 0;
  const ce = Number(candEpisodes) || 0;
  if (qe >= 4 && ce >= 1) {
    if (Math.abs(qe - ce) <= 1) best += 0.04;
    else if (ce <= 2 && qe >= 8) best -= 0.12;
  }

  return best;
}

function buildQueryList({ title, orig, alt }) {
  const base = [orig, title, alt]
    .flatMap((s) => String(s || '').split(/\s*[\/|]\s*/))
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const out = [...base];
  for (const s of base) {
    if (s.length > 30 && s.includes(':')) {
      const head = s.split(':')[0].trim();
      if (head.length >= 5) out.push(head);
    }
  }
  return [...new Set(out)];
}

// WebView-безопасный fetchJson с таймаутом (работает в Node.js, Android WebView и iOS WKWebView)
async function fetchJson(url, opts = {}, timeoutMs = 4500) {
  const { headers = {}, method = 'GET', body } = opts;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch {} }, timeoutMs) : null;
  try {
    const r = await fetch(url, {
      method,
      headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
      body,
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!r.ok) return null;
    return await r.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchLibriaJson(apiPath, timeoutMs = 4500) {
  for (const host of LIBRIA_HOSTS) {
    const url = `${host}${apiPath}`;
    try {
      if (customLibriaRequest) {
        const r = await customLibriaRequest(url, { ua: UA, headers: { Accept: 'application/json', Referer: `${host}/` } });
        if (!r || !r.ok) continue;
        return await r.json();
      }
      const data = await fetchJson(url, { headers: { Referer: `${host}/` } }, timeoutMs);
      if (data) return data;
    } catch { /* try next AniLibria mirror */ }
  }
  return null;
}

async function searchLibriaRelease({ title, orig, alt, year, episodesTotal = 0 }, minScore = 0.72) {
  const queries = buildQueryList({ title, orig, alt });
  if (!queries.length) return null;
  const cacheKey = `${norm(title)}|${norm(orig)}|${Number(year) || 0}|${minScore}`;
  const cached = libriaReleaseCache.get(cacheKey);
  if (cached && Date.now() - cached.at < LIBRIA_TTL) return cached.rel;

  if (inflightLibria.has(cacheKey)) return inflightLibria.get(cacheKey);

  const task = (async () => {
    const queryMetas = queries.map(parseTitleMeta).filter((m) => m.tokens.length);
    if (!queryMetas.length) return null;

    let bestItem = null;
    let bestScore = 0;

    const shortRu = String(title || '').includes(':') ? String(title).split(':')[0].trim() : '';
    const searchTerms = [...new Set([title, orig, shortRu, alt].map((s) => String(s || '').trim()).filter((s) => s.length >= 2))];

    const evalList = (list) => {
      if (!Array.isArray(list)) return;
      for (const it of list.slice(0, 10)) {
        const names = [
          it?.name?.main,
          it?.name?.english,
          it?.name?.alternative,
          it?.alias?.replace(/-/g, ' '),
        ].filter(Boolean);
        const typeVal = it?.type?.value || it?.type?.description || null;
        const sc = scoreCandidateNames(names, queryMetas, it?.year, year, typeVal, it?.episodes_total || 0, episodesTotal);
        if (sc > bestScore) { bestScore = sc; bestItem = it; }
      }
    };

    // Запрашиваем первые 2 термина параллельно (русское название + оригинал) — вдвое быстрее
    const primary = searchTerms.slice(0, 2);
    const settled = await Promise.allSettled(
      primary.map((q) => fetchLibriaJson(`/api/v1/app/search/releases?query=${encodeURIComponent(q)}`, 4200)),
    );
    for (const s of settled) if (s.status === 'fulfilled') evalList(s.value);

    // Если уверенного совпадения нет — пробуем укороченный/альтернативный запрос
    if (bestScore < Math.max(minScore, 0.82) && searchTerms[2]) {
      try {
        const list = await fetchLibriaJson(`/api/v1/app/search/releases?query=${encodeURIComponent(searchTerms[2])}`, 4000);
        evalList(list);
      } catch { /* сеть */ }
    }

    let rel = null;
    if (bestItem && bestScore >= minScore) {
      try {
        rel = await fetchLibriaJson(`/api/v1/anime/releases/${bestItem.id}`, 4500);
      } catch { rel = null; }
    }
    libriaReleaseCache.set(cacheKey, { at: Date.now(), rel });
    pruneMap(libriaReleaseCache, MAX_CACHE);
    return rel;
  })().finally(() => { inflightLibria.delete(cacheKey); });

  inflightLibria.set(cacheKey, task);
  return task;
}

// Резервные серии (AniLibria) — возвращают структуру, совместимую с экраном серий и встроенным плеером
async function findFallbackEpisodes({ title = '', orig = '', alt = '', year = 0 } = {}) {
  const key = `${norm(title)}|${norm(orig)}|${year || 0}`;
  const cached = fallbackCache.get(key);
  if (cached && Date.now() - cached.at < TTL) return cached.data;

  const rel = await searchLibriaRelease({ title, orig, alt, year }, 0.65);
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
  pruneMap(fallbackCache, MAX_CACHE);
  return data;
}

const ANILIST_QUERY = `query ($search: String) {
  Page(perPage: 12) {
    media(search: $search, type: ANIME) {
      idMal
      format
      seasonYear
      episodes
      title { romaji english native }
      synonyms
    }
  }
}`;

async function searchAniListMal(q, queryMetas, year, episodesTotal) {
  try {
    const j = await fetchJson('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: ANILIST_QUERY, variables: { search: q } }),
    }, 4000);
    const list = j?.data?.Page?.media;
    if (!Array.isArray(list)) return { id: null, score: 0 };
    let bestId = null; let bestSc = 0;
    for (const m of list) {
      if (!m?.idMal) continue;
      const names = [m.title?.romaji, m.title?.english, m.title?.native, ...(m.synonyms || [])].filter(Boolean);
      const sc = scoreCandidateNames(names, queryMetas, m.seasonYear, year, m.format, m.episodes || 0, episodesTotal);
      if (sc > bestSc) { bestSc = sc; bestId = Number(m.idMal); }
    }
    return { id: bestId, score: bestSc };
  } catch {
    return { id: null, score: 0 };
  }
}

// Shikimori API: id === MyAnimeList ID, отлично знает русские названия (russian) и точный год выхода
async function searchShikimoriMal(q, queryMetas, year, episodesTotal) {
  try {
    const list = await fetchJson(
      `https://shikimori.one/api/animes?search=${encodeURIComponent(q)}&limit=10`,
      { headers: { 'User-Agent': SHIKI_UA } },
      4000,
    );
    if (!Array.isArray(list)) return { id: null, score: 0 };
    let bestId = null; let bestSc = 0;
    for (const it of list) {
      const id = Number(it?.id);
      if (!id) continue;
      const names = [it.russian, it.name].filter(Boolean);
      const candYear = it.aired_on ? Number(String(it.aired_on).slice(0, 4)) : 0;
      const sc = scoreCandidateNames(names, queryMetas, candYear, year, it.kind, it.episodes || it.episodes_aired || 0, episodesTotal);
      if (sc > bestSc) { bestSc = sc; bestId = id; }
    }
    return { id: bestId, score: bestSc };
  } catch {
    return { id: null, score: 0 };
  }
}

// Поиск точного MAL ID: параллельно AniList (оригинал) + Shikimori (русское/оригинал), резерв Jikan v4
async function resolveMalId({ title, orig, alt, year, episodesTotal = 0 }) {
  const queries = buildQueryList({ title, orig, alt });
  if (!queries.length) return null;
  const key = `${norm(orig || title)}|${Number(year) || 0}`;
  const altKey = title ? `${norm(title)}|${Number(year) || 0}` : '';

  const c = malCache.get(key) || (altKey ? malCache.get(altKey) : null);
  if (c && Date.now() - c.at < MAL_TTL) return c.id;
  if (inflightMal.has(key)) return inflightMal.get(key);

  const task = (async () => {
    const queryMetas = queries.map(parseTitleMeta).filter((m) => m.tokens.length);
    if (!queryMetas.length) return null;

    let bestId = null;
    let bestSc = 0;
    const consider = (res) => {
      if (res && res.id && res.score > bestSc) { bestSc = res.score; bestId = res.id; }
    };

    // 1. Параллельный раунд: AniList (по оригиналу/первому запросу) + Shikimori (по русскому/оригиналу)
    const anilistQ = orig && orig.trim().length >= 2 ? orig.trim() : queries[0];
    const shikiQ = title && title.trim().length >= 2 ? title.trim() : queries[0];
    const round1 = [
      searchAniListMal(anilistQ, queryMetas, year, episodesTotal),
      searchShikimoriMal(shikiQ, queryMetas, year, episodesTotal),
    ];
    if (orig && title && norm(orig) !== norm(title)) {
      round1.push(searchShikimoriMal(orig.trim(), queryMetas, year, episodesTotal));
    }
    const r1 = await Promise.allSettled(round1);
    for (const s of r1) if (s.status === 'fulfilled') consider(s.value);

    // 2. Если раунд 1 не дал уверенного совпадения — параллельно пробуем альтернативный запрос на AniList + Jikan v4
    if (!bestId || bestSc < 0.72) {
      const round2 = [];
      const extraQ = queries.find((q) => q !== anilistQ && q !== shikiQ);
      if (extraQ) round2.push(searchAniListMal(extraQ, queryMetas, year, episodesTotal));
      round2.push((async () => {
        try {
          const j = await fetchJson(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(anilistQ)}&limit=10&sfw=false`, {}, 4500);
          const items = Array.isArray(j?.data) ? j.data : [];
          let jId = null; let jSc = 0;
          for (const it of items) {
            if (!it?.mal_id) continue;
            const names = [it.title, it.title_english, it.title_japanese, ...(it.title_synonyms || [])].filter(Boolean);
            const sc = scoreCandidateNames(names, queryMetas, it.year || it.aired?.prop?.from?.year, year, it.type, it.episodes || 0, episodesTotal);
            if (sc > jSc) { jSc = sc; jId = Number(it.mal_id); }
          }
          return { id: jId, score: jSc };
        } catch { return { id: null, score: 0 }; }
      })());
      const r2 = await Promise.allSettled(round2);
      for (const s of r2) if (s.status === 'fulfilled') consider(s.value);
    }

    const resolved = bestSc >= 0.72 ? bestId : null;
    const entry = { at: Date.now(), id: resolved };
    malCache.set(key, entry);
    if (altKey && resolved) malCache.set(altKey, entry);
    pruneMap(malCache, MAX_CACHE);
    return resolved;
  })().finally(() => { inflightMal.delete(key); });

  inflightMal.set(key, task);
  return task;
}

// Выбор лучшего результата AniSkip: поддерживает op + mixed-op и ed + mixed-ed,
// предпочитает чистый op/ed при близкой длительности серии.
function pickBestAniSkipEntry(list, kind, duration) {
  const allowed = kind === 'op' ? ['op', 'mixed-op'] : ['ed', 'mixed-ed'];
  const preferred = allowed[0];
  const d = Number(duration);
  const hasDur = Number.isFinite(d) && d > 60;
  const shortEp = hasDur && d <= 360;
  const minDur = shortEp ? 14 : 24;
  const maxDur = kind === 'op' ? 215 : 230;

  const items = (list || []).filter((r) => {
    if (!allowed.includes(r?.skipType) || !r?.interval) return false;
    const dur = Number(r.interval.endTime) - Number(r.interval.startTime);
    return dur >= minDur && dur <= maxDur;
  });
  if (!items.length) return null;

  const durScore = (r) => {
    const len = Number(r.interval.endTime) - Number(r.interval.startTime);
    if (shortEp) return len >= 18 && len <= 45 ? 0 : 1;
    if (len >= 80 && len <= 98) return 0; // идеальная стандартная длина ~85–95 с
    if (len >= 68 && len <= 112) return 1;
    if (len >= 45 && len <= 140) return 2;
    return 3;
  };

  const sortBest = (arr) => arr.slice().sort((a, b) => {
    const ea = Number(a.episodeLength) || 0;
    const eb = Number(b.episodeLength) || 0;
    if (hasDur) {
      const da = ea > 60 ? Math.abs(d - ea) : 999;
      const db = eb > 60 ? Math.abs(d - eb) : 999;
      // Если одна запись сильно ближе по длительности серии — она приоритетнее
      if (Math.abs(da - db) > 3) return da - db;
    }
    // При близкой длительности предпочитаем чистый op/ed над mixed-op/mixed-ed
    const typeA = a.skipType === preferred ? 0 : 1;
    const typeB = b.skipType === preferred ? 0 : 1;
    if (typeA !== typeB) return typeA - typeB;
    // Предпочитаем стандартную длину аниме OP/ED (~85–95 с)
    const dsA = durScore(a);
    const dsB = durScore(b);
    if (dsA !== dsB) return dsA - dsB;
    if (hasDur) {
      // Предпочитаем запись, где видео >= episodeLength (русский бампер в начале)
      const pa = ea > 60 && d >= ea - 2 ? 0 : 1;
      const pb = eb > 60 && d >= eb - 2 ? 0 : 1;
      return pa - pb;
    }
    return 0;
  });

  if (!hasDur) return sortBest(items)[0];

  // Отсекаем совсем другую нарезку (например, 48-минутный спэшл vs 24-минутная серия)
  const compatible = items.filter((r) => {
    const el = Number(r.episodeLength) || 0;
    return el <= 60 || Math.abs(d - el) <= 65;
  });
  if (!compatible.length) return null;
  return sortBest(compatible)[0];
}

function shiftRange(r, delta, duration) {
  if (!r) return null;
  const d = Number(duration) || 0;
  const start = Math.max(0, r.start + delta);
  const end = d > 60 ? Math.min(d, r.end + delta) : (r.end + delta);
  const minDur = d > 60 && d <= 360 ? 14 : 20;
  return end - start >= minDur ? { start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10 } : null;
}

function computeDelta(refOp, refEd, refLen, knownOp, knownEd, dur) {
  if (knownOp != null && refOp) {
    const d = knownOp - refOp.start;
    if (d >= -12 && d <= 48) return d;
  }
  if (knownEd != null && refEd) {
    const d = knownEd - refEd.start;
    if (d >= -12 && d <= 48 && (!refOp || refOp.start + d >= -5)) return d;
  }
  if (dur > 60 && refLen > 60) {
    const diff = dur - refLen;
    if (Math.abs(diff) <= 1.2) return 0; // мелкая погрешность контейнера — не сдвигаем
    if (diff > 1.2 && diff <= 42) {
      // Если сдвиг вперёд выталкивает эндинг за пределы файла — лишние секунды скорее всего в конце (сцена после титров / превью)
      if (refEd && refEd.end + diff > dur + 3) return 0;
      return diff; // типичный бампер/преролл русской озвучки в начале серии
    }
    if (diff < -1.2 && diff >= -12) return diff;
  }
  return 0;
}

function buildAniNeighborEpisodes(resultsList) {
  const out = [];
  for (const res of resultsList || []) {
    if (!Array.isArray(res) || !res.length) continue;
    const op = pickBestAniSkipEntry(res, 'op', 0);
    const ed = pickBestAniSkipEntry(res, 'ed', 0);
    const dur = Number(op?.episodeLength || ed?.episodeLength) || 0;
    if (dur <= 180) continue;
    out.push({
      duration: dur,
      opening: op?.interval ? { start: Number(op.interval.startTime), stop: Number(op.interval.endTime) } : null,
      ending: ed?.interval ? { start: Number(ed.interval.startTime), stop: Number(ed.interval.endTime) } : null,
    });
  }
  return out;
}

async function fetchAniSkipNeighbors(malId, episode) {
  const id = Number(malId);
  const epNum = Number(episode);
  if (!id || epNum < 2) return { inferredOpening: null, inferredEnding: null };
  const prev = [];
  for (let i = 1; i <= 3; i++) {
    if (epNum - i >= 1) prev.push(epNum - i);
  }
  if (!prev.length) return { inferredOpening: null, inferredEnding: null };
  const settled = await Promise.allSettled(
    prev.map((n) => fetchJson(
      `https://api.aniskip.com/v2/skip-times/${id}/${n}?types[]=op&types[]=mixed-op&types[]=ed&types[]=mixed-ed&episodeLength=0`,
      {},
      2800,
    )),
  );
  const rawLists = [];
  for (const s of settled) {
    const j = s.status === 'fulfilled' ? s.value : null;
    if (j && j.found && Array.isArray(j.results) && j.results.length) rawLists.push(j.results);
  }
  const eps = buildAniNeighborEpisodes(rawLists);
  if (!eps.length) return { inferredOpening: null, inferredEnding: null };
  return {
    inferredOpening: inferConsistentOpening(eps, 3),
    inferredEnding: inferConsistentEnding(eps, 2),
  };
}

// Загружаем «сырые» данные AniSkip (с кэшем по mal_id:ep:roundedLen) и AniLibria ПАРАЛЛЕЛЬНО (с дедупликацией и кэшем)
async function fetchAniSkipByLength(id, episode, episodeLength = 0) {
  const roundedLen = Number(episodeLength) > 60 ? Math.round(Number(episodeLength)) : 0;
  const cacheKey = `${id}:${episode}:${roundedLen}`;
  const cached = aniSkipLenCache.get(cacheKey);
  if (cached && Date.now() - cached.at < TTL * 2) return cached.results;

  const query = async (len) => {
    const j = await fetchJson(
      `https://api.aniskip.com/v2/skip-times/${id}/${episode}?types[]=op&types[]=mixed-op&types[]=ed&types[]=mixed-ed&episodeLength=${len}`,
      {},
      4200,
    );
    return j && j.found && Array.isArray(j.results) && j.results.length ? j.results : null;
  };

  let results = await query(roundedLen);
  if (!results && roundedLen > 0) {
    // Если жёсткий фильтр по длительности отбросил записи из-за бампера студии — fallback на episodeLength=0
    results = await query(0);
  }
  aniSkipLenCache.set(cacheKey, { at: Date.now(), results });
  pruneMap(aniSkipLenCache, MAX_SKIP_CACHE);
  return results;
}

async function fetchRawExternalSkip({ title, orig, alt, episode, year, malId, episodesTotal = 0, duration = 0 }) {
  const roundedLen = Number(duration) > 60 ? Math.round(Number(duration)) : 0;
  const key = `${Number(malId) || norm(orig || title)}|${Number(year) || 0}|${episode}|${roundedLen}`;
  const cached = rawSkipCache.get(key);
  if (cached && Date.now() - cached.at < TTL * 2) return cached.data;
  if (inflightRawSkip.has(key)) return inflightRawSkip.get(key);

  const task = (async () => {
    const aniSkipTask = (async () => {
      try {
        const id = Number(malId) || await resolveMalId({ title, orig, alt, year, episodesTotal });
        if (!id) return { aniSkip: null, malId: null };
        const results = await fetchAniSkipByLength(id, episode, roundedLen);
        return { aniSkip: results, malId: id };
      } catch {
        return { aniSkip: null, malId: Number(malId) || null };
      }
    })();

    const libriaTask = (async () => {
      try {
        // Строгий порог 0.78: никогда не подставлять метки чужого тайтла/сезона!
        const rel = await searchLibriaRelease({ title, orig, alt, year, episodesTotal }, 0.78);
        const eps = Array.isArray(rel?.episodes) ? rel.episodes : [];
        const ep = eps.find((o) => Number(o.ordinal) === episode);
        const skip = skipFromLibriaEpisode(ep);
        const inferredEnding = (!skip || !skip.ending) ? inferConsistentEnding(eps) : null;
        const inferredOpening = (!skip || !skip.opening) ? inferConsistentOpening(eps) : null;
        if (skip || inferredEnding || inferredOpening) {
          return { skip, duration: Number(ep?.duration) || 0, inferredEnding, inferredOpening };
        }
        return null;
      } catch {
        return null;
      }
    })();

    const [aniRes, libRes] = await Promise.allSettled([aniSkipTask, libriaTask]);
    const aniObj = aniRes.status === 'fulfilled' ? aniRes.value : { aniSkip: null, malId: Number(malId) || null };
    const libria = libRes.status === 'fulfilled' ? libRes.value : null;

    // Если свежая серия ещё не проиндексирована в AniSkip и у AniLibria нет совпадения — проверяем 3 предыдущие серии на AniSkip
    let aniInferred = null;
    if (!aniObj.aniSkip && aniObj.malId && episode >= 2 && (!libria?.skip || !libria.skip.ending)) {
      try {
        aniInferred = await fetchAniSkipNeighbors(aniObj.malId, episode);
      } catch {
        aniInferred = null;
      }
    }

    const data = { aniSkip: aniObj.aniSkip, libria, aniInferred, malId: aniObj.malId };
    rawSkipCache.set(key, { at: Date.now(), data });
    if (aniObj.malId && !malId) {
      rawSkipCache.set(`${aniObj.malId}|${Number(year) || 0}|${episode}|${roundedLen}`, { at: Date.now(), data });
    }
    pruneMap(rawSkipCache, MAX_SKIP_CACHE);
    return data;
  })().finally(() => { inflightRawSkip.delete(key); });

  inflightRawSkip.set(key, task);
  return task;
}

// Многоисточниковая нечёткая перекрёстная сверка и контрольная сумма меток OP/ED.
// Сопоставляет native (поток), audio (спектрально-энергетический якорь дорожки), subtitles (VTT/SRT/ASS),
// AniSkip, AniLibria и устойчивую базу сериала (inferred) с учётом профиля озвучки (бампер vs субтитры).
function crossVerifySkipMarks({
  native = null,
  audioCandidate = null,
  subtitleCandidate = null,
  aniCandidate = null,
  libCandidate = null,
  inferredOpening = null,
  inferredEnding = null,
  duration = 0,
  isLibriaStream = false,
  dub = '',
  source = '',
} = {}) {
  const dur = Number(duration) || 0;
  const dubProfile = classifyDubProfile(dub, source);
  const libriaMode = isLibriaStream || dubProfile.kind === 'libria';
  const subMode = dubProfile.kind === 'sub';
  const rank = {
    native: 4.0,
    audio: 3.1,
    subtitles: subMode ? 3.6 : 2.9,
    anilibria: libriaMode ? 3.5 : 2.5,
    aniskip: libriaMode ? 2.2 : (subMode ? 3.4 : 3.0),
    inferred: 1.0,
  };

  // Сдвигаем вторичный источник, если OP→ED пролёт и длительности доказывают тот же мастер серии
  const normCand = (c) => {
    if (!c) return null;
    const ref = Number(c.refLen || c.duration || 0);
    const diff = Number.isFinite(c.diff) ? c.diff : (dur > 60 && ref > 60 ? Math.abs(dur - ref) : 999);
    return { ...c, diff };
  };
  let shiftedBy = 0;
  const aniAdj = normCand(aniCandidate);
  const libAdj = normCand(libCandidate);
  const subAdj = normCand(subtitleCandidate ? { ...subtitleCandidate, refLen: dur, diff: 0 } : null);
  const audAdj = normCand(audioCandidate ? { ...audioCandidate, refLen: dur, diff: 0 } : null);
  const anchorPair = subAdj || audAdj;
  if (aniAdj && libAdj) {
    const offset = verifySpanOffset(aniAdj, libAdj);
    if (offset != null && Math.abs(offset) > 2.5) {
      const alignAniToLib = libriaMode || (libAdj.diff <= 2.5 && aniAdj.diff > 4.0);
      if (alignAniToLib) {
        aniAdj.opening = shiftRange(aniAdj.opening, offset, dur);
        aniAdj.ending = shiftRange(aniAdj.ending, offset, dur);
        shiftedBy = offset;
      } else if (aniAdj.diff <= 2.5 && libAdj.diff > 4.0) {
        libAdj.opening = shiftRange(libAdj.opening, -offset, dur);
        libAdj.ending = shiftRange(libAdj.ending, -offset, dur);
        shiftedBy = -offset;
      }
    }
  }
  // Если субтитры или аудио-анализ потока имеют оба маркера — выравниваем внешний источник точно под эту озвучку
  if (anchorPair && aniAdj && !shiftedBy) {
    const off = verifySpanOffset(aniAdj, anchorPair);
    if (off != null && Math.abs(off) > 1.8 && off >= dubProfile.expectedBumper[0] - 8 && off <= dubProfile.expectedBumper[1] + 24) {
      aniAdj.opening = shiftRange(aniAdj.opening, off, dur);
      aniAdj.ending = shiftRange(aniAdj.ending, off, dur);
      shiftedBy = off;
    }
  }
  if (anchorPair && libAdj && !shiftedBy) {
    const off = verifySpanOffset(libAdj, anchorPair);
    if (off != null && Math.abs(off) > 1.8 && off >= -10 && off <= 30) {
      libAdj.opening = shiftRange(libAdj.opening, off, dur);
      libAdj.ending = shiftRange(libAdj.ending, off, dur);
      shiftedBy = off;
    }
  }

  const buildInferredOp = () => {
    if (!inferredOpening || dur <= 180 || Math.abs(dur - inferredOpening.duration) > 6) return null;
    const start = Math.max(0, Math.round(inferredOpening.start * 10) / 10);
    const end = Math.min(dur, Math.round((start + inferredOpening.len) * 10) / 10);
    return end - start >= 24 ? { start, end } : null;
  };
  const buildInferredEd = () => {
    if (!inferredEnding || dur <= 180 || Math.abs(dur - inferredEnding.duration) > 65) return null;
    const start = Math.max(0, Math.round((dur - inferredEnding.fromEnd) * 10) / 10);
    const end = Math.min(dur, Math.round((start + inferredEnding.len) * 10) / 10);
    return end - start >= 22 ? { start, end } : null;
  };

  const resolveField = (field, infRange) => {
    const entries = [];
    if (native?.[field]) entries.push({ src: 'native', range: native[field], w: rank.native, diff: 0 });
    if (audAdj?.[field]) entries.push({ src: 'audio', range: audAdj[field], w: rank.audio, diff: 0 });
    if (subAdj?.[field]) entries.push({ src: 'subtitles', range: subAdj[field], w: rank.subtitles, diff: 0 });
    if (libAdj?.[field]) entries.push({ src: 'anilibria', range: libAdj[field], w: rank.anilibria, diff: libAdj.diff ?? 999 });
    if (aniAdj?.[field]) entries.push({ src: 'aniskip', range: aniAdj[field], w: rank.aniskip, diff: aniAdj.diff ?? 999 });
    if (infRange) entries.push({ src: 'inferred', range: infRange, w: rank.inferred, diff: 10 });
    if (!entries.length) return { range: null, votes: 0, realVotes: 0, agreed: [], src: null, fuzzyScore: 0 };

    // Гауссовская нечёткая кластеризация: плавно оцениваем близость границ и IoU вместо жёсткой ступеньки
    let best = null;
    for (const e of entries) {
      const agreed = [];
      let score = 0;
      let fuzzySum = 0;
      for (const o of entries) {
        if (o === e) {
          agreed.push(o);
          score += o.w;
          fuzzySum += 1;
          continue;
        }
        const fz = fuzzyRangeScore(e.range, o.range, 3.0, 3.5);
        if (rangesAgree(e.range, o.range, 2.5, 3.0) || fz >= 0.72) {
          agreed.push(o);
          score += o.w * Math.max(0.75, fz);
          fuzzySum += fz;
        } else if (fz >= 0.42) {
          score += o.w * fz * 0.25;
        }
      }
      const realAgreed = agreed.filter((o) => o.src !== 'inferred');
      const avgFuzzy = agreed.length ? fuzzySum / agreed.length : 0;
      const totalScore = score + (e.diff <= 2.0 ? 0.6 : 0) + (e.w * 0.1);
      if (!best || totalScore > best.score) {
        best = {
          entry: e,
          agreed,
          votes: Math.max(agreed.length, realAgreed.length),
          realVotes: realAgreed.length,
          score: totalScore,
          fuzzyScore: Math.round(avgFuzzy * 100) / 100,
        };
      }
    }

    let chosen = best.entry.range;
    if (best.realVotes >= 2 && best.entry.src !== 'native') {
      const pool = best.agreed.filter((o) => o.src !== 'inferred');
      const wSum = pool.reduce((a, o) => a + o.w, 0);
      if (wSum > 0) {
        const s = pool.reduce((a, o) => a + o.range.start * o.w, 0) / wSum;
        const en = pool.reduce((a, o) => a + o.range.end * o.w, 0) / wSum;
        chosen = { start: Math.round(s * 10) / 10, end: Math.round(en * 10) / 10 };
      }
    } else if (best.entry.src !== 'native') {
      const nativeEntry = entries.find((e) => e.src === 'native');
      if (nativeEntry && best.realVotes < 2) {
        chosen = nativeEntry.range;
        return { range: chosen, votes: 1, realVotes: 1, agreed: ['native'], src: 'native', fuzzyScore: 1 };
      }
    }

    const srcList = [...new Set(best.agreed.map((o) => o.src))];
    const primarySrc = best.entry.src;
    return { range: chosen, votes: best.votes, realVotes: best.realVotes, agreed: srcList, src: primarySrc, fuzzyScore: best.fuzzyScore };
  };

  const opRes = resolveField('opening', buildInferredOp());
  const edRes = resolveField('ending', buildInferredEd());

  const skip = sanitizeSkipMarks({ opening: opRes.range, ending: edRes.range }, dur);
  if (!skip) {
    return {
      skip: null,
      source: null,
      sources: [],
      verified: false,
      confidence: null,
      checksum: null,
      agreement: { opening: 0, ending: 0, shiftedBy: 0, fuzzyScore: 0, dubKind: dubProfile.kind },
    };
  }

  const cs = computeSkipChecksum(skip, dur);
  const sources = [...new Set([...(skip.opening ? opRes.agreed : []), ...(skip.ending ? edRes.agreed : [])])];
  const realSources = sources.filter((s) => s !== 'inferred');

  const opVerified = !skip.opening || opRes.votes >= 2;
  const edVerified = !skip.ending || edRes.votes >= 2;
  const exactDurMatch = (aniAdj && aniAdj.diff <= 2.0) || (libAdj && libAdj.diff <= 2.0) || !!native || !!subAdj || !!audAdj;
  const verified = cs.valid && opVerified && edVerified && (
    opRes.realVotes >= 2 || edRes.realVotes >= 2 || (sources.length >= 2 && exactDurMatch)
  );

  let confidence = 'medium';
  if (verified) confidence = 'verified';
  else if (realSources.length >= 1 && exactDurMatch) confidence = 'high';
  else if (realSources.length === 0) confidence = 'inferred';

  let usedSource = null;
  if (realSources.length > 1) usedSource = 'mixed';
  else if (realSources.length === 1) usedSource = realSources[0];
  else if (sources.includes('inferred')) usedSource = 'inferred';

  const fScores = [skip.opening ? opRes.fuzzyScore : null, skip.ending ? edRes.fuzzyScore : null].filter((v) => v != null);
  const fuzzyScore = fScores.length ? Math.round((fScores.reduce((a, b) => a + b, 0) / fScores.length) * 100) / 100 : 0;

  return {
    skip,
    source: usedSource,
    sources,
    verified,
    confidence,
    checksum: cs.checksum,
    agreement: {
      opening: skip.opening ? opRes.votes : 0,
      ending: skip.ending ? edRes.votes : 0,
      shiftedBy,
      fuzzyScore,
      dubKind: dubProfile.kind,
    },
  };
}

// Подробный добор таймкодов OP/ED с многоисточниковой перекрёстной проверкой и контрольной суммой.
// Возвращает { skip, malId, source, sources, verified, confidence, checksum, agreement }
async function lookupExternalSkipMarksDetailed({
  title = '', orig = '', alt = '', episode = 1, duration = 0, year = 0, malId = 0,
  dub = '', source = '', episodesTotal = 0,
  opStart = null, opEnd = null, edStart = null, edEnd = null,
  subOpStart = null, subOpEnd = null, subEdStart = null, subEdEnd = null,
  audioOpStart = null, audioOpEnd = null, audioEdStart = null, audioEdEnd = null,
  otherDubs = [],
} = {}) {
  const epNum = Number(episode);
  if (!Number.isFinite(epNum) || epNum <= 0) {
    return { skip: null, malId: Number(malId) || null, source: null, sources: [], verified: false, confidence: null, checksum: null, level: null, agreement: { opening: 0, ending: 0, shiftedBy: 0, fuzzyScore: 0, dubKind: classifyDubProfile(dub, source).kind } };
  }
  const dur = Number(duration) || 0;
  const numOrNull = (v) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const pairOrNull = (aRaw, bRaw) => {
    const a = numOrNull(aRaw);
    const b = numOrNull(bRaw);
    return (a != null && b != null && b > a) ? { start: a, end: b } : null;
  };
  const knownOp = numOrNull(opStart);
  const knownEd = numOrNull(edStart);
  const nativeOp = pairOrNull(opStart, opEnd);
  const nativeEd = pairOrNull(edStart, edEnd);
  const native = (nativeOp || nativeEd) ? { opening: nativeOp, ending: nativeEd } : null;

  const subOp = pairOrNull(subOpStart, subOpEnd);
  const subEd = pairOrNull(subEdStart, subEdEnd);
  const subtitleCandidate = (subOp || subEd) ? { opening: subOp, ending: subEd } : null;

  const audOp = pairOrNull(audioOpStart, audioOpEnd);
  const audEd = pairOrNull(audioEdStart, audioEdEnd);
  const audioCandidate = (audOp || audEd) ? { opening: audOp, ending: audEd } : null;

  const anchorOp = knownOp ?? subOp?.start ?? audOp?.start ?? null;
  const anchorEd = knownEd ?? subEd?.start ?? audEd?.start ?? null;

  const raw = await fetchRawExternalSkip({ title, orig, alt, episode: epNum, year, malId, episodesTotal, duration: dur });

  // Кандидат от AniSkip
  let aniCandidate = null;
  if (raw.aniSkip) {
    const opEntry = pickBestAniSkipEntry(raw.aniSkip, 'op', dur);
    const edEntry = pickBestAniSkipEntry(raw.aniSkip, 'ed', dur);
    const aniOp = opEntry ? { start: Number(opEntry.interval.startTime), end: Number(opEntry.interval.endTime) } : null;
    const aniEd = edEntry ? { start: Number(edEntry.interval.startTime), end: Number(edEntry.interval.endTime) } : null;
    const refLen = Number(opEntry?.episodeLength || edEntry?.episodeLength) || 0;
    const delta = computeDelta(aniOp, aniEd, refLen, anchorOp, anchorEd, dur);
    const op = aniOp ? shiftRange(aniOp, delta, dur) : null;
    const ed = aniEd ? shiftRange(aniEd, delta, dur) : null;
    if (op || ed) {
      aniCandidate = { opening: op, ending: ed, refLen, diff: dur > 60 && refLen > 60 ? Math.abs(dur - refLen) : 999 };
    }
  }

  // Кандидат от AniLibria
  let libCandidate = null;
  if (raw.libria?.skip) {
    const libDur = Number(raw.libria.duration) || 0;
    const compatible = !(dur > 60 && libDur > 60 && Math.abs(dur - libDur) > 65);
    if (compatible) {
      const libOp = raw.libria.skip.opening || null;
      const libEd = raw.libria.skip.ending || null;
      const delta = computeDelta(libOp, libEd, libDur, anchorOp, anchorEd, dur);
      const op = libOp ? shiftRange(libOp, delta, dur) : null;
      const ed = libEd ? shiftRange(libEd, delta, dur) : null;
      if (op || ed) {
        libCandidate = { opening: op, ending: ed, refLen: libDur, diff: dur > 60 && libDur > 60 ? Math.abs(dur - libDur) : 999 };
      }
    }
  }

  const isLibriaStream = /(libria|liberty|анилибр)/i.test(`${dub} ${source}`);
  const inferredOpening = raw.libria?.inferredOpening || raw.aniInferred?.inferredOpening || null;
  const inferredEnding = raw.libria?.inferredEnding || raw.aniInferred?.inferredEnding || null;
  const verifiedRes = crossVerifySkipMarks({
    native,
    subtitleCandidate,
    audioCandidate,
    aniCandidate,
    libCandidate,
    inferredOpening,
    inferredEnding,
    duration: dur,
    isLibriaStream,
    dub,
    source,
  });

  // L1 -> L2 (cross-dub с проверкой дельты длительности и интро-бампера) -> L3 (внешний резерв AniSkip / AniLibria / inferred)
  const cascade = resolveSkipMarksCascade({
    native,
    otherDubs,
    external: verifiedRes.skip ? { opening: verifiedRes.skip.opening, ending: verifiedRes.skip.ending, source: verifiedRes.source || 'aniskip', duration: dur } : (aniCandidate || libCandidate),
    inferredOpening,
    inferredEnding,
    duration: dur,
    dub,
    source,
  });

  let finalSkip = verifiedRes.skip;
  let finalSources = verifiedRes.sources || [];
  let finalSource = verifiedRes.source;
  let finalConfidence = verifiedRes.confidence;
  let finalChecksum = verifiedRes.checksum;
  if (cascade.skip) {
    const mergedOp = (verifiedRes.verified && verifiedRes.skip?.opening)
      ? verifiedRes.skip.opening
      : (cascade.skip.opening || verifiedRes.skip?.opening || null);
    const mergedEd = (verifiedRes.verified && verifiedRes.skip?.ending)
      ? verifiedRes.skip.ending
      : (cascade.skip.ending || verifiedRes.skip?.ending || null);
    const merged = sanitizeSkipMarks({ opening: mergedOp, ending: mergedEd }, dur);
    if (merged) {
      finalSkip = merged;
      if (cascade.sources.opening === 'cross-dub' || cascade.sources.ending === 'cross-dub') {
        if (!finalSources.includes('cross-dub')) finalSources = [...finalSources, 'cross-dub'];
        if (!finalSource) finalSource = 'cross-dub';
        if (!finalConfidence) finalConfidence = 'medium';
      }
      if (!finalChecksum) finalChecksum = computeSkipChecksum(finalSkip, dur).checksum;
    }
  }

  return {
    ...verifiedRes,
    skip: finalSkip,
    source: finalSource,
    sources: finalSources,
    confidence: finalConfidence,
    checksum: finalChecksum,
    level: cascade.level,
    malId: raw.malId || Number(malId) || null,
  };
}

async function lookupExternalSkipMarks(params = {}) {
  const res = await lookupExternalSkipMarksDetailed(params);
  return res.skip;
}

module.exports = {
  findFallbackEpisodes,
  lookupExternalSkipMarks,
  lookupExternalSkipMarksDetailed,
  parseTitleMeta,
  compareTitles,
  resolveMalId,
  pickBestAniSkipEntry,
  computeDelta,
  crossVerifySkipMarks,
  buildAniNeighborEpisodes,
  setLibriaRequest,
};
