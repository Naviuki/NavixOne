'use strict';
// Таймкоды опенинга и эндинга (логика из anixapp, electron/lib/skip-marks.js).
// Kodik: на странице плеера parseSkipButton("1:49-3:19,23:32-25:13", "anime").
// AniLibria: у серии поля opening/ending ({start, stop}).
// У Kodik первым интервалом иногда идёт короткое интро озвучки (5–30 с), а настоящий опенинг — следующим:
// сливаем их только если интро стоит вплотную перед OP (разрыв <= 8 с), чтобы не съедать пролог серии.
// Результат: { opening: {start, end} | null, ending: {start, end} | null } в секундах, или null.

const INTRO_MAX_DURATION = 32; // короче — «бампер» озвучки, а не опенинг
const OP_MIN_DURATION = 28; // короткие и стандартные опенинги (28–210 с)
const OP_MAX_DURATION = 210;
const ED_MIN_DURATION = 25;
const ED_MAX_DURATION = 225;

function parseClock(str) {
  const p = String(str).trim().split(':').map(Number);
  if (!p.length || p.some((n) => !Number.isFinite(n))) return null;
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  if (p.length === 2) return p[0] * 60 + p[1];
  return p[0];
}

function usableRange(start, end) {
  const a = Number(start); const b = Number(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b - a < 2) return null;
  return { start: a, end: b };
}

const rangeDuration = (r) => (r ? Math.max(0, r.end - r.start) : 0);

// Короткий бампер в начале серии (интро озвучки), не опенинг
function isVoiceoverIntro(range) {
  if (!range) return false;
  const dur = rangeDuration(range);
  return dur > 0 && dur < INTRO_MAX_DURATION && range.start < 90;
}

function looksLikeOpening(range) {
  if (!range || isVoiceoverIntro(range)) return false;
  const dur = rangeDuration(range);
  return dur >= OP_MIN_DURATION && dur <= OP_MAX_DURATION && range.start < 900;
}

function pickOpening(candidates) {
  if (!candidates.length) return null;
  const longest = (list) => list.slice().sort((a, b) => rangeDuration(b) - rangeDuration(a))[0];
  const typical = candidates.filter(looksLikeOpening);
  if (typical.length) return longest(typical);
  const early = candidates.filter((r) => r.start < 720 && !isVoiceoverIntro(r));
  if (early.length) return longest(early);
  if (candidates.length === 1 && isVoiceoverIntro(candidates[0])) return null; // чистое интро — не опенинг
  return candidates.find((r) => !isVoiceoverIntro(r)) || null;
}

function rangeFromUnknown(v) {
  if (v == null) return null;
  if (Array.isArray(v) && v.length >= 2) return usableRange(v[0], v[1]);
  if (typeof v === 'object') return usableRange(v.start ?? v.from ?? v.begin, v.stop ?? v.end ?? v.to ?? v.finish);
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
  const hasDur = Number.isFinite(d) && d > 180;

  let opening = rangeFromUnknown(skip.opening);
  if (opening) {
    if (hasDur) {
      opening = { start: Math.max(0, opening.start), end: Math.min(d, opening.end) };
    }
    const dur = rangeDuration(opening);
    const maxStart = hasDur ? d * 0.65 : 900;
    if (dur < OP_MIN_DURATION || dur > OP_MAX_DURATION || opening.start > maxStart || (hasDur && opening.end > d - 5)) {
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
    if (dur < ED_MIN_DURATION || dur > ED_MAX_DURATION || ending.start < minStart || (hasDur && ending.start >= d - 10)) {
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

function classifySkipRanges(ranges) {
  const list = (ranges || []).filter(Boolean).slice().sort((a, b) => a.start - b.start);
  if (!list.length) return null;
  if (list.length >= 3) {
    const ending = list[list.length - 1];
    const beforeEnd = list.slice(0, -1);
    const op = pickOpening(beforeEnd);
    const intro = beforeEnd.find((r) => r !== op && isVoiceoverIntro(r));
    const opening = mergeIntroWithOpening(intro, op);
    return sanitizeSkipMarks({ opening, ending });
  }
  if (list.length === 2) {
    const [a, b] = list;
    if (isVoiceoverIntro(a) && b.start >= 480) return sanitizeSkipMarks({ opening: null, ending: b });
    if (isVoiceoverIntro(a) && looksLikeOpening(b)) return sanitizeSkipMarks({ opening: mergeIntroWithOpening(a, b), ending: null });
    if (isVoiceoverIntro(a)) {
      const opening = pickOpening([a, b]);
      if (opening === b) return sanitizeSkipMarks({ opening: mergeIntroWithOpening(a, b), ending: null });
      return sanitizeSkipMarks({ opening: null, ending: b.start >= 480 ? b : null });
    }
    return sanitizeSkipMarks({ opening: a, ending: b });
  }
  const only = list[0];
  if (isVoiceoverIntro(only)) return null;
  return sanitizeSkipMarks(only.start >= 480 ? { opening: null, ending: only } : { opening: only, ending: null });
}

// Kodik: parseSkipButton("1:49-3:19,23:32-25:13", "anime") или '...', или skip_button в JSON плеера
function parseKodikSkipButton(html) {
  const src = String(html || '');
  const m = src.match(/parseSkipButton\(\s*["']([^"']*)["']\s*(?:,\s*["'][^"']*["'])?\s*\)/)
    || src.match(/["']?skip_?button["']?\s*[:=]\s*["'](\d{1,2}:\d{2}(?::\d{2})?\s*-\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*,\s*\d{1,2}:\d{2}(?::\d{2})?\s*-\s*\d{1,2}:\d{2}(?::\d{2})?)*)["']/i);
  if (!m || !m[1].trim()) return null;
  const ranges = m[1].trim().split(',').map((part) => {
    const bits = part.split('-');
    return bits.length < 2 ? null : usableRange(parseClock(bits[0]), parseClock(bits[1]));
  }).filter(Boolean);
  return classifySkipRanges(ranges);
}

function skipFromLibriaEpisode(ep) {
  if (!ep) return null;
  let opening = rangeFromUnknown(ep.opening);
  const ending = rangeFromUnknown(ep.ending);
  if (isVoiceoverIntro(opening)) opening = null; // AniLibria иногда отдаёт короткий преролл как opening
  return sanitizeSkipMarks({ opening, ending }, Number(ep.duration) || 0);
}

module.exports = {
  parseKodikSkipButton,
  skipFromLibriaEpisode,
  classifySkipRanges,
  isVoiceoverIntro,
  mergeIntroWithOpening,
  sanitizeSkipMarks,
};
