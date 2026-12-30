'use strict';
// Таймкоды опенинга и эндинга (Kodik, AniLibria и внешние источники).
// Kodik: на странице плеера parseSkipButton("1:49-3:19,23:32-25:13", "anime") или skip_button / skip_times в конфиге.
// AniLibria: у серии поля opening/ending ({start, stop}).
// У Kodik первым интервалом иногда идёт короткое интро озвучки (5–30 с), а настоящий опенинг — следующим:
// сливаем их только если интро стоит вплотную перед OP (разрыв <= 8 с), чтобы не съедать пролог серии.
// Результат: { opening: {start, end} | null, ending: {start, end} | null } в секундах, или null.

const INTRO_MAX_DURATION = 32; // короче — «бампер» озвучки, а не опенинг
const OP_MIN_DURATION = 24; // короткие и стандартные опенинги (24–215 с)
const OP_MAX_DURATION = 215;
const ED_MIN_DURATION = 22;
const ED_MAX_DURATION = 230;

function parseClock(str) {
  const raw = String(str || '').trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  const p = raw.split(':').map((x) => Number(x.trim()));
  if (!p.length || p.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  if (p.length === 2) return p[0] * 60 + p[1];
  return p[0];
}

function usableRange(start, end) {
  const a = Number(start);
  const b = Number(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b - a < 2) return null;
  return { start: Math.round(a * 10) / 10, end: Math.round(b * 10) / 10 };
}

const rangeDuration = (r) => (r ? Math.max(0, r.end - r.start) : 0);

// Короткий бампер в начале серии (интро озвучки), не опенинг
function isVoiceoverIntro(range, duration = 0) {
  if (!range) return false;
  const dur = rangeDuration(range);
  // Для короткометражных аниме (до 6 минут) опенинг может длиться 20–30 с — не отбрасываем его как бампер
  const maxIntro = duration > 60 && duration <= 360 ? 18 : INTRO_MAX_DURATION;
  return dur > 0 && dur < maxIntro && range.start < 90;
}

function looksLikeOpening(range, duration = 0) {
  if (!range || isVoiceoverIntro(range, duration)) return false;
  const dur = rangeDuration(range);
  const d = Number(duration);
  const hasDur = Number.isFinite(d) && d > 60;
  const minDur = hasDur && d <= 360 ? 15 : OP_MIN_DURATION;
  const maxStart = hasDur ? d * 0.65 : 900;
  return dur >= minDur && dur <= OP_MAX_DURATION && range.start < maxStart;
}

function pickOpening(candidates, duration = 0) {
  if (!candidates.length) return null;
  // Предпочитаем интервал, ближайший к стандартной длине аниме-опенинга (~85–95 с), затем — более длинный
  const scoreOp = (r) => {
    const dur = rangeDuration(r);
    const idealBonus = dur >= 75 && dur <= 105 ? 200 : dur >= 55 && dur <= 130 ? 100 : 0;
    return idealBonus + dur;
  };
  const best = (list) => list.slice().sort((a, b) => scoreOp(b) - scoreOp(a))[0];
  const typical = candidates.filter((r) => looksLikeOpening(r, duration));
  if (typical.length) return best(typical);
  const maxEarly = Number(duration) > 60 ? Number(duration) * 0.6 : 720;
  const early = candidates.filter((r) => r.start < maxEarly && !isVoiceoverIntro(r, duration));
  if (early.length) return best(early);
  if (candidates.length === 1 && isVoiceoverIntro(candidates[0], duration)) return null;
  return candidates.find((r) => !isVoiceoverIntro(r, duration)) || null;
}

function rangeFromUnknown(v) {
  if (v == null) return null;
  if (typeof v === 'string') {
    const bits = v.split(/\s*[-–—]\s*/);
    return bits.length >= 2 ? usableRange(parseClock(bits[0]), parseClock(bits[1])) : null;
  }
  if (Array.isArray(v) && v.length >= 2) return usableRange(parseClock(v[0]), parseClock(v[1]));
  if (typeof v === 'object') {
    const a = v.start ?? v.from ?? v.begin ?? v.startTime ?? v.start_time;
    const b = v.stop ?? v.end ?? v.to ?? v.finish ?? v.endTime ?? v.end_time;
    return usableRange(parseClock(a), parseClock(b));
  }
  return null;
}

// Короткий бампер прямо перед OP → один интервал от интро до конца OP.
// Если между интро и OP идёт пролог (> 8 с), не сливаем — иначе пролог исчезнет!
function mergeIntroWithOpening(intro, opening) {
  if (!intro || !opening) return opening;
  const gap = opening.start - intro.end;
  if (gap > 8 || gap < -8) return opening;
  return usableRange(Math.min(intro.start, opening.start), opening.end);
}

// Строгая проверка одного интервала OP/ED: неотрицательное начало, end > start, не выходит за duration + 2 с
function isValidSkipInterval(r, duration = 0) {
  if (!r || typeof r !== 'object') return false;
  const a = Number(r.start ?? r.from ?? r.begin ?? r.startTime ?? r.start_time);
  const b = Number(r.stop ?? r.end ?? r.to ?? r.finish ?? r.endTime ?? r.end_time);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b <= a || b - a < 2) return false;
  const d = Number(duration);
  if (Number.isFinite(d) && d > 60 && b > d + 2) return false;
  return true;
}

// Проверка адекватности итоговых меток OP и ED относительно длительности серии
function sanitizeSkipMarks(skip, duration = 0) {
  if (!skip || typeof skip !== 'object') return null;
  const d = Number(duration);
  const hasDur = Number.isFinite(d) && d > 60;
  const shortEp = hasDur && d <= 360;
  const opMin = shortEp ? 14 : OP_MIN_DURATION;
  const edMin = shortEp ? 14 : ED_MIN_DURATION;

  let opening = isValidSkipInterval(skip.opening, hasDur ? d : 0) ? rangeFromUnknown(skip.opening) : null;
  if (opening) {
    if (hasDur) {
      opening = { start: Math.max(0, opening.start), end: Math.min(d, opening.end) };
    }
    const dur = rangeDuration(opening);
    const maxStart = hasDur ? d * 0.65 : 900;
    const maxDur = hasDur ? Math.min(OP_MAX_DURATION, d * 0.48) : OP_MAX_DURATION;
    if (dur < opMin || dur > maxDur || opening.start > maxStart || (hasDur && opening.end > d - 4)) {
      opening = null;
    }
  }

  let ending = isValidSkipInterval(skip.ending, hasDur ? d : 0) ? rangeFromUnknown(skip.ending) : null;
  if (ending) {
    if (hasDur) {
      ending = { start: Math.max(0, ending.start), end: Math.min(d, ending.end) };
    }
    const dur = rangeDuration(ending);
    const minStart = hasDur ? d * 0.45 : 360;
    const maxDur = hasDur ? Math.min(ED_MAX_DURATION, d * 0.5) : ED_MAX_DURATION;
    if (dur < edMin || dur > maxDur || ending.start < minStart || (hasDur && ending.start >= d - 8)) {
      ending = null;
    }
  }

  if (opening && ending && opening.end > ending.start - 5) {
    // Некорректное перекрытие: оставляем более правдоподобную метку
    if (hasDur && ending.start < d * 0.6) ending = null;
    else opening = null;
  }

  return opening || ending ? { opening, ending } : null;
}

function pickEnding(candidates, duration = 0) {
  if (!candidates.length) return null;
  const d = Number(duration);
  const hasDur = Number.isFinite(d) && d > 60;
  const edStartFloor = hasDur ? Math.max(90, d * 0.48) : 600;
  const inEndZone = candidates.filter((r) => r.start >= edStartFloor);
  if (!inEndZone.length) return null;
  const scoreEd = (r) => {
    const dur = rangeDuration(r);
    const idealBonus = dur >= 75 && dur <= 105 ? 200 : dur >= 55 && dur <= 130 ? 110 : dur >= 40 ? 40 : 0;
    // Избегаем коротких анонсов следующей серии (15–30 с) после настоящего эндинга
    const previewPenalty = (dur < 38 && inEndZone.length > 1) ? -120 : 0;
    return idealBonus + previewPenalty + dur;
  };
  return inEndZone.slice().sort((a, b) => scoreEd(b) - scoreEd(a))[0];
}

function classifySkipRanges(ranges, duration = 0) {
  const list = (ranges || []).filter(Boolean).slice().sort((a, b) => a.start - b.start);
  if (!list.length) return null;
  const d = Number(duration);
  const hasDur = Number.isFinite(d) && d > 60;
  // Порог «похоже на эндинг»: для стандартной серии 24 мин — после ~10–12 мин, для коротких — после 52% серии
  const edStartFloor = hasDur ? Math.max(90, d * 0.52) : 600;

  if (list.length >= 3) {
    // Выбираем лучший эндинг во второй половине (не путая с коротким анонсом после ED)
    const ending = pickEnding(list.slice(1), d);
    const beforeEnd = ending ? list.filter((r) => r !== ending && r.end <= ending.start + 5) : list;
    const op = pickOpening(beforeEnd, d);
    const intro = beforeEnd.find((r) => r !== op && isVoiceoverIntro(r, d));
    const opening = mergeIntroWithOpening(intro, op);
    return sanitizeSkipMarks({ opening, ending }, d);
  }
  if (list.length === 2) {
    const [a, b] = list;
    if (isVoiceoverIntro(a, d) && b.start >= edStartFloor) return sanitizeSkipMarks({ opening: null, ending: b }, d);
    if (isVoiceoverIntro(a, d) && looksLikeOpening(b, d)) return sanitizeSkipMarks({ opening: mergeIntroWithOpening(a, b), ending: null }, d);
    if (isVoiceoverIntro(a, d)) {
      const opening = pickOpening([a, b], d);
      if (opening === b) return sanitizeSkipMarks({ opening: mergeIntroWithOpening(a, b), ending: null }, d);
      return sanitizeSkipMarks({ opening: null, ending: b.start >= edStartFloor ? b : null }, d);
    }
    // Если оба интервала в первой половине серии (например, короткий рекап + опенинг), берём лучший как OP
    if (b.start < edStartFloor && !hasDur && b.start < 420) {
      return sanitizeSkipMarks({ opening: pickOpening([a, b], d), ending: null }, d);
    }
    return sanitizeSkipMarks({ opening: a, ending: b }, d);
  }
  const only = list[0];
  if (isVoiceoverIntro(only, d)) return null;
  return sanitizeSkipMarks(only.start >= edStartFloor ? { opening: null, ending: only } : { opening: only, ending: null }, d);
}

// Kodik: parseSkipButton("1:49-3:19,23:32-25:13", "anime"), skip_button / skip_times в JS/JSON,
// секунды ("109-199,1412-1513"), data-skip атрибуты и JSON-массивы [{start/from, end/to, type}]
function parseKodikSkipButton(html, duration = 0) {
  const src = String(html || '');
  if (!src) return null;

  const numOrClock = '(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
  const rangeListRe = new RegExp(`(${numOrClock}\\s*[-–—]\\s*${numOrClock}(?:\\s*[,;]\\s*${numOrClock}\\s*[-–—]\\s*${numOrClock})*)`);
  const m = src.match(/parseSkipButton\(\s*["']([^"']*)["']\s*(?:,\s*["'][^"']*["'])?\s*\)/)
    || src.match(new RegExp(`["']?skip_?button["']?\\s*[:=]\\s*["']${rangeListRe.source}["']`, 'i'))
    || src.match(new RegExp(`["']?skip_?times?["']?\\s*[:=]\\s*["']${rangeListRe.source}["']`, 'i'))
    || src.match(new RegExp(`data-skip(?:-button|-times)?=["']${rangeListRe.source}["']`, 'i'));

  if (m && m[1] && m[1].trim()) {
    const ranges = m[1].trim().split(/[,;]+/).map((part) => {
      const bits = part.trim().split(/\s*[-–—]\s*/);
      return bits.length < 2 ? null : usableRange(parseClock(bits[0]), parseClock(bits[1]));
    }).filter(Boolean);
    const classified = classifySkipRanges(ranges, duration);
    if (classified) return classified;
  }

  // JSON-массив: skip_times / skipTimes / skip: [{from, to, type}, ...]
  const arrM = src.match(/["']?(?:skip_?times?|skip)["']?\s*:\s*(\[\s*\{[\s\S]{5,1200}?\}\s*\])/i);
  if (arrM && arrM[1]) {
    try {
      const items = JSON.parse(arrM[1]);
      if (Array.isArray(items) && items.length) {
        let opening = null;
        let ending = null;
        const generic = [];
        for (const it of items) {
          const r = rangeFromUnknown(it);
          if (!r) continue;
          const kind = String(it?.type || it?.skipType || it?.kind || it?.title || '').toLowerCase();
          if (/(?:^|\b)(?:op|opening|mixed-op)(?:\b|$)|опенинг|заставк/.test(kind)) {
            if (!opening || rangeDuration(r) > rangeDuration(opening)) opening = r;
          } else if (/(?:^|\b)(?:ed|ending|mixed-ed)(?:\b|$)|эндинг|концовк|титры/.test(kind)) {
            if (!ending || rangeDuration(r) > rangeDuration(ending)) ending = r;
          } else {
            generic.push(r);
          }
        }
        if (opening || ending) {
          const res = sanitizeSkipMarks({ opening, ending }, duration);
          if (res) return res;
        }
        if (generic.length) {
          const res = classifySkipRanges(generic, duration);
          if (res) return res;
        }
      }
    } catch { /* невалидный JSON фрагмент */ }
  }

  // Запасной вариант: явные JSON-поля opening / ending в конфиге плеера
  const opM = src.match(/["']opening["']\s*:\s*\{\s*["'](?:start|from)["']\s*:\s*(\d+(?:\.\d+)?)\s*,\s*["'](?:stop|end|to)["']\s*:\s*(\d+(?:\.\d+)?)\s*\}/i);
  const edM = src.match(/["']ending["']\s*:\s*\{\s*["'](?:start|from)["']\s*:\s*(\d+(?:\.\d+)?)\s*,\s*["'](?:stop|end|to)["']\s*:\s*(\d+(?:\.\d+)?)\s*\}/i);
  if (opM || edM) {
    return sanitizeSkipMarks({
      opening: opM ? usableRange(opM[1], opM[2]) : null,
      ending: edM ? usableRange(edM[1], edM[2]) : null,
    }, duration);
  }
  return null;
}

function skipFromLibriaEpisode(ep) {
  if (!ep) return null;
  const dur = Number(ep.duration) || 0;
  let opening = rangeFromUnknown(ep.opening);
  const ending = rangeFromUnknown(ep.ending);
  if (isVoiceoverIntro(opening, dur)) opening = null; // AniLibria иногда отдаёт короткий преролл как opening
  return sanitizeSkipMarks({ opening, ending }, dur);
}

function median(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Если у свежей серии ещё нет своих меток, но минимум у 3 серий того же релиза
// эндинг стоит в одном и том же месте от конца (разброс <= 10 с) — безопасно выводим эндинг.
function inferConsistentEnding(episodes, minSamples = 3) {
  const samples = [];
  for (const o of episodes || []) {
    const dur = Number(o?.duration) || 0;
    if (dur <= 180) continue;
    const sk = skipFromLibriaEpisode(o);
    if (!sk?.ending) continue;
    const len = sk.ending.end - sk.ending.start;
    if (len < ED_MIN_DURATION || len > ED_MAX_DURATION) continue;
    samples.push({ fromEnd: dur - sk.ending.start, len, dur });
  }
  if (samples.length < minSamples) return null;
  const fromEnds = samples.map((x) => x.fromEnd);
  const lens = samples.map((x) => x.len);
  const durs = samples.map((x) => x.dur);
  if (Math.max(...fromEnds) - Math.min(...fromEnds) > 10) return null;
  if (Math.max(...lens) - Math.min(...lens) > 10) return null;
  return {
    fromEnd: Math.round(median(fromEnds) * 10) / 10,
    len: Math.round(median(lens) * 10) / 10,
    duration: Math.round(median(durs)),
  };
}

// Строгий вывод опенинга: только если >= 4 серий имеют фиксированный опенинг
// (разброс начала <= 2.5 с, длины <= 3 с и общей длительности <= 6 с).
function inferConsistentOpening(episodes, minSamples = 4) {
  const samples = [];
  for (const o of episodes || []) {
    const dur = Number(o?.duration) || 0;
    if (dur <= 180) continue;
    const sk = skipFromLibriaEpisode(o);
    if (!sk?.opening) continue;
    const len = sk.opening.end - sk.opening.start;
    if (len < OP_MIN_DURATION || len > OP_MAX_DURATION) continue;
    samples.push({ start: sk.opening.start, len, dur });
  }
  if (samples.length < minSamples) return null;
  const starts = samples.map((x) => x.start);
  const lens = samples.map((x) => x.len);
  const durs = samples.map((x) => x.dur);
  if (Math.max(...starts) - Math.min(...starts) > 2.5) return null;
  if (Math.max(...lens) - Math.min(...lens) > 3) return null;
  if (Math.max(...durs) - Math.min(...durs) > 6) return null;
  return {
    start: Math.round(median(starts) * 10) / 10,
    len: Math.round(median(lens) * 10) / 10,
    duration: Math.round(median(durs)),
  };
}

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// Проверяет, совпадают ли два интервала по началу и длительности в пределах допуска
function rangesAgree(a, b, tolStart = 2.5, tolLen = 3.0) {
  if (!a || !b) return false;
  const lenA = rangeDuration(a);
  const lenB = rangeDuration(b);
  return Math.abs(a.start - b.start) <= tolStart && Math.abs(lenA - lenB) <= tolLen;
}

// Проверка общего мастера серии: если OP/ED длительности и интервал между OP и ED совпадают,
// возвращаем постоянный сдвиг delta (например, бампер русской озвучки), иначе null.
function verifySpanOffset(a, b, tolLen = 2.8, tolSpan = 3.5) {
  if (!a?.opening || !a?.ending || !b?.opening || !b?.ending) return null;
  const opLenA = rangeDuration(a.opening);
  const opLenB = rangeDuration(b.opening);
  const edLenA = rangeDuration(a.ending);
  const edLenB = rangeDuration(b.ending);
  if (Math.abs(opLenA - opLenB) > tolLen || Math.abs(edLenA - edLenB) > tolLen) return null;
  const spanA = a.ending.start - a.opening.end;
  const spanB = b.ending.start - b.opening.end;
  if (Math.abs(spanA - spanB) > tolSpan) return null;
  const dOp = b.opening.start - a.opening.start;
  const dEd = b.ending.start - a.ending.start;
  if (Math.abs(dOp - dEd) > 3.0) return null;
  const delta = Math.round(((dOp + dEd) / 2) * 10) / 10;
  return (delta >= -15 && delta <= 48) ? delta : null;
}

// Детерминированная контрольная сумма и проверка инвариантов пары OP/ED относительно длительности серии
function computeSkipChecksum(skip, duration = 0) {
  const s = sanitizeSkipMarks(skip, duration);
  if (!s) return { valid: false, checksum: null, opLen: 0, edLen: 0, gap: null };
  const q = (v) => (v == null ? 'x' : String(Math.round(Number(v))));
  const d = Number(duration) > 60 ? Math.round(Number(duration)) : 0;
  const opLen = s.opening ? Math.round(rangeDuration(s.opening)) : 0;
  const edLen = s.ending ? Math.round(rangeDuration(s.ending)) : 0;
  const gap = (s.opening && s.ending) ? Math.round(s.ending.start - s.opening.end) : null;
  const canonical = [
    'op', s.opening ? `${q(s.opening.start)}-${q(s.opening.end)}` : 'none',
    'ed', s.ending ? `${q(s.ending.start)}-${q(s.ending.end)}` : 'none',
    'd', String(d),
  ].join('|');
  return {
    valid: true,
    checksum: fnv1aHex(canonical),
    opLen,
    edLen,
    gap,
  };
}

// ---------- Нечёткое сравнение строк, интервалов, профилей озвучек и субтитров ----------

function normalizeFuzzy(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[’'`]/g, '')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  if (Math.abs(m - n) > Math.max(m, n) * 0.5) return Math.max(m, n);
  let prev2 = new Array(n + 1);
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    const caPrev = i > 1 ? a.charCodeAt(i - 2) : -1;
    for (let j = 1; j <= n; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && caPrev === cb) {
        val = Math.min(val, prev2[j - 2] + 1);
      }
      cur[j] = val;
    }
    const tmp = prev2; prev2 = prev; prev = cur; cur = tmp;
  }
  return prev[n];
}

// Гибридное нечёткое сходство строк [0..1]: комбинация bigram Dice и расстояния Левенштейна
function fuzzySimilarity(a, b) {
  const sa = normalizeFuzzy(a);
  const sb = normalizeFuzzy(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  if (sa.length < 3 || sb.length < 3) return sa === sb ? 1 : 0;

  const bigrams = (s) => {
    const out = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      out.set(g, (out.get(g) || 0) + 1);
    }
    return out;
  };
  const ba = bigrams(sa);
  const bb = bigrams(sb);
  let inter = 0;
  let totalA = sa.length - 1;
  let totalB = sb.length - 1;
  for (const [g, cnt] of ba) {
    if (bb.has(g)) inter += Math.min(cnt, bb.get(g));
  }
  const dice = (2 * inter) / Math.max(1, totalA + totalB);

  const maxLen = Math.max(sa.length, sb.length);
  if (maxLen > 48) return dice;
  const lev = 1 - levenshtein(sa, sb) / maxLen;
  return Math.max(0, Math.min(1, dice * 0.52 + lev * 0.48));
}

// Временное пересечение/объединение (IoU) двух интервалов [0..1]
function computeIoU(a, b) {
  if (!a || !b) return 0;
  const inter = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  if (inter <= 0) return 0;
  const union = Math.max(a.end, b.end) - Math.min(a.start, b.start);
  return union > 0 ? inter / union : 0;
}

// Гауссовское нечёткое согласие интервалов по началу и длительности [0..1]
function fuzzyRangeScore(a, b, sigmaStart = 3.0, sigmaLen = 3.5) {
  if (!a || !b) return 0;
  const ds = (a.start - b.start) / Math.max(0.5, sigmaStart);
  const dl = (rangeDuration(a) - rangeDuration(b)) / Math.max(0.5, sigmaLen);
  const gauss = Math.exp(-0.5 * (ds * ds + dl * dl));
  const iou = computeIoU(a, b);
  return Math.max(0, Math.min(1, gauss * 0.72 + iou * 0.28));
}

// Нечёткая классификация озвучки/дорожки для точной калибровки бампера и приоритетов источников
const DUB_PROFILES = [
  { key: 'libria', kind: 'libria', expectedBumper: [0, 8], weight: 1.0, aliases: ['anilibria', 'aniliberty', 'анилибрия', 'анилиберти', 'libria', 'liberty'] },
  { key: 'sub', kind: 'sub', expectedBumper: [0, 3], weight: 1.0, aliases: ['sub', 'subs', 'subtitles', 'субтитры', 'crunchyroll', 'сабы', 'orig', 'original', 'японская', 'japanese'] },
  { key: 'animevost', kind: 'dub', expectedBumper: [0, 12], weight: 0.9, aliases: ['animevost', 'анимэвост', 'анимевост', 'vost'] },
  { key: 'anidub', kind: 'dub', expectedBumper: [0, 22], weight: 0.9, aliases: ['anidub', 'анидаб'] },
  { key: 'animaunt', kind: 'dub', expectedBumper: [0, 18], weight: 0.9, aliases: ['animaunt', 'анимаунт'] },
  { key: 'nda', kind: 'dub', expectedBumper: [0, 14], weight: 0.92, aliases: ['nda studio', 'nda', 'нда студио', 'нда'] },
  { key: 'studioband', kind: 'dub', expectedBumper: [0, 15], weight: 0.92, aliases: ['studio band', 'studioband', 'студийная банда', 'банда'] },
  { key: 'dreamcast', kind: 'dub', expectedBumper: [0, 16], weight: 0.9, aliases: ['dream cast', 'dreamcast', 'дрим каст'] },
  { key: 'shiza', kind: 'dub', expectedBumper: [0, 20], weight: 0.9, aliases: ['shiza project', 'shiza', 'шиза'] },
  { key: 'sovetromantica', kind: 'dub', expectedBumper: [0, 10], weight: 0.92, aliases: ['sovetromantica', 'советромантика'] },
  { key: 'anistar', kind: 'dub', expectedBumper: [0, 24], weight: 0.85, aliases: ['anistar', 'анистар'] },
];

function classifyDubProfile(dub = '', source = '') {
  const combined = normalizeFuzzy(`${dub || ''} ${source || ''}`);
  if (!combined) return { key: 'unknown', kind: 'dub', expectedBumper: [0, 20], weight: 0.85, label: '' };

  if (/(?:^|\s)(?:sub|subs|subtitles|субтитры|сабы|cr|crunchyroll)(?=\s|$)/.test(combined)) {
    return { key: 'sub', kind: 'sub', expectedBumper: [0, 3], weight: 1.0, label: String(dub || source).trim() };
  }

  let best = null;
  let bestScore = 0;
  for (const prof of DUB_PROFILES) {
    for (const al of prof.aliases) {
      const nal = normalizeFuzzy(al);
      if (combined === nal || combined.includes(nal)) {
        const sc = 0.95 + Math.min(0.05, nal.length / 100);
        if (sc > bestScore) { bestScore = sc; best = prof; }
      } else {
        const sim = fuzzySimilarity(combined, nal);
        if (sim > bestScore) { bestScore = sim; best = prof; }
      }
    }
  }
  if (best && bestScore >= 0.72) {
    return { key: best.key, kind: best.kind, expectedBumper: best.expectedBumper, weight: best.weight, label: String(dub || source).trim() };
  }
  return { key: 'dub', kind: 'dub', expectedBumper: [0, 24], weight: 0.85, label: String(dub || source).trim() };
}

// Парсер субтитров (WebVTT / SRT / ASS/SSA) с нечётким распознаванием опенинга и эндинга
// по стилям, ключевым словам, музыкальным кластерам (♪/♫/♬) и бездиалоговым паузам.
function parseSubClock(raw) {
  const s = String(raw || '').trim().replace(',', '.');
  const m = s.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/);
  if (!m) return null;
  return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) + Number(m[3]);
}

function parseSubtitleCues(text) {
  const src = String(text || '');
  if (!src || src.length < 16) return [];
  const cues = [];

  // ASS / SSA: Dialogue: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
  if (/^Dialogue\s*:/im.test(src)) {
    const lines = src.split(/\r?\n/);
    for (const line of lines) {
      if (!/^Dialogue\s*:/i.test(line)) continue;
      const body = line.slice(line.indexOf(':') + 1);
      const parts = body.split(',');
      if (parts.length < 10) continue;
      const start = parseSubClock(parts[1]);
      const end = parseSubClock(parts[2]);
      if (start == null || end == null || end <= start) continue;
      const style = parts[3].trim();
      const rawTxt = parts.slice(9).join(',').replace(/\{[^}]*\}/g, ' ').replace(/\\[Nn]/g, ' ').trim();
      cues.push({ start, end, style, text: rawTxt });
    }
    if (cues.length) return cues.sort((a, b) => a.start - b.start);
  }

  // WebVTT / SRT
  const blocks = src.replace(/^\uFEFF/, '').split(/\r?\n\s*\r?\n+/);
  for (const blk of blocks) {
    const lines = blk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx < 0) continue;
    const m = lines[tIdx].match(/(\d{1,2}:\d{2}(?::\d{2})?[.,]\d+)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d+)/);
    if (!m) continue;
    const start = parseSubClock(m[1]);
    const end = parseSubClock(m[2]);
    if (start == null || end == null || end <= start) continue;
    const rawTxt = lines.slice(tIdx + 1).join(' ').replace(/<[^>]+>/g, ' ').replace(/\{[^}]*\}/g, ' ').trim();
    cues.push({ start, end, style: '', text: rawTxt });
  }
  return cues.sort((a, b) => a.start - b.start);
}

const OP_SUB_RE = /(?:^|[\s\[\(\-_:])(?:op|opening|op\s*\d|intro\s+song|theme\s+song|опенинг|заставк[а-я]*)(?:$|[\s\]\)\-_:0-9])/i;
const ED_SUB_RE = /(?:^|[\s\[\(\-_:])(?:ed|ending|ed\s*\d|outro\s+song|credits?|end\s+theme|эндинг|титры|концовк[а-я]*)(?:$|[\s\]\)\-_:0-9])/i;
const LYRIC_SUB_RE = /(?:[♪♫♬♩]|karaoke|romaji|lyrics?|song|песн|караоке)/i;

function mergeClusterRanges(items, maxGap = 14) {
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

function parseSubtitlesSkipMarks(text, duration = 0) {
  const cues = Array.isArray(text) ? text : parseSubtitleCues(text);
  if (!cues.length) return null;
  const maxEnd = cues[cues.length - 1].end;
  const d = Number(duration) > 60 ? Number(duration) : (maxEnd > 180 ? maxEnd : 0);
  const edFloor = d > 60 ? d * 0.48 : 600;
  const opCeil = d > 60 ? d * 0.55 : 720;

  const opTagged = [];
  const edTagged = [];
  const lyricCues = [];
  for (const c of cues) {
    const meta = `${c.style || ''} ${c.text || ''}`;
    if (OP_SUB_RE.test(meta)) opTagged.push(c);
    else if (ED_SUB_RE.test(meta)) edTagged.push(c);
    if (LYRIC_SUB_RE.test(meta)) lyricCues.push(c);
  }

  const bestCluster = (clusters, minDur, maxDur, minCount = 1) => {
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
    return usableRange(valid[0].start, valid[0].end);
  };

  let opening = bestCluster(mergeClusterRanges(opTagged.filter((c) => c.start < opCeil), 18), 45, 160, 1);
  let ending = bestCluster(mergeClusterRanges(edTagged.filter((c) => c.start >= edFloor), 18), 40, 180, 1);

  if (!opening || !ending) {
    const lyricClusters = mergeClusterRanges(lyricCues, 15);
    if (!opening) {
      opening = bestCluster(lyricClusters.filter((cl) => cl.start < opCeil), 55, 130, 3);
    }
    if (!ending) {
      ending = bestCluster(lyricClusters.filter((cl) => cl.start >= edFloor), 50, 145, 3);
    }
  }

  // Также собираем устойчивые паузы без реплик (65–125 с) — используются для нечёткой сверки с внешними базами
  const gaps = [];
  if (cues.length >= 20) {
    for (let i = 1; i < cues.length; i++) {
      const gap = cues[i].start - cues[i - 1].end;
      if (gap >= 65 && gap <= 125) {
        gaps.push(usableRange(cues[i - 1].end, cues[i].start));
      }
    }
    if (d > 300) {
      const tailGap = d - cues[cues.length - 1].end;
      if (tailGap >= 65 && tailGap <= 135) {
        gaps.push(usableRange(cues[cues.length - 1].end, d));
      }
    }
  }

  const skip = sanitizeSkipMarks({ opening, ending }, d);
  if (!skip && !gaps.length) return null;
  return {
    opening: skip?.opening || null,
    ending: skip?.ending || null,
    gaps: gaps.filter(Boolean),
  };
}

// Каскадное определение OP/ED для любой озвучки:
// L1 — нативные метки текущей озвучки/источника;
// L2 — перекрёстный подбор недостающих OP или ED из других озвучек той же серии (с проверкой дельты длительности и интро-бампера студии);
// L3 — внешний резерв (AniSkip / AniLibria / вывод из соседних серий).
function shiftIfValid(range, delta, duration) {
  if (!range) return null;
  const s = Math.round((range.start + delta) * 10) / 10;
  const e = Math.round((range.end + delta) * 10) / 10;
  if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) return null;
  const d = Number(duration) || 0;
  if (d > 60 && e > d + 2) return null;
  return { start: s, end: d > 60 ? Math.min(d, e) : e };
}

function estimateStudioShift(nativeSkip, peer, duration) {
  // 1. Общая пара OP+ED — самый точный якорь через verifySpanOffset
  if (nativeSkip?.opening && nativeSkip?.ending && peer?.opening && peer?.ending) {
    const span = verifySpanOffset(peer, nativeSkip);
    if (span != null) return span;
  }
  // 2. Если есть общий второй маркер (например, в обеих озвучках есть ED, но в текущей нет OP)
  if (nativeSkip?.ending && peer?.ending) {
    const dEd = nativeSkip.ending.start - peer.ending.start;
    if (Math.abs(rangeDuration(nativeSkip.ending) - rangeDuration(peer.ending)) <= 4 && dEd >= -15 && dEd <= 48) {
      return Math.round(dEd * 10) / 10;
    }
  }
  if (nativeSkip?.opening && peer?.opening) {
    const dOp = nativeSkip.opening.start - peer.opening.start;
    if (Math.abs(rangeDuration(nativeSkip.opening) - rangeDuration(peer.opening)) <= 4 && dOp >= -15 && dOp <= 48) {
      return Math.round(dOp * 10) / 10;
    }
  }
  // 3. Дельта длительности (типичный бампер/интро русской студии в начале серии)
  const dur = Number(duration) || 0;
  const peerDur = Number(peer?.duration) || 0;
  if (dur > 60 && peerDur > 60) {
    const diff = dur - peerDur;
    if (Math.abs(diff) <= 1.2) return 0;
    if (diff > 1.2 && diff <= 42) {
      if (peer.ending && peer.ending.end + diff > dur + 3) return 0;
      return Math.round(diff * 10) / 10;
    }
    if (diff < -1.2 && diff >= -12) return Math.round(diff * 10) / 10;
  }
  return 0;
}

function resolveSkipMarksCascade({
  native = null,
  otherDubs = [],
  external = null,
  inferredOpening = null,
  inferredEnding = null,
  duration = 0,
  dub = '',
  source = '',
} = {}) {
  const dur = Number(duration) || 0;
  const hasDur = Number.isFinite(dur) && dur > 60;
  const targetProf = classifyDubProfile(dub, source);

  // L1: нативные метки текущей озвучки
  const l1 = sanitizeSkipMarks(native, hasDur ? dur : 0) || {};
  let opening = l1.opening || null;
  let ending = l1.ending || null;
  const sources = { opening: opening ? 'native' : null, ending: ending ? 'native' : null };
  const shiftedBy = { opening: 0, ending: 0 };

  // L2: перекрёстный подбор недостающих OP/ED по другим озвучкам этой же серии
  const validPeers = [];
  if ((!opening || !ending) && Array.isArray(otherDubs) && otherDubs.length) {
    for (const rawPeer of otherDubs) {
      if (!rawPeer || typeof rawPeer !== 'object') continue;
      const peerDur = Number(rawPeer.duration) || 0;
      if (hasDur && peerDur > 60 && Math.abs(dur - peerDur) > 65) continue; // другая нарезка / спэшл
      const peerClean = sanitizeSkipMarks({ opening: rawPeer.opening, ending: rawPeer.ending }, peerDur > 60 ? peerDur : 0);
      if (!peerClean) continue;
      const delta = estimateStudioShift({ opening, ending }, { ...peerClean, duration: peerDur }, dur);
      const prof = classifyDubProfile(rawPeer.dub || '', rawPeer.source || '');
      const durDiff = hasDur && peerDur > 60 ? Math.abs(dur - peerDur) : 999;
      const bumperDist = Math.abs((prof.expectedBumper[1] || 0) - (targetProf.expectedBumper[1] || 0));
      const sameDub = rawPeer.dub && dub && normalizeFuzzy(rawPeer.dub) === normalizeFuzzy(dub);
      validPeers.push({
        dub: rawPeer.dub || '',
        source: rawPeer.source || '',
        opening: peerClean.opening,
        ending: peerClean.ending,
        duration: peerDur,
        delta,
        score: (sameDub ? 10 : 0) + (durDiff <= 2 ? 4 : durDiff <= 15 ? 2 : 0) - durDiff * 0.05 - bumperDist * 0.03 + prof.weight,
      });
    }
    validPeers.sort((a, b) => b.score - a.score);

    const pickFromPeers = (field) => {
      for (const p of validPeers) {
        if (!p[field]) continue;
        // Проверяем, что предполагаемый сдвиг правдоподобен относительно профиля целевой озвучки
        const shifted = shiftIfValid(p[field], p.delta, dur);
        if (!shifted) continue;
        const checked = sanitizeSkipMarks({ [field]: shifted }, hasDur ? dur : 0);
        if (checked?.[field]) {
          return { range: checked[field], delta: p.delta, src: 'cross-dub' };
        }
      }
      return null;
    };

    if (!opening) {
      const m = pickFromPeers('opening');
      if (m) { opening = m.range; shiftedBy.opening = m.delta; sources.opening = m.src; }
    }
    if (!ending) {
      const m = pickFromPeers('ending');
      if (m) { ending = m.range; shiftedBy.ending = m.delta; sources.ending = m.src; }
    }
  }

  // L3: внешний резерв (AniSkip / AniLibria / inferred)
  if ((!opening || !ending) && external && typeof external === 'object') {
    const extDur = Number(external.duration || external.refLen) || 0;
    const extCompatible = !(hasDur && extDur > 60 && Math.abs(dur - extDur) > 65);
    if (extCompatible) {
      const extClean = sanitizeSkipMarks({ opening: external.opening, ending: external.ending }, extDur > 60 ? extDur : 0);
      if (extClean) {
        const delta = estimateStudioShift({ opening, ending }, { ...extClean, duration: extDur }, dur);
        const extSrc = external.source || 'aniskip';
        if (!opening && extClean.opening) {
          const shifted = shiftIfValid(extClean.opening, delta, dur);
          const checked = shifted ? sanitizeSkipMarks({ opening: shifted }, hasDur ? dur : 0) : null;
          if (checked?.opening) { opening = checked.opening; shiftedBy.opening = delta; sources.opening = extSrc; }
        }
        if (!ending && extClean.ending) {
          const shifted = shiftIfValid(extClean.ending, delta, dur);
          const checked = shifted ? sanitizeSkipMarks({ ending: shifted }, hasDur ? dur : 0) : null;
          if (checked?.ending) { ending = checked.ending; shiftedBy.ending = delta; sources.ending = extSrc; }
        }
      }
    }
  }

  if (!opening && inferredOpening && hasDur && dur > 180 && Math.abs(dur - inferredOpening.duration) <= 6) {
    const s = Math.max(0, Math.round(inferredOpening.start * 10) / 10);
    const e = Math.min(dur, Math.round((s + inferredOpening.len) * 10) / 10);
    const checked = sanitizeSkipMarks({ opening: { start: s, end: e } }, dur);
    if (checked?.opening) { opening = checked.opening; sources.opening = 'inferred'; }
  }
  if (!ending && inferredEnding && hasDur && dur > 180 && Math.abs(dur - inferredEnding.duration) <= 65) {
    const s = Math.max(0, Math.round((dur - inferredEnding.fromEnd) * 10) / 10);
    const e = Math.min(dur, Math.round((s + inferredEnding.len) * 10) / 10);
    const checked = sanitizeSkipMarks({ ending: { start: s, end: e } }, dur);
    if (checked?.ending) { ending = checked.ending; sources.ending = 'inferred'; }
  }

  const finalSkip = sanitizeSkipMarks({ opening, ending }, hasDur ? dur : 0);
  if (!finalSkip) {
    return { skip: null, sources: { opening: null, ending: null }, shiftedBy: { opening: 0, ending: 0 }, level: null };
  }
  const usedSrcs = [finalSkip.opening ? sources.opening : null, finalSkip.ending ? sources.ending : null].filter(Boolean);
  let level = 'L1';
  if (usedSrcs.some((s) => s === 'aniskip' || s === 'anilibria' || s === 'inferred' || s === 'external')) level = 'L3';
  else if (usedSrcs.includes('cross-dub')) level = 'L2';
  return {
    skip: finalSkip,
    sources: {
      opening: finalSkip.opening ? sources.opening : null,
      ending: finalSkip.ending ? sources.ending : null,
    },
    shiftedBy: {
      opening: finalSkip.opening ? shiftedBy.opening : 0,
      ending: finalSkip.ending ? shiftedBy.ending : 0,
    },
    level,
  };
}

module.exports = {
  parseKodikSkipButton,
  skipFromLibriaEpisode,
  classifySkipRanges,
  isVoiceoverIntro,
  mergeIntroWithOpening,
  isValidSkipInterval,
  sanitizeSkipMarks,
  inferConsistentEnding,
  inferConsistentOpening,
  rangesAgree,
  verifySpanOffset,
  computeSkipChecksum,
  fuzzySimilarity,
  computeIoU,
  fuzzyRangeScore,
  classifyDubProfile,
  parseSubtitleCues,
  parseSubtitlesSkipMarks,
  resolveSkipMarksCascade,
};
