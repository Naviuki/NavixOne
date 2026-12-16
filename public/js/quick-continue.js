// Плавающая панель быстрого продолжения просмотра: показывает последний просмотренный тайтл и серию,
// запускает воспроизведение в один клик с сохранённого места.
// Поддерживает кастомизацию положения (auto / 6 позиций по краям), отдельный размер (75–135%, не зависящий
// от общего масштаба интерфейса), а также выезжающую механику с закреплением (как у быстрой ленты закладок).
import { h, icon, img, toast, animationsOff } from './ui.js';
import { A, auth } from './api.js';
import { prefs, db } from './store.js';
import { navigate } from './router.js';
import { startEpisode, fmtTime, typesOf } from './screens/episodes.js';
import { touch } from './platform.js';
import { syncPull } from './sync.js';
import { lastAt, epAt } from './sync-merge.js';

export const QUICK_CONTINUE_POSITIONS = [
  ['auto', 'Авто'],
  ['bottom-right', 'Снизу справа'],
  ['bottom-center', 'Снизу центр'],
  ['bottom-left', 'Снизу слева'],
  ['top-right', 'Сверху справа'],
  ['top-center', 'Сверху центр'],
  ['top-left', 'Сверху слева'],
];

export const QUICK_CONTINUE_SCALE_MIN = 75;
export const QUICK_CONTINUE_SCALE_MAX = 135;
export const QUICK_CONTINUE_SCALE_STEP = 5;
export const QUICK_CONTINUE_SCALE_PRESETS = [
  [85, 'Компактно'],
  [100, 'Обычно'],
  [115, 'Крупно'],
  [130, 'Максимум'],
];

const VALID_POS = new Set(['auto', 'bottom-right', 'bottom-center', 'bottom-left', 'top-right', 'top-center', 'top-left']);
const META_KEY = 'anixart.qc.meta';
const HIDDEN_SCREENS = new Set([
  'tab:ai', 'auth', 'signup', 'verify', 'restore', 'restore-verify', 'social-register',
  'search', 'feed-search', 'release', 'episodes', 'settings', 'filter',
  'collection-editor', 'profile-settings', 'comments', 'replies', 'watching', 'recommendations',
]);
const HISTORY_TTL = 60 * 1000;

let barEl = null;
let currentScreen = '';
let currentItem = null;
let busy = false;
let lastRenderKey = '';
let panelOpen = false;
let closeTimer = 0;
let introDone = false;
let introActive = false;
let introTimer = 0;
let introEndTimer = 0;
let introRaf = 0;
let resolvedPos = 'bottom-right';
let previewOnSettings = false;
let historyCache = { uid: null, at: 0, item: null, inflight: null };
const metaInflight = new Set();

export function clampQuickContinueScale(v) {
  const n = Math.round(Number(v) / QUICK_CONTINUE_SCALE_STEP) * QUICK_CONTINUE_SCALE_STEP;
  if (!Number.isFinite(n)) return 100;
  return Math.max(QUICK_CONTINUE_SCALE_MIN, Math.min(QUICK_CONTINUE_SCALE_MAX, n));
}

export function getQuickContinueScale() {
  return clampQuickContinueScale(prefs.get('QUICK_CONTINUE_SCALE') ?? 100);
}

export function applyQuickContinueScale(pct = getQuickContinueScale()) {
  const s = clampQuickContinueScale(pct);
  document.documentElement.style.setProperty('--qc-scale', String(s / 100));
  try { localStorage.setItem('anixart.qcont.scale', String(s)); } catch { /* ignore */ }
  return s;
}

export function setQuickContinueScale(pct) {
  const s = clampQuickContinueScale(pct);
  prefs.set('QUICK_CONTINUE_SCALE', s);
  applyQuickContinueScale(s);
  window.dispatchEvent(new CustomEvent('quick-continue-changed'));
  return s;
}

export function getQuickContinuePos() {
  const raw = String(prefs.get('QUICK_CONTINUE_POS') || 'auto');
  return VALID_POS.has(raw) ? raw : 'auto';
}

export function setQuickContinuePos(pos) {
  const next = VALID_POS.has(pos) ? pos : 'auto';
  prefs.set('QUICK_CONTINUE_POS', next);
  window.dispatchEvent(new CustomEvent('quick-continue-changed'));
  return next;
}

export function isQuickContinuePinned() {
  return prefs.get('QUICK_CONTINUE_PINNED') !== false;
}

export function setQuickContinuePinned(on) {
  const next = !!on;
  cancelIntro();
  prefs.set('QUICK_CONTINUE_PINNED', next);
  if (barEl) setPanelOpen(next);
  window.dispatchEvent(new CustomEvent('quick-continue-changed'));
  return next;
}

export function resetQuickContinueSettings() {
  cancelIntro();
  prefs.set('QUICK_CONTINUE_POS', 'auto');
  prefs.set('QUICK_CONTINUE_SCALE', 100);
  prefs.set('QUICK_CONTINUE_PINNED', true);
  prefs.set('QUICK_CONTINUE_DISMISSED', '');
  applyQuickContinueScale(100);
  if (barEl) setPanelOpen(true);
  window.dispatchEvent(new CustomEvent('quick-continue-changed'));
}

function computePos() {
  const pref = getQuickContinuePos();
  if (pref !== 'auto') return pref;
  const rawW = Math.round(window.visualViewport?.width || window.innerWidth || 0);
  const rawH = Math.round(window.visualViewport?.height || window.innerHeight || 0);
  const isLandPhone = rawH <= 500 && rawW > rawH && rawW <= 1024;
  if (rawW <= 720 && !isLandPhone) return 'bottom-center';
  return 'bottom-right';
}

function edgeForPos(pos) {
  if (pos.endsWith('-left')) return 'left';
  if (pos.endsWith('-right')) return 'right';
  if (pos.startsWith('top-')) return 'top';
  return 'bottom';
}

function cancelIntro() {
  clearTimeout(introTimer);
  clearTimeout(introEndTimer);
  cancelAnimationFrame(introRaf);
  introTimer = 0;
  introEndTimer = 0;
  introRaf = 0;
  introActive = false;
  if (barEl) barEl.classList.remove('qc-intro', 'qc-folding', 'qc-handle-ping');
}

function maybeRunStartupIntro() {
  if (introDone || !barEl || currentScreen === 'settings' || previewOnSettings) return;
  introDone = true;
  // Закреплённая панель остаётся на месте без стартовой анимации сворачивания
  if (isQuickContinuePinned() || animationsOff()) return;
  introActive = true;
  barEl.classList.add('qc-intro');
  setPanelOpen(false);
  introRaf = requestAnimationFrame(() => {
    introRaf = requestAnimationFrame(() => {
      introRaf = 0;
      if (!introActive || !barEl || isQuickContinuePinned()) { cancelIntro(); return; }
      setPanelOpen(true);
      introTimer = setTimeout(() => {
        introTimer = 0;
        if (!introActive || !barEl || isQuickContinuePinned() || busy) { cancelIntro(); return; }
        if (barEl.matches(':hover') || barEl.contains(document.activeElement)) { cancelIntro(); return; }
        barEl.classList.add('qc-folding', 'qc-handle-ping');
        setPanelOpen(false);
        introEndTimer = setTimeout(() => { cancelIntro(); }, 950);
      }, 1480);
    });
  });
}

function isPreviewing() {
  return previewOnSettings && currentScreen === 'settings';
}

function setPanelOpen(open) {
  if (!barEl) return;
  const pinned = isQuickContinuePinned();
  panelOpen = (pinned || isPreviewing()) ? true : !!open;
  barEl.classList.toggle('qc-open', panelOpen);
  barEl.classList.toggle('qc-pinned', pinned);
  document.documentElement.dataset.qcPinned = pinned ? '1' : '0';
  document.documentElement.dataset.qcOpen = panelOpen ? '1' : '0';
}

function scheduleClose(ms = 320) {
  clearTimeout(closeTimer);
  if (isQuickContinuePinned() || isPreviewing()) return;
  closeTimer = setTimeout(() => {
    if (!barEl || isQuickContinuePinned() || isPreviewing() || busy) return;
    if (barEl.matches(':hover') || barEl.contains(document.activeElement)) return;
    setPanelOpen(false);
  }, ms);
}

function attachEdgeSwipe(handleEl, cardEl, edge) {
  let sx = 0; let sy = 0; let active = false;
  handleEl.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX;
    sy = e.touches[0].clientY;
    active = true;
  }, { passive: true });
  handleEl.addEventListener('touchmove', (e) => {
    if (!active || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - sx;
    const dy = e.touches[0].clientY - sy;
    const open = (edge === 'left' && dx > 16)
      || (edge === 'right' && dx < -16)
      || (edge === 'bottom' && dy < -16)
      || (edge === 'top' && dy > 16);
    if (open) {
      active = false;
      cancelIntro();
      setPanelOpen(true);
    }
  }, { passive: true });
  handleEl.addEventListener('touchend', () => { active = false; }, { passive: true });
  handleEl.addEventListener('touchcancel', () => { active = false; }, { passive: true });

  let csx = 0; let csy = 0; let cActive = false;
  cardEl.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || isQuickContinuePinned() || isPreviewing()) return;
    csx = e.touches[0].clientX;
    csy = e.touches[0].clientY;
    cActive = true;
  }, { passive: true });
  cardEl.addEventListener('touchend', (e) => {
    if (!cActive || isQuickContinuePinned() || isPreviewing()) { cActive = false; return; }
    cActive = false;
    const pt = e.changedTouches?.[0];
    if (!pt) return;
    const dx = pt.clientX - csx;
    const dy = pt.clientY - csy;
    const close = (edge === 'left' && dx < -36 && Math.abs(dx) > Math.abs(dy) * 1.3)
      || (edge === 'right' && dx > 36 && Math.abs(dx) > Math.abs(dy) * 1.3)
      || (edge === 'bottom' && dy > 34 && Math.abs(dy) > Math.abs(dx) * 1.3)
      || (edge === 'top' && dy < -34 && Math.abs(dy) > Math.abs(dx) * 1.3);
    if (close) setPanelOpen(false);
  }, { passive: true });
  cardEl.addEventListener('touchcancel', () => { cActive = false; }, { passive: true });
}

function loadMetaMap() {
  try { return JSON.parse(localStorage.getItem(META_KEY) || '{}') || {}; } catch { return {}; }
}

function saveMeta(rid, title, image) {
  if (!rid || (!title && !image)) return;
  try {
    const map = loadMetaMap();
    map[rid] = { title: title || map[rid]?.title || '', image: image || map[rid]?.image || '', at: Date.now() };
    const keys = Object.keys(map);
    if (keys.length > 40) {
      keys.sort((a, b) => (map[a]?.at || 0) - (map[b]?.at || 0));
      for (const k of keys.slice(0, keys.length - 40)) delete map[k];
    }
    localStorage.setItem(META_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
}

function getLatestLocal() {
  const all = db.lastWatchedAll() || {};
  const eps = db.episodes() || {};
  // Находим самую свежую серию для каждого тайтла (из эпизодов с реальным просмотром/синхронизацией)
  const latestEpByRel = new Map();
  for (const ep of Object.values(eps)) {
    if (!ep || !ep.releaseId || !Number.isFinite(Number(ep.position))) continue;
    if (!(ep.playbackPosition > 0 || ep.playbackPosition === -1 || ep.finished || ep.savedAt || ep.startedAt)) continue;
    const t = epAt(ep);
    const prev = latestEpByRel.get(ep.releaseId);
    if (!prev || t > prev.t) latestEpByRel.set(ep.releaseId, { ep, t });
  }

  let best = null;
  let bestAt = 0;

  for (const e of Object.values(all)) {
    if (!e || !e.releaseId || !Number.isFinite(Number(e.position))) continue;
    const epInfo = latestEpByRel.get(e.releaseId);
    const lAt = lastAt(e);
    const eAt = epInfo ? epInfo.t : 0;
    const actAt = Math.max(lAt, eAt);
    // Если синхронизированный эпизод свежее lastWatched — берём его номер серии и источник
    const useEp = epInfo && eAt > lAt && Number.isFinite(Number(epInfo.ep.position));
    const position = useEp ? Number(epInfo.ep.position) : Number(e.position);
    const sourceId = useEp ? (epInfo.ep.sourceId ?? e.sourceId) : e.sourceId;
    if (!best || actAt > bestAt) {
      bestAt = actAt;
      best = { ...e, position, sourceId, activityAt: actAt };
    }
  }

  // На случай если с другого устройства пришёл прогресс серии до появления записи lastWatched
  for (const [rid, { ep, t }] of latestEpByRel.entries()) {
    if (all[rid]) continue;
    if (!best || t > bestAt) {
      const ch = db.choice(rid) || {};
      bestAt = t;
      best = {
        releaseId: Number(rid),
        typeId: ch.typeId ?? null,
        sourceId: ep.sourceId ?? ch.sourceId ?? null,
        position: Number(ep.position),
        typeName: ch.typeName || '',
        sourceName: ch.sourceName || '',
        typeIcon: ch.typeIcon || '',
        title: '',
        image: '',
        epName: '',
        timestamp: Math.floor(t / 1000),
        activityAt: t,
      };
    }
  }

  if (!best) return null;
  const meta = loadMetaMap()[best.releaseId] || {};
  const prog = db.progressAny(best.releaseId, best.position, best.sourceId);
  const finished = !!prog?.finished;
  const targetPos = finished ? Number(best.position) + 1 : Number(best.position);
  return {
    releaseId: Number(best.releaseId),
    typeId: best.typeId ?? null,
    sourceId: best.sourceId ?? null,
    position: Number(best.position),
    targetPos,
    finished,
    progress: prog,
    typeName: best.typeName || '',
    sourceName: best.sourceName || '',
    typeIcon: best.typeIcon || '',
    title: best.title || meta.title || '',
    image: best.image || meta.image || '',
    epName: best.epName || '',
    timestamp: Math.floor((best.activityAt || Number(best.timestamp || 0) * 1000) / 1000),
    activityAt: best.activityAt || Number(best.timestamp || 0) * 1000,
    remote: false,
  };
}

async function fetchRemoteLatest() {
  if (!auth.loggedIn) return null;
  const uid = auth.profileId || 'me';
  if (historyCache.uid === uid && Date.now() - historyCache.at < HISTORY_TTL) return historyCache.item;
  if (historyCache.inflight) return historyCache.inflight;
  historyCache.inflight = A.history(0).then((r) => {
    const first = (r?.content || [])[0];
    if (!first || !first.id) {
      historyCache = { uid, at: Date.now(), item: null, inflight: null };
      return null;
    }
    const ep = first.last_view_episode && typeof first.last_view_episode === 'object' ? first.last_view_episode : null;
    const src = ep?.source && typeof ep.source === 'object' ? ep.source : null;
    const ty = src?.type && typeof src.type === 'object' ? src.type : null;
    const pos = Number(ep?.position || 1);
    const title = first.title_ru || first.title_original || '';
    const image = first.image || '';
    saveMeta(first.id, title, image);
    const item = {
      releaseId: Number(first.id),
      typeId: ty?.id ?? null,
      sourceId: ep?.sourceId ?? src?.id ?? (typeof ep?.source === 'number' ? ep.source : null),
      position: pos,
      targetPos: pos,
      finished: false,
      progress: null,
      typeName: ty?.name || '',
      sourceName: src?.name || '',
      typeIcon: ty?.icon || '',
      title,
      image,
      epName: ep?.name || '',
      timestamp: Number(first.last_view_timestamp || 0),
      remote: true,
      releaseObj: first,
    };
    historyCache = { uid, at: Date.now(), item, inflight: null };
    return item;
  }).catch(() => {
    historyCache = { uid, at: Date.now() - HISTORY_TTL + 30000, item: null, inflight: null };
    return null;
  });
  return historyCache.inflight;
}

function hydrateMeta(item) {
  if (!item || (item.title && item.image) || metaInflight.has(item.releaseId)) return;
  metaInflight.add(item.releaseId);
  A.release(item.releaseId, false).then((r) => {
    const rel = r?.release;
    if (!rel) return;
    const title = rel.title_ru || rel.title_original || '';
    const image = rel.image || '';
    saveMeta(item.releaseId, title, image);
    if (currentItem && currentItem.releaseId === item.releaseId) {
      currentItem.title = title || currentItem.title;
      currentItem.image = image || currentItem.image;
      currentItem.releaseObj = rel;
      render();
    }
  }).catch(() => {}).finally(() => metaInflight.delete(item.releaseId));
}

function dismissKey(item) {
  if (!item) return '';
  return `${item.releaseId}:${item.targetPos}:${item.sourceId || 0}`;
}

function shouldShow(item) {
  if (!prefs.get('QUICK_CONTINUE')) return false;
  if (!item || !item.releaseId) return false;
  if (prefs.get('QUICK_CONTINUE_DISMISSED') === dismissKey(item) && !(previewOnSettings && currentScreen === 'settings')) return false;
  if (HIDDEN_SCREENS.has(currentScreen) && !(previewOnSettings && currentScreen === 'settings')) return false;
  if (document.querySelector('.player-overlay')) return false;
  return true;
}

async function resumeItem(item) {
  if (busy || !item) return;
  busy = true;
  render();
  try {
    // Быстрая досинхронизация перед запуском (до 700 мс), чтобы продолжить ровно с того момента,
    // на котором остановились на другом устройстве (телефон ↔ ПК)
    if (auth.loggedIn && prefs.get('SYNC_HISTORY')) {
      await Promise.race([syncPull({ force: true }), new Promise((r) => setTimeout(r, 700))]).catch(() => {});
      const fresh = getLatestLocal();
      if (fresh && fresh.releaseId === item.releaseId) {
        item = {
          ...item,
          ...fresh,
          title: fresh.title || item.title,
          image: fresh.image || item.image,
          releaseObj: item.releaseObj || fresh.releaseObj,
        };
        currentItem = item;
      }
    }

    let release = item.releaseObj;
    if (!release || !release.title_ru) {
      const r = await A.release(item.releaseId, false).catch(() => null);
      release = r?.release || release || { id: item.releaseId, title_ru: item.title, image: item.image };
    }
    if (release?.title_ru || release?.image) saveMeta(item.releaseId, release.title_ru || release.title_original, release.image);

    let typeId = item.typeId;
    let sourceId = item.sourceId;
    let typeName = item.typeName || '';
    let sourceName = item.sourceName || '';
    let typeIcon = item.typeIcon || '';

    if (!typeId || !sourceId) {
      const ch = db.choice(item.releaseId);
      if (ch?.typeId && ch?.sourceId) {
        typeId = ch.typeId;
        sourceId = ch.sourceId;
        typeName = typeName || ch.typeName || '';
        sourceName = sourceName || ch.sourceName || '';
        typeIcon = typeIcon || ch.typeIcon || '';
      }
    }

    if (!typeId || !sourceId) {
      const types = await typesOf(item.releaseId).catch(() => []);
      if (types.length === 1) {
        typeId = types[0].id;
        typeName = types[0].name || '';
        typeIcon = types[0].icon || '';
        const sr = await A.sources(item.releaseId, typeId).catch(() => null);
        const src = (sr?.sources || []).find((s) => s.episodes_count !== 0) || sr?.sources?.[0];
        if (src) {
          sourceId = src.id;
          sourceName = src.name || '';
        }
      }
    }

    if (!typeId || !sourceId) {
      navigate('episodes', { release });
      return;
    }

    const sort = Number(localStorage.getItem('anixart.pref.EPISODES_SORT')) === 2 ? 2 : 1;
    const epRes = await A.episodes(item.releaseId, typeId, sourceId, sort).catch(() => null);
    const episodes = epRes?.episodes || [];
    const target = item.targetPos;
    let idx = episodes.findIndex((e) => e.position === target);
    if (idx < 0 && item.finished) idx = episodes.findIndex((e) => e.position === item.position);
    if (idx < 0) {
      navigate('episodes', { release });
      return;
    }
    const targetEp = episodes[idx];
    const latestProg = db.progressAny(item.releaseId, targetEp.position, sourceId) || (targetEp.position === item.position ? item.progress : null);
    const startAt = latestProg?.pos > 0 && !(item.finished && targetEp.position === item.position) ? latestProg.pos : 0;
    await startEpisode({
      release,
      type: { id: typeId, name: typeName, icon: typeIcon },
      source: { id: sourceId, name: sourceName },
      episodes,
      index: idx,
      sort,
      startAt,
    });
  } catch {
    toast('Не удалось открыть серию');
  } finally {
    busy = false;
    render();
  }
}

async function openEpisodesAtLast(item) {
  if (!item || !item.releaseId) return;
  let release = item.releaseObj;
  if (!release || (!release.title_ru && !release.title_original)) {
    release = {
      id: item.releaseId,
      title_ru: item.title || '',
      image: item.image || '',
    };
  }
  const ch = db.choice(item.releaseId);
  const typeId = item.typeId || ch?.typeId || null;
  const sourceId = item.sourceId || ch?.sourceId || null;
  const typeName = item.typeName || ch?.typeName || '';
  const typeIcon = item.typeIcon || ch?.typeIcon || '';
  const navParams = {
    release,
    focusPos: Number.isFinite(Number(item.position)) ? Number(item.position) : null,
  };
  if (typeId) navParams.type = { id: typeId, name: typeName, icon: typeIcon };
  if (sourceId) navParams.sourceId = sourceId;
  navigate('episodes', navParams);
}

function render() {
  if (!barEl) return;
  const item = currentItem;
  if (!shouldShow(item)) {
    cancelIntro();
    if (lastRenderKey !== 'hidden') {
      lastRenderKey = 'hidden';
      barEl.classList.remove('show', 'qc-open', 'qc-pinned');
      barEl.setAttribute('aria-hidden', 'true');
      document.documentElement.classList.remove('has-qc');
      delete document.documentElement.dataset.qcPos;
      document.documentElement.dataset.qcOpen = '0';
    }
    return;
  }

  resolvedPos = computePos();
  const edge = edgeForPos(resolvedPos);
  const pinned = isQuickContinuePinned();
  barEl.dataset.pos = resolvedPos;
  barEl.dataset.edge = edge;
  document.documentElement.dataset.qcPos = resolvedPos;

  const title = item.title || `Аниме #${item.releaseId}`;
  const epText = `${item.targetPos} серия`;
  const prog = item.progress;
  let timeText = '';
  let pct = 0;
  if (item.finished) {
    timeText = 'Следующая';
  } else if (prog?.pos > 0) {
    timeText = prog.dur > 0 ? `${fmtTime(prog.pos)} / ${fmtTime(prog.dur)}` : fmtTime(prog.pos);
    if (prog.dur > 0) pct = Math.max(2, Math.min(100, (prog.pos / prog.dur) * 100));
  }
  const typeLbl = (item.typeName || '').trim();
  const srcLbl = (item.sourceName || '').trim();
  const showSrc = srcLbl && (!typeLbl || srcLbl.toLowerCase() !== typeLbl.toLowerCase());
  const subParts = [epText, typeLbl, showSrc ? srcLbl : '', timeText].filter(Boolean);
  const subStr = subParts.join(' · ');
  const renderKey = `${item.releaseId}|${item.targetPos}|${item.position}|${item.sourceId || 0}|${title}|${item.image || ''}|${subStr}|${pct.toFixed(1)}|${busy ? 1 : 0}|${resolvedPos}|${pinned ? 1 : 0}`;
  if (renderKey === lastRenderKey) {
    setPanelOpen(pinned ? true : panelOpen);
    return;
  }
  lastRenderKey = renderKey;

  const poster = h('span', { class: 'qc-poster-wrap' },
    item.image ? img(item.image, 'qc-poster', title, { eager: true }) : h('span', { class: 'qc-poster ph' }, icon('ic_play', 'sm')));

  const bodyBtn = h('button', {
    class: 'qc-body',
    type: 'button',
    title: `Открыть список серий: ${title} (${item.position} серия)`,
    'aria-label': `Открыть список серий: ${title}`,
    onclick: () => {
      if (!isQuickContinuePinned()) setPanelOpen(false);
      openEpisodesAtLast(item);
    },
  },
  poster,
  h('span', { class: 'qc-meta' },
    h('span', { class: 'qc-kicker' }, item.finished ? 'Следующая серия' : 'Продолжить просмотр'),
    h('span', { class: 'qc-title' }, title),
    h('span', { class: 'qc-sub' }, subStr)));

  const playBtn = h('button', {
    class: 'qc-play',
    type: 'button',
    disabled: busy,
    title: `Смотреть: ${title} · ${epText}`,
    'aria-label': `Воспроизвести ${epText}`,
    onclick: (e) => {
      e.stopPropagation();
      resumeItem(item);
    },
  }, busy ? h('span', { class: 'spinner sm' }) : icon('ic_play'));

  const pinBtn = h('button', {
    class: `qc-pin ${pinned ? 'on' : ''}`,
    type: 'button',
    title: pinned ? 'Скрывать к краю автоматически' : 'Закрепить панель на экране',
    'aria-label': pinned ? 'Скрывать к краю автоматически' : 'Закрепить панель на экране',
    'aria-pressed': String(pinned),
    onclick: (e) => {
      e.stopPropagation();
      setQuickContinuePinned(!isQuickContinuePinned());
    },
  }, icon('ic_pin', 'xs'));

  const closeBtn = h('button', {
    class: 'qc-close',
    type: 'button',
    title: 'Скрыть до следующей серии',
    'aria-label': 'Скрыть панель',
    onclick: (e) => {
      e.stopPropagation();
      prefs.set('QUICK_CONTINUE_DISMISSED', dismissKey(item));
      render();
    },
  }, icon('ic_close', 'sm'));

  const progBar = pct > 0
    ? h('span', { class: 'qc-progress', 'aria-hidden': 'true' }, h('span', { style: { width: `${pct.toFixed(1)}%` } }))
    : null;

  const card = h('div', { class: 'qc-card' }, ...[bodyBtn, playBtn, pinBtn, closeBtn, progBar].filter(Boolean));

  const handleThumb = item.image
    ? h('span', { class: 'qc-handle-thumb' }, img(item.image, 'qc-poster', title, { eager: true }))
    : null;
  const handleBtn = h('button', {
    class: 'qc-handle',
    type: 'button',
    title: `Продолжить: ${title} (${epText})`,
    'aria-label': `Показать панель «Продолжить просмотр»: ${title}`,
    onclick: (e) => {
      e.stopPropagation();
      cancelIntro();
      setPanelOpen(true);
    },
  },
  handleThumb,
  icon('ic_play', 'xs'),
  h('span', { class: 'qc-handle-bar', 'aria-hidden': 'true' }));

  attachEdgeSwipe(handleBtn, card, edge);
  barEl.replaceChildren(handleBtn, card);
  barEl.classList.add('show');
  barEl.removeAttribute('aria-hidden');
  document.documentElement.classList.add('has-qc');
  setPanelOpen(pinned ? true : panelOpen);
  maybeRunStartupIntro();
}

export async function refreshQuickContinue() {
  if (!barEl) return;
  applyQuickContinueScale();
  if (!prefs.get('QUICK_CONTINUE')) {
    currentItem = null;
    render();
    return;
  }
  const local = getLatestLocal();
  if (local) {
    currentItem = local;
    render();
    hydrateMeta(local);
  }
  if (auth.loggedIn) {
    const remote = await fetchRemoteLatest();
    if (remote) {
      const localAt = local ? (local.activityAt || (local.timestamp || 0) * 1000) : 0;
      const remoteAt = (remote.timestamp || 0) * 1000;
      // Если на другом устройстве (в т. ч. официальном Anixart) смотрели новее — показываем его и подтягиваем точный прогресс из синхронизации
      if (!local || remoteAt > localAt + 5000) {
        const prog = db.progressAny(remote.releaseId, remote.position, remote.sourceId);
        const finished = !!prog?.finished;
        const merged = {
          ...remote,
          progress: prog,
          finished,
          targetPos: finished ? Number(remote.position) + 1 : Number(remote.position),
        };
        currentItem = merged;
        lastRenderKey = '';
        render();
        return;
      }
      // Тот же тайтл: докидываем постер/название из истории сервера, если локально не было
      if (local && remote.releaseId === local.releaseId && (!local.title || !local.image)) {
        currentItem = {
          ...local,
          title: local.title || remote.title,
          image: local.image || remote.image,
          releaseObj: local.releaseObj || remote.releaseObj,
        };
        lastRenderKey = '';
        render();
      }
      return;
    }
  }
  if (!local) {
    currentItem = null;
    render();
  }
}

export function initQuickContinue() {
  if (barEl) return;
  applyQuickContinueScale();
  currentScreen = document.body.dataset.screen || '';
  const host = document.getElementById('main') || document.body;
  barEl = h('aside', { id: 'quick-continue', class: 'quick-continue', 'aria-label': 'Продолжить просмотр', 'aria-hidden': 'true' });
  host.append(barEl);

  if (!touch) {
    barEl.addEventListener('pointerenter', () => {
      if (introActive) cancelIntro();
      if (isQuickContinuePinned()) return;
      clearTimeout(closeTimer);
      setPanelOpen(true);
    });
    barEl.addEventListener('pointerleave', () => {
      if (isQuickContinuePinned()) return;
      scheduleClose(320);
    });
  }
  barEl.addEventListener('pointerdown', () => { if (introActive) cancelIntro(); }, { passive: true });
  barEl.addEventListener('focusin', () => { if (introActive) cancelIntro(); });
  barEl.addEventListener('focusout', () => {
    if (isQuickContinuePinned()) return;
    scheduleClose(220);
  });
  document.addEventListener('pointerdown', (e) => {
    if (isQuickContinuePinned() || isPreviewing() || !panelOpen) return;
    if (barEl.contains(e.target)) return;
    if (introActive) cancelIntro();
    setPanelOpen(false);
  }, { passive: true });

  const onWatch = () => { lastRenderKey = ''; refreshQuickContinue(); };
  for (const ev of ['watch-updated', 'watch-changed', 'player-closed', 'quick-continue-changed']) {
    window.addEventListener(ev, onWatch);
  }
  window.addEventListener('watch-synced', () => {
    // Пришли свежие данные с другого устройства: снимаем старый dismiss, чтобы сразу можно было продолжить
    if (prefs.get('QUICK_CONTINUE_DISMISSED')) prefs.set('QUICK_CONTINUE_DISMISSED', '');
    historyCache = { uid: null, at: 0, item: null, inflight: null };
    lastRenderKey = '';
    refreshQuickContinue();
  });
  window.addEventListener('focus', () => {
    if (auth.loggedIn) refreshQuickContinue();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && auth.loggedIn) refreshQuickContinue();
  });
  window.addEventListener('auth-changed', () => {
    historyCache = { uid: null, at: 0, item: null, inflight: null };
    lastRenderKey = '';
    refreshQuickContinue();
  });
  window.addEventListener('quick-continue-preview', (e) => {
    const next = !!e.detail?.active;
    previewOnSettings = next;
    if (next && introActive) cancelIntro();
    if (!next && !isQuickContinuePinned()) panelOpen = false;
    lastRenderKey = '';
    render();
  });
  window.addEventListener('screen-shown', (e) => {
    currentScreen = e.detail?.name || document.body.dataset.screen || '';
    if (currentScreen !== 'settings' && previewOnSettings) {
      previewOnSettings = false;
      if (!isQuickContinuePinned()) panelOpen = false;
    }
    render();
  });
  const onViewport = () => render();
  window.addEventListener('layout-changed', onViewport);
  window.addEventListener('resize', onViewport, { passive: true });
  window.addEventListener('orientationchange', onViewport, { passive: true });
  window.addEventListener('viewport-orientation-changed', onViewport);

  // Следим строго за появлением/закрытием встроенного или мини-плеера (без перерисовки на тосты и поповеры)
  const hasPlayer = (nodes) => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType === 1 && n.classList?.contains('player-overlay')) return true;
    }
    return false;
  };
  const mo = new MutationObserver((records) => {
    for (let i = 0; i < records.length; i++) {
      if (hasPlayer(records[i].addedNodes) || hasPlayer(records[i].removedNodes)) {
        render();
        return;
      }
    }
  });
  mo.observe(document.body, { childList: true });

  refreshQuickContinue();
}
