// Пространственная навигация с пульта (D-pad) и кинотеатральная адаптация под Android TV.
// Работает автоматически в режиме Android TV (настройка «Авто» на ТВ-устройствах или «Вкл»),
// поддерживает память фокуса рельс↔контент, автофокус на пропуске опенинга, ускоренную перемотку
// при удержании стрелок, быстрое меню серий/озвучки и компактную строку подсказок пульта.
import { isTvModeActive } from './layout.js';
import { getSeekStep } from './hotkeys.js';
import { markHardwareKeyboard } from './platform.js';
import { prefs } from './store.js';

const FOCUSABLE = [
  'button:not(:disabled)',
  'a[href]',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
  '[data-tv-focusable]',
  '.nav-item',
  '.tab',
  '.settings-tab',
  '.menu-item:not(.off)',
  '.sheet-item:not(:disabled)',
  '.release-card',
  '.release-row',
  '.ep-row',
  '.type-row',
  '.collection-card',
  '.banner',
  '.tile',
  '.stat.clickable',
  '.searchbar',
  '.chip',
  '.wchip',
  '.p-chip:not(:disabled)',
  '.p-ep',
  '.pm-row:not(:disabled)',
  '.pm-head',
  '.pop-item:not(:disabled)',
  '.skip-go',
  '.skip-watch',
  '.op-btn',
  '.ai-prov-btn',
].join(',');

let currentFocus = null;
let initialized = false;
let hintBar = null;
let lastHintKey = '';
const screenFocusMemory = new Map();
const railReturnMap = new Map();
const scopeRestoreStack = [];

// Ускоренная перемотка при удержании ← / → на пульте (×1 → ×2 → ×4 → ×8)
const holdSeek = { dir: null, startedAt: 0 };
function resetHoldSeek() {
  holdSeek.dir = null;
  holdSeek.startedAt = 0;
}
function seekMultiplier(dir, isRepeat) {
  const now = performance.now();
  if (!isRepeat || holdSeek.dir !== dir) {
    holdSeek.dir = dir;
    holdSeek.startedAt = now;
    return 1;
  }
  const held = now - holdSeek.startedAt;
  if (held > 2600) return 8;
  if (held > 1400) return 4;
  if (held > 550) return 2;
  return 1;
}

function isVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden || el.closest('[hidden], .closing, [inert]')) return false;
  const st = getComputedStyle(el);
  if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
  const r = el.getBoundingClientRect();
  return r.width > 4 && r.height > 4;
}

function activePlayer() {
  return document.querySelector('.player-overlay:not(.mini):not(.pip)');
}

// Верхний активный слой интерфейса (фокус-ловушка для диалогов, поповеров, меню плеера и плеера)
function activeScope() {
  const dlg = [...document.querySelectorAll('.backdrop:not(.closing)')].pop();
  if (dlg) return dlg;
  const pop = [...document.querySelectorAll('.popover:not(.closing)')].pop();
  if (pop) return pop;
  const pm = document.querySelector('.player-menu');
  if (pm && isVisible(pm)) return pm;
  const player = activePlayer();
  if (player) return player;
  return document.getElementById('app') || document.body;
}

function candidatesIn(scope) {
  return [...scope.querySelectorAll(FOCUSABLE)].filter((el) => {
    if (el.closest('.switch')) return false;
    // Не фокусируем внутреннюю кнопку, если уже фокусируется её родительская карточка (кроме явных кнопок действий)
    return isVisible(el);
  });
}

function clearFocusVisual() {
  if (currentFocus) currentFocus.classList.remove('tv-focus');
  currentFocus = null;
  updateHintBar();
}

function smoothScrollIntoView(el) {
  const behavior = document.documentElement.classList.contains('economy') ? 'auto' : 'smooth';
  const inHoriz = !!el.closest('.hscroll, .screens, .banners, .wchips, .tabbar.scrollable');
  const inViewport = !!el.closest('#viewport');
  const opts = {
    block: inViewport ? 'center' : 'nearest',
    inline: inHoriz ? 'center' : 'nearest',
    behavior,
  };
  try { el.scrollIntoView(opts); } catch {
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* ignore */ }
  }
}

export function focusElement(el, { scroll = true } = {}) {
  if (!el || !isVisible(el) || !isTvModeActive()) return false;
  if (currentFocus && currentFocus !== el) currentFocus.classList.remove('tv-focus');
  if (!el.hasAttribute('tabindex') && !/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
    el.setAttribute('tabindex', '-1');
  }
  currentFocus = el;
  el.classList.add('tv-focus');
  try { el.focus({ preventScroll: true }); } catch { /* ignore */ }
  if (scroll) smoothScrollIntoView(el);
  const scr = document.body.dataset.screen;
  if (scr && el.closest('#viewport')) {
    screenFocusMemory.set(scr, el);
    railReturnMap.set(scr, el);
  }
  updateHintBar();
  return true;
}

function findNext(from, dir, scope) {
  const list = candidatesIn(scope).filter((el) => el !== from);
  if (!list.length) return null;
  if (!from || !scope.contains(from) || !isVisible(from)) {
    return list.find((el) => el.classList.contains('cur') || el.classList.contains('on') || el.classList.contains('active')) || list[0];
  }

  // Плавная память рельса ↔ контента: из боковой панели → возвращает на последний элемент контента,
  // а с левого края контента ← переводит прямо на активный пункт рельса
  const rail = document.getElementById('rail');
  const scr = document.body.dataset.screen;
  if (scope.id === 'app' && rail && isVisible(rail)) {
    if (dir === 'ArrowRight' && rail.contains(from)) {
      const remembered = scr && railReturnMap.get(scr);
      if (remembered && scope.contains(remembered) && !rail.contains(remembered) && isVisible(remembered)) {
        return remembered;
      }
    }
  }

  const a = from.getBoundingClientRect();
  const acx = a.left + a.width / 2;
  const acy = a.top + a.height / 2;

  let best = null;
  let bestScore = Infinity;

  for (const el of list) {
    const b = el.getBoundingClientRect();
    const bcx = b.left + b.width / 2;
    const bcy = b.top + b.height / 2;
    const dx = bcx - acx;
    const dy = bcy - acy;

    let primary = 0;
    let ortho = 0;
    let overlap = false;

    if (dir === 'ArrowRight') {
      if (dx <= 4) continue;
      primary = Math.max(0, b.left - a.right) + dx * 0.25;
      ortho = Math.abs(dy);
      overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0;
    } else if (dir === 'ArrowLeft') {
      if (dx >= -4) continue;
      primary = Math.max(0, a.left - b.right) + Math.abs(dx) * 0.25;
      ortho = Math.abs(dy);
      overlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0;
    } else if (dir === 'ArrowDown') {
      if (dy <= 4) continue;
      primary = Math.max(0, b.top - a.bottom) + dy * 0.25;
      ortho = Math.abs(dx);
      overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0;
    } else if (dir === 'ArrowUp') {
      if (dy >= -4) continue;
      primary = Math.max(0, a.top - b.bottom) + Math.abs(dy) * 0.25;
      ortho = Math.abs(dx);
      overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0;
    } else {
      continue;
    }

    // Элементы в одной строке/колонке получают существенный приоритет
    const penalty = overlap ? ortho * 0.8 : ortho * 3.2 + 240;
    const score = primary + penalty;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }

  // Если нажали ← в контенте и кандидат ушёл в рельс — фокусируем именно активную вкладку рельса
  if (dir === 'ArrowLeft' && rail && best && rail.contains(best) && !rail.contains(from)) {
    if (scr && from.closest('#viewport')) railReturnMap.set(scr, from);
    const activeNav = rail.querySelector('.nav-item.active');
    if (activeNav && isVisible(activeNav)) return activeNav;
  }

  return best;
}

function isTextInput(el) {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') {
    const t = (el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'range', 'button', 'submit'].includes(t);
  }
  return !!el.isContentEditable;
}

// ---------- Компактная строка подсказок кнопок пульта (#tv-hints) ----------
function ensureHintBar() {
  if (hintBar && hintBar.isConnected) return hintBar;
  hintBar = document.createElement('div');
  hintBar.id = 'tv-hints';
  hintBar.setAttribute('aria-hidden', 'true');
  document.body.append(hintBar);
  return hintBar;
}

function renderHints(pairs) {
  const key = pairs.map(([k, l]) => `${k}:${l}`).join('|');
  if (key === lastHintKey) return;
  lastHintKey = key;
  const bar = ensureHintBar();
  bar.replaceChildren(...pairs.map(([k, label]) => {
    const item = document.createElement('span');
    item.className = 'tv-hint';
    const kbd = document.createElement('kbd');
    kbd.textContent = k;
    const txt = document.createElement('span');
    txt.textContent = label;
    item.append(kbd, txt);
    return item;
  }));
}

function updateHintBar() {
  if (!isTvModeActive() || prefs.get('TV_HINTS') === false) {
    if (hintBar) hintBar.hidden = true;
    return;
  }
  const bar = ensureHintBar();
  const dlg = document.querySelector('.backdrop:not(.closing)');
  const pop = document.querySelector('.popover:not(.closing)');
  const pm = document.querySelector('.player-menu');
  const player = activePlayer();

  // В режиме плеера без оверлеев при скрытой панели — не перекрываем видео, показываем только когда
  // активен пропуск опенинга или открыты элементы управления/меню
  if (player && !dlg && !pop && !(pm && isVisible(pm))) {
    const skipBtn = player.__tvSkipBtn?.();
    const isIdle = player.classList.contains('idle');
    if (isIdle && !skipBtn) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    bar.classList.add('in-player');
    if (skipBtn && currentFocus === skipBtn) {
      renderHints([
        ['OK', skipBtn.textContent?.trim() || 'Пропустить'],
        ['← →', 'Перемотка'],
        ['↑', 'Серии и озвучка'],
        ['Назад', 'Скрыть'],
      ]);
    } else {
      renderHints([
        ['OK', 'Выбрать'],
        ['← → (удерж.)', 'Быстрая перемотка'],
        ['Меню', 'Серии / Озвучка'],
        ['Назад', 'Скрыть'],
      ]);
    }
    return;
  }

  bar.hidden = false;
  bar.classList.toggle('in-player', !!player);
  if (pop) {
    renderHints([
      ['↑ ↓ ← →', 'Выбор'],
      ['OK', 'Применить'],
      ['Меню', 'Серии / Озвучка'],
      ['Назад', 'Закрыть'],
    ]);
  } else if (dlg || (pm && isVisible(pm))) {
    renderHints([
      ['↑ ↓', 'Перемещение'],
      ['OK', 'Выбрать'],
      ['Назад', 'Закрыть'],
    ]);
  } else {
    const depth = Number(document.body.dataset.depth || 1);
    const items = [
      ['↑ ↓ ← →', 'Навигация'],
      ['OK', 'Открыть'],
    ];
    if (depth > 1) items.push(['Назад', 'Вернуться']);
    renderHints(items);
  }
}

function handleTvKey(e) {
  const key = e.key;
  const tvActive = isTvModeActive();
  const isNavKey = key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight';
  const isSelectKey = key === 'Enter' || key === ' ' || key === 'Select';
  const isBackKey = key === 'Escape' || key === 'Backspace' || key === 'GoBack' || key === 'BrowserBack';
  const isMenuKey = key === 'ContextMenu' || key === 'Menu' || key === 'F10' || key === 'Info';

  // Любое нажатие аппаратных стрелок/клавиш отмечаем для player.js на Android
  if (e.isTrusted && (isNavKey || isSelectKey || (e.code && e.code !== 'Unidentified'))) {
    markHardwareKeyboard();
  }

  if (!tvActive) return;

  // Не мешаем вводу текста (кроме Escape для выхода из поля)
  const ae = document.activeElement;
  if (isTextInput(ae)) {
    if (key === 'Escape') { ae.blur(); e.preventDefault(); }
    return;
  }

  // Плеер на весь экран: кинотеатральное управление с пульта
  const player = activePlayer();
  const hasModal = !!document.querySelector('.backdrop:not(.closing), .popover:not(.closing), .player-menu');

  // Быстрое переключение «Серии ↔ Озвучка» кнопкой Меню даже при открытом поповере серий/озвучки
  if (player && isMenuKey && !document.querySelector('.backdrop:not(.closing)')) {
    e.preventDefault();
    e.stopImmediatePropagation();
    player.__tvQuickMenu?.('auto');
    updateHintBar();
    return;
  }

  // Медиаклавиши пульта в плеере
  if (player && !hasModal) {
    if (key === 'MediaPlayPause' || key === 'MediaPlay' || key === 'MediaPause') {
      e.preventDefault(); e.stopImmediatePropagation();
      player.__tvTogglePlay?.();
      return;
    }
    if (key === 'MediaFastForward' || key === 'MediaRewind') {
      e.preventDefault(); e.stopImmediatePropagation();
      const dir = key === 'MediaRewind' ? -1 : 1;
      const mult = seekMultiplier(key, e.repeat);
      player.__tvSeek?.(dir * getSeekStep() * mult, { mult });
      return;
    }
    if (key === 'MediaTrackNext' || key === 'ChannelUp') {
      e.preventDefault(); e.stopImmediatePropagation();
      player.__tvNextEp?.();
      return;
    }
    if (key === 'MediaTrackPrevious' || key === 'ChannelDown') {
      e.preventDefault(); e.stopImmediatePropagation();
      player.__tvPrevEp?.();
      return;
    }

    const isIdle = player.classList.contains('idle');
    const skipBtn = player.__tvSkipBtn?.();

    // Если сейчас видна кнопка «Пропустить опенинг/эндинг» и фокус на ней — OK сразу пропускает!
    if (skipBtn && currentFocus === skipBtn && isSelectKey) {
      e.preventDefault();
      e.stopImmediatePropagation();
      skipBtn.click();
      return;
    }

    if (isIdle) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        e.preventDefault();
        e.stopImmediatePropagation();
        const mult = seekMultiplier(key, e.repeat);
        const delta = (key === 'ArrowLeft' ? -1 : 1) * getSeekStep() * mult;
        player.__tvSeek?.(delta, { mult });
        return;
      }
      if (isSelectKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (skipBtn && isVisible(skipBtn)) skipBtn.click();
        else player.__tvTogglePlay?.();
        return;
      }
      if (key === 'ArrowUp') {
        // Стрелка вверх из чистого просмотра — быстрый доступ к озвучке и сериям наверху!
        e.preventDefault();
        e.stopImmediatePropagation();
        const chip = player.__tvOpenChips?.();
        if (chip && isVisible(chip)) focusElement(chip, { scroll: false });
        updateHintBar();
        return;
      }
      if (key === 'ArrowDown') {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.(5000);
        const target = player.querySelector('.seek, .player-controls .icon-btn');
        if (target) focusElement(target, { scroll: false });
        updateHintBar();
        return;
      }
      if (isBackKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvBack?.();
        updateHintBar();
        return;
      }
    } else {
      // Панель плеера открыта: на таймлайне ←/→ выполняют ускоренную перемотку при удержании
      if (currentFocus && currentFocus.classList.contains('seek') && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.(5000);
        const mult = seekMultiplier(key, e.repeat);
        const delta = (key === 'ArrowLeft' ? -1 : 1) * getSeekStep() * mult;
        player.__tvSeek?.(delta, { mult });
        return;
      }
      if (isBackKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvBack?.();
        updateHintBar();
        return;
      }
      if (isNavKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        player.__tvWake?.(5000);
        const next = findNext(currentFocus, key, player);
        if (next) focusElement(next, { scroll: false });
        return;
      }
      if (isSelectKey && currentFocus && player.contains(currentFocus)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        currentFocus.click();
        return;
      }
    }
    return;
  }

  // Навигация вне плеера (или внутри диалога/поповера/меню плеера)
  if (isNavKey) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const scope = activeScope();
    const next = findNext(currentFocus, key, scope);
    if (next) focusElement(next);
    return;
  }

  if (isSelectKey && currentFocus && isVisible(currentFocus)) {
    // На нативных кнопках Enter сам кликнет, но для div-карточек и элементов списка вызываем click явно
    if (!/^(BUTTON|A|INPUT|SELECT)$/.test(currentFocus.tagName)) {
      e.preventDefault();
      currentFocus.click();
    }
    return;
  }

  if (isBackKey && key !== 'Escape') {
    // Backspace / GoBack как «Назад» на пульте Android TV
    e.preventDefault();
    if (typeof window.__anixBack === 'function') {
      window.__anixBack();
    } else {
      (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      if (!document.querySelector('.backdrop:not(.closing), .popover:not(.closing)') && Number(document.body.dataset.depth || 1) > 1) {
        history.back();
      }
    }
  }
}

function ensureInitialFocus() {
  if (!isTvModeActive()) {
    updateHintBar();
    return;
  }
  const scope = activeScope();
  if (currentFocus && scope.contains(currentFocus) && isVisible(currentFocus)) {
    updateHintBar();
    return;
  }
  // Если закрыли диалог/поповер — возвращаем фокус на тот элемент, с которого его открыли
  while (scopeRestoreStack.length) {
    const saved = scopeRestoreStack.pop();
    if (saved && scope.contains(saved) && isVisible(saved)) {
      focusElement(saved, { scroll: !saved.closest('.player-overlay') });
      return;
    }
  }
  const scr = document.body.dataset.screen;
  const mem = scr && screenFocusMemory.get(scr);
  if (mem && scope.contains(mem) && isVisible(mem)) { focusElement(mem); return; }
  const first = candidatesIn(scope).find((el) => el.closest('#viewport')) || candidatesIn(scope)[0];
  if (first) focusElement(first);
  else updateHintBar();
}

// Нативный мост для кнопки Меню/Инфо на пульте Android TV (MainActivity.kt)
window.__anixTvMenu = () => {
  if (!isTvModeActive()) return false;
  const player = activePlayer();
  if (player && !document.querySelector('.backdrop:not(.closing)')) {
    player.__tvQuickMenu?.('auto');
    updateHintBar();
    return true;
  }
  return false;
};

export function initTvNavigation() {
  if (initialized) return;
  initialized = true;

  // Захватываем на фазе capture до локальных обработчиков, чтобы пульт в TV-режиме всегда предсказуемо работал
  document.addEventListener('keydown', handleTvKey, true);
  document.addEventListener('keyup', (e) => {
    if (e.key === holdSeek.dir) resetHoldSeek();
  }, true);
  window.addEventListener('blur', resetHoldSeek);

  // При касании/клике мышью убираем визуальное кольцо ТВ-фокуса
  document.addEventListener('pointerdown', clearFocusVisual, { passive: true });
  window.addEventListener('screen-shown', () => setTimeout(ensureInitialFocus, 60));
  window.addEventListener('tv-hints-changed', updateHintBar);
  window.addEventListener('layout-changed', () => {
    if (isTvModeActive()) setTimeout(ensureInitialFocus, 60);
    else clearFocusVisual();
    updateHintBar();
  });

  // Автофокус на кнопке пропуска опенинга / эндинга в ТВ-плеере (нажатие OK пропускает сразу)
  window.addEventListener('player-skip-shown', (ev) => {
    if (!isTvModeActive()) return;
    const hasModal = !!document.querySelector('.backdrop:not(.closing), .popover:not(.closing), .player-menu');
    if (hasModal) return;
    const btn = ev.detail?.btn;
    if (btn && isVisible(btn)) {
      if (currentFocus && currentFocus !== btn) scopeRestoreStack.push(currentFocus);
      focusElement(btn, { scroll: false });
    }
    updateHintBar();
  });
  window.addEventListener('player-skip-hidden', () => {
    if (!isTvModeActive()) return;
    const player = activePlayer();
    if (currentFocus && currentFocus.closest('.skip-row')) {
      currentFocus.classList.remove('tv-focus');
      currentFocus = null;
      if (player && !player.classList.contains('idle')) {
        const playBtn = player.querySelector('.player-controls .icon-btn, .seek');
        if (playBtn && isVisible(playBtn)) focusElement(playBtn, { scroll: false });
      }
    }
    updateHintBar();
  });

  // Диалоги, поповеры, меню плеера и сам плеер автоматически получают фокус и возвращают его при закрытии
  let lastScope = null;
  let mutRaf = 0;
  const onDomShift = () => {
    mutRaf = 0;
    if (!isTvModeActive()) return;
    const scope = activeScope();
    if (scope !== lastScope) {
      const enteringModal = scope.matches('.backdrop, .popover, .player-menu');
      if (enteringModal && currentFocus && isVisible(currentFocus) && !scope.contains(currentFocus)) {
        scopeRestoreStack.push(currentFocus);
      }
      lastScope = scope;
    }
    if (currentFocus && (!scope.contains(currentFocus) || !isVisible(currentFocus))) {
      // Ищем подходящий элемент в новом слое (в поповере серий — текущая серия!)
      const preferred = scope.querySelector('.p-ep.cur, .pop-item.on, .sheet-item.checked, .pm-opt.on');
      if (preferred && isVisible(preferred)) {
        focusElement(preferred, { scroll: true });
      } else if (scopeRestoreStack.length && !scope.matches('.backdrop, .popover, .player-menu')) {
        ensureInitialFocus();
      } else {
        const first = candidatesIn(scope)[0];
        if (first) focusElement(first, { scroll: !scope.matches('.player-overlay') });
      }
    }
    updateHintBar();
  };
  new MutationObserver((records) => {
    if (!isTvModeActive() || mutRaf) return;
    // Игнорируем изменения самого #tv-hints и класса .tv-focus
    const relevant = records.some((r) => {
      if (r.target === hintBar || (hintBar && hintBar.contains(r.target))) return false;
      if (r.type === 'attributes') {
        const el = r.target;
        return el.classList?.contains('player-overlay') || el.classList?.contains('backdrop') || el.classList?.contains('popover') || el.classList?.contains('player-menu');
      }
      return true;
    });
    if (relevant) mutRaf = requestAnimationFrame(onDomShift);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });

  updateHintBar();
}
