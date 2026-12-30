// Мини-набор UI-примитивов (аналог Material-компонентов приложения).
import { lottieIcon, bellIcon, emptyIcon, errorIcon, hoverIcon } from './lottie.js';
import { remembered, toMirror } from './api.js';
import { touch } from './platform.js';

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') {
        const st = el.style;
        for (const sk in v) {
          if (sk.charCodeAt(0) === 45 && sk.charCodeAt(1) === 45) st.setProperty(sk, v[sk]); else st[sk] = v[sk];
        }
      }
      else if (k === 'onclick' && typeof v === 'function') el.addEventListener('click', guardClick(el, v));
      else if (k.charCodeAt(0) === 111 && k.charCodeAt(1) === 110 && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
  }
  append(el, children);
  return el;
}

// Асинхронный обработчик клика (запрос, диалог) — один за раз: пока он не завершился, повторные клики
// по этому элементу игнорируются (двойной клик не отправляет запрос дважды). Синхронные — как есть.
export function guardClick(el, fn) {
  return (e) => {
    if (el.dataset.busy) { e?.stopPropagation(); return undefined; } // и не до родителя (кнопка в строке-ссылке)
    const r = fn(e);
    if (r && typeof r.then === 'function') {
      el.dataset.busy = '1';
      Promise.resolve(r).finally(() => { delete el.dataset.busy; });
    }
    return r;
  };
}

function append(el, children) {
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c == null || c === false) continue;
    if (Array.isArray(c)) { append(el, c); continue; }
    if (c instanceof Node) {
      el.appendChild(c);
      if (c.nodeName === 'IMG' && c.classList?.contains('noimg')) el.classList?.add('is-noimg');
    } else {
      el.appendChild(document.createTextNode(String(c)));
    }
  }
}

export function icon(name, cls = '') {
  return h('span', { class: `ic ${cls}`, style: { '--ic': `url(/icons/${name}.svg)` }, 'aria-hidden': 'true' });
}

// Иконка кнопки действия: если для неё есть жест при наведении (шестерёнка, фильтр, сортировка, «Случайный»,
// «История», корзина — lottie.js hoverIcon), то анимированная, иначе обычная
export function actionIcon(name, cls = '') { return hoverIcon(name, cls) || icon(name, cls); }

export function iconButton(name, title, onClick, cls = '') {
  // колокольчик звенит при наведении, остальные — свой жест, если он есть (lottie.js)
  return h('button', { type: 'button', class: `icon-btn ${cls}`, title, 'aria-label': title, onclick: onClick }, name === 'ic_bell' ? bellIcon() : actionIcon(name));
}

// Отключены ли анимации (переключатель «Анимации интерфейса» или режим экономии)
export const animationsOff = () => document.documentElement.classList.contains('economy') || document.documentElement.classList.contains('no-animations');
const LOW_END = ((navigator.hardwareConcurrency || 4) <= 2) || ((navigator.deviceMemory || 4) <= 2);

// --- Геометрия с учётом CSS zoom (Chromium 128+, Electron, Safari/WebKit, Firefox) ---
export function cssZoom(el) {
  if (el && typeof el.currentCSSZoom === 'number' && el.currentCSSZoom > 0) return el.currentCSSZoom;
  if (el?.closest?.('.player-overlay:not(.mini)')) {
    const cl = document.documentElement.classList;
    if (!cl.contains('mobile') && !cl.contains('ios') && !cl.contains('android')) return 1;
  }
  return parseFloat(document.documentElement.style.zoom) || 1;
}

function scrollRatioX(container, pr, bl, br, z) {
  const innerCss = pr.width / z - bl - br;
  if (innerCss > 1 && container.clientWidth > 0) {
    const r = container.clientWidth / innerCss;
    if (r > 0.4 && r < 2.5) return r;
  }
  return 1;
}

function scrollRatioY(container, pr, bt, bb, z) {
  const innerCss = pr.height / z - bt - bb;
  if (innerCss > 1 && container.clientHeight > 0) {
    const r = container.clientHeight / innerCss;
    if (r > 0.4 && r < 2.5) return r;
  }
  return 1;
}

export function localSize(el) {
  if (!el) return { w: 0, h: 0 };
  const z = cssZoom(el);
  const r = el.getBoundingClientRect();
  return { w: r.width / z, h: r.height / z };
}

export function localBox(el, container) {
  if (!el || !container) return { x: 0, y: 0, w: 0, h: 0, scrollRatioX: 1, innerW: 0 };
  const z = cssZoom(el);
  const cr = el.getBoundingClientRect();
  if (!cr.width && !cr.height) return { x: 0, y: 0, w: 0, h: 0, scrollRatioX: 1, innerW: 0 };
  const pr = container.getBoundingClientRect();
  const cs = getComputedStyle(container);
  const bl = parseFloat(cs.borderLeftWidth) || 0;
  const br = parseFloat(cs.borderRightWidth) || 0;
  const bt = parseFloat(cs.borderTopWidth) || 0;
  const bb = parseFloat(cs.borderBottomWidth) || 0;
  let sx = 1; let sy = 1;
  const tf = getComputedStyle(el).transform;
  if (tf && tf !== 'none') {
    const m = tf.match(/^matrix\(([^)]+)\)$/);
    if (m) {
      const parts = m[1].split(',').map(Number);
      const a = Math.hypot(parts[0], parts[1]);
      const d = Math.hypot(parts[2], parts[3]);
      if (a > 0.5 && a < 1.5) sx = a;
      if (d > 0.5 && d < 1.5) sy = d;
    }
  }
  const w = (cr.width / sx) / z;
  const h = (cr.height / sy) / z;
  const rx = scrollRatioX(container, pr, bl, br, z);
  const ry = scrollRatioY(container, pr, bt, bb, z);
  const cx = (cr.left + cr.width / 2 - pr.left) / z - bl + container.scrollLeft / rx;
  const cy = (cr.top + cr.height / 2 - pr.top) / z - bt + container.scrollTop / ry;
  return { x: cx - w / 2, y: cy - h / 2, w, h, scrollRatioX: rx, innerW: pr.width / z - bl - br };
}

export function scrollToX(container, leftCss, smooth = false) {
  if (!container) return;
  const z = cssZoom(container);
  const pr = container.getBoundingClientRect();
  const cs = getComputedStyle(container);
  const bl = parseFloat(cs.borderLeftWidth) || 0;
  const br = parseFloat(cs.borderRightWidth) || 0;
  const rx = scrollRatioX(container, pr, bl, br, z);
  container.scrollTo({ left: Math.max(0, leftCss * rx), behavior: smooth ? 'smooth' : 'instant' });
}

// Короткий отклик на действие: Web Animations (не CSS: CSS-анимация перезапускалась бы при каждой вставке в DOM),
// поэтому отключение анимаций проверяем сами. nudge(el, кадры, мс) — общий; bump — голос «плюс»/«минус»: иконка
// подскакивает вверх (dir = -1) или вниз (1)
export function nudge(el, frames, duration = 320) {
  if (!el || animationsOff()) return null;
  return el.animate(frames, { duration, easing: 'cubic-bezier(.22,1,.36,1)' });
}
// Полосы (рейтинг, «в списках у людей», статистика) вырастают от нуля до своей ширины — один раз, когда впервые
// видны (возврат на экран не повторяет). sel — какие элементы растут (по умолчанию дети контейнера)
export function growBars(el, sel = ':scope > *', step = 0) {
  if (animationsOff()) return el;
  const io = new IntersectionObserver((es) => {
    if (!el.isConnected) { io.disconnect(); return; }
    if (!es.some((e) => e.isIntersecting)) return;
    io.disconnect();
    el.querySelectorAll(sel).forEach((b, i) => {
      const w = b.style.width; if (!w) return;
      b.animate([{ width: '0%' }, { width: w }], { duration: 750, delay: i * step, easing: 'cubic-bezier(0,.65,.51,.99)', fill: 'backwards' });
    });
  });
  io.observe(el);
  return el;
}
// Число сменилось (♡ 7 137 → 7 138, счёт голосов): новое въезжает снизу, если выросло, сверху — если упало
export function rollTo(el, text, up = true) {
  if (el.textContent === String(text)) return;
  el.textContent = text;
  if (!el.style.display) el.style.display = 'inline-block';
  nudge(el, [{ transform: `translateY(${up ? 0.55 : -0.55}em)`, opacity: 0 }, { transform: 'none', opacity: 1 }], 260);
}
// Отправлено (комментарий, сообщение в чат): значок «отправить» улетает вправо-вверх и возвращается слева
export function flySend(btn) {
  nudge(btn?.querySelector('.ic'), [
    { transform: 'none', opacity: 1 },
    { transform: 'translate(16px,-8px) scale(.6)', opacity: 0, offset: 0.4 },
    { transform: 'translate(-12px,6px) scale(.6)', opacity: 0, offset: 0.41 },
    { transform: 'none', opacity: 1 },
  ], 520);
}
export function bump(el, dir = -1) {
  nudge(el, [{ transform: 'none' }, { transform: `translateY(${dir * 4}px) scale(1.2)`, offset: 0.4 }, { transform: 'none' }]);
}

// Своя прокрутка у вложенного списка (чат): колесо не уходит родителю, только пока списку есть что листать.
// overscroll-behavior: contain на элементе без переполнения в Chromium всё равно глушит колесо — поэтому
// класс .scrollable ставится по факту переполнения (размер меняется — ResizeObserver, содержимое — refresh())
export function containScroll(el) {
  el.classList.add('scrollable-contain');
  let raf = 0;
  const refresh = () => {
    if (!el.isConnected) { ro.disconnect(); return; }
    el.classList.toggle('scrollable', el.scrollHeight > el.clientHeight + 1);
  };
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      refresh();
    });
  };
  const ro = new ResizeObserver(schedule);
  ro.observe(el);
  el.refreshScroll = refresh;
  return el;
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- Toast ---
let toastTimer;
// toast(текст, { ok }) — ok: действие удалось, слева прорисовывается галочка в круге
// Разовая подсказка (как в Anixart): облачко со стрелкой у элемента, один раз за установку (anix.hint.<ключ>);
// закрывается любым касанием или само через 7 с. target — элемент или функция (к показу его может не быть на экране)
export function hintOnce(key, target, text, { delay = 600 } = {}) {
  const k = `anix.hint.${key}`;
  try { if (localStorage.getItem(k)) return; } catch { return; }
  setTimeout(() => {
    const el = typeof target === 'function' ? target() : target;
    if (!el || !el.isConnected || !el.getClientRects().length || document.querySelector('.backdrop:not(.closing), .player-overlay:not(.mini)')) return;
    try { localStorage.setItem(k, '1'); } catch { /* storage */ }
    const z = cssZoom(el);
    const r = el.getBoundingClientRect();
    const vw = innerWidth / z; const vh = innerHeight / z;
    const rl = r.left / z; const rt = r.top / z; const rb = r.bottom / z; const rw = r.width / z;
    const tip = h('div', { class: 'hint-tip', role: 'status' }, text);
    document.body.append(tip);
    const ts = localSize(tip);
    const below = rt < vh / 2;
    const x = Math.min(Math.max(12, rl + rw / 2 - ts.w / 2), vw - ts.w - 12);
    tip.style.left = `${x}px`;
    tip.style.top = `${below ? rb + 10 : rt - ts.h - 10}px`;
    tip.style.setProperty('--arrow-x', `${rl + rw / 2 - x}px`);
    tip.classList.add(below ? 'below' : 'above');
    requestAnimationFrame(() => tip.classList.add('show'));
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(autoClose);
      document.removeEventListener('pointerdown', close, true);
      tip.classList.remove('show');
      setTimeout(() => tip.remove(), 200);
    };
    document.addEventListener('pointerdown', close, true);
    const autoClose = setTimeout(close, 7000);
  }, delay);
}

export function toast(msg, { ms = 2600, ok = false } = {}) {
  let el = document.getElementById('toast');
  if (!el) el = h('div', { id: 'toast', role: 'status' });
  if (el.parentNode !== overlayHost()) overlayHost().append(el);
  if (ok) {
    const check = lottieIcon('check', { fallback: 'ic_check_circle_outline', cls: 'toast-ic', rest: 'draw', blank: true });
    el.replaceChildren(check, h('span', null, msg));
    check.play('draw');
  } else el.textContent = msg;
  el.classList.toggle('ok', ok);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// --- Диалоги / bottom sheets ---
// dismissible() — можно ли закрыть Esc и кликом мимо окна (false — только кнопками: идёт скачивание обновления)
export function dialog({ title, content, actions = [], onClose, cls = '', dismissible = () => true } = {}) {
  const backdrop = h('div', { class: 'backdrop' });
  const box = h('div', { class: `dialog ${cls}`, role: 'dialog', 'aria-modal': 'true' });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    backdrop.classList.add('closing'); // плавное закрытие, затем удаление
    setTimeout(() => backdrop.remove(), 180);
    onClose && onClose();
  };
  const onKey = (e) => { if (e.key === 'Escape' && dismissible()) close(); };
  if (title) box.append(h('div', { class: 'dialog-title' }, title));
  if (content) box.append(h('div', { class: 'dialog-content' }, content));
  if (actions.length) {
    box.append(h('div', { class: 'dialog-actions' }, actions.map((a) => h('button', {
      type: 'button',
      class: `btn ${a.primary ? 'btn-primary' : 'btn-text'}`,
      onclick: async () => { const keep = a.onClick ? await a.onClick() : false; if (keep !== true) close(); },
    }, a.label))));
  }
  backdrop.append(box);
  backdrop.addEventListener('pointerdown', (e) => { if (e.target === backdrop && dismissible()) close(); });
  document.addEventListener('keydown', onKey);
  overlayHost().append(backdrop);
  return { close, box };
}

export async function copyText(text) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;pointer-events:none';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch {
    return false;
  }
}

export function openExternalUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
  if (window.anixartNative?.openExternal) {
    window.anixartNative.openExternal(url);
    return true;
  }
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  document.body.append(a);
  a.click();
  a.remove();
  return true;
}

// Куда вставлять диалоги и уведомления: в полноэкранном режиме браузер показывает только полноэкранный
// элемент (плеер) — то, что вставлено в body, не видно
export function overlayHost() { return document.fullscreenElement || document.body; }

export function sheet(title, items) {
  // items: [{label, icon, dot (CSS-цвет точки), color (цвет текста), onClick, checked, danger,
  //   disabled (пока нельзя выбрать), sub (подпись под текстом, .sheet-sub), bind (btn) — пункт меняется, пока окно открыто}]
  const list = h('div', { class: 'sheet-list' });
  const d = dialog({ title, content: list, cls: 'sheet' });
  for (const it of items) {
    if (!it) continue;
    const btn = h('button', {
      type: 'button',
      class: `sheet-item ${it.checked ? 'checked' : ''} ${it.danger ? 'danger' : ''}`, disabled: !!it.disabled,
      onclick: () => { d.close(); it.onClick && it.onClick(); },
    },
    it.dot ? h('span', { class: 'dot', style: { background: it.dot } }) : null,
    it.icon ? actionIcon(it.icon) : null,
    h('span', null, it.label, it.sub ? h('small', { class: 'sheet-sub' }, it.sub) : null),
    it.checked ? icon('ic_check', 'end') : null);
    if (it.color) btn.style.color = it.color;
    it.bind?.(btn);
    list.append(btn);
  }
  return d;
}

// --- Выпадающее меню у кнопки (чипы озвучки, источника и плеера) ---
// Встаёт под кнопкой (над ней, если снизу мало места), закрывается кликом мимо, Esc, повторным нажатием на
// кнопку и уходом кнопки со страницы. host — куда вставлять: в плеере это его оверлей, чтобы меню было видно и
// во весь экран. Открыто одно меню за раз; возвращает { el, close } или null, если нажатие закрыло это же меню.
let openPop = null;
export function popover(anchor, content, { host, align = 'start', cls = '', onClose } = {}) {
  if (openPop) {
    const same = openPop.anchor === anchor;
    openPop.close();
    if (same) return null;
  }
  const el = h('div', { class: `popover ${cls}`, role: 'menu' }, content);
  let closed = false;
  const place = () => {
    if (!anchor.isConnected) { close(); return; }
    const z = cssZoom(el);
    const a = anchor.getBoundingClientRect();
    const al = a.left / z; const ar = a.right / z; const at = a.top / z; const ab = a.bottom / z;
    const vw = innerWidth / z; const vh = innerHeight / z;
    el.style.maxHeight = '';
    const sz = localSize(el);
    const w = sz.w; const hh = sz.h;
    const left = Math.max(8, Math.min(align === 'end' ? ar - w : al, vw - w - 8));
    const tb = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tb-safe')) || 0; // шапка окна: под кнопки окна не заходим
    const below = vh - ab - 14; const above = at - 14 - tb;
    const up = hh > below && above > below;
    el.style.left = `${left}px`;
    el.style.top = up ? `${Math.max(8 + tb, at - 6 - Math.min(hh, above))}px` : `${ab + 6}px`;
    el.style.maxHeight = `${up ? above : below}px`;
  };
  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); } };
  const onNav = () => close();
  function close() {
    if (closed) return;
    closed = true;
    if (openPop?.el === el) openPop = null;
    document.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('screen-shown', onNav);
    anchor.classList.remove('open'); anchor.setAttribute('aria-expanded', 'false');
    el.classList.add('closing');
    setTimeout(() => el.remove(), 120);
    onClose && onClose();
  }
  (host || overlayHost()).append(el);
  place();
  anchor.classList.add('open'); anchor.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', onDown, true);
  window.addEventListener('keydown', onKey, true); // раньше плеера: Esc закрывает меню, а не плеер
  window.addEventListener('resize', place);
  window.addEventListener('screen-shown', onNav);
  openPop = { anchor, el, close };
  return { el, close, place };
}

export function confirmDialog(title, text, okLabel = 'Да') {
  return new Promise((resolve) => {
    let done = false;
    dialog({
      title, content: h('p', null, text),
      actions: [
        { label: 'Отмена', onClick: () => { done = true; resolve(false); } },
        { label: okLabel, primary: true, onClick: () => { done = true; resolve(true); } },
      ],
      onClose: () => { if (!done) resolve(false); },
    });
  });
}

export function prompt(title, { value = '', placeholder = '', multiline = false, okLabel = 'Готово' } = {}) {
  return new Promise((resolve) => {
    const input = multiline
      ? h('textarea', { class: 'input', rows: 4, placeholder })
      : h('input', { class: 'input', placeholder });
    input.value = value;
    let done = false;
    dialog({
      title, content: input,
      actions: [
        { label: 'Отмена', onClick: () => { done = true; resolve(null); } },
        { label: okLabel, primary: true, onClick: () => { done = true; resolve(input.value); } },
      ],
      onClose: () => { if (!done) resolve(null); },
    });
    setTimeout(() => input.focus(), 30);
  });
}

// --- Загрузка / ошибки ---
export function spinner() { return h('div', { class: 'spinner-wrap' }, h('div', { class: 'spinner' })); }

// Скелетоны: повторяют раскладку настоящих элементов (release-row, release-card, comment…),
// чтобы при подгрузке контент вставал на то же место без прыжков.
const line = (w, cls = '', extra = {}) => h('div', { class: `sk sk-line ${cls}`, style: { width: w, ...extra } });
const block = (style) => h('div', { class: 'sk', style });
const circle = (size) => block({ width: size, height: size, borderRadius: '50%', flex: 'none' });
const pill = (w, height = '40px') => block({ width: w, height, borderRadius: `calc(${height} / 2)`, flex: 'none' });
const col = (gap, ...c) => h('div', { class: 'grow', style: { display: 'flex', flexDirection: 'column', gap } }, ...c);
const skRow = () => h('div', { class: 'release-row' }, h('div', { class: 'poster sk' }),
  h('div', { class: 'info', style: { gap: '9px', paddingTop: '4px' } }, line('72%', 'title'), line('38%'), line('94%', '', { marginTop: '6px' }), line('88%'), line('60%')));
const skCard = (style) => h('div', { class: 'release-card', style }, h('div', { class: 'poster sk' }), line('86%', 'title'), line('52%'));
const skComment = () => h('div', { class: 'comment' }, h('div', { class: 'avatar sk' }),
  h('div', { class: 'body', style: { display: 'flex', flexDirection: 'column', gap: '8px', paddingTop: '4px' } }, line('34%', 'title'), line('92%'), line('70%'), line('24%', '', { marginTop: '4px' })));
const skMenu = () => h('div', { class: 'menu-item' }, circle('24px'), col('7px', line('40%', 'title'), line('64%')));
// серия: номер, название и источник, справа кнопка-глаз (icon-btn sm)
const skEp = () => h('div', { class: 'ep-row' }, h('div', { class: 'num sk' }), col('7px', line('30%', 'title'), line('18%')),
  h('div', { class: 'icon-btn sm' }, circle('20px')));
const skArticle = () => h('div', { class: 'article' },
  h('div', { class: 'head' }, h('div', { class: 'avatar sk' }), col('7px', line('22%', 'title'), line('14%'))),
  h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, line('96%'), line('82%'), block({ height: '260px', borderRadius: '12px', marginTop: '4px' })),
  h('div', { class: 'foot' }, pill('54px', '28px'), pill('44px', '28px'), h('div', { class: 'grow' }), pill('96px', '28px')));
// каналы (channelRow): аватар, название, подписчики, кнопка «Подписаться»
const skChannel = () => h('div', { class: 'type-row' }, circle('44px'), col('7px', line('36%', 'title'), line('22%')), pill('124px'));
// люди (profileRow): аватар 40, ник, число друзей
const skProfile = () => h('div', { class: 'type-row' }, circle('40px'), col('7px', line('28%', 'title'), line('16%')));
// уведомление: аватар/постер слева, текст в 2 строки, время
const skNotif = () => h('div', { class: 'comment' }, circle('40px'), col('7px', line('88%'), line('56%'), line('18%', '', { marginTop: '2px' })));
// настройка с переключателем
const skSwitch = () => h('div', { class: 'menu-item' }, circle('24px'), col('0', line('42%', 'title')), block({ width: '44px', height: '24px', borderRadius: '12px', flex: 'none' }));
// озвучка/источник (type-row): иконка-круг, название, подпись, стрелка
const skType = () => h('div', { class: 'type-row' }, circle('44px'), col('7px', line('34%', 'title'), line('48%')), circle('20px'));
const skVideo = () => h('div', { class: 'release-card', style: { width: '260px', flex: 'none' } }, h('div', { class: 'poster sk', style: { aspectRatio: '16/9', width: '100%' } }), line('80%', 'title'), line('50%'));
export const skLine = line;
export const skParts = { line, block, circle, pill, col };
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

// --- Когда показывать загрузку ---
// Скелетон (.sk-root и одиночные .sk) и спиннер проявляются только если загрузка дольше SK_DELAY
// (анимация sk-reveal в app.css), а показавшись, держатся не меньше SK_MIN — иначе мелькают на кадр.
// Если за видимым скелетоном сразу идёт следующий (экран загрузил шапку и грузит список, автопереход
// между экранами), новый продолжает отсчёт предыдущего: уже показанный не прячется заново.
const SK_DELAY = 160; const SK_MIN = 140; const SK_CHAIN = 260;
const SK_SEL = '.sk-root, .sk, .spinner-wrap, .load-reveal';
let skHandoff = { at: -Infinity, revealAt: 0 }; // когда сменили скелетон и когда тот начал (или начнёт) проявляться
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Задержка появления для нового скелетона: обычная или остаток от только что сменённого (может быть < 0)
export function skRevealDelay() {
  const now = performance.now();
  return now - skHandoff.at < SK_CHAIN ? skHandoff.revealAt - now : SK_DELAY;
}
function skStyle() { return { '--sk-delay': `${Math.round(skRevealDelay())}ms` }; }

// Вызывать перед заменой скелетона контентом: ждёт, только если скелетон уже виден и показан меньше SK_MIN.
// Время берётся из самой CSS-анимации — у скелетона, не вставленного на страницу, её нет.
// Возвращает true, если скелетон был виден: тогда контент ставится на его место сразу, без анимации
// появления (markAppeared) — иначе между скелетоном и проявляющимся контентом мелькает пустота.
export async function skeletonSettled(scope) {
  const sk = scope?.matches?.(SK_SEL) ? scope : scope?.querySelector?.(SK_SEL);
  const anim = sk?.isConnected && sk.getAnimations().find((a) => a.animationName === 'sk-reveal');
  if (!anim) return false;
  const shown = Number(anim.currentTime) - Number(anim.effect.getTiming().delay); // < 0 — ещё не проявился
  const revealAt = performance.now() - shown;
  if (shown >= 0 && shown < SK_MIN) await sleep(SK_MIN - shown);
  skHandoff = { at: performance.now(), revealAt };
  return shown >= 0;
}

export function skeleton(kind = 'rows', n, { recs = false } = {}) {
  const wrap = (...c) => h('div', { class: 'skeleton sk-root', 'aria-busy': 'true', 'aria-label': 'Загрузка', style: skStyle() }, ...c);
  switch (kind) {
    case 'cards': return wrap(h('div', { class: 'grid' }, times(n || 12, () => skCard())));
    case 'hcards': return wrap(h('div', { class: 'hscroll' }, times(n || 8, () => skCard())));
    case 'comments': return wrap(times(n || 6, skComment));
    case 'menu': return wrap(h('div', { class: 'menu-list' }, times(n || 8, skMenu)));
    case 'switches': return wrap(h('div', { class: 'menu-list', style: { maxWidth: '760px' } }, times(n || 8, skSwitch)));
    case 'channels': return wrap(times(n || 8, skChannel));
    case 'profiles': return wrap(times(n || 8, skProfile));
    case 'profiles1': return wrap(times(n || 8, () => h('div', { class: 'type-row' }, circle('40px'), col('0', line('30%', 'title'))))); // только ник (поиск)
    case 'notifications': return wrap(times(n || 8, skNotif));
    case 'types': return wrap(h('div', { class: 'list' }, times(n || 6, skType)));
    case 'episodes': return wrap(times(n || 10, skEp));
    case 'articles': return wrap(times(n || 2, skArticle));
    case 'videos': return wrap(times(n || 2, () => [h('div', { class: 'section-head' }, line('160px', 'title')), h('div', { class: 'hscroll' }, times(5, skVideo))]));
    // collectionCard в обычной сетке (.grid): обложка 16:9, название в 2 строки, счётчики
    case 'collections': return wrap(h('div', { class: 'grid' },
      times(n || 10, () => h('div', { class: 'release-card' }, h('div', { class: 'poster sk', style: { aspectRatio: '16/9' } }), line('90%', 'title'), line('60%', 'title'), line('45%')))));
    case 'schedule': return wrap(times(n || 3, () => [h('div', { class: 'day-title' }, line('130px', 'title', { margin: '4px 0' })),
      h('div', { class: 'hscroll' }, times(9, () => skCard({ width: '120px', flex: 'none' }))), h('div', { class: 'sep', style: { marginTop: '10px' } })]));
    // «Обзор»: баннеры, плитки, [рекомендации — только со входом], «Обсуждаемое сегодня»
    case 'discover': return wrap(
      h('div', { class: 'banners' }, times(3, () => h('div', { class: 'banner sk' }))),
      h('div', { class: 'tiles' }, times(5, () => block({ height: '68px', borderRadius: '14px' }))),
      recs ? [h('div', { class: 'section-head' }, col('6px', line('180px', 'title'), line('140px'))), h('div', { class: 'hscroll' }, times(8, () => skCard()))] : null,
      h('div', { class: 'section-head' }, line('200px', 'title')),
      h('div', { class: 'list' }, times(3, skRow)));
    case 'profile': return wrap(
      // profileView: шапка (аватар, ник, статус, строка с репутацией, кнопка) → карточки «Друзья» и «Статистика»
      h('div', { class: 'profile-head' }, h('div', { class: 'avatar lg sk' }),
        col('8px', line('200px', 'big'), line('150px'), line('300px'), h('div', { class: 'row', style: { marginTop: '8px' } }, pill('170px')))),
      h('div', { class: 'container', style: { padding: '0 var(--page-pad) 40px' } },
        h('div', { class: 'card' }, h('div', { class: 'row' }, circle('24px'), col('0', line('120px', 'title')), times(3, () => circle('40px')))),
        h('div', { class: 'card' }, line('130px', 'title', { height: '20px' }), block({ height: '10px', borderRadius: '5px', margin: '14px 0 12px' }),
          h('div', { class: 'stat-grid' }, times(5, () => block({ height: '64px', borderRadius: '12px' }))),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '14px' } }, line('60%'), line('48%'), line('36%')),
          h('div', { class: 'row', style: { marginTop: '14px', flexWrap: 'wrap' } }, pill('170px'), pill('100px'), pill('150px'), pill('140px')))));
    default: return wrap(h('div', { class: 'list' }, times(n || 6, skRow)));
  }
}
// Заглушка экрана целиком (если у экрана нет своей): панель с «Назад» + скелет содержимого
export function screenSkeleton(kind, { back = true } = {}) {
  return h('div', null,
    h('div', { class: 'appbar' }, back ? iconButton('ic_back', 'Назад', () => history.back()) : null),
    skeleton(kind));
}

export function errorView(err, retry) {
  return softAppear(h('div', { class: 'empty' },
    errorIcon(),
    h('div', { class: 'empty-title' }, 'Не удалось загрузить данные'),
    h('div', { class: 'empty-sub' }, 'Проверьте подключение к интернету'),
    retry ? h('button', { type: 'button', class: 'btn btn-tonal', onclick: retry }, 'Повторить') : null,
    err ? h('div', { class: 'empty-err' }, String(err.message || err)) : null));
}

// Заглушки (.empty: пусто, ошибка, «войдите») — по центру всей области экрана (#viewport) и чуть выше
// середины (оптический центр), при любой высоте шапки и заголовков над ними. Растягивает заглушку до низа
// экрана CSS (app.css), здесь — нижний отступ: всё, что над заглушкой, плюс подъём; не больше, чем позволяет место.
export function centerEmpties(viewport) {
  let raf = 0;
  const syncEmptyClasses = () => {
    const empties = viewport.querySelectorAll('.empty:not(.inline)');
    const hosts = new Set();
    const chains = new Set();
    for (const e of empties) {
      const scr = e.closest('.screen');
      if (!scr) continue;
      hosts.add(scr);
      for (let p = e.parentElement; p && p !== scr; p = p.parentElement) chains.add(p);
    }
    const prevHosts = viewport.querySelectorAll('.has-empty-host');
    for (let i = 0; i < prevHosts.length; i++) if (!hosts.has(prevHosts[i])) prevHosts[i].classList.remove('has-empty-host');
    const prevChains = viewport.querySelectorAll('.has-empty-chain');
    for (let i = 0; i < prevChains.length; i++) if (!chains.has(prevChains[i])) prevChains[i].classList.remove('has-empty-chain');
    for (const el of hosts) el.classList.add('has-empty-host');
    for (const el of chains) el.classList.add('has-empty-chain');
    return empties;
  };
  const fit = () => {
    raf = 0;
    const empties = syncEmptyClasses();
    if (!empties.length) return;
    const vz = cssZoom(viewport);
    const vpH = viewport.getBoundingClientRect().height / vz;
    const lift = Math.max(16, Math.min(40, vpH * 0.04));
    for (const e of empties) {
      const scr = e.closest('.screen');
      if (!scr || !e.offsetParent) continue;
      const z = cssZoom(e);
      const kids = [...e.children].map((k) => k.getBoundingClientRect()).filter((b) => b.height);
      if (!kids.length) continue;
      const content = (Math.max(...kids.map((b) => b.bottom)) - Math.min(...kids.map((b) => b.top))) / z;
      const er = e.getBoundingClientRect();
      const above = (er.top - scr.getBoundingClientRect().top) / z;
      const eh = er.height / z;
      // верхний отступ заглушки 24 px — уравновешиваем снизу, иначе середина ниже на 12 px
      const pb = Math.round(Math.max(0, Math.min(above + 24 + 2 * lift, eh - content - 24)));
      if (e.style.getPropertyValue('--empty-pb') !== `${pb}px`) e.style.setProperty('--empty-pb', `${pb}px`);
    }
  };
  const later = () => { raf ||= requestAnimationFrame(fit); };
  const hasEmpty = (nodes) => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType !== 1) continue;
      const cl = n.classList;
      if (cl.contains('empty')) return true;
      // Быстрый пропуск обычных карточек/строк — внутри них .empty никогда не бывает
      if (cl.contains('release-card') || cl.contains('release-row') || cl.contains('ep-row') || cl.contains('comment') || cl.contains('article') || cl.contains('menu-item')) continue;
      if (n.querySelector('.empty:not(.inline)')) return true;
    }
    return false;
  };
  new MutationObserver((list) => {
    for (const m of list) {
      if ((m.addedNodes.length && hasEmpty(m.addedNodes)) || (m.removedNodes.length && hasEmpty(m.removedNodes))) {
        syncEmptyClasses();
        later();
        break;
      }
    }
  }).observe(viewport, { childList: true, subtree: true });
  new ResizeObserver(later).observe(viewport);
  later();
}

export function emptyView(title, sub, ic = 'ic_info_outline', { inline = false } = {}) {
  return softAppear(h('div', { class: inline ? 'empty inline' : 'empty' }, emptyIcon(ic) || icon(ic, 'big'), h('div', { class: 'empty-title' }, title), sub ? h('div', { class: 'empty-sub' }, sub) : null));
}
// Заглушка, вставленная в уже показанный экран (список загрузился пустым, ошибка), проявляется мягко и чуть
// поднимается — вставала рывком (текст сразу, привидение выскакивало из пустоты). Экран ещё въезжает или вкладка
// проявляется — едет вместе с ними (своей анимации нет, одна анимация на переход)
function softAppear(el) {
  queueMicrotask(() => requestAnimationFrame(() => {
    const scr = el.isConnected && el.closest('.screen');
    if (!scr) return;
    // что-то над ней уже проявляется (въезд экрана, переключение вкладки) — едет вместе, без второй анимации
    for (let n = el.parentElement; n && n !== scr.parentElement; n = n.parentElement) if (n.getAnimations().some((a) => !(a instanceof CSSTransition) && a.playState === 'running' && a.effect?.getTiming().iterations !== Infinity)) return;
    if (joinEnter(el)) return;
    nudge(el, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], 420);
  }));
  return el;
}

// Въезд экрана — одна анимация (router.js render): двигается и проявляется контент под шапкой, шапка — на месте.
// Web Animations по уже вставленным блокам — однократно (CSS-класс цеплялся и к блокам, вставленным позже:
// контент, пришедший во время въезда, «въезжал» второй раз). enterScreen запоминает анимацию на экране, а
// joinEnter — блоку, сменившему скелетон: пока въезд идёт, блок подхватывает его с того же места (одно движение,
// скелетон незаметно становится контентом); въезд кончился — блок встаёт сразу, без своей анимации
const ENTER = {
  forward: [{ opacity: 0.2, transform: 'translate3d(24px, 0, 0) scale(.992)' }, { opacity: 1, transform: 'none' }],
  back: [{ opacity: 0.25, transform: 'translate3d(-20px, 0, 0)' }, { opacity: 1, transform: 'none' }],
  fade: [{ opacity: 0, transform: 'translate3d(0, 8px, 0) scale(.995)' }, { opacity: 1, transform: 'none' }],
};
export function enterScreen(screen, direction) {
  // анимации отключены или окно не видно (свёрнуто, скрытое окно тестов): анимировать некому
  if (animationsOff() || document.visibilityState !== 'visible') { screen.__enter = null; return; }
  const frames = ENTER[direction] || ENTER.fade;
  const timing = {
    duration: direction === 'fade' ? 230 : direction === 'back' ? 240 : 270,
    easing: 'cubic-bezier(.22, 1, .36, 1)',
    id: `screen-${direction}`,
  };
  const anims = enterParts(screen.firstElementChild).map((el) => stopLate(el.animate(frames, timing), timing.duration));
  screen.__enter = { frames, timing, start: performance.now(), anims };
}
// что двигает въезд: всё под шапкой, кроме самой шапки и прилипающей к ней полосы вкладок (.tabbar — часть шапки:
// въезжая из полупрозрачного, она мигала, «Профиль → Комментарии», «Списки просмотра») — у вкладок едет содержимое
// прилипает сверху — часть шапки: шапка, полоса вкладок, чипы над списком серий
const STICKY_HEAD = '.appbar, .tabbar:not(.static), .wchips';
function enterParts(node) {
  if (!node || node.matches(STICKY_HEAD)) return [];
  const bar = node.querySelector(':scope > .appbar, :scope > .tabbar:not(.static), :scope > .wchips, :scope > * > .wchips');
  if (!bar) return [node];
  // чипы серий — и глубже: в скелетоне экрана серий они внутри заготовки (.sk-root > .container > .wchips) — без
  // этого при медленной загрузке серий чипы въезжали и проявлялись вместе с содержимым (шапка мигала)
  return [...node.children].flatMap((el) => (el.matches(STICKY_HEAD) ? []
    : el.querySelector(':scope > .tabbar:not(.static), :scope > .wchips, :scope > * > .wchips') ? enterParts(el) : [el]));
}
// страховка: окно не рисует кадры (скрыто, свёрнуто посреди въезда) — анимация стоит в первом кадре со сдвигом и
// полупрозрачностью; таймер идёт и без кадров — по нему въезд снимается, контент встаёт на место
function stopLate(a, ms) { setTimeout(() => a.cancel(), ms + 200); return a; }
// joinEnter(узел) → true, если подхватил идущий въезд
export function joinEnter(node) {
  const scr = node?.closest?.('.screen'); const en = scr && scr.__enter;
  if (!en || !node.animate) return false;
  const elapsed = performance.now() - en.start;
  if (elapsed >= en.timing.duration) return false;
  // начало — то же, что у въезда (startTime ведущей анимации): currentTime у новой анимации фиксируется только к
  // следующему кадру, и подхвативший блок отставал от остальных на 1–3 кадра (дёргался назад)
  const lead = en.anims.find((a) => a.startTime !== null && a.playState !== 'idle');
  enterParts(node).forEach((el) => {
    if (el.getAnimations().some((a) => a.id === en.timing.id && a.playState === 'running')) return; // уже въезжает
    const a = el.animate(en.frames, en.timing);
    if (lead) a.startTime = lead.startTime; else a.currentTime = elapsed;
    en.anims.push(stopLate(a, en.timing.duration - elapsed));
  });
  return true;
}

// Контент сменил видимый скелетон: проявляется из полупрозрачного (а не подменяет его рывком — это и читалось
// как мелькание). Web Animations — разово, при возврате на экран не повторяется
// Шапка (.appbar) не проявляется: она и так была видна над скелетоном — её мигание читалось как блик
export function swapIn(node) {
  if (!node?.animate || animationsOff()) return node;
  const fade = (el) => el.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.22,1,.36,1)' });
  if (node.matches?.('.appbar')) return node;
  if (node.querySelector?.(':scope > .appbar')) [...node.children].forEach((el) => { if (!el.matches('.appbar')) fade(el); });
  else fade(node);
  return node;
}

// Тихое обновление экрана свежими данными (профиль, коллекция): новое дерево сравнивается с показанным, правятся
// только изменившиеся тексты и атрибуты; где поменялась структура — заменяется только этот узел. Узлы со своим
// состоянием не трогаются: Lottie (.lt), подгружаемые списки (.paged — обновляются сами), [data-keep]. Класс
// .appeared сохраняется (иначе анимация появления проиграла бы заново). Обработчики остаются прежние — экран
// должен собирать новое дерево из того же объекта данных (Object.assign свежих полей), а не из нового.
// Изменения — плавные: число перекатывается, текст проявляется, полоса доезжает до новой ширины, новый узел
// проявляется (а не выскакивает)
const numOf = (s) => { const d = String(s).replace(/[^0-9.,-]/g, '').replace(',', '.'); return d && !Number.isNaN(Number(d)) ? Number(d) : null; };
function smoothText(el, from, to) {
  if (!el) return;
  const a = numOf(from); const b = numOf(to);
  if (a != null && b != null && a !== b && getComputedStyle(el).display !== 'inline') {
    nudge(el, [{ transform: `translateY(${b > a ? 0.5 : -0.5}em)`, opacity: 0 }, { transform: 'none', opacity: 1 }], 280);
  } else nudge(el, [{ opacity: 0.25 }, { opacity: 1 }], 300);
}
export function morph(a, b) {
  // пункты списка с ключом (data-key — id): другой пункт на этом месте — не правим чужой, а заменяем
  const keyDiff = a.nodeType === 1 && b.nodeType === 1 && (a.dataset.key || b.dataset.key) && a.dataset.key !== b.dataset.key;
  if (keyDiff || a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) { a.replaceWith(b); if (b.nodeType === 1) swapIn(b); return; }
  if (a.nodeType === 3) { if (a.nodeValue !== b.nodeValue) { const was = a.nodeValue; a.nodeValue = b.nodeValue; smoothText(a.parentElement, was, b.nodeValue); } return; }
  if (a.nodeType !== 1 || a.matches('.lt, .paged, [data-keep]') || b.matches('[data-keep]')) return;
  const oldW = a.style.width;
  for (const { name, value } of [...b.attributes]) {
    const v = name === 'class' && a.classList.contains('appeared') && !b.classList.contains('appeared') ? `${value} appeared` : value;
    if (a.getAttribute(name) !== v) a.setAttribute(name, v);
  }
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  if (oldW && a.style.width && oldW !== a.style.width) nudge(a, [{ width: oldW }, { width: a.style.width }], 600);
  const ac = [...a.childNodes]; const bc = [...b.childNodes];
  // дети с ключами (список): сопоставляем по ключу — оставшиеся правятся на месте, новые проявляются, ушедшие убираются
  if (bc.length && bc.every((n) => n.nodeType === 1 && n.dataset.key) && ac.every((n) => n.nodeType !== 1 || n.dataset.key)) {
    const old = new Map(ac.filter((n) => n.nodeType === 1).map((n) => [n.dataset.key, n]));
    const out = bc.map((n) => { const o = old.get(n.dataset.key); if (o) { old.delete(n.dataset.key); morph(o, n); return o; } swapIn(n); return n; });
    a.replaceChildren(...out);
    return;
  }
  if (ac.length !== bc.length) { a.replaceChildren(...bc); swapIn(a); return; }
  ac.forEach((n, i) => morph(n, bc[i]));
}

// Подменённый тихим обновлением контент показываем сразу, без анимации появления (.appeared в app.css)
const APPEAR_SEL = '.release-row, .release-card, .comment, .article, .ep-row, .type-row';
export function markAppeared(node) {
  if (!node || node.nodeType !== 1) return node;
  if (node.matches(APPEAR_SEL)) {
    node.classList.add('appeared');
    return node;
  }
  const list = node.querySelectorAll(APPEAR_SEL);
  for (let i = 0; i < list.length; i++) list[i].classList.add('appeared');
  return node;
}

// --- Бесконечный список (ответ: {code, content, total_count, total_page_count, current_page}) ---
// ключ пункта списка (id) — для плавного тихого обновления (morph сопоставляет пункты по нему)
const keyed = (node, it) => { if (node?.nodeType === 1 && it && it.id != null && !node.dataset.key) node.dataset.key = String(it.id); return node; };
// remember — ключ памяти первой страницы (api.js remembered): повторный заход — сразу из памяти, свежая — фоном
export function pagedList({ load: loadPage, render, container, empty, startPage = 0, grid = false, onFirst, pageSize = 25, skeleton: skKind, remember = null }) {
  const load = remember ? (pg) => (pg === startPage ? remembered(remember, () => loadPage(pg), () => host.refresh()) : loadPage(pg)) : loadPage;
  const list = container || h('div', { class: grid ? 'grid' : 'list' });
  const sentinel = h('div', { class: 'sentinel' });
  let page = startPage; let loading = false; let ended = false; let count = 0;
  let gen = 0; // поколение загрузки: ответы, пришедшие после reload/refresh, отбрасываются
  let disposed = false;
  const host = h('div', { class: 'paged' }, list, sentinel);
  const isEnd = (r, items) => (typeof r.hasMore === 'boolean' ? !r.hasMore : items.length < (pageSize || 25));
  async function next() {
    if (disposed || loading || ended) return;
    loading = true;
    const my = gen;
    // первая страница — скелетон в раскладке списка, следующие — спиннер внизу
    if (count === 0 && skKind !== false) {
      list.style.display = 'none';
      sentinel.replaceChildren(skeleton(skKind || (grid ? 'cards' : 'rows')));
    } else sentinel.replaceChildren(spinner());
    try {
      const r = await load(page);
      if (my !== gen || disposed) return;
      const instant = await skeletonSettled(sentinel);
      if (my !== gen || disposed) return;
      const items = Array.isArray(r) ? r : (r.content || []);
      if (my !== gen || disposed) return;
      if (page === startPage && onFirst) onFirst(r);
      list.style.display = '';
      // первая страница во время въезда экрана — подхватывает въезд, строки без своего проявления (одна анимация)
      const joined = page === startPage && joinEnter(list);
      // список ещё не на экране (соседняя вкладка, построенная заранее, tabs) — строки без своего проявления: иначе
      // все разом начинали его в момент свайпа к вкладке, и кадры подвисали
      const offscreen = !host.isConnected;
      const skipAnim = instant || joined || offscreen;
      const frag = document.createDocumentFragment();
      for (const it of items) { const node = keyed(render(it, count++), it); if (node) frag.append(skipAnim ? markAppeared(node) : node); }
      list.append(frag);
      page += 1;
      // Следующая страница есть, только если пришло >= 25 элементов
      if (isEnd(r, items)) ended = true;
      sentinel.replaceChildren();
      if (ended && count === 0 && empty) sentinel.replaceChildren(empty());
    } catch (e) {
      if (my !== gen || disposed) return;
      list.style.display = '';
      sentinel.replaceChildren(errorView(e, () => { loading = false; next(); }));
      loading = false;
      return;
    }
    loading = false;
    if (!ended && !disposed) requestAnimationFrame(() => { if (!ended && !loading && !disposed && my === gen && isVisible(sentinel)) next(); });
  }
  const io = new IntersectionObserver((entries) => { if (!disposed && entries.some((e) => e.isIntersecting)) next(); }, { rootMargin: (LOW_END || animationsOff()) ? '500px' : '1000px' });
  io.observe(sentinel);
  // первую страницу грузим сразу, не дожидаясь появления списка на странице: экран может дождаться
  // данных до показа (router.js) и появиться уже с контентом. Микрозадача — после кода, создавшего список.
  queueMicrotask(() => { if (!disposed) next(); });
  host.reload = () => { if (disposed) return; gen += 1; list.replaceChildren(); page = startPage; ended = false; count = 0; loading = false; next(); };
  // Тихое обновление (возврат на экран): заново запрашивает уже загруженные страницы и подменяет
  // содержимое разом — без скелетона и без скачка прокрутки. При ошибке остаётся прежний вид.
  host.refresh = async () => {
    if (disposed) return;
    const my = ++gen;
    loading = true;
    const pages = Math.max(1, page - startPage);
    try {
      const rs = await Promise.all(Array.from({ length: pages }, (_, i) => loadPage(startPage + i)));
      if (my !== gen || disposed) return;
      const nodes = []; let n = 0; let loaded = 0; let end = false;
      for (const r of rs) {
        const items = Array.isArray(r) ? r : (r.content || []);
        if (loaded === 0 && onFirst) onFirst(r);
        for (const it of items) { const node = keyed(render(it, n++), it); if (node) nodes.push(markAppeared(node)); }
        loaded += 1;
        if (isEnd(r, items)) { end = true; break; }
      }
      // плавно: оставшиеся пункты правятся на месте, новые проявляются (morph по ключам)
      if (list.children.length && nodes.length) morph(list, h(list.tagName.toLowerCase(), { class: list.className }, nodes)); else list.replaceChildren(...nodes);
      list.style.display = '';
      count = n; page = startPage + loaded; ended = end;
      sentinel.replaceChildren();
      if (ended && count === 0 && empty) sentinel.replaceChildren(empty());
    } catch {
      if (my !== gen || disposed) return;
    }
    loading = false;
    if (!ended && !disposed) requestAnimationFrame(() => { if (!ended && !loading && !disposed && my === gen && isVisible(sentinel)) next(); });
  };
  host.dispose = () => { disposed = true; gen += 1; io.disconnect(); };
  return host;
}

function isVisible(el) {
  const r = el.getBoundingClientRect();
  return r.top < window.innerHeight + 1000 && r.bottom > -1000 && el.isConnected;
}

// --- Вкладки ---
export function tabs(defs, { initial = 0, onChange, scrollable = true, cache: useCache = true } = {}) {
  // defs: [{title, render: () => Node}]; cache:false — вкладка перерисовывается при каждом выборе (свежие данные)
  const bar = h('div', { class: `tabbar ${scrollable ? 'scrollable' : ''}`, role: 'tablist' });
  const body = h('div', { class: 'tabbody' });
  const cache = new Map();
  let current = -1;
  const tabEls = () => [...bar.querySelectorAll('.tab')]; // в полосе могут быть и другие элементы (иконки)
  // Полоска под выбранной вкладкой — одна на всю полосу и переезжает к новой вкладке (а не перепрыгивает).
  // Первый раз (и при смене размеров) встаёт на место без перехода
  const ink = h('span', { class: 'tab-ink', 'aria-hidden': 'true' });
  bar.classList.add('has-ink');
  const placeInk = (animate) => {
    if (!bar.isConnected) return;
    const t = tabEls()[current];
    if (!t) { ink.style.opacity = '0'; return; }
    const box = localBox(t, bar);
    if (box.w < 1) return;
    ink.classList.toggle('ready', !!animate && ink.dataset.placed === '1');
    ink.style.width = `${box.w.toFixed(2)}px`;
    ink.style.transform = `translate3d(${box.x.toFixed(2)}px, 0, 0)`;
    ink.style.opacity = '1';
    ink.dataset.placed = '1';
  };
  // Выбранная вкладка — по центру полосы: соседние видны с обеих сторон, и понятно, что вкладок больше (у края
  // «Последнее» выглядело последней). Не scrollIntoView: полоса липкая, и он прокручивал ещё и сам экран
  const centerTab = (smooth) => {
    if (!bar.isConnected) return;
    const t = tabEls()[current];
    if (!t || bar.scrollWidth <= bar.clientWidth + 1) return;
    const box = localBox(t, bar);
    if (box.w < 1) return;
    scrollToX(bar, box.x - (box.innerW - box.w) / 2, smooth);
  };
  if (scrollable) {
    bar.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && bar.scrollWidth > bar.clientWidth + 1) {
        bar.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
  }
  let disposed = false;
  let syncRaf = 0;
  const runSync = () => {
    syncRaf = 0;
    if (disposed || !bar.isConnected) return;
    placeInk(false);
    centerTab(false);
  };
  const resyncInk = () => {
    if (disposed || !bar.isConnected || syncRaf) return;
    syncRaf = requestAnimationFrame(runSync);
  };
  const ro = new ResizeObserver(resyncInk);
  const observeTabs = () => {
    ro.observe(bar);
    tabEls().forEach((el) => ro.observe(el));
  };
  const mo = new MutationObserver(() => {
    if (disposed) return;
    observeTabs();
    resyncInk();
  });
  const onScreenShown = () => {
    if (disposed || !bar.isConnected) return;
    resyncInk();
  };
  window.addEventListener('viewport-orientation-changed', resyncInk);
  window.addEventListener('uiscale-changed', resyncInk);
  window.addEventListener('layout-changed', resyncInk);
  window.addEventListener('nav-scale-changed', resyncInk);
  window.addEventListener('fonts-loaded', resyncInk);
  window.addEventListener('screen-shown', onScreenShown);
  // Прокрутка экрана — своя у каждой вкладки (как списки во вкладках Anixart): ушли со списка «Аниме» с середины —
  // вернулись туда же, сразу, без анимации прокрутки (и шапка не возвращается: hidebar.js пропускает прыжок, __jump).
  // Пока шапка экрана видна (прокрутили не дальше начала вкладок) — прокрутка общая, как была; новая вкладка —
  // с начала списка, под прилипшей полосой
  const scroller = () => body.closest('#viewport');
  const savedY = new Map();
  const startY = (sc) => {
    const st = getComputedStyle(bar);
    if (st.position !== 'sticky') return null;
    const z = cssZoom(bar);
    const scr = sc.getBoundingClientRect();
    const scs = getComputedStyle(sc);
    const ry = scrollRatioY(sc, scr, parseFloat(scs.borderTopWidth) || 0, parseFloat(scs.borderBottomWidth) || 0, z);
    const barH = bar.getBoundingClientRect().height / z;
    const deltaCss = (body.getBoundingClientRect().top - scr.top) / z - barH - (parseFloat(st.top) || 0);
    return sc.scrollTop + deltaCss * ry;
  };
  const targetY = (i) => {
    const sc = scroller(); const a = sc && startY(sc);
    if (a == null) return null;
    return sc.scrollTop <= a ? sc.scrollTop : Math.max(a, savedY.get(i) ?? a);
  };
  // Вкладка, построенная для свайпа (видна рядом, пока тянут), — та же и после свайпа: у вкладок без кеша второе
  // построение — второй запрос и скелетон поверх уже показанного списка. Свежая — построена не раньше 10 с назад
  const builtAt = new Map();
  const build = (i, reuse) => {
    if (!cache.has(i) || (!useCache && !(reuse && Date.now() - (builtAt.get(i) ?? 0) < 10000))) { cache.set(i, defs[i].render()); builtAt.set(i, Date.now()); }
    return cache.get(i);
  };
  // swiped — вкладку сменили свайпом: содержимое въезжает сбоку само (swipePages), без проявления
  function select(i, { swiped = false } = {}) {
    if (i === current) return;
    const first = current === -1;
    const sc = scroller();
    const y = first ? null : targetY(i);
    if (!first && sc) savedY.set(current, sc.scrollTop);
    current = i;
    tabEls().forEach((b, j) => {
      b.classList.toggle('active', j === i);
      b.setAttribute('aria-selected', j === i ? 'true' : 'false');
    });
    placeInk(!first);
    body.replaceChildren(build(i, swiped));
    if (y != null && Math.abs(sc.scrollTop - y) > 0.5) { sc.__jump = true; sc.scrollTop = y; }
    // переключили вкладку — содержимое проявляется (разово); при первом показе экрана — нет: там уже идёт въезд
    // экрана, и своё проявление с нуля поверх него давало блик (экран «Списки просмотра»)
    if (!first && !swiped) nudge(cache.get(i), [{ opacity: 0, transform: 'translate3d(0, 6px, 0)' }, { opacity: 1, transform: 'none' }], 220);
    centerTab(!first);
    onChange && onChange(i);
    // Соседние вкладки строятся заранее в свободное время (как ViewPager) — переключение и свайп мгновенны;
    // на слабом железе и в режиме экономии не тратим лишние запросы и DOM-узлы на скрытые вкладки
    if (useCache && !LOW_END && !animationsOff()) (window.requestIdleCallback || setTimeout)(() => { for (const j of [i + 1, i - 1]) if (current === i && j >= 0 && j < defs.length) build(j); }, { timeout: 1200 });
  }
  defs.forEach((d, i) => bar.append(h('button', { type: 'button', class: 'tab', role: 'tab', 'aria-selected': 'false', onclick: () => select(i) }, d.title)));
  bar.append(ink);
  observeTabs();
  mo.observe(bar, { childList: true, characterData: true, subtree: true });
  const root = h('div', { class: 'tabs' }, bar, body);
  if (touch && defs.length > 1) {
    swipePages(body, {
      count: () => defs.length, current: () => current, page: () => cache.get(current), ink, tabEls,
      peek: (i) => build(i, true),
      // соседняя, пока тянут, — уже на своей прокрутке (targetY): после свайпа список не перескакивает
      offset: (i) => { const y = targetY(i); return y == null ? 0 : scroller().scrollTop - y; },
      select: (i) => select(i, { swiped: true }),
    });
  }
  const disposeNode = (n) => {
    if (!n) return;
    n.dispose?.();
    n.querySelectorAll?.('.paged').forEach((p) => p.dispose?.());
  };
  root.select = select;
  root.current = () => current;
  root.resync = () => { placeInk(false); centerTab(false); };
  root.refresh = (i = current) => {
    disposeNode(cache.get(i));
    cache.delete(i);
    if (i === current) {
      const c = current;
      current = -1;
      select(c);
    }
  };
  root.clearCache = () => {
    cache.forEach((n) => disposeNode(n));
    cache.clear();
    const c = current;
    current = -1;
    select(Math.max(0, c));
  };
  root.dispose = () => {
    disposed = true;
    if (syncRaf) { cancelAnimationFrame(syncRaf); syncRaf = 0; }
    ro.disconnect();
    mo.disconnect();
    window.removeEventListener('viewport-orientation-changed', resyncInk);
    window.removeEventListener('uiscale-changed', resyncInk);
    window.removeEventListener('layout-changed', resyncInk);
    window.removeEventListener('nav-scale-changed', resyncInk);
    window.removeEventListener('fonts-loaded', resyncInk);
    window.removeEventListener('screen-shown', onScreenShown);
    cache.forEach((n) => disposeNode(n));
    cache.clear();
  };
  const initIdx = Math.max(0, Math.min(defs.length - 1, Number(initial) || 0));
  select(initIdx);
  // Дожидаемся монтирования в DOM — ставим полоску-индикатор и центрируем активную вкладку без скачка
  requestAnimationFrame(() => {
    if (!disposed && bar.isConnected) {
      placeInk(false);
      centerTab(false);
    }
  });
  return root;
}

// Палец: свайп влево-вправо по содержимому вкладки — соседняя вкладка, как в мобильном приложении (вкладки tabs(),
// разделы настроек). Текущая вкладка, соседняя (вплотную рядом, peek(i) строит её заранее) и полоска под вкладкой
// (ink, если есть) идут за пальцем; отпустили дальше четверти ширины или смахнули быстро — соседняя доезжает на место,
// иначе всё возвращается. У крайней вкладки — упругий отказ. Жест не забираем у того, что листают по горизонтали
// само (карусели, ползунки), и у вложенных вкладок (их .swipe-pages ближе к пальцу). select(i) меняет вкладку без
// своей анимации проявления.
// Жест — по всему экрану ниже полосы вкладок, а не только по содержимому: раздел настроек или короткий список ниже
// себя пуст, и свайп по пустому месту (на телефоне — полэкрана) иначе не делал ничего
const OWN_SWIPE = 'input, textarea, select, [contenteditable], .sortable, .player-overlay, .iv, .quick-strip, .quick-continue';
const NOT_PAGES = '.appbar, .tabbar, .settings-nav, #bottomnav, .backdrop, .player-overlay, .update-dialog, .quick-strip, .quick-continue';
function ownsSwipe(target) {
  for (let el = target; el && el !== document.documentElement; el = el.parentElement) {
    if (el.matches(OWN_SWIPE)) return true;
    // Быстрый пропуск вертикальных контейнеров — они не листаются по горизонтали, избегаем getComputedStyle на каждом touchstart
    const cl = el.classList;
    if (el === document.body || el.id === 'viewport' || cl.contains('screen') || cl.contains('settings')
      || cl.contains('settings-in') || cl.contains('settings-body') || cl.contains('menu-list') || cl.contains('swipe-pages')) continue;
    if (el.scrollWidth > el.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}
// чьи вкладки листает палец: ближайшие вокруг (вложенные — свои), иначе вкладки экрана, если палец ниже их начала
function swipeTarget(target, y) {
  if (!(target instanceof Element) || target.closest(NOT_PAGES) || ownsSwipe(target)) return null;
  const own = target.closest('.swipe-pages');
  if (own) return own;
  const screen = target.closest('.screen');
  if (!screen) return null;
  const pages = [...screen.querySelectorAll('.swipe-pages')].filter((p) => p.getClientRects().length && !p.parentElement.closest('.swipe-pages'));
  const p = pages[pages.length - 1];
  return p && y >= p.getBoundingClientRect().top ? p : null;
}
let swipeRouted = false;
function routeSwipes() {
  if (swipeRouted) return;
  swipeRouted = true;
  let active = null;
  let moveAttached = false;
  const detachMove = () => {
    if (!moveAttached) return;
    moveAttached = false;
    document.removeEventListener('touchmove', onMove, { passive: false });
  };
  // Не держим постоянный non-passive touchmove на document: на Android WebView он блокирует прокрутку на потоке компоновщика.
  // Подключаем только на время распознавания касания в .swipe-pages и мгновенно снимаем, как только жест признан вертикальным скроллом.
  const onMove = (e) => {
    if (!active) { detachMove(); return; }
    if (active.swipe.move(e) === false) { active = null; detachMove(); }
  };
  document.addEventListener('touchstart', (e) => {
    active = null;
    detachMove();
    if (e.touches.length !== 1) return;
    const p = swipeTarget(e.target, e.touches[0].clientY);
    if (p?.swipe) {
      p.swipe.start(e);
      active = p;
      moveAttached = true;
      document.addEventListener('touchmove', onMove, { passive: false });
    }
  }, { passive: true });
  document.addEventListener('touchend', () => { active?.swipe.end(); active = null; detachMove(); }, { passive: true });
  document.addEventListener('touchcancel', () => { active?.swipe.cancel(); active = null; detachMove(); }, { passive: true });
}
// offset(i) — на сколько px ниже начала .tabbody показать соседнюю i, пока тянут (у вкладок своя прокрутка экрана)
export function swipePages(body, { count, current, page, peek, select, offset = () => 0, ink = null, tabEls = () => [] }) {
  body.classList.add('swipe-pages');
  routeSwipes();
  let g = null;
  const calm = () => animationsOff();
  const EASE = { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' };
  // вкладка вне потока, поверх .tabbody (высоту задаёт та, что в потоке)
  const aside = (el) => Object.assign(el.style, { position: 'absolute', inset: '0 auto auto 0', width: '100%', pointerEvents: 'none' });
  const reset = (el) => { if (el) Object.assign(el.style, { transform: '', position: '', inset: '', width: '', pointerEvents: '' }); };
  const shift = (el, x) => { if (el) el.style.transform = `translateX(${x}px)`; };
  const inkAt = (i) => {
    const t = tabEls()[i];
    const host = ink?.offsetParent || ink?.parentElement;
    if (!t || !ink || !host) return;
    const box = localBox(t, host);
    if (box.w < 1) return;
    ink.style.width = `${box.w.toFixed(2)}px`;
    ink.style.transform = `translate3d(${box.x.toFixed(2)}px, 0, 0)`;
    ink.style.opacity = '1';
  };
  // полоска между вкладкой i и соседней j: p — доля пути (0…1), с кэшем геометрии на время жеста (без reflow в touchmove)
  const inkBetween = (s, i, j, p) => {
    if (!ink) return;
    let ba = s?.inkBoxes?.[i];
    let bb = s?.inkBoxes?.[j];
    if (!ba || !bb) {
      const a = tabEls()[i]; const b = tabEls()[j];
      const host = ink.offsetParent || ink.parentElement;
      if (!a || !b || !host) return;
      ba = localBox(a, host);
      bb = localBox(b, host);
    }
    if (ba.w < 1 || bb.w < 1) return;
    ink.classList.remove('ready');
    ink.style.width = `${(ba.w + (bb.w - ba.w) * p).toFixed(2)}px`;
    ink.style.transform = `translate3d(${(ba.x + (bb.x - ba.x) * p).toFixed(2)}px, 0, 0)`;
    ink.style.opacity = '1';
  };
  // соседняя вкладка i рядом с текущей (null — убрать: палец повернул в другую сторону или к краю)
  const showPeek = (s, i) => {
    if (s.peekI === i) return;
    if (s.peek) { s.peek.remove(); reset(s.peek); }
    s.peekI = i; s.peek = i == null ? null : peek(i);
    if (s.peek && s.peek !== s.el) { aside(s.peek); s.peek.style.top = `${offset(i)}px`; body.append(s.peek); } else s.peek = null;
  };
  const start = (e) => {
    const p = e.touches[0];
    g = { x: p.clientX, y: p.clientY, dx: 0, axis: null, lastX: p.clientX, lastT: e.timeStamp, v: 0, peek: null, peekI: null, inkBoxes: null };
  };
  const move = (e) => {
    if (!g) return false;
    if (e.touches.length !== 1) { cancel(); return false; }
    const p = e.touches[0];
    const dx = p.clientX - g.x; const dy = p.clientY - g.y;
    if (!g.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return true;
      // скорее вертикально или страница уже листается — это прокрутка, не свайп
      if (Math.abs(dx) < Math.abs(dy) * 1.2 || !e.cancelable) { g = null; return false; }
      g.axis = 'x'; g.el = page(); g.from = current(); g.w = body.clientWidth || 1;
      const host = ink?.offsetParent || ink?.parentElement;
      if (ink && host) {
        const els = tabEls();
        g.inkBoxes = els.map((el) => (el ? localBox(el, host) : null));
      }
      body.classList.add('swiping');
    }
    e.preventDefault();
    const dir = dx < 0 ? 1 : -1; const to = g.from + dir;
    const edge = to < 0 || to >= count();
    g.dx = edge ? dx / 4 : dx;
    const dt = Math.max(1, e.timeStamp - g.lastT);
    g.v = 0.7 * ((p.clientX - g.lastX) / dt) + 0.3 * g.v; g.lastX = p.clientX; g.lastT = e.timeStamp;
    showPeek(g, edge ? null : to);
    shift(g.el, g.dx); shift(g.peek, g.dx + dir * g.w);
    if (!edge) inkBetween(g, g.from, to, Math.min(1, Math.abs(dx) / g.w));
  };
  // не дотянули — всё на место, соседняя уезжает обратно за край
  const cancel = () => {
    const s = g; g = null;
    if (!s?.axis) return;
    const dir = s.dx < 0 ? 1 : -1;
    const anims = calm() ? [] : [
      s.el?.animate([{ transform: `translateX(${s.dx}px)` }, { transform: 'none' }], EASE),
      s.peek?.animate([{ transform: `translateX(${s.dx + dir * s.w}px)` }, { transform: `translateX(${dir * s.w}px)` }], EASE),
    ].filter(Boolean);
    reset(s.el);
    if (s.peek) shift(s.peek, dir * s.w);
    ink?.classList.add('ready'); inkAt(s.from);
    Promise.all(anims.map((a) => a.finished.catch(() => {}))).then(() => {
      if (s.peek && page() !== s.peek) { s.peek.remove(); reset(s.peek); }
      if (!g) body.classList.remove('swiping');
    });
  };
  const end = () => {
    if (!g?.axis) { g = null; return; }
    const dir = g.dx < 0 ? 1 : -1; const to = g.from + dir;
    const far = Math.abs(g.dx) > g.w * 0.25 || (Math.abs(g.v) > 0.45 && Math.sign(g.v) === -dir && Math.abs(g.dx) > 24);
    if (to < 0 || to >= count() || !far) { cancel(); return; }
    const s = g; g = null;
    const old = s.el;
    const sc = body.closest('#viewport'); const y0 = sc?.scrollTop ?? 0;
    select(to); // новая вкладка — в потоке (та же, что была рядом, или свежая, если вкладка перерисовывается при выборе)
    const next = page();
    if (s.peek && s.peek !== next) { s.peek.remove(); reset(s.peek); }
    reset(next);
    if (calm() || !old || !next || old === next) { reset(old); body.classList.remove('swiping'); return; }
    // уходящая — рядом, пока новая доезжает; экран прокрутился к месту новой (select) — уходящая остаётся где была
    aside(old); old.style.top = `${(sc?.scrollTop ?? 0) - y0}px`; body.append(old);
    const out = old.animate([{ transform: `translateX(${s.dx}px)` }, { transform: `translateX(${-dir * s.w}px)` }], EASE);
    next.animate([{ transform: `translateX(${s.dx + dir * s.w}px)` }, { transform: 'none' }], EASE);
    out.finished.catch(() => {}).then(() => {
      if (page() !== old) old.remove();
      reset(old);
      if (!g) body.classList.remove('swiping');
    });
  };
  body.swipe = { start, move, end, cancel };
}

// --- Форматирование ---
export function plural(n, one, few, many) {
  const a = Math.abs(n) % 100; const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
export function formatDate(sec, withTime = false) {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  const now = new Date();
  let s = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  if (d.getFullYear() !== now.getFullYear()) s += ` ${d.getFullYear()}`;
  if (withTime) s += ` в ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return s;
}

export function timeAgo(sec) {
  if (!sec) return '';
  const diff = Math.floor(Date.now() / 1000) - sec;
  if (diff < 60) return 'только что';
  if (diff < 3600) { const m = Math.floor(diff / 60); return `${m} ${plural(m, 'минуту', 'минуты', 'минут')} назад`; }
  if (diff < 86400) { const hh = Math.floor(diff / 3600); return `${hh} ${plural(hh, 'час', 'часа', 'часов')} назад`; }
  if (diff < 86400 * 2) return 'вчера';
  return formatDate(sec, true);
}

export function num(n) {
  if (n == null) return '0';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace('.0', '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace('.0', '')}K`;
  return String(n);
}

const seenImages = new Set(); // уже показанные адреса: при перерисовке экрана не проявляем их заново
const SEEN_IMG_MAX = 1200;
function rememberSeenImage(src) {
  if (!src || seenImages.has(src)) return;
  if (seenImages.size >= SEEN_IMG_MAX) seenImages.delete(seenImages.values().next().value);
  seenImages.add(src);
}
export const TRANSPARENT_PX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

export function noImgFallback(e) {
  const el = e?.currentTarget;
  if (!el) return;
  el.alt = '';
  el.src = TRANSPARENT_PX;
  el.classList.add('noimg', 'loaded');
  el.parentElement?.classList.add('is-noimg');
}

export function img(src, cls = '', alt = '', opts = null) {
  const eager = !!(opts && opts.eager);
  const label = alt ? String(alt) : '';
  const el = h('img', {
    class: `${cls} fade`.trim(),
    alt: '',
    'aria-label': label || null,
    loading: eager ? 'eager' : 'lazy',
    decoding: 'async',
    fetchpriority: eager ? 'high' : null,
    referrerpolicy: 'no-referrer',
  });
  const known = !!(src && seenImages.has(src));
  if (known) el.classList.add('loaded');
  if (src) {
    el.src = src;
  } else {
    el.src = TRANSPARENT_PX;
    el.classList.add('noimg', 'loaded');
  }
  if (el.complete && el.naturalWidth && src) {
    el.classList.add('loaded');
    rememberSeenImage(src);
  } else if (src) {
    el.addEventListener('load', () => {
      if (el.classList.contains('noimg')) return;
      el.classList.add('loaded');
      el.parentElement?.classList.remove('is-noimg');
      rememberSeenImage(el.currentSrc || el.src || src);
    });
  }
  let triedMirror = false;
  const markBroken = () => {
    el.alt = '';
    el.src = TRANSPARENT_PX;
    el.classList.add('noimg', 'loaded');
    el.parentElement?.classList.add('is-noimg');
  };
  if (src) {
    el.addEventListener('error', () => {
      if (!triedMirror) {
        triedMirror = true;
        const m = toMirror(src);
        if (m && m !== src && m !== el.src && /^https?:\/\//i.test(m)) {
          el.src = m;
          return;
        }
      }
      markBroken();
    });
  }
  return el;
}
