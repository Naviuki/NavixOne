// Экран «Загрузки»: сводка хранилища и живой скорости, очередь с линейными прогресс-барами,
// управлением порядком ↑/↓, раскрываемой картой сегментов/частей и графиком скорости, а также скачанные серии.
import { h, icon, iconButton, img, dialog, sheet, toast } from '../ui.js';
import { registerScreen, navigate, switchTab } from '../router.js';
import { backToolbar } from './common.js';
import { countLabel, formatBytes, formatSpeed } from '../downloads/core.js';
import {
  clearCompletedDownloads,
  initDownloads,
  pauseAllDownloads,
  refreshStorageStats,
  removeDownload,
  removeReleaseDownloads,
  resumeAllDownloads,
  subscribeDownloads,
} from '../downloads/manager.js';
import {
  buildDetailedActiveRow,
  handleExportRecord,
  playOfflineRecord,
  updateDetailedActiveRow,
} from '../downloads/ui.js';

function groupByRelease(list) {
  const map = new Map();
  for (const rec of list) {
    const k = String(rec.releaseId);
    let g = map.get(k);
    if (!g) {
      g = {
        releaseId: rec.releaseId,
        title: rec.releaseTitle || 'Аниме',
        poster: rec.poster || '',
        items: [],
        totalBytes: 0,
      };
      map.set(k, g);
    }
    g.items.push(rec);
    g.totalBytes += Number(rec.downloadedBytes || 0);
  }
  for (const g of map.values()) {
    g.items.sort((a, b) => Number(a.position) - Number(b.position));
  }
  return [...map.values()];
}

function completedMetaOf(rec) {
  const parts = [];
  if (rec.quality && rec.quality !== 'Default') parts.push(rec.quality);
  if (rec.sourceName) parts.push(rec.sourceName);
  if (rec.kind === 'hls' && rec.segmentsTotal > 0) parts.push('HLS оффлайн');
  return parts.join(' · ');
}

registerScreen('downloads', (_params, ctx) => {
  const collapsedSections = new Set();
  const collapsedGroups = new Set();
  const expandedRows = new Set();
  const activeRowCache = new Map();

  const gearBtn = iconButton('ic_settings', 'Настройки загрузок', () => navigate('settings', { section: 'downloads' }));
  const toolbar = backToolbar('Загрузки', [gearBtn]);
  const content = h('div', { class: 'container dl-screen' });
  const root = h('div', null, toolbar, content);

  const storageEl = h('div', { class: 'dl-storage-card' });
  const activeHost = h('div', { class: 'dl-section-host' });
  const activeSecHead = h('div', { class: 'dl-sec-head' });
  const activeListEl = h('div', { class: 'dl-queue-list' });
  const completedHost = h('div', { class: 'dl-section-host' });
  const emptyHost = h('div', { class: 'dl-empty-host' });

  activeHost.append(activeSecHead, activeListEl);
  content.append(storageEl, activeHost, completedHost, emptyHost);

  const buildPoster = (g) => {
    const wrap = h('div', { class: 'dl-group-poster' });
    if (g.poster) {
      const im = img(g.poster, 'dl-group-img', g.title);
      im.addEventListener('error', () => {
        im.remove();
        wrap.replaceChildren(icon('ic_play_circle', 'sm muted'));
      }, { once: true });
      wrap.append(im);
    } else {
      wrap.append(icon('ic_play_circle', 'sm muted'));
    }
    return wrap;
  };

  const renderCompletedRow = (rec, groupItems) => {
    const moreBtn = iconButton('ic_more', 'Действия', (e) => {
      e.stopPropagation();
      sheet(rec.epName || `${rec.position} серия`, [
        { label: 'Смотреть оффлайн', icon: 'ic_player_play', onClick: () => playOfflineRecord(rec, groupItems) },
        { label: 'Сохранить файлом', icon: 'ic_export_variant', onClick: () => handleExportRecord(rec) },
        { label: 'Удалить', icon: 'ic_trash_outline', onClick: () => removeDownload(rec.id) },
      ]);
    }, 'sm');

    return h('div', {
      class: 'dl-ep-row is-done',
      role: 'button',
      tabindex: '0',
      onclick: () => playOfflineRecord(rec, groupItems),
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); playOfflineRecord(rec, groupItems); } },
    },
    h('div', { class: 'dl-ep-copy' },
      h('div', { class: 'dl-ep-title' }, rec.epName || `${rec.position} серия`),
      h('div', { class: `dl-ep-status ${rec.exportError ? 'is-error' : 'is-done'}` },
        rec.exportError ? `Экспорт не удался: ${rec.exportError}` : `Готово · ${formatBytes(rec.downloadedBytes)}`),
      h('div', { class: 'dl-ep-meta' }, completedMetaOf(rec))),
    h('div', { class: 'dl-ep-controls' },
      iconButton('ic_export_variant', 'Сохранить файлом', (e) => { e.stopPropagation(); handleExportRecord(rec); }, 'sm'),
      moreBtn));
  };

  const renderCompletedGroup = (g) => {
    const key = `c:${g.releaseId}`;
    const isCollapsed = collapsedGroups.has(key);
    const sub = `${countLabel(g.items.length, 'серия', 'серии', 'серий')} · ${formatBytes(g.totalBytes)}`;

    const delBtn = iconButton('ic_trash_outline', 'Удалить все серии тайтла', (e) => {
      e.stopPropagation();
      dialog({
        title: 'Удалить скачанные серии?',
        content: h('p', null, `${g.title}: ${countLabel(g.items.length, 'серия', 'серии', 'серий')}.`),
        actions: [
          { label: 'Отмена' },
          {
            label: 'Удалить',
            primary: true,
            onClick: () => removeReleaseDownloads(g.releaseId, { onlyCompleted: true }),
          },
        ],
      });
    }, 'sm');

    const head = h('div', {
      class: 'dl-group-head',
      role: 'button',
      tabindex: '0',
      onclick: () => {
        if (collapsedGroups.has(key)) collapsedGroups.delete(key);
        else collapsedGroups.add(key);
        if (lastSnap) paint(lastSnap);
      },
    },
    buildPoster(g),
    h('div', { class: 'dl-group-copy' },
      h('div', { class: 'dl-group-title' }, g.title),
      h('div', { class: 'dl-group-sub' }, sub)),
    delBtn,
    h('span', { class: `dl-chevron${isCollapsed ? ' collapsed' : ''}` }, icon('ic_chevron_end', 'sm')));

    const body = isCollapsed ? null : h('div', { class: 'dl-group-body' },
      g.items.map((item) => renderCompletedRow(item, g.items)));

    return h('div', { class: 'dl-group-card' }, head, body);
  };

  const toggleExpandRow = (id) => {
    if (expandedRows.has(id)) expandedRows.delete(id);
    else expandedRows.add(id);
    if (lastSnap) paint(lastSnap);
  };

  let lastSnap = null;
  let lastDoneKey = '';

  const paint = (snap) => {
    lastSnap = snap;
    const freeTxt = snap.freeBytes != null ? `Свободно ${formatBytes(snap.freeBytes)}` : 'Хранилище приложения';
    const pct = Math.max(0, Math.min(100, (snap.storageRatio || 0) * 100));
    const totalSpd = formatSpeed(snap.totalSpeedBps);
    const liveBadge = totalSpd && snap.runningCount > 0
      ? h('span', { class: 'dl-live-pill' }, `↓ ${totalSpd}`)
      : h('span', { class: 'dl-rays-pill' }, `До ${snap.targetRays || 8} пот.`);

    storageEl.replaceChildren(
      h('div', { class: 'dl-storage-head' },
        h('span', { class: 'dl-storage-used' }, `${formatBytes(snap.usedBytes)} занято загрузками`),
        liveBadge),
      h('div', { class: `dl-storage-bar${snap.runningCount > 0 ? ' is-live' : ''}` }, h('span', { style: { width: `${pct.toFixed(1)}%` } })),
      h('div', { class: 'dl-storage-foot' },
        h('span', { class: 'dl-storage-free' }, freeTxt),
        h('span', { class: 'dl-storage-free' },
          snap.activeTotal > 0
            ? `В очереди: ${snap.activeTotal} · Готово: ${snap.completedTotal}`
            : `Скачано: ${snap.completedTotal}`)));

    if (snap.activeTotal > 0) {
      activeHost.hidden = false;
      const collapsed = collapsedSections.has('active');
      const allPaused = snap.allPaused || (snap.runningCount === 0 && snap.queuedCount === 0);
      activeSecHead.replaceChildren(
        h('button', {
          type: 'button',
          class: 'dl-sec-toggle',
          onclick: () => {
            if (collapsedSections.has('active')) collapsedSections.delete('active');
            else collapsedSections.add('active');
            paint(lastSnap);
          },
        },
        h('span', { class: 'dl-sec-title' }, 'Очередь загрузок'),
        h('span', { class: 'dl-sec-count' }, String(snap.activeTotal)),
        h('span', { class: `dl-chevron${collapsed ? ' collapsed' : ''}` }, icon('ic_chevron_end', 'xs'))),
        h('button', {
          type: 'button',
          class: 'dl-sec-action',
          onclick: () => { if (allPaused) resumeAllDownloads(); else pauseAllDownloads(); },
        }, allPaused ? 'Продолжить все' : 'Приостановить все'));

      if (collapsed) {
        activeListEl.hidden = true;
      } else {
        activeListEl.hidden = false;
        const seen = new Set();
        const nodes = [];
        snap.active.forEach((rec, idx) => {
          seen.add(rec.id);
          const opts = {
            idx,
            total: snap.active.length,
            expandedSet: expandedRows,
            onToggleExpand: toggleExpandRow,
            compact: false,
            showRelease: true,
          };
          let row = activeRowCache.get(rec.id);
          if (!row) {
            row = buildDetailedActiveRow(rec, opts);
            activeRowCache.set(rec.id, row);
          } else {
            updateDetailedActiveRow(row, rec, opts);
          }
          nodes.push(row);
        });
        for (const k of [...activeRowCache.keys()]) if (!seen.has(k)) activeRowCache.delete(k);
        const cur = [...activeListEl.children];
        const same = cur.length === nodes.length && cur.every((el, i) => el === nodes[i]);
        if (!same) activeListEl.replaceChildren(...nodes);
      }
    } else {
      activeHost.hidden = true;
      activeRowCache.clear();
      activeListEl.replaceChildren();
    }

    const doneKey = `${collapsedSections.has('completed')}|${[...collapsedGroups].sort().join(',')}|${snap.completed.map((r) => `${r.id}:${r.downloadedBytes}`).join(',')}`;
    if (doneKey !== lastDoneKey) {
      lastDoneKey = doneKey;
      if (snap.completedTotal > 0) {
        const collapsed = collapsedSections.has('completed');
        const secHead = h('div', { class: 'dl-sec-head' },
          h('button', {
            type: 'button',
            class: 'dl-sec-toggle',
            onclick: () => {
              if (collapsedSections.has('completed')) collapsedSections.delete('completed');
              else collapsedSections.add('completed');
              paint(lastSnap);
            },
          },
          h('span', { class: 'dl-sec-title' }, 'Скачанные'),
          h('span', { class: 'dl-sec-count' }, String(snap.completedTotal)),
          h('span', { class: `dl-chevron${collapsed ? ' collapsed' : ''}` }, icon('ic_chevron_end', 'xs'))),
          h('button', {
            type: 'button',
            class: 'dl-sec-action is-muted',
            onclick: () => {
              dialog({
                title: 'Очистить скачанные серии?',
                content: h('p', null, `Будет удалено ${countLabel(snap.completedTotal, 'серия', 'серии', 'серий')} из хранилища приложения.`),
                actions: [
                  { label: 'Отмена' },
                  { label: 'Очистить', primary: true, onClick: () => clearCompletedDownloads() },
                ],
              });
            },
          }, 'Очистить…'));
        const groups = collapsed ? null : groupByRelease(snap.completed).map((g) => renderCompletedGroup(g));
        completedHost.replaceChildren(secHead, ...(groups || []));
      } else {
        completedHost.replaceChildren();
      }
    }

    if (snap.activeTotal === 0 && snap.completedTotal === 0) {
      emptyHost.replaceChildren(
        h('div', { class: 'dl-empty' },
          h('div', { class: 'dl-empty-ic' }, icon('ic_download')),
          h('div', { class: 'dl-empty-title' }, 'Загрузок пока нет'),
          h('div', { class: 'dl-empty-sub' }, 'Нажмите иконку скачивания рядом с серией, чтобы смотреть аниме без интернета.'),
          h('button', { type: 'button', class: 'btn btn-primary', onclick: () => switchTab('discover') }, 'Открыть каталог')),
      );
    } else {
      emptyHost.replaceChildren();
    }
  };

  initDownloads().then(() => refreshStorageStats()).catch(() => {});
  const unsub = subscribeDownloads(paint);
  ctx.setDispose?.(unsub);
  return root;
});
