// Обзор: популярное, смотрят сейчас, рекомендации, расписание
import { h, icon, actionIcon, img, tabs, skeleton, skParts, errorView, dialog, emptyView, skeletonSettled, markAppeared } from '../ui.js';
import { A, auth, remembered } from '../api.js';
import { t } from '../store.js';
import { registerScreen, navigate } from '../router.js';
import { mainToolbar, releaseRow, releaseCard, sectionHead, commentItem, collectionCard, openRelease, episodesText, gradeText, backToolbar, emptyFilter, openExternal } from './common.js';
import { releaseList } from './home.js';

const TILE_COLORS = {
  popular: ['#fbe9e7', '#ff5722'], schedule: ['#e3f2fd', '#2196f3'], collections: ['#f3e5f5', '#ab47bc'],
  filter: ['#e0f2f1', '#009688'], random: ['#e8f5e9', '#4caf50'],
};
function tile(key, label, ic, onClick) {
  const [bg, fg] = TILE_COLORS[key];
  return h('button', { type: 'button', class: 'tile', onclick: onClick, style: { '--tile-bg': bg, '--tile-fg': fg } },
    h('span', { class: 'tile-ic', style: { background: bg, color: fg, width: '40px', height: '40px', borderRadius: '12px', display: 'grid', placeItems: 'center' } }, actionIcon(ic)),
    h('span', null, label));
}

function discussRow(rel) {
  const row = releaseRow(rel);
  const info = row.querySelector('.info');
  info.querySelector('.desc')?.remove();
  const cnt = String(Number(rel.comment_per_day_count) || 0);
  const parts = String(t('format_comments_count', '__COUNT__')).split('__COUNT__');
  info.append(h('div', { class: 'muted', style: { fontSize: '13px' } }, parts[0] || '', h('b', null, cnt), parts[1] || ''));
  return row;
}

let recPrev = -1; let colPrev = -1;

async function fetchDiscoverBundle() {
  const [rec, interesting, watching, discussing, cols, comments] = await Promise.allSettled([
    auth.loggedIn ? A.recommendations(-1, recPrev) : Promise.resolve({ content: [] }),
    A.interesting(),
    A.watching(0),
    A.discussing(),
    A.collections(-1, colPrev, 2, 4),
    A.commentsWeek(),
  ]);
  const checks = auth.loggedIn
    ? [rec, interesting, watching, discussing, cols, comments]
    : [interesting, watching, discussing, cols, comments];
  if (checks.every((r) => r.status === 'rejected')) {
    throw checks[0].reason;
  }
  const v = (r) => (r.status === 'fulfilled' && r.value && Array.isArray(r.value.content) ? r.value : { content: [] });
  return {
    rec: v(rec),
    interesting: v(interesting),
    watching: v(watching),
    discussing: v(discussing),
    cols: v(cols),
    comments: v(comments),
  };
}

registerScreen('tab:discover', async (_p, ctx) => {
  const root = h('div', null, mainToolbar());
  const body = h('div', null, skeleton('discover', 0, { recs: auth.loggedIn }));
  root.append(body);

  function renderBundle(data, instant) {
    if (data.rec?.current_page != null) recPrev = data.rec.current_page;
    if (data.cols?.current_page != null) colPrev = data.cols.current_page;
    const frag = document.createDocumentFragment();

    // 1. Интересное
    const ints = data.interesting?.content || [];
    if (ints.length) {
      frag.append(h('div', { class: 'banners' }, ints.map((it) => h('div', {
        class: 'banner',
        onclick: () => {
          if (it.type === 1) navigate('release', { id: Number(it.action) });
          else if (it.type === 2 && typeof it.action === 'string' && /^https?:\/\//i.test(it.action)) openExternal(it.action);
          else if (it.type === 3) navigate('collection', { id: Number(it.action) });
        },
      }, img(it.image), h('div', { class: 'cap' }, h('b', null, it.title), h('span', null, it.description))))));
    }
    // 2. Супер-меню
    frag.append(h('div', { class: 'tiles' },
      tile('popular', t('title_popular'), 'ic_popular', () => navigate('top')),
      tile('schedule', t('schedule'), 'ic_calendar', () => navigate('schedule')),
      tile('collections', t('collections'), 'ic_collection', () => navigate('collections')),
      tile('filter', t('filter'), 'ic_tune', () => navigate('filter', {})),
      tile('random', t('label_random'), 'ic_shuffle', () => navigate('release', { random: 1 }))));
    // 3. Рекомендации
    if (auth.loggedIn) {
      const items = data.rec?.content || [];
      frag.append(sectionHead(t('label_recommendations'), items.length >= 25 ? () => navigate('recommendations') : null, t('label_based_on_votes')));
      if (items.length) frag.append(h('div', { class: 'hscroll' }, items.map(releaseCard)));
      else {
        frag.append(h('div', { class: 'card', style: { margin: '0 var(--card-inset)' } },
          h('div', { class: 'muted' }, t('no_recommendations_hint')),
          h('button', { type: 'button', class: 'btn btn-text', style: { marginTop: '8px', paddingLeft: 0 }, onclick: () => dialog({ title: t('information'), content: h('p', { style: { whiteSpace: 'pre-line' } }, t('no_recommendation_info')), actions: [{ label: t('understand'), primary: true }] }) }, t('more_details'))));
      }
    }
    // 4. Обсуждаемое сегодня
    const disc = data.discussing?.content || [];
    if (disc.length) {
      frag.append(sectionHead(t('label_discussed_today')));
      frag.append(h('div', { class: 'list' }, disc.map(discussRow)));
    }
    // 6. Смотрят сейчас
    const w = data.watching?.content || [];
    if (w.length) {
      frag.append(sectionHead(t('label_watching_now'), w.length >= 25 ? () => navigate('watching') : null));
      frag.append(h('div', { class: 'hscroll' }, w.map(releaseCard)));
    }
    // 7. Коллекции недели
    const c = data.cols?.content || [];
    if (c.length) {
      frag.append(sectionHead(t('collections_week'), () => navigate('collections', { sort: 4 })));
      frag.append(h('div', { class: 'hscroll' }, c.map((x) => h('div', { style: { width: '260px', flex: 'none' } }, collectionCard(x)))));
    }
    // 8. Комментарии недели
    const cm = data.comments?.content || [];
    if (cm.length) {
      frag.append(sectionHead(t('comments_week')));
      frag.append(h('div', { class: 'list' }, cm.map((x) => commentItem(x, { kind: 'release', showTarget: true }))));
    }
    frag.append(h('div', { style: { height: '30px' } }));
    body.replaceChildren(frag);
    if (instant) markAppeared(body);
  }

  let disposed = false;
  ctx.setDispose(() => { disposed = true; });
  async function load() {
    body.replaceChildren(skeleton('discover', 0, { recs: auth.loggedIn }));
    try {
      const data = await remembered('discover:bundle', fetchDiscoverBundle, (fresh) => {
        if (!disposed) renderBundle(fresh, true);
      });
      if (disposed) return;
      const instant = await skeletonSettled(body);
      if (disposed) return;
      renderBundle(data, instant);
    } catch (e) {
      if (!disposed) body.replaceChildren(errorView(e, load));
    }
  }
  ctx.setOnShow(() => {});
  load();
  return root;
});

// Популярное: 4 вкладки, только страница 0, sort 3
registerScreen('top', (_p, ctx) => {
  const tab = (patch) => () => releaseList(async (page) => (page === 0 ? A.filter(0, { ...emptyFilter(), ...patch, sort: 3 }, true) : { content: [] }), { rank: true, remember: `top:${JSON.stringify(patch)}` });
  const tb = tabs([
    { title: t('tab_title_ongoing'), render: tab({ status_id: 2, episodes_from: 1, episodes_to: 48 }) },
    { title: t('tab_title_finished'), render: tab({ status_id: 1 }) },
    { title: t('tab_title_movies'), render: tab({ category_id: 2 }) },
    { title: t('tab_title_ova'), render: tab({ category_id: 3 }) },
  ]);
  ctx?.setDispose?.(() => tb.dispose?.());
  return h('div', null, backToolbar(t('title_popular')), tb);
});

registerScreen('watching', (_p, ctx) => {
  const list = releaseList((page) => A.watching(page), { remember: 'watching:0' });
  ctx?.setDispose?.(() => list.dispose?.());
  return h('div', null, backToolbar(t('label_watching_now')), list);
});

// Рекомендации (Pagination: случайный старт, previous_page)
registerScreen('recommendations', (_p, ctx) => {
  let N = 0; let cur = -1; const visited = new Set(); let first = true;
  const list = releaseList(async () => {
    let page; let prev;
    if (first) { page = -1; prev = -1; first = false; } else {
      prev = cur;
      page = N ? (cur + 1) % N : cur + 1;
      if (visited.has(page)) { page = [...Array(N).keys()].find((i) => !visited.has(i)); if (page == null) return { content: [] }; }
    }
    const r = await A.recommendations(page, prev);
    N = r.total_page_count || N; cur = r.current_page ?? page; visited.add(cur);
    return r;
  });
  ctx?.setDispose?.(() => list.dispose?.());
  return h('div', null, backToolbar(t('label_recommendations')), list);
});

// Расписание
const DAYS = [['monday', 'Понедельник'], ['tuesday', 'Вторник'], ['wednesday', 'Среда'], ['thursday', 'Четверг'], ['friday', 'Пятница'], ['saturday', 'Суббота'], ['sunday', 'Воскресенье']];
function scheduleHintShown() { try { return localStorage.getItem('anixart.pref.SCHEDULE_EPISODE') !== 'false'; } catch { return true; } }

registerScreen('schedule', async (_p, ctx) => {
  const root = h('div', null, backToolbar(t('schedule')));
  const content = h('div');
  root.append(content);
  let disposed = false;
  ctx?.setDispose?.(() => { disposed = true; });

  function renderSchedule(r, instant = false) {
    const frag = document.createDocumentFragment();
    let hint = true;
    try { hint = localStorage.getItem('anixart.pref.SCHEDULE_EPISODE') !== 'false'; } catch { /* ignore */ }
    if (hint) {
      const card = h('div', { class: 'card', style: { margin: '6px var(--card-inset) 10px', display: 'flex', gap: '10px', alignItems: 'flex-start' } },
        icon('ic_info_outline'), h('div', { class: 'grow muted' }, 'В расписании указаны дни недели, в которые выходят новые серии представленных релизов в Японии и Китае. Уже переведенные серии в озвучке и субтитрах появляются позже.'),
        h('button', { type: 'button', class: 'icon-btn sm', title: 'Скрыть', 'aria-label': 'Скрыть', onclick: () => { card.remove(); try { localStorage.setItem('anixart.pref.SCHEDULE_EPISODE', 'false'); } catch { /* ignore */ } } }, icon('ic_close')));
      frag.append(card);
    }
    const today = (new Date().getDay() + 6) % 7;
    let any = false;
    DAYS.forEach(([key, label], i) => {
      const list = r[key] || [];
      if (!list.length) return;
      any = true;
      frag.append(h('div', { class: `day-title ${i === today ? 'today' : ''}` }, label, i === today ? h('span', { style: { marginLeft: '8px', display: 'inline-block', width: '10px', height: '10px', borderRadius: '50%', background: 'var(--green)', boxShadow: '0 0 0 4px color-mix(in srgb, var(--green) 30%, transparent)' } }) : null));
      frag.append(h('div', { class: 'hscroll' }, list.map((rel) => h('div', { class: 'release-card', style: { width: '120px', flex: 'none' }, onclick: () => openRelease(rel) },
        h('div', { class: 'poster', style: { width: '100%' } }, img(rel.image)),
        h('div', { class: 't clamp2', style: { fontSize: '13px' } }, rel.title_ru || t('unnamed')),
        h('div', { class: 'meta' }, episodesText(rel))))));
      frag.append(h('div', { class: 'sep', style: { marginTop: '10px' } }));
    });
    if (!any) frag.append(emptyView('Расписание пусто'));
    content.replaceChildren(frag);
    if (instant) markAppeared(content);
  }

  const r = await remembered('schedule', () => A.schedule(), (fresh) => {
    if (!disposed) renderSchedule(fresh, true);
  });
  if (disposed) return root;
  renderSchedule(r, false);
  void gradeText;
  return root;
}, () => [backToolbar(t('schedule')),
  scheduleHintShown() ? h('div', { class: 'card', style: { margin: '6px var(--card-inset) 10px', display: 'flex', gap: '10px', alignItems: 'flex-start' } },
    skParts.circle('24px'), skParts.col('8px', skParts.line('96%'), skParts.line('70%'))) : null,
  skeleton('schedule')]);
