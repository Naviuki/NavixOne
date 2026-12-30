// Совместный просмотр: комната по коду, общее состояние плеера, участники и чат. Связь — party/net.js.
// Схема собрана по Syncplay и Jellyfin SyncPlay с повышенной точностью таймингов и синхронизацией озвучки:
//  • Одно общее состояние { seq, cmd, content, paused, pos, at, rate, wait } — любая команда участника (пауза,
//    перемотка, серия, смена озвучки, скорость) публикуется как следующее состояние (seq+1); одновременные команды
//    с одним seq разрешаются по cmd — у всех одинаково. pos — позиция в момент at (часы автора, from).
//  • Часы: 4-меточный NTP-обмен (t0, t1, t2, t3) с монотонным RTT (performance.now) и медианным фильтром по 3
//    самым быстрым замерам — устойчив к скачкам пинга на мобильных сетях.
//  • Ведущий — самый давний участник: раз в 3 с переопубликует отсчёт (pos, at) в своих часах, ведёт ожидание всех
//    и запускает всех (включая себя!) строго в один момент с компенсацией задержки старта видео.
//  • Рассинхрон: до 0,06 с — идеально; до 1,0 с — мягкая пропорциональная подстройка скорости (±12 %); больше —
//    точная перемотка с адаптивным упреждением догрузки. После буферизации или возврата из фона — мгновенный догон.
//  • Озвучка и источник: typeId входит в ключ контента; смена озвучки синхронизируется у всех с сохранением
//    точной позиции и паузы, а при различии ID источников на зеркалах выполняется подбор по озвучке и названию.
import { connectRoom, newCode, normCode, fmtCode, randomId } from './net.js';
import { A, auth } from '../api.js';
import { prefs, db } from '../store.js';

// Тайминги протокола, мс. Тесты подменяют их короткими (window.__anixPartyTiming) — логика та же, ждать меньше
const TIMING = {
  hb: 10000, gone: 32000, // сердцебиение; участник пропал, если от него столько ничего
  ref: 3000, // ведущий переопубликует отсчёт
  stale: 15000, // отсчёт без автора старше этого — «мёртвая» комната
  hostGone: 2000, // хост пропал (закрыл приложение, оборвалась связь) столько назад — хостом становится ведущий
  joinQuiet: 6000, // только вошедший столько не берёт на себя роль ведущего
  synced: 5000, empty: 7000, ping: 8000,
  confirmGone: 4000, // «последняя воля» от одного брокера — столько ждём, отзовётся ли участник
};
const T = (k) => window.__anixPartyTiming?.[k] ?? TIMING[k];
const DEAD = 0.06; // мёртвая зона 60 мс — на слух неразличимо даже при двух устройствах в одной комнате
const SEEK_AT = 1.0; // порог мгновенной перемотки вместо долгой подгонки скоростью
const NUDGE_MAX = 0.12; // максимальная мягкая коррекция скорости (±12%)
const COOLDOWN_MS = 850; // время стабилизации после программной перемотки
const WARM_MS = 6000; const WARM_SEEK = 0.28; // первые секунды после пуска/смены озвучки: жёсткий догон
const PAUSE_TOL = 0.08; // точность кадра на паузе (80 мс)
const WAIT_MAX_MS = 10000; const GO_DELAY_MS = 500;
const SYNC_TICK_MS = 400; // частота сверки при открытом плеере

const listeners = new Set();
let room = null;
const emit = (type, data) => { for (const fn of listeners) { try { fn(type, data); } catch (e) { console.error(e); } } };

export const party = {
  get room() { return room; },
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  create: () => enter(newCode(), true),
  join: (code) => { const c = normCode(code); if (!c) throw new Error('Неверный код комнаты'); return enter(c, false); },
  leave,
  fmtCode,
  intent: null, // { queue: 'any' } — «Предложить»: выбранная серия любого аниме уйдёт в очередь (party/ui.js, suggestMode)
};

// служебное уведомление комнаты — той же карточкой, что действия участников и чат (party/ui.js)
const info = (text) => emit('notice', { system: true, text });
const myName = () => auth.profile?.login || `Гость ${room?.peerId.slice(0, 4).toUpperCase() || ''}`;
const fmtTime = (s) => { s = Math.max(0, Math.floor(s)); const m = Math.floor(s / 60); return `${m}:${String(s % 60).padStart(2, '0')}`; };
// Ключ контента включает typeId (озвучку), sourceId и номер серии — две озвучки одного релиза никогда не путаются
export const contentKey = (c) => (c ? `${c.releaseId}:${c.typeId || 0}:${c.sourceId || 0}:${c.position}` : '');
const sameEpisode = (a, b) => !!(a && b && a.releaseId === b.releaseId && a.position === b.position);
const normName = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

async function enter(code, creator) {
  if (room) await leave();
  const peerId = randomId(6);
  const r = {
    code, peerId, creator, joinedAt: Date.now(),
    members: new Map(), // peerId → { name, avatar, joinedAt, lastSeen }
    clocks: new Map(), // peerId → [{ off, rtt }] — off = их часы − мои
    lastBurstAt: 0,
    state: null, chat: [], readies: new Map(), player: null, timers: [], net: null,
    synced: creator, pending: null, // вошедший не трогает общее состояние, пока не узнал его (или комната пуста)
    myAdds: new Map(), hostGoneAt: 0, // мои предложения, ещё не подтверждённые чужим состоянием; когда пропал хост
    openSeq: 0,
  };
  room = r;
  try {
    r.net = await connectRoom(code, { peerId, onMessage, onGone: (id, url) => brokerGone(id, url), onStatus: () => emit('status') });
  } catch (e) { if (room === r) { room = null; emit('left'); } throw e; } // нет связи ни с одним брокером
  if (room !== r) { r.net.close(); return null; }
  const hello = () => ({ name: myName(), avatar: auth.profile?.avatar || '', joinedAt: r.joinedAt });
  // брокерам нужно время на подключение: присутствие и первые пинги — по готовности
  const greet = () => { if (room !== r) return; r.net.setPresence(hello()); r.net.send('hb', hello()); pingBurst(true); };
  addTimeout(r, greet, 700);
  addTimeout(r, greet, 2800);
  if (!creator) addTimeout(r, () => { if (room === r && !r.synced) { r.synced = true; flushPending(); } }, T('synced'));
  // вошли, а никого нет: неверный код или друг ещё не зашёл — комната при этом остаётся, можно ждать
  if (!creator) addTimeout(r, () => { if (room === r && !r.members.size) info(r.state && r.state.content ? 'В комнате сейчас никого — серия на паузе, пока кто-нибудь не зайдёт' : 'В комнате пока никого — проверьте код или подождите друга'); }, T('empty'));
  r.timers.push(setInterval(() => { r.net.send('hb', hello()); pruneMembers(); }, T('hb')));
  r.timers.push(setInterval(() => sendPing(), T('ping')));
  r.timers.push(setInterval(leaderDuties, 350));
  r.timers.push(setInterval(() => syncPlayer(false), SYNC_TICK_MS));
  // пропуск опенинга/эндинга — настройка комнаты; поначалу — как в личных настройках создателя
  const skip = { opening: prefs.get('SKIP_OPENING') === 'auto', ending: prefs.get('SKIP_ENDING') === 'auto', filler: !!prefs.get('SKIP_FILLERS') };
  if (creator) r.state = { seq: 0, cmd: '', content: null, paused: true, pos: 0, at: Date.now(), from: peerId, rate: 1, wait: null, ctrl: 'all', host: peerId, queue: [], gone: [], skip };
  emit('joined');
  return r;
}

// Закрыли приложение (или вкладку), не выйдя из комнаты: рвём соединения с брокерами без «до свидания» — брокер сразу
// публикует «последнюю волю», и остальные видят уход через секунды, а не через ~30 с ожидания сердцебиения
addEventListener('pagehide', () => { if (room && room.net) room.net.drop(); });
// Вернулись из фона на телефоне/ПК — сразу калибруем часы и догоняем точную позицию комнаты
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && room) {
    pingBurst(false);
    syncPlayer(true);
  }
});

async function leave() {
  const r = room; if (!r) return;
  // уходит хост — сразу отдаёт права самому давнему из остальных
  if (r.state && r.state.host === r.peerId && r.members.size) {
    const next = [...r.members].reduce((a, b) => (b[1].joinedAt < a[1].joinedAt ? b : a))[0];
    try { commit({ host: next }); } catch { /* связь уже закрыта */ }
  }
  room = null;
  for (const t of r.timers) { clearInterval(t); clearTimeout(t); }
  if (r.player) r.player.unbind();
  try { r.net && r.net.send('bye', {}); } catch { /* уже закрыто */ }
  setTimeout(() => r.net && r.net.close(), 200);
  emit('left');
}
function addTimeout(r, fn, ms) {
  if (!r) return 0;
  let id = 0;
  id = setTimeout(() => {
    const idx = r.timers.indexOf(id);
    if (idx >= 0) r.timers.splice(idx, 1);
    fn();
  }, ms);
  r.timers.push(id);
  return id;
}

// --- участники и часы ---
function seenMember(id, d, retained = false) {
  if (id === room.peerId) return;
  const m = room.members.get(id);
  const fresh = !m;
  const lastSeen = retained ? Math.max(m?.lastSeen || 0, Date.now() - T('gone') + 12000) : Date.now();
  const named = !!(d?.name || m?.named);
  room.members.set(id, { name: d?.name || m?.name || 'Участник', named, avatar: d?.avatar ?? m?.avatar ?? '', joinedAt: d?.joinedAt || m?.joinedAt || Date.now(), lastSeen, announced: m?.announced });
  const now = room.members.get(id);
  if (!named && fresh) room.net.send('who', { to: id });
  if (named && !now.announced) {
    now.announced = true;
    if (!retained && Date.now() - room.joinedAt > 3000) say(id, 'Заходит в комнату');
  }
  if (fresh) pingBurst(false);
  if (fresh || (named && !m?.named)) emit('members');
}
const helloData = () => ({ name: myName(), avatar: auth.profile?.avatar || '', joinedAt: room.joinedAt });
let lastWho = 0;
function dropMember(id) {
  const m = room && room.members.get(id); if (!m) return;
  room.members.delete(id); room.clocks.delete(id);
  emit('notice', { from: id, who: m.name, avatar: m.avatar, text: 'Выходит из комнаты' });
  emit('members');
}
function brokerGone(id, url) {
  const m = room && room.members.get(id); if (!m) return;
  const at = Date.now();
  if (!m.goneVia || at - m.goneVia.at > 3000) m.goneVia = { at, urls: new Set() };
  m.goneVia.urls.add(url);
  if (m.goneVia.urls.size >= 2) { dropMember(id); return; }
  room.net.send('who', { to: id });
  addTimeout(room, () => { const x = room && room.members.get(id); if (x && x.lastSeen < at) dropMember(id); }, T('confirmGone'));
}
function pruneMembers() { for (const [id, m] of room.members) if (Date.now() - m.lastSeen > T('gone')) dropMember(id); }
function sendPing() {
  if (!room || !room.net) return;
  room.net.send('ping', { t0: Date.now(), m0: Math.round(performance.now() * 100) / 100 });
}
function pingBurst(force = false) {
  if (!room) return;
  const now = Date.now();
  if (!force && now - room.lastBurstAt < 1800) return;
  room.lastBurstAt = now;
  const delays = [0, 180, 420, 780, 1250];
  for (const ms of delays) addTimeout(room, () => sendPing(), ms);
}
// Часы участника → мои: медиана 3 замеров с наименьшим RTT из последних 12 (отсекает всплески Wi-Fi/LTE)
function offsetOf(id) {
  if (!id || id === room.peerId) return 0;
  const s = room.clocks.get(id); if (!s || !s.length) return 0;
  const best = s.slice().sort((a, b) => a.rtt - b.rtt).slice(0, Math.min(3, s.length));
  best.sort((a, b) => a.off - b.off);
  return best[Math.floor(best.length / 2)].off;
}
const toLocal = (t, from) => t - offsetOf(from);
export function present() { return [{ id: room.peerId, name: myName(), avatar: auth.profile?.avatar || '', joinedAt: room.joinedAt, me: true }, ...[...room.members].map(([id, m]) => ({ id, ...m }))]; }
const leaderId = () => present().reduce((a, b) => (b.joinedAt < a.joinedAt || (b.joinedAt === a.joinedAt && b.id < a.id) ? b : a)).id;
const nameOf = (id) => (id === room.peerId ? 'Вы' : room.members.get(id)?.name || 'Участник');

// --- сообщения ---
function onMessage(msg, { retained }) {
  if (!room || !msg || typeof msg !== 'object') return;
  const { from, k, d } = msg;
  const data = d && typeof d === 'object' ? d : null;
  if (k === 'hello' || k === 'hb') { seenMember(from, data, retained); return; }
  if (k !== 'st' || !retained) { const m = room.members.get(from); if (m) m.lastSeen = Date.now(); else if (k !== 'bye') seenMember(from, null); }
  if (k === 'bye') { dropMember(from); return; }
  if (k === 'ping') {
    if (!data) return;
    const t1 = Date.now();
    room.net.send('pong', { to: from, t0: data.t0, m0: data.m0, t1, t2: Date.now() });
    return;
  }
  if (k === 'who') { if (data && data.to === room.peerId && Date.now() - lastWho > 1500) { lastWho = Date.now(); room.net.send('hb', helloData()); } return; }
  if (k === 'pong' && data && data.to === room.peerId) {
    const t3 = Date.now();
    const t2 = data.t2 || data.t1;
    const proc = Math.max(0, t2 - data.t1);
    const rtt = typeof data.m0 === 'number' ? Math.max(0, performance.now() - data.m0 - proc) : Math.max(0, (t3 - data.t0) - proc);
    if (!Number.isFinite(rtt) || rtt > 5000) return; // отбросить аномально зависший пакет
    const off = ((data.t1 - data.t0) + (t2 - t3)) / 2;
    if (!Number.isFinite(off)) return;
    const s = room.clocks.get(from) || [];
    s.push({ off, rtt });
    if (s.length > 12) s.shift();
    room.clocks.set(from, s);
    return;
  }
  if (k === 'st') { if (data) receiveState(data); return; }
  if (k === 'ready') { if (!data) return; const set = room.readies.get(data.wait) || new Set(); set.add(from); room.readies.set(data.wait, set); return; }
  if (k === 'chat') { if (!data) return; pushChat({ from, name: nameOf(from), text: String(data.text || '').slice(0, 500), t: Date.now() }); }
}
function pushChat(m) {
  room.chat.push(m); if (room.chat.length > 5000) room.chat.shift();
  emit('chat', m);
}
export function sendChat(text) {
  text = String(text || '').trim().slice(0, 500); if (!text || !room) return;
  room.net.send('chat', { text });
  pushChat({ from: room.peerId, name: 'Вы', text, t: Date.now(), me: true });
}

// --- общее состояние ---
function compare(a, b) { if (!b) return 1; if (a.seq !== b.seq) return a.seq - b.seq; return a.cmd === b.cmd ? 0 : a.cmd > b.cmd ? 1 : -1; }
function receiveState(next) {
  if (!room.synced) { room.synced = true; addTimeout(room, flushPending, 0); }
  const cur = room.state; const c = compare(next, cur);
  if (c < 0) return;
  room.state = next;
  if (next.from && next.from !== room.peerId && !room.clocks.has(next.from)) pingBurst(false);
  if (c === 0) {
    // Свежий периодический отсчёт ведущего: сразу сверяем плеер, не дожидаясь следующего тика
    syncPlayer(false);
    return;
  }
  if (cur && cur.seq > 0) notice(cur, next);
  if (cur && cur.host !== next.host) emit('host', { host: next.host, by: next.from });
  emit('state');
  readdMine();
  applyToPlayer(cur);
}
function commit(patch) {
  const s = room.state || { seq: 0, ctrl: 'all', host: room.peerId, rate: 1 };
  const pos = 'pos' in patch || !s.content ? {} : { pos: expected(s) };
  const next = { ...s, ...pos, why: null, ...patch, seq: s.seq + 1, cmd: randomId(4), from: room.peerId, at: patch.at || Date.now() };
  room.state = next;
  room.net.setState(next);
  emit('state');
  if (s.host !== next.host) emit('host', { host: next.host, by: room.peerId });
  return next;
}
export const canControl = () => { if (!room) return true; const s = room.state; return !s || s.ctrl !== 'host' || s.host === room.peerId || !present().some((p) => p.id === s.host); };
export const isHost = () => !!room && room.state?.host === room.peerId;
export function setControl(ctrl) { if (isHost()) commit({ ctrl }); }
export const roomSkip = (kind) => !!room?.state?.skip?.[kind];
export function setRoomSkip(kind, on) { if (isHost()) commit({ skip: { ...(room.state.skip || {}), [kind]: !!on } }); }
export function partySkipAuto(kind) {
  if (!room || !roomSkip(kind)) return false;
  const host = room.state.host;
  return host === room.peerId || (!room.members.has(host) && leaderId() === room.peerId);
}
export function giveHost(id) { if (room && isHost() && room.members.has(id)) commit({ host: id }); }
export const memberName = (id) => nameOf(id);

// --- очередь «Дальше» ---
const queue = () => room.state?.queue || [];
const gone = (id) => [...(room.state?.gone || []), id].slice(-50);
export function queueAdd(content) {
  const item = { id: randomId(4), content, by: room.peerId, byName: myName() };
  room.myAdds.set(item.id, item);
  commit({ queue: [...queue(), item] });
}
export function queueRemove(id) {
  const it = queue().find((x) => x.id === id); if (!it || !(isHost() || it.by === room.peerId)) return;
  room.myAdds.delete(id);
  commit({ queue: queue().filter((x) => x.id !== id), gone: gone(id) });
}
export function queueMove(id, to) {
  if (!isHost()) return;
  const q = queue().slice(); const from = q.findIndex((x) => x.id === id); if (from < 0) return;
  const [it] = q.splice(from, 1); q.splice(Math.max(0, Math.min(q.length, to)), 0, it);
  commit({ queue: q });
}
export function queuePlay(id) {
  const it = queue().find((x) => x.id === id); if (!it) return;
  if (!canControl()) { info('Включает только хост'); return; }
  room.myAdds.delete(id);
  const prev = room.state;
  commit({ content: it.content, paused: true, pos: 0, wait: randomId(4), queue: queue().filter((x) => x.id !== id), gone: gone(id), why: 'queue' });
  applyToPlayer(prev);
}
export function partyEnded() {
  if (!room) return false;
  const first = queue()[0];
  if (first && canControl()) { queuePlay(first.id); return true; }
  info(first ? 'Серии закончились — следующее в очереди включит хост' : 'Серии закончились — предложите, что смотреть дальше');
  return false;
}
function readdMine() {
  const s = room.state;
  for (const [id, it] of room.myAdds) {
    if ((s.gone || []).includes(id)) room.myAdds.delete(id);
    else if (queue().some((x) => x.id === id)) { if (s.from !== room.peerId) room.myAdds.delete(id); }
    else addTimeout(room, () => { if (room && room.myAdds.has(id) && !queue().some((x) => x.id === id)) commit({ queue: [...queue(), it] }); }, 300);
  }
}

// Уведомление о чужом действии: кто и что сделал (party/ui.js показывает карточкой с аватаром)
const say = (from, text) => emit('notice', { from, who: nameOf(from), text });
const fmtDelta = (sec) => { sec = Math.round(Math.abs(sec)); const m = Math.floor(sec / 60); const r = sec % 60; return m ? `${m} мин${r ? ` ${r} с` : ''}` : `${r} с`; };
function notice(prev, s) {
  if (s.from === room.peerId) return;
  const from = s.from; const c = s.content;
  const q0 = prev.queue || []; const q1 = s.queue || [];
  if (c && contentKey(prev.content) !== contentKey(c)) {
    const sameDub = prev.content && prev.content.releaseId === c.releaseId && prev.content.typeId === c.typeId && prev.content.sourceId === c.sourceId;
    const fillers = /^fillers:(\d+)$/.exec(s.why || '');
    if (s.why === 'queue') say(from, `Из очереди: ${c.title} · ${c.epName}`);
    else if (fillers) say(from, `Следующая серия: ${c.epName} — пропущено ${fillersText(Number(fillers[1]))}`);
    else if (sameEpisode(prev.content, c)) say(from, `Озвучка: ${c.dub || 'другая'}${c.sourceName ? ` · ${c.sourceName}` : ''}`);
    else if (sameDub) say(from, `${c.position > prev.content.position ? 'Следующая' : 'Предыдущая'} серия: ${c.epName}`);
    else say(from, `Включает: ${c.title} · ${c.epName}${c.dub ? ` (${c.dub})` : ''}`);
    return;
  }
  if (prev.ctrl !== s.ctrl) { say(from, s.ctrl === 'host' ? 'Теперь управляет только хост' : 'Теперь управлять могут все'); return; }
  for (const k of ['opening', 'ending', 'filler']) {
    if (!!prev.skip?.[k] === !!s.skip?.[k]) continue;
    if (k === 'filler') say(from, s.skip[k] ? 'Филлеры теперь пропускаются' : 'Филлеры больше не пропускаются');
    else say(from, `${k === 'opening' ? 'Опенинг' : 'Эндинг'} ${s.skip[k] ? 'теперь пропускается сам' : 'больше не пропускается сам'}`);
    return;
  }
  if (q1.length > q0.length) { const it = q1[q1.length - 1]; say(it.by, `Предлагает: ${it.content.title} · ${it.content.epName}`); return; }
  if (q1.length < q0.length) {
    const gone = q0.find((x) => !q1.some((y) => y.id === x.id));
    if (gone) say(from, gone.by === room.peerId ? `Убрал(а) ваше предложение: ${gone.content.title}` : `Убрано из очереди: ${gone.content.title} · ${gone.content.epName}`);
    return;
  }
  if (q1.length && q0.map((x) => x.id).join() !== q1.map((x) => x.id).join()) { say(from, 'Порядок в очереди изменён'); return; }
  if (prev.paused !== s.paused && !s.wait) { say(from, s.paused ? 'Пауза' : 'Продолжение'); return; }
  const was = prev.paused || prev.wait ? prev.pos : prev.pos + ((toLocal(s.at, s.from) - toLocal(prev.at, prev.from)) / 1000) * prev.rate;
  const delta = s.pos - was;
  if (s.why === 'skip-opening') say(from, 'Пропущен опенинг');
  else if (s.why === 'skip-ending') say(from, 'Пропущен эндинг');
  else if (Math.abs(delta) > 3) say(from, `Перемотка ${delta > 0 ? 'вперёд' : 'назад'} на ${fmtDelta(delta)} · ${fmtTime(s.pos)}`);
  else if (prev.rate !== s.rate) say(from, `Скорость ${String(s.rate).replace('.', ',')}x`);
}
let nextWhy = null;
export function partyWhy(why) { nextWhy = { why, at: Date.now() }; }
const takeWhy = () => { const w = nextWhy && Date.now() - nextWhy.at < 3000 ? nextWhy.why : null; nextWhy = null; return w; };
const stale = (s) => s.from !== room.peerId && !room.members.has(s.from) && Date.now() - toLocal(s.at, s.from) > T('stale');
// где сейчас должна быть серия по общему состоянию
export function expected(s) {
  if (!s) return 0;
  if (s.paused || s.wait || stale(s)) return Math.max(0, s.pos || 0);
  const dt = (Date.now() - toLocal(s.at, s.from)) / 1000;
  return Math.max(0, (s.pos || 0) + Math.max(0, dt) * (s.rate || 1));
}

// Ведущий: свежий отсчёт для опоздавших и тех, кто не знает часов автора; одновременный запуск после ожидания всех
let lastRef = 0;
function leaderDuties() {
  if (!room || !room.state || leaderId() !== room.peerId) return;
  if (!room.creator && Date.now() - room.joinedAt < T('joinQuiet')) return;
  const s = room.state;
  if (stale(s) && !s.paused) { commit({ paused: true, pos: s.pos, wait: null }); syncPlayer(true); return; }
  if (s.host && s.host !== room.peerId && !room.members.has(s.host)) {
    if (!room.hostGoneAt) room.hostGoneAt = Date.now();
    else if (Date.now() - room.hostGoneAt > T('hostGone')) { room.hostGoneAt = 0; commit({ host: room.peerId }); return; }
  } else room.hostGoneAt = 0;
  if (s.wait) {
    const ready = room.readies.get(s.wait) || new Set();
    const all = present().every((p) => (p.me ? room.player?.isReady() : ready.has(p.id)));
    if (all || Date.now() - toLocal(s.at, s.from) > WAIT_MAX_MS) {
      commit({ wait: null, paused: false, pos: s.pos, at: Date.now() + GO_DELAY_MS });
      // Запускаем свой плеер в тот же назначенный момент, не дожидаясь следующего тика таймера!
      syncPlayer(true);
    }
    return;
  }
  if (Date.now() - lastRef > T('ref') && s.content) {
    lastRef = Date.now();
    const ref = { ...s, pos: expected(s), at: Date.now(), from: room.peerId };
    room.state = ref; room.net.setState(ref);
  }
}

// --- плеер ---
export function bindPlayer(ctl) {
  if (!room) return null;
  const v = ctl.video;
  let progSeek = null; let progSeekAt = 0;
  let rateSet = v.playbackRate;
  let cooldown = 0; let playTimer = 0; let playRaf = 0;
  let lead = 0.22; let seekAt = 0; let warmUntil = 0;
  let playLead = 45; let playReqAt = 0; // адаптивная компенсация задержки запуска <video>.play(), мс
  let selfPause = 0; let stalledAt = 0;
  const clampTime = (t) => {
    const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration - 0.1 : Infinity;
    return Math.max(0, Math.min(d, Number(t) || 0));
  };
  const quietPause = () => { if (!v.paused) { selfPause = Date.now(); v.pause(); } };
  const cancelPlay = () => { clearTimeout(playTimer); playTimer = 0; cancelAnimationFrame(playRaf); playRaf = 0; };
  const p = {
    ctl,
    isReady: () => !ctl.isLoading() && v.readyState >= 3,
    unbind() {
      for (const [e, f] of evs) v.removeEventListener(e, f);
      cancelPlay();
      clearTimeout(pipTimer);
      if (room && room.player === p) room.player = null;
    },
    seek(t) {
      const target = clampTime(t);
      progSeek = target; progSeekAt = Date.now();
      v.currentTime = target;
      cooldown = Date.now() + COOLDOWN_MS;
      seekAt = Date.now();
    },
    seekLive(s) { p.seek(expected(s) + lead * (s.rate || 1)); },
    rate(r) {
      const requested = Math.max(0.25, Math.min(4, Number(r) || 1));
      const isIos = document.documentElement.classList.contains('ios');
      const rr = isIos ? Math.min(2, requested) : requested;
      rateSet = rr;
      if (Math.abs(v.defaultPlaybackRate - rr) > 0.001) v.defaultPlaybackRate = rr;
      if (Math.abs(v.playbackRate - rr) > 0.001) v.playbackRate = rr;
    },
    // Точный одновременный пуск в назначенный момент с rAF-выравниванием последних 32 мс и компенсацией старта
    playAt(when, targetPos) {
      cancelPlay();
      const fire = () => {
        if (!room || room.player !== p) return;
        const s = room.state;
        if (!s || s.paused || s.wait) return;
        if (targetPos != null && Math.abs(v.currentTime - targetPos) > PAUSE_TOL) p.seek(targetPos);
        playReqAt = Date.now();
        if (v.paused) v.play().catch(() => {});
      };
      const target = when - playLead;
      const wait = target - Date.now();
      if (wait <= 12) { fire(); return; }
      quietPause();
      const spin = () => {
        playRaf = 0;
        if (Date.now() >= target - 4) { fire(); return; }
        playRaf = requestAnimationFrame(spin);
      };
      if (wait > 36) playTimer = setTimeout(() => { playTimer = 0; spin(); }, wait - 28);
      else spin();
    },
  };
  const userAct = (fn) => () => {
    const s = room && room.state;
    if (!s || !s.content || ctl.isLoading() || contentKey(ctl.content()) !== contentKey(s.content)) return;
    fn(s);
  };
  const act = (patch) => {
    if (!canControl()) { info('Управляет только хост'); syncPlayer(true); return; }
    commit({ ...patch, why: takeWhy() });
  };
  let pipTimer = 0;
  const pauseCmd = userAct((s) => { if (!s.paused && !v.ended && !s.wait && Date.now() - selfPause > 500) act({ paused: true, pos: v.currentTime }); });
  const evs = [
    ['play', userAct((s) => { if (s.paused || s.wait) act({ paused: false, wait: null, pos: v.currentTime }); })],
    ['pause', () => {
      clearTimeout(pipTimer);
      if (!ctl.nearPip?.()) { pauseCmd(); return; }
      pipTimer = setTimeout(() => { if (ctl.inPip?.() && v.paused) pauseCmd(); }, 400);
    }],
    ['seeked', userAct((s) => {
      if (progSeek != null && Date.now() - progSeekAt < 3500 && Math.abs(v.currentTime - progSeek) < 0.35) { progSeek = null; return; }
      progSeek = null;
      if (Math.abs(v.currentTime - expected(s)) > 0.35) act({ pos: v.currentTime });
    })],
    ['ratechange', userAct((s) => {
      const isIos = document.documentElement.classList.contains('ios');
      const roomRate = s.rate || 1;
      const effectiveRoomRate = isIos ? Math.min(2, roomRate) : roomRate;
      if (Math.abs(v.playbackRate - rateSet) > 0.002 && Math.abs(v.playbackRate - effectiveRoomRate) > 0.002) {
        rateSet = v.playbackRate;
        if (nextWhy && /^skip-/.test(nextWhy.why)) nextWhy = null;
        act({ rate: v.playbackRate, pos: v.currentTime });
      }
    })],
    ['canplay', () => { const s = room && room.state; if (s && s.wait && p.isReady()) room.net.send('ready', { wait: s.wait }); }],
    ['waiting', () => { if (!stalledAt && !v.paused) stalledAt = Date.now(); }],
    ['playing', () => {
      const now = Date.now();
      if (seekAt && now - seekAt < 4000) lead = Math.max(0.05, Math.min(1.2, lead * 0.55 + ((now - seekAt) / 1000) * 0.45));
      seekAt = 0;
      if (playReqAt && now - playReqAt < 600) playLead = Math.max(15, Math.min(140, playLead * 0.6 + (now - playReqAt) * 0.4));
      playReqAt = 0;
      // Если участник буферизовался и отстал — сразу подтягиваемся к комнате без ожидания
      if (stalledAt && now - stalledAt > 180) {
        stalledAt = 0;
        cooldown = 0;
        queueMicrotask(() => p.sync(true));
      } else {
        stalledAt = 0;
      }
    }],
  ];
  for (const [e, f] of evs) v.addEventListener(e, f);
  p.sync = (hard) => {
    const s = room && room.state;
    if (!s || !s.content || ctl.isLoading() || contentKey(ctl.content()) !== contentKey(s.content)) return;
    const baseRate = s.rate || 1;
    if (s.paused || s.wait || stale(s)) {
      cancelPlay();
      if (!v.paused) quietPause();
      if (Math.abs(v.currentTime - s.pos) > PAUSE_TOL) p.seek(s.pos);
      p.rate(baseRate);
      if (s.wait && p.isReady()) room.net.send('ready', { wait: s.wait });
      return;
    }
    const startLocal = toLocal(s.at, s.from);
    if (startLocal > Date.now() + 20) {
      if (Math.abs(v.currentTime - s.pos) > PAUSE_TOL) p.seek(s.pos);
      p.rate(baseRate);
      p.playAt(startLocal, s.pos);
      warmUntil = startLocal + WARM_MS;
      return;
    }
    const d = expected(s) - v.currentTime;
    if (v.paused) {
      if (Math.abs(d) > PAUSE_TOL) p.seekLive(s);
      p.rate(baseRate);
      playReqAt = Date.now();
      v.play().catch(() => {});
      warmUntil = Date.now() + WARM_MS;
      return;
    }
    if (v.seeking || v.readyState < 3 || (!hard && Date.now() < cooldown)) return;
    const warm = Date.now() < warmUntil;
    if (Math.abs(d) > SEEK_AT || ((hard || warm) && Math.abs(d) > (warm ? WARM_SEEK : 0.45))) {
      p.seekLive(s);
      p.rate(baseRate);
      return;
    }
    if (Math.abs(d) > DEAD) {
      const nudgeFactor = Math.max(-NUDGE_MAX, Math.min(NUDGE_MAX, d * 0.65));
      p.rate(baseRate * (1 + nudgeFactor));
    } else {
      p.rate(baseRate);
    }
  };
  if (room.player) room.player.unbind();
  room.player = p;
  emit('player');
  return p;
}
function syncPlayer(hard) { if (room && room.player && room.player.sync) room.player.sync(hard); }

// «3 филлера», «5 филлеров»
export function fillersText(n) {
  const a = n % 100; const b = n % 10;
  return `${n} ${a > 10 && a < 20 ? 'филлеров' : b === 1 ? 'филлер' : b > 1 && b < 5 ? 'филлера' : 'филлеров'}`;
}

// Плеер загрузил серию: своя смена серии/озвучки → команда комнате; пришедшая от комнаты — синхронизация.
export function playerEpisode(content, at = null, why = null) {
  if (!room || !room.player) return;
  if (!room.synced) { room.pending = { content, at, why }; return; }
  const s = room.state;
  if (s && contentKey(s.content) === contentKey(content)) { syncPlayer(true); return; }
  if (!canControl() && s && s.content) { info('Серию выбирает хост'); applyToPlayer(null); return; }
  if (at && at.wait) commit({ content, paused: true, pos: Math.max(0, at.pos || 0), wait: randomId(4), why });
  else if (at) commit({ content, paused: !!at.paused, pos: Math.max(0, at.pos || 0), wait: null, why });
  else if (s && sameEpisode(s.content, content)) {
    // Та же серия в другой озвучке — с того же места, а не с начала
    const alone = [...room.members.keys()].every((id) => id === room.peerId);
    const mine = db.getEpisode(s.content.releaseId, s.content.sourceId, s.content.position)?.playbackPosition;
    const pos = alone && mine > 0 ? mine / 1000 : expected(s);
    const keepPaused = !alone && !!s.paused;
    commit({ content, paused: true, pos, wait: keepPaused ? null : randomId(4), why: why || 'dub' });
  } else commit({ content, paused: true, pos: 0, wait: randomId(4), why });
}
function flushPending() {
  const p = room && room.pending; if (!p) return;
  room.pending = null;
  if (room.state && room.state.content) applyToPlayer(null); else playerEpisode(p.content, p.at, p.why);
}

// Состояние изменилось: другая серия или озвучка — открываем её (в открытом плеере или новом), иначе — подгоняем плеер
async function applyToPlayer(prev) {
  const s = room && room.state; if (!s || !s.content) return;
  const pl = room.player;
  if (pl && contentKey(pl.ctl.content()) === contentKey(s.content)) { syncPlayer(true); return; }
  if (prev && contentKey(prev.content) === contentKey(s.content) && !pl) return; // плеер закрыт пользователем — не навязываем
  if (pl && pl.ctl.loadPosition(s.content)) return; // та же озвучка и источник — серия переключится в открытом плеере
  await openContent(s.content);
}

// Надёжный подбор серии и озвучки комнаты: сначала точный (typeId, sourceId), при сбое — подбор по озвучке и источнику
async function resolveRoomEpisodes(c) {
  const sort = c.sort || 1;
  // 1. Прямой точный запрос (99% случаев: совпадение typeId + sourceId 1-в-1)
  if (c.typeId && c.sourceId) {
    try {
      const eps = await A.episodes(c.releaseId, c.typeId, c.sourceId, sort);
      const list = eps.episodes || [];
      const index = list.findIndex((e) => e.position === c.position);
      if (index >= 0) return { episodes: list, index, typeId: c.typeId, dub: c.dub, exact: true };
    } catch { /* пробуем подобрать по озвучке/источнику */ }
  }
  // 2. Если ID источника или озвучки разошёлся (например, зеркало или обновлённый источник) — подбираем ту же озвучку
  try {
    const tr = await A.types(c.releaseId);
    const types = tr.types || [];
    const wantDub = normName(c.dub);
    const ty = types.find((x) => x.id === c.typeId)
      || (wantDub && types.find((x) => normName(x.name) === wantDub))
      || (wantDub && types.find((x) => normName(x.name).includes(wantDub) || wantDub.includes(normName(x.name))));
    if (!ty) return null;
    const sr = await A.sources(c.releaseId, ty.id);
    const sources = sr.sources || [];
    const wantSrc = normName(c.sourceName);
    const ordered = [
      ...sources.filter((x) => x.id === c.sourceId),
      ...sources.filter((x) => x.id !== c.sourceId && wantSrc && normName(x.name) === wantSrc),
      ...sources.filter((x) => x.id !== c.sourceId && (!wantSrc || normName(x.name) !== wantSrc)),
    ];
    for (const src of ordered) {
      try {
        const eps = await A.episodes(c.releaseId, ty.id, src.id, sort);
        const list = eps.episodes || [];
        const index = list.findIndex((e) => e.position === c.position);
        if (index >= 0) return { episodes: list, index, typeId: ty.id, dub: ty.name || c.dub, exact: ty.id === c.typeId && src.id === c.sourceId };
      } catch { /* следующий источник этой озвучки */ }
    }
  } catch { /* ignore */ }
  return null;
}

// Серия комнаты другой озвучки или другого аниме: открытый плеер переключится на неё сам (player.js, replace)
export async function openContent(c) {
  if (!c) return;
  const r = room;
  const seq = r ? ++r.openSeq : 0;
  try {
    const [rel, found] = await Promise.all([A.release(c.releaseId, true).catch(() => ({})), resolveRoomEpisodes(c)]);
    if (r && (room !== r || seq !== r.openSeq)) return; // пока грузили, комната уже выбрала другую серию/озвучку
    if (!found) { info('Эта серия или озвучка у вас не открывается'); return; }
    const release = rel.release || { id: c.releaseId, title_ru: c.title, image: c.image };
    const { openBuiltinPlayer } = await import('../player.js');
    const targetSec = r && r.state && contentKey(r.state.content) === contentKey(c) ? expected(r.state) : 0;
    openBuiltinPlayer({
      release,
      episodes: found.episodes,
      index: found.index,
      sort: c.sort || 1,
      typeId: found.typeId,
      dub: found.dub || c.dub,
      keepMini: true,
      startAt: targetSec > 0.2 ? Math.round(targetSec * 1000) : 0,
      partyContent: found.exact ? null : c, // если открыли через альтернативный источник той же озвучки — сохраняем ключ комнаты
    });
  } catch { info('Не удалось открыть серию комнаты'); }
}
