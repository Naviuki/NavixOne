'use strict';
require('./_failfast'); // упал — сразу FAIL, без ожидания таймаута
// Продолжение просмотра: сохранить позицию, открыть серию снова → диалог «Воспроизведение».
const { app, BrowserWindow } = require('electron');
const { start } = require('../server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  const srv = await start(0);
  const win = new BrowserWindow({ width: 1280, height: 760, show: false, webPreferences: { backgroundThrottling: false } });
  await win.loadURL(srv.url);
  const js = (c) => win.webContents.executeJavaScript(c, true);
  await sleep(3000);
  const waitFor = async (expr, ms = 25000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await js(expr).catch(() => null);
      if (v) return v;
      await sleep(250);
    }
    return null;
  };
  const open = () => js(`(async () => {
    const { openBuiltinPlayer } = await import('/js/player.js');
    const r = await (await fetch('/api/episode/1/1/8?sort=1')).json();
    if (!r || !Array.isArray(r.episodes) || !r.episodes.length) return { ok: false, count: 0 };
    window.__p = openBuiltinPlayer({ release: { id: 1, title_ru: 'Котёнок Ти' }, episodes: r.episodes, index: 0, sort: 1 });
    return { ok: true, count: r.episodes.length };
  })()`);
  let bad = 0;
  const check = (ok, label, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${extra ? ' — ' + extra : ''}`); if (!ok) bad++; };
  await js(`localStorage.removeItem('anixart.db.episodes'); 1`);
  const o1 = await open();
  if (!o1?.ok) {
    console.log('SKIP [resume] API не вернул серии для release=1');
    srv.server.close(); app.exit(0); return;
  }
  const v1 = await waitFor(`(() => { const v = document.querySelector('.player-overlay video'); return !!(v && v.readyState >= 1); })()`, 25000);
  check(!!v1, 'первое открытие: видео загрузилось');
  if (!v1) { srv.server.close(); app.exit(1); return; }
  const firstDlg = await js(`!!document.querySelector('.backdrop .dialog-title')`);
  check(!firstDlg, 'первое открытие: диалога «Продолжить?» нет', String(firstDlg));
  await js(`document.querySelector('.player-overlay video').currentTime = 42; 1`);
  await sleep(1500);
  await js(`window.__p.close(); 1`);
  const saved = await js(`JSON.stringify(Object.values(JSON.parse(localStorage.getItem('anixart.db.episodes')||'{}')).map(e=>e.playbackPosition))`);
  console.log('saved:', saved);
  await sleep(800);
  await open();
  const secondDlg = await waitFor(`(() => { const d = document.querySelector('.backdrop .dialog'); return d ? { title: d.querySelector('.dialog-title')?.textContent, items: [...d.querySelectorAll('.sheet-item')].map(b => b.textContent), paused: !!document.querySelector('.player-overlay video')?.paused } : null; })()`, 20000);
  check(!!secondDlg && secondDlg.items.includes('Продолжить'), 'повторное открытие: диалог с «Продолжить»', JSON.stringify(secondDlg));
  if (secondDlg) {
    await js(`[...document.querySelectorAll('.backdrop .sheet-item')].find(b => b.textContent === 'Продолжить')?.click(); 1`);
    await sleep(2500);
    const t = await js(`Math.round(document.querySelector('.player-overlay video')?.currentTime || 0)`);
    check(t >= 35, 'после «Продолжить» перемоталось к ~42 с', `t=${t}`);
  }
  srv.server.close(); app.exit(bad ? 1 : 0);
});
