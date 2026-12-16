// Шапка прячется при прокрутке вниз и возвращается при прокрутке вверх (телефон, как в Anixart — scroll|enterAlways):
// уезжает только .appbar, прилипшее под ней (вкладки, чипы, поле комментария — top: --stick-top) поднимается на её место
// (android.css .bar-hidden). У верха экрана шапка видна
// всегда; прыжки прокрутки (возврат на экран, «наверх», своя прокрутка вкладки — viewport.__jump, ui.js tabs) — не жест,
// шапку не трогают
// Движение — одно на шапку и прилипшее (FLIP: были здесь → встали на новое место → едут оттуда), и только transform.
// Переход top у прилипшего считался на основном потоке, а сдвиг шапки — на компоновщике: при прокрутке полоса вкладок
// отставала на кадр-другой, и между ней и шапкой мелькала щель, в которой просвечивал постер
import { cssZoom } from './ui.js';

const MOVING = '.appbar, .tabbar:not(.static), .comment-input.top.sticky, .settings-nav, .wchips';
const MOVE = { duration: 200, easing: 'cubic-bezier(.4, 0, .2, 1)', composite: 'add', id: 'bar-move' }; // --ease-std

export function hideBarOnScroll(viewport) {
  let last = 0;
  let acc = 0;
  let hidden = false;
  let raf = 0;
  const HIDE_DELTA = 18;
  const SHOW_DELTA = 14;
  const set = (on, animate = true) => {
    if (on === hidden) return;
    hidden = on;
    acc = 0;
    const root = document.documentElement;
    const doAnim = animate && !root.classList.contains('economy') && !root.classList.contains('no-animations');
    if (!doAnim) {
      root.classList.toggle('bar-hidden', on);
      return;
    }
    const els = [...viewport.querySelectorAll(MOVING)].filter((e) => e.getClientRects().length);
    if (!els.length) {
      root.classList.toggle('bar-hidden', on);
      return;
    }
    const z = cssZoom(viewport) || 1;
    const was = els.map((e) => e.getBoundingClientRect().top); // с текущим сдвигом (движение могло не доехать)
    for (const e of els) for (const a of e.getAnimations()) if (a.id === MOVE.id) a.cancel();
    root.classList.toggle('bar-hidden', on);
    for (let i = 0; i < els.length; i++) {
      const e = els[i];
      const dy = (was[i] - e.getBoundingClientRect().top) / z;
      if (Math.abs(dy) > 0.5) e.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], MOVE);
    }
  };
  const onFrame = () => {
    raf = 0;
    const y = viewport.scrollTop;
    const d = y - last;
    last = y;
    if (viewport.__jump) { viewport.__jump = false; acc = 0; return; }
    if (y < 80) { set(false); return; }
    if (Math.abs(d) > 300) { acc = 0; return; } // программный прыжок
    if ((d > 0 && acc < 0) || (d < 0 && acc > 0)) acc = 0;
    acc += d;
    if (acc >= HIDE_DELTA) set(true);
    else if (acc <= -SHOW_DELTA) set(false);
  };
  viewport.addEventListener('scroll', () => {
    if (!raf) raf = requestAnimationFrame(onFrame);
  }, { passive: true });
  // новый экран — с шапкой, сразу (router.js render)
  return () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    last = viewport.scrollTop;
    acc = 0;
    set(false, false);
  };
}
