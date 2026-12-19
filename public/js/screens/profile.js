// Профиль и подэкраны (друзья, списки, оценки, комментарии)
import { h, icon, actionIcon, iconButton, img, toast, tabs, pagedList, emptyView, sheet, confirmDialog, skeleton, markAppeared, morph, animationsOff, copyText } from '../ui.js';
import { A, api, auth, remembered } from '../api.js';
import { t, tp, prefs } from '../store.js';
import { registerScreen, navigate } from '../router.js';
import { mainToolbar, backToolbar, relTime, digits, needAuthView, releaseRow, commentItem, collectionCard, avatarEl, profileName, report, openRelease, imageViewer, openExternal } from './common.js';
import { BOOKMARK_TABS, bookmarkReleaseTab } from './bookmarks.js';
import { articleCard } from './feed.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
let chartUid = 0;
function svgEl(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, String(v));
  for (const c of children.flat()) if (c != null && c !== false) el.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return el;
}

function watchedTime(min) {
  if (!min) return '0 мин.';
  if (prefs.get('WATCHED_TIME_FORMAT') === 'hours' && min >= 60) { const all = Math.floor(min / 60); return `~ ${all} ${['час', 'часа', 'часов'][pl(all)]}`; }
  const d = Math.floor(min / 1440); const hh = Math.floor((min % 1440) / 60);
  if (!d && !hh) return `${min} мин.`;
  return `~ ${d ? `${d} ${['день', 'дня', 'дней'][pl(d)]} ` : ''}${hh} ${['час', 'часа', 'часов'][pl(hh)]}`;
}

// Монотонный кубический сплайн (Fritsch–Carlson): плавная кривая без провалов ниже 0
function monotonePath(pts) {
  if (!pts.length) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  const n = pts.length;
  const dx = []; const dy = []; const m = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1].x - pts[i].x || 1;
    dy[i] = pts[i + 1].y - pts[i].y;
    m[i] = dy[i] / dx[i];
  }
  const tangents = new Array(n).fill(0);
  tangents[0] = m[0];
  tangents[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) tangents[i] = 0;
    else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      tangents[i] = (w1 + w2) / (w1 / m[i - 1] + w2 / m[i]);
    }
  }
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const hStep = dx[i] / 3;
    const cp1x = pts[i].x + hStep;
    const cp1y = pts[i].y + tangents[i] * hStep;
    const cp2x = pts[i + 1].x - hStep;
    const cp2y = pts[i + 1].y - tangents[i + 1] * hStep;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${pts[i + 1].x.toFixed(1)} ${pts[i + 1].y.toFixed(1)}`;
  }
  return d;
}

// Динамика просмотра серий: плавный area-график за 8 дней с интерактивной подсветкой и сводкой
const DYN_DAYS = 8;
export function watchDynamics(dyn, { animate = true } = {}) {
  const dayStart = (ts) => { const d = new Date(ts * 1000); d.setHours(0, 0, 0, 0); return d; };
  const counts = new Map();
  for (const d of dyn) { const k = dayStart(d.timestamp).getTime(); counts.set(k, (counts.get(k) || 0) + (d.count || 0)); }
  const last = new Date(Math.max(...counts.keys()));
  const days = Array.from({ length: DYN_DAYS }, (_, i) => {
    const d = new Date(last); d.setDate(d.getDate() - (DYN_DAYS - 1 - i));
    return { date: d, count: counts.get(d.getTime()) || 0 };
  });

  const sum = days.reduce((a, d) => a + d.count, 0);
  const peak = Math.max(0, ...days.map((d) => d.count));
  const avg = (sum / days.length).toFixed(1).replace(/\.0$/, '');
  const niceMax = peak <= 4 ? Math.max(4, peak) : Math.ceil(peak / 4) * 4;
  const label = (d) => `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
  const episodes = (n) => `${n} ${['серия', 'серии', 'серий'][pl(n)]}`;

  const W = 560; const H = 204;
  const padL = 36; const padR = 22; const padT = 30; const padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const baseY = padT + plotH;
  const pts = days.map((d, i) => ({
    x: padL + (plotW * i) / (days.length - 1),
    y: baseY - (d.count / niceMax) * plotH,
    ...d,
  }));

  const gradId = `wdyn-grad-${++chartUid}`;
  const lineD = monotonePath(pts);
  const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`;

  const gridVals = [0, Math.round(niceMax / 2), niceMax];
  const gridGroup = svgEl('g', { class: 'wdyn-grid' }, gridVals.map((val) => {
    const y = baseY - (val / niceMax) * plotH;
    return [
      svgEl('line', { x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1), class: val === 0 ? 'wdyn-axis' : 'wdyn-gridline' }),
      svgEl('text', { x: padL - 9, y: (y + 4).toFixed(1), 'text-anchor': 'end', class: 'wdyn-ylab' }, String(val)),
    ];
  }));

  const areaPath = svgEl('path', { d: areaD, fill: `url(#${gradId})`, class: 'wdyn-area' });
  const linePath = svgEl('path', { d: lineD, fill: 'none', stroke: 'var(--chart-accent, #f04e5c)', 'stroke-width': '2.6', class: 'wdyn-line' });
  const cursorLine = svgEl('line', { x1: 0, y1: padT, x2: 0, y2: baseY, class: 'wdyn-cursor', opacity: '0' });

  const dotEls = [];
  const valEls = [];
  const hitEls = [];
  const slotW = plotW / (days.length - 1);

  pts.forEach((pt, i) => {
    const dot = svgEl('circle', { cx: pt.x.toFixed(1), cy: pt.y.toFixed(1), r: pt.count ? '4.2' : '3', class: `wdyn-dot${pt.count ? '' : ' zero'}` });
    const valY = Math.max(15, pt.y - 11);
    const val = svgEl('text', { x: pt.x.toFixed(1), y: valY.toFixed(1), 'text-anchor': 'middle', class: `wdyn-val${pt.count ? '' : ' zero'}` }, String(pt.count));
    const xLab = svgEl('text', { x: pt.x.toFixed(1), y: (H - 8).toFixed(1), 'text-anchor': 'middle', class: 'wdyn-xlab' }, label(pt.date));
    const hit = svgEl('rect', {
      x: Math.max(0, pt.x - slotW / 2).toFixed(1),
      y: padT - 14,
      width: slotW.toFixed(1),
      height: (plotH + 28).toFixed(1),
      fill: 'transparent',
      class: 'wdyn-hit',
    });
    dotEls.push(dot);
    valEls.push(val);
    hitEls.push({ hit, xLab, i });
  });

  const defs = svgEl('defs', null,
    svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' },
      svgEl('stop', { offset: '0%', 'stop-color': 'var(--chart-accent, #f04e5c)', 'stop-opacity': '0.32' }),
      svgEl('stop', { offset: '78%', 'stop-color': 'var(--chart-accent, #f04e5c)', 'stop-opacity': '0.05' }),
      svgEl('stop', { offset: '100%', 'stop-color': 'var(--chart-accent, #f04e5c)', 'stop-opacity': '0' })));

  const svg = svgEl('svg', {
    class: 'wdyn-svg',
    width: W,
    height: H,
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: 'xMidYMid meet',
    role: 'img',
    'aria-label': days.map((d) => `${label(d.date)}: ${episodes(d.count)}`).join(', '),
  }, defs, gridGroup, areaPath, linePath, cursorLine,
    svgEl('g', null, hitEls.map((x) => x.xLab)),
    svgEl('g', null, valEls),
    svgEl('g', null, dotEls),
    svgEl('g', null, hitEls.map((x) => x.hit)));

  const tip = h('div', { class: 'wdyn-tip', hidden: true });
  const chartBox = h('div', { class: 'wdyn-chart' }, svg, tip);

  let activeIdx = -1;
  const setActive = (idx) => {
    if (activeIdx === idx) return;
    activeIdx = idx;
    dotEls.forEach((d, i) => d.classList.toggle('active', i === idx));
    valEls.forEach((v, i) => v.classList.toggle('active', i === idx));
    if (idx < 0) {
      cursorLine.setAttribute('opacity', '0');
      tip.hidden = true;
      return;
    }
    const pt = pts[idx];
    cursorLine.setAttribute('x1', pt.x.toFixed(1));
    cursorLine.setAttribute('x2', pt.x.toFixed(1));
    cursorLine.setAttribute('opacity', '1');
    tip.textContent = `${label(pt.date)} · ${episodes(pt.count)}`;
    tip.hidden = false;
    const pctX = (pt.x / W) * 100;
    tip.style.left = `${Math.max(14, Math.min(86, pctX))}%`;
    tip.style.top = `${Math.max(8, ((pt.y - 16) / H) * 100)}%`;
  };

  hitEls.forEach(({ hit, i }) => {
    hit.addEventListener('pointerenter', () => setActive(i));
    hit.addEventListener('click', () => setActive(activeIdx === i ? -1 : i));
  });
  chartBox.addEventListener('pointerleave', () => setActive(-1));

  if (animate && !animationsOff()) {
    let applied = false;
    const reveal = () => {
      if (applied) return;
      applied = true;
      chartBox.classList.remove('anim-prep');
      chartBox.classList.add('anim-in');
      linePath.style.strokeDashoffset = '0';
      setTimeout(() => {
        linePath.style.strokeDasharray = '';
        linePath.style.strokeDashoffset = '';
      }, 900);
    };
    chartBox.classList.add('anim-prep');
    requestAnimationFrame(() => {
      try {
        const len = Math.ceil(linePath.getTotalLength());
        if (len > 0) {
          linePath.style.strokeDasharray = `${len} ${len}`;
          linePath.style.strokeDashoffset = `${len}`;
        }
      } catch {}
      requestAnimationFrame(reveal);
    });
    setTimeout(reveal, 160);
  }

  return h('div', { class: 'card wdyn-card' },
    h('div', { class: 'wdyn-head' },
      h('div', { class: 'card-title' }, 'Динамика просмотра серий'),
      h('div', { class: 'wdyn-metrics' },
        h('span', { class: 'wdyn-metric' }, h('span', null, 'Всего'), h('b', null, digits(sum))),
        h('span', { class: 'wdyn-metric' }, h('span', null, 'Сред.'), h('b', null, `${avg}/д`)),
        h('span', { class: 'wdyn-metric' }, h('span', null, 'Пик'), h('b', null, digits(peak))))),
    chartBox);
}

// Кольцевая диаграмма статистики списков просмотра с плавной анимацией и синхронной подсветкой плиток
function createStatsSection(p, rows, { animate = true } = {}) {
  const rawTotal = rows.reduce((a, x) => a + (x[1] || 0), 0);
  const total = rawTotal || 1;
  const nonZero = rows.filter((x) => (x[1] || 0) > 0);
  const R = 64;
  const C = 2 * Math.PI * R;
  const gap = nonZero.length > 1 ? 3 : 0;

  const track = svgEl('circle', { cx: '90', cy: '90', r: String(R), fill: 'none', 'stroke-width': '24', class: 'donut-track' });
  const segEls = new Map();
  let offset = 0;

  rows.forEach(([label, n, color, st], idx) => {
    const count = n || 0;
    if (!count) return;
    const rawArc = (count / total) * C;
    const arcLen = Math.max(3, rawArc - gap);
    const segOffset = offset + gap / 2;
    offset += rawArc;
    const circle = svgEl('circle', {
      cx: '90', cy: '90', r: String(R), fill: 'none',
      'stroke-width': '24',
      class: 'donut-seg',
      stroke: `var(--${color})`,
      'stroke-dasharray': animate && !animationsOff() ? `0 ${C.toFixed(2)}` : `${arcLen.toFixed(2)} ${C.toFixed(2)}`,
      'stroke-dashoffset': (-segOffset).toFixed(2),
      transform: 'rotate(-90 90 90)',
      'data-idx': String(idx),
    });
    circle.dataset.targetDash = `${arcLen.toFixed(2)} ${C.toFixed(2)}`;
    circle.dataset.delay = String(idx * 55);
    segEls.set(idx, { circle, label, count, color, st, pct: Math.round((count / total) * 100) });
  });

  const donutSvg = svgEl('svg', {
    class: 'donut-svg',
    width: '176',
    height: '176',
    viewBox: '0 0 180 180',
    role: 'img',
    'aria-label': `Всего ${rawTotal}: ` + rows.map(([l, n]) => `${l} — ${n || 0}`).join(', '),
  }, track, [...segEls.values()].map((s) => s.circle));

  const titleWord = (n) => ['тайтл', 'тайтла', 'тайтлов'][pl(n)];
  const centerNum = h('b', { class: 'donut-num' }, digits(rawTotal));
  const centerSub = h('span', { class: 'donut-sub' }, titleWord(rawTotal));
  const centerPct = h('span', { class: 'donut-pct' }, '');
  const donutWrap = h('div', { class: 'donut-wrap' }, donutSvg, h('div', { class: 'donut-center' }, centerNum, centerSub, centerPct));

  const tileEls = [];
  const setFocus = (idx) => {
    const seg = idx >= 0 ? segEls.get(idx) : null;
    donutWrap.classList.toggle('has-focus', !!seg);
    segEls.forEach((s, i) => s.circle.classList.toggle('active', i === idx));
    tileEls.forEach((el, i) => el.classList.toggle('active', i === idx));
    if (seg) {
      centerNum.textContent = digits(seg.count);
      centerNum.style.color = `var(--${seg.color})`;
      centerSub.textContent = seg.label;
      centerPct.textContent = `${seg.pct}%`;
    } else {
      centerNum.textContent = digits(rawTotal);
      centerNum.style.color = '';
      centerSub.textContent = titleWord(rawTotal);
      centerPct.textContent = '';
    }
  };

  const openList = (st) => {
    if (p.is_my_profile) import('../router.js').then((m) => m.switchTab('bookmarks'));
    else navigate('profile-lists', { profile: p, status: st });
  };

  segEls.forEach((s, idx) => {
    s.circle.addEventListener('pointerenter', () => setFocus(idx));
    s.circle.addEventListener('pointerleave', () => setFocus(-1));
    s.circle.addEventListener('click', () => openList(s.st));
  });

  const grid = h('div', { class: 'stat-grid' }, rows.map(([l, n, c, st], idx) => {
    const pct = rawTotal ? Math.round(((n || 0) / total) * 100) : 0;
    const tile = h('div', {
      class: 'stat clickable',
      style: { '--stat-c': `var(--${c})` },
      onclick: () => openList(st),
      onpointerenter: () => setFocus(idx),
      onpointerleave: () => setFocus(-1),
    },
    h('span', { class: 'stat-lbl' }, l),
    h('b', { style: { color: `var(--${c})` } }, digits(n)),
    h('div', { class: 'stat-foot' },
      h('span', { class: 'stat-pct' }, `${pct}%`),
      h('span', { class: 'stat-bar', 'aria-hidden': 'true' },
        h('span', { class: 'stat-bar-fill', style: { width: `${pct}%`, background: `var(--${c})` } }))));
    tileEls.push(tile);
    return tile;
  }));

  if (animate && !animationsOff()) {
    let applied = false;
    const reveal = () => {
      if (applied) return;
      applied = true;
      segEls.forEach((s) => {
        s.circle.style.transitionDelay = `${s.circle.dataset.delay}ms`;
        s.circle.setAttribute('stroke-dasharray', s.circle.dataset.targetDash);
      });
      setTimeout(() => {
        segEls.forEach((s) => { s.circle.style.transitionDelay = '0ms'; });
      }, 950);
    };
    requestAnimationFrame(() => requestAnimationFrame(reveal));
    setTimeout(reveal, 160);
  }

  return h('div', { class: 'stats-visual' }, donutWrap, grid);
}

function pl(n) { const a = n % 100; const b = n % 10; if (a > 10 && a < 20) return 2; if (b > 1 && b < 5) return 1; if (b === 1) return 0; return 2; }

function registered(sec) {
  if (!sec) return 'давно';
  const d = new Date(sec * 1000); const now = new Date();
  const M = ['янв.', 'февр.', 'мар.', 'апр.', 'мая', 'июн.', 'июл.', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];
  if (d.toDateString() === now.toDateString()) return 'с сегодня';
  return d.getFullYear() === now.getFullYear() ? `с ${d.getDate()} ${M[d.getMonth()]}` : `с ${d.getDate()} ${M[d.getMonth()]} ${d.getFullYear()}`;
}

function friendButtons(p, rebuild) {
  if (p.is_my_profile) return [h('button', { class: 'btn btn-tonal', onclick: () => navigate('settings', { section: 'account' }) }, 'Редактировать')];
  const me = auth.profileId; const fs = p.friend_status;
  const out = (me < p.id && fs === 0) || (me > p.id && fs === 1);
  const inc = (me < p.id && fs === 1) || (me > p.id && fs === 0);
  const send = async () => {
    if (!auth.loggedIn) return navigate('auth');
    const r = await A.friendRequestSend(p.id);
    const msg = { 4: 'Пользователь внес Вас в свой блоклист.', 6: 'Вы превысили допустимый лимит по количеству друзей.', 7: 'Пользователь превысил допустимый лимит по количеству друзей.', 8: 'Пользователь ограничил входящие заявки.', 9: 'Вы превысили допустимый лимит по количеству друзей.' }[r.code];
    if (msg) return toast(msg);
    p.friend_status = r.friend_status ?? p.friend_status; rebuild();
  };
  const remove = async () => { const r = await A.friendRequestRemove(p.id); p.friend_status = r.friend_status ?? null; rebuild(); };
  if (fs === 2) return [h('button', { class: 'btn btn-tonal', onclick: remove }, 'Удалить из друзей')];
  if (out) return [h('button', { class: 'btn btn-tonal', onclick: remove }, 'Заявка отправлена')];
  if (inc) return [h('span', { class: 'muted' }, 'Отправил(а) Вам заявку в друзья'), h('button', { class: 'btn btn-primary', onclick: send }, 'Добавить в друзья')];
  return [h('button', { class: 'btn btn-primary', disabled: p.is_friend_requests_disallowed || p.is_me_blocked || p.is_blocked, onclick: send }, 'Добавить в друзья')];
}

// blog — блок «Записи» прежнего вида того же профиля: при тихом обновлении переносится как есть,
// чтобы не грузить его заново со скелетоном; cover — уже известная обложка канала, чтобы не мигала при возврате
async function profileView(id, { fromMain = false, blog = null, cover = '', animate = true } = {}) {
  const root = h('div');
  // повторный заход — сразу из памяти; свежие данные фоном: изменились — профиль пересобирается (api.js remembered)
  const r = await remembered(`profile:${id}`, () => A.profile(id), (fresh) => {
    if (!fresh?.profile || !root.isConnected) return;
    Object.assign(p, fresh.profile); p.is_my_profile = fresh.is_my_profile || p.id === auth.profileId;
    // изменилось только то, что изменилось: правим на месте и плавно (ui.js morph), без пересборки экрана
    const next = h('div'); build(next); morph(root, markAppeared(next));
  });
  const p = r.profile;
  if (!p) { root.append(fromMain ? mainToolbar() : backToolbar(t('profile')), emptyView('Профиль не найден')); return root; }
  p.is_my_profile = r.is_my_profile || p.id === auth.profileId;
  let coverUrl = cover || p.cover || p.banner || '';
  let headEl = null;
  let coverSlotEl = null;
  const renderCover = (slot, head) => {
    if (!slot || !head) return;
    head.classList.toggle('has-cover', !!coverUrl);
    slot.replaceChildren();
    if (!coverUrl) return;
    const coverBox = h('div', {
      class: 'profile-cover',
      onclick: () => imageViewer(coverUrl, { title: p.login }),
      title: 'Открыть обложку',
    },
    img(coverUrl, 'profile-cover-img', p.login),
    h('div', { class: 'profile-cover-fade', 'aria-hidden': 'true' }),
    p.is_my_profile ? h('button', {
      class: 'profile-cover-edit',
      title: 'Изменить обложку',
      'aria-label': 'Изменить обложку',
      onclick: (e) => { e.stopPropagation(); navigate('profile-settings'); },
    }, icon('ic_edit_outline', 'xs'), h('span', null, 'Обложка')) : null);
    slot.append(coverBox);
  };
  const applyCover = (url) => {
    const clean = typeof url === 'string' ? url.trim() : '';
    if (clean === coverUrl) return;
    coverUrl = clean;
    root.coverUrl = coverUrl;
    renderCover(coverSlotEl, headEl);
  };
  let blogHolder = blog;
  let blogList = blog?.__blogList || null;
  const blogSection = () => {
    if (blogHolder) {
      // Если блог уже загружен ранее, всё равно тихо проверим свежую обложку канала
      remembered(`blog:${p.id}`, () => A.blog(p.id), (freshB) => {
        if (root.isConnected && freshB?.channel?.cover != null) applyCover(freshB.channel.cover);
      }).then((b) => { if (b?.channel?.cover) applyCover(b.channel.cover); }).catch(() => {});
      return blogHolder.isConnected && building ? h('div', { 'data-keep': '' }) : blogHolder; // в дереве для morph — заглушка
    }
    blogHolder = h('div', { 'data-keep': '' }); // подгружается сам — при фоновом обновлении не трогаем (morph)
    const holder = blogHolder;
    remembered(`blog:${p.id}`, () => A.blog(p.id), (freshB) => {
      if (root.isConnected && freshB?.channel?.cover != null) applyCover(freshB.channel.cover);
    }).then((b) => { // блог и первая страница записей — тоже из памяти
      if (b?.channel?.cover) applyCover(b.channel.cover);
      if (!b?.channel || root.__disposed) return;
      blogList = pagedList({ skeleton: 'articles', load: (page) => A.channelArticles(b.channel.id, page), remember: `channel-articles:${b.channel.id}`, render: (a) => articleCard(a), empty: () => emptyView('Похоже, нет ни одной записи', null, 'ic_info_outline', { inline: true }) });
      holder.__blogList = blogList;
      holder.append(h('div', { class: 'section-head', style: { padding: '18px 0 6px' } }, h('div', { class: 'section-title' }, 'Записи')), blogList);
    }).catch(() => {});
    return holder;
  };
  // target — куда собрать: при фоновом обновлении — в отдельное дерево, которое вливается в показанное (morph)
  let building = false;
  let statsSig = '';
  let dynSig = '';
  const build = (target = root) => {
    building = target !== root;
    target.replaceChildren();
    target.append(fromMain ? mainToolbar({ hint: 'Поиск пользователей', onSearch: () => navigate('search', { scope: 'profiles' }) })
      : backToolbar(t('profile'), [iconButton('ic_more', 'Ещё', () => moreSheet(p))]));
    if (p.is_deleted) { target.append(emptyView('Профиль удалён')); return; }

    const socials = !p.is_social_hidden ? [
      p.vk_page ? iconButton('ic_vk', 'ВКонтакте', () => openExternal(`https://vk.com/${encodeURIComponent(p.vk_page)}`), 'sm') : null,
      p.tg_page ? iconButton('ic_telegram', 'Telegram', () => openExternal(`https://t.me/${encodeURIComponent(p.tg_page)}`), 'sm') : null,
      p.tt_page ? iconButton('ic_tiktok', 'TikTok', () => openExternal(`https://tiktok.com/@${encodeURIComponent(p.tt_page)}`), 'sm') : null,
      p.discord_page ? iconButton('ic_discord', `Discord: ${p.discord_page}`, () => copyText(p.discord_page).then((ok) => toast(ok ? 'Скопировано' : t('error_load'), ok ? { ok: true } : undefined)), 'sm') : null,
    ].filter(Boolean) : [];

    const coverSlot = h('div', { class: 'profile-cover-slot' });
    const head = h('div', { class: `profile-head${coverUrl ? ' has-cover' : ''}` },
      coverSlot,
      h('div', {
        class: 'profile-avatar-wrap',
        onclick: p.avatar ? () => imageViewer(p.avatar, { title: p.login }) : null,
        style: p.avatar ? { cursor: 'zoom-in' } : null,
      },
      img(p.avatar, 'avatar lg'),
      p.is_online ? h('span', { class: 'profile-online-dot', title: 'В сети' }) : null),
      h('div', { class: 'profile-info' },
        h('div', { class: 'name' },
          h('span', null, p.login),
          p.is_verified ? icon('ic_verified', 'sm verified') : null,
          p.badge?.image_url ? h('img', { src: p.badge.image_url, alt: '', width: 24, height: 24, referrerpolicy: 'no-referrer', class: 'profile-badge-img', onerror: (e) => e.currentTarget.remove() }) : null),
        h('div', { class: 'profile-status muted' }, p.status || 'Статус не установлен'),
        h('div', { class: 'profile-meta muted' },
          h('span', { class: 'profile-rep', title: 'Уровень репутации пользователя' }, icon('ic_stars', 'xs'), ` ${p.rating_score ?? 0}`),
          p.is_online ? h('span', { class: 'online' }, 'в сети') : p.last_activity_time ? h('span', null, `был(а) в сети ${relTime(p.last_activity_time)}`) : null,
          h('span', null, `в Anixart ${registered(p.register_date)}`)),
        (p.roles || []).length ? h('div', { class: 'profile-roles chips' }, p.roles.map((ro) => h('span', { class: 'badge', style: { background: ro.color ? `#${String(ro.color).replace('#', '')}33` : '' } }, ro.name))) : null,
        socials.length ? h('div', { class: 'profile-socials' }, socials) : null,
        h('div', { class: 'profile-actions' }, friendButtons(p, build))));
    renderCover(coverSlot, head);
    if (!building) { headEl = head; coverSlotEl = coverSlot; }

    const body = h('div', { class: 'container profile-body' });
    body.append(head);
    if (p.is_banned) body.append(h('div', { class: 'rel-note', style: { marginBottom: '12px' } }, p.is_perm_banned ? 'Пользователь был заблокирован за нарушение правил навсегда' : `Пользователь был заблокирован за нарушение правил до ${new Date(p.ban_expires * 1000).toLocaleDateString('ru-RU')}`));
    if (p.is_me_blocked) {
      body.append(h('div', { class: 'rel-note' }, 'Пользователь внес Вас в свой блоклист. Вы не можете просматривать информацию этого профиля.'));
      target.append(body);
      return;
    }
    if (p.is_private && !p.is_my_profile) body.append(h('div', { class: 'rel-note', style: { marginBottom: '12px' } }, 'У пользователя установлены настройки приватности. Некоторая информация для Вас может быть недоступна.'));

    // Друзья
    body.append(h('div', { class: 'card', role: 'button', tabindex: '0', 'data-tv-focusable': '1', style: { cursor: 'pointer' }, onclick: () => navigate('friends', { profile: p }) },
      h('div', { class: 'row' }, icon('ic_person_add'), h('b', { class: 'grow' }, p.friend_count ? `${p.friend_count} ${tp('friends', p.friend_count)}` : 'Нет друзей'),
        h('div', { class: 'row', style: { gap: '0' } }, (p.friends_preview || []).slice(0, 3).map((f) => img(f.avatar, 'avatar', f.login))), icon('ic_chevron_end'))));

    // Витрина статистики + кольцевая диаграмма
    if (!(p.is_stats_hidden && p.is_counts_hidden)) {
      const rows = [['Смотрю', p.watching_count, 'green', 1], ['В планах', p.plan_count, 'purple', 2], ['Просмотрено', p.completed_count, 'blue', 3], ['Отложено', p.hold_on_count, 'yellow', 4], ['Брошено', p.dropped_count, 'red', 5]];
      const nextSig = rows.map((x) => x[1] || 0).join('-');
      const hasPrevStats = !!root.querySelector('.stats-visual .donut-svg');
      const keepStats = building && hasPrevStats && nextSig === statsSig;
      statsSig = nextSig;
      const pref = (arr) => (arr || []).slice().sort((a, b) => b.percentage - a.percentage).map((x) => `${x.name} ${x.percentage}%`).join(', ');
      const statsVisual = keepStats ? h('div', { class: 'stats-visual', 'data-keep': '' }) : createStatsSection(p, rows, { animate: animate && !building });
      body.append(h('div', { class: 'card stats-card' }, h('div', { class: 'card-title' }, 'Статистика'),
        statsVisual,
        h('div', { class: 'info-rows', style: { marginTop: '14px' } },
          p.preferred_genres ? h('div', null, h('b', null, 'Жанры: '), pref(p.preferred_genres)) : null,
          p.preferred_audiences ? h('div', null, h('b', null, 'Аудитория: '), pref(p.preferred_audiences)) : null,
          p.preferred_themes ? h('div', null, h('b', null, 'Тематика: '), pref(p.preferred_themes)) : null,
          h('div', null, h('b', null, 'Просмотрено серий: '), digits(p.watched_episode_count)),
          h('div', null, h('b', null, 'Время просмотра: '), watchedTime(p.watched_time))),
        h('div', { class: 'row', style: { marginTop: '14px', flexWrap: 'wrap' } },
          h('button', { type: 'button', class: 'btn btn-tonal', onclick: () => (p.is_my_profile ? import('../router.js').then((m) => m.switchTab('bookmarks')) : navigate('profile-lists', { profile: p, status: 1 })) }, 'Списки просмотра'),
          h('button', { type: 'button', class: 'btn btn-tonal', onclick: () => navigate('profile-votes', { profile: p }) }, 'Оценки'),
          h('button', { type: 'button', class: 'btn btn-tonal', onclick: () => navigate('profile-comments', { profile: p }) }, `Комментарии ${p.comment_count ?? ''}`),
          h('button', { type: 'button', class: 'btn btn-tonal', onclick: () => navigate('profile-collections', { profileId: p.id }) }, `Коллекции ${p.collection_count ?? ''}`))));
    }

    // Динамика просмотра серий (гладкий area-график)
    const dyn = (p.watch_dynamics || []).filter((d) => d && d.timestamp);
    if (dyn.length && !p.is_stats_hidden) {
      const nextDynSig = dyn.map((d) => `${d.timestamp}:${d.count}`).join(',');
      const hasPrevDyn = !!root.querySelector('.wdyn-card .wdyn-svg');
      const keepDyn = building && hasPrevDyn && nextDynSig === dynSig;
      dynSig = nextDynSig;
      body.append(keepDyn ? h('div', { class: 'card wdyn-card', 'data-keep': '' }) : watchDynamics(dyn, { animate: animate && !building }));
    }

    if ((p.votes || []).length) {
      // название — всегда на две строки: звёзды под всеми релизами на одной высоте (короткое название поднимало их)
      body.append(h('div', { class: 'card' }, h('div', { class: 'card-title' }, 'Оценки релизов'),
        h('div', { class: 'screens', style: { gap: '12px' } }, p.votes.map((rel) => h('div', { class: 'release-card', style: { width: '110px', flex: 'none' }, onclick: () => openRelease(rel) },
          h('div', { class: 'poster', style: { width: '100%' } }, img(rel.image)), h('div', { class: 't clamp2', style: { fontSize: '12px', minHeight: '2.5em' } }, rel.title_ru), h('div', { class: 'meta' }, '★'.repeat(rel.my_vote || 0)))))));
    }
    if ((p.history || []).length && !p.is_stats_hidden) {
      body.append(h('div', { class: 'card' }, h('div', { class: 'card-title' }, 'Просмотрено недавно'),
        h('div', { class: 'list' }, p.history.map((rel) => releaseRow(rel, { history: true })))));
    }
    if ((p.collections_preview || []).length) {
      body.append(h('div', { class: 'card' }, h('div', { class: 'card-title' }, 'Коллекции'), h('div', { class: 'grid', style: { padding: 0 } }, p.collections_preview.map(collectionCard))));
    }
    if ((p.comments_preview || []).length) {
      body.append(h('div', { class: 'card', style: { padding: '16px 0' } }, h('div', { class: 'card-title', style: { padding: '0 16px' } }, 'Комментарии'),
        p.comments_preview.map((c) => commentItem(c, { kind: 'release', showTarget: true }))));
    }
    // Блог
    body.append(blogSection());
    target.append(body);
  };
  build();
  root.blog = blogHolder;
  root.coverUrl = coverUrl;
  root.dispose = () => { root.__disposed = true; blogList?.dispose?.(); };
  return root;
}

function moreSheet(p) {
  const base = (window.__toggles && window.__toggles.baseUrl) || 'https://anixart-app.com/';
  sheet(p.login, [
    { label: 'История никнейма', icon: 'ic_history', onClick: () => navigate('login-history', { profile: p }) },
    // «Поделиться» — системное меню (телефон), как на странице аниме; без него — в буфер
    navigator.share ? { label: 'Поделиться', icon: 'ic_export_variant', onClick: () => navigator.share({ text: `${p.login}\n${base}profile/${p.id}` }).catch(() => {}) } : null,
    { label: 'Скопировать ссылку', icon: 'ic_link', onClick: () => copyText(`${base}profile/${p.id}`).then((ok) => toast(ok ? 'Скопировано' : t('error_load'), ok ? { ok: true } : undefined)) },
    !p.is_my_profile ? { label: 'Пожаловаться', icon: 'ic_alert', onClick: () => report('profile', p.id) } : null,
    !p.is_my_profile && auth.loggedIn ? (p.is_blocked
      ? { label: 'Разблокировать', icon: 'ic_lock', onClick: async () => { try { await A.blockRemove(p.id); p.is_blocked = false; toast('Пользователь убран из Вашего блоклиста'); } catch { toast(t('error_load')); } } }
      : { label: 'Заблокировать', icon: 'ic_lock', danger: true, onClick: async () => { if (await confirmDialog('Заблокировать', 'Вы действительно хотите заблокировать пользователя?', 'Заблокировать')) { try { await A.blockAdd(p.id); p.is_blocked = true; toast('Пользователь добавлен в Ваш блоклист'); } catch { toast(t('error_load')); } } } }) : null,
  ]);
}

registerScreen('tab:profile', async (_p, ctx) => {
  if (!auth.loggedIn) return needAuthView();
  // свой профиль обновляется при возврате на вкладку: «Просмотрено недавно», счётчики списков и т.д.
  const holder = h('div');
  let disposed = false;
  ctx.setDispose(() => { disposed = true; holder.firstChild?.dispose?.(); });
  const load = async () => {
    const prev = holder.firstChild;
    const hasProfile = prev && !prev.dataset?.profileError;
    try {
      const view = await profileView(auth.profileId, { fromMain: true, animate: !hasProfile, blog: hasProfile ? (prev?.blog || null) : null, cover: hasProfile ? (prev?.coverUrl || '') : '' });
      if (disposed) { view.dispose?.(); return; }
      holder.replaceChildren(hasProfile ? markAppeared(view) : view);
    } catch (e) {
      if (disposed) return;
      if (!hasProfile) {
        const retryBtn = h('button', { type: 'button', class: 'btn btn-tonal', style: { marginTop: '10px' }, onclick: () => { holder.replaceChildren(mainToolbar({ hint: 'Поиск пользователей' }), skeleton('profile')); load(); } }, 'Повторить');
        const errEmpty = emptyView('Не удалось загрузить профиль', String(e && e.message || 'Проверьте подключение к интернету'), 'ic_alert');
        errEmpty.append(retryBtn);
        const errWrap = h('div', { 'data-profile-error': '1' },
          mainToolbar({ hint: 'Поиск пользователей' }),
          errEmpty);
        holder.replaceChildren(errWrap);
      }
    }
  };
  await load();
  ctx.setOnShow(({ returning }) => { if (returning && !disposed) load(); });
  return holder;
}, () => [auth.loggedIn ? mainToolbar({ hint: 'Поиск пользователей' }) : null, auth.loggedIn ? skeleton('profile') : null]);
registerScreen('profile', async ({ id }, ctx) => {
  const view = await profileView(id);
  ctx?.setDispose?.(() => view.dispose?.());
  return view;
}, () => [backToolbar(t('profile')), skeleton('profile')]);

registerScreen('login-history', ({ profile }, ctx) => {
  const list = pagedList({ skeleton: 'menu', load: (page) => api.get(`profile/login/history/all/${profile.id}/${page}`), render: (c) => h('div', { class: 'menu-item' }, icon('ic_history'), h('div', { class: 'grow' }, c.newLogin || c.new_login), h('span', { class: 'muted' }, relTime(c.timestamp))), empty: () => emptyView('Изменений нет') });
  ctx?.setDispose?.(() => list.dispose?.());
  return h('div', null, backToolbar('История никнейма'), list);
});

function profileRow(p) {
  return h('div', { class: 'type-row', onclick: () => navigate('profile', { id: p.id }) }, avatarEl(p), h('div', { class: 'grow' }, profileName(p), p.friend_count != null ? h('div', { class: 'muted', style: { fontSize: '12px' } }, `${p.friend_count} ${tp('friends', p.friend_count)}`) : null));
}

registerScreen('friends', ({ profile }, ctx) => {
  const mine = profile.id === auth.profileId;
  const defs = [{ title: 'Друзья', render: () => pagedList({ skeleton: 'profiles', load: (page) => A.friends(profile.id, page), render: profileRow, empty: () => emptyView('Друзей пока нет') }) }];
  if (mine) {
    defs.push({
      title: 'Заявки в друзья',
      render: () => pagedList({
        skeleton: 'profiles',
        load: (page) => A.friendRequestsIn(page),
        render: (p) => { const row = profileRow(p); row.append(h('button', { type: 'button', class: 'btn btn-primary', onclick: async (e) => { e.stopPropagation(); try { await A.friendRequestSend(p.id); row.remove(); } catch { toast(t('error_load')); } } }, 'Принять'), h('button', { type: 'button', class: 'btn btn-text', onclick: async (e) => { e.stopPropagation(); try { await A.friendRequestHide(p.id); row.remove(); } catch { toast(t('error_load')); } } }, 'Скрыть')); return row; },
        empty: () => emptyView('Заявок нет'),
      }),
    }, {
      title: 'Исходящие заявки',
      render: () => pagedList({
        skeleton: 'profiles',
        load: (page) => A.friendRequestsOut(page),
        render: (p) => { const row = profileRow(p); row.append(h('button', { type: 'button', class: 'btn btn-text', onclick: async (e) => { e.stopPropagation(); try { await A.friendRequestRemove(p.id); row.remove(); } catch { toast(t('error_load')); } } }, 'Отменить')); return row; },
        empty: () => emptyView('Заявок нет'),
      }),
    });
  }
  const tb = tabs(defs);
  ctx?.setDispose?.(() => tb.dispose?.());
  return h('div', null, backToolbar('Друзья'), tb);
});

registerScreen('profile-lists', ({ profile, status = 1 }, ctx) => {
  const tb = tabs(BOOKMARK_TABS.filter((d) => d.status).map((d) => ({ title: t(d.title), render: () => bookmarkReleaseTab(d, { profileId: profile.id }) })), { initial: Math.max(0, status - 1) });
  ctx?.setDispose?.(() => tb.dispose?.());
  return h('div', null, backToolbar('Списки просмотра'), tb);
});

const VOTE_SORTS = [[1, 'Сначала последние'], [2, 'Сначала старые'], [3, '5 звёзд'], [4, '4 звезды'], [5, '3 звезды'], [6, '2 звезды'], [7, '1 звезда']];
registerScreen('profile-votes', ({ profile }, ctx) => {
  let sort = 1; const holder = h('div'); let curList = null;
  const build = () => {
    curList?.dispose?.();
    const curSort = VOTE_SORTS.find((x) => x[0] === sort) || VOTE_SORTS[0];
    curList = pagedList({ load: (page) => A.votedReleases(profile.id, page, sort), render: (r) => { const row = releaseRow(r); row.querySelector('.info').append(h('div', { style: { color: 'var(--orange)' } }, '★'.repeat(r.my_vote || 0), r.voted_at ? h('span', { class: 'muted', style: { marginLeft: '8px', fontSize: '12px' } }, relTime(r.voted_at)) : null)); return row; }, empty: () => emptyView('Оценённых релизов нет') });
    holder.replaceChildren(
      h('div', { class: 'row', style: { padding: '8px var(--gutter)' } }, h('div', { class: 'grow' }),
        h('button', { type: 'button', class: 'chip', onclick: () => sheet('Сортировка', VOTE_SORTS.map(([v, l]) => ({ label: l, checked: v === sort, onClick: () => { sort = v; build(); } }))) }, actionIcon('ic_sort', 'sm'), curSort[1])),
      curList);
  };
  ctx?.setDispose?.(() => curList?.dispose?.());
  build();
  return h('div', null, backToolbar('Оценки'), holder);
});

registerScreen('profile-comments', ({ profile }, ctx) => {
  const tb = tabs([
    { title: 'К релизам', render: () => pagedList({ skeleton: 'comments', load: (page) => A.profileReleaseComments(profile.id, page, 1), render: (c) => commentItem(c, { kind: 'release', showTarget: true }), empty: () => emptyView('Пользователь не оставлял ни одного комментария к релизам') }) },
    { title: 'К коллекциям', render: () => pagedList({ skeleton: 'comments', load: (page) => api.get(`collection/comment/all/profile/${profile.id}/${page}`, { sort: 1 }), render: (c) => commentItem(c, { kind: 'collection' }), empty: () => emptyView('Пользователь не оставлял ни одного комментария к коллекциям') }) },
    { title: 'К записям', render: () => pagedList({ skeleton: 'comments', load: (page) => api.get(`article/comment/all/profile/${profile.id}/${page}`, { sort: 1 }), render: (c) => commentItem(c, { kind: 'article' }), empty: () => emptyView('Пользователь не оставлял ни одного комментария к записям') }) },
  ]);
  ctx?.setDispose?.(() => tb.dispose?.());
  return h('div', null, backToolbar('Комментарии'), tb);
});

