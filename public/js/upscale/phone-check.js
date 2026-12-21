// Телефон: тянет ли он улучшение нейросетью — шейдеры Anime4K фрагментными шейдерами WebGL2 (anime4k-gl.js). Проверка —
// один раз в фоне (app.js): время кадра цепочек (CHAINS: Restore M + M, Restore S + M, M — на 480p и 720p; Restore S без
// увеличения — на 1080p); ответ — в localStorage (KEY: { ms: { '480': { rm, rs, m }, '720': {…}, '1080': { r } }, v }).
// Пункт «Нейросеть» в меню виден всегда (neuralState), выбрать — если хоть одна цепочка где-то успевает; на серии берётся лучшая, что успевает на её
// разрешении, во время просмотра — легче, если
// телефон перестал успевать (player.js); ни одна — резкость (sharpen.js). Выбрать вручную то, что телефон не потянет,
// нельзя. На ПК — свой апскейл (upscale/), выбрать можно всё.
// CHECK — версия проверки: шейдеры или способ поменялись — проверить заново
import { CHAINS, CHAIN_FOR } from '../anime4k-gl.js';

export const KEY = 'anix.a4k';
export const CHECK = 14; // 3 — цепочки с Restore; 4 — и 1080p (Restore без увеличения); 5 — лучший прогон; 6 — в простое; 7 — fp16 и texelFetch; 8 — и проверка картинки; 9 — с дебандингом; 10 — дебандинг легче; 11 — замер пачкой кадров; 12 — и ACNet; 13 — и Anix SR; 14 — снова только Anime4K
const BUDGET = (1000 / 24) * 0.9; // мс на кадр: 24 к/с с запасом (не успеет на деле — player.js облегчит на ходу)

const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };

export function checkDue() { const r = load(); return !r || r.v !== CHECK; }

// Проверка — одна на всё приложение: фоновая (app.js) и по открытию меню без ответа (настройки) — один и тот же прогон.
// Конец (ответ есть или проверка упала) — событие CHECKED на window: пункт «Нейросеть» в открытом меню обновляется сам
export const CHECKED = 'a4k-checked';
let running = null; let failed = false;
export function runCheck() {
  if (running) return running;
  if (!checkDue()) return Promise.resolve();
  running = checkPhone()
    .catch((e) => { failed = true; window.__anixLog?.(`upscale: проверка не удалась — ${e && e.message}`); })
    .finally(() => { running = null; window.dispatchEvent(new Event(CHECKED)); });
  return running;
}
// Пункт «Нейросеть» виден всегда, а выбрать его можно, только когда телефон её тянет: 'ok' — тянет; 'no' — не успевает
// (или проверка упала); 'running' — проверка идёт; 'due' — ещё не проверяли (в плеере проверка ждёт, пока его закроют:
// замер во время просмотра делит видеокарту с видео). Прежний ответ (старая версия CHECK) годится, пока идёт новая проверка
export function neuralState() {
  const r = load();
  if (r && r.ms) return neuralOk() ? 'ok' : 'no';
  if (failed) return 'no';
  return running ? 'running' : 'due';
}
// подпись пункта «Нейросеть» (меню плеера и настройки) по состоянию
export const NEURAL_HINT = {
  ok: 'Anime4K — как «720p +» в Anixart, чище линии',
  running: 'Проверяем, потянет ли телефон, — несколько секунд',
  due: 'Проверим, потянет ли телефон, когда закроете плеер',
  no: 'Этот телефон не успевает — останется резкость',
};
// пункт «Нейросеть» в открытом меню: проверка закончилась — update(состояние); меню закрыли (el не в DOM) — ничего
export function onNeuralChecked(el, update) {
  if (neuralState() === 'ok') return;
  const fn = () => { if (!el.isConnected) { window.removeEventListener(CHECKED, fn); return; } update(neuralState()); };
  window.addEventListener(CHECKED, fn);
}

export async function checkPhone(log = (m) => window.__anixLog?.(m)) {
  log('anime4k: проверка телефона…');
  const r = { ms: {}, v: CHECK };
  // Даём окну выбора плавно открыться до первого создания WebGL2-контекста
  await new Promise((ok) => setTimeout(ok, 120));
  const { createAnime4K } = await import('../anime4k-gl.js');
  const SIZE = { 480: [854, 480], 720: [1280, 720], 1080: [1920, 1080] };
  const classes = [480, 720, 1080];
  let fatal = false;
  let baseOk = true;
  let interrupted = false;
  for (const cls of classes) {
    const names = CHAIN_FOR[cls] || [];
    r.ms[cls] = {};
    if (interrupted) break;
    if (fatal || !baseOk) {
      for (const name of names) r.ms[cls][name] = -1;
      continue;
    }
    // Проверяем от самой лёгкой цепочки к тяжёлой: если лёгкая не успевает, тяжёлые гарантированно не потянет
    const order = [...names].reverse();
    let anyFits = false;
    let skipHeavier = false;
    for (const name of order) {
      if (document.hidden) { interrupted = true; break; }
      if (fatal || skipHeavier) { r.ms[cls][name] = -1; continue; }
      const a = createAnime4K(document.createElement('video'), { chain: CHAINS[name], offscreen: true });
      try {
        const ms = await a.bench(...SIZE[cls], 3, 4);
        r.ms[cls][name] = ms;
        if (fits(ms)) anyFits = true;
        else skipHeavier = true;
      } catch (e) {
        const msg = String(e && e.message || e);
        r.ms[cls][name] = -1;
        r.error = msg;
        if (/нет WebGL2|RGBA16F|потерян|не собирается|OffscreenCanvas/i.test(msg)) fatal = true;
        else skipHeavier = true;
      } finally {
        a.dispose();
      }
      if (!fatal && !skipHeavier) await new Promise((ok) => setTimeout(ok, 220));
    }
    if (!anyFits) baseOk = false;
  }
  if (interrupted) {
    log('anime4k: проверка прервана (приложение свёрнуто)');
    return null;
  }
  try { localStorage.setItem(KEY, JSON.stringify(r)); localStorage.removeItem(CAP); } catch { /* ignore */ }
  log(`anime4k: ${Object.entries(r.ms).map(([c, m]) => `${c}p ${Object.entries(m).map(([n, x]) => `${n} ${x.toFixed(0)}`).join(' ')}`).join(', ')} мс → ${neuralOk() ? 'нейросеть есть' : 'только резкость'}${r.error ? ` (${r.error})` : ''}`);
  return r;
}

const fits = (ms) => ms > 0 && ms <= BUDGET;
// нейросеть в меню: хоть одна цепочка успевает хоть на одном разрешении
export function neuralOk() { const r = load(); return !!r && !!r.ms && Object.values(r.ms).some((m) => Object.values(m).some(fits)); }
// лучшая цепочка, что успевает на источнике такого размера (по 16:9; 4:3 «720p» — 1280x960 — как 720p), не лучше
// from-й по списку класса (после облегчения во время просмотра, player.js); null — ни одна
export function pickChain(w, h, from = 0) {
  const r = load(); if (!r || !r.ms || !w) return null;
  const h169 = Math.min(h, Math.round(w * 9 / 16));
  const cls = h169 <= 480 ? 480 : h169 <= 720 ? 720 : h169 <= 1080 ? 1080 : 0;
  const names = CHAIN_FOR[cls] || [];
  for (let i = from; i < names.length; i++) if (fits((r.ms[cls] || {})[names[i]])) return names[i];
  return null;
}
// Облегчение запоминается (CAP: { '720': 1, … } — с какой по списку цепочки начинать): замер на старте шумит (видеокарта
// разгоняется не сразу), а если на деле цепочка не успела, следующие серии того же разрешения сразу начинаются с той,
// что успевает. Новая проверка телефона память сбрасывает
const CAP = 'anix.a4k.cap';
const clsOf = (w, h) => { const h169 = Math.min(h, Math.round(w * 9 / 16)); return h169 <= 480 ? 480 : h169 <= 720 ? 720 : 1080; };
export function capFor(w, h) { try { return (JSON.parse(localStorage.getItem(CAP) || '{}'))[clsOf(w, h)] || 0; } catch { return 0; } }
// после name на этом источнике — следующая по лёгкости (индекс в списке класса); запоминается
export function lighterFrom(w, h, name) {
  const cls = clsOf(w, h); const i = (CHAIN_FOR[cls] || []).indexOf(name) + 1;
  try { const c = JSON.parse(localStorage.getItem(CAP) || '{}'); c[cls] = Math.max(c[cls] || 0, i); localStorage.setItem(CAP, JSON.stringify(c)); } catch { /* ignore */ }
  return i;
}
