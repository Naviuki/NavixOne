// Плавающая панель быстрого продолжения просмотра: показывает последний просмотренный тайтл и серию,
// запускает воспроизведение в один клик с сохранённого места. На ПК располагается внизу справа,
// на телефоне — компактной полосой над доком. Крестик скрывает панель до просмотра новой серии.
import { h, icon, img, toast } from './ui.js';
import { A, auth } from './api.js';
import { prefs, db } from './store.js';
import { navigate } from './router.js';
import { openRelease } from './screens/common.js';
import { startEpisode, fmtTime, typesOf } from './screens/episodes.js';

const META_KEY = 'anixart.qc.meta';
const HIDDEN_SCREENS = new Set(['tab:ai', 'auth', 'search', 'release', 'episodes']);
const HISTORY_TTL = 5 * 60 * 1000;

let barEl = null;
let currentScreen = '';
let currentItem = null;
let busy = false;
let historyCache = { uid: null, at: 0, item: null, inflight: null };
const metaInflight = new Set();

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
  const all = db.lastWatchedAll();
  let best = null;
  for (const e of Object.values(all || {})) {
    if (!e || !e.releaseId || !Number.isFinite(Number(e.position))) continue;
    const ts = Number(e.timestamp || 0);
    if (!best || ts > Number(best.timestamp || 0)) best = e;
  }
  if (!best) return null;
  const meta = loadMetaMap()[best.releaseId] || {};
  const prog = db.progress(best.releaseId, best.sourceId, best.position);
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
    timestamp: Number(best.timestamp || 0),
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
  if (prefs.get('QUICK_CONTINUE_DISMISSED') === dismissKey(item)) return false;
  if (HIDDEN_SCREENS.has(currentScreen)) return false;
  if (document.querySelector('.player-overlay')) return false;
  return true;
}

async function resumeItem(item) {
  if (busy || !item) return;
  busy = true;
  render();
  try {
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

    const sort = Number(localStorage.getItem('anixart.pref.EPISODES_SORT') || 1);
    const epRes = await A.episodes(item.releaseId, typeId, sourceId, sort).catch(() => null);
    const episodes = epRes?.episodes || [];
    const target = item.targetPos;
    let idx = episodes.findIndex((e) => e.position === target);
    if (idx < 0 && item.finished) idx = episodes.findIndex((e) => e.position === item.position);
    if (idx < 0) {
      navigate('episodes', { release });
      return;
    }
    const startAt = !item.finished && item.progress?.pos > 0 ? item.progress.pos : 0;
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

function render() {
  if (!barEl) return;
  const item = currentItem;
  if (!shouldShow(item)) {
    barEl.classList.remove('show');
    barEl.setAttribute('aria-hidden', 'true');
    document.documentElement.classList.remove('has-qc');
    return;
  }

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
  const subParts = [epText, item.typeName, timeText].filter(Boolean);

  const posterBtn = h('button', {
    class: 'qc-poster-btn',
    type: 'button',
    title: `Открыть «${title}»`,
    'aria-label': `Открыть «${title}»`,
    onclick: (e) => {
      e.stopPropagation();
      openRelease(item.releaseObj || { id: item.releaseId, title_ru: title, image: item.image });
    },
  }, item.image ? img(item.image, 'qc-poster', title) : h('span', { class: 'qc-poster ph' }, icon('ic_play_arrow', 'sm')));

  const mainBtn = h('button', {
    class: 'qc-main',
    type: 'button',
    disabled: busy,
    title: `Продолжить: ${title} · ${epText}`,
    onclick: () => resumeItem(item),
  },
  h('span', { class: 'qc-meta' },
    h('span', { class: 'qc-kicker' }, item.finished ? 'Следующая серия' : 'Продолжить просмотр'),
    h('span', { class: 'qc-title' }, title),
    h('span', { class: 'qc-sub' }, subParts.join(' · '))),
  h('span', { class: 'qc-play', 'aria-hidden': 'true' },
    busy ? h('span', { class: 'spinner sm' }) : icon('ic_play_arrow')));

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
  }, icon('ic_close', 'xs'));

  const progBar = pct > 0
    ? h('span', { class: 'qc-progress', 'aria-hidden': 'true' }, h('span', { style: { width: `${pct.toFixed(1)}%` } }))
    : null;

  barEl.replaceChildren(posterBtn, mainBtn, closeBtn, progBar);
  barEl.classList.add('show');
  barEl.removeAttribute('aria-hidden');
  document.documentElement.classList.add('has-qc');
}

export async function refreshQuickContinue() {
  if (!barEl) return;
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
    return;
  }
  if (auth.loggedIn) {
    const remote = await fetchRemoteLatest();
    currentItem = remote;
    render();
    return;
  }
  currentItem = null;
  render();
}

export function initQuickContinue() {
  if (barEl) return;
  const host = document.getElementById('main') || document.body;
  barEl = h('aside', { id: 'quick-continue', class: 'quick-continue', 'aria-label': 'Продолжить просмотр', 'aria-hidden': 'true' });
  host.append(barEl);

  const onWatch = () => refreshQuickContinue();
  for (const ev of ['watch-updated', 'watch-changed', 'player-closed', 'watch-synced', 'quick-continue-changed']) {
    window.addEventListener(ev, onWatch);
  }
  window.addEventListener('auth-changed', () => {
    historyCache = { uid: null, at: 0, item: null, inflight: null };
    refreshQuickContinue();
  });
  window.addEventListener('screen-shown', (e) => {
    currentScreen = e.detail?.name || '';
    render();
  });
  window.addEventListener('layout-changed', () => render());

  // Следим за появлением и закрытием встроенного / мини-плеера
  const mo = new MutationObserver(() => render());
  mo.observe(document.body, { childList: true });

  refreshQuickContinue();
}
