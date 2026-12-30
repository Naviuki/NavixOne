// Настройки: разделы в боковом меню (на узком окне — полоса сверху), справа — пункты выбранного раздела
import { h, icon, toast, sheet, prompt, confirmDialog, dialog, nudge, swipePages, cssZoom, localBox, scrollToX } from '../ui.js';
import { A, auth, forgetRecent } from '../api.js';
import { t, prefs, theme, setTheme } from '../store.js';
import { registerScreen, navigate } from '../router.js';
import { backToolbar, openExternal } from './common.js';
import { homeTabTitles } from './home.js';
import { exportBookmarks, importBookmarks } from './bookmarks-data.js';
import { AI_MODELS, AI_EFFORTS, AI_GEMINI_MODELS, getProviders, getActiveProvider, setActiveProvider, getCustomProviders, providersDialog } from './ai.js';
import { SPEEDS, speedName } from '../player.js';
import { trtStatus, trtInstall, benchRunDialog, benchResultsDialog, benchInfo, SHARPNESS, SHARP_LABEL } from '../upscale/index.js';
import { FG_MODES, FG_MODE_LABEL, FG_SMOOTH, FG_SMOOTH_LABEL } from '../framegen.js';
import { AUDIO_OPTS } from '../audio.js';
import { downloadsSection } from '../downloads/ui.js';
import { clearPresence, discordStatus } from '../discord.js';
import { canUpdate, checkUpdate, lastCheck, updateDialog, whatsNewDialog, releaseNotes } from '../update.js';
import { has, APP_NAME, touch, MOBILE, allowedNavLayouts } from '../platform.js';
import {
  NAV_LABELS, NAV_DESC, NAV_SIZE_LABELS, NAV_SCALE_PRESETS, NAV_SCALE_MIN, NAV_SCALE_MAX, NAV_SCALE_STEP,
  CARD_SIZE_LABELS, CARD_SCALE_PRESETS, CARD_SCALE_MIN, CARD_SCALE_MAX, CARD_SCALE_STEP,
  GLASS_PRESET_LABELS, GLASS_TINT_PRESETS,
  applyLayout, getNavLayout, setNavLayout, setTvMode, isTvModeActive,
  getUiScale, setUiScale, getNavSize, setNavSize, getNavScale, setNavScale,
  getCardSize, setCardSize, getCardScale, setCardScale,
  getNavConfig, setNavConfig, resetNavConfig,
  getGlassSettings, setGlassPreset, setGlassParam, setGlassTint,
  getAnimationsEnabled, setAnimationsEnabled,
} from '../layout.js';
import {
  SEASON_MODES, SEASON_NAMES, SEASON_LABELS, SEASON_SHORT,
  detectSeason, getSeasonMode, getActiveSeason, setSeasonMode,
} from '../winter.js';
import {
  QUICK_STRIP_LISTS, QUICK_STRIP_POSITIONS, quickStripListLabel,
  QUICK_STRIP_SCALE_MIN, QUICK_STRIP_SCALE_MAX, QUICK_STRIP_SCALE_STEP, QUICK_STRIP_SCALE_PRESETS,
  getQuickStripPos, setQuickStripPos, getQuickStripScale, setQuickStripScale,
  isQuickStripPinned, setQuickStripPinned, resetQuickStripSettings,
} from '../quick-strip.js';
import {
  QUICK_CONTINUE_POSITIONS,
  QUICK_CONTINUE_SCALE_MIN, QUICK_CONTINUE_SCALE_MAX, QUICK_CONTINUE_SCALE_STEP, QUICK_CONTINUE_SCALE_PRESETS,
  getQuickContinuePos, setQuickContinuePos, getQuickContinueScale, setQuickContinueScale,
  isQuickContinuePinned, setQuickContinuePinned, resetQuickContinueSettings,
} from '../quick-continue.js';
import { SEEK_STEPS, getSeekStep, setSeekStep, hotkeyEditorDialog } from '../hotkeys.js';
import { syncSettingChanged, syncPlayerUiNow, getPlayerUiSyncInfo } from '../sync.js';
import { neuralState, runCheck, NEURAL_HINT, onNeuralChecked } from '../upscale/phone-check.js';
import {
  PLAYER_PRESETS, PLAYER_PRESET_MAP,
  PLAYER_UI_SCALE_MIN, PLAYER_UI_SCALE_MAX, PLAYER_UI_SCALE_STEP,
  PLAYER_HIDE_DELAYS, PLAYER_CENTER_MODES, PLAYER_BOTTOM_LAYOUTS,
  PLAYER_TOP_STYLES, PLAYER_CHIPS_POSITIONS, PLAYER_SEEK_POSITIONS,
  PLAYER_SEEK_HEIGHTS, PLAYER_TAP_ACTIONS, PLAYER_DIM_LEVELS, PLAYER_BUTTON_META,
  getPlayerUi, setPlayerUiPreset, patchPlayerUi, setPlayerUiButton, resetPlayerUi,
  playerUiSummary, listPlayerTemplates, savePlayerTemplate, applyPlayerTemplate,
  renamePlayerTemplate, deletePlayerTemplate, exportPlayerUiBundle, importPlayerUiBundle,
} from '../player-ui.js';

function item(ic, title, sub, onClick) {
  return h('div', { class: 'menu-item', onclick: onClick }, icon(ic), h('div', { class: 'grow' }, h('div', null, title), sub ? h('div', { class: 'sub' }, sub) : null));
}
// Переключатель: key — настройка-флаг или { get, set } для настроек с другими значениями
function toggle(ic, title, sub, key, onChange) {
  const { get, set } = typeof key === 'string' ? { get: () => !!prefs.get(key), set: (v) => prefs.set(key, v) } : key;
  const cb = h('input', { type: 'checkbox' }); cb.checked = get();
  cb.onchange = () => { set(cb.checked); onChange && onChange(cb.checked); };
  return h('label', { class: 'menu-item' }, icon(ic), h('div', { class: 'grow' }, h('div', null, title), sub ? h('div', { class: 'sub' }, sub) : null), h('span', { class: 'switch' }, cb, h('span')));
}
function fmtBytes(n) {
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} ГБ`;
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} МБ`;
  if (n >= 1 << 10) return `${Math.round(n / (1 << 10))} КБ`;
  return `${n} Б`;
}

function choice(ic, title, options, get, set) {
  const sub = h('div', { class: 'sub' });
  const paint = () => { sub.textContent = (options.find((o) => o[0] === get()) || options[0])[1]; };
  paint();
  // третий элемент варианта — его свойства для sheet (disabled, sub, bind) или функция, которая их считает при открытии
  return h('div', { class: 'menu-item', onclick: () => sheet(title, options.map(([v, l, x]) => ({
    label: l, checked: v === get(), onClick: () => { set(v); paint(); }, ...(typeof x === 'function' ? x() : x),
  }))) },
    icon(ic), h('div', { class: 'grow' }, h('div', null, title), sub));
}
const cat = (title) => h('div', { class: 'menu-cat' }, title);

// Универсальный сворачиваемый пункт настроек: в свёрнутом виде идентичен обычной строке .menu-item.
// На Android/iOS пропускаем затратную анимацию grid-template-rows (вызывавшую пересчёт раскладки всего списка),
// заменяя её мгновенным раскрытием с плавным GPU-появлением содержимого.
function foldableCard({ cls = '', iconName, title, subEl = null, headEnd = [], body = [], initialOpen = false, onToggle = null, onCleanup = null }) {
  const chev = h('span', { class: 'fold-chev', 'aria-hidden': 'true' }, icon('ic_chevron_end', 'sm'));
  const head = h('div', {
    class: 'menu-item scale-head fold-toggle',
    role: 'button',
    tabindex: '0',
    'aria-expanded': String(!!initialOpen),
  },
  icon(iconName),
  h('div', { class: 'grow' }, h('div', null, title), subEl),
  h('div', { class: 'scale-head-end' }, ...headEnd, chev));
  const inner = h('div', { class: 'fold-inner' }, ...body);
  const foldBody = h('div', { class: 'fold-body', hidden: !initialOpen }, inner);
  const card = h('div', { class: `scale-control is-foldable${cls ? ` ${cls}` : ''}${initialOpen ? '' : ' is-collapsed'}` }, head, foldBody);
  let hideTimer = 0;
  let openRaf = 0;
  const setOpen = (on) => {
    const want = !!on;
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; }
    if (openRaf) { cancelAnimationFrame(openRaf); openRaf = 0; }
    head.setAttribute('aria-expanded', String(want));
    const rootCl = document.documentElement.classList;
    const noAnim = rootCl.contains('economy') || rootCl.contains('no-animations');
    const fastMobile = MOBILE || rootCl.contains('android') || rootCl.contains('ios');
    if (want) {
      const wasHidden = foldBody.hidden;
      foldBody.hidden = false;
      if (fastMobile) {
        card.classList.remove('is-collapsed');
        if (wasHidden && !noAnim && card.isConnected) {
          nudge(inner, [{ opacity: 0, transform: 'translate3d(0, -4px, 0)' }, { opacity: 1, transform: 'none' }], 170);
        }
      } else if (wasHidden && !noAnim && card.isConnected) {
        card.classList.add('is-collapsed');
        openRaf = requestAnimationFrame(() => {
          openRaf = requestAnimationFrame(() => {
            openRaf = 0;
            card.classList.remove('is-collapsed');
          });
        });
      } else {
        card.classList.remove('is-collapsed');
      }
    } else {
      card.classList.add('is-collapsed');
      if (noAnim || fastMobile || !card.isConnected) {
        foldBody.hidden = true;
      } else {
        hideTimer = setTimeout(() => {
          hideTimer = 0;
          if (card.classList.contains('is-collapsed')) foldBody.hidden = true;
        }, 260);
      }
    }
    if (onToggle) onToggle(want);
  };
  const isOpen = () => !card.classList.contains('is-collapsed');
  const toggleFold = () => setOpen(!isOpen());
  head.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    toggleFold();
  });
  head.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      if (e.target.closest('button')) return;
      e.preventDefault();
      toggleFold();
    }
  });
  if (typeof onCleanup === 'function') {
    onCleanup(() => {
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; }
      if (openRaf) { cancelAnimationFrame(openRaf); openRaf = 0; }
    });
  }
  card.setOpen = setOpen;
  card.isOpen = isOpen;
  return card;
}

// Объединяем частые события input ползунков в 1 вызов на кадр (60/120 FPS без рывков на Android)
function bindSmoothRange(input, onFrame, onCommit = onFrame, onCleanup = null) {
  let raf = 0;
  let pending = null;
  input.addEventListener('input', () => {
    pending = input.value;
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const val = pending;
      pending = null;
      if (val != null) onFrame(val);
    });
  });
  input.addEventListener('change', () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    pending = null;
    onCommit(input.value);
  });
  onCleanup?.(() => { if (raf) { cancelAnimationFrame(raf); raf = 0; } });
}

// --- Разделы. Строки берутся при сборке раздела: strings.json грузится после импорта модулей ---

function navTabsEditorDialog(onDone) {
  const previewWrap = h('div', { class: 'nav-ed-preview', 'aria-label': 'Предпросмотр панели навигации' });
  const listWrap = h('div', { class: 'nav-editor-list' });
  let dragState = null;

  const paintPreview = (items) => {
    const visible = items.filter((x) => !x.hidden);
    const nav = getNavLayout();
    const compact = !!prefs.get('COMPACT_NAV');
    previewWrap.dataset.previewNav = nav;
    previewWrap.classList.toggle('is-compact', compact);

    const makeItem = (entry, i) => {
      const label = entry.label || t(entry.titleKey);
      const isAct = i === 0;
      const ic = icon(isAct ? (entry.iconOn || entry.icon) : entry.icon, 'sm');
      if (nav === 'bottom') {
        return h('div', { class: `nav-ed-preview-item${isAct ? ' active' : ''}` },
          h('span', { class: 'nav-ed-pill' }, ic),
          compact ? null : h('span', { class: 'nav-ed-lbl' }, label));
      }
      if (nav === 'capsule') {
        return h('div', { class: `nav-ed-preview-item${isAct ? ' active' : ''}` },
          ic,
          (!compact && isAct) ? h('span', { class: 'nav-ed-lbl' }, label) : null);
      }
      return h('div', { class: `nav-ed-preview-item${isAct ? ' active' : ''}` },
        ic,
        compact ? null : h('span', { class: 'nav-ed-lbl' }, label));
    };

    const navLabel = NAV_LABELS[nav] || nav;
    const head = h('div', { class: 'nav-ed-preview-cap' }, `Стиль: ${navLabel}${compact ? ' · только значки' : ''}`);

    if (nav === 'capsule') {
      previewWrap.replaceChildren(
        head,
        h('div', { class: 'nav-ed-preview-capsule-wrap' },
          h('div', { class: 'nav-ed-preview-bar' }, ...visible.map(makeItem)),
          h('div', { class: 'nav-ed-preview-search', 'aria-hidden': 'true' }, icon('ic_search', 'sm'))),
      );
      return;
    }

    if (nav === 'side') {
      previewWrap.replaceChildren(
        head,
        h('div', { class: 'nav-ed-preview-side-frame' },
          h('div', { class: 'nav-ed-preview-bar is-side' },
            h('span', { class: 'nav-ed-preview-dot', 'aria-hidden': 'true' }),
            ...visible.map(makeItem)),
          h('div', { class: 'nav-ed-preview-mock', 'aria-hidden': 'true' },
            h('div', { class: 'nav-ed-mock-bar' }),
            h('div', { class: 'nav-ed-mock-grid' }, h('i'), h('i'), h('i'), h('i')))),
      );
      return;
    }

    if (nav === 'top') {
      previewWrap.replaceChildren(
        head,
        h('div', { class: 'nav-ed-preview-bar' },
          h('span', { class: 'nav-ed-preview-dot', 'aria-hidden': 'true' }),
          ...visible.map(makeItem)),
      );
      return;
    }

    // bottom и dock
    previewWrap.replaceChildren(
      head,
      h('div', { class: 'nav-ed-preview-bar' }, ...visible.map(makeItem)),
    );
  };

  const commitOrder = (nextItems) => {
    setNavConfig(nextItems);
    paintPreview(nextItems);
    onDone && onDone();
  };

  const render = () => {
    const items = getNavConfig();
    const visibleCount = items.filter((x) => !x.hidden).length;
    paintPreview(items);

    const rows = items.map((entry, idx) => {
      const label = entry.label || t(entry.titleKey);
      const canHide = entry.hidden || visibleCount > 2;

      const grip = h('button', {
        class: 'nav-ed-grip',
        type: 'button',
        title: 'Перетащить',
        'aria-label': `Перетащить «${label}»`,
      },
      h('span', { class: 'nav-ed-dots', 'aria-hidden': 'true' },
        h('i'), h('i'), h('i'), h('i'), h('i'), h('i')));

      const upBtn = h('button', {
        class: 'nav-ed-step',
        type: 'button',
        title: 'Переместить выше',
        'aria-label': `Переместить «${label}» выше`,
        disabled: idx === 0,
        onclick: () => {
          const cur = getNavConfig();
          const i = cur.findIndex((x) => x.tab === entry.tab);
          if (i <= 0) return;
          const next = cur.slice();
          [next[i - 1], next[i]] = [next[i], next[i - 1]];
          commitOrder(next);
          render();
        },
      }, '↑');

      const downBtn = h('button', {
        class: 'nav-ed-step',
        type: 'button',
        title: 'Переместить ниже',
        'aria-label': `Переместить «${label}» ниже`,
        disabled: idx === items.length - 1,
        onclick: () => {
          const cur = getNavConfig();
          const i = cur.findIndex((x) => x.tab === entry.tab);
          if (i < 0 || i >= cur.length - 1) return;
          const next = cur.slice();
          [next[i + 1], next[i]] = [next[i], next[i + 1]];
          commitOrder(next);
          render();
        },
      }, '↓');

      const cb = h('input', { type: 'checkbox' });
      cb.checked = !entry.hidden;
      cb.disabled = !canHide;
      cb.onchange = () => {
        const cur = getNavConfig();
        const next = cur.map((x) => (x.tab === entry.tab ? { ...x, hidden: !cb.checked } : x));
        if (!setNavConfig(next)) {
          cb.checked = true;
          toast('На панели должно остаться минимум 2 вкладки');
          return;
        }
        render();
        onDone && onDone();
      };

      const row = h('div', { class: `nav-ed-row${entry.hidden ? ' is-hidden' : ''}`, dataset: { tab: entry.tab } },
        grip,
        h('div', { class: 'nav-ed-ic' }, icon(entry.icon)),
        h('div', { class: 'nav-ed-label ellipsis' }, label),
        h('div', { class: 'nav-ed-actions' }, upBtn, downBtn),
        h('label', { class: 'switch nav-ed-sw' }, cb, h('span')));

      // Плавное перетаскивание пальцем и мышью за ручку слева
      grip.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0 && ev.pointerType === 'mouse') return;
        ev.preventDefault();
        try { grip.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
        const startY = ev.clientY;
        const rowList = () => [...listWrap.children];
        row.classList.add('is-dragging');
        dragState = { pointerId: ev.pointerId, row, startY, curY: startY };

        const onMove = (me) => {
          if (!dragState || me.pointerId !== dragState.pointerId) return;
          me.preventDefault();
          const z = cssZoom(row);
          const dy = (me.clientY - dragState.startY) / z;
          row.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;
          const rect = row.getBoundingClientRect();
          const midY = rect.top + rect.height / 2;
          const siblings = rowList();
          const curIndex = siblings.indexOf(row);

          if (curIndex > 0) {
            const prev = siblings[curIndex - 1];
            const pr = prev.getBoundingClientRect();
            if (midY < pr.top + pr.height * 0.55) {
              const beforeTop = row.getBoundingClientRect().top;
              listWrap.insertBefore(row, prev);
              const afterTop = row.getBoundingClientRect().top;
              dragState.startY += (afterTop - beforeTop);
              row.style.transform = `translate3d(0, ${(me.clientY - dragState.startY) / z}px, 0) scale(1.02)`;
              syncLivePreviewFromDom();
              return;
            }
          }
          if (curIndex < siblings.length - 1) {
            const next = siblings[curIndex + 1];
            const nr = next.getBoundingClientRect();
            if (midY > nr.top + nr.height * 0.45) {
              const beforeTop = row.getBoundingClientRect().top;
              listWrap.insertBefore(next, row);
              const afterTop = row.getBoundingClientRect().top;
              dragState.startY += (afterTop - beforeTop);
              row.style.transform = `translate3d(0, ${(me.clientY - dragState.startY) / z}px, 0) scale(1.02)`;
              syncLivePreviewFromDom();
            }
          }
        };

        const syncLivePreviewFromDom = () => {
          const curMap = new Map(getNavConfig().map((x) => [x.tab, x]));
          const ordered = rowList().map((el) => curMap.get(el.dataset.tab)).filter(Boolean);
          paintPreview(ordered);
        };

        const finish = () => {
          if (!dragState) return;
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', finish);
          window.removeEventListener('pointercancel', finish);
          row.classList.remove('is-dragging');
          row.style.transform = '';
          const curMap = new Map(getNavConfig().map((x) => [x.tab, x]));
          const ordered = rowList().map((el) => curMap.get(el.dataset.tab)).filter(Boolean);
          dragState = null;
          commitOrder(ordered);
          render();
        };

        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
      });

      return row;
    });

    listWrap.replaceChildren(...rows);
  };

  render();
  dialog({
    title: 'Кнопки панели навигации',
    cls: 'wide scroll-body nav-ed-dialog',
    content: h('div', { class: 'nav-ed-wrap' },
      h('div', { class: 'muted', style: { fontSize: '13px', marginBottom: '10px', lineHeight: '1.4' } },
        'Перетягивайте строки за значок слева или нажимайте ↑ / ↓. Минимум 2 вкладки должны оставаться видимыми.'),
      previewWrap,
      listWrap),
    actions: [
      { label: 'Сбросить', onClick: () => { resetNavConfig(); render(); onDone && onDone(); return true; } },
      { label: 'Готово', primary: true },
    ],
  });
}

function lookSection(onCleanup) {
  const fold = (opts) => foldableCard({ ...opts, onCleanup });
  const smoothRange = (inp, onFrame, onCommit = onFrame) => bindSmoothRange(inp, onFrame, onCommit, onCleanup);

  // --- 1. Тема и «Жидкое стекло» ---
  const glassState = () => getGlassSettings();
  const glassSub = h('div', { class: 'sub' });
  let glassCard = null;
  let localGlassWrite = false;
  const runLocalGlass = (fn) => {
    localGlassWrite = true;
    try { return fn(); } finally { localGlassWrite = false; }
  };
  const applyGlassPreset = (p, collapseOnOff = false) => {
    const next = runLocalGlass(() => setGlassPreset(p));
    paintGlass();
    if (glassCard) {
      if (next.active) glassCard.setOpen(true);
      else if (collapseOnOff) glassCard.setOpen(false);
    }
  };
  const glassReset = h('button', {
    class: 'scale-reset', type: 'button',
    onclick: (e) => { e.stopPropagation(); applyGlassPreset('off', true); },
  }, 'Выкл');
  const shortGlassPresetLabels = {
    auto: 'Авто',
    off: 'Выкл',
    soft: 'Мягкое',
    liquid: 'Жидкое',
  };
  const glassPresetBtns = ['auto', 'off', 'soft', 'liquid'].map((p) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { preset: p }, title: GLASS_PRESET_LABELS[p],
    onclick: () => applyGlassPreset(p, p === 'off'),
  }, shortGlassPresetLabels[p]));

  const glassAutoHint = h('div', { class: 'scale-sub glass-auto-hint' });
  const slidersBox = h('div', { class: 'glass-sliders' });
  const sliderSpecs = [
    { key: 'blur', label: 'Размытие фона', min: 0, max: 40, step: 1, fmt: (v) => `${v} px` },
    { key: 'alpha', label: 'Плотность стекла', min: 10, max: 90, step: 1, fmt: (v) => `${v}%` },
    { key: 'refract', label: 'Преломление и блик', min: 0, max: 100, step: 5, fmt: (v) => `${v}%` },
    { key: 'sat', label: 'Насыщенность подложки', min: 100, max: 220, step: 5, fmt: (v) => `${v}%` },
  ];
  const sliderRefs = sliderSpecs.map((spec) => {
    const num = h('span', { class: 'glass-slider-val' });
    const inp = h('input', { type: 'range', class: 'scale-slider', min: spec.min, max: spec.max, step: spec.step, 'aria-label': spec.label });
    smoothRange(
      inp,
      (v) => {
        const n = Number(v);
        num.textContent = spec.fmt(n);
        runLocalGlass(() => setGlassParam(spec.key, n, { live: true }));
      },
      (v) => {
        runLocalGlass(() => setGlassParam(spec.key, Number(v), { live: false }));
        paintGlass();
      },
    );
    slidersBox.append(h('div', { class: 'glass-slider-row' },
      h('div', { class: 'glass-slider-head' }, h('span', null, spec.label), num),
      inp));
    return { spec, inp, num };
  });

  // Оттенок стекла: бесцветное по умолчанию + палитра + произвольный цвет
  const tintNameEl = h('span', { class: 'glass-slider-val' });
  const tintSwatches = GLASS_TINT_PRESETS.map((preset) => h('button', {
    class: `glass-swatch${preset.id === 'none' ? ' is-clear' : ''}`,
    type: 'button',
    title: preset.label,
    'aria-label': preset.label,
    dataset: { tint: preset.id },
    style: preset.color ? { '--sw': preset.color } : null,
    onclick: () => { runLocalGlass(() => setGlassTint(preset.id)); paintGlass(); },
  }));
  const customColorInput = h('input', {
    type: 'color',
    class: 'glass-color-native',
    value: '#4f86f7',
    'aria-label': 'Выбрать свой цвет стекла',
  });
  const customSwatch = h('label', { class: 'glass-swatch is-custom', title: 'Свой цвет' },
    customColorInput,
    h('span', { class: 'glass-swatch-custom-dot', 'aria-hidden': 'true' }));
  smoothRange(
    customColorInput,
    (v) => {
      runLocalGlass(() => setGlassTint(v, { live: true }));
      customSwatch.style.setProperty('--sw', v);
      tintNameEl.textContent = String(v).toUpperCase();
    },
    (v) => {
      runLocalGlass(() => setGlassTint(v, { live: false }));
      paintGlass();
    },
  );

  const tintStrengthVal = h('span', { class: 'glass-slider-val' });
  const tintStrengthInp = h('input', {
    type: 'range', class: 'scale-slider', min: 5, max: 80, step: 1, 'aria-label': 'Насыщенность оттенка стекла',
  });
  smoothRange(
    tintStrengthInp,
    (v) => {
      const n = Number(v);
      tintStrengthVal.textContent = `${n}%`;
      runLocalGlass(() => setGlassParam('tintStrength', n, { live: true }));
    },
    (v) => {
      runLocalGlass(() => setGlassParam('tintStrength', Number(v), { live: false }));
      paintGlass();
    },
  );
  const tintStrengthRow = h('div', { class: 'glass-slider-row glass-tint-strength' },
    h('div', { class: 'glass-slider-head' }, h('span', null, 'Насыщенность оттенка'), tintStrengthVal),
    tintStrengthInp);

  const tintBox = h('div', { class: 'glass-tint-box' },
    h('div', { class: 'glass-slider-head' }, h('span', null, 'Оттенок стекла'), tintNameEl),
    h('div', { class: 'glass-swatches' }, ...tintSwatches, customSwatch),
    tintStrengthRow);

  const paintGlass = () => {
    const g = glassState();
    const tintPreset = GLASS_TINT_PRESETS.find((x) => x.id === g.tint);
    const tintLabel = g.tint === 'none' ? 'Бесцветное' : (tintPreset ? tintPreset.label : g.tint.toUpperCase());
    if (g.preset === 'auto') {
      glassSub.textContent = g.active
        ? `Авто · активно (по системе)${g.tint !== 'none' ? ` · ${tintLabel}` : ''}`
        : 'Авто · выкл (как в системе)';
    } else if (!g.active) {
      glassSub.textContent = 'Выкл';
    } else {
      const baseName = GLASS_PRESET_LABELS[g.preset] || g.preset;
      glassSub.textContent = g.tint !== 'none' ? `${baseName} · ${tintLabel}` : baseName;
    }
    glassReset.hidden = !g.active;
    glassPresetBtns.forEach((b) => b.classList.toggle('on', b.dataset.preset === g.preset));
    if (g.preset === 'auto') {
      glassAutoHint.hidden = false;
      const platName = g.platform === 'android'
        ? 'Android'
        : g.platform === 'ios'
          ? 'iOS'
          : g.platform === 'macos'
            ? 'macOS'
            : g.platform === 'windows'
              ? 'Windows'
              : g.platform === 'linux' ? 'Linux' : 'системы';
      if (g.active) {
        glassAutoHint.textContent = g.platform === 'android'
          ? 'Синхронизировано с Android (Pixel / системное размытие окон): стекло активно, пока в системе включены эффекты размытия и не включена экономия заряда.'
          : g.platform === 'windows'
            ? 'Синхронизировано с Windows: стекло активно, пока в параметрах персонализации включены «Эффекты прозрачности».'
            : g.apple
              ? `Синхронизировано с ${platName}: стекло активно, пока в системе не включено «Понижение прозрачности».`
              : `Синхронизировано с параметрами ${platName}: стекло активно, пока в системе не включено понижение прозрачности.`;
      } else if (g.systemReason === 'tv') {
        glassAutoHint.textContent = 'На Android TV в режиме «Авто» стекло отключено для максимальной плавности; его можно включить вручную выше.';
      } else if (g.systemReason === 'unsupported') {
        glassAutoHint.textContent = 'Текущий браузер или устройство не поддерживает аппаратное размытие фона.';
      } else if (g.systemReason === 'low-end') {
        glassAutoHint.textContent = 'На устройстве с ограниченными ресурсами стекло в режиме «Авто» выключено для высокой плавности; при желании выберите «Мягкое» или «Жидкое» вручную.';
      } else if (g.systemReason === 'no-system-glass') {
        glassAutoHint.textContent = 'Текущая ОС или браузер не сообщает о системном стекле — по умолчанию выключено. Можно включить «Мягкое» или «Жидкое» вручную выше.';
      } else if (g.systemReason === 'android-legacy') {
        glassAutoHint.textContent = 'На Android ниже 12 в режиме «Авто» стекло выключено; при желании выберите «Мягкое» или «Жидкое» вручную.';
      } else {
        glassAutoHint.textContent = g.platform === 'android'
          ? 'В системе Android выключено размытие окон (или активна экономия заряда) — стекло автоматически отключено.'
          : g.platform === 'windows'
            ? 'В Windows отключены «Эффекты прозрачности» — стекло автоматически отключено.'
            : g.platform === 'linux'
              ? 'В текущем окружении Linux не активно системное размытие композитора — стекло автоматически выключено (можно включить вручную выше).'
              : `В системе ${platName} включено понижение прозрачности или высокая контрастность — стекло автоматически отключено.`;
      }
    } else {
      glassAutoHint.hidden = true;
    }
    slidersBox.hidden = !g.active;
    tintBox.hidden = !g.active;
    sliderRefs.forEach(({ spec, inp, num }) => {
      inp.value = String(g[spec.key]);
      num.textContent = spec.fmt(g[spec.key]);
    });
    tintNameEl.textContent = tintLabel;
    const isCustomTint = g.tint !== 'none' && !tintPreset;
    tintSwatches.forEach((sw) => sw.classList.toggle('on', sw.dataset.tint === g.tint));
    customSwatch.classList.toggle('on', isCustomTint);
    if (g.tint !== 'none') {
      customColorInput.value = g.tint;
      customSwatch.style.setProperty('--sw', g.tint);
    } else {
      customSwatch.style.removeProperty('--sw');
    }
    tintStrengthRow.hidden = g.tint === 'none';
    tintStrengthInp.value = String(g.tintStrength);
    tintStrengthVal.textContent = `${g.tintStrength}%`;
  };
  paintGlass();

  glassCard = fold({
    cls: 'glass-control',
    iconName: 'ic_preference_appearance',
    title: 'Режим «Жидкое стекло»',
    subEl: glassSub,
    headEnd: [glassReset],
    initialOpen: false,
    body: [
      h('div', { class: 'scale-sub' }, 'Прозрачное стекло для панелей, кнопок, карточек и плеера — бесцветное по умолчанию, с сохранением цвета цветных кнопок'),
      h('div', { class: 'scale-presets glass-presets' }, ...glassPresetBtns),
      glassAutoHint,
      slidersBox,
      tintBox,
    ],
  });
  const onGlassExternalChange = () => {
    if (localGlassWrite) return;
    if (!glassCard.isConnected) { window.removeEventListener('glass-changed', onGlassExternalChange); return; }
    paintGlass();
  };
  window.addEventListener('glass-changed', onGlassExternalChange);
  onCleanup?.(() => window.removeEventListener('glass-changed', onGlassExternalChange));

  // --- 2. Панель навигации и её кнопки ---
  const navTabsSub = h('div', { class: 'sub' });
  const paintNavTabsSub = () => {
    const cfg = getNavConfig();
    const vis = cfg.filter((x) => !x.hidden).map((x) => x.label || t(x.titleKey));
    navTabsSub.textContent = vis.join(' · ');
  };
  paintNavTabsSub();

  const navSub = h('div', { class: 'sub' });
  const paintNavSub = () => { navSub.textContent = NAV_LABELS[getNavLayout()] || getNavLayout(); };
  paintNavSub();
  const navItem = h('div', {
    class: 'menu-item',
    onclick: () => {
      const allowed = allowedNavLayouts(isTvModeActive());
      const cur = getNavLayout();
      sheet('Стиль панели навигации', allowed.map((id) => ({
        label: NAV_LABELS[id] || id,
        sub: NAV_DESC[id],
        checked: id === cur,
        onClick: () => { setNavLayout(id); paintNavSub(); paintNavTabsSub(); },
      })));
    },
  }, icon('ic_preference_appearance'), h('div', { class: 'grow' }, h('div', null, 'Стиль панели навигации'), navSub));

  const navTabsItem = h('div', {
    class: 'menu-item',
    onclick: () => navTabsEditorDialog(paintNavTabsSub),
  }, icon('ic_tune_variant'), h('div', { class: 'grow' }, h('div', null, 'Кнопки панели навигации'), navTabsSub));

  // --- 3. Масштаб и плотность интерфейса ---
  const scaleSub = h('div', { class: 'sub' });
  const scaleInput = h('input', { type: 'range', class: 'scale-slider', min: 80, max: 130, step: 5, value: getUiScale(), 'aria-label': 'Общий масштаб интерфейса' });
  const scaleReset = h('button', {
    class: 'scale-reset', type: 'button', title: 'Сбросить масштаб до 100%',
    onclick: (e) => { e.stopPropagation(); updateScale(100); },
  }, 'Сброс');
  const presets = [85, 100, 115, 125].map((p) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pct: String(p) }, onclick: () => updateScale(p),
  }, `${p}%`));
  const paintScale = (s) => {
    scaleSub.textContent = `${s}%`;
    scaleInput.value = String(s);
    scaleReset.hidden = s === 100;
    presets.forEach((b) => b.classList.toggle('on', Number(b.dataset.pct) === s));
  };
  const updateScale = (v) => { const s = setUiScale(v); paintScale(s); };
  smoothRange(scaleInput, (v) => updateScale(Number(v)));
  paintScale(getUiScale());
  const scaleCard = fold({
    iconName: 'ic_tune_variant',
    title: 'Общий масштаб интерфейса',
    subEl: scaleSub,
    headEnd: [scaleReset],
    initialOpen: false,
    body: [
      h('div', { class: 'scale-sub' }, 'Масштабирует весь интерфейс; видеоплеер всегда остаётся в исходном разрешении 1:1'),
      h('div', { class: 'scale-bar' },
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Уменьшить масштаб', onclick: () => updateScale(getUiScale() - 5) }, '−'),
        scaleInput,
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Увеличить масштаб', onclick: () => updateScale(getUiScale() + 5) }, '+')),
      h('div', { class: 'scale-presets' }, ...presets),
    ],
  });

  // Гибкий размер панели навигации (75%–135% с шагом 5% + быстрые пресеты)
  const navSizeSub = h('div', { class: 'sub' });
  const navScaleInput = h('input', {
    type: 'range', class: 'scale-slider',
    min: NAV_SCALE_MIN, max: NAV_SCALE_MAX, step: NAV_SCALE_STEP,
    value: getNavScale(), 'aria-label': 'Размер панели навигации',
  });
  const navScaleReset = h('button', {
    class: 'scale-reset', type: 'button', title: 'Сбросить размер панели до 100%',
    onclick: (e) => { e.stopPropagation(); updateNavScale(100); },
  }, 'Сброс');
  const navScaleBtns = NAV_SCALE_PRESETS.map(([pct, lbl]) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pct: String(pct) },
    onclick: () => updateNavScale(pct),
  }, `${lbl} ${pct}%`));
  const paintNavScale = (s) => {
    const matched = NAV_SCALE_PRESETS.find(([p]) => p === s);
    navSizeSub.textContent = matched ? `${matched[1]} · ${s}%` : `${s}%`;
    navScaleInput.value = String(s);
    navScaleReset.hidden = s === 100;
    navScaleBtns.forEach((b) => b.classList.toggle('on', Number(b.dataset.pct) === s));
  };
  const updateNavScale = (v) => { const s = setNavScale(v); paintNavScale(s); };
  smoothRange(navScaleInput, (v) => updateNavScale(Number(v)));
  paintNavScale(getNavScale());
  const navSizeCard = fold({
    iconName: 'ic_tune',
    title: 'Размер панели навигации',
    subEl: navSizeSub,
    headEnd: [navScaleReset],
    initialOpen: false,
    body: [
      h('div', { class: 'scale-sub' }, 'Точно настраивает высоту, иконки и отступы панели навигации независимо от общего масштаба интерфейса'),
      h('div', { class: 'scale-bar' },
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Уменьшить панель навигации', onclick: () => updateNavScale(getNavScale() - NAV_SCALE_STEP) }, '−'),
        navScaleInput,
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Увеличить панель навигации', onclick: () => updateNavScale(getNavScale() + NAV_SCALE_STEP) }, '+')),
      h('div', { class: 'scale-presets nav-scale-presets' }, ...navScaleBtns),
    ],
  });

  // Гибкий размер карточек аниме (65%–145% с шагом 5% + быстрые пресеты)
  const cardSizeSub = h('div', { class: 'sub' });
  const cardScaleInput = h('input', {
    type: 'range', class: 'scale-slider',
    min: CARD_SCALE_MIN, max: CARD_SCALE_MAX, step: CARD_SCALE_STEP,
    value: getCardScale(), 'aria-label': 'Размер карточек аниме',
  });
  const cardScaleReset = h('button', {
    class: 'scale-reset', type: 'button', title: 'Сбросить размер карточек до 100%',
    onclick: (e) => { e.stopPropagation(); updateCardScale(100); },
  }, 'Сброс');
  const cardScaleBtns = CARD_SCALE_PRESETS.map(([pct, lbl]) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pct: String(pct) },
    onclick: () => updateCardScale(pct),
  }, `${lbl} ${pct}%`));
  const paintCardScale = (s) => {
    const matched = CARD_SCALE_PRESETS.find(([p]) => p === s);
    cardSizeSub.textContent = matched ? `${matched[1]} · ${s}%` : `${s}%`;
    cardScaleInput.value = String(s);
    cardScaleReset.hidden = s === 100;
    cardScaleBtns.forEach((b) => b.classList.toggle('on', Number(b.dataset.pct) === s));
  };
  const updateCardScale = (v) => { const s = setCardScale(v); paintCardScale(s); };
  smoothRange(cardScaleInput, (v) => updateCardScale(Number(v)));
  paintCardScale(getCardScale());
  const cardSizeCard = fold({
    iconName: 'ic_preference_appearance',
    title: 'Размер карточек аниме',
    subEl: cardSizeSub,
    headEnd: [cardScaleReset],
    initialOpen: false,
    body: [
      h('div', { class: 'scale-sub' }, 'Гибко настраивает ширину постеров, число колонок и текст карточек в сетке, лентах и списках независимо от общего масштаба'),
      h('div', { class: 'scale-bar' },
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Уменьшить карточки', onclick: () => updateCardScale(getCardScale() - CARD_SCALE_STEP) }, '−'),
        cardScaleInput,
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Увеличить карточки', onclick: () => updateCardScale(getCardScale() + CARD_SCALE_STEP) }, '+')),
      h('div', { class: 'scale-presets nav-scale-presets' }, ...cardScaleBtns),
    ],
  });

  // --- 4. Сезонное оформление (все 4 сезона: Зима, Весна, Лето, Осень) ---
  const seasonSub = h('div', { class: 'sub' });
  const seasonBtns = SEASON_MODES.map((m) => h('button', {
    class: 'scale-chip',
    type: 'button',
    dataset: { season: m },
    title: SEASON_LABELS[m],
    onclick: () => { setSeasonMode(m); paintSeason(); },
  }, SEASON_SHORT[m]));
  const seasonDesc = h('div', { class: 'scale-sub' });
  const paintSeason = () => {
    const mode = getSeasonMode();
    const active = getActiveSeason();
    const curAuto = SEASON_NAMES[detectSeason()];
    if (mode === 'auto') {
      seasonSub.textContent = `Авто · сейчас ${curAuto}`;
      seasonDesc.textContent = `Сейчас автоматически включён сезон «${curAuto}». Все эффекты работают только на GPU и автоматически ставятся на паузу в плеере.`;
    } else if (mode === 'off') {
      seasonSub.textContent = 'Выключено';
      seasonDesc.textContent = 'Сезонные эффекты отключены.';
    } else {
      seasonSub.textContent = SEASON_NAMES[active] || SEASON_SHORT[mode];
      seasonDesc.textContent = `${SEASON_LABELS[mode]}. Работает плавно на GPU и не мешает управлению.`;
    }
    seasonBtns.forEach((b) => b.classList.toggle('on', b.dataset.season === mode));
  };
  paintSeason();
  const seasonCard = fold({
    cls: 'season-control',
    iconName: 'ic_star_rate',
    title: 'Сезонное оформление',
    subEl: seasonSub,
    initialOpen: false,
    body: [
      seasonDesc,
      h('div', { class: 'scale-presets season-presets' }, ...seasonBtns),
    ],
  });

  // --- 5. Кастомизация панели «Продолжить просмотр» ---
  const qcSub = h('div', { class: 'sub' });
  const qcReset = h('button', {
    class: 'scale-reset', type: 'button', title: 'Сбросить настройки панели «Продолжить просмотр»',
    onclick: (e) => { e.stopPropagation(); resetQuickContinueSettings(); paintQc(); },
  }, 'Сброс');
  const qcEnabledCb = h('input', { type: 'checkbox' });
  const qcPinCb = h('input', { type: 'checkbox' });
  const qcPosBtns = QUICK_CONTINUE_POSITIONS.map(([id, lbl]) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pos: id },
    onclick: () => { setQuickContinuePos(id); paintQc(); },
  }, lbl));
  const qcScaleInput = h('input', {
    type: 'range', class: 'scale-slider',
    min: QUICK_CONTINUE_SCALE_MIN, max: QUICK_CONTINUE_SCALE_MAX, step: QUICK_CONTINUE_SCALE_STEP,
    value: getQuickContinueScale(), 'aria-label': 'Размер панели «Продолжить просмотр»',
  });
  const qcScaleBtns = QUICK_CONTINUE_SCALE_PRESETS.map(([pct, lbl]) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pct: String(pct) },
    onclick: () => { setQuickContinueScale(pct); paintQc(); },
  }, `${lbl} ${pct}%`));
  const qcScaleLabel = h('div', { class: 'quick-ctrl-label' });
  const qcOptsWrap = h('div', { class: 'quick-opts-dim' });
  const paintQc = () => {
    const on = !!prefs.get('QUICK_CONTINUE');
    const pos = getQuickContinuePos();
    const scale = getQuickContinueScale();
    const pinned = isQuickContinuePinned();
    const posLbl = (QUICK_CONTINUE_POSITIONS.find(([k]) => k === pos) || QUICK_CONTINUE_POSITIONS[0])[1];
    qcEnabledCb.checked = on;
    qcPinCb.checked = pinned;
    qcScaleInput.value = String(scale);
    qcScaleLabel.textContent = `Размер капсулы: ${scale}% (не зависит от общего масштаба)`;
    qcOptsWrap.classList.toggle('off', !on);
    qcSub.textContent = on ? `${posLbl} · ${scale}% · ${pinned ? 'Закреплена' : 'Выезжает'}` : 'Выключена';
    qcReset.hidden = pos === 'auto' && scale === 100 && pinned === true;
    qcPosBtns.forEach((b) => b.classList.toggle('on', b.dataset.pos === pos));
    qcScaleBtns.forEach((b) => b.classList.toggle('on', Number(b.dataset.pct) === scale));
  };
  qcEnabledCb.onchange = () => {
    prefs.set('QUICK_CONTINUE', qcEnabledCb.checked);
    if (qcEnabledCb.checked) prefs.set('QUICK_CONTINUE_DISMISSED', '');
    window.dispatchEvent(new CustomEvent('quick-continue-changed'));
    paintQc();
  };
  qcPinCb.onchange = () => { setQuickContinuePinned(qcPinCb.checked); paintQc(); };
  smoothRange(qcScaleInput, (v) => { setQuickContinueScale(Number(v)); paintQc(); });
  qcOptsWrap.append(
    h('label', { class: 'quick-inline-toggle' },
      h('div', { class: 'grow' },
        h('div', { class: 'title' }, 'Закрепить на экране'),
        h('div', { class: 'sub' }, 'Если выключено — прячется в аккуратный язычок у края и выезжает по наведению, нажатию или свайпу')),
      h('span', { class: 'switch' }, qcPinCb, h('span'))),
    h('div', { class: 'quick-ctrl-label' }, 'Положение на экране'),
    h('div', { class: 'quick-pos-grid' }, ...qcPosBtns),
    qcScaleLabel,
    h('div', { class: 'scale-bar' },
      h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Уменьшить капсулу', onclick: () => { setQuickContinueScale(getQuickContinueScale() - QUICK_CONTINUE_SCALE_STEP); paintQc(); } }, '−'),
      qcScaleInput,
      h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Увеличить капсулу', onclick: () => { setQuickContinueScale(getQuickContinueScale() + QUICK_CONTINUE_SCALE_STEP); paintQc(); } }, '+')),
    h('div', { class: 'scale-presets nav-scale-presets' }, ...qcScaleBtns),
  );
  paintQc();
  const quickContinueCard = fold({
    iconName: 'ic_play_circle',
    title: 'Панель «Продолжить просмотр»',
    subEl: qcSub,
    headEnd: [qcReset],
    initialOpen: false,
    onToggle: (open) => {
      window.dispatchEvent(new CustomEvent('quick-continue-preview', { detail: { active: open } }));
    },
    body: [
      h('label', { class: 'quick-inline-toggle' },
        h('div', { class: 'grow' },
          h('div', { class: 'title' }, 'Показывать панель'),
          h('div', { class: 'sub' }, 'Последняя серия и запуск в один клик на всех платформах (крестик скрывает до новой серии)')),
        h('span', { class: 'switch' }, qcEnabledCb, h('span'))),
      qcOptsWrap,
    ],
  });
  window.addEventListener('quick-continue-changed', paintQc);
  onCleanup?.(() => {
    window.removeEventListener('quick-continue-changed', paintQc);
    window.dispatchEvent(new CustomEvent('quick-continue-preview', { detail: { active: false } }));
  });

  // --- 6. Кастомизация быстрой ленты закладок ---
  const qsSub = h('div', { class: 'sub' });
  const qsReset = h('button', {
    class: 'scale-reset', type: 'button', title: 'Сбросить настройки быстрой ленты закладок',
    onclick: (e) => { e.stopPropagation(); resetQuickStripSettings(); paintQs(); },
  }, 'Сброс');
  const qsEnabledCb = h('input', { type: 'checkbox' });
  const qsPinCb = h('input', { type: 'checkbox' });
  const qsListBtns = QUICK_STRIP_LISTS.map(([id, , dot]) => h('button', {
    class: 'scale-chip quick-list-chip', type: 'button', dataset: { list: id },
    onclick: () => {
      prefs.set('QUICK_STRIP_LIST', id);
      window.dispatchEvent(new CustomEvent('quick-strip-changed'));
      paintQs();
    },
  }, h('span', { class: 'dot', style: { background: dot } }), h('span', { class: 'ql-lbl' }, quickStripListLabel(id))));
  const qsPosBtns = QUICK_STRIP_POSITIONS.map(([id, lbl]) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pos: id },
    onclick: () => { setQuickStripPos(id); paintQs(); },
  }, lbl));
  const qsScaleInput = h('input', {
    type: 'range', class: 'scale-slider',
    min: QUICK_STRIP_SCALE_MIN, max: QUICK_STRIP_SCALE_MAX, step: QUICK_STRIP_SCALE_STEP,
    value: getQuickStripScale(), 'aria-label': 'Размер быстрой ленты закладок',
  });
  const qsScaleBtns = QUICK_STRIP_SCALE_PRESETS.map(([pct, lbl]) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pct: String(pct) },
    onclick: () => { setQuickStripScale(pct); paintQs(); },
  }, `${lbl} ${pct}%`));
  const qsScaleLabel = h('div', { class: 'quick-ctrl-label' });
  const qsOptsWrap = h('div', { class: 'quick-opts-dim' });
  const paintQs = () => {
    const on = !!prefs.get('QUICK_STRIP_ENABLED');
    const listId = String(prefs.get('QUICK_STRIP_LIST') || '1');
    const listLbl = quickStripListLabel(listId);
    const pos = getQuickStripPos();
    const scale = getQuickStripScale();
    const pinned = isQuickStripPinned();
    const posLbl = (QUICK_STRIP_POSITIONS.find(([k]) => k === pos) || QUICK_STRIP_POSITIONS[0])[1];
    qsEnabledCb.checked = on;
    qsPinCb.checked = pinned;
    qsScaleInput.value = String(scale);
    qsScaleLabel.textContent = `Размер ленты: ${scale}% (не зависит от общего масштаба)`;
    qsOptsWrap.classList.toggle('off', !on);
    qsSub.textContent = on ? `${listLbl} · ${posLbl} · ${scale}%${pinned ? ' · Закреплена' : ''}` : 'Выключена';
    qsReset.hidden = pos === 'auto' && scale === 100 && pinned === false;
    qsListBtns.forEach((b) => {
      b.classList.toggle('on', b.dataset.list === listId);
      const l = b.querySelector('.ql-lbl');
      if (l) l.textContent = quickStripListLabel(b.dataset.list);
    });
    qsPosBtns.forEach((b) => b.classList.toggle('on', b.dataset.pos === pos));
    qsScaleBtns.forEach((b) => b.classList.toggle('on', Number(b.dataset.pct) === scale));
  };
  qsEnabledCb.onchange = () => {
    prefs.set('QUICK_STRIP_ENABLED', qsEnabledCb.checked);
    window.dispatchEvent(new CustomEvent('quick-strip-changed'));
    paintQs();
  };
  qsPinCb.onchange = () => { setQuickStripPinned(qsPinCb.checked); paintQs(); };
  smoothRange(qsScaleInput, (v) => { setQuickStripScale(Number(v)); paintQs(); });
  qsOptsWrap.append(
    h('div', { class: 'quick-ctrl-label' }, 'Список закладок'),
    h('div', { class: 'quick-list-grid' }, ...qsListBtns),
    h('div', { class: 'quick-ctrl-label' }, 'Положение панели'),
    h('div', { class: 'scale-sub' }, '«Авто» сохраняет стандартное место для каждой панели навигации (боковая / верхняя / выезжающая слева, включая вертикальный телефон)'),
    h('div', { class: 'quick-pos-grid cols-5' }, ...qsPosBtns),
    h('label', { class: 'quick-inline-toggle' },
      h('div', { class: 'grow' },
        h('div', { class: 'title' }, 'Закрепить открытой'),
        h('div', { class: 'sub' }, 'Для выезжающей ленты (слева, справа, снизу или сверху); если выключено — скрывается в язычок у края')),
      h('span', { class: 'switch' }, qsPinCb, h('span'))),
    qsScaleLabel,
    h('div', { class: 'scale-bar' },
      h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Уменьшить ленту закладок', onclick: () => { setQuickStripScale(getQuickStripScale() - QUICK_STRIP_SCALE_STEP); paintQs(); } }, '−'),
      qsScaleInput,
      h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Увеличить ленту закладок', onclick: () => { setQuickStripScale(getQuickStripScale() + QUICK_STRIP_SCALE_STEP); paintQs(); } }, '+')),
    h('div', { class: 'scale-presets nav-scale-presets' }, ...qsScaleBtns),
  );
  paintQs();
  const quickStripCard = fold({
    iconName: 'ic_bookmarks',
    title: 'Быстрая лента закладок',
    subEl: qsSub,
    headEnd: [qsReset],
    initialOpen: false,
    onToggle: (open) => {
      window.dispatchEvent(new CustomEvent('quick-strip-preview', { detail: { active: open } }));
    },
    body: [
      h('label', { class: 'quick-inline-toggle' },
        h('div', { class: 'grow' },
          h('div', { class: 'title' }, 'Показывать быструю ленту'),
          h('div', { class: 'sub' }, 'Стеклянная полоса постеров выбранного списка — на ПК, планшетах и вертикальных телефонах')),
        h('span', { class: 'switch' }, qsEnabledCb, h('span'))),
      qsOptsWrap,
    ],
  });
  window.addEventListener('quick-strip-changed', paintQs);
  onCleanup?.(() => {
    window.removeEventListener('quick-strip-changed', paintQs);
    window.dispatchEvent(new CustomEvent('quick-strip-preview', { detail: { active: false } }));
  });

  return [
    cat('Тема и материал'),
    choice('ic_preference_night', 'Тема оформления', [['system', 'Как в системе'], ['light', 'Светлая'], ['dark', 'Тёмная']], theme, setTheme),
    glassCard,

    cat('Панель навигации'),
    navItem,
    navTabsItem,
    navSizeCard,
    toggle('ic_preference_appearance', 'Только значки в панели навигации', 'Скрывает подписи — в капсульном и плавающем доке останутся аккуратные круглые кнопки', 'COMPACT_NAV',
      () => applyLayout()),

    cat('Быстрый доступ'),
    quickContinueCard,
    quickStripCard,

    cat('Масштаб и сетка'),
    scaleCard,
    cardSizeCard,
    choice('ic_preference_appearance', 'Вид списков', [[0, 'Список'], [1, 'Сетка']], () => prefs.get('VIEW_TYPE') || 0, (v) => {
      prefs.set('VIEW_TYPE', v);
      window.dispatchEvent(new CustomEvent('view-type-changed', { detail: { viewType: v } }));
    }),

    cat('Стартовые экраны и профиль'),
    choice('ic_home', 'Вкладка Главной по умолчанию', homeTabTitles().map((l, i) => [i, l]),
      () => prefs.get('HOME_DEFAULT_PAGE') ?? 1, (v) => prefs.set('HOME_DEFAULT_PAGE', v)),
    choice('ic_bookmarks', 'Вкладка в закладках по умолчанию', ['Коллекции', 'История', 'Избранное', 'Смотрю', 'В планах', 'Просмотрено', 'Отложено', 'Брошено'].map((l, i) => [i, l]),
      () => prefs.get('BOOKMARKS_DEFAULT_PAGE') ?? 2, (v) => prefs.set('BOOKMARKS_DEFAULT_PAGE', v)),
    choice('ic_history', 'Время просмотра в профиле', [['days', 'Дни и часы'], ['hours', 'Часы']], () => prefs.get('WATCHED_TIME_FORMAT'), (v) => prefs.set('WATCHED_TIME_FORMAT', v)),

    cat('Плавность, ТВ и система'),
    toggle('ic_tune', 'Анимации интерфейса',
      'Плавные переходы по вкладкам, пружинный док, появление панелей и графиков',
      { get: () => getAnimationsEnabled(), set: (on) => setAnimationsEnabled(on) }),
    toggle('ic_preference_appearance', 'Упрощённые визуальные эффекты',
      'Отключает размытие фона (blur) и декоративные тени для слабых устройств',
      'REDUCED_FX', (on) => {
        document.documentElement.classList.toggle('reduced-fx', !!on);
        try { localStorage.setItem('anixart.reducedfx.resolved', on ? '1' : '0'); } catch { /* ignore */ }
        window.dispatchEvent(new CustomEvent('effects-changed', { detail: { reducedFx: !!on } }));
      }),
    toggle('ic_tune', 'Режим Android TV',
      'D-pad навигация с пульта и крупные сетки (на Android TV включается автоматически)',
      { get: () => isTvModeActive(), set: (on) => { setTvMode(on ? 'on' : 'off'); paintNavSub(); paintNavTabsSub(); } }),
    toggle('ic_info_outline', 'Подсказки пульта ТВ',
      'Компактная строка подсказок кнопок пульта внизу экрана в режиме Android TV',
      'TV_HINTS', (on) => {
        document.documentElement.classList.toggle('no-tv-hints', !on);
        window.dispatchEvent(new CustomEvent('tv-hints-changed'));
      }),
    window.anixartNative?.appIcon ? choice('ic_home', 'Значок приложения', [['default', 'Основной'], ['light', 'Светлый'], ['carmine', 'Карминовый']],
      () => window.anixartNative.appIcon.get(), (v) => { window.anixartNative.appIcon.set(v); toast('Значок на рабочем столе сменится через несколько секунд'); }) : null,

    cat('Сезонное оформление'),
    seasonCard,
  ];
}

function playerUiCard(onCleanup) {
  const subEl = h('div', { class: 'sub' });
  const resetBtn = h('button', {
    class: 'scale-reset', type: 'button', title: 'Сбросить интерфейс плеера к «Авто»',
    onclick: (e) => { e.stopPropagation(); resetPlayerUi(); paint(); },
  }, 'Сброс');

  // Живой мини-предпросмотр плеера (16:9) — наглядно показывает раскладку, масштаб, центр, капсулы и шкалу
  const pvTopChips = h('div', { class: 'pui-pv-chips' },
    h('span', { class: 'pui-pv-chip' }, 'AniLibria'),
    h('span', { class: 'pui-pv-chip' }, '12 с.'));
  const pvTopRight = h('div', { class: 'pui-pv-icons' },
    h('i', { class: 'pui-pv-dot', dataset: { k: 'party' } }),
    h('i', { class: 'pui-pv-dot', dataset: { k: 'lock' } }),
    h('i', { class: 'pui-pv-dot', dataset: { k: 'mini' } }));
  const pvTop = h('div', { class: 'pui-pv-top' },
    h('div', { class: 'pui-pv-left' },
      h('i', { class: 'pui-pv-dot is-back' }),
      h('div', { class: 'pui-pv-title' }, h('b', null, 'Аниме · 12 серия'), h('span', null, 'AniLibria'))),
    pvTopChips,
    pvTopRight);
  const pvCenter = h('div', { class: 'pui-pv-center' },
    h('span', { class: 'pui-pv-cbtn sm', dataset: { ck: 'prev' } }, '⏮'),
    h('span', { class: 'pui-pv-cbtn md', dataset: { ck: 'rew' } }, '−10'),
    h('span', { class: 'pui-pv-cbtn lg', dataset: { ck: 'play' } }, '▶'),
    h('span', { class: 'pui-pv-cbtn md', dataset: { ck: 'fwd' } }, '+10'),
    h('span', { class: 'pui-pv-cbtn sm', dataset: { ck: 'next' } }, '⏭'));
  const pvSeek = h('div', { class: 'pui-pv-seek' }, h('span', { class: 'pui-pv-seek-fill' }, h('i')));
  const pvBottomChips = h('div', { class: 'pui-pv-bchips' },
    h('span', { class: 'pui-pv-chip' }, 'AniLibria'),
    h('span', { class: 'pui-pv-chip' }, '12 с.'));
  const pvBarLeft = h('div', { class: 'pui-pv-bar-g pui-pv-cap-left' },
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'prev' } }),
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'step' } }),
    h('i', { class: 'pui-pv-dot is-play', dataset: { bk: 'play' } }),
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'step2' } }),
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'next' } }));
  const pvBarRight = h('div', { class: 'pui-pv-bar-g pui-pv-cap-right' },
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'vol' } }),
    h('span', { class: 'pui-pv-time' }, '08:14 / 23:40'),
    h('span', { class: 'pui-pv-pill', dataset: { bk: 'speed' } }, '1x'),
    h('i', { class: 'pui-pv-dot is-gear' }),
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'fit' } }),
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'pip' } }),
    h('i', { class: 'pui-pv-dot', dataset: { bk: 'fs' } }));
  const pvBar = h('div', { class: 'pui-pv-bar' }, pvBarLeft, h('span', { class: 'pui-pv-grow' }), pvBarRight);
  const pvBottom = h('div', { class: 'pui-pv-bottom' }, pvBottomChips, pvSeek, pvBar);
  const pvMiniLine = h('div', { class: 'pui-pv-miniprog' }, h('span'));
  const preview = h('div', { class: 'pui-preview', 'aria-label': 'Предпросмотр интерфейса плеера' },
    pvTop, pvCenter, pvBottom, pvMiniLine);

  const presetDesc = h('div', { class: 'scale-sub pui-preset-desc' });
  const presetBtns = PLAYER_PRESETS.map((p) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { preset: p.id }, title: p.desc,
    onclick: () => { setPlayerUiPreset(p.id); paint(); },
  }, p.short));

  // Размер кнопок и элементов плеера (75%–135%)
  const scaleLabel = h('div', { class: 'quick-ctrl-label' });
  const scaleInp = h('input', {
    type: 'range', class: 'scale-slider',
    min: PLAYER_UI_SCALE_MIN, max: PLAYER_UI_SCALE_MAX, step: PLAYER_UI_SCALE_STEP,
    value: getPlayerUi().scale, 'aria-label': 'Размер кнопок плеера',
  });
  const scaleQuickBtns = [85, 100, 115, 130].map((pct) => h('button', {
    class: 'scale-chip', type: 'button', dataset: { pct: String(pct) },
    onclick: () => { patchPlayerUi({ scale: pct }); paint(); },
  }, `${pct}%`));
  bindSmoothRange(scaleInp, (v) => { patchPlayerUi({ scale: Number(v) }); paint(); }, undefined, onCleanup);

  const makeChoiceGroup = (label, options, key, cols = 2) => {
    const btns = options.map(([val, lbl]) => h('button', {
      class: 'scale-chip pui-opt', type: 'button', dataset: { val: String(val) },
      onclick: () => { patchPlayerUi({ [key]: typeof val === 'number' ? Number(val) : val }); paint(); },
    }, lbl));
    return {
      key,
      btns,
      el: h('div', { class: 'pui-group' },
        h('div', { class: 'quick-ctrl-label' }, label),
        h('div', { class: `pui-grid cols-${cols}` }, ...btns)),
    };
  };

  const groups = {
    centerMode: makeChoiceGroup('Центральные кнопки', PLAYER_CENTER_MODES, 'centerMode', 2),
    bottomLayout: makeChoiceGroup('Нижняя панель', PLAYER_BOTTOM_LAYOUTS, 'bottomLayout', 2),
    topStyle: makeChoiceGroup('Верхняя шапка', PLAYER_TOP_STYLES, 'topStyle', 3),
    chipsPos: makeChoiceGroup('Озвучка и выбор серии', PLAYER_CHIPS_POSITIONS, 'chipsPos', 2),
    seekPos: makeChoiceGroup('Положение шкалы перемотки', PLAYER_SEEK_POSITIONS, 'seekPos', 3),
    seekHeight: makeChoiceGroup('Толщина шкалы', PLAYER_SEEK_HEIGHTS, 'seekHeight', 3),
    tapAction: makeChoiceGroup('Одиночное нажатие на видео', PLAYER_TAP_ACTIONS, 'tapAction', 1),
    hideDelay: makeChoiceGroup('Автоскрытие панели', PLAYER_HIDE_DELAYS, 'hideDelay', 3),
    dimLevel: makeChoiceGroup('Затемнение под панелями', PLAYER_DIM_LEVELS, 'dimLevel', 3),
  };

  const miniProgCb = h('input', { type: 'checkbox' });
  miniProgCb.onchange = () => { patchPlayerUi({ miniProgress: miniProgCb.checked }); paint(); };
  const miniProgRow = h('label', { class: 'quick-inline-toggle' },
    h('div', { class: 'grow' },
      h('div', { class: 'title' }, 'Тонкая линия прогресса'),
      h('div', { class: 'sub' }, 'Остаётся у нижнего края, когда интерфейс плеера скрыт')),
    h('span', { class: 'switch' }, miniProgCb, h('span')));

  const btnCbs = new Map();
  const btnToggles = PLAYER_BUTTON_META.map(([key, lbl]) => {
    const cb = h('input', { type: 'checkbox' });
    cb.onchange = () => { setPlayerUiButton(key, cb.checked); paint(); };
    btnCbs.set(key, cb);
    return h('label', { class: 'pui-toggle' },
      h('span', { class: 'pui-toggle-lbl' }, lbl),
      h('span', { class: 'switch' }, cb, h('span')));
  });

  // --- Мои шаблоны, синхронизация с аккаунтом и экспорт/импорт ---
  const tplNameInput = h('input', {
    type: 'text', class: 'pui-input', maxlength: 40,
    placeholder: 'Название нового шаблона…', 'aria-label': 'Название нового шаблона',
  });
  const saveTplBtn = h('button', {
    class: 'scale-chip on pui-save-btn', type: 'button',
    onclick: () => {
      const name = tplNameInput.value.trim();
      if (!name) { toast('Введите название шаблона'); tplNameInput.focus(); return; }
      const entry = savePlayerTemplate(name, getPlayerUi());
      if (!entry) return;
      applyPlayerTemplate(entry.id);
      tplNameInput.value = '';
      toast(`Шаблон «${entry.name}» сохранён`);
      paint();
    },
  }, 'Сохранить');
  tplNameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveTplBtn.click(); } });
  const tplListEl = h('div', { class: 'pui-tpl-list' });
  const syncStatusEl = h('div', { class: 'sub' });
  const syncNowBtn = h('button', {
    class: 'scale-chip', type: 'button',
    onclick: async () => {
      syncNowBtn.disabled = true;
      const r = await syncPlayerUiNow();
      syncNowBtn.disabled = false;
      if (r.ok) toast('Настройки и шаблоны плеера синхронизированы');
      else if (r.reason === 'auth') toast('Войдите в аккаунт для синхронизации между устройствами');
      else if (r.reason === 'disabled') toast('Включите «Синхронизация истории» в разделе Аккаунт');
      else toast('Не удалось синхронизировать — попробуем позже автоматически');
      paintSync();
    },
  }, 'Синхронизировать сейчас');

  const fileInp = h('input', {
    type: 'file', accept: '.json,application/json,.txt,text/plain', hidden: true,
    onchange: async () => {
      const file = fileInp.files?.[0];
      fileInp.value = '';
      if (!file) return;
      if (file.size > 128 * 1024) { toast('Файл шаблона слишком большой'); return; }
      try {
        const text = await file.text();
        const res = importPlayerUiBundle(text, { applyActive: true });
        toast(`Импортировано: ${res.count ? `${res.count} шабл.` : 'конфигурация плеера'}`);
        paint();
      } catch (e) {
        toast(e?.message || 'Не удалось импортировать шаблон');
      }
    },
  });

  async function copyShareCode() {
    const code = exportPlayerUiBundle({ includeTemplates: true, compactCode: true });
    try {
      await navigator.clipboard.writeText(code);
      toast('Код шаблона NX1 скопирован в буфер обмена');
    } catch {
      const box = h('textarea', { class: 'pui-code-area', readonly: true }, code);
      dialog({
        title: 'Код шаблона (NX1)',
        content: [h('p', { class: 'sub' }, 'Скопируйте этот код и вставьте на другом устройстве:'), box],
        actions: [{ label: 'Закрыть', primary: true }],
      });
      setTimeout(() => { box.focus(); box.select(); }, 30);
    }
  }

  function downloadJsonBundle() {
    const json = exportPlayerUiBundle({ includeTemplates: true, compactCode: false });
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `navix-player-templates-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Файл шаблонов сохранён');
  }

  function openPasteImportDialog() {
    const area = h('textarea', {
      class: 'pui-code-area',
      placeholder: 'Вставьте код NX1:... или JSON файл настроек плеера',
    });
    const d = dialog({
      title: 'Импорт шаблонов плеера',
      content: [h('p', { class: 'sub' }, 'Поддерживается код NX1 и JSON-экспорт NavixOne. Существующие шаблоны сохранятся.'), area],
      actions: [
        { label: 'Отмена' },
        {
          label: 'Импортировать',
          primary: true,
          close: false,
          onClick: () => {
            try {
              const res = importPlayerUiBundle(area.value, { applyActive: true });
              d.close();
              toast(`Импортировано: ${res.count ? `${res.count} шабл.` : 'настройки плеера'}`);
              paint();
            } catch (e) {
              toast(e?.message || 'Ошибка формата шаблона');
            }
          },
        },
      ],
    });
    setTimeout(() => area.focus(), 30);
  }

  // Компактные внутренние вкладки кастомайзера (удобно на телефоне и ПК — без длинной простыни)
  const SUBTABS = [
    ['presets', 'Пресеты'],
    ['layout', 'Раскладка'],
    ['buttons', 'Кнопки'],
    ['gestures', 'Жесты'],
    ['templates', 'Шаблоны'],
  ];
  let activeSub = 'presets';
  const subBtns = new Map();
  const subPanes = {
    presets: h('div', { class: 'pui-pane' },
      h('div', { class: 'quick-ctrl-label' }, 'Готовые пресеты'),
      h('div', { class: 'pui-presets' }, ...presetBtns),
      presetDesc,
      scaleLabel,
      h('div', { class: 'scale-bar' },
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Уменьшить кнопки плеера', onclick: () => { patchPlayerUi({ scale: getPlayerUi().scale - PLAYER_UI_SCALE_STEP }); paint(); } }, '−'),
        scaleInp,
        h('button', { class: 'scale-step', type: 'button', 'aria-label': 'Увеличить кнопки плеера', onclick: () => { patchPlayerUi({ scale: getPlayerUi().scale + PLAYER_UI_SCALE_STEP }); paint(); } }, '+')),
      h('div', { class: 'scale-presets' }, ...scaleQuickBtns)),
    layout: h('div', { class: 'pui-pane' },
      groups.bottomLayout.el,
      groups.centerMode.el,
      groups.topStyle.el,
      groups.chipsPos.el,
      groups.seekPos.el,
      groups.seekHeight.el,
      groups.dimLevel.el,
      miniProgRow),
    buttons: h('div', { class: 'pui-pane' },
      h('div', { class: 'pui-quick-row' },
        h('span', { class: 'quick-ctrl-label' }, 'Кнопки на панелях'),
        h('div', { class: 'pui-quick-btns' },
          h('button', { class: 'scale-chip', type: 'button', onclick: () => { patchPlayerUi({ buttons: Object.fromEntries(PLAYER_BUTTON_META.map(([k]) => [k, true])) }); paint(); } }, 'Все'),
          h('button', { class: 'scale-chip', type: 'button', onclick: () => { patchPlayerUi({ buttons: Object.fromEntries(PLAYER_BUTTON_META.map(([k]) => [k, k === 'fullscreen' || k === 'lock'])) }); paint(); } }, 'Минимум'))),
      h('div', { class: 'pui-toggles' }, ...btnToggles)),
    gestures: h('div', { class: 'pui-pane' },
      groups.tapAction.el,
      groups.hideDelay.el),
    templates: h('div', { class: 'pui-pane' },
      h('div', { class: 'quick-ctrl-label' }, 'Сохранить текущий вид как шаблон'),
      h('div', { class: 'pui-tpl-create' }, tplNameInput, saveTplBtn),
      h('div', { class: 'quick-ctrl-label' }, 'Мои шаблоны'),
      tplListEl,
      h('div', { class: 'pui-sync-box' },
        h('div', { class: 'grow' },
          h('div', { class: 'title' }, 'Синхронизация с аккаунтом'),
          syncStatusEl),
        syncNowBtn),
      h('div', { class: 'quick-ctrl-label' }, 'Экспорт и импорт между устройствами'),
      h('div', { class: 'pui-io-grid' },
        h('button', { class: 'scale-chip pui-opt', type: 'button', onclick: copyShareCode }, 'Копировать код NX1'),
        h('button', { class: 'scale-chip pui-opt', type: 'button', onclick: openPasteImportDialog }, 'Вставить код / JSON'),
        h('button', { class: 'scale-chip pui-opt', type: 'button', onclick: downloadJsonBundle }, 'Экспорт JSON'),
        h('button', { class: 'scale-chip pui-opt', type: 'button', onclick: () => fileInp.click() }, 'Импорт из файла'),
        fileInp)),
  };

  const setSubTab = (id) => {
    activeSub = id;
    for (const [k, btn] of subBtns) btn.classList.toggle('on', k === id);
    for (const [k, pane] of Object.entries(subPanes)) pane.hidden = k !== id;
  };
  const subBar = h('div', { class: 'pui-subtabs', role: 'tablist' },
    ...SUBTABS.map(([id, lbl]) => {
      const b = h('button', {
        class: 'pui-subtab', type: 'button', role: 'tab',
        onclick: () => setSubTab(id),
      }, lbl);
      subBtns.set(id, b);
      return b;
    }));

  const paintSync = () => {
    const info = getPlayerUiSyncInfo();
    if (!info.loggedIn) syncStatusEl.textContent = 'Войдите в аккаунт, чтобы шаблоны автоматически переносились на все ваши устройства';
    else if (!info.enabled) syncStatusEl.textContent = 'Включите «Синхронизация истории» в разделе Аккаунт для автообмена между устройствами';
    else if (info.lastSyncAt) syncStatusEl.textContent = `Синхронизировано · ${new Date(info.lastSyncAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    else syncStatusEl.textContent = 'Аккаунт подключён — шаблоны синхронизируются автоматически';
  };

  const paintTemplates = (cfg) => {
    const list = listPlayerTemplates();
    if (!list.length) {
      tplListEl.replaceChildren(h('div', { class: 'pui-tpl-empty sub' }, 'Пока нет сохранённых шаблонов. Настройте кнопки или раскладку и сохраните свой первый шаблон выше.'));
      return;
    }
    tplListEl.replaceChildren(...list.map((tpl) => {
      const active = cfg.preset === 'custom' && cfg.templateId === tpl.id;
      const layoutLabel = PLAYER_BOTTOM_LAYOUTS.find(([k]) => k === tpl.cfg.bottomLayout)?.[1] || tpl.cfg.bottomLayout;
      return h('div', { class: `pui-tpl-row ${active ? 'on' : ''}` },
        h('div', { class: 'grow pui-tpl-meta' },
          h('div', { class: 'pui-tpl-name' }, h('span', { class: 'pui-tpl-title' }, tpl.name), active ? h('span', { class: 'pui-tpl-badge' }, 'Активен') : null),
          h('div', { class: 'sub' }, `${layoutLabel} · ${tpl.cfg.scale}%`)),
        h('div', { class: 'pui-tpl-actions' },
          h('button', {
            class: `scale-chip ${active ? 'on' : ''}`, type: 'button',
            onclick: () => { applyPlayerTemplate(tpl.id); toast(`Применён шаблон «${tpl.name}»`); paint(); },
          }, active ? 'Активен' : 'Применить'),
          h('button', {
            class: 'icon-btn pui-tpl-ic', type: 'button', title: 'Перезаписать текущими настройками',
            onclick: () => { savePlayerTemplate(tpl.name, getPlayerUi(), tpl.id); applyPlayerTemplate(tpl.id); toast(`Шаблон «${tpl.name}» обновлён`); paint(); },
          }, icon('ic_check_circle_outline', 'sm')),
          h('button', {
            class: 'icon-btn pui-tpl-ic', type: 'button', title: 'Переименовать',
            onclick: async () => {
              const nextName = await prompt('Название шаблона', { value: tpl.name });
              if (!nextName || !nextName.trim()) return;
              renamePlayerTemplate(tpl.id, nextName.trim());
              paint();
            },
          }, icon('ic_edit_outline', 'sm')),
          h('button', {
            class: 'icon-btn pui-tpl-ic danger', type: 'button', title: 'Удалить шаблон',
            onclick: async () => {
              if (!(await confirmDialog('Удалить шаблон?', `Шаблон «${tpl.name}» будет удалён с устройства и при следующей синхронизации.`))) return;
              deletePlayerTemplate(tpl.id);
              paint();
            },
          }, icon('ic_trash_outline', 'sm'))));
    }));
  };

  const paint = () => {
    const cfg = getPlayerUi();
    const b = cfg.buttons || {};
    subEl.textContent = playerUiSummary(cfg);
    resetBtn.hidden = cfg.preset === 'auto';
    presetBtns.forEach((btn) => btn.classList.toggle('on', btn.dataset.preset === cfg.preset));
    if (cfg.preset === 'custom') {
      presetDesc.textContent = cfg.templateName
        ? `Активный шаблон «${cfg.templateName}» — изменения сразу применяются к плееру.`
        : 'Свой набор настроек — при желании сохраните его во вкладке «Шаблоны» для быстрого переключения и переноса.';
    } else {
      presetDesc.textContent = PLAYER_PRESET_MAP[cfg.preset]?.desc || '';
    }
    scaleInp.value = String(cfg.scale);
    scaleLabel.textContent = `Размер кнопок и подписей: ${cfg.scale}%`;
    scaleQuickBtns.forEach((btn) => btn.classList.toggle('on', Number(btn.dataset.pct) === cfg.scale));
    Object.entries(groups).forEach(([key, g]) => {
      const cur = String(cfg[key]);
      g.btns.forEach((btn) => btn.classList.toggle('on', btn.dataset.val === cur));
    });
    miniProgCb.checked = !!cfg.miniProgress;
    btnCbs.forEach((cb, key) => { cb.checked = !!b[key]; });
    paintTemplates(cfg);
    paintSync();

    // Обновляем живой предпросмотр
    preview.dataset.preset = cfg.preset;
    preview.dataset.top = cfg.topStyle;
    preview.dataset.chips = cfg.chipsPos;
    preview.dataset.bottom = cfg.bottomLayout;
    preview.dataset.seekPos = cfg.seekPos;
    preview.dataset.seekH = cfg.seekHeight;
    preview.dataset.dim = cfg.dimLevel;
    preview.dataset.center = cfg.centerMode;
    preview.style.setProperty('--pv-scale', String((cfg.scale || 100) / 100));
    pvTopChips.hidden = cfg.chipsPos === 'bottom' || cfg.chipsPos === 'menu';
    pvBottomChips.hidden = cfg.chipsPos !== 'bottom';
    pvMiniLine.hidden = !cfg.miniProgress;
    if (cfg.seekPos === 'inline') {
      if (pvSeek.parentNode !== pvBar) pvBar.insertBefore(pvSeek, pvBar.querySelector('.pui-pv-grow'));
    } else if (pvSeek.parentNode !== pvBottom) {
      pvBottom.insertBefore(pvSeek, pvBar);
    }
    const cm = cfg.centerMode;
    pvCenter.hidden = cm === 'off';
    pvCenter.querySelector('[data-ck="prev"]').hidden = !(cm === 'transport' || cm === 'full') || !b.prevNext;
    pvCenter.querySelector('[data-ck="next"]').hidden = !(cm === 'transport' || cm === 'full') || !b.prevNext;
    pvCenter.querySelector('[data-ck="rew"]').hidden = !(cm === 'seek' || cm === 'full');
    pvCenter.querySelector('[data-ck="fwd"]').hidden = !(cm === 'seek' || cm === 'full');
    const hideMin = cfg.bottomLayout === 'minimal';
    pvBarLeft.querySelector('[data-bk="play"]').hidden = false;
    pvBarLeft.querySelector('[data-bk="prev"]').hidden = !b.prevNext || hideMin;
    pvBarLeft.querySelector('[data-bk="next"]').hidden = !b.prevNext || hideMin;
    pvBarLeft.querySelector('[data-bk="step"]').hidden = !b.seekStep || hideMin;
    pvBarLeft.querySelector('[data-bk="step2"]').hidden = !b.seekStep || hideMin;
    pvBarRight.querySelector('[data-bk="vol"]').hidden = !b.volume || hideMin;
    pvBarRight.querySelector('[data-bk="speed"]').hidden = !b.speedBtn || hideMin;
    pvBarRight.querySelector('[data-bk="fit"]').hidden = !b.fit || hideMin;
    pvBarRight.querySelector('[data-bk="pip"]').hidden = !b.pip || hideMin;
    pvBarRight.querySelector('[data-bk="fs"]').hidden = !b.fullscreen;
    pvTopRight.querySelector('[data-k="party"]').hidden = !b.party;
    pvTopRight.querySelector('[data-k="lock"]').hidden = !b.lock;
    pvTopRight.querySelector('[data-k="mini"]').hidden = !b.mini;
  };
  setSubTab('presets');
  paint();

  const card = foldableCard({
    cls: 'pui-card',
    iconName: 'ic_tune_variant',
    title: 'Интерфейс плеера',
    subEl,
    headEnd: [resetBtn],
    initialOpen: false,
    onCleanup,
    body: [
      preview,
      subBar,
      ...Object.values(subPanes),
    ],
  });

  const onExtChange = () => {
    if (!card.isConnected) {
      window.removeEventListener('player-ui-changed', onExtChange);
      window.removeEventListener('player-ui-templates-changed', onExtChange);
      window.removeEventListener('player-ui-sync-updated', paintSync);
      return;
    }
    paint();
  };
  window.addEventListener('player-ui-changed', onExtChange);
  window.addEventListener('player-ui-templates-changed', onExtChange);
  window.addEventListener('player-ui-sync-updated', paintSync);
  onCleanup?.(() => {
    window.removeEventListener('player-ui-changed', onExtChange);
    window.removeEventListener('player-ui-templates-changed', onExtChange);
    window.removeEventListener('player-ui-sync-updated', paintSync);
  });
  return card;
}

function playbackSection(onCleanup) {
  // от лучшего качества к худшему, как в чипе плеера над сериями; «спрашивать» — диалог перед каждой серией
  const PLAYERS = [[2, t('player_embedded')], [3, t('player_third_party')], [1, t('player_web')], [0, 'Спрашивать перед каждой серией']]
    .filter(([id]) => id !== 3 || has.externalPlayer);
  const QUALITY = [[0, t('quality_max_available')], [1, t('quality_min_available')], [3, '480p'], [4, '720p'], [5, '1080p'], [6, '1440p'], [7, '2160p']];
  // пропуск опенинга и эндинга — то же, что «Пропуски» в шестерёнке плеера: 'auto' — сам, иначе кнопка «Пропустить»
  const skip = (key) => ({ get: () => prefs.get(key) === 'auto', set: (v) => prefs.set(key, v ? 'auto' : 'watch') });
  const EXT_AUTO = 'mpv / VLC (автоопределение)';
  const ext = item('ic_open_link', t('pref_external_player'), prefs.get('THIRD_PARTY_PLAYER_PATH') || EXT_AUTO, async () => {
    const v = await prompt('Путь к плееру (mpv.exe или vlc.exe)', { value: prefs.get('THIRD_PARTY_PLAYER_PATH') });
    if (v == null) return;
    prefs.set('THIRD_PARTY_PLAYER_PATH', v.trim());
    ext.querySelector('.sub').textContent = v.trim() || EXT_AUTO;
    toast('Сохранено', { ok: true });
  });
  return [
    choice('ic_play_circle', t('player'), PLAYERS, () => prefs.get('SELECTED_PLAYER'), (v) => prefs.set('SELECTED_PLAYER', v)),
    choice('ic_quality', t('video_quality_priority'), QUALITY, () => prefs.get('SELECTED_VIDEO_QUALITY_V2'), (v) => { prefs.set('SELECTED_VIDEO_QUALITY_V2', v); window.dispatchEvent(new CustomEvent('player-prefs-changed', { detail: { key: 'SELECTED_VIDEO_QUALITY_V2' } })); }),
    // скорость запоминается и из шестерёнки плеера
    choice('ic_play_speed', 'Скорость воспроизведения', SPEEDS.map((s, i) => [i, s === 1 ? 'Обычная' : speedName(s)]), () => prefs.get('SELECTED_PLAYER_SPEED') ?? 3, (v) => { prefs.set('SELECTED_PLAYER_SPEED', v); window.dispatchEvent(new CustomEvent('player-prefs-changed', { detail: { key: 'SELECTED_PLAYER_SPEED' } })); }),
    toggle('ic_voice', t('remember_type_source'), t('remember_type_source_summary'), 'IS_REMEMBERING_TYPE_SOURCE'),
    // sync.js: серия, озвучка и место в серии — общие для ПК и телефона (нужен вход в аккаунт)
    toggle('ic_history', 'Синхронизировать историю просмотра', 'Серия, озвучка и место в серии — общие для компьютера и телефона, когда вы вошли в аккаунт',
      'SYNC_HISTORY', (on) => { if (on) syncSettingChanged(); }),
    has.externalPlayer ? ext : null,
    cat('Интерфейс и управление'),
    playerUiCard(onCleanup),
    choice('ic_player_forward_10', 'Шаг перемотки', SEEK_STEPS.map((s) => [s, `${s} секунд`]),
      () => getSeekStep(), (v) => setSeekStep(v)),
    item('ic_tune', 'Горячие клавиши плеера',
      MOBILE ? 'Работают при подключённой клавиатуре — можно переназначить любую клавишу' : 'Перемотка, пауза, пропуск опенинга, скорость, апскейл — можно переназначить',
      () => hotkeyEditorDialog()),
    cat('Серии и пропуски'),
    toggle('ic_player_next', t('pref_autoplay_title'), t('pref_autoplay_summary'), 'AUTO_PLAY'),
    toggle('ic_player_rewind_fast', 'Пропускать опенинг', 'Сам, после короткого отсчёта; иначе — кнопка «Пропустить»', skip('SKIP_OPENING')),
    toggle('ic_player_rewind_fast', 'Пропускать эндинг', 'Сам, после короткого отсчёта; иначе — кнопка «Пропустить»', skip('SKIP_ENDING')),
    // серия без меток опенинга — кнопка «⏩» в плеере перематывает на это время (как в Anixart)
    choice('ic_player_rewind_fast', 'Перемотка опенинга без меток', [[60, '1:00'], [75, '1:15'], [85, '1:25 — рекомендуется'], [90, '1:30'], [105, '1:45'], [120, '2:00']],
      () => prefs.get('PLAYER_REWIND_TIME'), (v) => prefs.set('PLAYER_REWIND_TIME', v)),
    MOBILE ? toggle('ic_player_fill', 'Только горизонтально', 'Выключите — плеер поворачивается вместе с телефоном', 'PLAYER_LANDSCAPE_ONLY') : null,
    toggle('ic_player_next', 'Пропускать филлеры', '«Следующая серия» перескакивает филлеры; в плеере покажем, сколько пропущено', 'SKIP_FILLERS'),
  ];
}

// «Нейросеть» в окне выбора: пока телефон не проверен или не тянет — приглушена, под текстом — почему.
// В плеере (и мини-плеере) проверку не начинаем: замер делил бы видеокарту с видео — она пройдёт, когда плеер закроют
function neuralItem() {
  if (neuralState() === 'due' && !document.querySelector('.player-overlay')) runCheck();
  const st = neuralState();
  if (st === 'ok') return {};
  return {
    disabled: true, sub: NEURAL_HINT[st],
    bind: (btn) => onNeuralChecked(btn, (s) => {
      btn.disabled = s !== 'ok';
      const sub = btn.querySelector('.sheet-sub');
      if (s === 'ok') sub?.remove(); else if (sub) sub.textContent = NEURAL_HINT[s];
    }),
  };
}

function pictureSection() {
  return [
    ...(has.upscale ? upscaleItems() : []),
    ...(has.sharpen ? [cat('Улучшение картинки'),
      // телефон: резкость контуров в плеере (sharpen.js) — то же, что «Улучшение» в шестерёнке плеера
      // «Нейросеть» (Anime4K, anime4k-gl.js) видна всегда, выбрать — если телефон её тянет (upscale/phone-check.js);
      // открыли до проверки — проверка сразу (не ждёт фоновой), подпись обновится сама
      choice('ic_upscale', 'Улучшение картинки', [['off', 'Выключено'], ['soft', 'Чётче — контуры чище у серий до 720p, чуть больше расход батареи'], ['strong', 'Сильнее — ещё резче'],
        ['neural', 'Нейросеть — Anime4K, как «720p +» в Anixart: чище линии; больше расход батареи', neuralItem]],
        () => prefs.get('PLAYER_SHARPEN') || 'off', (v) => prefs.set('PLAYER_SHARPEN', v))] : []),
    ...(has.framegen ? [
      cat('Генератор кадров'),
      choice('ic_timelapse', 'Генератор кадров', FG_MODES.map((m) => [m, FG_MODE_LABEL[m]]),
        () => prefs.get('FRAMEGEN_MODE') || 'off', (v) => prefs.set('FRAMEGEN_MODE', v)),
      choice('ic_tune_variant', 'Плавность интерполяции', FG_SMOOTH.map((s) => [s, FG_SMOOTH_LABEL[s]]),
        () => prefs.get('FRAMEGEN_SMOOTHNESS') || 'balanced', (v) => prefs.set('FRAMEGEN_SMOOTHNESS', v)),
    ] : []),
    cat('Звук'),
    // улучшение звука во встроенном плеере — то же, что «Звук» в шестерёнке плеера (audio.js)
    ...AUDIO_OPTS.map((o) => toggle(o.icon, o.label, o.sub, o.pref)),
  ];
}

function upscaleItems() {
  return [
    cat('Улучшение картинки'),
    // улучшение картинки во встроенном плеере — то же, что в шестерёнке плеера (upscale/index.js)
    choice('ic_upscale', 'Улучшение картинки', [['off', 'Выключено'], ['auto', 'Авто — подберёт под серию и видеокарту'],
      ['fast', 'Лёгкое — немного чётче, почти без нагрузки'], ['quality', 'Сильное — чистые линии, меньше артефактов сжатия'],
      ['max', 'Максимальное — лучшее качество, для мощной видеокарты']], () => prefs.get('UPSCALE_MODE'), (v) => prefs.set('UPSCALE_MODE', v)),
    choice('ic_quality', 'Разрешение улучшения', [['auto', 'Авто — под размер окна'], ['1080', '1080p'], ['1440', '1440p'], ['2160', '4K']],
      () => prefs.get('UPSCALE_TARGET'), (v) => prefs.set('UPSCALE_TARGET', v)),
    trtSetting(),
    choice('ic_tune_variant', 'Резкость на ручном уровне', SHARPNESS.map((v) => [v, SHARP_LABEL[v]]), () => prefs.get('UPSCALE_SHARP') || 'normal', (v) => prefs.set('UPSCALE_SHARP', v)),
    // бенчмарк: каждая модель на 480p / 720p / 1080p (WebGPU и TensorRT) — по нему «Авто» берёт лучшую, что успевает
    (() => {
      const benchSubText = () => (benchInfo() && !benchInfo().partial
        ? `Проверено ${new Date(benchInfo().at).toLocaleDateString('ru-RU')} — нажмите, чтобы повторить`
        : 'Подобрать модели улучшения под видеокарту · несколько секунд');
      const benchBtn = item('ic_play_speed', 'Проверить видеокарту', benchSubText(), async () => {
        const r = await benchRunDialog();
        if (r && r.error) {
          toast(`Не удалось проверить видеокарту: ${r.error}`);
          return;
        }
        toast(r ? 'Готово — «Авто» будет брать лучшую модель, которая успевает' : 'Проверка остановлена');
        if (r) {
          const sub = benchBtn.querySelector('.sub');
          if (sub) sub.textContent = benchSubText();
          benchResultsDialog();
        }
      });
      return benchBtn;
    })(),
    item('ic_info_outline', 'Результаты проверки', 'Сколько мс на кадр занимает каждая модель', () => benchResultsDialog()),
  ];
}

function aiSection() {
  const activeSub = h('div', { class: 'sub' });
  const customSub = h('div', { class: 'sub' });
  const paintAiSubs = () => {
    const cur = getActiveProvider();
    activeSub.textContent = cur ? `${cur.name}${cur.sub ? ` · ${cur.sub}` : ''}` : 'Google Gemini';
    const n = getCustomProviders().length;
    customSub.textContent = n
      ? `Подключено провайдеров: ${n} · вход через Google/GitHub, бесплатные облака и локальный AI`
      : 'Встроенный Gemini, вход через Google/GitHub (OpenRouter), бесплатные Groq/Mistral/GitHub и локальный Ollama';
  };
  paintAiSubs();
  const activeItem = h('div', {
    class: 'menu-item',
    onclick: () => {
      const list = getProviders();
      const curId = getActiveProvider().id;
      sheet('Активный провайдер AI', [
        ...list.map((p) => ({
          label: p.name,
          sub: p.sub,
          checked: p.id === curId,
          onClick: () => { setActiveProvider(p.id); paintAiSubs(); },
        })),
        { label: 'Подключить AI через аккаунт / бесплатно…', sub: 'Google Gemini, OpenRouter, Groq, Mistral, Ollama…', onClick: () => providersDialog(() => paintAiSubs()) },
      ]);
    },
  }, icon('ic_ai'), h('div', { class: 'grow' }, h('div', null, 'Активный провайдер'), activeSub));

  const customItem = h('div', {
    class: 'menu-item',
    onclick: () => providersDialog(() => paintAiSubs()),
  }, icon('ic_plus'), h('div', { class: 'grow' }, h('div', null, 'Быстрое подключение AI'), customSub));

  return [
    cat('Провайдеры и вход через аккаунт'),
    customItem,
    activeItem,
    choice('ic_ai', 'Модель Google Gemini', AI_GEMINI_MODELS.map(([v, l, d]) => [v, `${l} — ${d}`]),
      () => prefs.get('AI_GEMINI_MODEL') || 'gemini-4-hydrogen', (v) => { prefs.set('AI_GEMINI_MODEL', v); paintAiSubs(); }),
    ...(!MOBILE ? [
      cat('Claude (подписка)'),
      choice('ic_ai', 'Модель Claude', AI_MODELS.map(([v, l, d]) => [v, `${l} — ${d}`]), () => prefs.get('AI_MODEL'), (v) => { prefs.set('AI_MODEL', v); paintAiSubs(); }),
      choice('ic_tune', 'Глубина рассуждений (effort)', AI_EFFORTS.map(([v, l]) => [v, v === 'medium' ? `${l} — по умолчанию` : v === 'low' ? `${l} — быстрее всего` : v === 'max' ? `${l} — медленно, расходует больше лимитов` : l]), () => prefs.get('AI_EFFORT'), (v) => prefs.set('AI_EFFORT', v)),
    ] : []),
  ];
}

function clearSavedLicenseAcceptances() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('anixart.license.ok.')) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

function advancedSection() {
  return [
    // как «Данные» в настройках Anixart: экспорт списков в файл и перенос закладок с Shikimori (bookmarks-data.js)
    auth.loggedIn ? item('ic_export_variant', 'Экспорт закладок', 'Списки — в таблицу CSV или текстовый файл', () => exportBookmarks()) : null,
    auth.loggedIn ? item('ic_preference_data', 'Импорт закладок', 'Перенести списки с Shikimori', () => importBookmarks()) : null,
    toggle(
      'ic_info_outline',
      'Принимать уведомления о лицензии для всех тайтлов',
      'Сразу открывает просмотр лицензированных и регионально ограниченных релизов без повторного подтверждения',
      'LICENSE_ACCEPT_ALL',
      (on) => {
        if (!on) {
          clearSavedLicenseAcceptances();
          toast('Согласие сброшено — уведомление снова будет показываться в карточках');
        } else {
          toast('Лицензированные тайтлы теперь открываются сразу', { ok: true });
        }
      },
    ),
    toggle('ic_preference_data', t('alternative_connection'), t('alternative_connection_summary'), 'FORCE_SHOULD_USE_MIRROR_URLS', (on) => {
      forgetRecent();
      window.dispatchEvent(new CustomEvent('mirror-changed', { detail: { enabled: !!on } }));
      A.toggles().then((tg) => { prefs.applyToggles(tg); window.__toggles = tg; }).catch(() => {});
      toast(on ? 'Альтернативное соединение включено' : 'Альтернативное соединение выключено', { ok: true });
    }),
    toggle('ic_preference_update', t('economy_mode'), t('economy_mode_summary'), 'ECONOMY_MODE', (on) => {
      document.documentElement.classList.toggle('economy', !!on);
      window.dispatchEvent(new CustomEvent('animations-changed', { detail: { enabled: !on && prefs.get('UI_ANIMATIONS') !== false } }));
      window.dispatchEvent(new CustomEvent('effects-changed', { detail: { economy: !!on } }));
      toast(on ? 'Режим экономии включён' : 'Режим экономии выключен', { ok: true });
    }),
    window.anixartNative?.clearWebCache ? item('ic_trash_outline', t('clear_webview_cache'), t('clear_webview_cache_summary'), async () => {
      if (!(await confirmDialog(t('clear_webview_cache'), t('clear_webview_cache_summary'), t('yes')))) return;
      toast(t('clearing_cache_progress'));
      try { const n = await window.anixartNative.clearWebCache(); toast(n ? t('cache_cleared_size', fmtBytes(n)) : t('cache_cleared')); } catch { toast(t('cache_clear_error')); }
    }) : null,
    // Android: ссылки anixart.tv открывает браузер, пока их не разрешили приложению (домены не наши, links.js)
    window.anixartNative?.openLinkSettings ? item('ic_open_in_new', 'Открывать ссылки Anixart здесь',
      'Ссылки anixart.tv на аниме, коллекции и профили — в этом приложении: «Добавить ссылку» в настройках Android', () => window.anixartNative.openLinkSettings()) : null,
  ];
}

function accountSection() {
  if (!auth.loggedIn) return [item('ic_profile', t('log_in'), 'Закладки, история и комментарии — с аккаунтом Anixart', () => navigate('auth'))];
  return [
    // фото, ник, приватность, блоклист, значок, соцсети, Email, привязки, удаление — как «Профиль» в настройках Anixart
    item('ic_profile', 'Настройки профиля', 'Фото, никнейм, приватность, блоклист, соцсети', () => navigate('profile-settings')),
    item('ic_bell', 'Уведомления', 'Какие уведомления присылать', () => navigate('notification-settings')),
    item('ic_pencil', 'Изменить статус', null, async () => {
      const v = await prompt('Изменить статус', { placeholder: 'Ваш статус…', okLabel: 'Сохранить' });
      if (v == null) return;
      try { const r = await A.statusEdit(v); toast(r.code === 0 ? 'Сохранено' : t('error_load')); } catch { toast(t('error_load')); }
    }),
    item('ic_lock', 'Изменить пароль', null, () => changePassword()),
    item('ic_history', 'Выйти из учетной записи', auth.profile?.login, async () => {
      if (await confirmDialog('Выход', 'Выйти из учетной записи?', 'Выйти')) { auth.clear(); toast('Вы вышли из учетной записи'); }
    }),
  ];
}

function aboutSection() {
  const about = item('ic_info_outline', `${APP_NAME} (Navix)`, 'Неофициальный клиент Anixart', () => {});
  fetch('/__info').then((r) => r.json()).then((i) => {
    about.querySelector('.sub').textContent = `Версия ${i.appVersion} • неофициальный клиент Anixart`;
  }).catch(() => {});
  return [about, ...updateItems(),
    item('ic_open_in_new', 'Исходный код', 'github.com/Naviuki/navixone', () => openExternal('https://github.com/Naviuki/navixone')),
    // правила сообщества Anixart (комментарии, коллекции) — страница на сайте, как в его настройках
    item('ic_info_outline', 'Правила сообщества', 'Комментарии, коллекции, профиль — на сайте Anixart',
      () => openExternal(`${(window.__toggles && window.__toggles.baseUrl) || 'https://anixart-app.com/'}rules`)),
    h('div', { class: 'muted3', style: { fontSize: '12px', padding: '8px var(--page-pad) 16px' } },
      `${APP_NAME} не связан с разработчиками Anixart. Аккаунт, каталог и комментарии — сервис Anixart, видео — сторонние источники.`)];
}

const SECTIONS = [
  { id: 'look', icon: 'ic_preference_appearance', title: 'Интерфейс', render: lookSection },
  { id: 'playback', icon: 'ic_play_circle', title: 'Воспроизведение', render: playbackSection },
  { id: 'downloads', icon: 'ic_download', title: 'Загрузки', render: downloadsSection },
  has.upscale || has.sharpen || has.framegen ? { id: 'picture', icon: 'ic_upscale', title: 'Картинка и звук', render: pictureSection }
    : { id: 'picture', icon: 'ic_audio', title: 'Звук', render: pictureSection },
  has.ai ? { id: 'ai', icon: 'ic_ai', title: 'AI-помощник', render: aiSection } : null,
  { id: 'account', icon: 'ic_profile', title: 'Аккаунт', render: accountSection },
  has.discord ? { id: 'discord', icon: 'ic_discord', title: 'Discord', render: () => [discordSetting()] } : null,
  { id: 'advanced', icon: 'ic_tune', title: 'Дополнительно', render: advancedSection },
  { id: 'about', icon: 'ic_info_outline', title: 'О приложении', render: aboutSection },
].filter(Boolean);
let lastSection = 'look'; // повторный заход в настройки — в тот же раздел (до перезапуска)

// params.section — открыть сразу нужный раздел («Редактировать» в профиле → «Аккаунт»)
registerScreen('settings', ({ section } = {}, ctx) => {
  const nav = h('div', { class: 'settings-nav', role: 'tablist', 'aria-label': 'Разделы настроек' });
  const navScroll = h('div', { class: 'settings-nav-scroll' });
  const ink = h('span', { class: 'settings-ink', 'aria-hidden': 'true' });
  const body = h('div', { class: 'settings-body', role: 'tabpanel' });
  const built = new Map();
  const buttons = new Map();
  let current = null;
  let disposed = false;
  const sectionCleanups = [];
  const registerCleanup = (fn) => { if (typeof fn === 'function') sectionCleanups.push(fn); };
  const visible = () => SECTIONS.filter((s) => buttons.get(s.id)?.isConnected);
  const build = (s) => {
    if (!built.has(s.id)) built.set(s.id, h('div', { class: 'menu-list', 'data-section': s.id }, h('h2', { class: 'settings-title' }, s.title), ...s.render(registerCleanup)));
    return built.get(s.id);
  };
  let cachedIsRow = null;
  const detectIsRow = (force = false) => {
    if (!nav.isConnected) return false;
    if (force || cachedIsRow === null) cachedIsRow = getComputedStyle(nav).flexDirection === 'row';
    return cachedIsRow;
  };
  const updateNavEdges = () => {
    if (!navScroll.isConnected || !detectIsRow()) {
      navScroll.classList.remove('is-fade-l', 'is-fade-r');
      return;
    }
    const max = navScroll.scrollWidth - navScroll.clientWidth;
    navScroll.classList.toggle('is-fade-l', max > 4 && navScroll.scrollLeft > 4);
    navScroll.classList.toggle('is-fade-r', max > 4 && navScroll.scrollLeft < max - 4);
  };
  const placeInk = (animate, precomputedBox = null, forceRowCheck = false) => {
    if (!nav.isConnected || !navScroll.isConnected) return null;
    const isRow = detectIsRow(forceRowCheck);
    const b = buttons.get(current);
    const box = precomputedBox || ((isRow && b) ? localBox(b, navScroll) : null);
    nav.classList.toggle('has-ink', isRow);
    if (!isRow || !box || box.w < 1) {
      ink.style.opacity = '0';
      return null;
    }
    ink.classList.toggle('ready', !!animate && ink.dataset.placed === '1');
    ink.style.width = `${box.w.toFixed(2)}px`;
    ink.style.transform = `translate3d(${box.x.toFixed(2)}px, 0, 0)`;
    ink.style.opacity = '1';
    ink.dataset.placed = '1';
    return box;
  };
  const centerActive = (smooth, cachedBox = null) => {
    if (!navScroll.isConnected || !detectIsRow()) return;
    const b = buttons.get(current);
    if (!b || navScroll.scrollWidth <= navScroll.clientWidth + 1) return;
    const box = cachedBox || localBox(b, navScroll);
    if (!box || box.w < 1) return;
    scrollToX(navScroll, box.x - (box.innerW - box.w) / 2, smooth);
  };
  // swiped — раздел сменили свайпом (swipePages): новый въезжает сбоку сам, без проявления
  function select(id, byUser, swiped = false) {
    const s = SECTIONS.find((x) => x.id === id) || SECTIONS[0];
    if (s.id === current) return;
    current = s.id; lastSection = s.id;
    // Читаем геометрию активной вкладки ДО перестройки DOM правой колонки, чтобы не провоцировать forced reflow
    const activeBtn = buttons.get(s.id);
    const preBox = (navScroll.isConnected && detectIsRow() && activeBtn) ? localBox(activeBtn, navScroll) : null;
    buttons.forEach((b, k) => { const on = k === s.id; b.classList.toggle('active', on); b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; });
    const box = placeInk(!!byUser, preBox);
    const nextList = build(s);
    body.replaceChildren(nextList);
    if (!byUser) { requestAnimationFrame(() => { const b0 = placeInk(false, null, true); centerActive(false, b0); updateNavEdges(); }); return; } // первый показ — без своей анимации: идёт въезд экрана
    if (!swiped) {
      // На Android/iOS — только opacity на композиторе без сдвига высокого списка (без рывков 60/120 Гц)
      const kf = (MOBILE || touch)
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ opacity: 0, transform: 'translate3d(0, 6px, 0)' }, { opacity: 1, transform: 'none' }];
      nudge(nextList, kf, (MOBILE || touch) ? 140 : 210);
    }
    const vp = document.getElementById('viewport');
    if (vp && vp.scrollTop > 0) { vp.__jump = true; vp.scrollTop = 0; } // новый раздел — с начала (прыжок, не жест: hidebar.js)
    centerActive(true, box);
    updateNavEdges();
  }
  for (const s of SECTIONS) {
    const b = h('button', { type: 'button', class: 'settings-tab', role: 'tab', 'data-section': s.id, onclick: () => select(s.id, true) }, icon(s.icon), h('span', null, s.title));
    buttons.set(s.id, b);
    navScroll.append(b);
  }
  navScroll.append(ink);
  nav.append(navScroll);
  let navRaf = 0;
  let edgeRaf = 0;
  const onNavScroll = () => {
    if (edgeRaf || disposed) return;
    edgeRaf = requestAnimationFrame(() => { edgeRaf = 0; updateNavEdges(); });
  };
  navScroll.addEventListener('scroll', onNavScroll, { passive: true });
  const runNavSync = () => {
    navRaf = 0;
    if (disposed || !nav.isConnected) return;
    const box = placeInk(false, null, true);
    centerActive(false, box);
    updateNavEdges();
  };
  const resyncNav = () => {
    if (disposed || !nav.isConnected || navRaf) return;
    navRaf = requestAnimationFrame(runNavSync);
  };
  const cleanup = () => {
    if (navRaf) { cancelAnimationFrame(navRaf); navRaf = 0; }
    if (edgeRaf) { cancelAnimationFrame(edgeRaf); edgeRaf = 0; }
    navScroll.removeEventListener('scroll', onNavScroll);
    ro.disconnect();
    window.removeEventListener('viewport-orientation-changed', resyncNav);
    window.removeEventListener('uiscale-changed', resyncNav);
    window.removeEventListener('layout-changed', resyncNav);
    window.removeEventListener('nav-scale-changed', resyncNav);
    window.removeEventListener('fonts-loaded', resyncNav);
    window.removeEventListener('screen-shown', resyncNav);
    while (sectionCleanups.length) { try { sectionCleanups.pop()(); } catch { /* ignore */ } }
  };
  let lastNavW = -1;
  let lastNavH = -1;
  const ro = new ResizeObserver(() => {
    const w = navScroll.clientWidth || nav.clientWidth;
    const ht = navScroll.clientHeight || nav.clientHeight;
    if (w === lastNavW && ht === lastNavH) return;
    lastNavW = w;
    lastNavH = ht;
    cachedIsRow = null;
    resyncNav();
  });
  ro.observe(nav);
  ro.observe(navScroll);
  window.addEventListener('viewport-orientation-changed', resyncNav);
  window.addEventListener('uiscale-changed', resyncNav);
  window.addEventListener('layout-changed', resyncNav);
  window.addEventListener('nav-scale-changed', resyncNav);
  window.addEventListener('fonts-loaded', resyncNav);
  window.addEventListener('screen-shown', resyncNav);
  document.fonts?.ready?.then(() => { if (!disposed) resyncNav(); }).catch(() => {});
  ctx?.setOnShow?.(() => { resyncNav(); });
  ctx?.setDispose?.(() => { disposed = true; cleanup(); });
  // палец — свайп по разделу влево-вправо, как по вкладкам; стрелки — по разделам
  if (touch) swipePages(body, {
    count: () => visible().length,
    current: () => visible().findIndex((x) => x.id === current),
    page: () => built.get(current),
    peek: (i) => build(visible()[i]),
    ink,
    tabEls: () => visible().map((x) => buttons.get(x.id)),
    select: (i) => select(visible()[i].id, true, true),
  });
  nav.addEventListener('keydown', (e) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const list = visible(); const i = list.findIndex((s) => s.id === current);
    const next = list[(i + step + list.length) % list.length];
    select(next.id, true); buttons.get(next.id).focus();
  });
  // нет Discord-приложения в сборке — нет и раздела (флаг из /__features — без проверки, запущен ли Discord)
  fetch('/__features').then((r) => r.json()).then((f) => {
    if (disposed || f.discord !== false || !buttons.has('discord')) return;
    buttons.get('discord').remove();
    if (current === 'discord') select('look');
    else requestAnimationFrame(() => { const b = placeInk(false); updateNavEdges(); return b; });
  }).catch(() => {});
  select(section || lastSection);
  return h('div', null, backToolbar('Настройки'), h('div', { class: 'settings' }, h('div', { class: 'settings-in' }, nav, body)));
});

// «Проверить обновления» и «Что нового» (update.js) — только в приложении для Windows. Проверка из настроек
// предлагает и версию, которую пропустили при запуске.
function updateItems() {
  if (!canUpdate()) return [];
  const known = lastCheck();
  const IDLE = known?.current ? `Версия ${known.current} · новые версии выходят на GitHub` : 'Новые версии выходят на GitHub';
  let busy = false;
  const check = item('ic_preference_update', 'Проверить обновления', known?.version ? `Вышла версия ${known.version} — нажмите, чтобы обновить` : IDLE, async () => {
    if (busy) return;
    busy = true;
    const sub = check.querySelector('.sub');
    sub.textContent = 'Проверяем…';
    const r = await checkUpdate().catch(() => null);
    busy = false;
    // итог — и тостом: подпись под пунктом меняется незаметно, нажатие выглядело как «ничего не произошло»
    const say = (text, o) => { sub.textContent = text; toast(text, o); };
    if (!r || r.error) { say('Не удалось проверить — нет связи с GitHub'); return; }
    if (!r.supported) { say('Обновляется только установленное приложение'); return; }
    if (!r.version) { say(`Установлена последняя версия — ${r.current}`, { ok: true }); return; }
    sub.textContent = `Вышла версия ${r.version} — нажмите, чтобы обновить`;
    updateDialog(r);
  });
  if (!known?.version) {
    fetch('/__info', { cache: 'no-store' }).then((r) => r.json()).then((i) => {
      const sub = check.querySelector('.sub');
      if (i?.appVersion && sub && !busy && !lastCheck()?.version) sub.textContent = `Версия ${i.appVersion} · новые версии выходят на GitHub`;
    }).catch(() => {});
  }
  const notes = item('ic_history', 'Что нового', 'Изменения в установленной версии', async () => {
    const [i, md] = await Promise.all([fetch('/__info', { cache: 'no-store' }).then((r) => r.json()), releaseNotes()]).catch(() => []);
    if (!md) { toast('Не удалось загрузить описание версии'); return; }
    whatsNewDialog(i.appVersion, md);
  });
  return [check, notes];
}

// Ускорение NVIDIA (TensorRT) для улучшения картинки: только в приложении для Windows на видеокартах RTX.
// Показываем понятный статус вместо тихого исчезновения пункта, чтобы пользователь знал, почему работает WebGPU.
function trtSetting() {
  const slot = h('div');
  const TITLE = 'Ускорение NVIDIA (TensorRT)';
  const SUB = 'Тяжёлые модели улучшения картинки в 2–4 раза быстрее на тензорных ядрах';
  const infoRow = (msg) => {
    const el = item('ic_upscale', TITLE, msg, () => toast(msg));
    el.classList.add('is-info');
    return el;
  };
  trtStatus().then((st) => {
    if (st.reason === 'driver') {
      slot.replaceWith(infoRow('Обновите драйвер видеокарты NVIDIA (версия 580 или новее) — тогда ускорение на RTX заработает; сейчас используется WebGPU'));
      return;
    }
    if (st.reason === 'no-helper') {
      slot.replaceWith(infoRow('Обнаружена видеокарта NVIDIA, но в этой сборке отсутствует модуль anix-trt.exe — сейчас улучшение работает через WebGPU'));
      return;
    }
    if (st.reason === 'web') {
      slot.replaceWith(infoRow('Доступно в десктопной версии для Windows с видеокартой NVIDIA RTX — в браузере используется WebGPU'));
      return;
    }
    if (st.reason === 'arch') {
      slot.replaceWith(infoRow(`${st.gpu ? `${st.gpu}: ` : ''}нужна NVIDIA GeForce RTX 20 и новее — сейчас используется WebGPU`));
      return;
    }
    if (!st.supported) {
      slot.replaceWith(infoRow('Доступно только на Windows с видеокартой NVIDIA RTX — сейчас улучшение работает через WebGPU'));
      return;
    }
    const gpuPrefix = st.gpu ? `${st.gpu} · ` : '';
    if (st.installed) { slot.replaceWith(toggle('ic_upscale', TITLE, `${gpuPrefix}${SUB}`, 'UPSCALE_TRT')); return; }
    let busy = false;
    const el = item('ic_upscale', TITLE, `${gpuPrefix}Не установлено · скачать ${Math.round(st.size / 1048576)} МБ (библиотеки NVIDIA)`, async () => {
      if (busy) return;
      busy = true;
      const sub = el.querySelector('.sub');
      const r = await trtInstall((p) => { sub.textContent = p.done ? 'Установка…' : `Скачивание ${Math.floor((p.received / (p.total || 1)) * 100)}%`; })
        .catch((e) => ({ ok: false, error: e.message }));
      busy = false;
      if (r.ok) { toast('Ускорение NVIDIA установлено', { ok: true }); el.replaceWith(toggle('ic_upscale', TITLE, `${gpuPrefix}${SUB}`, 'UPSCALE_TRT')); } else { toast(`Не удалось установить: ${r.error}`); sub.textContent = 'Не установлено — нажмите, чтобы повторить'; }
    });
    slot.replaceWith(el);
  });
  return slot;
}

// Статус в Discord: привязывать ничего не нужно — статус уходит в Discord, запущенный на этом компьютере
// (server/discord.js). Подпись показывает, видит ли приложение Discord.
function discordSetting() {
  const sub = h('div', { class: 'sub' }, 'Проверяем Discord…');
  const el = toggle('ic_discord', 'Статус в Discord', '', 'DISCORD_PRESENCE', (on) => { if (!on) clearPresence(); paint(); });
  el.querySelector('.grow').append(sub);
  let st = null;
  const paint = () => {
    if (!st) return;
    sub.textContent = prefs.get('DISCORD_PRESENCE') !== true ? 'Выключено — включите, чтобы друзья видели, что вы смотрите'
      : st.running ? 'Discord подключён — друзья видят, что вы смотрите: тайтл, серию и время'
        : 'Discord не запущен на этом компьютере — статус появится, как только вы его откроете';
  };
  discordStatus().then((s) => { st = s; paint(); });
  return el;
}

function changePassword() {
  const cur = h('input', { class: 'input', type: 'password', placeholder: 'Текущий пароль' });
  const n1 = h('input', { class: 'input', type: 'password', placeholder: 'Новый пароль', style: { marginTop: '10px' } });
  const n2 = h('input', { class: 'input', type: 'password', placeholder: 'Повторите пароль', style: { marginTop: '10px' } });
  dialog({
    title: 'Изменить пароль', content: h('div', null, cur, n1, n2),
    actions: [{ label: 'Отмена' }, {
      label: 'Сохранить', primary: true,
      onClick: async () => {
        if (cur.value.length < 6 || cur.value.length > 32) { toast('Текущий пароль введен неверно.'); return true; }
        if (n1.value.length < 6 || n1.value.length > 32) { toast('Новый пароль слишком короткий или слишком длинный, или содержит недопустимые символы.'); return true; }
        if (n1.value !== n2.value) { toast('Вы ошиблись при повторном вводе пароля.'); return true; }
        try {
          const r = await A.changePassword(cur.value, n1.value);
          if (r.code === 0) { if (r.token) auth.save(r.token, auth.profile); toast('Пароль успешно изменен', { ok: true }); return false; }
          toast(r.code === 3 ? 'Текущий пароль введен неверно.' : 'Пароль слишком короткий');
          return true;
        } catch {
          toast(t('error_load'));
          return true;
        }
      },
    }],
  });
}
