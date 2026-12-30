// Плееры: встроенный, веб-плеер и сторонний.
import { h, icon, toast, dialog, popover, nudge, cssZoom, localSize } from './ui.js';
import { playPauseIcon, fullscreenIcon } from './lottie.js';
import { A, auth, toMirror } from './api.js';
import { prefs, db, t } from './store.js';
import { createUpscale, TIER_LABEL, TIERS, SHARPNESS, SHARP_LABEL, benchPrompt, benchRunDialog } from './upscale/index.js';
import { createAudioFx, AUDIO_OPTS } from './audio.js';
import { createSharpen, SHARPEN_LABEL } from './sharpen.js';
const ENH_LABEL = { ...SHARPEN_LABEL, neural: 'Нейросеть' }; // «Улучшение» на телефоне
import { createAnime4K, CHAINS } from './anime4k-gl.js';
import { neuralOk, neuralState, NEURAL_HINT, onNeuralChecked, pickChain, lighterFrom, capFor } from './upscale/phone-check.js';
import { playerPresence, webPresence } from './discord.js';
import { has, ANDROID, IOS, MOBILE, touch, hasKeyboard, markHardwareKeyboard } from './platform.js';
import { getSeekStep, matchPlayerAction, matchesActionCode, hotkeyHint } from './hotkeys.js';
import { createFrameGen, FG_MODES, FG_MODE_LABEL, FG_SMOOTH, FG_SMOOTH_LABEL } from './framegen.js';
import { party, bindPlayer, playerEpisode, partyEnded, partyWhy, roomSkip, setRoomSkip, partySkipAuto, isHost as partyIsHost, canControl, fillersText } from './party/room.js';
import { partyPlayerButton, queueAdd, partyInfo } from './party/ui.js';
import { getPlayerUi, setPlayerUiPreset, PLAYER_PRESETS, PLAYER_PRESET_MAP, listPlayerTemplates, applyPlayerTemplate } from './player-ui.js';
import { createLiveSkipProbe } from './skip-detect.js';
import { resolveDisplayAspect, isAnamorphic, computeVideoBox, clearVideoInlineGeometry } from './video-geometry.js';
import { attachFrameFreezeWatchdog } from './player-watchdog.js';

const QUALITIES = ['Default', '360p', '480p', '720p', '1080p', '1440p', '2160p']; // utils/domain/release/Quality
export const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
export const speedName = (s) => (s === 1 ? t('speed_normal') : `${String(s).replace('.', ',')}x`); // и в настройках

function fmt(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec % 60); const m = Math.floor(sec / 60) % 60; const hh = Math.floor(sec / 3600);
  return (hh ? `${hh}:${String(m).padStart(2, '0')}` : String(m)) + ':' + String(s).padStart(2, '0');
}

// Качество: нужное качество или ближайшее меньшее из доступных, иначе ближайшее большее
let sessionPickedQuality = null; // выбранное вручную качество в текущей сессии (держится при смене озвучки и перезапуске)
function sortQualities(available) {
  return [...available].sort((a, b) => {
    const ia = QUALITIES.indexOf(a); const ib = QUALITIES.indexOf(b);
    return (ia < 0 ? -1 : ia) - (ib < 0 ? -1 : ib);
  });
}
function pickQuality(available, wantedIndex) {
  for (let i = wantedIndex; i >= 1; i--) if (available.includes(QUALITIES[i])) return QUALITIES[i];
  for (let i = wantedIndex + 1; i < QUALITIES.length; i++) if (available.includes(QUALITIES[i])) return QUALITIES[i];
  if (available.includes(QUALITIES[0])) return QUALITIES[0];
  return available[0];
}

function initialQuality(available) {
  const ordered = sortQualities(available);
  const pref = prefs.get('SELECTED_VIDEO_QUALITY_V2');
  if (pref === 0) return ordered[ordered.length - 1]; // максимальное
  if (pref === 1 || pref === 2) return ordered[0]; // минимальное
  return pickQuality(ordered, Math.min(pref - 1, QUALITIES.length - 1)); // 3..7 → 480p..2160p
}

function resolveQuality(available, wanted) {
  if (!available.length) return null;
  const ordered = sortQualities(available);
  if (wanted && ordered.includes(wanted)) return wanted;
  if (wanted) {
    const wi = QUALITIES.indexOf(wanted);
    if (wi > 0) return pickQuality(ordered, wi);
  }
  return initialQuality(ordered);
}

function streamSrc(url, referer, cookie) {
  if (typeof url === 'string' && (/^\/__offline\//.test(url) || /^blob:/i.test(url))) return url;
  let s = `/stream?url=${encodeURIComponent(url)}`;
  if (referer) s += `&referer=${encodeURIComponent(referer)}`;
  if (cookie) s += `&cookie=${encodeURIComponent(cookie)}`;
  return s;
}

// Наибольшее качество из доступных: «Default» — только если других нет
export const maxQuality = (qs) => qs.filter((q) => QUALITIES.includes(q)).sort((a, b) => QUALITIES.indexOf(a) - QUALITIES.indexOf(b)).pop() || null;

// Ссылки, разобранные заранее (кнопка «Продолжить» на странице аниме): серия запускается без ожидания парсера.
// Ссылки источников живут часы, но держим недолго; повторная попытка после ошибки (fresh) идёт мимо запаса
const RESOLVE_TTL = 10 * 60000;
const resolvedAhead = new Map(); // `${releaseId}:${sourceId}:${position}` → { promise, at }
const resolveKey = (ep) => `${ep.releaseId ?? ep.release?.id}:${ep.sourceId ?? ep.source?.id}:${ep.position}`;
export function prefetchEpisode(ep) {
  const k = resolveKey(ep);
  const c = resolvedAhead.get(k);
  if (c && performance.now() - c.at < RESOLVE_TTL) return c.promise;
  const promise = parseEpisode(ep);
  resolvedAhead.set(k, { promise, at: performance.now() });
  promise.catch(() => resolvedAhead.delete(k));
  return promise;
}

// episode/target → Parser (на сервере). Возвращает {qualities: {q:url}, referer, cookie, url}
export function resolveEpisode(ep, { fresh = false } = {}) {
  const c = !fresh && resolvedAhead.get(resolveKey(ep));
  if (c && performance.now() - c.at < RESOLVE_TTL) return c.promise;
  return parseEpisode(ep);
}

async function fetchParseJson(targetUrl, sibnetUa, ms = 12000) {
  const q = new URLSearchParams({ url: targetUrl });
  if (sibnetUa) q.set('sibnet_ua', sibnetUa);
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const tm = ac ? setTimeout(() => ac.abort(), ms) : 0;
  try {
    const r = await fetch(`/parse?${q}`, ac ? { signal: ac.signal } : undefined);
    const p = await r.json().catch(() => null);
    if (!r.ok || !p) throw new Error(p?.error || `Ошибка сервера (${r.status})`);
    return p;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error('Сервер видео не ответил вовремя');
    throw e;
  } finally {
    if (tm) clearTimeout(tm);
  }
}

async function parseEpisode(ep) {
  let url = ep.url;
  if (!ep._fallbackUrl) {
    try {
      const r = await A.episodeTarget(ep.releaseId ?? ep.release?.id, ep.sourceId ?? ep.source?.id, ep.position);
      if (r && r.episode && r.episode.url) url = r.episode.url;
    } catch { /* fallback на url из списка */ }
  }
  if (!url) throw new Error('Ссылка на серию не найдена');
  const ua = prefs.sibnetUA();
  let p;
  try {
    p = await fetchParseJson(url, ua);
  } catch (firstErr) {
    const mirrorUrl = toMirror(url, true);
    if (mirrorUrl && mirrorUrl !== url) {
      try { p = await fetchParseJson(mirrorUrl, ua); url = mirrorUrl; } catch { throw firstErr; }
    } else {
      throw firstErr;
    }
  }
  if (!Object.keys(p.playback || {}).length) {
    const mirrorUrl = !/libria/i.test(url) ? toMirror(url, true) : url;
    if (mirrorUrl && mirrorUrl !== url) {
      try {
        const mp = await fetchParseJson(mirrorUrl, ua, 6000);
        if (Object.keys(mp.playback || {}).length) { p = mp; url = mirrorUrl; }
      } catch { /* оставляем исходную ошибку */ }
    }
  }
  if (p.error && !Object.keys(p.playback || {}).length) throw new Error(p.error);
  const qualities = {};
  for (const k of QUALITIES) if (p.playback && p.playback[k]) qualities[k] = p.playback[k];
  if (!Object.keys(qualities).length) throw new Error(p.error || 'Источник не вернул ссылки на видео');
  if (!ep._fallbackUrl) db.setSourceQuality(ep.source?.name, maxQuality(Object.keys(qualities))); // для значка качества у источника
  return { url, qualities, referer: p.referer || url, cookie: p.cookie || '', download: p.download || {}, skip: p.skip || ep._skip || null };
}

// Кэш сопоставленного MAL ID по ID релиза (2-я и следующие серии пропускают поиск по AniList/Shikimori)
const releaseMalCache = new Map();
function getCachedMalId(rel) {
  if (!rel) return 0;
  const cached = rel.id != null ? releaseMalCache.get(rel.id) : 0;
  if (cached) return cached;
  const direct = Number(rel.mal_id || rel.myanimelist_id || rel.shikimori_id || 0);
  return Number.isFinite(direct) && direct > 0 ? direct : 0;
}

// --- Опенинг и эндинг (логика из anixapp, src/views/Watch/_skipMarks.ts) ---
// skip: { opening: {start, end} | null, ending: … } в секундах — от сервера (Kodik parseSkipButton, AniLibria) + внешний добор.
// Подрезаем под длительность файла: серия бывает короче, чем метки.
function clampMarks(skip, duration) {
  if (!skip || typeof skip !== 'object') return null;
  const hasDur = Number.isFinite(duration) && duration > 60;
  const shortEp = hasDur && duration <= 360;
  const opMin = shortEp ? 14 : 24;
  const edMin = shortEp ? 14 : 22;
  const clamp = (r, isOp) => {
    if (!r || typeof r !== 'object') return null;
    const rawStart = Number(r.start);
    const rawEnd = Number(r.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawStart < 0 || rawEnd <= rawStart) return null;
    if (hasDur && rawEnd > duration + 2) return null;
    const start = rawStart;
    const end = hasDur ? Math.min(duration, rawEnd) : rawEnd;
    const dur = end - start;
    if (dur < 2) return null;
    if (hasDur) {
      const maxOpDur = Math.min(215, duration * 0.48);
      const maxEdDur = Math.min(230, duration * 0.5);
      if (isOp && (dur < opMin || dur > maxOpDur || start > duration * 0.65 || end > duration - 4)) return null;
      if (!isOp && (dur < edMin || dur > maxEdDur || start < duration * 0.45 || start >= duration - 8)) return null;
    }
    return { start, end };
  };
  let opening = clamp(skip.opening, true);
  let ending = clamp(skip.ending, false);
  if (opening && ending && opening.end > ending.start - 5) {
    if (hasDur && ending.start < duration * 0.6) ending = null;
    else opening = null;
  }
  return opening || ending ? { opening, ending } : null;
}
function parseEpisodeNumber(ep) {
  const name = String(ep?.name || '').trim();
  const m = name.match(/(?:^|[\s—–\-:(\[])(?:серия|сер\.?|эпизод|ep\.?|episode)\s*#?\s*(\d{1,4})(?!\d)/i)
    || name.match(/^(\d{1,4})\s*(?:серия|сер\.?|эп\.?|—|–|-|:|$)/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return Number(ep?.position);
}
// Кнопки пропуска — только внутри отмеченного интервала (не с начала серии: сцену до опенинга не вырезаем)
const markActive = (tm, r) => !!r && tm >= r.start - 0.35 && tm < r.end - 0.45;
// После эндинга почти сразу конец файла — вместо «Пропустить» предлагаем следующую серию
const endingAtEpisodeEnd = (r, duration) => !!r && duration > 0 && (duration - r.end <= 12 || r.end / duration >= 0.97);
// Таймлайн режется по границам опенинга и эндинга: каждый кусок — отдельный скруглённый сегмент
function timelineSegments(duration, marks) {
  const all = [{ from: 0, to: 100, kind: 'content' }];
  if (!(duration > 0) || !marks) return all;
  const pct = (tm) => Math.max(0, Math.min(100, (tm / duration) * 100));
  const cuts = new Set([0, 100]);
  for (const r of [marks.opening, marks.ending]) if (r) { cuts.add(pct(r.start)); cuts.add(pct(r.end)); }
  const pts = [...cuts].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const from = pts[i]; const to = pts[i + 1];
    if (to - from < 0.08) continue;
    const mid = (from + to) / 2;
    const inR = (r) => r && mid >= pct(r.start) && mid < pct(r.end);
    out.push({ from, to, kind: inR(marks.opening) ? 'opening' : inR(marks.ending) ? 'ending' : 'content' });
  }
  return out.length ? out : all;
}
const MARK_LABEL = { opening: 'Опенинг', ending: 'Эндинг' };
// Выбор «пропускать / смотреть» — общий для всех релизов, отдельно для опенинга и эндинга:
// 'auto' — пропуск сам после короткого отсчёта, 'watch' или не выбрано — кнопки, которые прячутся через 10 с
const SKIP_PREF = { opening: 'SKIP_OPENING', ending: 'SKIP_ENDING' };
const SKIP_AUTO_MS = 3500; const WATCH_AUTO_MS = 10000;
const PLAY_HIDE_MS = 1200; // после «плей» и автозапуска панель прячется быстрее обычного

// Веб-плеер: iframe → IFRAME_EMBED_URL + urlencode(url), иначе прямая загрузка с Referer
// Открыт всегда один плеер: новый (в том числе из мини-плеера) закрывает прежний
let active = null;

export function openWebPlayer(ep, release, dub) {
  if (active) active.close();
  const raw = String(ep?.url || '').trim();
  const baseEmbed = String(prefs.get('IFRAME_EMBED_URL') || '');
  const src = ep?.iframe ? (baseEmbed ? baseEmbed + encodeURIComponent(raw) : raw) : raw;
  let safeSrc = '';
  try {
    const parsed = new URL(src, window.location.origin);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') safeSrc = parsed.href;
  } catch { /* unsafe URL */ }
  if (!safeSrc) { toast('Небезопасная или некорректная ссылка плеера'); return; }
  const rp = webPresence({ release: release || {}, ep, dub }); // статус в Discord
  const close = () => { if (active === me) active = null; document.documentElement.classList.remove('player-full'); rp.stop(); ov.remove(); document.removeEventListener('keydown', onKey); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  const me = { close }; active = me;
  const onKey = (e) => { if (e.key === 'Escape' && !document.fullscreenElement) close(); };
  const webFsIcon = fullscreenIcon(); // уголки разворачиваются внутрь в полноэкранном режиме и обратно
  const ov = h('div', { class: 'player-overlay' },
    h('div', { class: 'player-top', style: { position: 'relative', background: '#000' } },
      h('button', { class: 'icon-btn', title: 'Назад', onclick: close }, icon('ic_back')),
      h('div', { class: 'ttl' }, h('b', null, release?.title_ru || ''), h('span', null, ep.name || `${ep.position} серия`)),
      // во весь экран и обратно — как у встроенного (раньше кнопка только включала полноэкранный режим)
      h('button', { class: 'icon-btn', title: 'Во весь экран / выйти', onclick: () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else ov.requestFullscreen?.(); } }, webFsIcon)),
    h('div', { class: 'player-stage' },
      h('iframe', { allow: 'autoplay; fullscreen; encrypted-media; picture-in-picture', allowfullscreen: true, referrerpolicy: 'no-referrer-when-downgrade', sandbox: 'allow-scripts allow-same-origin allow-forms allow-presentation' })));
  ov.addEventListener('fullscreenchange', () => webFsIcon.set(document.fullscreenElement === ov));
  document.addEventListener('keydown', onKey);
  const iframeEl = ov.querySelector('iframe');
  if (iframeEl) iframeEl.setAttribute('src', safeSrc);
  document.documentElement.classList.add('player-full');
  document.body.append(ov);
}

// Встроенный плеер
// keepMini — свёрнутый плеер не разворачивать (серию переключила комната, а не сам человек)
// startAt (мс) — продолжить с этого места без вопроса «Продолжить?» (кнопка «Продолжить» на странице аниме)
export function openBuiltinPlayer({ release, episodes, index, sort = 1, resolved, dub, typeId, keepMini = false, startAt, partyContent = null }) {
  // уже открыт встроенный плеер (в том числе свёрнутый) — другое аниме грузим в нём же, без закрытия и открытия
  if (active && active.replace) return active.replace({ release, episodes, index, sort, resolved, dub, typeId, keepMini, startAt, partyContent });
  if (active) active.close();
  let idx = index;
  let cur = null; // {ep, res, quality}
  let pc = null;
  let loading = true;
  let uiCfg = getPlayerUi();
  let dubSwitchState = null; // { at, wasPaused } — при смене озвучки в комнате сохраняем точную позицию и паузу
  let hls = null;
  let idleTimer = null;
  // сбои потока подряд (без 30 с нормального просмотра между ними), где серия встала и идёт ли восстановление
  let fails = 0; let mediaFixes = 0; let failPos = 0; let recovering = false;
  let lastPlayTime = 0; let lastProgressAt = Date.now();
  const resetStall = () => { lastPlayTime = video.currentTime || 0; lastProgressAt = Date.now(); };
  let loadSeq = 0; let pendingMeta = null;
  let skipReqToken = 0; let skipAbort = null; let prewarmAbort = null;
  const dubSkipHints = new Map(); // `${releaseId}:${epNum}` -> [{ dub, source, duration, opening, ending }]
  const abortSkipRequests = (withPrewarm = true) => {
    skipReqToken++;
    if (skipAbort) { try { skipAbort.abort(); } catch { /* ignore */ } skipAbort = null; }
    if (withPrewarm && prewarmAbort) { try { prewarmAbort.abort(); } catch { /* ignore */ } prewarmAbort = null; }
  };
  const rememberDubSkip = (ep, skip, dur = 0) => {
    if (!ep || !skip || (!skip.opening && !skip.ending)) return;
    const epNum = parseEpisodeNumber(ep);
    if (!Number.isFinite(epNum) || epNum <= 0) return;
    const key = `${release.id}:${epNum}`;
    const label = String(dub || '').trim();
    const src = String(ep?.source?.name || '').trim();
    const list = (dubSkipHints.get(key) || []).filter((x) => !(x.dub === label && x.source === src));
    list.unshift({
      dub: label,
      source: src,
      duration: Number.isFinite(dur) && dur > 60 ? Math.round(dur) : 0,
      opening: skip.opening ? { start: Math.round(skip.opening.start * 10) / 10, end: Math.round(skip.opening.end * 10) / 10 } : null,
      ending: skip.ending ? { start: Math.round(skip.ending.start * 10) / 10, end: Math.round(skip.ending.end * 10) / 10 } : null,
    });
    dubSkipHints.set(key, list.slice(0, 6));
  };
  let epSwitchDir = 0; let epIndTimer = null; let videoFadeAnim = null;
  let epIndAnim = null; let epFadeTimer = null; let epTransitionDir = 0; let epOutActive = false;
  let holdTimer = null; let holding = false; let prevRate = 1;
  const speedIdx = prefs.get('SELECTED_PLAYER_SPEED') ?? 3;
  let desiredRate = SPEEDS[speedIdx] || 1;

  const video = h('video', { playsinline: '', 'webkit-playsinline': 'true', preload: 'auto' });
  video.playsInline = true;
  try { video.setAttribute('playsinline', ''); video.setAttribute('webkit-playsinline', 'true'); } catch { /* ignore */ }
  const speedBtn = h('button', { class: 'p-speed-btn', title: 'Скорость воспроизведения' }, '1x');
  function paintSpeedBtn() {
    const r = pc ? (video.playbackRate || desiredRate) : desiredRate;
    speedBtn.textContent = `${String(Number(r.toFixed(2))).replace('.', ',')}x`;
    speedBtn.classList.toggle('on', Math.abs(r - 1) > 0.01);
  }
  function applySpeed(rate, persistIdx = null) {
    const r = Number(rate);
    if (!Number.isFinite(r) || r <= 0) return;
    desiredRate = r;
    video.defaultPlaybackRate = r;
    video.playbackRate = r;
    paintSpeedBtn();
    if (persistIdx != null && (!pc || canControl())) prefs.set('SELECTED_PLAYER_SPEED', persistIdx);
  }
  function syncSpeed() {
    if (holding || pc) return;
    if (Math.abs(video.defaultPlaybackRate - desiredRate) > 0.001) video.defaultPlaybackRate = desiredRate;
    if (Math.abs(video.playbackRate - desiredRate) > 0.001) video.playbackRate = desiredRate;
    paintSpeedBtn();
  }
  applySpeed(desiredRate);
  video.addEventListener('loadedmetadata', syncSpeed);
  video.addEventListener('canplay', syncSpeed);
  video.addEventListener('playing', syncSpeed);
  video.addEventListener('ratechange', paintSpeedBtn);
  const onNextMetadata = (fn) => {
    if (pendingMeta) { video.removeEventListener('loadedmetadata', pendingMeta); pendingMeta = null; }
    pendingMeta = (...args) => { pendingMeta = null; fn(...args); };
    video.addEventListener('loadedmetadata', pendingMeta, { once: true });
  };
  const pipOk = !!(document.pictureInPictureEnabled && video.requestPictureInPicture);
  const inPip = () => document.pictureInPictureElement === video || video.webkitPresentationMode === 'picture-in-picture';
  const msg = h('div', { class: 'player-msg' });
  let msgHasText = false; let msgHasSpinner = false;
  const ttlB = h('b'); const ttlS = h('span');
  const timeEl = h('span', { class: 'time' }, '0:00 / 0:00');
  // Таймлайн: сегменты (обычные и опенинг/эндинг), в каждом — буфер и проигранная часть; ползунок и подсказка
  const segsEl = h('div', { class: 'segs' });
  const knob = h('div', { class: 'knob' });
  const tip = h('div', { class: 'seek-tip' });
  const seek = h('div', { class: 'seek', role: 'slider', 'aria-label': 'Позиция воспроизведения' }, segsEl, knob, tip);
  const playIcon = playPauseIcon(true); // плей ⇄ пауза перетекают друг в друга (lottie.js)
  const playBtn = h('button', { class: 'icon-btn', title: 'Пауза (Пробел)' }, playIcon);
  const prevBtn = h('button', { class: 'icon-btn p-btn-prev', title: 'Предыдущая серия (P)' }, icon('ic_player_previous'));
  const nextBtn = h('button', { class: 'icon-btn p-btn-next', title: 'Следующая серия (N)' }, icon('ic_player_next'));
  const gearBtn = h('button', { class: 'icon-btn gear', title: has.upscale ? 'Настройки: качество, скорость, улучшение картинки и звука, пропуск опенинга и эндинга' : 'Настройки: качество, скорость, звук, пропуск опенинга и эндинга' }, icon('ic_settings'));
  const volume = h('input', { type: 'range', class: 'vol', min: 0, max: 1, step: 0.05, value: 1, title: 'Громкость (↑ ↓, M)' });
  let menu = null;

  // Пропуск опенинга/эндинга: «Смотреть …» и «Пропустить» (или «Следующая серия»), с полосой отсчёта
  const watchFill = h('span', { class: 'fill' }); const watchLabel = h('span', { class: 'lbl' });
  const goFill = h('span', { class: 'fill' }); const goLabel = h('span', { class: 'lbl' });
  const skipWatchBtn = h('button', { class: 'skip-watch' }, watchFill, watchLabel);
  const skipGoBtn = h('button', { class: 'skip-go', title: 'S' }, goFill, goLabel);
  const skipRow = h('div', { class: 'skip-row' }, skipWatchBtn, skipGoBtn);

  // Сверху три колонки: «Назад» и название (длинное обрезается) | переключатели озвучки, серии и плеера — по центру,
  // на месте при любой длине названия (paintPChips) | «Свернуть» и совместный просмотр
  const pchips = h('div', { class: 'p-chips' });
  const topRight = h('div', { class: 'p-right' });
  const top = h('div', { class: 'player-top p-top3' },
    h('div', { class: 'p-left' }, h('button', { class: 'icon-btn', title: 'Закрыть (Esc)', onclick: () => close() }, icon('ic_back')), h('div', { class: 'ttl' }, ttlB, ttlS)),
    pchips, topRight);
  const rewBtn = h('button', { class: 'icon-btn p-btn-rew', onclick: () => seekBy(-getSeekStep()) }, icon('ic_player_rewind_10'));
  const fwdBtn = h('button', { class: 'icon-btn p-btn-fwd', onclick: () => seekBy(getSeekStep()) }, icon('ic_player_forward_10'));
  const fsIcon = fullscreenIcon(); // уголки разворачиваются внутрь в полноэкранном режиме и обратно (lottie.js)
  const fsBtn = h('button', { class: 'icon-btn p-btn-fs', title: 'Во весь экран (F)', onclick: () => toggleFs() }, fsIcon);
  function paintKeyHints() {
    const st = getSeekStep();
    const k = (act) => { const s = hotkeyHint(act); return s ? ` (${s})` : ''; };
    playBtn.title = `Пауза / воспроизведение${k('playPause')}`;
    prevBtn.title = `Предыдущая серия${k('prevEpisode')}`;
    nextBtn.title = `Следующая серия${k('nextEpisode')}`;
    rewBtn.title = `−${st} с${k('seekBack')}`;
    fwdBtn.title = `+${st} с${k('seekForward')}`;
    fsBtn.title = `Во весь экран${k('fullscreen')}`;
    skipGoBtn.title = hotkeyHint('skipOpening') || 'S';
    if (cRewLbl) cRewLbl.textContent = `−${st}`;
    if (cFwdLbl) cFwdLbl.textContent = `+${st}`;
  }
  // Телефон: окно «картинка в картинке» — само приложение (MainActivity), у WebView своего PiP нет (shim.js)
  const nativePip = window.anixartNative?.enterPip;
  const pipBtn = (pipOk || nativePip)
    ? h('button', { class: 'icon-btn pip-btn', title: 'Картинка в картинке (I) — серия в маленьком окне поверх всех окон', onclick: () => togglePip() }, icon('ic_player_pip'))
    : null;
  // Кадр: «Вписать» — целиком; «Заполнить» — без полос; «Растянуть». Работает на всех платформах
  const FITS = [['contain', 'Вписать'], ['cover', 'Заполнить'], ['fill', 'Растянуть']];
  let fit = Math.max(0, FITS.findIndex(([f]) => f === prefs.get('PLAYER_FIT')));
  const fitBtn = h('button', { class: 'icon-btn fit-btn', title: 'Кадр: вписать, заполнить, растянуть', onclick: () => setFit((fit + 1) % FITS.length, true) }, icon('ic_player_fit'));
  const hintEl = h('div', { class: 'p-hint' }); // плашка посреди экрана: режим кадра, перемотка свайпом
  let hintTimer = null;
  const hint = (text, ms = 900) => {
    hintEl.textContent = text; hintEl.classList.add('show');
    clearTimeout(hintTimer); if (ms) hintTimer = setTimeout(() => hintEl.classList.remove('show'), ms);
  };
  // Перемотка опенинга, когда у серии нет меток (как «⏩» в Anixart): на время из настроек, по умолчанию 1:25
  const opLabel = h('span');
  const opBtn = h('button', { class: 'op-btn', hidden: true, onclick: () => seekBy(prefs.get('PLAYER_REWIND_TIME') || 85) }, icon('ic_player_rewind_fast', 'sm'), opLabel);
  // Блокировка экрана: касания не действуют, ориентация — текущая; снять — замком, он появляется по тапу
  let locked = false; let unlockTimer = null;
  const unlockBtn = h('button', { class: 'p-unlock', title: 'Разблокировать', 'aria-label': 'Разблокировать', onclick: (e) => { e.stopPropagation(); setLock(false); } }, icon('ic_lock'));
  const lockBtn = h('button', { class: 'icon-btn lock-btn', title: 'Заблокировать экран — касания не действуют', onclick: () => setLock(true) }, icon('ic_lock'));
  const showUnlock = () => { unlockBtn.classList.add('show'); clearTimeout(unlockTimer); unlockTimer = setTimeout(() => unlockBtn.classList.remove('show'), 2500); };
  function setLock(on) {
    locked = on;
    ov.classList.toggle('locked', on);
    if (on) { closeMenu(); pop?.close(); showUnlock(); hint('Касания отключены — снять: замок или «Назад»', 2200); } else { unlockBtn.classList.remove('show'); poke(); }
    window.anixartNative?.lockOrientation?.(on);
  }
  let fg = null;
  function currentHlsLevel() {
    if (!hls || !Array.isArray(hls.levels) || !hls.levels.length) return null;
    const li = hls.currentLevel >= 0 ? hls.currentLevel : (hls.loadLevel >= 0 ? hls.loadLevel : -1);
    return li >= 0 ? hls.levels[li] : null;
  }
  function syncVideoGeometry(resetInline = false) {
    const fitName = FITS[fit]?.[0] || 'contain';
    video.dataset.fit = fitName;
    if (resetInline || !video.videoWidth || !video.videoHeight) {
      clearVideoInlineGeometry(video);
    }
    video.style.objectFit = fitName;
    const dar = resolveDisplayAspect(video, currentHlsLevel());
    if (dar > 0 && isAnamorphic(video, dar) && stage.clientWidth > 0 && stage.clientHeight > 0) {
      const box = computeVideoBox({
        stageW: stage.clientWidth,
        stageH: stage.clientHeight,
        videoW: video.videoWidth,
        videoH: video.videoHeight,
        dar,
        fit: fitName,
        dpr: window.devicePixelRatio || 1,
      });
      if (box) {
        video.style.inset = 'auto';
        video.style.right = 'auto';
        video.style.bottom = 'auto';
        video.style.margin = '0';
        video.style.maxWidth = 'none';
        video.style.maxHeight = 'none';
        video.style.left = `${box.left.toFixed(2)}px`;
        video.style.top = `${box.top.toFixed(2)}px`;
        video.style.width = `${box.w.toFixed(2)}px`;
        video.style.height = `${box.h.toFixed(2)}px`;
        video.style.objectFit = 'fill';
      }
    } else if (!resetInline) {
      clearVideoInlineGeometry(video);
      video.style.objectFit = fitName;
    }
    sharpen?.relayout?.({ dar, fit: fitName });
    a4k?.relayout?.({ dar, fit: fitName });
    up?.relayout?.({ dar, fit: fitName });
    fg?.relayout?.({ dar, fit: fitName });
    if (typeof placeSplit === 'function') placeSplit();
  }
  function setFit(i, say) {
    fit = i;
    const fitName = FITS[i][0];
    video.dataset.fit = fitName;
    video.style.objectFit = fitName;
    syncVideoGeometry(true);
    const dar = resolveDisplayAspect(video, currentHlsLevel());
    sharpen?.redraw({ dar, fit: fitName });
    a4k?.redraw({ dar, fit: fitName });
    prefs.set('PLAYER_FIT', fitName);
    if (say) hint(FITS[i][1]);
  }
  const seekBar = h('div', { class: 'p-seek-bar' }, seek);
  const bottomChipsSlot = h('div', { class: 'p-bottom-chips', hidden: true });
  const playbackGroup = h('div', { class: 'p-ctrl-group p-playback' },
    prevBtn,
    rewBtn,
    playBtn,
    fwdBtn,
    nextBtn,
    opBtn);
  const ctrlGrow = h('div', { class: 'grow p-ctrl-grow' });
  const metaGroup = h('div', { class: 'p-ctrl-group p-meta' },
    timeEl,
    volume);
  const toolsGroup = h('div', { class: 'p-ctrl-group p-tools' },
    speedBtn,
    gearBtn,
    fitBtn,
    pipBtn,
    fsBtn);
  const ctrlRight = h('div', { class: 'p-ctrl-right' }, metaGroup, toolsGroup);
  const ctrlRow = h('div', { class: 'row p-ctrl-row' }, playbackGroup, ctrlGrow, ctrlRight);
  const controls = h('div', { class: 'player-controls' }, bottomChipsSlot, seekBar, ctrlRow);
  const bottomHud = h('div', { class: 'p-bottom-hud' }, skipRow, controls);
  // Тонкая постоянная полоса прогресса у нижнего края (когда HUD скрыт и включена в настройках)
  const miniProgFill = h('span', { class: 'p-mini-fill' });
  const miniProg = h('div', { class: 'p-mini-prog', hidden: true }, miniProgFill);

  // На паузе посреди экрана — «Продолжить» (классический ПК-режим pause-only, 100% совместим с тестами).
  const centerPlay = h('button', { class: 'p-center', title: 'Продолжить (пробел)', 'aria-label': 'Продолжить', tabindex: '-1',
    onclick: (e) => { e.stopPropagation(); if (video.paused) togglePlay(); }, onpointerdown: (e) => e.stopPropagation() }, icon('ic_player_play'));

  // Центральный сенсорный блок управления (Мобильный комфорт / YouTube / Pro / Свой):
  // крупные кнопки под палец с мгновенным откликом; клики по ним не проваливаются к жестам экрана
  const stopBubble = (e) => e.stopPropagation();
  const cPlayIcon = playPauseIcon(true);
  const cRewLbl = h('span', { class: 'p-ch-sub' }, `−${getSeekStep()}`);
  const cFwdLbl = h('span', { class: 'p-ch-sub' }, `+${getSeekStep()}`);
  const cPrevBtn = h('button', { class: 'p-ch-btn p-ch-ep p-ch-prev', title: 'Предыдущая серия', 'aria-label': 'Предыдущая серия',
    onpointerdown: stopBubble, onclick: (e) => { e.stopPropagation(); switchEpisode(-1); poke(); } }, icon('ic_player_previous'));
  const cRewBtn = h('button', { class: 'p-ch-btn p-ch-step p-ch-rew', title: 'Назад', 'aria-label': 'Перемотать назад',
    onpointerdown: stopBubble, onclick: (e) => { e.stopPropagation(); const st = getSeekStep(); seekBy(-st); showSeek('left', st); poke(); } }, icon('ic_player_rewind_10'), cRewLbl);
  const cPlayBtn = h('button', { class: 'p-ch-btn p-ch-main', title: 'Пауза / воспроизведение', 'aria-label': 'Пауза / воспроизведение',
    onpointerdown: stopBubble, onclick: (e) => { e.stopPropagation(); togglePlay(); } }, cPlayIcon);
  const cFwdBtn = h('button', { class: 'p-ch-btn p-ch-step p-ch-fwd', title: 'Вперёд', 'aria-label': 'Перемотать вперёд',
    onpointerdown: stopBubble, onclick: (e) => { e.stopPropagation(); const st = getSeekStep(); seekBy(st); showSeek('right', st); poke(); } }, icon('ic_player_forward_10'), cFwdLbl);
  const cNextBtn = h('button', { class: 'p-ch-btn p-ch-ep p-ch-next', title: 'Следующая серия', 'aria-label': 'Следующая серия',
    onpointerdown: stopBubble, onclick: (e) => { e.stopPropagation(); switchEpisode(1); poke(); } }, icon('ic_player_next'));
  const centerHud = h('div', { class: 'p-center-hud', hidden: true }, cPrevBtn, cRewBtn, cPlayBtn, cFwdBtn, cNextBtn);
  paintKeyHints();
  const epSwitchInd = h('div', { class: 'ep-switch-ind', 'aria-hidden': 'true' });
  const stage = h('div', { class: 'player-stage' }, video, msg, centerPlay, centerHud, epSwitchInd, hintEl);
  // Телефон: «Улучшение» — резкость (Чётче / Сильнее) или нейросеть Anime4K (anime4k-gl.js), если телефон её тянет
  // (phone-check.js). На источнике, за которым нейросеть не успевает (или пока размер кадра неизвестен), — резкость
  const sharpen = has.sharpen ? createSharpen(video, { onFail: () => toast('Улучшение картинки недоступно на этом устройстве') }) : null;
  // нейросеть: цепочка Anime4K (anime4k-gl.js CHAINS) — лучшая, что телефон успевает на разрешении серии (phone-check.js);
  // a4kFrom — облегчение во время просмотра: телефон перестал успевать (нагрелся) — цепочка полегче, ни одной — резкость
  let a4k = null; let a4kChain = null; let a4kBroken = false; let a4kFrom = 0;
  if (sharpen) video.after(sharpen.canvas);
  function applyEnhance() {
    if (!sharpen) return;
    const m = prefs.get('PLAYER_SHARPEN') || 'off';
    const chain = m === 'neural' && !a4kBroken && neuralOk() ? pickChain(video.videoWidth, video.videoHeight, Math.max(a4kFrom, capFor(video.videoWidth, video.videoHeight))) : null;
    if (chain !== a4kChain) {
      a4k?.dispose(); a4kChain = chain;
      a4k = chain ? createAnime4K(video, { chain: CHAINS[chain], onFail: () => { a4kBroken = true; applyEnhance(); } }) : null;
      if (a4k) sharpen.canvas.after(a4k.canvas);
      if (m === 'neural') window.__anixLog?.(`anime4k: цепочка ${chain || 'нет — резкость'} для ${video.videoWidth}x${video.videoHeight}`);
    }
    a4k?.setOn(!!chain);
    sharpen.setMode(chain ? 'off' : m === 'neural' ? 'soft' : m);
  }
  // следим, успевает ли: доля кадров видео, показанных мимо нейросети, за 3 с; дважды подряд больше 15% — легче
  let a4kStrikes = 0; let a4kSeen = { frames: 0, missed: 0 };
  const a4kWatch = setInterval(() => {
    if (!a4k || video.paused || !a4k.active()) { a4kSeen = a4k ? a4k.stats() : { frames: 0, missed: 0 }; return; }
    const st = a4k.stats(); const fr = st.frames - a4kSeen.frames; const ms = st.missed - a4kSeen.missed; a4kSeen = st;
    if (fr < 20) return;
    a4kStrikes = ms / (fr + ms) > 0.15 ? a4kStrikes + 1 : 0;
    if (a4kStrikes < 2) return;
    a4kStrikes = 0; a4kFrom = lighterFrom(video.videoWidth, video.videoHeight, a4kChain);
    window.__anixLog?.(`anime4k: не успевает (${ms} из ${fr + ms} кадров мимо) — легче`);
    applyEnhance(); a4kSeen = a4k ? a4k.stats() : { frames: 0, missed: 0 };
  }, 3000);
  applyEnhance();
  if (sharpen) video.addEventListener('loadedmetadata', () => { a4kFrom = 0; applyEnhance(); }); // новая серия — снова лучшая
  const ov = h('div', { class: 'player-overlay', tabindex: '-1' }, top, stage, bottomHud, miniProg, unlockBtn);
  let fitWideNeed = 0;
  let fitTightNeed = 0;
  let fitRaf = 0;
  const outerW = (el) => {
    if (!el || el.hidden) return 0;
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return 0;
    return Math.ceil(el.getBoundingClientRect().width + (parseFloat(cs.marginLeft) || 0) + (parseFloat(cs.marginRight) || 0));
  };
  const syncCtrlFit = () => {
    if (ov.classList.contains('mini')) return;
    const cw = Math.floor(ctrlRow.clientWidth || 0);
    if (cw <= 0) return;
    const mode = uiCfg.bottomLayout;
    const curFit = ov.dataset.pFit || 'normal';
    const isInline = uiCfg.seekPos === 'inline';
    const leftW = outerW(playbackGroup);
    const metaW = outerW(metaGroup);
    const toolsW = outerW(toolsGroup);
    const rightSum = metaW + toolsW + (metaW > 0 && toolsW > 0 ? 8 : 0);
    const rightW = curFit === 'wrapped' ? rightSum : Math.max(outerW(ctrlRight), rightSum);
    const inlineMin = isInline ? 128 : 0;
    const gapReserve = leftW > 0 && rightW > 0 ? 14 : 4;
    const curNeed = leftW + rightW + inlineMin + gapReserve;

    if (mode === 'mobile' || mode === 'centered') {
      const mobileNeed = leftW + rightW + (leftW > 0 && rightW > 0 ? 10 : 0);
      if (curFit !== 'wrapped' && mobileNeed > cw + 1) {
        fitWideNeed = mobileNeed;
        ov.dataset.pFit = 'wrapped';
      } else if (curFit === 'wrapped' && cw >= (fitWideNeed || mobileNeed) + 16) {
        ov.dataset.pFit = 'normal';
      }
      return;
    }

    if (curFit === 'normal') {
      if (curNeed > cw + 1) {
        fitWideNeed = curNeed;
        ov.dataset.pFit = 'tight';
        // Проверим на следующем кадре, поместится ли tight-вариант или нужен перенос на 2 строки
        if (!fitRaf) fitRaf = requestAnimationFrame(() => { fitRaf = 0; syncCtrlH(); });
      }
    } else if (curFit === 'tight') {
      if (curNeed > cw + 1) {
        fitTightNeed = curNeed;
        ov.dataset.pFit = 'wrapped';
      } else if (fitWideNeed > 0 && cw >= fitWideNeed + 18) {
        ov.dataset.pFit = 'normal';
      }
    } else if (curFit === 'wrapped') {
      const backToTight = fitTightNeed || curNeed;
      if (cw >= backToTight + 18) {
        ov.dataset.pFit = 'tight';
        if (!fitRaf) fitRaf = requestAnimationFrame(() => { fitRaf = 0; syncCtrlH(); });
      }
    }
  };
  const syncCtrlH = () => {
    syncCtrlFit();
    const hPx = Math.round(controls.offsetHeight || 0);
    if (hPx > 0) {
      const nextH = `${hPx}px`;
      if (ov.style.getPropertyValue('--p-ctrl-h') !== nextH) ov.style.setProperty('--p-ctrl-h', nextH);
    }
  };
  const onCtrlResize = () => {
    if (fitRaf) return;
    fitRaf = requestAnimationFrame(() => {
      fitRaf = 0;
      if (ov.isConnected) syncCtrlH();
    });
  };
  const ctrlRo = typeof ResizeObserver === 'function' ? new ResizeObserver(onCtrlResize) : null;
  ctrlRo?.observe(controls);
  ctrlRo?.observe(ov);

  // --- Улучшение картинки (апскейл нейросетью, upscale/index.js) и шторка сравнения ---
  const splitKnob = h('div', { class: 'knob' }, icon('ic_compare', 'sm'));
  const splitLblL = h('span', { class: 'lbl l' }, 'Оригинал');
  const splitLblR = h('span', { class: 'lbl r' }, 'Улучшено');
  const splitEl = h('div', { class: 'up-split', hidden: true },
    h('div', { class: 'line' }), splitKnob, splitLblL, splitLblR);
  stage.append(splitEl);
  let up = null;
  let upCanvas = null;
  let upLogged = '';
  let splitVal = 0;
  function applySplitClip(v) {
    const clip = v > 0 ? `inset(0 0 0 ${(v * 100).toFixed(4)}%)` : '';
    if (upCanvas && upCanvas.style.clipPath !== clip) {
      upCanvas.style.clipPath = clip;
      upCanvas.style.webkitClipPath = clip;
    }
    if (fg?.canvas?.style && fg.canvas.style.clipPath !== clip) {
      fg.canvas.style.clipPath = clip;
      fg.canvas.style.webkitClipPath = clip;
    }
  }
  function syncSplit(v = splitVal) {
    // Шторка «Сравнить с оригиналом» относится только к улучшению картинки (апскейлу).
    // Левую часть холстов апскейла и генератора кадров обрезаем через clip-path: слева всегда виден
    // настоящий нативный <video> (точно такой же, как при выключенном апскейлере), а справа —
    // полный улучшенный кадр без искажений на шве и с мгновенным откликом даже на паузе.
    if (!up || up.mode === 'off') {
      splitVal = 0;
      if (up?.split) up.setSplit(0);
      fg?.setSplit?.(0);
      applySplitClip(0);
      placeSplit();
      return;
    }
    splitVal = v;
    if (up.split) up.setSplit(0);
    fg?.setSplit?.(0);
    placeSplit();
  }
  up = createUpscale({
    video, stage,
    onChange: () => { syncSplit(splitVal); refreshMenu(); if (window.__anixLog && up && up.status.text !== upLogged) { upLogged = up.status.text; window.__anixLog(`upscale: ${up.mode} · ${up.status.state} · ${upLogged || '—'}`); } },
    onNotice: (text) => { toast(text); window.__anixLog?.(`upscale: ${text}`); },
    onBenchPrompt: () => askBenchWhenFree(),
    onFrameDrawn: (cv, mt) => { if (fg && fg.mode !== 'off') fg.pushFrame(cv, mt); },
  });
  upCanvas = stage.querySelector('.up-canvas');
  fg = has.framegen ? createFrameGen({
    video, stage,
    getSource: () => up.activeCanvas || (a4k?.active?.() ? a4k.canvas : null) || (sharpen && (prefs.get('PLAYER_SHARPEN') || 'off') !== 'off' && !sharpen.canvas.hidden ? sharpen.canvas : null) || video,
    isExternalDriven: () => !!up.activeCanvas,
    onChange: () => { syncSplit(splitVal); refreshMenu(); },
    onNotice: (text) => { toast(text); window.__anixLog?.(`framegen: ${text}`); },
  }) : {
    canvas: { hidden: true },
    mode: 'off',
    smoothness: 'balanced',
    status: { state: 'off', text: '' },
    setMode() {},
    setSmoothness() {},
    setSplit() {},
    setHoldOriginal() {},
    pushFrame() {},
    relayout() {},
    destroy() {},
  };
  if (MOBILE || fit !== 0) setFit(fit);
  ov.upscale = up; // для тестов и отладки
  ov.framegen = fg;
  ov.sharpen = sharpen; Object.defineProperty(ov, 'anime4k', { get: () => a4k }); Object.defineProperty(ov, 'anime4kChain', { get: () => a4kChain }); // для тестов
  // Улучшение звука (audio.js): три переключателя в шестерёнке, общие для всех серий. Громкость и mute — через него:
  // пока звучит обработка, <video> заглушён, а громкость задаёт Web Audio
  const fx = createAudioFx({ video, onError: () => toast('Улучшение звука недоступно на этом устройстве'), onVolume: () => paintVolume() });
  ov.audioFx = fx;
  const rp = playerPresence({ release, video, dub }); // статус «Смотрит …» в Discord

  // Совместный просмотр (party/room.js): в комнате плеер слушается общего состояния — пауза, перемотка, серия,
  // озвучка и скорость уходят всем; «Продолжить?» не спрашивается, удержание ×2 выключено
  const sourceIdOf = (ep) => ep.sourceId ?? ep.source?.id;
  const contentOf = (ep) => {
    if (partyContent && partyContent.releaseId === release.id && partyContent.position === ep.position) {
      return {
        ...partyContent,
        title: release.title_ru || release.title_original || partyContent.title || '',
        image: release.image || partyContent.image || '',
        epName: ep.name || partyContent.epName || `${ep.position} серия`,
      };
    }
    return {
      releaseId: release.id, typeId, sourceId: sourceIdOf(ep), sourceName: ep.source?.name || '', position: ep.position, sort,
      title: release.title_ru || release.title_original || '', image: release.image || '', dub: dub || '', epName: ep.name || `${ep.position} серия`,
    };
  };
  // серия комнаты в той же озвучке и источнике — переключаем здесь; другая — откроет/заменит плеер (false)
  const loadPosition = (c) => {
    if (c.releaseId !== release.id || c.typeId !== typeId || c.sourceId !== sourceIdOf(episodes[idx] || {})) return false;
    const i = episodes.findIndex((e) => e.position === c.position);
    if (i < 0) return false;
    partyContent = null;
    load(i);
    return true;
  };
  function partyBind() {
    if (!party.room || !typeId) return;
    pc = bindPlayer({ video, content: () => (cur ? contentOf(cur.ep) : null), isLoading: () => loading, loadPosition, close: () => close(), minimize: () => setMini(true),
      inPip, nearPip: () => inPip() || Date.now() - pipLeftAt < 600 });
    if (pc && cur && !loading) playerEpisode(contentOf(cur.ep), { pos: video.currentTime, paused: video.paused });
  }
  const offParty = party.on((type) => { if (type === 'joined') partyBind(); else if (type === 'left') pc = null; paintPChips(); paintSpeedBtn(); });
  const partyBtn = partyPlayerButton(ov, { canWatch: !!typeId });
  const miniBtn = h('button', { class: 'icon-btn p-btn-mini', title: 'Свернуть — видео продолжит идти, а вы сможете листать каталог', onclick: () => setMini(true) }, icon('ic_player_mini'));
  // Лёгкий индикатор сети и качества кэша (обновляется на существующих событиях, без лишних таймеров)
  const netDot = h('span', { class: 'dot', 'aria-hidden': 'true' });
  const netLbl = h('span', { class: 'lbl' }, 'OK');
  const netInd = h('div', { class: 'p-net-ind', 'data-state': 'good', role: 'status', 'aria-label': 'Сеть и кэш' }, netDot, netLbl);
  let netOffline = navigator.onLine === false;
  let netSwOffline = false;
  let netFragErrs = 0;
  let netLastMbps = 0;
  let netLastPaintAt = 0;
  let netLastStatsAt = 0;
  let netSwStats = null;
  let netStalled = false;
  const paintNetInd = (force = false) => {
    const now = Date.now();
    if (!force && now - netLastPaintAt < 1100) return;
    netLastPaintAt = now;
    if (!window.anixartNative && now - netLastStatsAt > 10000 && navigator.serviceWorker?.controller) {
      netLastStatsAt = now;
      import('./sw-register.js').then((m) => m.getSwCacheStats(900)).then((st) => {
        if (st && ov.isConnected) { netSwStats = st; paintNetInd(true); }
      }).catch(() => {});
    }
    const c = video.currentTime || 0;
    let bufEnd = c;
    try {
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= c + 1.5) bufEnd = Math.max(bufEnd, video.buffered.end(i));
      }
    } catch { /* ignore */ }
    const bufAhead = Math.max(0, Math.round(bufEnd - c));
    const conn = navigator.connection;
    const eff = conn?.effectiveType ? String(conn.effectiveType).toUpperCase() : '';
    const offline = navigator.onLine === false || netOffline || netSwOffline;
    const initialLoading = !netStalled && netFragErrs === 0 && video.readyState < 2 && bufAhead === 0;
    let state = 'good';
    let shortTxt = bufAhead > 0 ? `${bufAhead} с` : (eff || 'OK');
    if (offline) {
      state = 'offline';
      shortTxt = 'Офлайн';
    } else if (initialLoading) {
      state = 'fair';
      shortTxt = 'Буфер';
    } else if (netStalled || netFragErrs >= 2 || (bufAhead < 3 && video.readyState < 3)) {
      state = 'poor';
      shortTxt = bufAhead > 0 ? `${bufAhead} с` : 'Слабо';
    } else if (bufAhead < 10 || netFragErrs === 1 || eff === '3G' || eff === '2G' || eff === 'SLOW-2G') {
      state = 'fair';
    }
    netInd.dataset.state = state;
    netLbl.textContent = shortTxt;
    const parts = [
      offline ? 'Нет подключения к сети' : (initialLoading ? 'Загрузка потока…' : state === 'poor' ? 'Слабый сигнал / буферизация' : state === 'fair' ? 'Умеренная скорость сети' : 'Хорошее соединение'),
      `Буфер: +${bufAhead} с`,
    ];
    if (eff) parts.push(`Сеть: ${eff}`);
    if (netLastMbps > 0) parts.push(`Поток: ${netLastMbps.toFixed(1)} Мбит/с`);
    const segsCached = netSwStats?.entries?.hlsSegments || 0;
    const segsHits = netSwStats?.hlsHits || 0;
    if (segsCached > 0 || segsHits > 0) parts.push(`Кэш HLS: ${segsCached} сегм. (${segsHits} из кэша)`);
    netInd.title = parts.join(' · ');
  };
  const onNetOnline = () => { netOffline = false; netSwOffline = false; netFragErrs = 0; paintNetInd(true); };
  const onNetOffline = () => { netOffline = true; paintNetInd(true); };
  const onSwNetStatus = (ev) => { netSwOffline = !!ev?.detail?.offline; paintNetInd(true); };
  window.addEventListener('online', onNetOnline);
  window.addEventListener('offline', onNetOffline);
  window.addEventListener('sw-net-status', onSwNetStatus);
  paintNetInd(true);
  topRight.append(netInd, lockBtn, miniBtn, partyBtn);

  // --- Мини-плеер: свернуть в угол и листать каталог, пока серия идёт (и комната синхронизируется) ---
  const miniPlayIcon = playPauseIcon(true);
  const miniPlay = h('button', { class: 'icon-btn', title: 'Пауза' }, miniPlayIcon);
  const miniTitle = h('span', { class: 'mini-ttl' });
  const miniBar = h('div', { class: 'mini-bar', onclick: (e) => e.stopPropagation() },
    miniPlay, miniTitle,
    h('button', { class: 'icon-btn', title: 'Развернуть', onclick: () => setMini(false) }, icon('ic_player_fill')),
    h('button', { class: 'icon-btn', title: 'Закрыть', onclick: () => close() }, icon('ic_close')));
  miniPlay.onclick = () => togglePlay();
  ov.append(miniBar);
  const isMini = () => ov.classList.contains('mini');
  function setMini(on) {
    if (!on && inPip()) exitPip('full'); // «Развернуть» (комната, другое аниме) — плеер обратно в приложение
    if (on === isMini()) return;
    if (on) { closeMenu(); pop?.close(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); }
    ov.classList.toggle('mini', on);
    document.documentElement.classList.toggle('player-full', !on);
    syncVideoGeometry(true);
    up.relayout(); // слой апскейла — сразу по новому размеру, без мелькания в старом месте
    fg.relayout();
    miniTitle.textContent = `${ttlB.textContent} · ${ttlS.textContent}`;
    placeSplit(); // и «Продолжить» посреди экрана (paintCenter): в мини-плеере её нет
    if (!on) ov.focus();
    poke();
  }
  ov.mini = setMini; // для тестов

  // --- Применение пользовательской конфигурации интерфейса плеера (player-ui.js) ---
  function applyPlayerUi(next = getPlayerUi()) {
    uiCfg = next;
    const b = uiCfg.buttons || {};
    ov.dataset.pPreset = uiCfg.preset;
    ov.dataset.pCenter = uiCfg.centerMode;
    ov.dataset.pBottom = uiCfg.bottomLayout;
    ov.dataset.pTop = uiCfg.topStyle;
    ov.dataset.pChips = uiCfg.chipsPos;
    ov.dataset.pSeekPos = uiCfg.seekPos;
    ov.dataset.pSeekH = uiCfg.seekHeight;
    ov.dataset.pDim = uiCfg.dimLevel;
    ov.style.setProperty('--p-scale', String((uiCfg.scale || 100) / 100));

    // Положение переключателей озвучки/серии/плеера
    if (uiCfg.chipsPos === 'bottom') {
      bottomChipsSlot.hidden = false;
      if (pchips.parentNode !== bottomChipsSlot) bottomChipsSlot.append(pchips);
      pchips.hidden = false;
    } else if (uiCfg.chipsPos === 'menu') {
      bottomChipsSlot.hidden = true;
      pchips.hidden = true;
      if (pchips.parentNode !== top) top.insertBefore(pchips, topRight);
    } else {
      bottomChipsSlot.hidden = true;
      pchips.hidden = false;
      if (pchips.parentNode !== top) top.insertBefore(pchips, topRight);
    }

    // Положение шкалы перемотки (над кнопками / у нижнего края / в одну строку)
    if (uiCfg.seekPos === 'inline') {
      if (seekBar.parentNode !== ctrlRow) ctrlRow.insertBefore(seekBar, ctrlGrow);
    } else if (seekBar.parentNode !== controls) {
      controls.insertBefore(seekBar, ctrlRow);
    }

    // Индивидуальная видимость кнопок (на мобильном нижняя левая капсула [⏮ ↺10 ▶ ↻10 ⏭] остаётся видимой)
    const hideMinimalExtras = uiCfg.bottomLayout === 'minimal';
    prevBtn.hidden = !b.prevNext || hideMinimalExtras;
    nextBtn.hidden = !b.prevNext || hideMinimalExtras;
    rewBtn.hidden = !b.seekStep || hideMinimalExtras;
    fwdBtn.hidden = !b.seekStep || hideMinimalExtras;
    playBtn.hidden = false;
    speedBtn.hidden = !b.speedBtn || hideMinimalExtras;
    volume.hidden = !b.volume || hideMinimalExtras;
    lockBtn.hidden = !b.lock;
    fitBtn.hidden = !b.fit || hideMinimalExtras;
    if (pipBtn) pipBtn.hidden = !b.pip || hideMinimalExtras;
    miniBtn.hidden = !b.mini;
    fsBtn.hidden = !b.fullscreen;
    partyBtn.hidden = !b.party;
    miniProg.hidden = !uiCfg.miniProgress;
    // Центральный блок управления (в зависимости от режима)
    const cm = uiCfg.centerMode;
    const useCluster = cm === 'play' || cm === 'transport' || cm === 'seek' || cm === 'full';
    cPrevBtn.hidden = !(cm === 'transport' || cm === 'full') || !b.prevNext;
    cNextBtn.hidden = !(cm === 'transport' || cm === 'full') || !b.prevNext;
    cRewBtn.hidden = !(cm === 'seek' || cm === 'full');
    cFwdBtn.hidden = !(cm === 'seek' || cm === 'full');
    centerHud.hidden = !useCluster;
    fitWideNeed = 0;
    fitTightNeed = 0;
    ov.dataset.pFit = 'normal';
    paintCenter();
    buildSegments();
    syncCtrlH();
    if (!fitRaf) fitRaf = requestAnimationFrame(() => { fitRaf = 0; syncCtrlH(); });
    refreshMenu();
  }
  speedBtn.onclick = (e) => {
    e.stopPropagation();
    if (!menu) {
      menu = h('div', { class: 'player-menu', onclick: (ev) => ev.stopPropagation() });
      gearBtn.classList.add('on');
      ov.append(menu);
    }
    menuPage('Скорость', SPEEDS.map((s, i) => h('button', {
      class: `pm-row pm-opt ${Math.abs((pc ? video.playbackRate : desiredRate) - s) < 0.001 ? 'on' : ''}`,
      onclick: () => { applySpeed(s, i); closeMenu(); },
    }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, speedName(s)))));
    poke();
  };
  // --- Переключатели сверху: озвучка (продолжает с того же места), серия (сетка номеров), плеер ---
  // В комнате совместного просмотра озвучку и серию меняет тот, кто может управлять (у всех сразу); остальные
  // предлагают серию в очередь «Дальше», а озвучку не меняют. Плеер в комнате — только встроенный (синхронизируется он)
  let pop = null; // открытое меню переключателя
  const pchip = (cls, lead, label, title, onclick, disabled) => h('button', {
    class: `p-chip ${cls}`, title, 'aria-haspopup': 'menu', 'aria-expanded': 'false', disabled: !!disabled,
    onclick: (e) => { e.stopPropagation(); onclick(e.currentTarget); },
  }, lead, h('span', { class: 'lbl' }, label), icon('ic_arrow_drop_down', 'sm'));
  const openPop = (anchor, content, o = {}) => {
    pop = popover(anchor, content, { host: ov, ...o, onClose: () => { pop = null; poke(); } });
    poke();
  };
  let typeIcon = null; // логотип озвучки: из данных серии, иначе — из списка озвучек (подгружается в фоне)
  let iconFor = null; // для какой озвучки логотип уже искали
  function ensureTypeIcon() {
    if (!typeId || iconFor === typeId) return;
    iconFor = typeId;
    const t0 = cur?.ep.source?.type;
    if (t0 && typeof t0 === 'object' && t0.icon) { typeIcon = t0.icon; return; }
    const want = typeId;
    import('./screens/episodes.js').then((m) => m.typesOf(release.id)).then((types) => {
      const ty = types.find((x) => x.id === want);
      if (ty?.icon && typeId === want) { typeIcon = ty.icon; paintPChips(); }
    }).catch(() => {});
  }
  function paintPChips() {
    if (!typeId || !cur) { pchips.replaceChildren(); return; }
    const control = !pc || canControl();
    const logo = typeIcon ? h('img', { class: 'p-logo', src: typeIcon, alt: '' }) : null;
    pchips.replaceChildren(
      pchip('p-dub', [icon('ic_voice', 'sm'), logo].filter(Boolean), dub || 'Озвучка', control ? 'Озвучка — серия продолжится с того же места' : 'В комнате озвучку меняет хост', openDubMenu, !control),
      pchip('p-eps', icon('ic_episodes', 'sm'), `${cur.ep.position} серия`, control ? 'Серии' : 'Серии — выбранная уйдёт в очередь «Дальше»', openEpsMenu),
      pchip('p-player', icon('ic_play_circle', 'sm'), 'Встроенный', pc ? 'В комнате — только встроенный плеер: синхронизируется он' : 'Плеер', openPlayerMenu, !!pc));
  }
  async function openDubMenu(anchor) {
    const m = await import('./screens/episodes.js');
    let types;
    try { types = await m.typesOf(release.id); } catch { toast('Не удалось загрузить озвучки'); return; }
    const cur0 = types.find((ty) => ty.id === typeId);
    if (cur0?.icon && typeIcon !== cur0.icon) { typeIcon = cur0.icon; paintPChips(); anchor = pchips.querySelector('.p-dub'); }
    openPop(anchor, [h('div', { class: 'pop-note' }, 'Серия продолжится с того же места'),
      ...types.map((ty) => h('button', {
        class: `pop-item ${ty.id === typeId ? 'on' : ''}`, role: 'menuitemradio', 'aria-checked': String(ty.id === typeId),
        onclick: () => { pop?.close(); if (ty.id !== typeId) switchDub(ty, m); },
      }, m.typeLogo(ty), h('span', { class: 'grow' }, h('span', { class: 'pop-title' }, ty.name), h('span', { class: 'pop-sub' }, m.typeMeta(ty))), m.checkMark(ty.id === typeId)))],
    { cls: 'pop-dub' });
  }
  // другая озвучка — та же серия с того же места (в комнате — у всех, с сохранением паузы и точной секунды)
  async function switchDub(ty, m) {
    if (pc && !canControl()) { toast('В комнате озвучку меняет хост'); return; }
    const pos = cur.ep.position;
    const wasPaused = video.paused;
    const at = Math.round((video.currentTime || 0) * 1000);
    showMsg('', true);
    let r;
    try { r = await m.episodesOfType(release, ty, sort); } catch { r = null; }
    const i = r ? r.episodes.findIndex((e) => e.position === pos) : -1;
    if (i < 0) { showMsg(''); toast(r ? `В озвучке ${ty.name} нет ${pos} серии` : 'Не удалось загрузить серии'); return; }
    savePosition();
    abortSkipRequests(true);
    if (cur?.ep && cur?.res?.skip) {
      rememberDubSkip(cur.ep, cur.res.skip, Number.isFinite(video.duration) ? video.duration : 0);
    }
    partyContent = null;
    episodes = r.episodes; typeId = ty.id; dub = ty.name; typeIcon = ty.icon || null; iconFor = ty.id;
    rp.setRelease(release, dub);
    db.setChoice(release.id, { typeId: ty.id, sourceId: r.source.id, typeName: ty.name, sourceName: r.source.name, typeIcon: ty.icon });
    toast(`${ty.name}${at > 5000 ? ` — продолжаем с ${fmt(at / 1000)}` : ''}`);
    dubSwitchState = pc ? { at, wasPaused } : null;
    load(i, null, at);
  }
  // сетка номеров серий: просмотренные — зелёные, текущая — с обводкой
  function openEpsMenu(anchor) {
    const control = !pc || canControl();
    const watched = db.watchedOfRelease(release.id);
    const grid = h('div', { class: 'p-eps-grid' }, episodes.map((ep, i) => h('button', {
      class: `p-ep ${i === idx ? 'cur' : watched.has(ep.position) ? 'w' : ''}`,
      title: `${ep.name || `${ep.position} серия`}${watched.has(ep.position) ? ' · просмотрена' : ''}`,
      onclick: () => {
        pop?.close();
        if (i === idx) return;
        if (control) { epSwitchDir = i > idx ? 1 : -1; goEpisode(i); return; }
        const c = contentOf(ep); queueAdd(c); partyInfo(`Добавлено в очередь «Дальше»: ${c.title} · ${c.epName}`);
      },
    }, String(ep.position))));
    openPop(anchor, [
      h('div', { class: 'p-eps-head' }, h('b', null, 'Серии'), h('span', null, [dub, cur.ep.source?.name].filter(Boolean).join(' • '))),
      grid,
      h('div', { class: 'p-eps-legend' }, h('span', null, h('i', { class: 'w' }), 'просмотрена'), h('span', null, h('i', { class: 'cur' }), 'сейчас'),
        control ? null : h('span', null, 'выбранная уйдёт в очередь «Дальше»')),
    ], { cls: 'pop-eps' });
    pop?.el.querySelector('.p-ep.cur')?.scrollIntoView({ block: 'nearest' });
  }
  async function openPlayerMenu(anchor) {
    const m = await import('./screens/episodes.js');
    const source = cur.ep.source && typeof cur.ep.source === 'object' ? cur.ep.source : null;
    openPop(anchor, m.playerMenuItems(source, (id) => {
      pop?.close();
      if (id === 2) return;
      // веб-плеер и сторонний — серия открывается там, встроенный закрывается
      const ep = cur.ep; const res = cur.res; const quality = cur.quality; const start = video.currentTime;
      video.pause(); close();
      if (id === 1) openWebPlayer(ep, release, dub); else openThirdParty(ep, release, res, { quality, start });
    }), { cls: 'pop-player' });
  }

  // шторка стоит над картинкой: левее — исходный кадр, правее — улучшенный (только для апскейла)
  function splitCanvas() {
    if (!up || up.mode === 'off') return null;
    if (fg?.canvas && !fg.canvas.hidden) return fg.canvas;
    return upCanvas && !upCanvas.hidden ? upCanvas : null;
  }
  function placeSplit() {
    const cv = splitCanvas();
    const activeSplit = up && up.mode !== 'off' && !ov.classList.contains('mini') ? splitVal : 0;
    const on = activeSplit > 0 && !!cv;
    applySplitClip(on ? activeSplit : 0);
    splitEl.hidden = !on;
    paintCenter();
    if (!on) return;
    const sr = stage.getBoundingClientRect(); const cr = cv.getBoundingClientRect();
    const z = cssZoom(stage) || 1;
    Object.assign(splitEl.style, {
      left: `${(cr.left - sr.left + activeSplit * cr.width) / z}px`,
      top: `${(cr.top - sr.top) / z}px`,
      height: `${cr.height / z}px`,
    });
    const rightTag = up.activeModelName ? `Улучшено · ${shortName(up.activeModelName)}` : 'Улучшено';
    if (splitLblR.textContent !== rightTag) splitLblR.textContent = rightTag;
    splitLblL.style.visibility = activeSplit < 0.12 ? 'hidden' : '';
    splitLblR.style.visibility = activeSplit > 0.88 ? 'hidden' : '';
  }
  let splitRaf = 0;
  const onSplitResize = () => {
    if (splitRaf) return;
    splitRaf = requestAnimationFrame(() => {
      splitRaf = 0;
      if (ov.isConnected) { syncVideoGeometry(false); placeSplit(); }
    });
  };
  const splitRo = new ResizeObserver(onSplitResize);
  splitRo.observe(stage);
  splitEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation(); splitEl.setPointerCapture(e.pointerId); splitEl.classList.add('drag');
    const move = (ev) => {
      const cv = splitCanvas();
      if (!cv) return;
      const cr = cv.getBoundingClientRect();
      if (!(cr.width > 0)) return;
      const v = Math.min(0.98, Math.max(0.02, (ev.clientX - cr.left) / cr.width));
      syncSplit(v);
    };
    const end = () => { splitEl.classList.remove('drag'); splitEl.removeEventListener('pointermove', move); splitEl.removeEventListener('pointerup', end); splitEl.removeEventListener('pointercancel', end); };
    splitEl.addEventListener('pointermove', move); splitEl.addEventListener('pointerup', end); splitEl.addEventListener('pointercancel', end);
  });
  splitEl.addEventListener('click', (e) => e.stopPropagation());
  window.addEventListener('resize', placeSplit);

  function showMsg(text, spinner = false) {
    const wasSpinnerOnly = msgHasSpinner && !msgHasText;
    msgHasText = !!text;
    msgHasSpinner = !!spinner;
    msg.replaceChildren(...[spinner ? h('div', { class: 'spinner' }) : null, text ? h('div', { style: { marginTop: '12px', whiteSpace: 'pre-line' } }, text) : null].filter(Boolean));
    msg.style.display = text || spinner ? 'grid' : 'none';
    msg.style.pointerEvents = text ? 'auto' : 'none';
    msg.classList.toggle('is-spinner-only', !!spinner && !text);
    if (text) exitPip('full'); // ошибку в окне PiP не показать — плеер обратно в приложение
    // Буферизация: пока идёт загрузка/ожидание потока, кнопки плеера не прячутся в idle — иначе в середине
    // остаётся один спиннер, а ±10 с/пауза и нижние кнопки пропадают (возвращаем их сразу, как только началась загрузка)
    const spinnerOnly = msgHasSpinner && !msgHasText;
    if (spinnerOnly) { ov.classList.remove('idle'); poke(); }
    else if (wasSpinnerOnly) poke();
    paintCenter();
  }
  // «Продолжить» (pause-only) и центральный сенсорный блок управления (play/transport/seek/full)
  function paintCenter() {
    const blockedDesktop = msgHasText || msgHasSpinner || ov.classList.contains('mini') || inPip() || !splitEl.hidden || locked;
    const blockedCluster = msgHasText || ov.classList.contains('mini') || inPip() || !splitEl.hidden || locked;
    const cm = uiCfg.centerMode;
    const onPauseBtn = cm === 'pause-only' && video.paused && !video.ended && video.readyState >= 2 && !blockedDesktop;
    centerPlay.classList.toggle('show', onPauseBtn);
    const useCluster = cm === 'play' || cm === 'transport' || cm === 'seek' || cm === 'full';
    centerHud.classList.toggle('blocked', !useCluster || blockedCluster);
    centerHud.classList.toggle('is-buffering', useCluster && !blockedCluster && msgHasSpinner && !msgHasText);
  }

  // Серию начали заново («⏭», «Смотреть N серию», «Начать с начала»): прежняя позиция больше не верна. Позиция
  // сохраняется только после 5 с — закрыли раньше, и «Продолжить» звала бы на старое место
  function restartPosition(ep) {
    if (db.getEpisode(ep.releaseId, ep.sourceId, ep.position)?.playbackPosition) db.putEpisode(ep.releaseId, ep.sourceId, ep.position, { playbackPosition: 0 });
  }
  // Пока серия грузится, у <video> ещё время и длительность прежней серии (мини-плеер, «⏭», следующая серия) —
  // закрыли до загрузки, и они записались бы новой. Пометку «досмотрена» («⏭») не трогаем: её снимает запуск серии
  let lastTouchedAt = 0;
  function savePosition(force = false) {
    if (!cur || !video.duration || loading) return;
    const ms = Math.floor(video.currentTime * 1000);
    const dur = Math.floor(video.duration * 1000);
    if (ms < (force ? 2000 : 3000)) return;
    const val = ms + 5000 >= dur ? -1 : ms;
    // длительность и начало эндинга (если он в конце серии) — чтобы понять, досмотрена ли серия (db.progress)
    const end = marksNow()?.ending;
    const endingStart = end && endingAtEpisodeEnd(end, video.duration) ? Math.floor(end.start * 1000) : 0;
    const now = Date.now();
    db.putEpisode(cur.ep.releaseId, cur.ep.sourceId, cur.ep.position, { playbackPosition: val, isWatched: true, duration: dur, endingStart, savedAt: now });
    if (force || now - lastTouchedAt >= 15000) {
      lastTouchedAt = now;
      db.touchLastWatched(cur.ep.releaseId, cur.ep.sourceId, cur.ep.position, {
        title: release.title_ru || release.title_original || '',
        image: release.image || '',
        epName: cur.ep.name || '',
      });
    }
  }

  let hlsLoadPromise = null;
  function ensureHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (!window.MediaSource && !window.ManagedMediaSource) return Promise.resolve(null);
    if (!hlsLoadPromise) {
      hlsLoadPromise = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = '/vendor/hls.min.js';
        s.async = true;
        s.onload = () => resolve(window.Hls || null);
        s.onerror = () => { hlsLoadPromise = null; resolve(null); };
        document.head.appendChild(s);
      });
    }
    return hlsLoadPromise;
  }

  function teardownMedia() {
    if (hls) {
      try { hls.destroy(); } catch { /* ignore */ }
      hls = null;
    }
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch { /* ignore */ }
  }

  let usingNativeHls = false; let nativeHlsFallback = false; let nativeHlsFreezes = 0; let lastAttachSrc = ''; let lastAttachKind = '';
  function attach(src, { kind = '', isFallback = false } = {}) {
    teardownMedia();
    usingNativeHls = false;
    if (!isFallback) {
      nativeHlsFallback = false;
      if (src !== lastAttachSrc) nativeHlsFreezes = 0;
    }
    lastAttachSrc = src; lastAttachKind = kind;
    syncVideoGeometry(true);
    freezeWatchdog?.reset?.();
    let decodedSrc = src;
    try { decodedSrc = decodeURIComponent(src); } catch { /* leave raw src */ }
    const isHls = kind === 'hls' || /\.m3u8|:hls:/i.test(decodedSrc);
    const canNativeHls = isHls && IOS && !nativeHlsFallback && !!video.canPlayType('application/vnd.apple.mpegurl');
    if (canNativeHls) {
      usingNativeHls = true;
      video.src = src;
      syncSpeed();
      return;
    }
    if (isHls && (window.Hls || window.MediaSource || window.ManagedMediaSource)) {
      const seq = loadSeq;
      const startHls = (HlsCtor) => {
        if (seq !== loadSeq || !ov.isConnected) return;
        if (HlsCtor && HlsCtor.isSupported()) {
          if (hls) { hls.destroy(); hls = null; }
          hls = new HlsCtor({
            maxBufferLength: MOBILE ? 35 : 60,
            maxMaxBufferLength: MOBILE ? 60 : 120,
            maxBufferSize: MOBILE ? 30 * 1024 * 1024 : 60 * 1024 * 1024,
            backBufferLength: MOBILE ? 20 : 45,
            startFragPrefetch: true,
            enableWorker: !IOS,
            preferManagedMediaSource: !IOS,
            fragLoadingMaxRetry: 4,
            manifestLoadingMaxRetry: 4,
            levelLoadingMaxRetry: 4,
            fragLoadingRetryDelay: 800,
          });
          hls.on(HlsCtor.Events.MANIFEST_PARSED, () => syncVideoGeometry(false));
          hls.on(HlsCtor.Events.LEVEL_SWITCHED, () => syncVideoGeometry(false));
          hls.on(HlsCtor.Events.FRAG_LOADED, (_e, data) => {
            netFragErrs = Math.max(0, netFragErrs - 1);
            netStalled = false;
            const st = data?.frag?.stats;
            const ms = st?.loading ? (st.loading.end - st.loading.start) : 0;
            const bytes = st?.total || st?.loaded || 0;
            if (ms > 8 && bytes > 4096) netLastMbps = (bytes * 8) / (ms * 1000);
            paintNetInd(false);
          });
          hls.on(HlsCtor.Events.ERROR, (_e, data) => {
            if (data?.type === HlsCtor.ErrorTypes.NETWORK_ERROR) {
              netFragErrs = Math.min(5, netFragErrs + 1);
              paintNetInd(true);
            }
            if (data.fatal) onFatal(data);
          });
          hls.loadSource(src);
          hls.attachMedia(video);
          syncSpeed();
        } else {
          video.src = src;
          syncSpeed();
        }
      };
      if (window.Hls) startHls(window.Hls);
      else ensureHls().then(startHls);
    } else {
      video.src = src;
      syncSpeed();
    }
  }

  // Встроенный плеер: сбой потока → повторный episode/target + парсинг (свежая ссылка, часто другой узел CDN) и
  // продолжение с того же места. Раньше попытка была одна на всю серию: второй кратковременный сбой узла Kodik в
  // любом месте серии — и «Невозможно воспроизвести», хотя Anixart (ExoPlayer) переподключается и играет дальше
  const FAIL_DELAYS = [0, 2000, 5000, 10000];
  async function onFatal(data) {
    if (!cur) { showMsg(t('error_cannot_play_in_selected_player')); return; }
    const pos = recovering ? failPos : video.currentTime;
    if (Math.abs(pos - failPos) > 30) { fails = 0; mediaFixes = 0; } // между сбоями серия шла — счёт заново
    failPos = pos;
    // сбой буфера/разбора (дыра, битый сегмент) hls.js чинит сам, без новой ссылки
    if (hls && window.Hls && data?.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaFixes < 2) {
      mediaFixes++;
      hls.recoverMediaError();
      return;
    }
    if (cur?.res?._offline) { recovering = false; showMsg('Не удалось воспроизвести сохранённую копию серии'); return; }
    if (fails >= FAIL_DELAYS.length) { recovering = false; showMsg(t('error_cannot_play_in_selected_player')); return; }
    const my = cur;
    const seq = ++loadSeq;
    recovering = true;
    showMsg('', true);
    await new Promise((ok) => setTimeout(ok, FAIL_DELAYS[fails++]));
    if (cur !== my || seq !== loadSeq || !ov.isConnected) return; // переключили серию или закрыли
    let res;
    try { res = await resolveEpisode(cur.ep, { fresh: true }); } catch { if (cur === my && seq === loadSeq && ov.isConnected) onFatal(data); return; }
    if (cur !== my || seq !== loadSeq || !ov.isConnected) return;
    cur.res = res;
    const q = resolveQuality(Object.keys(res.qualities), pickedQuality || cur.quality);
    cur.quality = q;
    up.setSourceKey(`${cur.ep.releaseId}:${cur.ep.sourceId}:${q}`);
    attach(streamSrc(res.qualities[q], res.referer, res.cookie), { kind: res._offlineKind });
    if (pc) loading = true;
    onNextMetadata(() => {
      if (seq !== loadSeq || !ov.isConnected) return;
      recovering = false;
      scheduleEnrichSkipMarks(seq, cur.ep, res);
      if (pc) { loading = false; pc.sync(true); return; }
      video.currentTime = pos;
      syncSpeed();
      video.play().catch(() => {});
    });
  }

  // Страховка от «тихого зависания» потока: если серия должна играть, но позиция не двигается 18 с подряд —
  // перезапрашиваем свежую ссылку и продолжаем с того же места
  const stallWatch = setInterval(() => {
    if (!ov.isConnected || document.hidden || recovering || loading || !cur || video.paused || video.ended || video.seeking) {
      resetStall();
      return;
    }
    const nowPos = video.currentTime || 0;
    if (Math.abs(nowPos - lastPlayTime) > 0.25 || video.readyState >= 3) {
      resetStall();
      return;
    }
    if (Date.now() - lastProgressAt >= 18000) {
      resetStall();
      onFatal(window.Hls ? { type: window.Hls.ErrorTypes.NETWORK_ERROR } : null);
    }
  }, 4000);

  // Frame-Freeze Watchdog (особенно актуально для iOS WKWebView): звук/currentTime идут,
  // а декодированные видеокадры не обновляются > 2,2 с → микро-сик +0.01 с, при повторе — перезапуск потока
  const freezeWatchdog = attachFrameFreezeWatchdog(video, {
    intervalMs: 1200,
    stallMs: 2200,
    isActive: () => ov.isConnected && !!cur && !document.hidden,
    isBusy: () => loading || recovering || !!video.seeking,
    onSoftRecover: (nextPos) => {
      if (!ov.isConnected || !cur || video.paused || video.ended) return;
      window.__anixLog?.(`player: frame freeze soft recover → ${nextPos.toFixed(2)}s`);
      try {
        if (IOS) {
          video.pause();
          video.currentTime = nextPos;
          video.play().catch(() => {});
        } else {
          video.currentTime = nextPos;
        }
      } catch { /* ignore */ }
    },
    onHardRecover: (pos) => {
      if (!ov.isConnected || !cur || recovering || loading) return;
      window.__anixLog?.(`player: frame freeze hard recover @ ${pos.toFixed(2)}s`);
      if (hls) {
        try {
          hls.recoverMediaError();
          hls.startLoad(pos);
          return;
        } catch { /* fallback ниже */ }
      }
      // Нативный HLS на iOS (hls === null): сначала перезагружаем поток с сохранением позиции и скорости;
      // если кадры снова замерли на том же потоке — переключаемся на hls.js (без бесконечного цикла перезагрузок)
      if (usingNativeHls && lastAttachSrc) {
        const wasPlaying = !video.paused;
        const rate = video.playbackRate || desiredRate;
        const seq = loadSeq;
        nativeHlsFreezes++;
        const canFallback = nativeHlsFreezes >= 2 && (window.Hls || window.MediaSource || window.ManagedMediaSource);
        if (canFallback) nativeHlsFallback = true;
        attach(lastAttachSrc, { kind: lastAttachKind, isFallback: canFallback });
        onNextMetadata(() => {
          if (seq !== loadSeq || !ov.isConnected) return;
          try { video.currentTime = pos; } catch { /* ignore */ }
          try { video.defaultPlaybackRate = rate; video.playbackRate = rate; } catch { /* ignore */ }
          syncSpeed();
          if (wasPlaying) video.play().catch(() => {});
        });
        return;
      }
      onFatal(window.Hls ? { type: window.Hls.ErrorTypes.MEDIA_ERROR } : null);
    },
  });

  function updateButtons() {
    const nextI = sort === 2 ? idx - 1 : idx + 1; const prevI = sort === 2 ? idx + 1 : idx - 1;
    const hasNext = !!episodes[nextI]; const hasPrev = !!episodes[prevI];
    nextBtn.disabled = !hasNext; nextBtn.style.opacity = hasNext ? 1 : 0.35;
    prevBtn.disabled = !hasPrev; prevBtn.style.opacity = hasPrev ? 1 : 0.35;
    cNextBtn.disabled = !hasNext; cNextBtn.style.opacity = hasNext ? 1 : 0.32;
    cPrevBtn.disabled = !hasPrev; cPrevBtn.style.opacity = hasPrev ? 1 : 0.32;
    // кнопки окна PiP и клавиши мультимедиа: серии — только если есть куда; название и постер — в окне PiP
    // и системной плашке Windows
    if (!session) return;
    try { session.metadata = new MediaMetadata({ title: ttlS.textContent, artist: ttlB.textContent, artwork: release.image ? [{ src: release.image }] : [] }); } catch { /* без плашки */ }
    setAction('nexttrack', hasNext ? () => switchEpisode(1) : null);
    setAction('previoustrack', hasPrev ? () => switchEpisode(-1) : null);
  }
  const session = navigator.mediaSession;
  const setAction = (a, f) => { try { session?.setActionHandler(a, f); } catch { /* действие не поддерживается */ } };
  setAction('seekbackward', () => seekBy(-getSeekStep()));
  setAction('seekforward', () => seekBy(getSeekStep()));

  let prewarmNextTimer = 0;

  const fxDisabled = () => document.documentElement.classList.contains('economy')
    || document.documentElement.classList.contains('no-animations')
    || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

  function clearEpFade() {
    clearTimeout(epFadeTimer); epFadeTimer = null;
    epOutActive = false;
    try { videoFadeAnim?.cancel?.(); } catch { /* ignore */ }
    videoFadeAnim = null;
    video.style.opacity = '';
    video.style.transform = '';
    if (upCanvas) upCanvas.style.opacity = '';
  }

  function revealEpFrame() {
    clearTimeout(epFadeTimer); epFadeTimer = null;
    if (!epOutActive) return;
    epOutActive = false;
    const d = epTransitionDir || 0;
    epTransitionDir = 0;
    try { videoFadeAnim?.cancel?.(); } catch { /* ignore */ }
    if (upCanvas) upCanvas.style.opacity = '';
    if (fxDisabled() || !ov.isConnected || ov.classList.contains('mini') || typeof video.animate !== 'function') {
      video.style.opacity = '';
      video.style.transform = '';
      return;
    }
    const useShift = !IOS && (!upCanvas || upCanvas.hidden) && (!fg || fg.mode === 'off');
    const shift = useShift && d ? d * 10 : 0;
    const startScale = useShift ? 0.992 : 1;
    try {
      videoFadeAnim = video.animate([
        { opacity: 0.22, transform: useShift ? `translate3d(${shift}px, 0, 0) scale(${startScale})` : 'none' },
        { opacity: 1, transform: 'none' },
      ], { duration: 300, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'none' });
      video.style.opacity = '';
      video.style.transform = '';
      videoFadeAnim.onfinish = () => { videoFadeAnim = null; };
      videoFadeAnim.oncancel = () => { videoFadeAnim = null; };
    } catch {
      video.style.opacity = '';
      video.style.transform = '';
      videoFadeAnim = null;
    }
  }

  function triggerEpSwitchFx(ep, dir) {
    if (fxDisabled() || !ov.isConnected || ov.classList.contains('mini')) return;
    const d = dir || 0;
    epTransitionDir = d;
    const shift = d ? d * 14 : 0;
    // Плавный сдвиг и проявление номера/названия серии
    nudge(ttlS, [
      { opacity: 0.15, transform: d ? `translate3d(${shift}px, 0, 0)` : 'translate3d(0, 5px, 0)' },
      { opacity: 1, transform: 'none' },
    ], 240);
    const epsChip = pchips.querySelector('.p-eps');
    if (epsChip) {
      nudge(epsChip, [
        { transform: 'scale(1)' },
        { transform: 'scale(1.06)', offset: 0.4 },
        { transform: 'scale(1)' },
      ], 260);
    }
    if (d) {
      const btn = d > 0 ? (nextBtn.hidden ? cNextBtn : nextBtn) : (prevBtn.hidden ? cPrevBtn : prevBtn);
      nudge(btn, [
        { transform: 'none' },
        { transform: `translate3d(${d * 4}px, 0, 0)`, offset: 0.4 },
        { transform: 'none' },
      ], 220);
    }
    // Фаза 1 бесшовного перехода: мягко гасим уходящий кадр на GPU до появления метаданных новой серии
    epOutActive = true;
    try { videoFadeAnim?.cancel?.(); } catch { /* ignore */ }
    const useShift = (!upCanvas || upCanvas.hidden) && (!fg || fg.mode === 'off');
    const outShift = useShift && d ? -d * 8 : 0;
    if (upCanvas && !upCanvas.hidden) upCanvas.style.opacity = '0.25';
    if (typeof video.animate === 'function') {
      try {
        videoFadeAnim = video.animate([
          { opacity: 1, transform: 'none' },
          { opacity: 0.22, transform: useShift ? `translate3d(${outShift}px, 0, 0) scale(0.992)` : 'none' },
        ], { duration: 150, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' });
      } catch { videoFadeAnim = null; }
    }
    clearTimeout(epFadeTimer);
    // Страховочный таймер: видео гарантированно не останется приглушённым даже на медленной сети
    epFadeTimer = setTimeout(revealEpFrame, 1600);

    // Кратковременная плашка переключения серии («2 серия →» / «← 1 серия») через WAAPI без reflow
    const lbl = ep?.position ? `${ep.position} серия` : (ep?.name || '');
    if (lbl) {
      epSwitchInd.textContent = d > 0 ? `${lbl} →` : d < 0 ? `← ${lbl}` : lbl;
      epSwitchInd.dataset.dir = String(d);
      clearTimeout(epIndTimer);
      try { epIndAnim?.cancel?.(); } catch { /* ignore */ }
      if (typeof epSwitchInd.animate === 'function') {
        const startX = d ? d * 16 : 0;
        const endX = d ? -d * 8 : 0;
        try {
          epIndAnim = epSwitchInd.animate([
            { opacity: 0, transform: `translate3d(calc(-50% + ${startX}px), 4px, 0) scale(.94)` },
            { opacity: 1, transform: 'translate3d(-50%, 0, 0) scale(1)', offset: 0.18 },
            { opacity: 1, transform: 'translate3d(-50%, 0, 0) scale(1)', offset: 0.72 },
            { opacity: 0, transform: `translate3d(calc(-50% + ${endX}px), -2px, 0) scale(.96)` },
          ], { duration: 920, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'none' });
          epIndAnim.onfinish = () => { epIndAnim = null; };
          epIndAnim.oncancel = () => { epIndAnim = null; };
        } catch {
          epSwitchInd.classList.add('show');
          epIndTimer = setTimeout(() => epSwitchInd.classList.remove('show'), 680);
        }
      } else {
        epSwitchInd.classList.add('show');
        epIndTimer = setTimeout(() => epSwitchInd.classList.remove('show'), 680);
      }
    }
  }

  async function load(i, res, startAt) {
    const ep = episodes[i];
    if (!ep) return;
    const isEpChange = !!cur && cur.ep !== ep;
    const switchDir = epSwitchDir;
    epSwitchDir = 0;
    const seq = ++loadSeq;
    abortSkipRequests(false);
    if (cur?.ep && cur?.res?.skip) {
      rememberDubSkip(cur.ep, cur.res.skip, Number.isFinite(video.duration) ? video.duration : 0);
    }
    savePosition();
    idx = i;
    fails = 0; mediaFixes = 0; failPos = 0; recovering = false; resetStall();
    ep.releaseId = ep.releaseId ?? release.id;
    ep.sourceId = ep.sourceId ?? ep.source?.id;
    ttlB.textContent = release.title_ru || release.title_original || '';
    ttlS.textContent = ep.name || `${ep.position} серия`;
    if (isEpChange) triggerEpSwitchFx(ep, switchDir);
    showMsg('', true);
    loading = true;
    clearTimeout(prewarmNextTimer);
    video.pause();
    // Прогреваем внешние таймкоды параллельно с парсингом видеопотока (0 мс ожидания метаданных)
    if (!res || !res.skip?.opening || !res.skip?.ending) prewarmSkipMarks(ep);
    const prevRevoke = cur?.res?._offlineRevoke || null;
    try {
      if (!res && !pc) {
        try {
          const dm = await import('./downloads/manager.js');
          const off = await dm.getOfflinePlayback(ep.releaseId, ep.sourceId, ep.position);
          if (off) {
            const qKey = off.record.quality || 'Default';
            res = {
              url: off.url,
              qualities: { [qKey]: off.url },
              referer: '',
              cookie: '',
              download: {},
              skip: off.record.skip || null,
              _offline: true,
              _offlineKind: off.kind,
              _offlineRevoke: off.revoke || null,
            };
          }
        } catch { /* fallback to online */ }
      }
      if (!res) res = await resolveEpisode(ep);
    } catch (e) {
      if (seq !== loadSeq || !ov.isConnected) return;
      loading = false;
      clearEpFade();
      showMsg(`${t('error_cannot_play_in_selected_player')}\n${e.message || ''}`);
      return;
    }
    if (seq !== loadSeq || !ov.isConnected) return;
    if (prevRevoke && prevRevoke !== res?._offlineRevoke) {
      setTimeout(() => { try { prevRevoke(); } catch { /* ignore */ } }, 1000);
    }
    if (res._nativeSkip === undefined) res._nativeSkip = res.skip || null;
    if (res._nativeSkip) rememberDubSkip(ep, clampMarks(res._nativeSkip, 0), 0);
    const available = Object.keys(res.qualities);
    const quality = resolveQuality(available, pickedQuality);
    cur = { ep, res, quality };
    if (startAt === 0) restartPosition(ep);
    if (db.getEpisode(ep.releaseId, ep.sourceId, ep.position)?.finished) db.putEpisode(ep.releaseId, ep.sourceId, ep.position, { finished: false });
    if (typeId) {
      db.addLastWatched(release.id, typeId, ep.sourceId, ep.position, {
        typeName: dub,
        sourceName: ep.source?.name,
        typeIcon: ep.source?.type?.icon,
        title: release?.title_ru || release?.title_original || '',
        image: release?.image || '',
        epName: ep?.name || '',
      });
    }
    rp.episode(ep);
    ensureTypeIcon();
    paintPChips();
    segKey = '';
    skipProbe.reset();
    skipState.kind = null; skipState.dismissed = null; skipState.countKind = null;
    skipState.elapsed = 0; skipState.last = 0; skipState.lastMediaTime = -1;
    hideSkipRow();
    updateButtons();
    up.setSourceKey(`${ep.releaseId}:${ep.sourceId}:${quality}`);
    attach(streamSrc(res.qualities[quality], res.referer, res.cookie), { kind: res._offlineKind });
    // Запускаем ранний добор таймкодов сразу (не дожидаясь первого кадра HLS), а после loadedmetadata — точную калибровку
    if (!res._skipCalibrated && (!res._nativeSkip?.opening || !res._nativeSkip?.ending)) {
      enrichSkipMarks(ep, res, 0);
    }
    const local = db.getEpisode(ep.releaseId, ep.sourceId, ep.position);
    const saved = startAt ?? (local && local.playbackPosition > 0 ? local.playbackPosition : db.positionAnySource(ep.releaseId, ep.position));
    onNextMetadata(async () => {
      if (seq !== loadSeq || !ov.isConnected) return;
      revealEpFrame();
      showMsg('');
      scheduleEnrichSkipMarks(seq, ep, res);
      // Тихо прогреваем таймкоды следующей серии в фоне, чтобы при переключении они появились мгновенно
      clearTimeout(prewarmNextTimer);
      prewarmNextTimer = setTimeout(() => {
        if (seq !== loadSeq || !ov.isConnected) return;
        const { ni } = stepIndex(1);
        if (episodes[ni]) prewarmSkipMarks(episodes[ni]);
      }, 1500);
      if (pc) {
        loading = false;
        if (dubSwitchState) {
          const ds = dubSwitchState; dubSwitchState = null;
          if (ds.at > 0) video.currentTime = ds.at / 1000;
          playerEpisode(contentOf(ep), { pos: ds.at / 1000, wait: !ds.wasPaused, paused: ds.wasPaused }, 'dub');
        } else {
          if (startAt > 0) video.currentTime = startAt / 1000;
          playerEpisode(contentOf(ep), startAt > 0 ? { pos: startAt / 1000, wait: true } : null, loadWhy);
        }
        loadWhy = null;
        return;
      }
      if (saved > 0 && startAt == null && inPip()) video.currentTime = saved / 1000;
      else if (saved > 0 && startAt == null) {
        const choice = await askResume();
        if (seq !== loadSeq || !ov.isConnected) return;
        if (choice) video.currentTime = saved / 1000; else restartPosition(ep);
      } else if (saved > 0) video.currentTime = saved / 1000;
      syncSpeed();
      loading = false;
      video.play().catch(() => {});
    });
  }

  function buildSkipQuery(ep, duration, nativeValid) {
    const epNum = parseEpisodeNumber(ep);
    if (!Number.isFinite(epNum) || epNum <= 0) return null;
    const q = new URLSearchParams();
    if (release.title_ru) q.set('title', release.title_ru);
    if (release.title_original) q.set('orig', release.title_original);
    if (release.title_alt) q.set('alt', release.title_alt);
    q.set('episode', String(epNum));
    if (Number.isFinite(duration) && duration > 60) q.set('duration', String(Math.round(duration)));
    if (release.year) q.set('year', String(release.year));
    const malId = getCachedMalId(release);
    if (malId) q.set('mal_id', String(malId));
    if (dub) q.set('dub', String(dub));
    if (ep?.source?.name) q.set('source', String(ep.source.name));
    const epTotal = Number(release.episodes_total || episodes.length || 0);
    if (epTotal > 0) q.set('episodes_total', String(epTotal));
    if (nativeValid?.opening) {
      q.set('op_start', String(Math.round(nativeValid.opening.start * 10) / 10));
      q.set('op_end', String(Math.round(nativeValid.opening.end * 10) / 10));
    }
    if (nativeValid?.ending) {
      q.set('ed_start', String(Math.round(nativeValid.ending.start * 10) / 10));
      q.set('ed_end', String(Math.round(nativeValid.ending.end * 10) / 10));
    }
    const subHints = skipProbe.getLast();
    if (subHints?.opening) {
      q.set('sub_op_start', String(Math.round(subHints.opening.start * 10) / 10));
      q.set('sub_op_end', String(Math.round(subHints.opening.end * 10) / 10));
    }
    if (subHints?.ending) {
      q.set('sub_ed_start', String(Math.round(subHints.ending.start * 10) / 10));
      q.set('sub_ed_end', String(Math.round(subHints.ending.end * 10) / 10));
    }
    const peers = (dubSkipHints.get(`${release.id}:${epNum}`) || []).filter((x) => !(x.dub === String(dub || '').trim() && x.source === String(ep?.source?.name || '').trim()));
    if (peers.length) {
      try { q.set('peer_skips', JSON.stringify(peers.slice(0, 6))); } catch { /* ignore */ }
    }
    return q;
  }

  const skipProbe = createLiveSkipProbe(video, {
    onSubtitles: (subSkip) => {
      if (!ov.isConnected || !cur?.res) return;
      const dur = Number.isFinite(video.duration) && video.duration > 60 ? video.duration : 0;
      const res = cur.res;
      const nativeNow = clampMarks(res._nativeSkip, dur) || {};
      if (!nativeNow.opening || !nativeNow.ending) {
        res._skipCalibrated = false;
        enrichSkipMarks(cur.ep, res, dur);
      } else if (!res.skip?.opening && subSkip?.opening) {
        res.skip = { ...res.skip, opening: subSkip.opening };
        segKey = ''; paintTime(); updateSkip();
      }
    },
  });

  // Лёгкий фоновый прогрев серверного кэша таймкодов (с отменой устаревших запросов)
  function prewarmSkipMarks(ep) {
    if (!ep || !ov.isConnected) return;
    const q = buildSkipQuery(ep, 0, null);
    if (!q) return;
    if (prewarmAbort) { try { prewarmAbort.abort(); } catch { /* ignore */ } }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    prewarmAbort = ctrl;
    const seqAtStart = loadSeq;
    fetch(`/skip-marks?${q}`, ctrl ? { signal: ctrl.signal } : undefined)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!ov.isConnected || seqAtStart !== loadSeq) return;
        if (data?.malId && release?.id != null) releaseMalCache.set(release.id, Number(data.malId));
      })
      .catch(() => {})
      .finally(() => { if (prewarmAbort === ctrl) prewarmAbort = null; });
  }

  // Фоновый добор и калибровка таймкодов OP/ED (L1 native -> L2 cross-dub -> L3 AniSkip/AniLibria/inferred) под реальную длительность и преролл
  function scheduleEnrichSkipMarks(seq, ep, res) {
    if (!res || res._skipCalibrated) return;
    if (Number.isFinite(video.duration) && video.duration > 60) {
      enrichSkipMarks(ep, res, video.duration);
      return;
    }
    let done = false;
    const fire = () => {
      if (done) return;
      done = true;
      video.removeEventListener('durationchange', onDur);
      clearTimeout(timer);
      if (seq !== loadSeq || !ov.isConnected || !cur || cur.ep !== ep) return;
      enrichSkipMarks(ep, res, Number.isFinite(video.duration) ? video.duration : 0);
    };
    const onDur = () => { if (Number.isFinite(video.duration) && video.duration > 60) fire(); };
    video.addEventListener('durationchange', onDur);
    const timer = setTimeout(fire, 1800);
  }

  async function enrichSkipMarks(ep, res, duration) {
    if (!res || !ov.isConnected) return;
    if (res._nativeSkip === undefined) res._nativeSkip = res.skip || null;
    const hasDur = Number.isFinite(duration) && duration > 60;
    const durShifted = hasDur && res._calibratedDur > 60 && Math.abs(duration - res._calibratedDur) > 8 && !res._recalibratedOnce;
    if (durShifted) {
      res._skipCalibrated = false;
      res._recalibratedOnce = true;
    }
    const nativeValid = clampMarks(res._nativeSkip, hasDur ? duration : 0);
    if (nativeValid && nativeValid.opening && nativeValid.ending) {
      res._skipCalibrated = true;
      rememberDubSkip(ep, nativeValid, hasDur ? duration : 0);
      return;
    }
    if (res._skipCalibrated) return;
    // Если уже идёт запрос без длительности, а пришла реальная длительность — запоминаем её и докалибруем сразу по завершении
    if (res._skipInflight) {
      if (hasDur) res._pendingCalibDur = duration;
      return;
    }
    const q = buildSkipQuery(ep, hasDur ? duration : 0, nativeValid);
    if (!q) return;
    if (skipAbort) { try { skipAbort.abort(); } catch { /* ignore */ } }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    skipAbort = ctrl;
    const reqToken = ++skipReqToken;
    res._skipInflight = true;
    try {
      const r = await fetch(`/skip-marks?${q}`, ctrl ? { signal: ctrl.signal } : undefined);
      if (reqToken !== skipReqToken || !ov.isConnected || !cur || cur.res !== res) return;
      if (!r.ok) return;
      const data = await r.json();
      if (reqToken !== skipReqToken || !ov.isConnected || !cur || cur.res !== res) return;
      if (data?.malId && release?.id != null) releaseMalCache.set(release.id, Number(data.malId));
      const ext = data && data.skip;
      if (hasDur) {
        res._skipCalibrated = true;
        res._calibratedDur = duration;
      }
      if (!ext || (!ext.opening && !ext.ending)) return;
      // Не перезаписываем уже подтверждённую многоисточниковую метку менее надёжным результатом без уточнения длительности
      const prevMeta = res._skipMeta;
      const confRank = { verified: 4, high: 3, medium: 2, inferred: 1 };
      const nextRank = confRank[data.confidence] || 0;
      const prevRank = prevMeta ? (confRank[prevMeta.confidence] || 0) : 0;
      if (prevMeta?.verified && !durShifted && nextRank < prevRank) return;
      const curDur = (ov.isConnected && cur && cur.res === res && Number.isFinite(video.duration) && video.duration > 60) ? video.duration : duration;
      const nativeNow = clampMarks(res._nativeSkip, curDur) || {};
      const extSafe = clampMarks(ext, curDur) || {};
      // Если несколько источников подтвердили консенсус с отклонением от одиночного родного источника — предпочитаем проверенный результат
      res.skip = clampMarks({
        opening: (data.verified && extSafe.opening) ? extSafe.opening : (nativeNow.opening || extSafe.opening || null),
        ending: (data.verified && extSafe.ending) ? extSafe.ending : (nativeNow.ending || extSafe.ending || null),
      }, curDur);
      if (res.skip) rememberDubSkip(ep, res.skip, curDur);
      res._skipMeta = {
        verified: !!data.verified,
        confidence: data.confidence || null,
        checksum: data.checksum || null,
        level: data.level || null,
        sources: Array.isArray(data.sources) ? data.sources : [],
      };
      if (ov.isConnected && cur && cur.res === res) {
        segKey = '';
        paintTime();
        updateSkip();
        refreshMenu();
      }
    } catch { /* сеть/таймаут/отмена при смене озвучки — не мешаем воспроизведению */ }
    finally {
      res._skipInflight = false;
      if (skipAbort === ctrl) skipAbort = null;
      const pendingDur = res._pendingCalibDur;
      res._pendingCalibDur = 0;
      if (reqToken === skipReqToken && pendingDur > 60 && !res._skipCalibrated && ov.isConnected && cur && cur.res === res) {
        enrichSkipMarks(ep, res, pendingDur);
      } else if (reqToken === skipReqToken && ov.isConnected && cur && cur.res === res) {
        refreshMenu();
      }
    }
  }

  // Список-диалог «Воспроизведение» [«Начать с начала», «Продолжить»],
  // видео на паузе; закрытие диалога без выбора = начать с начала (позиция сбрасывается в 0)
  function askResume() {
    video.pause();
    return new Promise((resolve) => {
      let chosen = null;
      const list = h('div', { class: 'sheet-list' });
      const d = dialog({
        title: t('title_playback'), content: list, cls: 'sheet',
        onClose: () => resolve(chosen === true),
      });
      [[false, t('action_start_over')], [true, t('action_continue')]].forEach(([value, label]) => {
        list.append(h('button', { class: 'sheet-item', onclick: () => { chosen = value; d.close(); } }, h('span', null, label)));
      });
    });
  }

  // --- Филлеры: «следующая серия» (кнопка, N, после эндинга, автозапуск) перескакивает их, если включено (в комнате —
  // настройка комнаты, её меняет хост). Серию, выбранную явно (сетка, список), включаем как есть ---
  let loadWhy = null; // почему сменилась серия — уходит комнате вместе с ней (уведомление остальным)
  const skipFillers = () => (pc ? roomSkip('filler') : !!prefs.get('SKIP_FILLERS'));
  // следующая (dir = 1) или предыдущая серия; филлеры пропускаем, только если дальше есть не филлер
  function stepIndex(dir) {
    const d = sort === 2 ? -dir : dir;
    const ni = idx + d;
    if (!skipFillers()) return { ni, skipped: 0 };
    let j = ni; let skipped = 0;
    while (episodes[j]?.is_filler) { j += d; skipped++; }
    return episodes[j] ? { ni: j, skipped } : { ni, skipped: 0 };
  }
  async function switchEpisode(dir) {
    epSwitchDir = dir;
    const { ni, skipped } = stepIndex(dir);
    if (skipped) loadWhy = `fillers:${skipped}`;
    const ok = await goEpisode(ni);
    if (ok && skipped) toast(`Пропущено ${fillersText(skipped)} — сейчас ${episodes[ni].position} серия`);
    return ok;
  }
  async function goEpisode(ni) {
    const ep = episodes[ni];
    if (!ep) return false;
    partyContent = null;
    const rid = ep.releaseId ?? release.id; const sid = ep.sourceId ?? ep.source?.id;
    if (auth.loggedIn) {
      A.historyAdd(rid, sid, ep.position).catch(() => {});
      A.episodeWatch(rid, sid, ep.position).catch(() => {});
    }
    db.putEpisode(rid, sid, ep.position, { isWatched: true, startedAt: Date.now() }); // запускали здесь (resumeOf)
    ep.is_watched = true;
    await load(ni);
    return true;
  }

  function seekBy(sec) {
    if (!video.duration) return;
    // стрелка ±10 проворачивается в сторону перемотки (и с клавиатуры)
    nudge((sec < 0 ? rewBtn : fwdBtn).firstChild, [{ transform: 'none' }, { transform: `rotate(${sec < 0 ? -50 : 50}deg)`, offset: 0.45 }, { transform: 'none' }], 420);
    video.currentTime = Math.max(0, Math.min(video.duration - 1, video.currentTime + sec));
    poke();
  }
  function togglePlay() { if (video.paused) video.play().catch(() => {}); else video.pause(); }
  function toggleFs() { if (document.fullscreenElement) document.exitFullscreen(); else ov.requestFullscreen?.(); }
  // и кнопкой, и F, и Esc браузера: иконка — по факту режима
  ov.addEventListener('fullscreenchange', () => fsIcon.set(document.fullscreenElement === ov));

  // --- Картинка в картинке (PiP): серия — в системном окне поверх всех окон, плеер из приложения уходит целиком
  // (каталог свободен; спрятанный слой апскейла не считает). Обратно: «Назад во вкладку» в окне PiP — плеер во весь
  // размер и окно приложения впереди; ✕ — то же самое (убрать ✕ из системного окна нельзя, а пауза и мини-плеер
  // после него выглядели странно): паузу, которую ставит браузер, снимаем. Закрыли плеер — окно PiP закрывается
  // вместе с ним (иначе оставалось висеть пустым) ---
  let pipLeave = null; // выходим из PiP сами: 'full' — плеер развернуть, 'close' — плеер закрывается
  let pauseAt = 0; let pipLeftAt = 0;
  function togglePip() {
    if (!pipOk && nativePip) { nativePip(); return; }
    if (inPip()) { exitPip('full'); return; }
    if (pipOk) video.requestPictureInPicture().catch(() => toast('Картинка в картинке сейчас недоступна — дождитесь загрузки серии'));
  }
  function exitPip(how) {
    if (!inPip()) return;
    pipLeave = how;
    if (document.pictureInPictureElement === video) document.exitPictureInPicture().catch(() => {});
    else if (video.webkitPresentationMode === 'picture-in-picture') {
      try { video.webkitSetPresentationMode('inline'); } catch { /* ignore */ }
    }
  }
  video.addEventListener('pause', () => { pauseAt = Date.now(); });
  video.addEventListener('enterpictureinpicture', () => { closeMenu(); pop?.close(); ov.classList.add('pip'); });
  video.addEventListener('webkitpresentationmodechanged', () => {
    const mode = video.webkitPresentationMode;
    if (mode === 'picture-in-picture') {
      closeMenu(); pop?.close(); ov.classList.add('pip');
      window.__anixPip?.(true);
    } else if (ov.classList.contains('pip')) {
      ov.classList.remove('pip');
      window.__anixPip?.(false);
    }
    paintCenter();
  });
  video.addEventListener('leavepictureinpicture', () => {
    const how = pipLeave; pipLeave = null;
    pipLeftAt = Date.now();
    if (how === 'close') return;
    // пауза от ✕ приходит рядом с выходом — до или сразу после него. В комнате её не отправляли (room.js, nearPip) —
    // плеер просто возвращается к общему состоянию
    const left = Date.now();
    setTimeout(() => {
      if (!ov.isConnected || inPip()) return;
      ov.classList.remove('pip');
      if (how !== 'full' && video.paused && Math.abs(pauseAt - left) < 600) { if (pc) pc.sync(true); else video.play().catch(() => {}); }
      setMini(false);
      ov.focus();
      window.anixartNative?.focusWindow?.(); // окно приложения могло быть свёрнуто
    }, 250);
  });

  // --- Шестерёнка: качество, скорость, пропуск опенинга и эндинга ---
  // Главная страница меню — строки со значениями; качество и скорость открываются списком внутри меню
  const qualityName = (q) => (q === 'Default' ? t('quality_default') : q);
  function closeMenu() { if (!menu) return; menu.remove(); menu = null; gearBtn.classList.remove('on'); poke(); }
  // Качество у каждого своё. В комнате после перезагрузки потока место и пуск задаёт комната: позиция до смены
  // за время загрузки устарела бы на 1–2 с, и возврат к ней ушёл бы всем как перемотка назад
  let pickedQuality = sessionPickedQuality; // выбрано вручную в меню «Качество»
  function setQuality(q) {
    pickedQuality = q;
    sessionPickedQuality = q;
    const seq = ++loadSeq;
    const pos = video.currentTime; const paused = video.paused;
    cur.quality = q;
    up.setSourceKey(`${cur.ep.releaseId}:${cur.ep.sourceId}:${q}`);
    if (pc) loading = true; // события перезагрузки потока — не команды комнате
    attach(streamSrc(cur.res.qualities[q], cur.res.referer, cur.res.cookie), { kind: cur.res._offlineKind });
    onNextMetadata(() => {
      if (seq !== loadSeq || !ov.isConnected) return;
      if (pc) { loading = false; pc.sync(true); return; }
      video.currentTime = pos;
      syncSpeed();
      if (!paused) video.play().catch(() => {});
    });
  }
  function menuPage(title, rows) {
    menuCur = null; // страницы «Качество», «Скорость» — статичные; живые ставит menuShow
    menu.replaceChildren(...(title ? [h('button', { class: 'pm-head', onclick: () => menuShow(null, mainRows) }, icon('ic_back', 'sm'), title)] : []), ...rows.filter(Boolean));
  }
  // страница меню, которую можно перерисовать: строки улучшения картинки меняются по ходу (замер, статус)
  let menuCur = null;
  function menuShow(title, build, keepScroll) {
    const top = menu.scrollTop;
    menuPage(title, build());
    menuCur = { title, build, live: build === mainRows || build === upscaleRows || build === framegenRows || build === skipRows, key: upMenuKey() };
    if (keepScroll) menu.scrollTop = top;
  }
  // Статус улучшения меняется на каждом замере (мс на кадр) — тогда обновляем только текст строки состояния.
  // Меню перестраиваем, лишь когда поменялось то, что в нём показано (режим, уровень, модель): иначе строки
  // пересоздаются под курсором (мигает hover) и открытая страница сбрасывается. Подписи «тяжело / не потянет»
  // считаются при открытии страницы — у границы они бы переключались от каждого замера.
  const upMenuKey = () => {
    const ti = up.trtInfo();
    const m = marksNow();
    const mk = m ? `${m.opening ? `${Math.round(m.opening.start)}-${Math.round(m.opening.end)}` : ''}/${m.ending ? `${Math.round(m.ending.start)}-${Math.round(m.ending.end)}` : ''}` : '';
    return [up.mode, up.tier, up.sharpness, up.target, up.status.state, up.debug.stages.join('+'), upCanvas.hidden ? 0 : 1, fg.canvas.hidden ? 0 : 1, ti.supported, ti.installed, ti.enabled, ti.active, ti.failed, !!trtInstalling, fg.mode, fg.smoothness, fg.status.state, splitVal > 0 ? 1 : 0, cur?.res?._skipInflight ? 1 : 0, mk, cur?.quality || '', desiredRate].join('|');
  };
  function refreshMenu() {
    if (!menu || !menuCur || !menuCur.live) return;
    const k = upMenuKey();
    if (k !== menuCur.key) { menuShow(menuCur.title, menuCur.build, true); return; }
    const b = menu.querySelector('.pm-note b');
    const txt = menuCur.build === framegenRows ? fg.status.text : menuCur.build === skipRows ? null : up.status.text;
    if (b && txt !== null) { b.textContent = txt || ''; b.style.display = txt ? '' : 'none'; }
  }
  // В комнате переключатели — настройка комнаты: меняет хост, у гостей они неактивны (личная настройка в комнате не действует)
  function skipSwitch(kind, label) {
    const cb = h('input', { type: 'checkbox' });
    if (pc) {
      cb.checked = roomSkip(kind); cb.disabled = !partyIsHost();
      cb.onchange = () => { setRoomSkip(kind, cb.checked); if (cb.checked && skipState.dismissed === kind) skipState.dismissed = null; skipState.countKind = null; updateSkip(); };
      return h('label', { class: 'pm-row' }, icon('ic_player_rewind_fast', 'sm'), h('span', { class: 'grow' }, label, h('small', null, partyIsHost() ? 'Для всей комнаты' : 'В комнате решает хост')), h('span', { class: 'switch' }, cb, h('span')));
    }
    cb.checked = prefs.get(SKIP_PREF[kind]) === 'auto';
    cb.onchange = () => { prefs.set(SKIP_PREF[kind], cb.checked ? 'auto' : 'watch'); if (cb.checked && skipState.dismissed === kind) skipState.dismissed = null; skipState.countKind = null; updateSkip(); };
    return h('label', { class: 'pm-row' }, icon('ic_player_rewind_fast', 'sm'), h('span', { class: 'grow' }, label), h('span', { class: 'switch' }, cb, h('span')));
  }
  // «Пропускать филлеры»: вне комнаты — личная настройка (та же, что в настройках), в комнате — настройка комнаты
  function fillerSwitch() {
    const cb = h('input', { type: 'checkbox' });
    const sub = pc ? (partyIsHost() ? 'Для всей комнаты' : 'В комнате решает хост') : '«Следующая серия» перескакивает их';
    if (pc) { cb.checked = roomSkip('filler'); cb.disabled = !partyIsHost(); cb.onchange = () => setRoomSkip('filler', cb.checked); }
    else { cb.checked = !!prefs.get('SKIP_FILLERS'); cb.onchange = () => prefs.set('SKIP_FILLERS', cb.checked); }
    return h('label', { class: 'pm-row' }, icon('ic_player_next', 'sm'), h('span', { class: 'grow' }, 'Пропускать филлеры', h('small', null, sub)), h('span', { class: 'switch' }, cb, h('span')));
  }
  // пропускать ли сам: вне комнаты — по личной настройке; в комнате — по настройке комнаты и только плеер хоста
  const skipAuto = (kind) => (pc ? partySkipAuto(kind) : prefs.get(SKIP_PREF[kind]) === 'auto');
  const row = (ic, label, value, open) => h('button', { class: 'pm-row', onclick: open }, icon(ic, 'sm'), h('span', { class: 'grow' }, label), h('span', { class: 'val' }, value), icon('ic_chevron_end', 'sm'));
  // Улучшение картинки: режим (Выкл / Авто / три уровня) и разрешение; уровень, который видеокарта не потянет
  // на этом исходнике, подписан предупреждением, но выбрать его можно — при рывках он сам снизится
  const UP_MODE = { off: 'Выкл', auto: 'Авто', ...TIER_LABEL };
  const targetName = (tg) => (tg === 'auto' ? `Авто (${up.displayHeight()}p)` : tg === '2160' ? '4K' : `${tg}p`);
  function upscaleRows() {
    const opt = (m, label, sub, weak) => h('button', {
      class: `pm-row pm-opt ${up.mode === m ? 'on' : ''} ${weak ? 'weak' : ''}`,
      onclick: () => { up.setMode(m); menuShow(menuCur.title, upscaleRows, true); },
    }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, label, sub ? h('small', null, sub) : null));
    const tierOpt = (tr, sub) => {
      const i = up.tierInfo(tr);
      const warn = i.load === 'no' ? `Не потянет видеокарта на ${i.srcH}p` : i.load === 'heavy' ? `Тяжело для видеокарты на ${i.srcH}p` : null;
      return opt(tr, TIER_LABEL[tr], warn || sub, !!warn);
    };
    const st = up.status;
    const cmpReady = up.mode !== 'off' && (!upCanvas.hidden || (fg.mode !== 'off' && !fg.canvas.hidden));
    const cmpSub = cmpReady
      ? ''
      : st.state === 'idle'
        ? 'Серия уже в целевом разрешении — выберите выше в «Разрешение»'
        : st.state === 'loading'
          ? 'Подождите, улучшение готовится…'
          : st.state === 'error'
            ? 'Улучшение недоступно'
            : 'Ожидание кадра видео…';
    const cmp = h('input', { type: 'checkbox' });
    cmp.disabled = !cmpReady;
    cmp.checked = cmpReady && splitVal > 0 && up.mode !== 'off';
    cmp.onchange = () => { syncSplit(cmp.checked ? 0.5 : 0); };
    // Ускорение NVIDIA (TensorRT): только на видеокартах RTX; библиотеки (93 МБ) скачиваются по кнопке
    const ti = up.trtInfo();
    let trtRow = null;
    if (ti.supported && !ti.installed) {
      trtRow = h('button', { class: 'pm-row trt-row', disabled: !!trtInstalling, onclick: () => installTrt() },
        icon('ic_upscale', 'sm'),
        h('span', { class: 'grow' }, 'Ускорение NVIDIA', h('small', null, trtInstalling || `Тяжёлые модели в 2–4 раза быстрее · скачать ${Math.round((ti.size || 0) / 1048576)} МБ`)),
        h('span', { class: 'val' }, trtInstalling ? '' : 'Установить'));
    } else if (ti.reason === 'driver') {
      trtRow = h('div', { class: 'pm-row' }, icon('ic_upscale', 'sm'),
        h('span', { class: 'grow' }, 'Ускорение NVIDIA', h('small', null, 'Обновите драйвер видеокарты NVIDIA (версия 580 или новее)')));
    } else if (ti.supported) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = ti.enabled;
      cb.onchange = () => up.setTrt(cb.checked);
      trtRow = h('label', { class: 'pm-row' }, icon('ic_upscale', 'sm'),
        h('span', { class: 'grow' }, 'Ускорение NVIDIA', h('small', null, ti.failed ? 'Не сработало — считаю без него' : ti.active ? 'Работает · TensorRT' : 'TensorRT на тензорных ядрах')),
        h('span', { class: 'switch' }, cb, h('span')));
    }
    // ручной уровень — свой пресет (модель); «Авто» берёт лучший, что успевает
    const chosen = TIERS.includes(up.mode) ? up.presets(up.mode).find((x) => x.chosen) : null;
    return [
      opt('off', 'Выключено'),
      opt('auto', 'Авто', 'Подберёт под серию и видеокарту'),
      h('div', { class: 'pm-sep' }),
      tierOpt('fast', 'Немного чётче, почти без нагрузки'),
      tierOpt('quality', 'Чистые линии, меньше артефактов сжатия'),
      TIERS.includes('max') ? tierOpt('max', 'Лучшее качество, для мощной видеокарты') : null, // на телефоне нет
      h('div', { class: 'pm-sep' }),
      chosen ? row('ic_tune', 'Модель', shortName(chosen.name), () => menuShow('Модель', presetRows)) : null,
      chosen ? row('ic_tune_variant', 'Резкость', SHARP_LABEL[up.sharpness], () => menuShow('Резкость', sharpRows)) : null, // в «Авто» выбираем сами
      row('ic_quality', 'Разрешение', targetName(up.target), () => menuShow('Разрешение', targetRows)),
      trtRow,
      up.benchNeeded() ? h('button', { class: 'pm-row', onclick: () => askBench(true) }, icon('ic_play_speed', 'sm'),
        h('span', { class: 'grow' }, 'Проверить видеокарту', h('small', null, '«Авто» точнее подберёт модели · несколько секунд'))) : null,
      up.mode !== 'off' ? h('label', { class: `pm-row ${cmpReady ? '' : 'weak'}` }, icon('ic_compare', 'sm'), h('span', { class: 'grow' }, 'Сравнить с оригиналом', cmpSub ? h('small', null, cmpSub) : null), h('span', { class: 'switch' }, cmp, h('span'))) : null,
      h('div', { class: `pm-note ${st.state === 'error' ? 'err' : ''}` },
        h('b', { style: st.text ? undefined : { display: 'none' } }, st.text || ''),
        h('span', null, up.mode === 'off' ? 'Нейросеть делает линии и детали чётче при увеличении серии до размера экрана.' : MOBILE ? 'Нейросеть считает на видеокарте телефона — немного больше расход батареи.' : 'Удерживайте C — оригинал, U — включить или выключить.')),
    ];
  }
  // установка библиотек TensorRT: прогресс — в подписи строки, без перестройки меню на каждый процент
  let trtInstalling = '';
  async function installTrt() {
    trtInstalling = 'Скачивание…'; refreshMenu();
    const paint = (p) => {
      trtInstalling = p.done ? 'Установка…' : `Скачивание ${Math.floor((p.received / (p.total || 1)) * 100)}%`;
      const el = menu && menu.querySelector('.trt-row small'); if (el) el.textContent = trtInstalling;
    };
    const r = await up.installTrt(paint).catch((e) => ({ ok: false, error: e.message }));
    trtInstalling = '';
    toast(r.ok ? 'Ускорение NVIDIA установлено' : `Не удалось установить ускорение: ${r.error}`);
    refreshMenu();
  }
  // пресеты уровня: модель и её цена на этом исходнике (по бенчмарку или прикидке)
  const shortName = (n) => n.replace(/^AnimeJaNai /, '');
  const msLabel = (x) => (x.ms == null ? '' : x.ms === Infinity ? 'не потянет' : `${Math.round(x.ms)} мс`);
  function presetRows() {
    return up.presets(up.mode).map((x) => h('button', {
      class: `pm-row pm-opt ${x.chosen ? 'on' : ''} ${x.load === 'no' || x.load === 'heavy' ? 'weak' : ''}`,
      onclick: () => { up.setPreset(up.mode, x.id); menuShow('Улучшение картинки', upscaleRows); },
    }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, x.name,
      h('small', null, [msLabel(x), x.load === 'no' ? 'видеокарта не успеет' : x.load === 'heavy' ? 'почти без запаса' : ''].filter(Boolean).join(' · ') || 'время станет известно после проверки видеокарты'))));
  }
  function sharpRows() {
    const sub = { soft: 'Ближе к исходнику, без мерцания', normal: 'Лучшее для этой серии', sharp: 'Чётче линии — на шумных сериях может мерцать' };
    return SHARPNESS.map((sv) => h('button', {
      class: `pm-row pm-opt ${up.sharpness === sv ? 'on' : ''}`, onclick: () => { up.setSharpness(sv); menuShow('Улучшение картинки', upscaleRows); },
    }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, SHARP_LABEL[sv], h('small', null, sub[sv]))));
  }
  // Бенчмарк: предложение — когда нет других окон и видео идёт (не поверх «Продолжить просмотр?»)
  function askBenchWhenFree() {
    if (!ov.isConnected) return;
    if (document.querySelector('.backdrop:not(.closing)') || video.paused || video.readyState < 3) { setTimeout(askBenchWhenFree, 1500); return; }
    askBench(false);
  }
  async function askBench(fromMenu) {
    const ti = up.trtInfo();
    if (!fromMenu && !(await benchPrompt(!!(ti.installed && ti.enabled)))) { up.benchLater(); refreshMenu(); return; }
    closeMenu();
    const playing = !video.paused; video.pause();
    up.benchStart();
    const r = await benchRunDialog();
    up.benchFinished();
    if (r && r.error) toast(`Не удалось проверить видеокарту: ${r.error}`);
    else toast(r ? 'Готово — «Авто» будет брать лучшую модель, которая успевает' : 'Проверка остановлена');
    if (playing && ov.isConnected) video.play().catch(() => {});
  }
  function targetRows() {
    return (MOBILE ? ['auto', '1080', '1440'] : ['auto', '1080', '1440', '2160']).map((tg) => h('button', {
      class: `pm-row pm-opt ${up.target === tg ? 'on' : ''}`, onclick: () => { up.setTarget(tg); menuShow('Улучшение картинки', upscaleRows); },
    }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, targetName(tg), tg === 'auto' ? h('small', null, 'Под размер окна') : null)));
  }
  // Звук: три переключателя без настроек; в главном меню — что включено
  function audioName() {
    const on = AUDIO_OPTS.filter((o) => fx.get(o.key));
    return !on.length ? 'Выкл' : on.length === 1 ? on[0].short : `Вкл · ${on.length}`;
  }
  function audioRows() {
    return [
      ...AUDIO_OPTS.map((o) => {
        const cb = h('input', { type: 'checkbox' });
        cb.checked = fx.get(o.key);
        cb.onchange = () => fx.set(o.key, cb.checked);
        return h('label', { class: 'pm-row' }, icon(o.icon, 'sm'), h('span', { class: 'grow' }, o.label, h('small', null, o.sub)), h('span', { class: 'switch' }, cb, h('span')));
      }),
      h('div', { class: 'pm-note' }, 'Можно включить в любом сочетании. Объёмный звук заметнее всего в наушниках.'),
    ];
  }
  function framegenRows() {
    const subOf = {
      off: '',
      auto: 'Оптимальная частота (×2 до 60 к/с или частоты экрана)',
      x2: 'Удваивает частоту исходника (24 → 48 к/с)',
      '60': 'Достраивает плавно до 60 кадров в секунду',
      display: 'Подстраивается под герцовку монитора (90 / 120 / 144 Гц)',
    };
    const opt = (m) => h('button', {
      class: `pm-row pm-opt ${fg.mode === m ? 'on' : ''}`,
      onclick: () => { fg.setMode(m); menuShow(menuCur.title, framegenRows, true); },
    }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, FG_MODE_LABEL[m], subOf[m] ? h('small', null, subOf[m]) : null));
    const st = fg.status;
    return [
      ...FG_MODES.map(opt),
      h('div', { class: 'pm-sep' }),
      row('ic_tune_variant', 'Плавность', FG_SMOOTH_LABEL[fg.smoothness], () => menuShow('Плавность генерации', fgSmoothRows)),
      h('div', { class: `pm-note ${st.state === 'error' ? 'err' : ''}` },
        h('b', { style: st.text ? undefined : { display: 'none' } }, st.text || ''),
        h('span', null, fg.mode === 'off'
          ? 'Работает отдельно или вместе с апскейлером. Чистые контуры, защита субтитров и смен сцен.'
          : MOBILE
            ? 'Генерация кадров работает на GPU — может увеличивать расход батареи.'
            : `Работает ${up.mode !== 'off' ? 'совместно с апскейлером' : 'автономно'}. Клавиша ${hotkeyHint('framegen') || 'G'} — вкл/выкл.`)),
    ];
  }
  function fgSmoothRows() {
    const sub = {
      balanced: 'Плавные панорамы и жёсткие слои без «желе» и двоения (рекомендуется)',
      smooth: 'Максимум плавности на панорамах и жёстком движении с защитой контуров',
      sharp: 'Максимальная чистота: только идеальные панорамы и сверхчёткие контуры',
    };
    return FG_SMOOTH.map((sv) => h('button', {
      class: `pm-row pm-opt ${fg.smoothness === sv ? 'on' : ''}`,
      onclick: () => { fg.setSmoothness(sv); menuShow('Генератор кадров', framegenRows); },
    }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, FG_SMOOTH_LABEL[sv], h('small', null, sub[sv]))));
  }
  function uiPresetRows() {
    const saved = listPlayerTemplates();
    return [
      ...PLAYER_PRESETS.map((p) => h('button', {
        class: `pm-row pm-opt ${uiCfg.preset === p.id ? 'on' : ''}`,
        onclick: () => { setPlayerUiPreset(p.id); menuShow('Интерфейс плеера', uiPresetRows, true); },
      }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, p.name, h('small', null, p.desc)))),
      ...(saved.length ? [
        h('div', { class: 'pm-sep' }),
        h('div', { class: 'pm-note' }, h('b', null, 'Мои шаблоны')),
        ...saved.map((tpl) => h('button', {
          class: `pm-row pm-opt ${uiCfg.templateId === tpl.id ? 'on' : ''}`,
          onclick: () => { applyPlayerTemplate(tpl.id); menuShow('Интерфейс плеера', uiPresetRows, true); },
        }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, tpl.name, h('small', null, tpl.cfg?.bottomLayout === 'mobile' ? 'Мобильный шаблон' : tpl.cfg?.bottomLayout === 'classic' ? 'ПК-шаблон' : 'Пользовательский шаблон')))),
      ] : []),
      h('div', { class: 'pm-sep' }),
      h('div', { class: 'pm-note' }, 'Шаблоны, экспорт/импорт и синхронизация между устройствами — в «Настройки → Воспроизведение → Интерфейс плеера».'),
    ];
  }
  function mainRows() {
    const menuChips = uiCfg.chipsPos === 'menu' && typeId && cur;
    return [
      menuChips ? row('ic_voice', 'Озвучка', dub || 'Выбрать', () => { closeMenu(); openDubMenu(gearBtn); }) : null,
      menuChips ? row('ic_episodes', 'Серия', `${cur.ep.position} серия`, () => { closeMenu(); openEpsMenu(gearBtn); }) : null,
      menuChips ? h('div', { class: 'pm-sep' }) : null,
      cur ? row('ic_quality', 'Качество', qualityName(cur.quality), () => menuPage('Качество', Object.keys(cur.res.qualities).slice().reverse().map((q) => h('button', {
        class: `pm-row pm-opt ${q === cur.quality ? 'on' : ''}`, onclick: () => { if (q !== cur.quality) setQuality(q); else { pickedQuality = q; sessionPickedQuality = q; } closeMenu(); },
      }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, qualityName(q)))))) : null,
      has.upscale ? row('ic_upscale', 'Улучшение', UP_MODE[up.mode] || 'Выкл', () => menuShow('Улучшение картинки', upscaleRows)) : null,
      // телефон: «Нейросеть» видна всегда, выбрать — если он её тянет; пока проверки не было или идёт — подпись об этом
      sharpen ? row('ic_upscale', 'Улучшение', ENH_LABEL[prefs.get('PLAYER_SHARPEN')] || 'Выкл', () => menuPage('Улучшение картинки', [
        ...Object.entries(ENH_LABEL).map(([m, l]) => {
          const st = m === 'neural' ? neuralState() : 'ok';
          const note = m === 'neural' ? h('small', null, NEURAL_HINT[st]) : null;
          const b = h('button', {
            class: `pm-row pm-opt ${(prefs.get('PLAYER_SHARPEN') || 'off') === m ? 'on' : ''}`, disabled: st !== 'ok',
            onclick: () => { prefs.set('PLAYER_SHARPEN', m); applyEnhance(); closeMenu(); },
          }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, l, note));
          if (m === 'neural') onNeuralChecked(b, (s) => { b.disabled = s !== 'ok'; note.textContent = NEURAL_HINT[s]; });
          return b;
        }),
        h('div', { class: 'pm-note' }, 'Улучшение считает видеокарта телефона — немного больше расход батареи.'),
      ])) : null,
      has.framegen ? row('ic_timelapse', 'Генератор кадров', FG_MODE_LABEL[fg.mode] || 'Выкл', () => menuShow('Генератор кадров', framegenRows)) : null,
      row('ic_audio', 'Звук', audioName(), () => menuShow('Звук', audioRows)),
      row('ic_play_speed', 'Скорость', speedName(pc ? video.playbackRate : desiredRate), () => menuPage('Скорость', SPEEDS.map((s, i) => h('button', {
        class: `pm-row pm-opt ${Math.abs((pc ? video.playbackRate : desiredRate) - s) < 0.001 ? 'on' : ''}`, onclick: () => { applySpeed(s, i); closeMenu(); },
      }, icon('ic_check', 'sm'), h('span', { class: 'grow' }, speedName(s)))))),
      row('ic_player_rewind_fast', 'Пропуски', skipName(), () => menuShow('Пропуски', skipRows)),
      row('ic_preference_appearance', 'Интерфейс плеера', uiCfg.preset === 'custom' ? (uiCfg.templateName || 'Свой') : (PLAYER_PRESET_MAP[uiCfg.preset]?.short || 'Авто'), () => menuShow('Интерфейс плеера', uiPresetRows)),
    ];
  }
  // «Пропуски»: филлеры (первыми — они меняют, какую серию включать), опенинг и эндинг. В комнате — настройки комнаты
  const skipOn = (kind) => (kind === 'filler' ? skipFillers() : pc ? roomSkip(kind) : prefs.get(SKIP_PREF[kind]) === 'auto');
  function skipName() {
    const on = [['filler', 'филлеры'], ['opening', 'опенинг'], ['ending', 'эндинг']].filter(([k]) => skipOn(k)).map(([, l]) => l);
    if (!on.length) return 'Выкл';
    if (on.length === 3) return 'Всё';
    const s = on.join(', ');
    return s[0].toUpperCase() + s.slice(1);
  }
  function skipRows() {
    const m = marksNow();
    const found = [];
    if (m?.opening) found.push(`опенинг ${fmt(m.opening.start)}–${fmt(m.opening.end)}`);
    if (m?.ending) found.push(`эндинг ${fmt(m.ending.start)}–${fmt(m.ending.end)}`);
    const statusText = found.length
      ? `В этой серии: ${found.join(' · ')}`
      : cur?.res?._skipInflight
        ? 'Ищем таймкоды опенинга и эндинга…'
        : `Для этой серии меток OP/ED пока нет — внизу доступна кнопка +${prefs.get('PLAYER_REWIND_TIME') || 85} с`;
    return [
      fillerSwitch(),
      h('div', { class: 'pm-sep' }),
      skipSwitch('opening', 'Пропускать опенинг'),
      skipSwitch('ending', 'Пропускать эндинг'),
      h('div', { class: 'pm-note' },
        h('b', null, statusText),
        h('span', null, 'Когда включено — автопропуск сработает сам через 3,5 с. Выключено — появится кнопка «Пропустить».')),
    ];
  }
  gearBtn.onclick = (e) => {
    e.stopPropagation();
    if (menu) { closeMenu(); return; }
    menu = h('div', { class: 'player-menu', onclick: (ev) => ev.stopPropagation() });
    menuShow(null, mainRows);
    gearBtn.classList.add('on');
    ov.append(menu);
    poke();
  };
  ov.addEventListener('click', (e) => { if (menu && !menu.contains(e.target) && !gearBtn.contains(e.target)) closeMenu(); });

  playBtn.onclick = togglePlay;
  // «предыдущая / следующая серия» — иконка подаётся в свою сторону
  const shove = (btn, dx) => nudge(btn.firstChild, [{ transform: 'none' }, { transform: `translateX(${dx}px)`, offset: 0.4 }, { transform: 'none' }], 300);
  prevBtn.onclick = () => { shove(prevBtn, -5); switchEpisode(-1); };
  nextBtn.onclick = () => { shove(nextBtn, 5); switchEpisode(1); };
  volume.oninput = () => fx.setVolume(Number(volume.value));
  const paintVolume = () => volume.style.setProperty('--v', `${(fx.muted ? 0 : fx.volume) * 100}%`);
  paintVolume();

  // После нажатия «плей» или автозапуска интерфейс прячется быстрее: смотреть, а не на кнопки
  video.addEventListener('play', () => { playIcon.set(true); miniPlayIcon.set(true); cPlayIcon.set(true); resetStall(); poke(uiCfg.hideDelay === 0 ? 0 : Math.min(PLAY_HIDE_MS, uiCfg.hideDelay || PLAY_HIDE_MS)); paintCenter(); });
  video.addEventListener('pause', () => { playIcon.set(false); miniPlayIcon.set(false); cPlayIcon.set(false); resetStall(); savePosition(true); poke(); paintCenter(); });
  const clearSpinnerIfReady = () => {
    if (msgHasSpinner && !msgHasText && !loading && !recovering) {
      netStalled = false;
      showMsg('');
      paintNetInd(true);
    }
  };
  video.addEventListener('seeked', () => { resetStall(); savePosition(true); clearSpinnerIfReady(); });
  video.addEventListener('canplay', clearSpinnerIfReady);
  video.addEventListener('canplaythrough', clearSpinnerIfReady);
  video.addEventListener('waiting', () => { netStalled = true; paintNetInd(true); showMsg('', true); });
  video.addEventListener('playing', () => { netStalled = false; revealEpFrame(); showMsg(''); resetStall(); fails = 0; mediaFixes = 0; paintNetInd(true); });
  for (const ev of ['loadeddata', 'ended', 'emptied', 'enterpictureinpicture', 'leavepictureinpicture']) video.addEventListener(ev, paintCenter);
  video.addEventListener('error', () => {
    if (usingNativeHls && !nativeHlsFallback && lastAttachSrc && (window.Hls || window.MediaSource || window.ManagedMediaSource)) {
      nativeHlsFallback = true;
      usingNativeHls = false;
      const resumePos = video.currentTime || 0;
      const seq = loadSeq;
      attach(lastAttachSrc, { kind: lastAttachKind, isFallback: true });
      if (resumePos > 1) {
        onNextMetadata(() => {
          if (seq !== loadSeq || !ov.isConnected) return;
          try { video.currentTime = resumePos; } catch { /* ignore */ }
          syncSpeed();
          video.play().catch(() => {});
        });
      }
      return;
    }
    if (!hls) onFatal();
  });
  video.addEventListener('volumechange', paintVolume);
  video.addEventListener('timeupdate', paintTime);
  // место — и во время просмотра, раз в 5 с: быстрая и точная синхронизация между устройствами
  let periodicAt = Date.now();
  video.addEventListener('timeupdate', () => { if (!video.paused && Date.now() - periodicAt >= 5000) { periodicAt = Date.now(); savePosition(false); } });
  video.addEventListener('progress', paintTime);
  video.addEventListener('durationchange', () => { segKey = ''; paintTime(); });
  video.addEventListener('ended', async () => {
    savePosition(true);
    // в комнате — всегда дальше вместе: следующая серия, а после последней — первое из очереди «Дальше»
    if (pc) { if (!(await switchEpisode(1))) partyEnded(); return; }
    if (prefs.get('AUTO_PLAY')) { if (!(await switchEpisode(1))) close(); }
  });

  // --- Таймлайн ---
  let segKey = ''; let segs = [];
  const marksNow = () => clampMarks(cur?.res?.skip, video.duration || 0);
  function buildSegments() {
    const d = video.duration || 0; const marks = marksNow();
    const allowOp = uiCfg.buttons?.skipOp !== false && uiCfg.bottomLayout !== 'mobile' && uiCfg.bottomLayout !== 'minimal';
    const nextOpHidden = !allowOp || !(d > 0) || !!marks?.opening; // метки есть — пропуск по ним (skipRow)
    if (opBtn.hidden !== nextOpHidden) {
      opBtn.hidden = nextOpHidden;
      fitWideNeed = 0; fitTightNeed = 0;
      if (!fitRaf) fitRaf = requestAnimationFrame(() => { fitRaf = 0; syncCtrlH(); });
    }
    const rew = prefs.get('PLAYER_REWIND_TIME') || 85;
    opBtn.title = `Перемотать опенинг: +${fmt(rew)}`; opLabel.textContent = `+${rew} с`;
    const key = `${Math.round(d)}|${JSON.stringify(marks)}`;
    if (key === segKey) return;
    segKey = key;
    segs = timelineSegments(d, marks).map((s) => {
      const b = h('div', { class: 'b' }); const p = h('div', { class: 'p' });
      const el = h('div', { class: `seg ${s.kind !== 'content' ? 'mark' : ''}`, dataset: { kind: s.kind }, style: { left: `${s.from}%`, width: `${s.to - s.from}%` } }, b, p);
      return { ...s, el, b, p };
    });
    segsEl.replaceChildren(...segs.map((s) => s.el));
  }
  // доля отрезка [a, b] внутри сегмента — в процентах его ширины
  const within = (s, a, b) => Math.max(0, Math.min(100, ((Math.min(b, s.to) - Math.max(a, s.from)) / (s.to - s.from)) * 100));
  function paintTime() {
    buildSegments();
    // тянут ползунок — точка, полоса и время там, где палец (видео перематывается, когда отпустили)
    const d = video.duration || 0; const c = scrub != null ? scrub * d : video.currentTime || 0;
    const pct = d ? (c / d) * 100 : 0;
    let bufEnd = 0;
    for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= c + 1) bufEnd = Math.max(bufEnd, video.buffered.end(i));
    const bufPct = d ? (bufEnd / d) * 100 : 0;
    for (const s of segs) {
      s.p.style.width = `${within(s, 0, pct)}%`;
      s.b.style.width = `${within(s, 0, bufPct)}%`;
    }
    knob.style.left = `${pct}%`;
    knob.classList.toggle('mark', segs.some((s) => s.kind !== 'content' && pct >= s.from && pct < s.to));
    miniProgFill.style.width = `${pct.toFixed(3)}%`;
    timeEl.textContent = `${fmt(c)} / ${fmt(d)}`;
    if (scrub == null) updateSkip(); // пока тянут — без «Пропустить»: палец над опенингом ещё не значит «перемотал сюда»
    paintNetInd(false);
  }

  // Перемотка по полосе; подсказка — время под курсором и «Опенинг/Эндинг», если курсор в их секции. Пока тянут
  // (палец или мышь) — точка и время идут за ним, а видео перематывается один раз, когда отпустили: раньше перемотка
  // на каждый сдвиг отставала (точка стояла, потом прыгала сама), всплывало «Пропустить» над опенингом посреди жеста,
  // а интерфейс успевал спрятаться
  let dragging = false; let scrub = null;
  const pointerPct = (e) => { const r = seek.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
  const scrubTo = (e) => { scrub = pointerPct(e); paintTime(); clearTimeout(idleTimer); ov.classList.remove('idle'); };
  const endScrub = (commit) => {
    if (!dragging) return;
    dragging = false; seek.classList.remove('drag');
    if (commit && scrub != null && video.duration) video.currentTime = scrub * video.duration;
    scrub = null; paintTime(); poke();
    if (!matchMedia('(hover: hover)').matches) tip.classList.remove('show'); // пальцем: подсказка — только пока тянут
  };
  function showTip(e) {
    const d = video.duration || 0;
    if (!d) { tip.classList.remove('show'); return; }
    const r = seek.getBoundingClientRect();
    const p = pointerPct(e); const sec = p * d; const marks = marksNow();
    const kind = marks && (['opening', 'ending'].find((k) => marks[k] && sec >= marks[k].start && sec < marks[k].end));
    tip.replaceChildren(fmt(sec));
    if (kind) tip.append(h('span', { class: 'mk' }, MARK_LABEL[kind]));
    tip.classList.add('show');
    const z = cssZoom(seek);
    const rw = r.width / z;
    const half = Math.max(24, Math.ceil(localSize(tip).w / 2));
    const px = Math.max(half, Math.min(Math.max(half, rw - half), p * rw));
    tip.style.left = `${px}px`;
  }
  seek.addEventListener('pointerdown', (e) => { if (e.button > 0 || !video.duration) return; dragging = true; seek.classList.add('drag'); seek.setPointerCapture(e.pointerId); showTip(e); scrubTo(e); });
  seek.addEventListener('pointermove', (e) => { showTip(e); if (dragging) scrubTo(e); });
  seek.addEventListener('pointerup', () => endScrub(true));
  seek.addEventListener('pointercancel', () => endScrub(false));
  seek.addEventListener('pointerleave', () => { if (!dragging) tip.classList.remove('show'); });

  // --- Пропуск опенинга и эндинга ---
  // Внутри отмеченной секции — ряд «Смотреть …» / «Пропустить». Выбор «пропускать» (общий) — кнопка
  // «Пропустить» заполняется отсчётом и пропускает сама; иначе ряд прячется через 10 с. «Смотреть» —
  // ряд прячется до выхода из секции. Отсчёт идёт только во время воспроизведения.
  const skipState = { kind: null, dismissed: null, countKind: null, elapsed: 0, last: 0, lastMediaTime: -1, lastAdvanceAt: 0, raf: 0 };
  // и на перемотке/возобновлении: после пропуска видео может буферизоваться без единого timeupdate, и выход из секции
  // иначе не заметить — повторный вход в неё (перемотка назад) не предложил бы пропуск
  video.addEventListener('seeking', () => updateSkip());
  video.addEventListener('playing', () => updateSkip());
  const nextEpisode = () => episodes[stepIndex(1).ni];
  function skipTarget(kind) {
    const marks = marksNow();
    const range = marks && marks[kind];
    if (!range) return null;
    const next = kind === 'ending' && endingAtEpisodeEnd(range, video.duration || 0) ? nextEpisode() : null;
    return { range, next };
  }
  function doSkip(kind, remember) {
    const tgt = skipTarget(kind);
    skipState.dismissed = kind;
    if (remember && !pc) prefs.set(SKIP_PREF[kind], 'auto'); // в комнате кнопка не меняет личную настройку
    hideSkipRow();
    if (!tgt) return;
    if (tgt.next) { switchEpisode(1); return; }
    const d = video.duration || 0;
    if (pc) partyWhy(kind === 'opening' ? 'skip-opening' : 'skip-ending'); // остальным — «Пропущен опенинг», а не «перемотка»
    video.currentTime = d ? Math.min(tgt.range.end + 0.05, d - 0.05) : tgt.range.end;
    toast(kind === 'opening' ? 'Опенинг пропущен' : 'Эндинг пропущен');
  }
  function watchMark(kind, remember) {
    skipState.dismissed = kind;
    if (remember && !pc) prefs.set(SKIP_PREF[kind], 'watch');
    hideSkipRow();
  }
  function hideSkipRow() {
    const wasShown = skipRow.classList.contains('show');
    skipRow.classList.remove('show'); cancelAnimationFrame(skipState.raf); skipState.raf = 0;
    if (wasShown) window.dispatchEvent(new CustomEvent('player-skip-hidden'));
    setTimeout(() => { if (!skipRow.classList.contains('show')) { goFill.style.width = '0%'; watchFill.style.width = '0%'; } }, 400); // после затухания
  }
  skipGoBtn.onclick = (e) => { e.stopPropagation(); if (skipState.kind) doSkip(skipState.kind, true); };
  skipWatchBtn.onclick = (e) => { e.stopPropagation(); if (skipState.kind) watchMark(skipState.kind, true); };
  function updateSkip() {
    const tm = video.currentTime || 0; const marks = marksNow();
    const kind = marks ? (['opening', 'ending'].find((k) => markActive(tm, marks[k])) || null) : null;
    if (kind !== skipState.kind) {
      skipState.kind = kind;
      if (skipState.dismissed !== kind) skipState.dismissed = null; // вышли из секции — снова предлагать
      skipState.countKind = null;
    }
    if (!kind || skipState.dismissed === kind) { if (skipRow.classList.contains('show')) hideSkipRow(); return; }
    const tgt = skipTarget(kind);
    watchLabel.textContent = kind === 'opening' ? 'Смотреть опенинг' : 'Смотреть эндинг';
    goLabel.textContent = tgt?.next ? `Следующая серия ${tgt.next.position}` : 'Пропустить';
    const wasShown = skipRow.classList.contains('show');
    skipRow.classList.add('show');
    if (!wasShown) {
      window.dispatchEvent(new CustomEvent('player-skip-shown', { detail: { btn: skipGoBtn, kind } }));
    }
    if (skipState.countKind !== kind) { // новый отсчёт: при входе в секцию и после смены настройки
      const now = performance.now();
      skipState.countKind = kind; skipState.elapsed = 0; skipState.last = now;
      skipState.lastMediaTime = video.currentTime || 0;
      skipState.lastAdvanceAt = now;
      cancelAnimationFrame(skipState.raf);
      skipState.raf = requestAnimationFrame(countdown);
    }
  }
  function countdown(now) {
    const kind = skipState.kind;
    if (!kind || skipState.dismissed === kind) return;
    const curTime = video.currentTime || 0;
    const dt = Math.min(250, Math.max(0, now - skipState.last));
    if (Math.abs(curTime - skipState.lastMediaTime) > 0.001) {
      skipState.lastMediaTime = curTime;
      skipState.lastAdvanceAt = now;
    }
    // При HLS + GPU-нагрузке (FrameGen/апскейл) Chromium часто держит readyState === 2 во время реального воспроизведения:
    // засчитываем прогресс 1:1, пока видео идёт (readyState >= 3 или currentTime двигался < 450 мс назад), и паузим при буферизации
    const advancing = !video.paused && !video.ended && (video.readyState >= 3 || (video.readyState >= 2 && (now - skipState.lastAdvanceAt) < 450));
    if (advancing) skipState.elapsed += dt;
    skipState.last = now;
    const auto = skipAuto(kind);
    const range = skipTarget(kind)?.range;
    const total = auto ? Math.min(SKIP_AUTO_MS, Math.max(1500, ((range ? range.end - curTime : 7) * 1000) + skipState.elapsed)) : WATCH_AUTO_MS;
    const pct = Math.min(100, (skipState.elapsed / total) * 100);
    goFill.style.width = auto ? `${pct}%` : '0%';
    // «Смотреть …» — без заливки: ряд сам прячется через 10 с, а заливка на ней выглядела, будто кнопка из
    // полупрозрачной становится сплошной. Заливка — только у «Пропустить», когда пропуск сработает сам
    watchFill.style.width = '0%';
    if (pct >= 100) { if (auto) doSkip(kind, false); else watchMark(kind, false); return; }
    skipState.raf = requestAnimationFrame(countdown);
  }

  // --- Индикаторы перемотки: круг 140px, иконка, «-10 секунд» ---
  const makeSeekInd = (side) => {
    const ripple = h('div', { class: 'seek-ripple' });
    const label = h('div', { class: 'seek-label' });
    const el = h('div', { class: `seek-ind ${side}` }, ripple,
      h('div', { class: 'seek-col' }, icon(side === 'left' ? 'ic_seek_backward' : 'ic_seek_forward', 'seek-ic'), label));
    ov.append(el);
    return { el, ripple, label, acc: 0, timer: null };
  };
  const seekInd = { left: makeSeekInd('left'), right: makeSeekInd('right') };
  // Накопленная перемотка (с шагом из настроек: 5, 10, 15, 20… с), через 800 мс — затухание 200 мс
  function showSeek(side, step = getSeekStep()) {
    const ind = seekInd[side];
    ind.acc += step;
    ind.label.textContent = t('format_seconds', side === 'left' ? '-' : '+', ind.acc);
    ind.el.classList.add('show');
    ind.ripple.classList.remove('pressed'); void ind.ripple.offsetWidth; ind.ripple.classList.add('pressed');
    clearTimeout(ind.timer);
    ind.timer = setTimeout(() => {
      ind.ripple.classList.remove('pressed');
      ind.el.classList.remove('show');
      ind.acc = 0;
    }, 800);
  }
  const seekWindowOpen = (side) => seekInd[side].el.classList.contains('show');

  // --- Индикатор ускорения: плашка «2x» сверху ---
  const speedText = h('span', { class: 'speed-text' });
  const speedInd = h('div', { class: 'speed-ind' }, speedText, icon('ic_player_rewind_fast', 'speed-ic'));
  ov.append(speedInd);
  const fmtSpeed = (f) => (f % 1 === 0 ? String(f) : f.toFixed(1).replace('.', ',')) + 'x';

  // Жесты плеера:
  //  • Одинарный тап на телефоне (или в режиме toggle-hud): МГНОВЕННО скрывает или показывает интерфейс (0 мс задержки,
  //    работает и на паузе, без фантомных mousemove, которые раньше сразу возвращали панель!).
  //  • Мышь на ПК (по умолчанию play-pause): клик — пауза/пуск, двойной клик по центру — полный экран, по краям — ±шаг.
  //  • Двойной тап по левым/правым 35%: ∓шаг с суммированием (и не оставляет панель открытой, если тап был по скрытому экрану).
  //  • Удержание 500 мс: скорость ×2; свайп по горизонтали: перемотка; щипок двумя пальцами: масштаб кадра.
  let lastClick = 0;
  let tapOpenedHud = false;
  let touchTap = false; let idleAtTap = false;
  let lastTouchAt = 0;
  let gestureAt = 0; // только что был свайп или щипок — его отпускание не тап

  function hideHud() {
    clearTimeout(idleTimer);
    if (menu) closeMenu();
    if (pop) pop.close();
    ov.classList.add('idle');
  }

  function handleStageClick(e) {
    if (isMini()) { setMini(false); return; } // клик по мини-плееру — развернуть
    if (locked) { showUnlock(); return; }
    if (menu || pop) return; // клик мимо меню только закрывает его
    if (holding || Date.now() - gestureAt < 380) return;
    const now = Date.now();
    const r = stage.getBoundingClientRect();
    const x = (e.clientX - r.left) / Math.max(1, r.width);
    const side = x < 0.35 ? 'left' : x > 0.65 ? 'right' : null;
    const step = getSeekStep();
    // пока индикатор перемотки виден, каждый тап на той же стороне сразу добавляет ещё шаг
    if (side && seekWindowOpen(side)) { seekBy(side === 'left' ? -step : step); showSeek(side, step); lastClick = 0; return; }
    const isTouchInput = touchTap || (Date.now() - lastTouchAt < 700);
    const useToggleHud = uiCfg.tapAction === 'toggle-hud' || (uiCfg.tapAction === 'auto' && isTouchInput);

    if (now - lastClick < 260) {
      // Двойной тап / клик
      lastClick = 0;
      if (side) {
        if (useToggleHud && tapOpenedHud) hideHud();
        seekBy(side === 'left' ? -step : step);
        showSeek(side, step);
      } else if (MOBILE) {
        if (useToggleHud && tapOpenedHud) hideHud();
        setFit((fit + 1) % 2, true); // на телефоне двойной тап по центру переключает Вписать ⇄ Заполнить
      } else {
        toggleFs();
      }
      return;
    }

    lastClick = now;
    if (useToggleHud) {
      // Мгновенное переключение видимости интерфейса в одно касание (без ожидания таймера!)
      tapOpenedHud = idleAtTap;
      if (idleAtTap) poke();
      else hideHud();
    } else {
      // ПК-режим (мышь): пауза/пуск после короткого окна ожидания двойного клика
      setTimeout(() => {
        if (lastClick !== now || holding) return;
        togglePlay();
      }, 260);
    }
  }
  stage.addEventListener('click', handleStageClick);
  // Тап по пустому фону верхней/нижней полосы (не по кнопкам и не по ползунку) тоже мгновенно убирает интерфейс
  for (const bar of [top, controls]) {
    bar.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') { touchTap = true; lastTouchAt = Date.now(); }
      else touchTap = false;
      idleAtTap = ov.classList.contains('idle');
    });
    bar.addEventListener('click', (e) => {
      if (e.target.closest('button, input, a, .seek, .p-chip, .p-chips, .party-btn')) return;
      handleStageClick(e);
    });
  }
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') { touchTap = true; lastTouchAt = Date.now(); }
    else touchTap = false;
    idleAtTap = ov.classList.contains('idle');
    clearTimeout(holdTimer);
    if (pc || locked) return; // в комнате скорость общая — удержание ×2 разогнало бы только себя
    holdTimer = setTimeout(() => {
      holding = true;
      prevRate = desiredRate;
      const f = prevRate * 2;
      video.playbackRate = f;
      speedText.textContent = fmtSpeed(f);
      speedInd.classList.add('show');
    }, 500);
  });
  const endHold = () => {
    clearTimeout(holdTimer);
    if (holding) {
      video.defaultPlaybackRate = prevRate;
      video.playbackRate = prevRate;
      speedInd.classList.remove('show');
      setTimeout(() => { holding = false; }, 350);
    }
  };
  stage.addEventListener('pointerup', (e) => { if (e.pointerType === 'touch') lastTouchAt = Date.now(); endHold(); });
  stage.addEventListener('pointerleave', endHold);

  // Пальцем (телефон): по горизонтали — перемотка, как в Anixart (PlayerGestureController): p — сдвиг пальца в % ширины,
  // перемотка — p²/25 с: четверть экрана — 25 с, половина — 1:40, вся ширина — 6:40. Пока ведёшь — видео на паузе
  // и плашка «+0:35 · 12:40», перематывает, когда палец отпустили, и играет дальше; двумя пальцами — щипок, режим кадра
  const fingers = new Map(); let swipe = null; let pinch = null;
  const spread = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const swipeTarget = (dx) => {
    const p = Math.trunc(Math.max(-100, Math.min(100, (dx / stage.clientWidth) * 100)));
    return Math.max(0, Math.min(video.duration - 1, swipe.from + Math.sign(p) * Math.floor((p * p) / 25)));
  };
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || isMini() || menu || locked) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 1) { swipe = { x: e.clientX, y: e.clientY, from: video.currentTime, on: false }; pinch = null; return; }
    swipe = null; endHold(); // второй палец — щипок, не свайп и не удержание
    if (fingers.size === 2) pinch = { d: spread() };
  });
  stage.addEventListener('pointermove', (e) => {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && fingers.size === 2) {
      const r = spread() / pinch.d;
      if (r > 1.15 && fit !== 1) { setFit(1, true); pinch.d = spread(); gestureAt = Date.now(); }
      else if (r < 0.87 && fit !== 0) { setFit(0, true); pinch.d = spread(); gestureAt = Date.now(); }
      return;
    }
    if (!swipe || holding || !video.duration) return;
    const dx = e.clientX - swipe.x; const dy = e.clientY - swipe.y;
    if (!swipe.on && Math.abs(dx) > 24 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      swipe.on = true; clearTimeout(holdTimer);
      swipe.resume = !video.paused && !pc; if (swipe.resume) video.pause();
    }
    if (!swipe.on) return;
    const to = swipeTarget(e.clientX - swipe.x); const d = to - swipe.from;
    hint(`${d < 0 ? '−' : '+'}${fmt(Math.abs(d))} · ${fmt(to)}`, 0);
    poke();
  });
  const fingerUp = (e) => {
    if (!fingers.delete(e.pointerId)) return;
    if (swipe?.on) {
      if (e.type === 'pointerup') video.currentTime = swipeTarget(e.clientX - swipe.x);
      if (swipe.resume) video.play().catch(() => {});
      hintEl.classList.remove('show');
      gestureAt = Date.now();
    }
    swipe = null;
    if (fingers.size < 2) { if (pinch) gestureAt = Date.now(); pinch = null; }
  };
  stage.addEventListener('pointerup', fingerUp);
  stage.addEventListener('pointercancel', fingerUp);

  // Скрытие элементов управления: задержка берётся из настроек интерфейса плеера (по умолчанию 2,5–3 с; 0 — не скрывать).
  // Наведение учитывается ТОЛЬКО для реальной мыши (pointerType === 'mouse'), полностью отсекая фантомные mousemove на Android/iOS!
  function poke(ms = uiCfg.hideDelay) {
    ov.classList.remove('idle');
    clearTimeout(idleTimer);
    if (ms === 0) return; // режим «Не скрывать автоматически» (скрывается только вручную по тапу)
    const delay = typeof ms === 'number' && ms > 0 ? ms : 2500;
    const hovered = () => matchMedia('(hover: hover)').matches && Date.now() - lastTouchAt > 800 && (controls.matches(':hover') || top.matches(':hover'));
    idleTimer = setTimeout(() => { if (!video.paused && !menu && !pop && !hovered() && !(msgHasSpinner && !msgHasText)) ov.classList.add('idle'); }, delay);
  }
  let lastPt = '';
  ov.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || Date.now() - lastTouchAt < 800) return;
    const pt = `${e.clientX},${e.clientY}`;
    if (pt !== lastPt) { lastPt = pt; poke(); }
  });

  // Хуки для пульта Android TV (tv.js)
  ov.__tvSeek = (sec, { mult = 1 } = {}) => {
    seekBy(sec);
    showSeek(sec < 0 ? 'left' : 'right', Math.abs(sec));
    if (mult > 1 && video.duration) {
      hint(`${sec < 0 ? '«' : '»'} ×${mult} · ${fmt(video.currentTime)}`, 1100);
    }
  };
  ov.__tvTogglePlay = () => { togglePlay(); poke(); };
  ov.__tvWake = (ms = 4500) => poke(ms);
  ov.__tvSkipBtn = () => (skipRow.classList.contains('show') ? skipGoBtn : null);
  ov.__tvNextEp = () => switchEpisode(1);
  ov.__tvPrevEp = () => switchEpisode(-1);
  ov.__tvOpenChips = () => {
    poke(6000);
    return pchips.querySelector('.p-eps:not(:disabled), .p-dub:not(:disabled), .p-chip:not(:disabled)') || gearBtn;
  };
  ov.__tvQuickMenu = (which = 'auto') => {
    if (locked) return false;
    closeMenu();
    poke(6000);
    const epChip = pchips.querySelector('.p-eps:not(:disabled)');
    const dubChip = pchips.querySelector('.p-dub:not(:disabled)');
    if (which === 'episodes' && epChip) { pop?.close(); openEpsMenu(epChip); return true; }
    if (which === 'dub' && dubChip) { pop?.close(); openDubMenu(dubChip); return true; }
    if (pop?.el) {
      const wasEps = pop.el.classList.contains('pop-eps');
      pop.close();
      if (wasEps && dubChip) { openDubMenu(dubChip); return true; }
      return true;
    }
    if (epChip) { openEpsMenu(epChip); return true; }
    if (dubChip) { openDubMenu(dubChip); return true; }
    gearBtn.click();
    return true;
  };
  ov.__tvBack = () => {
    if (locked) { setLock(false); return true; }
    if (menu) { closeMenu(); return true; }
    if (pop) { pop.close(); return true; }
    if (skipRow.classList.contains('show') && skipState.kind && document.activeElement && skipRow.contains(document.activeElement)) {
      watchMark(skipState.kind, false);
      return true;
    }
    if (!ov.classList.contains('idle') && !video.paused) { clearTimeout(idleTimer); ov.classList.add('idle'); return true; }
    close();
    return true;
  };

  function stepSpeed(delta) {
    const baseRate = pc ? video.playbackRate : desiredRate;
    const curIdx = SPEEDS.reduce((best, s, i) => (Math.abs(s - baseRate) < Math.abs(SPEEDS[best] - baseRate) ? i : best), 3);
    const nextIdx = Math.max(0, Math.min(SPEEDS.length - 1, curIdx + delta));
    const s = SPEEDS[nextIdx];
    applySpeed(s, nextIdx);
    hint(`Скорость: ${speedName(s)}`);
    refreshMenu();
  }

  function skipOpeningAction() {
    if (skipState.kind && skipState.dismissed !== skipState.kind) {
      doSkip(skipState.kind, true);
      return;
    }
    const rew = prefs.get('PLAYER_REWIND_TIME') || 85;
    seekBy(rew);
    hint(`+${fmt(rew)}`);
  }

  function toggleFrameGen() {
    if (!has.framegen) return;
    if (fg.mode === 'off') {
      const m = prefs.get('FRAMEGEN_LAST') || 'auto';
      fg.setMode(m);
      syncSplit(splitVal);
      toast(`Генератор кадров: ${FG_MODE_LABEL[m] || m}`);
    } else {
      prefs.set('FRAMEGEN_LAST', fg.mode);
      fg.setMode('off');
      syncSplit(splitVal);
      toast('Генератор кадров выключен');
    }
    refreshMenu();
  }

  function setHoldOriginalBoth(v) {
    if (up.mode !== 'off') up.setHoldOriginal(v);
    if (fg.mode !== 'off') fg.setHoldOriginal(v);
    placeSplit();
  }

  function onKey(e) {
    if (isMini() || inPip()) return; // свёрнутый (и ушедший в PiP) плеер клавиши у приложения не забирает
    if (e.defaultPrevented) return;
    if (locked) { if (e.key === 'Escape') setLock(false); e.preventDefault(); return; } // «Назад» — снять блокировку
    if (e.target && /input|textarea/i.test(e.target.tagName) && e.target !== volume) return;
    if (document.querySelector('.backdrop:not(.closing)')) return; // открыт диалог (например, «Продолжить?») — клавиши его
    // На мобильных клавиши плеера включаются автоматически при подключённой физической клавиатуре (или кнопках медиа)
    if (MOBILE && e.code && !/^Unidentified$/.test(e.code)) markHardwareKeyboard();
    if (!hasKeyboard() && e.key !== 'Escape' && !/^Media/.test(e.key || '')) return;
    // В режиме TV, когда панель видна и фокус на кнопке/меню, стрелки отдаём tv.js (кроме закрытия и хоткеев букв)
    if (document.documentElement.classList.contains('tv-mode') && !ov.classList.contains('idle') && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return;

    const action = matchPlayerAction(e);
    if (!action) return;
    const step = getSeekStep();
    switch (action) {
      case 'playPause': togglePlay(); e.preventDefault(); break;
      case 'seekBack': seekBy(-step); showSeek('left', step); e.preventDefault(); break;
      case 'seekForward': seekBy(step); showSeek('right', step); e.preventDefault(); break;
      case 'skipOpening': skipOpeningAction(); e.preventDefault(); break;
      case 'nextEpisode': switchEpisode(1); e.preventDefault(); break;
      case 'prevEpisode': switchEpisode(-1); e.preventDefault(); break;
      case 'volUp': fx.setVolume(fx.volume + 0.05); volume.value = fx.volume; e.preventDefault(); break;
      case 'volDown': fx.setVolume(fx.volume - 0.05); volume.value = fx.volume; e.preventDefault(); break;
      case 'mute': fx.setMuted(!fx.muted); e.preventDefault(); break;
      case 'fullscreen': toggleFs(); e.preventDefault(); break;
      case 'pip': togglePip(); e.preventDefault(); break;
      case 'speedDown': stepSpeed(-1); e.preventDefault(); break;
      case 'speedUp': stepSpeed(1); e.preventDefault(); break;
      case 'upscale': if (has.upscale) { toggleUpscale(); e.preventDefault(); } break;
      case 'framegen': if (has.framegen) { toggleFrameGen(); e.preventDefault(); } break;
      case 'holdOriginal': if (!e.repeat && (up.mode !== 'off' || fg.mode !== 'off')) { setHoldOriginalBoth(true); e.preventDefault(); } break;
      case 'close':
        if (menu) { closeMenu(); e.preventDefault(); }
        else if (pop) { pop.close(); e.preventDefault(); }
        else if (!document.fullscreenElement) { close(); e.preventDefault(); }
        break;
      default: return;
    }
    poke();
  }

  // U — вкл/выкл улучшения (включает последний выбранный режим, по умолчанию «Авто»); C (удерживать) — оригинал
  function toggleUpscale() {
    if (up.mode === 'off') { const m = prefs.get('UPSCALE_LAST') || 'auto'; up.setMode(m); syncSplit(splitVal); toast(`Улучшение картинки: ${UP_MODE[m]}`); }
    else { prefs.set('UPSCALE_LAST', up.mode); up.setMode('off'); syncSplit(splitVal); toast('Улучшение картинки выключено'); }
    refreshMenu();
  }
  const onKeyUp = (e) => { if (matchesActionCode(e, 'holdOriginal')) setHoldOriginalBoth(false); };
  const onBlur = () => setHoldOriginalBoth(false);
  const onPrefsChanged = (ev) => {
    paintKeyHints();
    const key = ev?.detail?.key;
    if (key === 'SELECTED_PLAYER_SPEED') {
      const next = SPEEDS[prefs.get('SELECTED_PLAYER_SPEED') ?? 3] || 1;
      applySpeed(next);
      refreshMenu();
    } else if (key === 'SELECTED_VIDEO_QUALITY_V2') {
      pickedQuality = null;
      sessionPickedQuality = null;
      refreshMenu();
    }
  };

  const onPlayerUiChanged = (ev) => { applyPlayerUi(ev?.detail || getPlayerUi()); };

  function close() {
    loadSeq++;
    abortSkipRequests(true);
    if (pendingMeta) { video.removeEventListener('loadedmetadata', pendingMeta); pendingMeta = null; }
    if (active === me) active = null;
    savePosition(true);
    exitPip('close');
    for (const a of ['nexttrack', 'previoustrack', 'seekbackward', 'seekforward']) setAction(a, null);
    if (session) session.metadata = null;
    window.removeEventListener('app-leaving', onAppLeaving);
    window.removeEventListener('player-prefs-changed', onPrefsChanged);
    window.removeEventListener('player-ui-changed', onPlayerUiChanged);
    window.removeEventListener('online', onNetOnline);
    window.removeEventListener('offline', onNetOffline);
    window.removeEventListener('sw-net-status', onSwNetStatus);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('resize', placeSplit);
    window.removeEventListener('resize', onGeoChange);
    window.removeEventListener('orientationchange', onGeoChange);
    window.removeEventListener('viewport-orientation-changed', onGeoChange);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    video.removeEventListener('loadedmetadata', onMetaGeo);
    video.removeEventListener('resize', onGeoChange);
    if (window.__anixResume === onResumeHost) delete window.__anixResume;
    splitRo.disconnect();
    ctrlRo?.disconnect();
    skipProbe.dispose();
    freezeWatchdog.dispose();
    fg.destroy();
    up.destroy();
    sharpen?.dispose(); a4k?.dispose(); clearInterval(a4kWatch); clearInterval(stallWatch);
    fx.destroy();
    rp.stop();
    offParty(); if (pc) pc.unbind(); // из комнаты не выходим: плеер можно открыть снова
    teardownMedia();
    if (cur?.res?._offlineRevoke) {
      try { cur.res._offlineRevoke(); } catch { /* ignore */ }
      cur.res._offlineRevoke = null;
    }
    clearTimeout(idleTimer);
    clearTimeout(holdTimer);
    clearTimeout(hintTimer);
    clearTimeout(unlockTimer);
    clearTimeout(prewarmNextTimer);
    clearTimeout(epIndTimer);
    clearEpFade();
    try { epIndAnim?.cancel?.(); } catch { /* ignore */ }
    epIndAnim = null;
    clearTimeout(seekInd.left.timer);
    clearTimeout(seekInd.right.timer);
    cancelAnimationFrame(skipState.raf);
    if (fitRaf) { cancelAnimationFrame(fitRaf); fitRaf = 0; }
    if (splitRaf) { cancelAnimationFrame(splitRaf); splitRaf = 0; }
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    document.documentElement.classList.remove('player-full');
    ov.remove();
    window.dispatchEvent(new CustomEvent('player-closed', { detail: { releaseId: release.id } }));
  }

  const onMetaGeo = () => syncVideoGeometry(false);
  const onGeoChange = () => syncVideoGeometry(false);
  const onVisibilityChange = () => {
    if (!document.hidden && ov.isConnected) {
      freezeWatchdog.reset();
      resetStall();
      syncVideoGeometry(false);
    }
  };
  const onResumeHost = () => {
    if (!ov.isConnected) return;
    freezeWatchdog.reset();
    resetStall();
    syncVideoGeometry(false);
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
  window.addEventListener('resize', onGeoChange, { passive: true });
  window.addEventListener('orientationchange', onGeoChange, { passive: true });
  window.addEventListener('viewport-orientation-changed', onGeoChange);
  document.addEventListener('visibilitychange', onVisibilityChange);
  video.addEventListener('loadedmetadata', onMetaGeo);
  video.addEventListener('resize', onGeoChange);
  window.__anixResume = onResumeHost;
  window.addEventListener('player-prefs-changed', onPrefsChanged);
  window.addEventListener('player-ui-changed', onPlayerUiChanged);
  const onAppLeaving = () => savePosition(true);
  window.addEventListener('app-leaving', onAppLeaving); // закрывают окно, свернули приложение (sync.js) — место сейчас
  applyPlayerUi(uiCfg);
  if (!keepMini) document.documentElement.classList.add('player-full');
  document.body.append(ov);
  ov.focus();
  poke();
  partyBind();
  load(idx, resolved, startAt);
  // Другое аниме в том же окне: меняем тайтл, серии и озвучку и грузим серию — как переход к следующей серии
  function replace(o) {
    savePosition(true);
    release = o.release; episodes = o.episodes; sort = o.sort || 1; dub = o.dub; typeId = o.typeId;
    partyContent = o.partyContent || null;
    dubSwitchState = null;
    typeIcon = null; iconFor = null; // другое аниме или озвучка — логотип заново
    rp.setRelease(release, dub);
    if (!o.keepMini) setMini(false);
    load(o.index, o.resolved, o.startAt);
    return me;
  }
  const me = { close, replace };
  active = me;
  return me;
}

// Сторонний плеер (на ПК — mpv/VLC через локальный сервер). Качество — то, что уже шло во встроенном плеере
// (переключили из него), иначе — общая настройка «Приоритет качества»; start (с) — продолжить с этого места,
// не задан — с сохранённого (как «Продолжить?» встроенного: спросить внутри mpv/VLC нечем), 0 — с начала
export async function openThirdParty(ep, release, res, { quality, start } = {}) {
  const q = resolveQuality(Object.keys(res.qualities), quality || sessionPickedQuality);
  const title = `${release.title_ru} — ${ep.name || `${ep.position} серия`}`;
  const rid = ep.releaseId ?? release.id;
  if (start == null) {
    const local = db.getEpisode(rid, ep.sourceId, ep.position);
    const saved = local && local.playbackPosition > 0 ? local.playbackPosition : db.positionAnySource(rid, ep.position);
    start = saved > 0 ? saved / 1000 : 0;
  }
  const r = await fetch('/external', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: res.qualities[q], referer: res.referer, cookie: res.cookie, title, player: prefs.get('THIRD_PARTY_PLAYER_PATH'), start }),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) { toast(j.error || t('msg_external_player_not_found')); return; }
  if (j.id) trackExternal(j.id, rid, ep);
}
// Место в стороннем плеере — как у встроенного (savePosition): сервер опрашивает mpv/VLC, мы забираем раз в 5 с,
// пока плеер открыт. Закрыли плеер — последнее место, «Продолжить» на странице аниме и синхронизация (player-closed)
function trackExternal(id, rid, ep) {
  let last = null;
  const tick = async () => {
    let s = null;
    try { s = await (await fetch(`/external/status?id=${encodeURIComponent(id)}`)).json(); } catch { /* сервер не ответил — больше не опрашиваем */ }
    if (s?.pos > 5 && s.dur > 0 && s.pos !== last) {
      last = s.pos;
      const ms = Math.floor(s.pos * 1000); const dur = Math.floor(s.dur * 1000);
      db.putEpisode(rid, ep.sourceId, ep.position, { playbackPosition: ms + 5000 >= dur ? -1 : ms, isWatched: true, duration: dur, savedAt: Date.now() });
    }
    if (s && !s.done) setTimeout(tick, 5000);
    else window.dispatchEvent(new CustomEvent('player-closed', { detail: { releaseId: rid } }));
  };
  setTimeout(tick, 5000);
}
