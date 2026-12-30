// UI-компоненты подсистемы загрузок: тост с кнопкой «Перейти», диалоги качества/способа,
// кнопка в верхней панели, детальная выдвижная панель (десктоп) / шторка (мобильные),
// живая карта сегментов и график скорости, а также полностью обновлённый раздел «Загрузки» в Настройках.
import { h, icon, iconButton, img, dialog, sheet, toast, overlayHost } from '../ui.js';
import { prefs } from '../store.js';
import { navigate } from '../router.js';
import {
  QUALITY_ORDER,
  RAY_OPTIONS,
  buildSpeedSparklinePoints,
  countLabel,
  formatBytes,
  formatEta,
  formatSpeed,
  normalizeRaysCount,
  pickDownloadQuality,
  proxiedStreamUrl,
  sortQualities,
} from './core.js';
import {
  clearAllDownloads,
  clearCompletedDownloads,
  enqueueDownloads,
  exportEpisode,
  getOfflinePlayback,
  initDownloads,
  moveDownload,
  onConcurrencyChanged,
  onRaysChanged,
  pauseAllDownloads,
  pauseDownload,
  refreshStorageStats,
  removeDownload,
  resumeAllDownloads,
  resumeDownload,
  subscribeDownloads,
} from './manager.js';
import { openElectronDownloadsDir, pickElectronExportDir } from './storage.js';

export const DOWNLOAD_METHODS = [
  { id: 'ask', short: 'Спрашивать', title: 'Спрашивать', sub: 'Выбирать способ при каждом скачивании' },
  { id: 'builtin', short: 'В приложение', title: 'Встроенный загрузчик', sub: 'Сохраняет в приложение для оффлайн-просмотра' },
  { id: 'system', short: 'Файлом', title: 'Системный загрузчик', sub: 'Сразу сохраняет видеофайлом на устройство' },
  { id: 'both', short: 'В оба', title: 'В оба', sub: 'Сохраняет и в приложение, и файлом на устройство' },
  { id: 'external', short: 'Внешний', title: 'Внешний загрузчик', sub: 'Копирует прямую ссылку для сторонней программы' },
];

export const METHOD_LABEL = Object.fromEntries(DOWNLOAD_METHODS.map((m) => [m.id, m.title]));

export function qualityPrefLabel(q) {
  if (!q || q === 'highest') return 'Наилучшее';
  if (q === 'lowest') return 'Наименьшее';
  if (q === 'ask') return 'Спрашивать';
  return String(q);
}

export function ratioOf(rec) {
  if (!rec) return 0;
  if (rec.status === 'completed') return 1;
  if (rec.kind === 'hls' && rec.segmentsTotal > 0) {
    return Math.max(0, Math.min(1, (rec.segmentsDone || 0) / rec.segmentsTotal));
  }
  if (rec.totalBytes > 0) {
    return Math.max(0, Math.min(1, (rec.downloadedBytes || 0) / rec.totalBytes));
  }
  return 0;
}

export function statusLineOf(rec) {
  if (!rec) return '';
  if (rec.status === 'queued') return 'В очереди';
  if (rec.status === 'preparing') return 'Подготовка…';
  if (rec.status === 'paused') {
    const pct = Math.round(ratioOf(rec) * 100);
    return pct > 0 ? `На паузе · ${pct}%` : 'На паузе';
  }
  if (rec.status === 'error') return rec.error || 'Ошибка загрузки';
  if (rec.status === 'completed') return `Готово · ${formatBytes(rec.downloadedBytes)}`;
  const pct = Math.round(ratioOf(rec) * 100);
  const parts = [`${pct}%`];
  const spd = formatSpeed(rec.speedBps);
  if (spd) parts.push(spd);
  const rem = Math.max(0, Number(rec.totalBytes || 0) - Number(rec.downloadedBytes || 0));
  const eta = formatEta(rem, rec.speedBps);
  if (eta) parts.push(eta);
  return parts.join(' · ');
}

export function metaLineOf(rec) {
  if (!rec) return '';
  const parts = [];
  if (rec.quality && rec.quality !== 'Default') parts.push(rec.quality);
  if (rec.sourceName) parts.push(rec.sourceName);
  if (rec.status !== 'completed' && rec.downloadedBytes > 0) {
    if (rec.totalBytes > 0) parts.push(`${formatBytes(rec.downloadedBytes)} / ${formatBytes(rec.totalBytes)}`);
    else parts.push(formatBytes(rec.downloadedBytes));
  } else if (rec.status === 'completed' && rec.kind === 'hls' && rec.segmentsTotal > 0) {
    parts.push('HLS оффлайн');
  }
  if (rec.status === 'downloading' && rec.raysActive > 0) {
    const cap = rec.hostCap || rec.raysTarget || rec.raysActive;
    parts.push(`${rec.raysActive}/${cap} пот.`);
  }
  return parts.join(' · ');
}

function transferModeLabel(rec) {
  const mode = rec?.transferMode || rec?.kind || '';
  if (mode === 'mp4-rays') return 'MP4 · динамические потоки';
  if (mode === 'mp4-single') return 'MP4 · один поток';
  if (mode === 'mp4-probe') return 'MP4 · проверка Range';
  if (mode === 'hls-parallel') return 'HLS · параллельные сегменты';
  return mode === 'hls' ? 'HLS' : 'MP4';
}

function isMobileViewport() {
  return typeof window !== 'undefined' && window.innerWidth <= 680;
}

function isMobileUA() {
  return typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
}

let actionToastTimer = 0;
export function toastWithAction(msg, actionLabel, onAction, { ms = 4800 } = {}) {
  let el = document.getElementById('dl-toast');
  if (!el) {
    el = h('div', { id: 'dl-toast', class: 'dl-toast', role: 'status', 'aria-live': 'polite' });
  }
  if (el.parentNode !== overlayHost()) overlayHost().append(el);
  const close = () => {
    clearTimeout(actionToastTimer);
    el.classList.remove('show');
  };
  el.replaceChildren(
    icon('ic_download', 'sm dl-toast-ic'),
    h('span', { class: 'dl-toast-msg' }, msg),
    actionLabel ? h('button', {
      type: 'button',
      class: 'dl-toast-act',
      onclick: () => { close(); onAction?.(); },
    }, actionLabel) : null,
  );
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(actionToastTimer);
  actionToastTimer = setTimeout(close, ms);
  return { close };
}

export function circularProgressRing(ratio, { paused = false, error = false, size = 32, stroke = 2.6, cls = '' } = {}) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const r = 15;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped);
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 36 36');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', `dl-ring${paused ? ' is-paused' : ''}${error ? ' is-error' : ''}${cls ? ` ${cls}` : ''}`);
  svg.setAttribute('aria-hidden', 'true');

  const track = document.createElementNS(svgNS, 'circle');
  track.setAttribute('class', 'dl-ring-track');
  track.setAttribute('cx', '18');
  track.setAttribute('cy', '18');
  track.setAttribute('r', String(r));
  track.setAttribute('stroke-width', String(stroke));

  const arc = document.createElementNS(svgNS, 'circle');
  arc.setAttribute('class', 'dl-ring-arc');
  arc.setAttribute('cx', '18');
  arc.setAttribute('cy', '18');
  arc.setAttribute('r', String(r));
  arc.setAttribute('stroke-width', String(stroke));
  arc.setAttribute('stroke-dasharray', c.toFixed(2));
  arc.setAttribute('stroke-dashoffset', offset.toFixed(2));

  svg.append(track, arc);
  return svg;
}

export function buildSpeedSparkline(history, { width = 220, height = 40 } = {}) {
  const pts = buildSpeedSparklinePoints(history, width, height);
  const wrap = h('div', { class: 'dl-spark' });
  const head = h('div', { class: 'dl-spark-head' },
    h('span', { class: 'dl-spark-label' }, 'Скорость'),
    h('span', { class: 'dl-spark-stats' },
      pts.peak > 0 && pts.line
        ? `пик ${formatSpeed(pts.peak)} · ср. ${formatSpeed(pts.avg)}`
        : 'ожидание данных…'));
  if (!pts.line) {
    wrap.append(head, h('div', { class: 'dl-spark-empty' }));
    return wrap;
  }
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('class', 'dl-spark-svg');
  svg.setAttribute('aria-hidden', 'true');

  const area = document.createElementNS(svgNS, 'path');
  area.setAttribute('d', pts.area);
  area.setAttribute('class', 'dl-spark-area');

  const line = document.createElementNS(svgNS, 'polyline');
  line.setAttribute('points', pts.line);
  line.setAttribute('class', 'dl-spark-line');

  svg.append(area, line);
  wrap.append(head, svg);
  return wrap;
}

export function buildSegmentMap(states) {
  const arr = Array.isArray(states) ? states : [];
  const wrap = h('div', { class: 'dl-map' });
  if (!arr.length) {
    wrap.append(h('div', { class: 'dl-map-empty' }, 'Карта сегментов появится после старта загрузки'));
    return wrap;
  }
  const bar = h('div', { class: 'dl-map-bar', role: 'img', 'aria-label': 'Карта загрузки сегментов' });
  for (const s of arr) {
    const cls = s === 'done' || s === 2 ? 'is-done'
      : s === 'active' || s === 1 ? 'is-active'
        : s === 'error' || s === 3 ? 'is-error'
          : 'is-idle';
    bar.append(h('span', { class: `dl-map-cell ${cls}` }));
  }
  wrap.append(bar);
  return wrap;
}

export async function playOfflineRecord(rec, allGroupItems) {
  const play = await getOfflinePlayback(rec.releaseId, rec.sourceId, rec.position);
  if (!play) {
    toast('Файлы серии недоступны. Попробуйте скачать заново.');
    return;
  }
  const { openBuiltinPlayer } = await import('../player.js');
  const release = {
    id: rec.releaseId,
    title_ru: rec.releaseTitle || 'Аниме',
    title_original: '',
    image: rec.poster || '',
  };
  const groupList = (allGroupItems && allGroupItems.length ? allGroupItems : [rec])
    .filter((x) => x.status === 'completed');
  const episodes = groupList.map((item) => ({
    releaseId: item.releaseId,
    sourceId: item.sourceId,
    position: item.position,
    name: item.epName || `${item.position} серия`,
    url: item.episodeUrl || '',
    source: { id: item.sourceId, name: item.sourceName || '' },
  }));
  const index = Math.max(0, groupList.findIndex((x) => x.id === rec.id));
  const qKey = rec.quality || 'Default';
  const resolved = {
    url: play.url,
    qualities: { [qKey]: play.url },
    referer: '',
    cookie: '',
    download: {},
    skip: rec.skip || null,
    _offline: true,
    _offlineRevoke: play.revoke || null,
  };
  openBuiltinPlayer({
    release,
    episodes,
    index,
    sort: 1,
    resolved,
    dub: rec.sourceName || '',
    typeId: rec.typeId,
  });
}

export async function handleExportRecord(rec) {
  toast('Подготовка файла…', { ms: 1800 });
  const res = await exportEpisode(rec.id);
  if (res?.ok && res?.unverified) toast(`Загрузка файла запущена: ${res.filename}`, { ok: true });
  else if (res?.ok) toast(`Сохранено: ${res.filename}`, { ok: true });
  else if (res?.canceled) { /* user canceled */ }
  else toast(res?.error || 'Не удалось экспортировать файл');
}

function patchDetailedActiveRow(row, rec, { idx = 0, total = 1, expandedSet, onToggleExpand, compact = false, showRelease = false } = {}) {
  const r = ratioOf(rec);
  const pct = (r * 100).toFixed(1);
  const isPaused = rec.status === 'paused';
  const isError = rec.status === 'error';
  const isDownloading = rec.status === 'downloading';
  const isPreparing = rec.status === 'preparing';
  const isActive = isDownloading || isPreparing || rec.status === 'queued';
  const isExpanded = expandedSet ? expandedSet.has(rec.id) : false;

  row.className = `dl-item${compact ? ' is-compact' : ''}${isDownloading ? ' is-live' : ''}${isPaused ? ' is-paused' : ''}${isError ? ' is-error' : ''}${isExpanded ? ' is-expanded' : ''}`;
  row._rec = rec;

  const titleEl = row._titleEl;
  const subTitle = showRelease && rec.releaseTitle
    ? `${rec.releaseTitle} · ${rec.epName || `${rec.position} серия`}`
    : (rec.epName || `${rec.position} серия`);
  if (titleEl.textContent !== subTitle) titleEl.textContent = subTitle;

  const statusText = statusLineOf(rec);
  row._statusEl.className = `dl-item-status${isError ? ' is-error' : isDownloading ? ' is-live' : ''}`;
  if (row._statusEl.textContent !== statusText) row._statusEl.textContent = statusText;

  const metaText = metaLineOf(rec);
  if (row._metaEl.textContent !== metaText) row._metaEl.textContent = metaText;

  row._barEl.className = `dl-bar${isDownloading ? ' is-live' : ''}${isPaused ? ' is-paused' : ''}${isError ? ' is-error' : ''}${isPreparing ? ' is-indet' : ''}`;
  row._barFill.style.width = `${isPreparing ? 35 : Math.max(0, Math.min(100, Number(pct)))}%`;

  row._upBtn.disabled = idx <= 0;
  row._downBtn.disabled = idx >= total - 1;
  row._queueEl.hidden = total <= 1;

  const toggleTitle = isPaused ? 'Продолжить' : isError ? 'Повторить' : 'Пауза';
  if (row._toggleState !== `${isActive}|${isPaused}|${isError}`) {
    row._toggleState = `${isActive}|${isPaused}|${isError}`;
    row._toggleBtn.title = toggleTitle;
    row._toggleBtn.setAttribute('aria-label', toggleTitle);
    row._toggleBtn.className = `dl-ctl-btn${isError ? ' is-error' : ''}`;
    row._toggleBtn.replaceChildren(icon(isError ? 'ic_preference_update' : isPaused ? 'ic_player_play' : 'ic_player_pause', 'xs'));
  }

  row._expBtn.setAttribute('aria-expanded', String(isExpanded));
  row._expBtn.className = `dl-ctl-btn dl-exp-btn${isExpanded ? ' is-open' : ''}`;

  if (isExpanded) {
    row._drawer.hidden = false;
    const throttled = rec.hostCap > 0 && rec.raysTarget > 0 && rec.hostCap < rec.raysTarget;
    const chips = [
      h('span', { class: 'dl-tele-chip' }, transferModeLabel(rec)),
      rec.hostName ? h('span', { class: 'dl-tele-chip' }, rec.hostName) : null,
      rec.raysTarget > 0 ? h('span', { class: `dl-tele-chip${throttled ? ' is-warn' : ''}` },
        throttled ? `Лимит хоста: ${rec.hostCap}/${rec.raysTarget} пот.` : `Потоков: ${rec.raysActive || 0}/${rec.hostCap || rec.raysTarget}`) : null,
    ].filter(Boolean);
    row._drawer.replaceChildren(
      h('div', { class: 'dl-tele-row' }, ...chips),
      buildSegmentMap(rec.mapStates),
      buildSpeedSparkline(rec.speedHistory, { width: compact ? 260 : 320, height: compact ? 34 : 42 }),
    );
  } else {
    row._drawer.hidden = true;
  }

  row._onToggleExpand = onToggleExpand;
}

export function buildDetailedActiveRow(rec, opts = {}) {
  const titleEl = h('div', { class: 'dl-item-title' });
  const statusEl = h('div', { class: 'dl-item-status' });
  const metaEl = h('div', { class: 'dl-item-meta' });
  const barFill = h('span', { class: 'dl-bar-fill' });
  const barEl = h('div', { class: 'dl-bar' }, barFill);

  const upBtn = h('button', {
    type: 'button',
    class: 'dl-qmove-btn',
    title: 'Поднять выше в очереди',
    'aria-label': 'Поднять выше в очереди',
    onclick: (e) => { e.stopPropagation(); moveDownload(row._rec.id, -1); },
  }, icon('ic_arrow_upward', 'xs'));
  const downBtn = h('button', {
    type: 'button',
    class: 'dl-qmove-btn',
    title: 'Опустить ниже в очереди',
    'aria-label': 'Опустить ниже в очереди',
    onclick: (e) => { e.stopPropagation(); moveDownload(row._rec.id, 1); },
  }, icon('ic_arrow_downward', 'xs'));
  const queueEl = h('div', { class: 'dl-queue-ctl' }, upBtn, downBtn);

  const toggleBtn = h('button', {
    type: 'button',
    class: 'dl-ctl-btn',
    onclick: (e) => {
      e.stopPropagation();
      const cur = row._rec;
      if (cur.status === 'downloading' || cur.status === 'preparing' || cur.status === 'queued') pauseDownload(cur.id);
      else resumeDownload(cur.id);
    },
  });
  const cancelBtn = h('button', {
    type: 'button',
    class: 'dl-ctl-btn is-muted',
    title: 'Отменить и удалить',
    'aria-label': 'Отменить и удалить',
    onclick: (e) => { e.stopPropagation(); removeDownload(row._rec.id); },
  }, icon('ic_close', 'xs'));
  const expBtn = h('button', {
    type: 'button',
    class: 'dl-ctl-btn dl-exp-btn',
    title: 'Детали загрузки',
    'aria-label': 'Показать карту сегментов и скорость',
    onclick: (e) => { e.stopPropagation(); row._onToggleExpand?.(row._rec.id); },
  }, icon('ic_chevron_end', 'xs'));

  const drawer = h('div', { class: 'dl-item-drawer', hidden: true });
  const row = h('div', { class: 'dl-item' },
    h('div', { class: 'dl-item-main' },
      h('div', { class: 'dl-item-copy' },
        h('div', { class: 'dl-item-head' }, titleEl, statusEl),
        barEl,
        metaEl),
      h('div', { class: 'dl-item-actions' }, queueEl, toggleBtn, expBtn, cancelBtn)),
    drawer);

  row._titleEl = titleEl;
  row._statusEl = statusEl;
  row._metaEl = metaEl;
  row._barEl = barEl;
  row._barFill = barFill;
  row._upBtn = upBtn;
  row._downBtn = downBtn;
  row._queueEl = queueEl;
  row._toggleBtn = toggleBtn;
  row._cancelBtn = cancelBtn;
  row._expBtn = expBtn;
  row._drawer = drawer;
  row._toggleState = '';
  row._rec = rec;
  row._onToggleExpand = opts.onToggleExpand;

  patchDetailedActiveRow(row, rec, opts);
  return row;
}

export function updateDetailedActiveRow(row, rec, opts = {}) {
  patchDetailedActiveRow(row, rec, opts);
  return row;
}

export function openDownloadMethodDialog() {
  return new Promise((resolve) => {
    const current = prefs.get('DOWNLOAD_METHOD') || 'ask';
    let done = false;
    const list = h('div', { class: 'dl-method-list', role: 'radiogroup', 'aria-label': 'Способ загрузки видео' },
      DOWNLOAD_METHODS.map((m) => {
        const active = m.id === current;
        return h('button', {
          type: 'button',
          class: `dl-method-item${active ? ' active' : ''}`,
          role: 'radio',
          'aria-checked': String(active),
          onclick: () => {
            done = true;
            prefs.set('DOWNLOAD_METHOD', m.id);
            d.close();
            resolve(m.id);
          },
        },
        h('span', { class: `dl-radio${active ? ' on' : ''}`, 'aria-hidden': 'true' }),
        h('span', { class: 'dl-method-copy' },
          h('span', { class: 'dl-method-title' }, m.title),
          h('span', { class: 'dl-method-sub' }, m.sub)));
      }));
    const d = dialog({
      title: 'Способ загрузки видео',
      cls: 'dl-dialog',
      content: list,
      actions: [{ label: 'Закрыть' }],
      onClose: () => { if (!done) resolve(null); },
    });
  });
}

export function openDownloadQualityDialog({
  available = ['480p', '720p', '1080p'],
  initialQuality,
  method = 'ask',
  count = 1,
} = {}) {
  return new Promise((resolve) => {
    const cleanAvail = sortQualities(available.filter((q) => QUALITY_ORDER.includes(q)));
    const listQualities = cleanAvail.length ? cleanAvail : ['480p', '720p', '1080p'];
    const savedQuality = initialQuality || prefs.get('DOWNLOAD_QUALITY') || 'highest';
    let selectedQuality = (savedQuality === 'lowest' || savedQuality === 'highest' || listQualities.includes(savedQuality))
      ? savedQuality
      : pickDownloadQuality(listQualities, savedQuality) || 'highest';
    let selectedMethod = method === 'ask' ? 'builtin' : method;
    let askAlways = prefs.get('DOWNLOAD_ASK_QUALITY') !== false;
    let hinted = false;
    let done = false;

    const showHintOnce = () => {
      if (hinted) return;
      hinted = true;
      toast('Изменить этот параметр всегда можно в Настройках', { ms: 2800 });
    };

    const presetRow = h('div', { class: 'dl-q-row dl-q-presets' });
    const exactRow = h('div', { class: 'dl-q-row dl-q-exact' });

    const paintQualities = () => {
      const mkChip = (val, label) => {
        const on = selectedQuality === val;
        return h('button', {
          type: 'button',
          class: `dl-q-chip${on ? ' on' : ''}`,
          'aria-pressed': String(on),
          onclick: () => {
            if (selectedQuality !== val) {
              selectedQuality = val;
              showHintOnce();
              paintQualities();
            }
          },
        }, on ? icon('ic_check', 'xs') : null, h('span', null, label));
      };
      presetRow.replaceChildren(
        mkChip('lowest', 'Наименьшее'),
        mkChip('highest', 'Наилучшее'),
      );
      exactRow.replaceChildren(...listQualities.map((q) => mkChip(q, q)));
    };
    paintQualities();

    const destRow = method === 'ask' ? h('div', { class: 'dl-dest-wrap' },
      h('div', { class: 'dl-field-label' }, 'Куда сохранить'),
      h('div', { class: 'dl-q-row dl-dest-row' })) : null;

    const paintDest = () => {
      if (!destRow) return;
      const box = destRow.querySelector('.dl-dest-row');
      const opts = [
        { id: 'builtin', label: 'В приложение' },
        { id: 'system', label: 'Файлом' },
        { id: 'both', label: 'В оба' },
      ];
      box.replaceChildren(...opts.map((o) => {
        const on = selectedMethod === o.id;
        return h('button', {
          type: 'button',
          class: `dl-q-chip${on ? ' on' : ''}`,
          'aria-pressed': String(on),
          onclick: () => {
            selectedMethod = o.id;
            paintDest();
          },
        }, on ? icon('ic_check', 'xs') : null, h('span', null, o.label));
      }));
    };
    paintDest();

    const cb = h('input', { type: 'checkbox', class: 'dl-checkbox-input' });
    cb.checked = askAlways;
    cb.onchange = () => { askAlways = cb.checked; };

    const content = h('div', { class: 'dl-q-dialog' },
      count > 1 ? h('div', { class: 'dl-q-count' }, `Выбрано: ${countLabel(count, 'серия', 'серии', 'серий')}`) : null,
      h('div', { class: 'dl-field-label' }, 'Качество'),
      presetRow,
      exactRow,
      destRow,
      h('label', { class: 'dl-check-row' }, cb, h('span', null, 'Спрашивать всегда')));

    const d = dialog({
      title: 'Качество загрузки',
      cls: 'dl-dialog',
      content,
      actions: [
        { label: 'Отмена', onClick: () => { done = true; resolve(null); } },
        {
          label: 'Скачать',
          primary: true,
          onClick: () => {
            done = true;
            prefs.set('DOWNLOAD_QUALITY', selectedQuality);
            prefs.set('DOWNLOAD_ASK_QUALITY', askAlways);
            resolve({ quality: selectedQuality, exportMode: selectedMethod });
          },
        },
      ],
      onClose: () => { if (!done) resolve(null); },
    });
    return d;
  });
}

async function copyTextSafe(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function probeQualitiesForFirst(item) {
  if (!item) return null;
  try {
    const { resolveEpisode } = await import('../player.js');
    const ep = {
      releaseId: item.releaseId,
      sourceId: item.sourceId,
      position: item.position,
      url: item.episodeUrl || '',
      _fallbackUrl: item.fallbackUrl || undefined,
      source: { name: item.sourceName || '' },
    };
    const res = await Promise.race([
      resolveEpisode(ep),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3500)),
    ]);
    const qs = [...new Set([...Object.keys(res?.download || {}), ...Object.keys(res?.qualities || {})])];
    return { qualities: qs, resolved: res };
  } catch {
    return null;
  }
}

export async function requestEpisodeDownload(items, { availableQualities = null, skipDialogs = false } = {}) {
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (!list.length) return [];

  const method = prefs.get('DOWNLOAD_METHOD') || 'ask';
  if (method === 'external') {
    const probe = await probeQualitiesForFirst(list[0]);
    const res = probe?.resolved;
    const qs = sortQualities(Object.keys(res?.download || res?.qualities || {}));
    const q = pickDownloadQuality(qs, prefs.get('DOWNLOAD_QUALITY') || 'highest');
    const raw = (q && (res?.download?.[q] || res?.qualities?.[q])) || '';
    if (!raw) {
      toast('Не удалось получить ссылку для внешнего загрузчика');
      return [];
    }
    const absolute = new URL(proxiedStreamUrl(raw, res?.referer || '', res?.cookie || ''), location.origin).href;
    const ok = await copyTextSafe(absolute);
    toast(ok ? 'Ссылка для загрузки скопирована' : 'Откройте раздел «Загрузки» для экспорта', { ok });
    return [];
  }

  let avail = Array.isArray(availableQualities) && availableQualities.length ? availableQualities : null;
  if (!avail && list.length === 1) {
    const probe = await probeQualitiesForFirst(list[0]);
    if (probe?.qualities?.length) avail = probe.qualities;
  }

  let quality = prefs.get('DOWNLOAD_QUALITY') || 'highest';
  let exportMode = method === 'system' ? 'system' : method === 'both' ? 'both' : 'builtin';

  const shouldAsk = !skipDialogs && (prefs.get('DOWNLOAD_ASK_QUALITY') !== false || method === 'ask');
  if (shouldAsk) {
    const choice = await openDownloadQualityDialog({
      available: avail || ['480p', '720p', '1080p'],
      initialQuality: quality,
      method,
      count: list.length,
    });
    if (!choice) return [];
    quality = choice.quality;
    if (method === 'ask') exportMode = choice.exportMode || 'builtin';
  }

  const added = await enqueueDownloads(list, { quality, exportMode });
  if (added.length) {
    toastWithAction(
      `Добавлено в загрузки: ${countLabel(added.length, 'серия', 'серии', 'серий')}`,
      'Открыть',
      () => toggleDownloadsPanel(),
    );
  } else {
    toast('Эти серии уже добавлены в загрузки');
  }
  return added;
}

// ---------- Выдвижная панель (десктоп) / bottom-sheet (мобильные) ----------
let activePanel = null;

export function closeDownloadsPanel() {
  if (!activePanel) return;
  const p = activePanel;
  activePanel = null;
  p.cleanup();
}

export function toggleDownloadsPanel(anchorBtn = null) {
  if (activePanel) {
    const sameAnchor = anchorBtn && activePanel.anchor === anchorBtn;
    closeDownloadsPanel();
    if (sameAnchor) return;
  }

  const expandedSet = new Set();
  const rowCache = new Map();
  let lastSnap = null;
  const mobile = isMobileViewport();

  const backdrop = h('div', {
    class: `dlp-backdrop${mobile ? ' is-sheet' : ' is-popover'}`,
    onclick: (e) => { if (e.target === backdrop) closeDownloadsPanel(); },
  });

  const panel = h('section', {
    class: `dlp-panel${mobile ? ' is-sheet' : ' is-popover'}`,
    role: 'dialog',
    'aria-label': 'Менеджер загрузок',
    onclick: (e) => e.stopPropagation(),
  });

  const speedBadge = h('span', { class: 'dlp-speed', hidden: true });
  const openFullBtn = h('button', {
    type: 'button',
    class: 'dlp-head-link',
    onclick: () => { closeDownloadsPanel(); navigate('downloads'); },
  }, 'Весь экран');
  const closeBtn = iconButton('ic_close', 'Закрыть', () => closeDownloadsPanel(), 'sm');

  const grabber = h('div', { class: 'dlp-grabber', 'aria-hidden': 'true', hidden: !mobile });
  const head = h('header', { class: 'dlp-head' },
    h('div', { class: 'dlp-head-title-wrap' },
      h('h3', { class: 'dlp-title' }, 'Загрузки'),
      speedBadge),
    h('div', { class: 'dlp-head-actions' }, openFullBtn, closeBtn));

  const toolbar = h('div', { class: 'dlp-toolbar' });
  const body = h('div', { class: 'dlp-body' });
  const activeSec = h('div', { class: 'dlp-sec' });
  const activeList = h('div', { class: 'dlp-list' });
  const doneSec = h('div', { class: 'dlp-sec' });
  const doneList = h('div', { class: 'dlp-list' });
  const emptyBox = h('div', { class: 'dlp-empty', hidden: true });
  const foot = h('footer', { class: 'dlp-foot' });

  activeSec.append(activeList);
  doneSec.append(doneList);
  body.append(activeSec, doneSec, emptyBox);
  panel.append(grabber, head, toolbar, body, foot);
  backdrop.append(panel);
  overlayHost().append(backdrop);

  // Позиционирование поповера на десктопе под кнопкой в верхней панели
  const positionPopover = () => {
    if (isMobileViewport()) {
      grabber.hidden = false;
      panel.classList.add('is-sheet');
      panel.classList.remove('is-popover');
      backdrop.classList.add('is-sheet');
      backdrop.classList.remove('is-popover');
      panel.style.top = '';
      panel.style.right = '';
      panel.style.left = '';
      return;
    }
    grabber.hidden = true;
    panel.classList.remove('is-sheet');
    panel.classList.add('is-popover');
    backdrop.classList.remove('is-sheet');
    backdrop.classList.add('is-popover');
    const popW = Math.min(440, window.innerWidth - 24);
    const maxRight = Math.max(12, window.innerWidth - popW - 12);
    if (anchorBtn && anchorBtn.isConnected) {
      const r = anchorBtn.getBoundingClientRect();
      const top = Math.min(window.innerHeight - 160, Math.max(12, Math.round(r.bottom + 8)));
      const right = Math.min(maxRight, Math.max(12, Math.round(window.innerWidth - r.right)));
      panel.style.top = `${top}px`;
      panel.style.right = `${right}px`;
    } else {
      panel.style.top = '64px';
      panel.style.right = `${Math.min(maxRight, 16)}px`;
    }
  };
  positionPopover();

  const toggleExpand = (id) => {
    if (expandedSet.has(id)) expandedSet.delete(id);
    else expandedSet.add(id);
    if (lastSnap) paint(lastSnap);
  };

  const paintDoneItem = (rec, allDone) => {
    const thumb = h('div', { class: 'dlp-done-thumb' });
    if (rec.poster) {
      const im = img(rec.poster, 'dlp-done-img', rec.releaseTitle || '');
      im.addEventListener('error', () => { im.remove(); thumb.replaceChildren(icon('ic_download', 'xs muted')); }, { once: true });
      thumb.append(im);
    } else {
      thumb.append(icon('ic_download', 'xs muted'));
    }
    return h('div', {
      class: 'dlp-done-row',
      role: 'button',
      tabindex: '0',
      onclick: () => { closeDownloadsPanel(); playOfflineRecord(rec, allDone); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); closeDownloadsPanel(); playOfflineRecord(rec, allDone); } },
    },
    thumb,
    h('div', { class: 'dlp-done-copy' },
      h('div', { class: 'dlp-done-title' }, rec.epName || `${rec.position} серия`),
      h('div', { class: 'dlp-done-sub' }, [rec.releaseTitle, rec.quality !== 'Default' ? rec.quality : '', formatBytes(rec.downloadedBytes)].filter(Boolean).join(' · '))),
    h('div', { class: 'dlp-done-actions' },
      iconButton('ic_export_variant', 'Сохранить файлом', (e) => { e.stopPropagation(); handleExportRecord(rec); }, 'sm'),
      iconButton('ic_trash_outline', 'Удалить', (e) => { e.stopPropagation(); removeDownload(rec.id); }, 'sm')));
  };

  // Постоянные узлы футера (обновляются точечно без пересоздания DOM)
  const footUsed = h('span', { class: 'dlp-foot-used' });
  const footGearSpan = h('span', null, '');
  const footBarFill = h('span', { style: { width: '0%' } });
  foot.append(
    h('div', { class: 'dlp-foot-top' },
      footUsed,
      h('button', {
        type: 'button',
        class: 'dlp-foot-gear',
        title: 'Настройки загрузок',
        onclick: () => { closeDownloadsPanel(); navigate('settings', { section: 'downloads' }); },
      }, icon('ic_tune', 'xs'), footGearSpan)),
    h('div', { class: 'dl-storage-bar' }, footBarFill));

  let lastToolbarKey = '';
  let lastDoneKey = '';
  let emptyShown = false;

  const paint = (snap) => {
    lastSnap = snap;
    const totalSpd = formatSpeed(snap.totalSpeedBps);
    if (totalSpd && snap.runningCount > 0) {
      speedBadge.hidden = false;
      speedBadge.textContent = `↓ ${totalSpd}`;
    } else {
      speedBadge.hidden = true;
    }

    // Toolbar actions (пересоздаём только при смене состояния кнопок)
    const allPaused = snap.allPaused || (snap.runningCount === 0 && snap.queuedCount === 0);
    const tbKey = `${snap.activeTotal > 0 ? (allPaused ? 'p' : 'r') : '0'}|${snap.completedTotal > 0 ? snap.completedTotal : '0'}`;
    if (tbKey !== lastToolbarKey) {
      lastToolbarKey = tbKey;
      const tools = [];
      if (snap.activeTotal > 0) {
        tools.push(h('button', {
          type: 'button',
          class: 'dlp-tool-btn is-primary',
          onclick: () => { if (allPaused) resumeAllDownloads(); else pauseAllDownloads(); },
        },
        icon(allPaused ? 'ic_player_play' : 'ic_player_pause', 'xs'),
        h('span', null, allPaused ? 'Продолжить все' : 'Пауза всех')));
      }
      if (snap.completedTotal > 0) {
        tools.push(h('button', {
          type: 'button',
          class: 'dlp-tool-btn',
          onclick: () => {
            dialog({
              title: 'Очистить скачанные серии?',
              content: h('p', null, `Будет удалено ${countLabel(snap.completedTotal, 'серия', 'серии', 'серий')} из хранилища.`),
              actions: [
                { label: 'Отмена' },
                { label: 'Очистить', primary: true, onClick: () => clearCompletedDownloads() },
              ],
            });
          },
        }, h('span', null, 'Очистить готовые')));
      }
      toolbar.hidden = tools.length === 0;
      toolbar.replaceChildren(...tools);
    }

    // Active queue with keyed row patching
    if (snap.activeTotal > 0) {
      activeSec.hidden = false;
      if (!activeSec._hd) {
        activeSec._hd = h('div', { class: 'dlp-sec-head' });
        activeSec.prepend(activeSec._hd);
      }
      activeSec._hd.textContent = `Очередь · ${snap.activeTotal}`;
      const seen = new Set();
      const orderedNodes = [];
      snap.active.forEach((rec, idx) => {
        seen.add(rec.id);
        let row = rowCache.get(rec.id);
        const opts = {
          idx,
          total: snap.active.length,
          expandedSet,
          onToggleExpand: toggleExpand,
          compact: true,
          showRelease: true,
        };
        if (!row) {
          row = buildDetailedActiveRow(rec, opts);
          rowCache.set(rec.id, row);
        } else {
          updateDetailedActiveRow(row, rec, opts);
        }
        orderedNodes.push(row);
      });
      for (const k of [...rowCache.keys()]) if (!seen.has(k)) rowCache.delete(k);
      // Перестраиваем порядок только если изменились ключи/позиции
      const curChildren = [...activeList.children];
      const sameOrder = curChildren.length === orderedNodes.length && curChildren.every((el, i) => el === orderedNodes[i]);
      if (!sameOrder) activeList.replaceChildren(...orderedNodes);
    } else {
      activeSec.hidden = true;
      rowCache.clear();
      activeList.replaceChildren();
    }

    // Recent completed list (мемоизирован, чтобы не мигали постеры каждые 450 мс)
    if (snap.completedTotal > 0) {
      doneSec.hidden = false;
      if (!doneSec._hd) {
        doneSec._hd = h('div', { class: 'dlp-sec-head' });
        doneSec.prepend(doneSec._hd);
      }
      const maxShown = snap.activeTotal > 0 ? 4 : 8;
      doneSec._hd.textContent = `Скачанные · ${snap.completedTotal}`;
      const slice = snap.completed.slice(0, maxShown);
      const doneKey = `${maxShown}|${snap.completedTotal}|${slice.map((r) => `${r.id}:${r.downloadedBytes}:${r.completedAt || r.updatedAt || 0}`).join(',')}`;
      if (doneKey !== lastDoneKey) {
        lastDoneKey = doneKey;
        const nodes = slice.map((r) => paintDoneItem(r, snap.completed));
        if (snap.completedTotal > maxShown) {
          nodes.push(h('button', {
            type: 'button',
            class: 'dlp-more-btn',
            onclick: () => { closeDownloadsPanel(); navigate('downloads'); },
          }, `Показать все (${snap.completedTotal})`));
        }
        doneList.replaceChildren(...nodes);
      }
    } else {
      doneSec.hidden = true;
      if (lastDoneKey) {
        lastDoneKey = '';
        doneList.replaceChildren();
      }
    }

    const isEmpty = snap.activeTotal === 0 && snap.completedTotal === 0;
    emptyBox.hidden = !isEmpty;
    if (isEmpty && !emptyShown) {
      emptyShown = true;
      emptyBox.replaceChildren(
        icon('ic_download', 'muted'),
        h('div', { class: 'dlp-empty-t' }, 'Очередь пуста'),
        h('div', { class: 'dlp-empty-s' }, 'Добавьте серии кнопкой скачивания, чтобы смотреть их оффлайн.'));
    }

    // Footer: точечное обновление без пересоздания узлов
    const freeTxt = snap.freeBytes != null ? `Свободно ${formatBytes(snap.freeBytes)}` : 'Хранилище приложения';
    const pct = Math.max(0, Math.min(100, (snap.storageRatio || 0) * 100));
    footUsed.textContent = `${formatBytes(snap.usedBytes)} · ${freeTxt}`;
    footGearSpan.textContent = `До ${snap.targetRays || 8} пот.`;
    footBarFill.style.width = `${pct.toFixed(1)}%`;
  };

  initDownloads().then(() => refreshStorageStats()).catch(() => {});
  const unsub = subscribeDownloads(paint);

  const onKey = (e) => { if (e.key === 'Escape') closeDownloadsPanel(); };
  const onResize = () => positionPopover();
  window.addEventListener('keydown', onKey);
  window.addEventListener('resize', onResize);
  requestAnimationFrame(() => backdrop.classList.add('show'));

  activePanel = {
    anchor: anchorBtn,
    cleanup: () => {
      unsub();
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      backdrop.classList.remove('show');
      setTimeout(() => backdrop.remove(), 180);
    },
  };
}

export function downloadsEntryButton() {
  const ringEl = circularProgressRing(0, { size: 36, stroke: 2.5, cls: 'dl-topbar-ring' });
  const arcEl = ringEl.querySelector('.dl-ring-arc');
  const ringCircumference = parseFloat(arcEl?.getAttribute('stroke-dasharray') || '0') || 0;
  const icEl = icon('ic_download', 'dl-topbar-ic');
  const badgeEl = h('span', { class: 'dl-topbar-badge', hidden: true });
  ringEl.setAttribute('hidden', '');

  const btn = h('button', {
    type: 'button',
    class: 'icon-btn dl-topbar-btn',
    title: 'Загрузки',
    'aria-label': 'Загрузки',
    hidden: true,
    onclick: (e) => {
      e.stopPropagation();
      toggleDownloadsPanel(btn);
    },
  }, ringEl, icEl, badgeEl);

  let lastMode = '';
  let lastBadge = '';
  let lastOffset = '';
  let lastTitle = '';

  const paint = (snap) => {
    const show = (snap.activeTotal > 0 || snap.completedTotal > 0);
    if (btn.hidden === show) btn.hidden = !show;
    if (!show) {
      lastMode = 'hidden';
      return;
    }
    if (snap.activeTotal > 0) {
      let sumRatio = 0;
      let count = 0;
      for (const r of snap.active) {
        if (r.status === 'downloading' || r.status === 'paused' || r.status === 'preparing') {
          sumRatio += ratioOf(r);
          count++;
        }
      }
      const avg = Math.max(0, Math.min(1, count > 0 ? sumRatio / count : 0));
      const badge = snap.activeTotal > 9 ? '9+' : String(snap.activeTotal);
      const spd = formatSpeed(snap.totalSpeedBps);
      const title = spd ? `Загрузки (${snap.activeTotal}) · ↓ ${spd}` : `Загрузки (${snap.activeTotal} в процессе)`;
      const mode = snap.runningCount > 0 ? 'run' : snap.allPaused ? 'pause' : 'active';
      if (mode !== lastMode) {
        lastMode = mode;
        btn.classList.add('has-active');
        btn.classList.remove('is-done');
        btn.classList.toggle('is-running', snap.runningCount > 0);
        ringEl.classList.toggle('is-paused', !!snap.allPaused);
        icEl.classList.add('sm');
        ringEl.removeAttribute('hidden');
        badgeEl.hidden = false;
      }
      if (badge !== lastBadge) {
        lastBadge = badge;
        badgeEl.textContent = badge;
      }
      if (arcEl && ringCircumference > 0) {
        const offset = (ringCircumference * (1 - avg)).toFixed(2);
        if (offset !== lastOffset) {
          lastOffset = offset;
          arcEl.setAttribute('stroke-dashoffset', offset);
        }
      }
      if (title !== lastTitle) {
        lastTitle = title;
        btn.title = title;
        btn.setAttribute('aria-label', title);
      }
    } else {
      const title = `Загрузки (${snap.completedTotal} скачано)`;
      if (lastMode !== 'done') {
        lastMode = 'done';
        lastBadge = '';
        lastOffset = '';
        btn.classList.remove('has-active', 'is-running');
        btn.classList.add('is-done');
        icEl.classList.remove('sm');
        ringEl.setAttribute('hidden', '');
        badgeEl.hidden = true;
      }
      if (title !== lastTitle) {
        lastTitle = title;
        btn.title = title;
        btn.setAttribute('aria-label', title);
      }
    }
  };
  let unsub = () => {};
  initDownloads().catch(() => {});
  unsub = subscribeDownloads((snap) => {
    if (!btn.isConnected && btn.__dlMounted) { unsub(); return; }
    if (btn.isConnected) btn.__dlMounted = true;
    paint(snap);
  });
  return btn;
}

// ---------- Полностью обновлённый раздел «Загрузки» в Настройках ----------
function segmentedControl(options, getValue, onSelect, { cls = '' } = {}) {
  const wrap = h('div', { class: `dls-seg${cls ? ` ${cls}` : ''}`, role: 'group' });
  const btns = options.map((opt) => h('button', {
    type: 'button',
    class: 'dls-seg-btn',
    onclick: () => {
      onSelect(opt.value);
      sync();
    },
  }, opt.label));
  wrap.append(...btns);
  const sync = () => {
    const cur = getValue();
    options.forEach((opt, i) => {
      const on = String(cur) === String(opt.value);
      btns[i].classList.toggle('is-active', on);
      btns[i].setAttribute('aria-pressed', String(on));
    });
  };
  sync();
  return { el: wrap, sync };
}

export function downloadsSection(registerCleanup) {
  const wrap = h('div', { class: 'dls-root' });

  // Hero: хранилище + живая телеметрия + быстрые действия
  const storageUsedEl = h('span', { class: 'dls-hero-used' }, '0 Б занято');
  const storageFreeEl = h('span', { class: 'dls-hero-free' }, 'Хранилище приложения');
  const storageBarFill = h('span', { class: 'dls-hero-fill' });
  const kpiActive = h('b', null, '0');
  const kpiDone = h('b', null, '0');
  const kpiSpeed = h('b', null, '—');
  const kpiSpeedCard = h('div', { class: 'dls-kpi dls-kpi-speed' }, kpiSpeed, h('span', null, 'Скорость'));

  const openMgrBtn = h('button', {
    type: 'button',
    class: 'dls-btn is-primary',
    onclick: () => navigate('downloads'),
  }, icon('ic_download', 'xs'), h('span', null, 'Открыть менеджер'));

  const clearBtn = h('button', {
    type: 'button',
    class: 'dls-btn is-danger',
    hidden: true,
    onclick: () => {
      dialog({
        title: 'Удалить все загрузки?',
        content: h('p', null, 'Все скачанные серии и незавершённая очередь будут удалены из памяти приложения.'),
        actions: [
          { label: 'Отмена' },
          {
            label: 'Удалить',
            primary: true,
            onClick: async () => {
              await clearAllDownloads();
              toast('Все загрузки удалены', { ok: true });
            },
          },
        ],
      });
    },
  }, icon('ic_trash_outline', 'xs'), h('span', null, 'Очистить всё'));

  const hero = h('section', { class: 'dls-hero' },
    h('div', { class: 'dls-hero-head' },
      h('div', { class: 'dls-hero-title-wrap' },
        h('div', { class: 'dls-hero-title' }, 'Хранилище загрузок'),
        storageUsedEl),
      storageFreeEl),
    h('div', { class: 'dls-hero-bar' }, storageBarFill),
    h('div', { class: 'dls-kpis' },
      h('div', { class: 'dls-kpi' }, kpiActive, h('span', null, 'Активных')),
      h('div', { class: 'dls-kpi' }, kpiDone, h('span', null, 'Скачано')),
      kpiSpeedCard),
    h('div', { class: 'dls-hero-actions' }, openMgrBtn, clearBtn));

  // Карточка 1: Сохранение и качество
  const methodDesc = h('div', { class: 'dls-hint' });
  const methodSeg = segmentedControl(
    DOWNLOAD_METHODS.map((m) => ({ value: m.id, label: m.short })),
    () => prefs.get('DOWNLOAD_METHOD') || 'ask',
    (v) => { prefs.set('DOWNLOAD_METHOD', v); paintStatic(); },
    { cls: 'is-wrap' },
  );

  const qualityOptions = [
    { value: 'lowest', label: 'Мин.' },
    { value: '480p', label: '480p' },
    { value: '720p', label: '720p' },
    { value: '1080p', label: '1080p' },
    { value: 'highest', label: 'Макс.' },
  ];
  const qualitySeg = segmentedControl(
    qualityOptions,
    () => prefs.get('DOWNLOAD_QUALITY') || 'highest',
    (v) => { prefs.set('DOWNLOAD_QUALITY', v); paintStatic(); },
  );

  const askCb = h('input', { type: 'checkbox' });
  askCb.checked = prefs.get('DOWNLOAD_ASK_QUALITY') !== false;
  askCb.onchange = () => { prefs.set('DOWNLOAD_ASK_QUALITY', askCb.checked); };
  const askRow = h('label', { class: 'dls-toggle-row' },
    h('div', { class: 'dls-row-copy' },
      h('div', { class: 'dls-row-title' }, 'Спрашивать качество'),
      h('div', { class: 'dls-row-sub' }, 'Показывать выбор перед каждой загрузкой')),
    h('span', { class: 'switch' }, askCb, h('span')));

  const isElectron = typeof window !== 'undefined' && typeof window.anixDownloads?.chooseDir === 'function';
  const dirSub = h('div', { class: 'dls-row-sub dls-dir-path' });
  const dirBlock = isElectron ? h('div', { class: 'dls-field dls-field-dir' },
    h('div', { class: 'dls-row-copy' },
      h('div', { class: 'dls-row-title' }, 'Папка для сохранения файлов'),
      dirSub),
    h('div', { class: 'dls-dir-actions' },
      h('button', {
        type: 'button',
        class: 'dls-mini-btn',
        onclick: async () => {
          const picked = await pickElectronExportDir();
          if (picked) {
            prefs.set('DOWNLOAD_EXPORT_DIR', picked);
            await refreshStorageStats();
            paintStatic();
          }
        },
      }, 'Выбрать'),
      h('button', {
        type: 'button',
        class: 'dls-mini-btn is-ghost',
        onclick: () => openElectronDownloadsDir(prefs.get('DOWNLOAD_EXPORT_DIR') || ''),
      }, icon('ic_open_in_new', 'xs'), h('span', null, 'Открыть')))) : null;

  const saveCard = h('section', { class: 'dls-card' },
    h('div', { class: 'dls-card-head' }, 'Сохранение и качество'),
    h('div', { class: 'dls-field' },
      h('div', { class: 'dls-field-head' },
        h('div', { class: 'dls-row-title' }, 'Способ загрузки видео')),
      methodSeg.el,
      methodDesc),
    h('div', { class: 'dls-divider' }),
    h('div', { class: 'dls-field' },
      h('div', { class: 'dls-field-head' },
        h('div', { class: 'dls-row-title' }, 'Качество по умолчанию')),
      qualitySeg.el),
    h('div', { class: 'dls-divider' }),
    askRow,
    dirBlock ? h('div', { class: 'dls-divider' }) : null,
    dirBlock);

  // Карточка 2: Ускорение и очередь
  const raysHint = h('div', { class: 'dls-hint' });
  const concSeg = segmentedControl(
    [1, 2, 3].map((n) => ({ value: n, label: `${n}` })),
    () => Number(prefs.get('DOWNLOAD_CONCURRENCY') || 2),
    (v) => { prefs.set('DOWNLOAD_CONCURRENCY', Number(v)); onConcurrencyChanged(); paintStatic(); },
  );

  const raysSeg = segmentedControl(
    RAY_OPTIONS.map((v) => ({ value: v, label: v === 'auto' ? 'Авто' : String(v) })),
    () => prefs.get('DOWNLOAD_RAYS') || 'auto',
    (v) => {
      prefs.set('DOWNLOAD_RAYS', v === 'auto' ? 'auto' : Number(v));
      onRaysChanged();
      paintStatic();
    },
  );

  const adaptiveCb = h('input', { type: 'checkbox' });
  adaptiveCb.checked = prefs.get('DOWNLOAD_ADAPTIVE_HOST') !== false;
  adaptiveCb.onchange = () => {
    prefs.set('DOWNLOAD_ADAPTIVE_HOST', adaptiveCb.checked);
    onRaysChanged();
  };
  const adaptiveRow = h('label', { class: 'dls-toggle-row' },
    h('div', { class: 'dls-row-copy' },
      h('div', { class: 'dls-row-title' }, 'Адаптивный лимит по хосту'),
      h('div', { class: 'dls-row-sub' }, 'Снижает потоки при ответах 429/503 и плавно восстанавливает')),
    h('span', { class: 'switch' }, adaptiveCb, h('span')));

  const speedCard = h('section', { class: 'dls-card' },
    h('div', { class: 'dls-card-head' }, 'Ускорение и очередь'),
    h('div', { class: 'dls-field' },
      h('div', { class: 'dls-field-inline' },
        h('div', { class: 'dls-row-copy' },
          h('div', { class: 'dls-row-title' }, 'Одновременных серий'),
          h('div', { class: 'dls-row-sub' }, 'Сколько эпизодов качается параллельно')),
        concSeg.el)),
    h('div', { class: 'dls-divider' }),
    h('div', { class: 'dls-field' },
      h('div', { class: 'dls-field-head' },
        h('div', { class: 'dls-row-title' }, 'Потоков на серию')),
      raysSeg.el,
      raysHint),
    h('div', { class: 'dls-divider' }),
    adaptiveRow);

  wrap.append(hero, saveCard, speedCard);

  let lastStaticKey = '';
  const staticKeyNow = () => [
    prefs.get('DOWNLOAD_METHOD') || 'ask',
    prefs.get('DOWNLOAD_QUALITY') || 'highest',
    Number(prefs.get('DOWNLOAD_CONCURRENCY') || 2),
    String(prefs.get('DOWNLOAD_RAYS') || 'auto'),
    prefs.get('DOWNLOAD_ASK_QUALITY') !== false ? '1' : '0',
    prefs.get('DOWNLOAD_ADAPTIVE_HOST') !== false ? '1' : '0',
    isElectron ? (prefs.get('DOWNLOAD_EXPORT_DIR') || '') : '',
  ].join('|');

  const paintStatic = () => {
    lastStaticKey = staticKeyNow();
    const m = prefs.get('DOWNLOAD_METHOD') || 'ask';
    const found = DOWNLOAD_METHODS.find((x) => x.id === m) || DOWNLOAD_METHODS[0];
    methodDesc.textContent = found.sub;
    methodSeg.sync();
    qualitySeg.sync();
    concSeg.sync();
    raysSeg.sync();
    askCb.checked = prefs.get('DOWNLOAD_ASK_QUALITY') !== false;
    adaptiveCb.checked = prefs.get('DOWNLOAD_ADAPTIVE_HOST') !== false;
    const targetRays = normalizeRaysCount(prefs.get('DOWNLOAD_RAYS'), { isMobile: isMobileUA() });
    raysHint.textContent = `До ${targetRays} потоков: динамическая сегментация MP4 (с добором «хвостов») и параллельная загрузка сегментов HLS.`;
    if (isElectron) {
      dirSub.textContent = prefs.get('DOWNLOAD_EXPORT_DIR') || 'Спрашивать при каждом сохранении';
    }
  };

  const paint = (snap) => {
    if (staticKeyNow() !== lastStaticKey) paintStatic();
    if (!snap) return;
    storageUsedEl.textContent = `${formatBytes(snap.usedBytes)} занято загрузками`;
    storageFreeEl.textContent = snap.freeBytes != null ? `Свободно ${formatBytes(snap.freeBytes)}` : 'Хранилище приложения';
    const pct = Math.max(0, Math.min(100, (snap.storageRatio || 0) * 100));
    const isLive = snap.runningCount > 0;
    storageBarFill.style.width = `${pct.toFixed(1)}%`;
    storageBarFill.classList.toggle('is-live', isLive);
    kpiActive.textContent = String(snap.activeTotal || 0);
    kpiDone.textContent = String(snap.completedTotal || 0);
    const spd = formatSpeed(snap.totalSpeedBps);
    kpiSpeed.textContent = spd && isLive ? spd : '—';
    kpiSpeedCard.classList.toggle('is-live', isLive);
    clearBtn.hidden = (snap.activeTotal === 0 && snap.completedTotal === 0);
  };

  paintStatic();
  initDownloads().then(() => refreshStorageStats()).catch(() => {});
  const unsub = subscribeDownloads(paint);
  registerCleanup?.(unsub);

  return [wrap];
}
