'use strict';
// Резервный поиск серий для лицензированных/ограниченных релизов (если Anixart скрыл озвучки/серии)
// и точный фоновый добор таймкодов опенинга/эндинга (AniList -> AniSkip + строгий AniLibria)
// с учётом сезона, части, формата и сдвига преролла/бампера озвучки.
const { skipFromLibriaEpisode, sanitizeSkipMarks } = require('./skip-marks');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const fallbackCache = new Map(); // key -> { at, data }
const rawSkipCache = new Map(); // key -> { at, data: { aniSkip, libria } }
const malCache = new Map(); // key -> { at, id }
const TTL = 15 * 60 * 1000;

const STOP_WORDS = new Set([
  'о', 'об', 'в', 'во', 'на', 'с', 'со', 'и', 'к', 'ко', 'по', 'из', 'за', 'от', 'до', 'для', 'про', 'под', 'над', 'при',
  'моем', 'моей', 'мое', 'мой', 'моя', 'мои', 'его', 'ее', 'их', 'это', 'эта', 'этот', 'как', 'что', 'где', 'когда',
  'the', 'of', 'in', 'to', 'a', 'an', 'and', 'or', 'for', 'as', 'at', 'by', 'on', 'with', 'from', 'that', 'this', 'my', 'i', 'got', 'was',
  'no', 'wa', 'ga', 'ni', 'wo', 'de', 'to', 'mo', 'kara', 'made',
  'tv', 'тв', 'anime', 'аниме', 'season', 'сезон', 'part', 'часть', 'cour', 'кур', 'nd', 'rd', 'th', 'st',
]);

const ROMAN_MAP = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[’'`]/g, '')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

// Извлекаем сезон, часть, формат (фильм/OVA/спин-офф) и очищенные смысловые токены названия
function parseTitleMeta(raw) {
  const s = norm(raw);
  if (!s) return { raw: '', clean: '', tokens: [], season: null, part: null, format: 'tv' };

  let format = 'tv';
  if (/\b(movie|film|gekijouban|фильм|полнометраж\w*)\b/.test(s)) format = 'movie';
  else if (/\b(ova|oad|ona|special|recap|спэшл|спешл|ова|дайджест|дневник\w*|nikki|diaries|coleus|колейус)\b/.test(s)) format = 'special';

  let season = null;
  let part = null;

  // Часть / кур: "part 2", "часть 2", "2 часть", "cour 2"
  const partM = s.match(/\b(?:part|cour|часть|кур)\s*(\d+)\b/) || s.match(/\b(\d+)(?:st|nd|rd|th)?\s*(?:part|cour|часть|кур)\b/);
  if (partM) part = Number(partM[1]);

  // Явный сезон: "4th season", "season 4", "4 сезон", "сезон 4", "s4"
  const seasonM = s.match(/\b(\d+)(?:st|nd|rd|th)?\s*(?:season|сезон)\b/)
    || s.match(/\b(?:season|сезон)\s*(\d+)\b/)
    || s.match(/\bs(\d+)\b/);
  if (seasonM) {
    season = Number(seasonM[1]);
  } else {
    // Римская цифра или одиночное число в конце названия ("Слизь 4", "Overlord IV", "Меч 2")
    const withoutPart = s.replace(/\b(?:part|cour|часть|кур)\s*\d+\b/g, '').replace(/\b\d+(?:st|nd|rd|th)?\s*(?:part|cour|часть|кур)\b/g, '').trim();
    const tailNum = withoutPart.match(/(?:^|\s)([2-9]|1\d)$/);
    if (tailNum) {
      season = Number(tailNum[1]);
    } else {
      const tailRoman = withoutPart.match(/(?:^|\s)(ii|iii|iv|v|vi|vii|viii|ix|x)$/);
      if (tailRoman) season = ROMAN_MAP[tailRoman[1]] || null;
    }
  }

  // Убираем маркеры сезона/части/формата из текста перед токенизацией
  const stripped = s
    .replace(/\b\d+(?:st|nd|rd|th)?\s*(?:season|сезон|part|часть|cour|кур)\b/g, ' ')
    .replace(/\b(?:season|сезон|part|часть|cour|кур)\s*\d+\b/g, ' ')
    .replace(/\bs\d+\b/g, ' ')
    .replace(/\b(?:movie|film|gekijouban|фильм|ova|oad|special|спэшл|спешл|ова|tv|тв)\b/g, ' ')
    .replace(/(?:^|\s)(?:[2-9]|1\d|ii|iii|iv|v|vi|vii|viii|ix|x)(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const allTokens = stripped.split(' ').filter((w) => w.length > 1);
  const meaningful = allTokens.filter((w) => !STOP_WORDS.has(w));
  const tokens = meaningful.length ? meaningful : allTokens;

  return { raw: s, clean: stripped, tokens, season, part, format };
}

// Строгое сравнение двух названий с учётом сезона, части, формата и отличимых ключевых слов
function compareTitles(queryMeta, candMeta) {
  if (!queryMeta.tokens.length || !candMeta.tokens.length) return 0;

  // Разные форматы (ТВ vs фильм/OVA/спин-офф вроде «Дневники слизи») — жёсткий отказ
  if (queryMeta.format !== candMeta.format) return 0;

  // Строгая проверка сезона: если в запросе указан сезон > 1, кандидат ОБЯЗАН быть тем же сезоном!
  const qS = queryMeta.season || 1;
  const cS = candMeta.season || 1;
  if (qS !== cS) return 0;

  // Если обе стороны явно указали часть (Part 1 vs Part 2) — должны совпадать
  if (queryMeta.part && candMeta.part && queryMeta.part !== candMeta.part) return 0;

  if (queryMeta.clean === candMeta.clean && queryMeta.clean.length >= 3) return 1.0;

  const sa = new Set(queryMeta.tokens);
  const sb = new Set(candMeta.tokens);
  let hit = 0;
  for (const w of sa) if (sb.has(w)) hit++;
  if (!hit) return 0;

  const union = sa.size + sb.size - hit;
  const jaccard = hit / union;
  const dice = (2 * hit) / (sa.size + sb.size);

  // Критично: если значимое «якорное» слово запроса отсутствует (например «слизь» vs «меч»),
  // короткие названия с 2–3 токенами не должны проходить только за счёт общей фразы «перерождении»
  if (sa.size <= 3 && hit < sa.size) {
    // Разрешаем, только если у кандидата много слов и почти все слова запроса совпали, но не 1 из 2
    if (hit / sa.size < 0.75) return Math.min(jaccard, 0.45);
  }
  if (sb.size <= 3 && hit < sb.size && hit / sb.size < 0.75) {
    return Math.min(jaccard, 0.45);
  }

  // Взвешиваем Jaccard и Dice — штрафует лишние отличающиеся слова (в отличие от прежнего includes -> 0.85)
  let score = 0.55 * dice + 0.45 * jaccard;
  if (queryMeta.season && candMeta.season === queryMeta.season) score += 0.04;
  if (queryMeta.part && candMeta.part === queryMeta.part) score += 0.04;
  return Math.min(1, score);
}

function scoreCandidateNames(candNames, queryMetas, candYear, queryYear, candFormat = null) {
  if (!candNames.length || !queryMetas.length) return 0;
  const qFormat = queryMetas[0].format;
  if (candFormat) {
    const f = String(candFormat).toUpperCase();
    const isMovie = f === 'MOVIE';
    const isSpecial = f === 'OVA' || f === 'ONA' || f === 'SPECIAL' || f === 'MUSIC';
    if (qFormat === 'tv' && (isMovie || isSpecial)) {
      // ONA иногда используется для ТВ-сериалов, но MOVIE/OVA/SPECIAL — точно не ТВ-сезон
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
  return best;
}

function buildQueryList({ title, orig, alt }) {
  const base = [orig, title, alt]
    .flatMap((s) => String(s || '').split(/\s*[\/|]\s*/))
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  const out = [...base];
  for (const s of base) {
    if (s.length > 35 && s.includes(':')) {
      const head = s.split(':')[0].trim();
      if (head.length >= 6) out.push(head);
    }
  }
  return [...new Set(out)];
}

async function fetchJson(url, opts = {}, timeoutMs = 9000) {
  const { headers = {}, method = 'GET', body } = opts;
  const r = await fetch(url, {
    method,
    headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) return null;
  return r.json();
}

async function searchLibriaRelease({ title, orig, alt, year }, minScore = 0.72) {
  const queries = buildQueryList({ title, orig, alt });
  if (!queries.length) return null;
  const queryMetas = queries.map(parseTitleMeta).filter((m) => m.tokens.length);
  if (!queryMetas.length) return null;

  let bestItem = null;
  let bestScore = 0;
  // Сначала ищем по русскому названию (для AniLibria оно основное), затем по оригиналу и укороченному заголовку до двоеточия
  const shortRu = String(title || '').includes(':') ? String(title).split(':')[0].trim() : '';
  const searchTerms = [...new Set([title, orig, shortRu, alt].map((s) => String(s || '').trim()).filter((s) => s.length >= 2))];
  for (const q of searchTerms.slice(0, 3)) {
    try {
      const list = await fetchJson(`https://anilibria.top/api/v1/app/search/releases?query=${encodeURIComponent(q)}`, {}, 8000);
      if (!Array.isArray(list)) continue;
      for (const it of list.slice(0, 10)) {
        const names = [
          it?.name?.main,
          it?.name?.english,
          it?.name?.alternative,
          it?.alias?.replace(/-/g, ' '),
        ].filter(Boolean);
        const typeVal = it?.type?.value || it?.type?.description || null;
        const sc = scoreCandidateNames(names, queryMetas, it?.year, year, typeVal);
        if (sc > bestScore) { bestScore = sc; bestItem = it; }
      }
      if (bestScore >= 0.92) break;
    } catch { /* пробуем следующий запрос */ }
  }
  if (!bestItem || bestScore < minScore) return null;
  try {
    return await fetchJson(`https://anilibria.top/api/v1/anime/releases/${bestItem.id}`, {}, 8000);
  } catch { return null; }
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

// Поиск точного MAL ID: сначала быстрый AniList GraphQL, при неудаче — Jikan v4
async function resolveMalId({ title, orig, alt, year }) {
  const queries = buildQueryList({ title, orig, alt });
  if (!queries.length) return null;
  const key = `${norm(orig || title)}|${Number(year) || 0}`;
  const c = malCache.get(key);
  if (c && Date.now() - c.at < TTL * 4) return c.id;

  const queryMetas = queries.map(parseTitleMeta).filter((m) => m.tokens.length);
  if (!queryMetas.length) return null;

  let bestId = null;
  let bestSc = 0;

  // 1. AniList GraphQL (быстрый, надёжный, знает romaji/english/synonyms и точный seasonYear)
  for (const q of queries.slice(0, 3)) {
    try {
      const j = await fetchJson('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: ANILIST_QUERY, variables: { search: q } }),
      }, 6500);
      const list = j?.data?.Page?.media;
      if (!Array.isArray(list)) continue;
      for (const m of list) {
        if (!m?.idMal) continue;
        const names = [m.title?.romaji, m.title?.english, m.title?.native, ...(m.synonyms || [])].filter(Boolean);
        const sc = scoreCandidateNames(names, queryMetas, m.seasonYear, year, m.format);
        if (sc > bestSc) { bestSc = sc; bestId = Number(m.idMal); }
      }
      if (bestSc >= 0.90) break;
    } catch { /* AniList недоступен */ }
  }

  // 2. Резерв: Jikan API v4 (если AniList не дал уверенного совпадения)
  if (!bestId || bestSc < 0.72) {
    for (const q of queries.slice(0, 2)) {
      try {
        const j = await fetchJson(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(q)}&limit=10&sfw=false`, {}, 6500);
        const items = Array.isArray(j?.data) ? j.data : [];
        for (const it of items) {
          if (!it?.mal_id) continue;
          const names = [it.title, it.title_english, it.title_japanese, ...(it.title_synonyms || [])].filter(Boolean);
          const sc = scoreCandidateNames(names, queryMetas, it.year || it.aired?.prop?.from?.year, year, it.type);
          if (sc > bestSc) { bestSc = sc; bestId = Number(it.mal_id); }
        }
        if (bestSc >= 0.90) break;
      } catch { /* сеть/лимит Jikan */ }
    }
  }

  const resolved = bestSc >= 0.72 ? bestId : null;
  malCache.set(key, { at: Date.now(), id: resolved });
  return resolved;
}

// Выбор лучшего результата AniSkip по близости episodeLength к реальной длительности видео
function pickBestAniSkipEntry(list, skipType, duration) {
  const items = (list || []).filter((r) => {
    if (r?.skipType !== skipType || !r?.interval) return false;
    const dur = Number(r.interval.endTime) - Number(r.interval.startTime);
    return skipType === 'op' ? (dur >= 25 && dur <= 210) : (dur >= 25 && dur <= 225);
  });
  if (!items.length) return null;
  const d = Number(duration);
  if (!(d > 60)) return items[0];

  // Отсекаем совсем другую нарезку (например, 48-минутный спэшл vs 24-минутная серия)
  const compatible = items.filter((r) => {
    const el = Number(r.episodeLength) || 0;
    return el <= 60 || Math.abs(d - el) <= 65;
  });
  if (!compatible.length) return null;

  compatible.sort((a, b) => {
    const ea = Number(a.episodeLength) || 0;
    const eb = Number(b.episodeLength) || 0;
    const da = ea > 60 ? Math.abs(d - ea) : 999;
    const db = eb > 60 ? Math.abs(d - eb) : 999;
    // Предпочитаем записи с близкой длиной; при равенстве — где видео >= episodeLength (русский бампер в начале)
    if (Math.abs(da - db) > 2) return da - db;
    const pa = ea > 60 && d >= ea - 2 ? 0 : 1;
    const pb = eb > 60 && d >= eb - 2 ? 0 : 1;
    return pa - pb;
  });
  return compatible[0];
}

function shiftRange(r, delta, duration) {
  if (!r) return null;
  const start = Math.max(0, r.start + delta);
  const end = duration > 60 ? Math.min(duration, r.end + delta) : (r.end + delta);
  return end - start >= 20 ? { start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10 } : null;
}

function median(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Если у свежей серии ещё нет своих меток на AniLibria/AniSkip, но в том же релизе минимум у 3 серий
// эндинг стоит в одном и том же месте от конца (разброс <= 8 с) — можно безопасно вывести эндинг для текущей серии.
// Опенинг так никогда не угадываем: длина пролога до опенинга меняется от серии к серии.
function inferConsistentEnding(episodes) {
  const samples = [];
  for (const o of episodes || []) {
    const dur = Number(o?.duration) || 0;
    if (dur <= 180) continue;
    const sk = skipFromLibriaEpisode(o);
    if (!sk?.ending) continue;
    const len = sk.ending.end - sk.ending.start;
    if (len < 25 || len > 225) continue;
    samples.push({ fromEnd: dur - sk.ending.start, len, dur });
  }
  if (samples.length < 3) return null;
  const fromEnds = samples.map((x) => x.fromEnd);
  const lens = samples.map((x) => x.len);
  const durs = samples.map((x) => x.dur);
  if (Math.max(...fromEnds) - Math.min(...fromEnds) > 8) return null;
  if (Math.max(...lens) - Math.min(...lens) > 8) return null;
  return {
    fromEnd: Math.round(median(fromEnds) * 10) / 10,
    len: Math.round(median(lens) * 10) / 10,
    duration: Math.round(median(durs)),
  };
}

// Загружаем «сырые» данные AniSkip и строго совпадающей AniLibria (кэшируем без привязки к длительности озвучки)
async function fetchRawExternalSkip({ title, orig, alt, episode, year, malId }) {
  const key = `${Number(malId) || norm(orig || title)}|${Number(year) || 0}|${episode}`;
  const cached = rawSkipCache.get(key);
  if (cached && Date.now() - cached.at < TTL * 2) return cached.data;

  let aniSkip = null;
  try {
    const id = Number(malId) || await resolveMalId({ title, orig, alt, year });
    if (id) {
      // episodeLength=0 возвращает все подтверждённые метки серии, чтобы мы сами точно совместили их с бампером озвучки
      const j = await fetchJson(`https://api.aniskip.com/v2/skip-times/${id}/${episode}?types[]=op&types[]=ed&episodeLength=0`, {}, 7000);
      if (j && j.found && Array.isArray(j.results) && j.results.length) {
        aniSkip = j.results;
      }
    }
  } catch { /* AniSkip недоступен */ }

  let libria = null;
  const hasAniOp = aniSkip && aniSkip.some((r) => r.skipType === 'op');
  const hasAniEd = aniSkip && aniSkip.some((r) => r.skipType === 'ed');
  if (!hasAniOp || !hasAniEd) {
    try {
      // Строгий порог 0.78: никогда не подставлять метки чужого тайтла/сезона!
      const rel = await searchLibriaRelease({ title, orig, alt, year }, 0.78);
      const eps = Array.isArray(rel?.episodes) ? rel.episodes : [];
      const ep = eps.find((o) => Number(o.ordinal) === episode);
      const skip = skipFromLibriaEpisode(ep);
      const inferredEnding = (!skip || !skip.ending) ? inferConsistentEnding(eps) : null;
      if (skip || inferredEnding) libria = { skip, duration: Number(ep?.duration) || 0, inferredEnding };
    } catch { /* игнор */ }
  }

  const data = { aniSkip, libria };
  rawSkipCache.set(key, { at: Date.now(), data });
  return data;
}

// Внешние таймкоды опенинга и эндинга (AniList -> AniSkip + строгий AniLibria) с компенсацией преролла/бампера
async function lookupExternalSkipMarks({
  title = '', orig = '', alt = '', episode = 1, duration = 0, year = 0, malId = 0, opStart = null, edStart = null,
} = {}) {
  const epNum = Number(episode);
  if (!Number.isFinite(epNum) || epNum <= 0) return null;
  const dur = Number(duration) || 0;
  const knownOp = opStart !== null && opStart !== '' && Number.isFinite(Number(opStart)) ? Number(opStart) : null;
  const knownEd = edStart !== null && edStart !== '' && Number.isFinite(Number(edStart)) ? Number(edStart) : null;

  const raw = await fetchRawExternalSkip({ title, orig, alt, episode: epNum, year, malId });
  let opening = null;
  let ending = null;

  if (raw.aniSkip) {
    const opEntry = pickBestAniSkipEntry(raw.aniSkip, 'op', dur);
    const edEntry = pickBestAniSkipEntry(raw.aniSkip, 'ed', dur);
    const aniOp = opEntry ? { start: Number(opEntry.interval.startTime), end: Number(opEntry.interval.endTime) } : null;
    const aniEd = edEntry ? { start: Number(edEntry.interval.startTime), end: Number(edEntry.interval.endTime) } : null;
    const refLen = Number(opEntry?.episodeLength || edEntry?.episodeLength) || 0;

    // Вычисляем точный сдвиг преролла/бампера озвучки (например, +4 с у AniLibria, +12 с у других студий)
    let delta = 0;
    if (knownOp != null && aniOp && knownOp - aniOp.start >= -10 && knownOp - aniOp.start <= 45) {
      delta = knownOp - aniOp.start;
    } else if (knownEd != null && aniEd && knownEd - aniEd.start >= -10 && knownEd - aniEd.start <= 45) {
      delta = knownEd - aniEd.start;
    } else if (dur > 60 && refLen > 60) {
      const diff = dur - refLen;
      if (diff >= 1.5 && diff <= 42) delta = diff;
      else if (diff <= -1.5 && diff >= -12) delta = diff;
    }

    if (aniOp) opening = shiftRange(aniOp, delta, dur);
    if (aniEd) ending = shiftRange(aniEd, delta, dur);
  }

  if ((!opening || !ending) && raw.libria?.skip) {
    let delta = 0;
    const libDur = raw.libria.duration;
    let compatible = true;
    if (dur > 60 && libDur > 60) {
      const diff = dur - libDur;
      if (Math.abs(diff) > 65) compatible = false;
      else if (diff >= 1.5 && diff <= 42) delta = diff;
      else if (diff <= -1.5 && diff >= -12) delta = diff;
    }
    if (compatible) {
      if (!opening && raw.libria.skip.opening) opening = shiftRange(raw.libria.skip.opening, delta, dur);
      if (!ending && raw.libria.skip.ending) ending = shiftRange(raw.libria.skip.ending, delta, dur);
    }
  }

  if (!ending && raw.libria?.inferredEnding && dur > 180) {
    const ie = raw.libria.inferredEnding;
    if (Math.abs(dur - ie.duration) <= 65) {
      const start = Math.max(0, Math.round((dur - ie.fromEnd) * 10) / 10);
      const end = Math.min(dur, Math.round((start + ie.len) * 10) / 10);
      if (end - start >= 25) ending = { start, end };
    }
  }

  return sanitizeSkipMarks({ opening, ending }, dur);
}

module.exports = {
  findFallbackEpisodes,
  lookupExternalSkipMarks,
  parseTitleMeta,
  compareTitles,
  resolveMalId,
};
