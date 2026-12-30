// Строки приложения (strings.json), настройки (localStorage)
// и локальная БД просмотра: отметки серий и последняя просмотренная серия.

import { has } from './platform.js';
import { mergeRelease, epKey } from './sync-merge.js';

let R = { strings: {}, plurals: {}, arrays: {} };
const STR_CACHE_KEY = 'anixart.strings.v1';
export async function loadStrings() {
  try {
    const cached = sessionStorage.getItem(STR_CACHE_KEY);
    if (cached) {
      const parsed = JSON.parse(cached);
      if (parsed && parsed.strings) {
        R = parsed;
        // Тихое фоновое обновление на случай смены версии
        fetch('/strings.json').then((r) => (r.ok ? r.text() : null)).then((txt) => {
          if (!txt || txt === cached) return;
          try { R = JSON.parse(txt); sessionStorage.setItem(STR_CACHE_KEY, txt); } catch { /* ignore */ }
        }).catch(() => {});
        return;
      }
    }
  } catch { /* sessionStorage unavailable */ }
  const r = await fetch('/strings.json');
  if (!r.ok) throw new Error(`strings HTTP ${r.status}`);
  const txt = await r.text();
  try { R = JSON.parse(txt); } catch (e) { throw new Error(`strings parse failed: ${e.message}`); }
  try { sessionStorage.setItem(STR_CACHE_KEY, txt); } catch { /* quota */ }
}

function format(s, args) {
  let i = 0;
  return s.replace(/%(?:(\d+)\$)?([sd]|\.\d+f)/g, (_, n, type) => {
    const v = n ? args[Number(n) - 1] : args[i++];
    if (type.endsWith('f')) return Number(v).toFixed(Number(type.slice(1, -1)));
    return v == null ? '' : String(v);
  }).replace(/%%/g, '%');
}

export function t(key, ...args) {
  const s = R.strings[key];
  if (s == null) return key;
  return args.length ? format(s, args) : s.replace(/%%/g, '%');
}

export function tp(key, n, ...args) {
  const p = R.plurals[key];
  if (!p) return String(n);
  const a = Math.abs(n) % 100; const b = a % 10;
  const q = a > 10 && a < 20 ? 'many' : b > 1 && b < 5 ? 'few' : b === 1 ? 'one' : 'many';
  const s = p[q] ?? p.other ?? p.many ?? Object.values(p)[0];
  return format(s, args.length ? args : [n]);
}

export function arr(name) { return R.arrays[name] || []; }

// ---------------- Prefs ----------------
const PREFIX = 'anixart.pref.';
const DEFAULTS = {
  SELECTED_PLAYER: 2, // 0 спрашивать перед каждой серией, 1 веб, 2 встроенный, 3 сторонний
  LAST_SELECTED_PLAYER: 2,
  SKIP_OPENING: null, // пропуск опенинга и эндинга во встроенном плеере: 'auto' | 'watch' | null (спрашивать)
  SKIP_ENDING: null,
  SKIP_FILLERS: false, // «следующая серия» перескакивает филлеры (плеер, «Смотреть N серию», «⏭»)
  UPSCALE_MODE: 'off', // улучшение картинки (апскейл нейросетью): 'off' | 'auto' | 'fast' | 'quality' | 'max'
  UPSCALE_TARGET: 'auto', // разрешение: 'auto' (под окно) | '1080' | '1440' | '2160'
  UPSCALE_LAST: 'auto', // режим, который включает клавиша U
  UPSCALE_GPU: null, // замер видеокарты: { key, tput } — умножений в секунду
  UPSCALE_TRT: true, // ускорение NVIDIA (TensorRT), когда его библиотеки установлены
  UPSCALE_SHARP: 'normal', // «Резкость»: 'soft' | 'normal' | 'sharp' — вариант той же модели (DN / Sharp1 / DS)
  UPSCALE_PICK: null, // пресет ручного уровня по классам исходника: { tier: { sd|hd|fhd: id } }
  UPSCALE_BENCH: null, // замеры бенчмарка (upscale/bench.js)
  // улучшение звука во встроенном плеере (audio.js): выравнивание громкости, чёткий голос, объёмный звук для наушников
  AUDIO_LEVEL: false,
  AUDIO_VOICE: false,
  AUDIO_SURROUND: false,
  DISCORD_PRESENCE: false, // статус «Смотрит …» в Discord (discord.js): включает сам пользователь в настройках
  SELECTED_PLAYER_SPEED: 3,
  PHONE_NOTIFY: true, // телефон: уведомления Anixart системными (push.js, NotifyJob.kt)
  PLAYER_REWIND_TIME: 85, // кнопка «перемотать опенинг», когда у серии нет меток (как в Anixart: рекомендуется 1:25)
  PLAYER_SHARPEN: 'off', // телефон: улучшение картинки (sharpen.js) — off | soft | strong; включает сам пользователь
  PLAYER_LANDSCAPE_ONLY: true, // телефон: плеер только горизонтально; выкл — поворачивается за телефоном
  WATCHED_TIME_FORMAT: 'days', // время просмотра в профиле: 'days' (~ 3 дня 4 часа) | 'hours' (~ 76 часов)
  COMPACT_NAV: false, // телефон: нижнее меню без подписей
  PLAYER_FIT: 'contain', // кадр во встроенном плеере на телефоне: 'contain' (вписать) | 'cover' (заполнить) | 'fill' (растянуть)
  AUTO_PLAY: false,
  SELECTED_VIDEO_QUALITY_V2: 0, // приоритет качества во встроенном плеере: 0 — максимально доступное
  IS_REMEMBERING_TYPE_SOURCE: true,
  SYNC_HISTORY: true, // история просмотра (серия, озвучка, место) — общая для устройств аккаунта (sync.js, cloud/sync)
  // «Альтернативное соединение» / «Режим экономии ресурсов»
  FORCE_SHOULD_USE_MIRROR_URLS: false,
  SHOULD_USE_MIRROR_URLS: false,
  ECONOMY_MODE: false,
  REDUCED_FX: false,
  UI_ANIMATIONS: true, // плавные анимации переходов, панелей и графиков (отключается без перезапуска)
  UI_SCALE: 100, // масштаб интерфейса в процентах (80–130) для всех платформ
  // Навигация, карточки, Жидкое стекло и зимнее оформление
  NAV_LAYOUT: 'auto', // 'auto' | 'side' | 'bottom' | 'dock' | 'capsule' | 'top'
  NAV_SIZE: 'normal', // 'compact' | 'normal' | 'large' (обратная совместимость)
  NAV_SCALE: 100, // гибкий размер панели навигации в процентах (70–140)
  CARD_SIZE: 'normal', // 'compact' | 'normal' | 'large' (обратная совместимость)
  CARD_SCALE: 100, // гибкий размер карточек аниме в процентах (65–145)
  NAV_TABS: null, // пользовательский порядок и видимость кнопок панели: [{ tab, hidden }]
  NAV_TABS_CAPSULE: null, // отдельный список кнопок для капсульного дока (по умолчанию «Профиль» скрыт, т.к. есть в шапке)
  QUICK_CONTINUE: true, // плавающая панель «Продолжить просмотр»
  QUICK_CONTINUE_DISMISSED: '', // ключ скрытой записи (показывается снова при просмотре новой серии)
  QUICK_CONTINUE_POS: 'auto', // 'auto' | 'bottom-right' | 'bottom-center' | 'bottom-left' | 'top-right' | 'top-center' | 'top-left'
  QUICK_CONTINUE_SCALE: 100, // отдельный размер капсулы в % (75–135), не зависит от масштаба интерфейса
  QUICK_CONTINUE_PINNED: true, // true — закреплена открытой; false — прячется к краю и выезжает по наведению/тапу/свайпу
  QUICK_STRIP_ENABLED: true, // быстрая лента закладок (на всех платформах, включая вертикальные телефоны)
  QUICK_STRIP_LIST: '1', // список для быстрой ленты: '1' Смотрю, '2' В планах, '3' Просмотрено, '4' Отложено, '5' Брошено, 'fav' Избранное
  QUICK_STRIP_POS: 'auto', // 'auto' | 'left' | 'right' | 'bottom' | 'top'
  QUICK_STRIP_SCALE: 100, // отдельный размер ленты в % (75–140), не зависит от масштаба интерфейса
  QUICK_STRIP_PINNED: false, // false — выезжающий стеклянный язычок у края; true — закреплена открытой
  GLASS_PRESET: 'auto', // 'auto' | 'off' | 'soft' | 'liquid' | 'custom'
  GLASS_BLUR: 18, // 0..40 px
  GLASS_ALPHA: 42, // 10..90 %
  GLASS_REFRACT: 66, // 0..100 %
  GLASS_SAT: 175, // 100..220 %
  GLASS_TINT: 'none', // 'none' (бесцветное) или hex '#rrggbb'
  GLASS_TINT_STRENGTH: 28, // 0..80 % интенсивность оттенка стекла
  LICENSE_ACCEPT_ALL: false, // принимать уведомления о лицензии/регионе сразу для всех тайтлов
  WINTER_MODE: 'auto', // обратная совместимость: 'auto' | 'on' | 'off'
  SEASON_MODE: 'auto', // 'auto' | 'winter' | 'spring' | 'summer' | 'autumn' | 'off'
  TV_MODE: 'auto', // 'auto' | 'on' | 'off'
  TV_HINTS: true, // компактная строка подсказок кнопок пульта в режиме Android TV
  // Генератор кадров (framegen.js): работает отдельно или в связке с апскейлером
  FRAMEGEN_MODE: 'off', // 'off' | 'auto' | 'x2' | '60' | 'display'
  FRAMEGEN_LAST: 'auto', // режим, который включает горячая клавиша генератора кадров
  FRAMEGEN_SMOOTHNESS: 'balanced', // 'balanced' | 'smooth' | 'sharp'
  // Перемотка с шагом 5 с (5, 10, 15, 20, ...) и переназначаемые клавиши плеера (hotkeys.js)
  PLAYER_SEEK_STEP: 10,
  PLAYER_HOTKEYS: null,
  PLAYER_UI_CONFIG: null,
  PLAYER_UI_TEMPLATES: { list: [], updatedAt: 0 },
  // AI-помощник: провайдер (Google Gemini по умолчанию, Claude на ПК, либо любой свой), модель и глубина рассуждений
  AI_PROVIDER_ID: 'gemini',
  AI_GEMINI_MODEL: 'gemini-4-hydrogen',
  AI_CUSTOM_PROVIDERS: [],
  AI_MODEL: 'sonnet',
  AI_EFFORT: 'medium',
  WEB_PLAYER_AD_BLOCK_ENABLED: true,
  EXTENDED_MODE: true,
  // из config/toggles
  IFRAME_EMBED_URL: 'https://anixmirai.com/iframe?url=',
  SIBNET_RAND_USER_AGENT: false,
  SIBNET_USER_AGENT: '',
  THIRD_PARTY_PLAYER_PATH: '',
  // Загрузки оффлайн-серий (downloads/manager.js, downloads/ui.js)
  DOWNLOAD_METHOD: 'ask', // 'ask' | 'builtin' | 'system' | 'external' | 'both'
  DOWNLOAD_QUALITY: 'highest', // 'lowest' | 'highest' | '360p' | '480p' | '720p' | '1080p' | '1440p' | '2160p'
  DOWNLOAD_ASK_QUALITY: true,
  DOWNLOAD_CONCURRENCY: 2, // 1..3
  DOWNLOAD_RAYS: 'auto', // 'auto' | 4 | 8 | 12 | 16 (потоков на одну серию)
  DOWNLOAD_ADAPTIVE_HOST: true, // адаптивное снижение потоков при 429/503/сбоях хоста
  DOWNLOAD_EXPORT_DIR: '',
};

const prefCache = new Map();
const prefRawSnap = new Map();
const dbCache = new Map();
const dbRawSnap = new Map();
let epIndexSource = null;
let epByRelease = new Map(); // releaseId → Map<epFullKey, Episode>
try {
  window.addEventListener('storage', (e) => {
    if (!e.key) {
      prefCache.clear(); prefRawSnap.clear(); dbCache.clear(); dbRawSnap.clear(); epIndexSource = null; epByRelease.clear();
      try { applyTheme(); } catch { /* ignore */ }
      try { window.dispatchEvent(new CustomEvent('pref-storage-changed', { detail: { key: '*' } })); } catch { /* ignore */ }
      return;
    }
    if (e.key === 'anixart.theme') {
      try { applyTheme(); } catch { /* ignore */ }
      return;
    }
    if (e.key.startsWith(PREFIX)) {
      const k = e.key.slice(PREFIX.length);
      prefCache.delete(k);
      prefRawSnap.delete(k);
      try { window.dispatchEvent(new CustomEvent('pref-storage-changed', { detail: { key: k } })); } catch { /* ignore */ }
    }
    dbCache.delete(e.key);
    dbRawSnap.delete(e.key);
    if (e.key === 'anixart.db.episodes') { epIndexSource = null; epByRelease.clear(); }
  });
} catch { /* non-browser */ }

export const prefs = {
  get(key) {
    try {
      const v = localStorage.getItem(PREFIX + key);
      if (prefCache.has(key) && prefRawSnap.get(key) === v) return prefCache.get(key);
      const val = v == null ? DEFAULTS[key] : JSON.parse(v);
      prefCache.set(key, val);
      prefRawSnap.set(key, v);
      return val;
    } catch { return DEFAULTS[key]; }
  },
  set(key, value) {
    prefCache.set(key, value);
    try {
      const raw = JSON.stringify(value);
      localStorage.setItem(PREFIX + key, raw);
      prefRawSnap.set(key, raw);
    } catch { /* ignore */ }
  },
  applyToggles(tg) {
    if (!tg) return;
    const map = {
      iframeEmbedUrl: 'IFRAME_EMBED_URL',
      sibnetRandUserAgent: 'SIBNET_RAND_USER_AGENT', sibnetUserAgent: 'SIBNET_USER_AGENT',
    };
    for (const [k, p] of Object.entries(map)) if (tg[k] !== undefined && tg[k] !== null && tg[k] !== '') this.set(p, tg[k]);
  },
  sibnetUA() {
    if (!this.get('SIBNET_RAND_USER_AGENT')) return '';
    return this.get('SIBNET_USER_AGENT') || '';
  },
};

// Плеер выбирается чипом над списком серий, а не диалогом перед каждой серией. В прежнем диалоге галочка
// «Спрашивать всегда» стояла по умолчанию — такой сохранённый выбор один раз меняем на последний плеер
// (спрашивать по-прежнему можно, выбрав это в настройках)
try {
  if (!localStorage.getItem(`${PREFIX}PLAYER_ASK_MIGRATED`)) {
    if (prefs.get('SELECTED_PLAYER') === 0) prefs.set('SELECTED_PLAYER', prefs.get('LAST_SELECTED_PLAYER') || 2);
    prefs.set('PLAYER_ASK_MIGRATED', true);
    for (const k of ['IS_REMEMBERING_SKIP_THIRD_PARTY_PLATFORM', 'IS_ASKED_SKIP_THIRD_PARTY_PLATFORM', 'SEARCH_VIDEO_TPP', 'COUNT_SKIP_STREAMING_PLATFORM']) localStorage.removeItem(PREFIX + k);
  }
} catch { /* storage недоступен */ }
// Стороннего плеера на Android нет (platform.js) — вместо него встроенный
if (!has.externalPlayer) for (const k of ['SELECTED_PLAYER', 'LAST_SELECTED_PLAYER']) if (prefs.get(k) === 3) prefs.set(k, 2);

// по умолчанию — тёмная; светлую или «как в системе» выбирают в настройках (выбор хранится в anixart.theme)
export const DEFAULT_THEME = 'dark';
export function theme() {
  try { return localStorage.getItem('anixart.theme') || DEFAULT_THEME; } catch { return DEFAULT_THEME; }
}
export function setTheme(v) {
  try { localStorage.setItem('anixart.theme', v); } catch { /* ignore */ }
  applyTheme();
}
export function applyTheme() {
  const v = theme();
  const dark = v === 'dark' || (v === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

// ---------------- Локальная БД ----------------
function load(key, def) {
  try {
    const raw = localStorage.getItem(key);
    if (dbCache.has(key) && dbRawSnap.get(key) === raw) return dbCache.get(key);
    const parsed = raw ? (JSON.parse(raw) ?? def) : def;
    dbCache.set(key, parsed);
    dbRawSnap.set(key, raw);
    if (key === 'anixart.db.episodes') { epIndexSource = null; epByRelease.clear(); }
    return parsed;
  } catch { return def; }
}
function save(key, v) {
  dbCache.set(key, v);
  try {
    const raw = JSON.stringify(v);
    localStorage.setItem(key, raw);
    dbRawSnap.set(key, raw);
  } catch { /* ignore */ }
}

function indexEpisode(k, e) {
  if (!e || e.releaseId == null) return;
  let bucket = epByRelease.get(e.releaseId);
  if (!bucket) { bucket = new Map(); epByRelease.set(e.releaseId, bucket); }
  bucket.set(k, e);
}

function ensureEpIndex(all) {
  if (epIndexSource === all) return epByRelease;
  epByRelease = new Map();
  for (const [k, e] of Object.entries(all)) indexEpisode(k, e);
  epIndexSource = all;
  return epByRelease;
}

function episodesOfRelease(r) {
  const all = load('anixart.db.episodes', {});
  const bucket = ensureEpIndex(all).get(r);
  return bucket ? bucket.values() : [];
}

// Серия досмотрена, если до конца осталось меньше этого (когда источник не отметил эндинг)
const FINISH_LEFT_MS = 120000;

// Изменилась история просмотра аниме (серия, место, последняя серия) — синхронизация с другими устройствами (sync.js)
let watchChanged = null;
export function onWatchChange(fn) { watchChanged = fn; }
// keys — что изменилось: ключи серий («источник:номер», sync-merge.js) и «last» — последняя серия. Сбой синхронизации
// не должен мешать сохранению — его глушим
const changed = (r, keys) => { try { watchChanged?.(r, keys); } catch { /* синхронизация — не повод терять запись */ } };
// Время изменения записей (at) — по часам сервера синхронизации: у устройств часы расходятся, а свежесть
// сравнивается между ними. Поправку (сервер минус свои часы) выставляет sync.js по ответам сервера
let clockSkew = 0;
export function setSyncClock(skew) { clockSkew = skew; }
const stamp = () => Date.now() + clockSkew;

export const db = {
  // Episode(releaseId, sourceId, position, playbackPosition, isWatched, duration, endingStart, finished).
  // isWatched — отметка «просмотрено» (ставится при запуске, как на сервере); досмотрена ли — progress().
  // at — время изменения (мс): при синхронизации побеждает более свежая запись
  episodeKey: (r, s, p) => `${r}:${s}:${p}`,
  episodes() { return load('anixart.db.episodes', {}); },
  getEpisode(r, s, p) { return this.episodes()[this.episodeKey(r, s, p)] || null; },
  putEpisode(r, s, p, patch) {
    const all = this.episodes();
    ensureEpIndex(all);
    const k = this.episodeKey(r, s, p);
    const next = { releaseId: r, sourceId: s, position: p, playbackPosition: 0, isWatched: false, ...(all[k] || {}), ...patch, at: stamp() };
    all[k] = next;
    indexEpisode(k, next);
    save('anixart.db.episodes', all);
    changed(r, [epKey(s, p)]);
    return next;
  },
  // Место в серии в любой озвучке: в этой озвучке серию не начинали, а в другой смотрели — продолжить с того же
  // места (номер серии один и тот же). Последнее по времени (savedAt), у старых записей — самое дальнее
  positionAnySource(r, p) {
    let best = null;
    for (const e of episodesOfRelease(r)) {
      if (e.position !== p || !(e.playbackPosition > 0)) continue;
      if (!best || (e.savedAt || 0) > (best.savedAt || 0) || ((e.savedAt || 0) === (best.savedAt || 0) && e.playbackPosition > best.playbackPosition)) best = e;
    }
    return best ? best.playbackPosition : 0;
  },
  watchedOf(r, s) {
    const out = {};
    for (const e of episodesOfRelease(r)) if (e.sourceId === s && e.isWatched) out[e.position] = e.playbackPosition || 0;
    return out;
  },
  // Самая дальняя серия после pos, отмеченная просмотренной не здесь — пришла с сервера (смотрели на телефоне) или
  // отмечена вручную — и не раньше since (сек: время последней серии; отметку старше её — пересмотр с начала — не
  // берём). Серии, которые запускали здесь (startedAt, место, savedAt), не в счёт. Отметки без времени (до markedAt) —
  // только в источнике последней серии (sourceId): так приходят отметки с сервера, а свои в другой озвучке — нет
  markedAfter(r, pos, since, sourceId) {
    let best = 0;
    for (const e of episodesOfRelease(r)) {
      if (!e.isWatched || e.position <= pos || e.startedAt || e.savedAt || e.playbackPosition || e.finished) continue; // место или −1 («до конца») — смотрели здесь
      if (e.markedAt != null ? e.markedAt < since : e.sourceId !== sourceId) continue;
      if (e.position > best) best = e.position;
    }
    return best || null;
  },
  // Отметки всего аниме — в любой озвучке и источнике (номер серии один и тот же)
  watchedOfRelease(r) {
    const out = new Set();
    for (const e of episodesOfRelease(r)) if (e.isWatched) out.add(e.position);
    return out;
  },
  setAllWatched(r, s, positions, watched) {
    const all = this.episodes();
    ensureEpIndex(all);
    for (const p of positions) {
      const k = this.episodeKey(r, s, p);
      const next = { releaseId: r, sourceId: s, position: p, playbackPosition: 0, ...(all[k] || {}), isWatched: watched, at: stamp() };
      if (!watched) Object.assign(next, { playbackPosition: 0, finished: false });
      all[k] = next;
      indexEpisode(k, next);
    }
    save('anixart.db.episodes', all);
    changed(r, positions.map((p) => epKey(s, p)));
  },
  // Снять отметку серии во всех источниках аниме; возвращает источники, где она стояла (снять и на сервере)
  unwatchEverywhere(r, p) {
    const all = this.episodes(); const sources = [];
    for (const e of episodesOfRelease(r)) {
      if (e.position !== p || !e.isWatched) continue;
      sources.push(e.sourceId);
      Object.assign(e, { isWatched: false, playbackPosition: 0, finished: false, at: stamp() });
    }
    if (sources.length) {
      save('anixart.db.episodes', all);
      changed(r, sources.map((s) => epKey(s, p)));
    }
    return sources;
  },
  // Сколько просмотрено и досмотрена ли: «⏭ следующая», конец файла (-1), начало эндинга в конце серии
  // или меньше FINISH_LEFT_MS до конца. Нет записи или позиции — null
  progress(r, s, p) {
    const e = this.getEpisode(r, s, p);
    if (!e) return null;
    const pos = e.playbackPosition > 0 ? e.playbackPosition : 0; const dur = e.duration > 0 ? e.duration : 0;
    const finished = !!e.finished || e.playbackPosition === -1
      || (dur > 0 && pos > 0 && ((e.endingStart > 0 && pos >= e.endingStart) || dur - pos <= FINISH_LEFT_MS));
    if (!finished && !pos) return null;
    return { pos, dur, finished, toEnd: e.playbackPosition === -1 };
  },
  // Прогресс серии в любом источнике аниме (отметки общие для всех озвучек): сначала — в этом источнике
  progressAny(r, p, preferSource) {
    const first = this.progress(r, preferSource, p);
    if (first && (first.pos || first.toEnd)) return first;
    for (const e of episodesOfRelease(r)) {
      if (e.position !== p || e.sourceId === preferSource) continue;
      const pr = this.progress(r, e.sourceId, p);
      if (pr && (pr.pos || pr.toEnd)) return pr;
    }
    return null;
  },
  // Выбранные озвучка и источник аниме — запоминаются сразу при выборе (чипы), ещё до запуска серии
  choice(releaseId) { return load('anixart.db.choice', {})[releaseId] || null; },
  setChoice(releaseId, { typeId, sourceId, typeName, sourceName, typeIcon }) {
    const all = load('anixart.db.choice', {});
    all[releaseId] = { typeId, sourceId, typeName, sourceName, typeIcon };
    save('anixart.db.choice', all);
  },
  // Максимальное качество источника (по названию), узнанное при запуске серии
  sourceQuality(name) { return load('anixart.db.sourceQuality', {})[name] || null; },
  setSourceQuality(name, q) {
    if (!name || !q) return;
    const all = load('anixart.db.sourceQuality', {});
    if (all[name] === q) return;
    all[name] = q; save('anixart.db.sourceQuality', all);
  },
  // Последняя просмотренная серия: releaseId, typeId, sourceId, position, timestamp;
  // typeName/sourceName — для заголовка скелетона, пока экран серий открывает запомненный выбор
  addLastWatched(releaseId, typeId, sourceId, position, { typeName, sourceName, typeIcon, title, image, epName } = {}) {
    const all = load('anixart.db.lastWatched', {});
    const prev = all[releaseId] || {};
    const now = Date.now();
    all[releaseId] = {
      releaseId, typeId, sourceId, position, typeName, sourceName, typeIcon,
      title: title || prev.title || '',
      image: image || prev.image || '',
      epName: epName || prev.epName || '',
      timestamp: Math.floor(now / 1000), at: stamp(),
    };
    save('anixart.db.lastWatched', all);
    this.setChoice(releaseId, { typeId, sourceId, typeName, sourceName, typeIcon });
    changed(releaseId, ['last']);
    try { window.dispatchEvent(new CustomEvent('watch-updated', { detail: { releaseId } })); } catch { /* ignore */ }
  },
  // Обновляет время последнего просмотра (timestamp/at) текущей серии при сохранении прогресса,
  // чтобы возврат к ранее открытому аниме сразу поднимал его наверх на всех устройствах
  touchLastWatched(releaseId, sourceId, position, { title, image, epName } = {}) {
    const all = load('anixart.db.lastWatched', {});
    const prev = all[releaseId];
    if (!prev) return;
    const now = Date.now();
    all[releaseId] = {
      ...prev,
      sourceId: sourceId ?? prev.sourceId,
      position: position ?? prev.position,
      title: title || prev.title || '',
      image: image || prev.image || '',
      epName: epName || prev.epName || '',
      timestamp: Math.floor(now / 1000),
      at: stamp(),
    };
    save('anixart.db.lastWatched', all);
    changed(releaseId, ['last']);
    try { window.dispatchEvent(new CustomEvent('watch-updated', { detail: { releaseId } })); } catch { /* ignore */ }
  },
  lastWatched(releaseId) { return load('anixart.db.lastWatched', {})[releaseId] || null; },
  lastWatchedAll() { return load('anixart.db.lastWatched', {}); },
  // История аниме для синхронизации (sync-merge.js): { last, eps: { «источник:номер»: серия } }.
  // keys — только эти серии (и last, если в списке «last»); без keys — всё
  syncRecord(r, keys = null) {
    const want = keys && new Set(keys);
    const eps = {};
    for (const e of episodesOfRelease(r)) {
      const k = epKey(e.sourceId, e.position);
      if (!want || want.has(k)) eps[k] = e;
    }
    return { last: !want || want.has('last') ? this.lastWatched(r) : null, eps };
  },
  // История с других устройств { rid: { last, eps } }: более свежее — к себе, без отправки обратно. Новая последняя
  // серия — и новый выбор озвучки. Записи не того аниме или без номера серии/источника пропускаются.
  // Возвращает аниме, у которых что-то изменилось
  applySync(records) {
    const all = this.episodes(); const lw = load('anixart.db.lastWatched', {}); const choices = load('anixart.db.choice', {});
    const byRel = {};
    for (const e of Object.values(all)) (byRel[e.releaseId] ||= {})[epKey(e.sourceId, e.position)] = e;
    const out = [];
    for (const [rid, rec] of Object.entries(records || {})) {
      const r = Number(rid);
      if (!Number.isInteger(r) || r <= 0) continue;
      const eps = {};
      for (const e of Object.values(rec?.eps || {})) {
        if (e && e.releaseId === r && Number.isFinite(e.sourceId) && Number.isFinite(e.position)) eps[epKey(e.sourceId, e.position)] = e;
      }
      const last = rec?.last && rec.last.releaseId === r && Number.isFinite(rec.last.position) ? rec.last : null;
      const { rel, changed: got, lastChanged } = mergeRelease({ last: lw[r] || null, eps: byRel[r] || {} }, { last, eps });
      if (!got) continue;
      out.push(r);
      for (const e of Object.values(rel.eps)) {
        const k = this.episodeKey(r, e.sourceId, e.position);
        all[k] = e;
        if (epIndexSource === all) indexEpisode(k, e);
      }
      if (lastChanged) {
        const prevLw = lw[r] || {};
        lw[r] = {
          ...rel.last,
          title: rel.last.title || prevLw.title || '',
          image: rel.last.image || prevLw.image || '',
          epName: rel.last.epName || prevLw.epName || '',
        };
        const { typeId, sourceId, typeName, sourceName, typeIcon } = lw[r];
        if (typeId && sourceId) choices[r] = { typeId, sourceId, typeName, sourceName, typeIcon };
      }
    }
    if (out.length) {
      save('anixart.db.episodes', all); save('anixart.db.lastWatched', lw); save('anixart.db.choice', choices);
      try { window.dispatchEvent(new CustomEvent('watch-updated', { detail: { synced: out } })); } catch { /* ignore */ }
    }
    return out;
  },
  // Аниме, которые смотрели на этом устройстве (последняя серия или место в серии) — первая отправка на сервер
  ownReleases() {
    const out = new Set(Object.keys(this.lastWatchedAll()).map(Number));
    for (const e of Object.values(this.episodes())) if (e.savedAt || e.startedAt || e.playbackPosition) out.add(e.releaseId);
    return [...out];
  },
  // История поиска
  searchHistory() { return load('anixart.db.search', []); },
  addSearch(q) {
    q = q.trim(); if (!q) return;
    const l = this.searchHistory().filter((x) => x !== q);
    l.unshift(q); save('anixart.db.search', l.slice(0, 30));
  },
  removeSearch(q) { save('anixart.db.search', this.searchHistory().filter((x) => x !== q)); },
  clearSearch() { save('anixart.db.search', []); },
};
