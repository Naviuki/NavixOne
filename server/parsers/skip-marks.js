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

// Проверка адекватности итоговых меток OP и ED относительно длительности серии
function sanitizeSkipMarks(skip, duration = 0) {
  if (!skip || typeof skip !== 'object') return null;
  const d = Number(duration);
  const hasDur = Number.isFinite(d) && d > 60;
  const shortEp = hasDur && d <= 360;
  const opMin = shortEp ? 14 : OP_MIN_DURATION;
  const edMin = shortEp ? 14 : ED_MIN_DURATION;

  let opening = rangeFromUnknown(skip.opening);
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

  let ending = rangeFromUnknown(skip.ending);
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

function classifySkipRanges(ranges, duration = 0) {
  const list = (ranges || []).filter(Boolean).slice().sort((a, b) => a.start - b.start);
  if (!list.length) return null;
  const d = Number(duration);
  const hasDur = Number.isFinite(d) && d > 60;
  // Порог «похоже на эндинг»: для стандартной серии 24 мин — после ~10–12 мин, для коротких — после 52% серии
  const edStartFloor = hasDur ? Math.max(90, d * 0.52) : 600;

  if (list.length >= 3) {
    const last = list[list.length - 1];
    const hasEnding = last.start >= edStartFloor;
    const ending = hasEnding ? last : null;
    const beforeEnd = hasEnding ? list.slice(0, -1) : list;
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

// Kodik: parseSkipButton("1:49-3:19,23:32-25:13", "anime"), skip_button / skipButton в JS/JSON плеера
function parseKodikSkipButton(html, duration = 0) {
  const src = String(html || '');
  if (!src) return null;

  const rangeListRe = /(\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*[-–—]\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s*[,;]\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*[-–—]\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)*)/;
  const m = src.match(/parseSkipButton\(\s*["']([^"']*)["']\s*(?:,\s*["'][^"']*["'])?\s*\)/)
    || src.match(new RegExp(`["']?skip_?button["']?\\s*[:=]\\s*["']${rangeListRe.source}["']`, 'i'))
    || src.match(new RegExp(`["']?skip_?times?["']?\\s*[:=]\\s*["']${rangeListRe.source}["']`, 'i'));

  if (m && m[1] && m[1].trim()) {
    const ranges = m[1].trim().split(/[,;]+/).map((part) => {
      const bits = part.trim().split(/\s*[-–—]\s*/);
      return bits.length < 2 ? null : usableRange(parseClock(bits[0]), parseClock(bits[1]));
    }).filter(Boolean);
    const classified = classifySkipRanges(ranges, duration);
    if (classified) return classified;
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
// эндинг стоит в одном и том же месте от конца (разброс <= 8 с) — безопасно выводим эндинг.
// Опенинг так не угадываем: длина пролога до опенинга меняется от серии к серии.
function inferConsistentEnding(episodes) {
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

module.exports = {
  parseKodikSkipButton,
  skipFromLibriaEpisode,
  classifySkipRanges,
  isVoiceoverIntro,
  mergeIntroWithOpening,
  sanitizeSkipMarks,
  inferConsistentEnding,
};

