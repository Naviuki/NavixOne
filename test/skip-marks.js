'use strict';
// Автоматические unit-тесты для распознавания и перекрёстной проверки таймкодов OP/ED.
// Запускаются без сети и без Electron: node test/skip-marks.js
const assert = require('assert');
const {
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
  parseSubtitlesSkipMarks,
  resolveSkipMarksCascade,
} = require('../server/parsers/skip-marks');
const {
  parseTitleMeta,
  compareTitles,
  pickBestAniSkipEntry,
  computeDelta,
  crossVerifySkipMarks,
  buildAniNeighborEpisodes,
} = require('../server/parsers/fallback');
const { stripKodikSigParams } = require('../server/parsers/index');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('ok  ', name);
  } catch (err) {
    console.error('FAIL', name);
    throw err;
  }
}

// --- 1. parseKodikSkipButton: форматы и краевые случаи ---
test('parseKodikSkipButton: стандартный MM:SS-MM:SS,MM:SS-MM:SS', () => {
  const html = '<script>parseSkipButton("1:49-3:19,23:32-25:13", "anime")</script>';
  const res = parseKodikSkipButton(html, 1520);
  assert.deepStrictEqual(res, {
    opening: { start: 109, end: 199 },
    ending: { start: 1412, end: 1513 },
  });
});

test('parseKodikSkipButton: формат с часами H:MM:SS', () => {
  const html = 'parseSkipButton("0:01:30-0:03:00,0:21:40-0:23:10")';
  const res = parseKodikSkipButton(html, 1420);
  assert.deepStrictEqual(res, {
    opening: { start: 90, end: 180 },
    ending: { start: 1300, end: 1390 },
  });
});

test('parseKodikSkipButton: секунды без двоеточий, тире –/— и точка с запятой', () => {
  const html = '<div data-skip-times="85.5 – 175.5; 1320 — 1410"></div>';
  const res = parseKodikSkipButton(html, 1420);
  assert.deepStrictEqual(res, {
    opening: { start: 85.5, end: 175.5 },
    ending: { start: 1320, end: 1410 },
  });
});

test('parseKodikSkipButton: skip_button в JS-конфиге', () => {
  const html = 'var cfg = { skip_button: "90-180,1310-1400" };';
  const res = parseKodikSkipButton(html, 1420);
  assert.deepStrictEqual(res, {
    opening: { start: 90, end: 180 },
    ending: { start: 1310, end: 1400 },
  });
});

test('parseKodikSkipButton: JSON-массив skip_times с явными типами op/ed', () => {
  const html = '"skip_times": [{"from": 10, "to": 20, "type": "intro"}, {"from": 85, "to": 175, "type": "опенинг"}, {"start": 1320, "end": 1410, "type": "эндинг"}]';
  const res = parseKodikSkipButton(html, 1420);
  assert.deepStrictEqual(res, {
    opening: { start: 85, end: 175 },
    ending: { start: 1320, end: 1410 },
  });
});

test('parseKodikSkipButton: JSON-массив без типов классифицируется по времени', () => {
  const html = '"skipTimes": [{"from": 90, "to": 180}, {"from": 1310, "to": 1400}]';
  const res = parseKodikSkipButton(html, 1420);
  assert.deepStrictEqual(res, {
    opening: { start: 90, end: 180 },
    ending: { start: 1310, end: 1400 },
  });
});

test('parseKodikSkipButton: битый JSON не падает, работает запасной opening/ending', () => {
  const html = '"skip_times": [{"bad": }]\n"opening": {"from": 85, "to": 175}, "ending": {"start": 1320, "stop": 1410}';
  const res = parseKodikSkipButton(html, 1420);
  assert.deepStrictEqual(res, {
    opening: { start: 85, end: 175 },
    ending: { start: 1320, end: 1410 },
  });
});

test('parseKodikSkipButton: пустой ввод, пустой parseSkipButton и невалидные интервалы', () => {
  assert.strictEqual(parseKodikSkipButton('', 1420), null);
  assert.strictEqual(parseKodikSkipButton(null, 1420), null);
  assert.strictEqual(parseKodikSkipButton('parseSkipButton("", "anime")', 1420), null);
  assert.strictEqual(parseKodikSkipButton('parseSkipButton("100-90,50-51")', 1420), null);
  assert.strictEqual(parseKodikSkipButton('parseSkipButton("0-12")', 1420), null); // только короткий бампер
});

// --- 2. Бампер озвучки, пролог и короткие анонсы ---
test('isVoiceoverIntro + mergeIntroWithOpening: сливает только при зазоре <= 8 с', () => {
  assert.strictEqual(isVoiceoverIntro({ start: 0, end: 12 }, 1420), true);
  assert.strictEqual(isVoiceoverIntro({ start: 0, end: 20 }, 180), false); // в 3-мин короткометражке 20 с — уже OP
  assert.strictEqual(isVoiceoverIntro({ start: 0, end: 12 }, 180), true);

  // Вплотную (зазор 3 с) — сливается
  assert.deepStrictEqual(
    mergeIntroWithOpening({ start: 0, end: 10 }, { start: 13, end: 103 }),
    { start: 0, end: 103 },
  );
  // Пролог 75 с между интро и OP — НЕ сливается
  assert.deepStrictEqual(
    mergeIntroWithOpening({ start: 0, end: 10 }, { start: 85, end: 175 }),
    { start: 85, end: 175 },
  );
  // Отрицательный разрыв > 8 с — НЕ сливается
  assert.deepStrictEqual(
    mergeIntroWithOpening({ start: 50, end: 70 }, { start: 55, end: 145 }),
    { start: 55, end: 145 },
  );
});

test('classifySkipRanges: [intro, op, ed] и [op, ed, preview]', () => {
  // Интро вплотную к OP + ED
  const r1 = classifySkipRanges([
    { start: 0, end: 10 },
    { start: 12, end: 102 },
    { start: 1320, end: 1410 },
  ], 1420);
  assert.deepStrictEqual(r1, {
    opening: { start: 0, end: 102 },
    ending: { start: 1320, end: 1410 },
  });

  // Неотсортированный ввод + короткий анонс следующей серии (25 с) после настоящего ED
  const r2 = classifySkipRanges([
    { start: 1405, end: 1430 }, // preview 25 с
    { start: 1300, end: 1390 }, // настоящий ED 90 с
    { start: 85, end: 175 },    // OP 90 с
  ], 1440);
  assert.deepStrictEqual(r2, {
    opening: { start: 85, end: 175 },
    ending: { start: 1300, end: 1390 },
  });
});

test('classifySkipRanges: 2 интервала (intro+ED, intro+OP, recap+OP, один OP/ED)', () => {
  assert.deepStrictEqual(
    classifySkipRanges([{ start: 0, end: 10 }, { start: 1320, end: 1410 }], 1420),
    { opening: null, ending: { start: 1320, end: 1410 } },
  );
  assert.deepStrictEqual(
    classifySkipRanges([{ start: 0, end: 10 }, { start: 12, end: 102 }], 1420),
    { opening: { start: 0, end: 102 }, ending: null },
  );
  // Два ранних интервала без длительности — выбирает лучший как OP
  assert.deepStrictEqual(
    classifySkipRanges([{ start: 10, end: 50 }, { start: 90, end: 180 }], 0),
    { opening: { start: 90, end: 180 }, ending: null },
  );
  // Единственный ранний vs единственный поздний
  assert.deepStrictEqual(
    classifySkipRanges([{ start: 90, end: 180 }], 1420),
    { opening: { start: 90, end: 180 }, ending: null },
  );
  assert.deepStrictEqual(
    classifySkipRanges([{ start: 1300, end: 1390 }], 1420),
    { opening: null, ending: { start: 1300, end: 1390 } },
  );
});

// --- 3. sanitizeSkipMarks и короткие серии ---
test('sanitizeSkipMarks: границы, короткометражки и перекрытия', () => {
  // Короткое аниме 180 с: OP 20 с и ED 18 с допустимы
  assert.deepStrictEqual(
    sanitizeSkipMarks({ opening: { start: 5, end: 25 }, ending: { start: 155, end: 173 } }, 180),
    { opening: { start: 5, end: 25 }, ending: { start: 155, end: 173 } },
  );
  // Обычное 24-мин аниме: слишком короткий OP отсекается, слишком поздний OP отсекается
  assert.strictEqual(sanitizeSkipMarks({ opening: { start: 80, end: 95 } }, 1420), null);
  assert.strictEqual(sanitizeSkipMarks({ opening: { start: 1100, end: 1190 } }, 1420), null);
  // ED слишком рано (< 45%) отсекается
  assert.strictEqual(sanitizeSkipMarks({ ending: { start: 300, end: 390 } }, 1420), null);
  // Перекрытие OP и ED: если ED начался рано (< 60%), отбрасывается ED
  assert.deepStrictEqual(
    sanitizeSkipMarks({ opening: { start: 500, end: 680 }, ending: { start: 670, end: 760 } }, 1420),
    { opening: { start: 500, end: 680 }, ending: null },
  );
  // Перекрытие OP и ED: если ED в нормальной зоне (>= 60%), отбрасывается OP
  assert.deepStrictEqual(
    sanitizeSkipMarks({ opening: { start: 800, end: 960 }, ending: { start: 950, end: 1040 } }, 1420),
    { opening: null, ending: { start: 950, end: 1040 } },
  );
});

// --- 4. skipFromLibriaEpisode и вывод по соседним сериям ---
test('skipFromLibriaEpisode: отсекает преролл озвучки как opening', () => {
  const res = skipFromLibriaEpisode({
    duration: 1420,
    opening: { start: 0, stop: 12 },
    ending: { start: 1320, stop: 1410 },
  });
  assert.deepStrictEqual(res, { opening: null, ending: { start: 1320, end: 1410 } });
  assert.strictEqual(skipFromLibriaEpisode(null), null);
});

test('inferConsistentEnding: требует >= 3 серий с разбросом <= 10 с', () => {
  const makeEp = (dur, fromEnd, len) => ({ duration: dur, ending: { start: dur - fromEnd, stop: dur - fromEnd + len } });
  assert.strictEqual(inferConsistentEnding([makeEp(1420, 100, 90), makeEp(1420, 100, 90)]), null);
  assert.strictEqual(inferConsistentEnding([makeEp(1420, 100, 90), makeEp(1420, 100, 90), makeEp(1420, 125, 90)]), null);
  const inf = inferConsistentEnding([makeEp(1420, 100, 90), makeEp(1422, 102, 91), makeEp(1419, 98, 89)]);
  assert.deepStrictEqual(inf, { fromEnd: 100, len: 90, duration: 1420 });
});

test('inferConsistentOpening: требует >= 4 серий со строгим разбросом', () => {
  const makeEp = (dur, start, len) => ({ duration: dur, opening: { start, stop: start + len } });
  assert.strictEqual(inferConsistentOpening([makeEp(1420, 85, 90), makeEp(1420, 85, 90), makeEp(1420, 85, 90)]), null);
  assert.strictEqual(inferConsistentOpening([makeEp(1420, 85, 90), makeEp(1420, 85, 90), makeEp(1420, 85, 90), makeEp(1420, 92, 90)]), null);
  assert.strictEqual(inferConsistentOpening([makeEp(1420, 85, 90), makeEp(1420, 85, 90), makeEp(1420, 85, 90), makeEp(1440, 85, 90)]), null);
  const inf = inferConsistentOpening([makeEp(1420, 85, 90), makeEp(1421, 86, 90), makeEp(1419, 84.5, 91), makeEp(1422, 85.5, 89)]);
  assert.strictEqual(inf.start, 85.3);
  assert.strictEqual(inf.len, 90);
  assert.strictEqual(inf.duration, 1421);
});

// --- 5. rangesAgree, verifySpanOffset и computeSkipChecksum ---
test('rangesAgree и verifySpanOffset: допуски и сдвиг бампера', () => {
  assert.strictEqual(rangesAgree({ start: 85, end: 175 }, { start: 87.5, end: 178 }), true);
  assert.strictEqual(rangesAgree({ start: 85, end: 175 }, { start: 87.6, end: 177.6 }), false);
  assert.strictEqual(rangesAgree({ start: 85, end: 175 }, { start: 85, end: 179 }), false);
  assert.strictEqual(rangesAgree(null, { start: 85, end: 175 }), false);

  const a = { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 } };
  const bShift = { opening: { start: 95, end: 185 }, ending: { start: 1330, end: 1420 } };
  const bBadLen = { opening: { start: 95, end: 192 }, ending: { start: 1330, end: 1420 } };
  const bBadSpan = { opening: { start: 95, end: 185 }, ending: { start: 1350, end: 1440 } };
  const bHuge = { opening: { start: 150, end: 240 }, ending: { start: 1385, end: 1475 } };
  assert.strictEqual(verifySpanOffset(a, bShift), 10);
  assert.strictEqual(verifySpanOffset(bShift, a), -10);
  assert.strictEqual(verifySpanOffset(a, bBadLen), null);
  assert.strictEqual(verifySpanOffset(a, bBadSpan), null);
  assert.strictEqual(verifySpanOffset(a, bHuge), null);
});

test('computeSkipChecksum: детерминизм, одиночная метка и отклонение битых данных', () => {
  const cs1 = computeSkipChecksum({ opening: { start: 85.2, end: 175.1 }, ending: { start: 1320.4, end: 1410.2 } }, 1420);
  const cs2 = computeSkipChecksum({ opening: { start: 85.22, end: 175.08 }, ending: { start: 1320.41, end: 1410.19 } }, 1420);
  assert.strictEqual(cs1.valid, true);
  assert.match(cs1.checksum, /^[0-9a-f]{8}$/);
  assert.strictEqual(cs1.checksum, cs2.checksum);
  assert.strictEqual(cs1.gap, 1145);

  const csOpOnly = computeSkipChecksum({ opening: { start: 85, end: 175 } }, 1420);
  assert.strictEqual(csOpOnly.valid, true);
  assert.strictEqual(csOpOnly.gap, null);
  assert.strictEqual(csOpOnly.edLen, 0);

  const csBad = computeSkipChecksum({ opening: { start: 100, end: 110 }, ending: { start: 105, end: 200 } }, 1420);
  assert.strictEqual(csBad.valid, false);
  assert.strictEqual(csBad.checksum, null);
});

// --- 6. fallback.js: метаданные, сравнение, AniSkip, delta и перекрёстная сверка ---
test('parseTitleMeta: сезоны, части, римские цифры и числительные', () => {
  const m1 = parseTitleMeta('Attack on Titan: Final Season Part II');
  assert.strictEqual(m1.part, 2);
  assert.strictEqual(m1.isFinal, true);
  const m2 = parseTitleMeta('Монолог фармацевта второй сезон');
  assert.strictEqual(m2.season, 2);
  const m3 = parseTitleMeta('Re:Zero 3rd Season');
  assert.strictEqual(m3.season, 3);
  const m4 = parseTitleMeta('Some Title (Movie)');
  assert.strictEqual(m4.format, 'movie');
  const m5 = parseTitleMeta('Some Title OVA');
  assert.strictEqual(m5.format, 'special');
});

test('compareTitles: совпадающие названия выше конфликтующих сезонов и форматов', () => {
  const good = compareTitles(parseTitleMeta('Frieren'), parseTitleMeta('Frieren'));
  const badSeason = compareTitles(parseTitleMeta('Attack on Titan Season 2'), parseTitleMeta('Attack on Titan Season 3'));
  const badFormat = compareTitles(parseTitleMeta('Attack on Titan'), parseTitleMeta('Attack on Titan Movie'));
  assert.strictEqual(good, 1.0);
  assert.strictEqual(badSeason, 0);
  assert.strictEqual(badFormat, 0);
});

test('pickBestAniSkipEntry: предпочитает стандартную длину 80–98 с и близкий хронометраж', () => {
  const entries = [
    { skipType: 'op', episodeLength: 1420, interval: { startTime: 85, endTime: 105 } },   // 20 с (короткий)
    { skipType: 'op', episodeLength: 1420, interval: { startTime: 85, endTime: 175 } },   // 90 с (эталон)
    { skipType: 'op', episodeLength: 1800, interval: { startTime: 85, endTime: 175 } },   // чужая длительность
  ];
  const picked = pickBestAniSkipEntry(entries, 'op', 1420);
  assert.deepStrictEqual(picked.interval, { startTime: 85, endTime: 175 });
  assert.strictEqual(picked.episodeLength, 1420);
});

test('computeDelta: якорь на потоке и защита от выхода ED за конец файла', () => {
  const op = { start: 85, end: 175 };
  const ed = { start: 1320, end: 1410 };
  // Ровный файл +12 с бампера
  assert.strictEqual(computeDelta(op, ed, 1420, 97, null, 1432), 12);
  // Защита от выхода конца ED за пределы длительности файла (refEd.end=1430 > refLen=1420 + 3)
  assert.strictEqual(computeDelta(op, { start: 1340, end: 1430 }, 1420, null, null, 1426), 0);
});

test('crossVerifySkipMarks: консенсус, сдвиг бампера, отсев выброса и уровни уверенности', () => {
  // 2 источника сходятся → verified
  const exact = crossVerifySkipMarks({
    aniCandidate: { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 }, duration: 1420 },
    libCandidate: { opening: { start: 85.4, end: 175.6 }, ending: { start: 1320.2, end: 1410.4 }, duration: 1420 },
    duration: 1420,
  });
  assert.strictEqual(exact.verified, true);
  assert.strictEqual(exact.confidence, 'verified');
  assert.match(exact.checksum, /^[0-9a-f]{8}$/);

  // Сдвиг бампера +10 с
  const shifted = crossVerifySkipMarks({
    aniCandidate: { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 }, duration: 1420 },
    libCandidate: { opening: { start: 95, end: 185 }, ending: { start: 1330, end: 1420 }, duration: 1430 },
    duration: 1430,
    isLibriaStream: true,
  });
  assert.strictEqual(shifted.verified, true);
  assert.strictEqual(shifted.agreement.shiftedBy, 10);
  assert.ok(Math.abs(shifted.skip.opening.start - 95) < 1.5);

  // 3 источника: выброс от aniskip отсекается
  const out = crossVerifySkipMarks({
    native: { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 } },
    libCandidate: { opening: { start: 85.3, end: 175.3 }, ending: { start: 1320.1, end: 1410.1 }, duration: 1420 },
    aniCandidate: { opening: { start: 20, end: 110 }, ending: { start: 1320, end: 1410 }, duration: 1420 },
    duration: 1420,
  });
  assert.strictEqual(out.verified, true);
  assert.ok(Math.abs(out.skip.opening.start - 85) < 1.5);

  // Один точный источник → high
  const singleHigh = crossVerifySkipMarks({
    aniCandidate: { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 }, duration: 1420 },
    duration: 1420,
  });
  assert.strictEqual(singleHigh.verified, false);
  assert.strictEqual(singleHigh.confidence, 'high');

  // Один источник с другим хронометражом → medium
  const singleMed = crossVerifySkipMarks({
    aniCandidate: { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 }, duration: 1435 },
    duration: 1420,
  });
  assert.strictEqual(singleMed.verified, false);
  assert.strictEqual(singleMed.confidence, 'medium');

  // Только выведенный из соседних серий → inferred
  const inf = crossVerifySkipMarks({
    inferredOpening: { start: 85, len: 90, duration: 1420 },
    duration: 1420,
  });
  assert.strictEqual(inf.verified, false);
  assert.strictEqual(inf.confidence, 'inferred');

  // Пустой вход
  const empty = crossVerifySkipMarks({ duration: 1420 });
  assert.strictEqual(empty.skip, null);
  assert.strictEqual(empty.confidence, null);
  assert.strictEqual(empty.checksum, null);
});

// --- 7. Регрессия: подписи Kodik и вывод по соседним сериям AniSkip ---
test('stripKodikSigParams: снимает d/s/ip/sign/hash, сохраняя параметры выбора серии', () => {
  const onlySig = stripKodikSigParams('https://kodikplayer.com/seria/1705358/c186a6f49166daed36d2467c2b7c9101/720p?d=2026121922&s=abcdef&ip=1.2.3.4&sign=xyz&hash=h1');
  assert.strictEqual(onlySig.changed, true);
  assert.strictEqual(onlySig.cleanSearch, '');
  assert.strictEqual(onlySig.url.pathname, '/seria/1705358/c186a6f49166daed36d2467c2b7c9101/720p');

  const mixed = stripKodikSigParams('https://kodik.info/seria/123/abc/720p?season=1&episode=25&only_episode=true&only_translations=610&d=2026121922&s=abc&ip=1.2.3.4');
  assert.strictEqual(mixed.changed, true);
  assert.strictEqual(mixed.cleanSearch, '?season=1&episode=25&only_episode=true&only_translations=610');

  const clean = stripKodikSigParams('https://kodikplayer.com/seria/123/abc/720p?episode=3');
  assert.strictEqual(clean.changed, false);
  assert.strictEqual(clean.cleanSearch, '?episode=3');

  assert.strictEqual(stripKodikSigParams('not-a-valid-url'), null);
});

test('buildAniNeighborEpisodes + inferConsistentEnding(minSamples=2): свежая серия из соседей', () => {
  // Реальные данные AniSkip для MAL 59741 (серии 23 и 24 при отсутствии 25-й)
  const rawLists = [
    [
      { skipType: 'ed', episodeLength: 1420.074, interval: { startTime: 1300.6, endTime: 1420.074 } },
    ],
    [
      { skipType: 'ed', episodeLength: 1420.032, interval: { startTime: 1299.8, endTime: 1420 } },
    ],
    [
      // Короткий клип <= 180 с должен игнорироваться
      { skipType: 'ed', episodeLength: 120, interval: { startTime: 90, endTime: 115 } },
    ],
  ];
  const eps = buildAniNeighborEpisodes(rawLists);
  assert.strictEqual(eps.length, 2);
  const infEd = inferConsistentEnding(eps, 2);
  assert.ok(infEd);
  assert.ok(Math.abs(infEd.fromEnd - 119.9) <= 0.5, `fromEnd=${infEd.fromEnd}`);
  assert.ok(Math.abs(infEd.len - 119.9) <= 0.5, `len=${infEd.len}`);

  // Несогласованные эндинги не дают вывода
  const badEps = buildAniNeighborEpisodes([
    [{ skipType: 'ed', episodeLength: 1420, interval: { startTime: 1300, endTime: 1420 } }],
    [{ skipType: 'ed', episodeLength: 1420, interval: { startTime: 1260, endTime: 1350 } }],
  ]);
  assert.strictEqual(inferConsistentEnding(badEps, 2), null);
});

test('inferConsistentOpening(minSamples=3): требует >= 3 согласованных серий', () => {
  const makeEp = (dur, start, len) => ({ duration: dur, opening: { start, stop: start + len } });
  assert.strictEqual(inferConsistentOpening([makeEp(1420, 174, 91), makeEp(1420, 174, 91)], 3), null);
  const infOp = inferConsistentOpening([makeEp(1420, 174, 91), makeEp(1421, 175, 90), makeEp(1420, 173.5, 91)], 3);
  assert.ok(infOp);
  assert.ok(Math.abs(infOp.start - 174.2) <= 0.5);
  assert.ok(Math.abs(infOp.len - 90.7) <= 0.5);
});

// --- 8. Нечёткое сравнение, профили озвучек, парсер субтитров и многоисточниковая сверка ---
test('fuzzySimilarity: опечатки, ё/е и непохожие строки', () => {
  assert.strictEqual(fuzzySimilarity('Анимэвост', 'анимэвост'), 1);
  assert.strictEqual(fuzzySimilarity('Тяжёлый рыцарь', 'Тяжелый рыцарь'), 1);
  assert.ok(fuzzySimilarity('aniliberty', 'anilberty') >= 0.80);
  assert.ok(fuzzySimilarity('aniliberty', 'anilibria') >= 0.55);
  assert.ok(fuzzySimilarity('animevost', 'anmevost') >= 0.80);
  assert.ok(fuzzySimilarity('Frieren', 'Freiren') >= 0.65);
  assert.ok(fuzzySimilarity('Naruto', 'Bleach') < 0.35);
  assert.strictEqual(fuzzySimilarity('', 'test'), 0);
});

test('computeIoU и fuzzyRangeScore: плавная оценка пересечения и близости', () => {
  assert.strictEqual(computeIoU({ start: 85, end: 175 }, { start: 85, end: 175 }), 1);
  assert.strictEqual(computeIoU({ start: 0, end: 50 }, { start: 100, end: 150 }), 0);
  const iouPartial = computeIoU({ start: 85, end: 175 }, { start: 90, end: 180 });
  assert.ok(iouPartial > 0.85 && iouPartial < 0.95);

  const exact = fuzzyRangeScore({ start: 85, end: 175 }, { start: 85, end: 175 });
  const close = fuzzyRangeScore({ start: 85, end: 175 }, { start: 87.2, end: 177.5 });
  const far = fuzzyRangeScore({ start: 85, end: 175 }, { start: 110, end: 200 });
  assert.strictEqual(exact, 1);
  assert.ok(close > 0.72);
  assert.ok(far < 0.25);
});

test('classifyDubProfile: нечёткое определение типа озвучки и ожидаемого бампера', () => {
  assert.strictEqual(classifyDubProfile('NDA Studio', 'Kodik').key, 'nda');
  assert.strictEqual(classifyDubProfile('AniLiberty', 'Libria').kind, 'libria');
  assert.strictEqual(classifyDubProfile('Субтитры | CR', 'Kodik').kind, 'sub');
  assert.strictEqual(classifyDubProfile('анимэвост', '').key, 'animevost');
  assert.strictEqual(classifyDubProfile('Неизвестная Студия', '').kind, 'dub');
  assert.strictEqual(classifyDubProfile('', '').key, 'unknown');
});

test('parseSubtitlesSkipMarks: WebVTT с ♪, SRT с тегами, ASS со стилями OP/ED и паузы без реплик', () => {
  const vtt = [
    'WEBVTT',
    '',
    '00:00:10.000 --> 00:00:14.000',
    'Начинаем серию.',
    '',
    '00:01:25.000 --> 00:01:40.000',
    '♪ Opening lyric 1 ♪',
    '',
    '00:01:45.000 --> 00:02:10.000',
    '♪ Opening lyric 2 ♪',
    '',
    '00:02:15.000 --> 00:02:55.000',
    '♪ Opening lyric 3 ♪',
    '',
    '00:21:40.000 --> 00:22:00.000',
    '♪ Ending lyric 1 ♪',
    '',
    '00:22:05.000 --> 00:22:35.000',
    '♪ Ending lyric 2 ♪',
    '',
    '00:22:40.000 --> 00:23:10.000',
    '♪ Ending lyric 3 ♪',
  ].join('\n');
  const rVtt = parseSubtitlesSkipMarks(vtt, 1420);
  assert.ok(rVtt?.opening && rVtt?.ending);
  assert.deepStrictEqual(rVtt.opening, { start: 85, end: 175 });
  assert.deepStrictEqual(rVtt.ending, { start: 1300, end: 1390 });

  const srt = [
    '1',
    '00:01:30,000 --> 00:03:00,000',
    '[Opening Theme]',
    '',
    '2',
    '00:21:45,000 --> 00:23:15,000',
    'Ending Credits',
  ].join('\n');
  const rSrt = parseSubtitlesSkipMarks(srt, 1420);
  assert.deepStrictEqual(rSrt.opening, { start: 90, end: 180 });
  assert.deepStrictEqual(rSrt.ending, { start: 1305, end: 1395 });

  const ass = [
    '[Events]',
    'Dialogue: 0,0:01:25.00,0:02:55.00,OP_Romaji,,0,0,0,,{\\fad(200,200)}Kimi no na wa',
    'Dialogue: 0,0:05:00.00,0:05:03.00,Default,,0,0,0,,Dialogue line',
    'Dialogue: 0,0:21:42.00,0:23:12.00,ED,,0,0,0,,Good night',
  ].join('\n');
  const rAss = parseSubtitlesSkipMarks(ass, 1420);
  assert.deepStrictEqual(rAss.opening, { start: 85, end: 175 });
  assert.deepStrictEqual(rAss.ending, { start: 1302, end: 1392 });

  // Пауза без реплик >= 65 с и <= 125 с при >= 20 репликах
  const gapLines = ['WEBVTT', ''];
  for (let i = 0; i < 10; i++) {
    const s = 10 + i * 5;
    gapLines.push(`00:00:${String(s).padStart(2, '0')}.000 --> 00:00:${String(s + 3).padStart(2, '0')}.000`, `Line ${i}`, '');
  }
  // Зазор с 58с до 148с (90с)
  for (let i = 0; i < 10; i++) {
    const s = 148 + i * 5;
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    const mm2 = String(Math.floor((s + 3) / 60)).padStart(2, '0');
    const ss2 = String((s + 3) % 60).padStart(2, '0');
    gapLines.push(`00:${mm}:${ss}.000 --> 00:${mm2}:${ss2}.000`, `After ${i}`, '');
  }
  const rGap = parseSubtitlesSkipMarks(gapLines.join('\n'), 1420);
  assert.ok(rGap?.gaps?.length >= 1);
  assert.deepStrictEqual(rGap.gaps[0], { start: 58, end: 148 });
});

test('compareTitles: нечёткое совпадение опечатки при строгом отклонении чужого сезона/формата', () => {
  const typo = compareTitles(parseTitleMeta('Sousou no Frieren'), parseTitleMeta('Sousou no Freiren'));
  assert.ok(typo >= 0.75, `expected typo match >= 0.75, got ${typo}`);
  assert.strictEqual(compareTitles(parseTitleMeta('Sousou no Frieren Season 1'), parseTitleMeta('Sousou no Frieren Season 2')), 0);
  assert.strictEqual(compareTitles(parseTitleMeta('Sousou no Frieren'), parseTitleMeta('Sousou no Frieren OVA')), 0);
});

test('crossVerifySkipMarks: субтитры/аудио якорь, сдвиг бампера, fuzzyScore и dubKind', () => {
  const res = crossVerifySkipMarks({
    aniCandidate: { opening: { start: 174, end: 265 }, ending: { start: 1302, end: 1422 }, duration: 1422 },
    subtitleCandidate: { opening: { start: 184, end: 275 }, ending: { start: 1312, end: 1432 } },
    audioCandidate: { opening: { start: 184.4, end: 275.3 }, ending: { start: 1312.2, end: 1432.2 } },
    dub: 'NDA Studio',
    source: 'Kodik',
    duration: 1432,
  });
  assert.strictEqual(res.verified, true);
  assert.strictEqual(res.confidence, 'verified');
  assert.strictEqual(res.agreement.shiftedBy, 10);
  assert.strictEqual(res.agreement.dubKind, 'dub');
  assert.ok(res.agreement.fuzzyScore >= 0.85, `fuzzyScore=${res.agreement.fuzzyScore}`);
  assert.ok(Math.abs(res.skip.opening.start - 184) < 1.5);
  assert.ok(Math.abs(res.skip.ending.start - 1312) < 1.5);

  const subRes = crossVerifySkipMarks({
    subtitleCandidate: { opening: { start: 85, end: 175 }, ending: { start: 1300, end: 1390 } },
    aniCandidate: { opening: { start: 85.2, end: 175.1 }, ending: { start: 1300.1, end: 1390 } },
    dub: 'Субтитры | CR',
    duration: 1420,
  });
  assert.strictEqual(subRes.verified, true);
  assert.strictEqual(subRes.agreement.dubKind, 'sub');
  assert.ok(subRes.agreement.fuzzyScore >= 0.9);
});

// --- 9. isValidSkipInterval и каскад resolveSkipMarksCascade (L1 → L2 → L3) ---
test('isValidSkipInterval: отвергает отрицательные, инвертированные, NaN и выход за длительность + 2 с', () => {
  assert.strictEqual(isValidSkipInterval({ start: 85, end: 175 }, 1420), true);
  assert.strictEqual(isValidSkipInterval({ start: 1320, end: 1422 }, 1420), true); // допуск +2 с
  assert.strictEqual(isValidSkipInterval({ start: 1320, end: 1422.5 }, 1420), false);
  assert.strictEqual(isValidSkipInterval({ start: -1, end: 90 }, 1420), false);
  assert.strictEqual(isValidSkipInterval({ start: 100, end: 100 }, 1420), false);
  assert.strictEqual(isValidSkipInterval({ start: 100, end: 90 }, 1420), false);
  assert.strictEqual(isValidSkipInterval({ start: NaN, end: 90 }, 1420), false);
  assert.strictEqual(isValidSkipInterval({ start: 10, end: Infinity }, 1420), false);
  assert.strictEqual(isValidSkipInterval(null, 1420), false);
  assert.strictEqual(isValidSkipInterval({ start: 10, end: 90 }, 0), true); // без известной длительности
});

test('resolveSkipMarksCascade: L1 нативные метки возвращаются без сдвига', () => {
  const res = resolveSkipMarksCascade({
    native: { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 } },
    otherDubs: [{ dub: 'Other', opening: { start: 100, end: 190 }, ending: { start: 1335, end: 1425 }, duration: 1435 }],
    external: { opening: { start: 80, end: 170 }, ending: { start: 1315, end: 1405 }, duration: 1415, source: 'aniskip' },
    duration: 1420,
    dub: 'AniLiberty',
  });
  assert.strictEqual(res.level, 'L1');
  assert.deepStrictEqual(res.sources, { opening: 'native', ending: 'native' });
  assert.deepStrictEqual(res.shiftedBy, { opening: 0, ending: 0 });
  assert.deepStrictEqual(res.skip, { opening: { start: 85, end: 175 }, ending: { start: 1320, end: 1410 } });
});

test('resolveSkipMarksCascade: L2 кросс-даб добирает OP по общему якорю ED со сдвигом интро-бампера', () => {
  // В текущей озвучке (1430 с, бампер +10 с) есть только ED (1330..1420).
  // В другой озвучке (1420 с) есть и OP (85..175), и ED (1320..1410).
  const res = resolveSkipMarksCascade({
    native: { ending: { start: 1330, end: 1420 } },
    otherDubs: [
      {
        dub: 'AniLibria',
        source: 'Libria',
        duration: 1420,
        opening: { start: 85, end: 175 },
        ending: { start: 1320, end: 1410 },
      },
    ],
    duration: 1430,
    dub: 'NDA Studio',
    source: 'Kodik',
  });
  assert.strictEqual(res.level, 'L2');
  assert.deepStrictEqual(res.sources, { opening: 'cross-dub', ending: 'native' });
  assert.strictEqual(res.shiftedBy.opening, 10);
  assert.deepStrictEqual(res.skip.opening, { start: 95, end: 185 });
  assert.deepStrictEqual(res.skip.ending, { start: 1330, end: 1420 });
});

test('resolveSkipMarksCascade: L2 отклоняет озвучку с другой нарезкой (|dur - peerDur| > 65)', () => {
  const res = resolveSkipMarksCascade({
    native: null,
    otherDubs: [
      {
        dub: 'SpecialCut',
        duration: 1520, // разница 100 с > 65
        opening: { start: 85, end: 175 },
        ending: { start: 1400, end: 1490 },
      },
    ],
    duration: 1420,
    dub: 'AniLiberty',
  });
  assert.strictEqual(res.level, null);
  assert.strictEqual(res.skip, null);
});

test('resolveSkipMarksCascade: L3 внешний резерв AniSkip и вывод по соседним сериям', () => {
  const extRes = resolveSkipMarksCascade({
    native: { ending: { start: 1325, end: 1415 } },
    otherDubs: [],
    external: {
      source: 'aniskip',
      duration: 1420,
      opening: { start: 85, end: 175 },
      ending: { start: 1320, end: 1410 },
    },
    duration: 1425,
    dub: 'AniLiberty',
  });
  assert.strictEqual(extRes.level, 'L3');
  assert.deepStrictEqual(extRes.sources, { opening: 'aniskip', ending: 'native' });
  assert.strictEqual(extRes.shiftedBy.opening, 5);
  assert.deepStrictEqual(extRes.skip.opening, { start: 90, end: 180 });

  const infRes = resolveSkipMarksCascade({
    native: null,
    otherDubs: [],
    external: null,
    inferredOpening: { start: 88, len: 90, duration: 1420 },
    inferredEnding: { fromEnd: 100, len: 90, duration: 1420 },
    duration: 1420,
  });
  assert.strictEqual(infRes.level, 'L3');
  assert.deepStrictEqual(infRes.sources, { opening: 'inferred', ending: 'inferred' });
  assert.deepStrictEqual(infRes.skip.opening, { start: 88, end: 178 });
  assert.deepStrictEqual(infRes.skip.ending, { start: 1320, end: 1410 });
});

test('resolveSkipMarksCascade: пустые и битые входы не падают', () => {
  const empty = resolveSkipMarksCascade({});
  assert.deepStrictEqual(empty, {
    skip: null,
    sources: { opening: null, ending: null },
    shiftedBy: { opening: 0, ending: 0 },
    level: null,
  });

  const corrupt = resolveSkipMarksCascade({
    native: { opening: { start: -10, end: 50 }, ending: { start: 1500, end: 1400 } },
    otherDubs: [null, 'bad', { opening: { start: NaN, end: 100 } }],
    external: { opening: { start: 200, end: 100 }, duration: 1420 },
    duration: 1420,
  });
  assert.strictEqual(corrupt.skip, null);
  assert.strictEqual(corrupt.level, null);
});

console.log(`ALL ${passed} SKIP-MARKS UNIT TESTS PASSED`);
