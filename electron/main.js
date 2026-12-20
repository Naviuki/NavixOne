'use strict';
// Десктопное приложение (Windows / macOS / Linux): поднимает локальный сервер (прокси к бекенду Anixart)
// внутри процесса и открывает фронтенд в окне Chromium.
const { app, BrowserWindow, shell, Menu, nativeImage, session, ipcMain, nativeTheme, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { start } = require('../server');
const trt = require('./trt'); // ускорение апскейла на тензорных ядрах NVIDIA (Windows)
const { attachWebQuality } = require('./web-quality'); // веб-плеер: качество по «Приоритету качества»
const updater = require('./updater'); // автообновление из GitHub Releases

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';

// Папка данных на Windows — прежняя «Anix Desktop» (совместимость со старыми версиями); на macOS/Linux — «NavixOne».
if (IS_WIN && app.getPath('userData') === path.join(app.getPath('appData'), app.getName())) {
  app.setPath('userData', path.join(app.getPath('appData'), 'Anix Desktop'));
}

// На Linux НЕ форсируем Skia Vulkan: на X11 (Linux Mint / Cinnamon / XFCE / MATE) он ломает композитор
// и сбрасывает рендер в софтовый SwiftShader с дикими лагами. Вместо этого включаем безопасный WebGPU
// (Dawn), автоопределение X11/Wayland и аппаратное декодирование видео через GL.
// Экономим ~40–80 МБ ОЗУ на слабых ПК: не держим пустой запасной процесс рендерера Chromium
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess');

if (IS_LINUX) {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-unsafe-webgpu');
  app.commandLine.appendSwitch('enable-features', 'VaapiVideoDecodeLinuxGL,VaapiIgnoreDriverChecks');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
}

let win;
let serverInfo;

// Своя шапка окна: Windows — hidden + overlay (кнопки справа); macOS — hiddenInset (светофор слева); Linux — системная рамка.
const TITLEBAR_H = 63; // в строке шапки экрана (64 px) — без её нижней линии
const TITLEBAR_ARG = '--anix-titlebar'; // preload.js: окно со своей шапкой (в тестах и на Linux её нет)
ipcMain.handle('titlebar-colors', (e, { color, symbolColor, height = TITLEBAR_H } = {}) => {
  if (!IS_WIN) return false;
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w.isDestroyed() || typeof w.setTitleBarOverlay !== 'function') return false;
  if (!/^#[0-9a-f]{6}$/i.test(color) || !/^#[0-9a-f]{6}$/i.test(symbolColor)) return false;
  w.setTitleBarOverlay({ color, symbolColor, height: Math.max(24, Math.min(80, Math.round(height) || TITLEBAR_H)) });
  return true;
});

// Системная прозрачность/стекло ОС:
// - Windows: EnableTransparency в Personalize (0 -> выкл, 1 -> вкл)
// - macOS: Reduce Transparency (false -> вкл, true -> выкл)
// - Linux: только окружения с реальным системным размытием композитора (Hyprland или KDE Plasma KWin с включённым blur);
//   Cinnamon (Linux Mint), XFCE, MATE, GNOME и прочие без системного стекла -> явно false.
function readDesktopSystemGlass() {
  try {
    if (nativeTheme && nativeTheme.shouldUseHighContrastColors) return false;
    if (IS_WIN) {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize', '/v', 'EnableTransparency'], { encoding: 'utf8', timeout: 800, windowsHide: true });
      const m = /EnableTransparency\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
      return m ? parseInt(m[1], 16) !== 0 : false;
    }
    if (IS_MAC) {
      if (systemPreferences && typeof systemPreferences.getUserDefault === 'function') {
        if (systemPreferences.getUserDefault('reduceTransparency', 'boolean')) return false;
      }
      return true;
    }
    if (IS_LINUX) {
      if (process.env.HYPRLAND_INSTANCE_SIGNATURE) return true;
      const de = `${process.env.XDG_CURRENT_DESKTOP || ''} ${process.env.DESKTOP_SESSION || ''}`.toLowerCase();
      if (de.includes('kde') || de.includes('plasma')) {
        const home = process.env.HOME || '';
        const kwinrc = path.join(home, '.config', 'kwinrc');
        if (home && fs.existsSync(kwinrc)) {
          const txt = fs.readFileSync(kwinrc, 'utf8');
          if (/blurEnabled\s*=\s*false/i.test(txt)) return false;
          if (/blurEnabled\s*=\s*true/i.test(txt)) return true;
        }
      }
      return false;
    }
  } catch { /* fallback below */ }
  return false;
}

let lastSystemGlass = readDesktopSystemGlass();
function broadcastSystemGlass() {
  const next = readDesktopSystemGlass();
  if (next === lastSystemGlass) return;
  lastSystemGlass = next;
  if (typeof next === 'boolean' && win && !win.isDestroyed()) {
    win.webContents.send('system-glass', next);
  }
}
try {
  nativeTheme?.on?.('updated', broadcastSystemGlass);
  if (IS_MAC && systemPreferences?.subscribeNotification) {
    systemPreferences.subscribeNotification('AXReduceTransparencyStatusDidChange', broadcastSystemGlass);
  }
} catch { /* ignore */ }

// Порт должен быть постоянным: localStorage (вход, настройки, история серий) привязан к origin вместе с портом.
// Запасные порты — на случай, если основной занят чужой программой; 0 — крайний вариант.
const PORTS = [38371, 38372, 38373, 38374, 0];
async function startServer() {
  for (const p of PORTS) {
    try { return await start(p); } catch (e) { if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e; }
  }
  throw new Error('no free port');
}

function resolveAppIcon() {
  const candidates = [
    path.join(__dirname, '..', 'build', 'icon.png'),
    path.join(__dirname, '..', 'public', 'icon.png'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return nativeImage.createFromPath(p);
  }
  return undefined;
}

function setupMenu() {
  if (!IS_MAC) {
    Menu.setApplicationMenu(null);
    return;
  }
  // На macOS стандартное меню Edit обязательно, иначе не работают Cmd+C / Cmd+V / Cmd+A / Cmd+Q
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: 'О приложении NavixOne' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: 'Скрыть NavixOne' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: 'Завершить NavixOne' },
      ],
    },
    {
      label: 'Правка',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'Вид',
      submenu: [
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' },
        { type: 'separator' }, { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Окно',
      submenu: [
        { role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  if (!serverInfo) serverInfo = await startServer();
  const icon = resolveAppIcon();
  const customTitlebar = IS_WIN || IS_MAC;
  const winOpts = {
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 560,
    title: 'NavixOne',
    icon,
    backgroundColor: '#121212',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      v8CacheOptions: 'bypassHeatCheck',
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        ...(customTitlebar ? [TITLEBAR_ARG] : []),
        ...(typeof lastSystemGlass === 'boolean' ? [`--anix-sys-glass=${lastSystemGlass ? '1' : '0'}`] : []),
      ],
    },
  };
  if (IS_WIN) {
    winOpts.titleBarStyle = 'hidden';
    winOpts.titleBarOverlay = { color: '#121212', symbolColor: '#9e9e9e', height: TITLEBAR_H };
  } else if (IS_MAC) {
    winOpts.titleBarStyle = 'hiddenInset';
    winOpts.trafficLightPosition = { x: 14, y: 14 };
  }
  win = new BrowserWindow(winOpts);
  setupMenu();
  // во весь экран (F11, плеер) кнопок окна нет — полоса под них не нужна
  const sendFull = (on) => () => { if (!win.isDestroyed()) win.webContents.send('fullscreen', on); };
  for (const ev of ['enter-full-screen', 'enter-html-full-screen']) win.on(ev, sendFull(true));
  for (const ev of ['leave-full-screen', 'leave-html-full-screen']) win.on(ev, sendFull(false));
  attachWebQuality(win.webContents);
  const isAppOrigin = (rawUrl) => {
    try { return new URL(rawUrl).origin === new URL(serverInfo.url).origin; } catch { return false; }
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAppOrigin(url)) return { action: 'allow' };
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') shell.openExternal(parsed.toString());
    } catch { /* ignore invalid */ }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!isAppOrigin(url)) e.preventDefault();
  });
  // Закрывают окно (крестик, установка обновления): сначала место в открытой серии и история просмотра — на сервер
  // синхронизации (public/js/sync.js), чтобы на телефоне было продолжение. Не дольше 3 с: окно не «зависает»
  let leaving = false;
  win.on('close', (e) => {
    if (leaving) return;
    e.preventDefault(); leaving = true;
    const done = () => { if (!win.isDestroyed()) win.destroy(); };
    Promise.race([
      win.webContents.executeJavaScript('window.__anixLeave ? window.__anixLeave() : null', true),
      new Promise((ok) => setTimeout(ok, 3000)),
    ]).catch(() => {}).finally(done);
  });
  // Кнопки «назад/вперёд» мыши → история, F11 → полноэкранный режим, Ctrl+Shift+I / Cmd+Opt+I → DevTools
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward' && win.webContents.navigationHistory.canGoBack()) win.webContents.navigationHistory.goBack();
    if (cmd === 'browser-forward' && win.webContents.navigationHistory.canGoForward()) win.webContents.navigationHistory.goForward();
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    if (input.key === 'I' && ((input.control && input.shift) || (IS_MAC && input.meta && input.alt))) { win.webContents.toggleDevTools(); e.preventDefault(); }
    if (input.key === 'F5' || (IS_MAC && input.meta && input.key.toLowerCase() === 'r')) { win.webContents.reload(); e.preventDefault(); }
  });
  // Самовосстановление при падении рендерера Chromium или подвисании после сна/сброса GPU
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details && details.reason === 'clean-exit') return;
    if (!win || win.isDestroyed() || leaving) return;
    setTimeout(() => {
      if (win && !win.isDestroyed() && serverInfo) win.loadURL(serverInfo.url).catch(() => {});
    }, 300);
  });
  win.on('unresponsive', () => {
    setTimeout(() => {
      if (!win || win.isDestroyed() || leaving) return;
      win.webContents.executeJavaScript('window.__anixAlive ? window.__anixAlive() : false', true)
        .then((ok) => { if (!ok && win && !win.isDestroyed() && serverInfo) win.loadURL(serverInfo.url).catch(() => {}); })
        .catch(() => { if (win && !win.isDestroyed() && serverInfo) win.loadURL(serverInfo.url).catch(() => {}); });
    }, 4000);
  });
  await win.loadURL(serverInfo.url);
}

// clear_webview_cache: HTTP-кэш + cookies/хранилища сторонних сайтов (веб-плееры); настройки
// и вход приложения (localStorage своего origin) не трогаем. Возвращает размер очищенного кэша в байтах.
ipcMain.handle('clear-web-cache', async () => {
  const ses = session.defaultSession;
  const size = await ses.getCacheSize().catch(() => 0);
  await ses.clearCache();
  await ses.clearStorageData({ storages: ['cookies', 'serviceworkers', 'cachestorage', 'shadercache'] });
  for (const p of [...new Set(BrowserWindow.getAllWindows().map((w) => w.webContents.session))]) if (p !== ses) await p.clearCache();
  return size;
});

// Вход через соцсети: UA без «Electron», адаптированный под текущую ОС.
const AUTH_UA = IS_MAC
  ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
  : IS_LINUX
    ? 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
    : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

trt.register(ipcMain);
updater.register(ipcMain);

// «Назад во вкладку» в окне «Картинка в картинке»: окно приложения — развернуть из панели задач и вперёд
ipcMain.handle('focus-window', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return false;
  if (w.isMinimized()) w.restore();
  w.show(); w.focus();
  return true;
});

ipcMain.handle('open-external', (_e, url) => {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    shell.openExternal(parsed.toString());
    return true;
  } catch { return false; }
});

let cancelAuth = null; // закрыть открытое окно входа («Отмена» в приложении)
ipcMain.handle('social-auth-cancel', () => { if (cancelAuth) cancelAuth(); return true; });

const ALLOWED_OAUTH_HOSTS = new Set(['oauth.telegram.org', 'id.vk.ru', 'oauth.yandex.ru']);

ipcMain.handle('social-auth', (_e, req) => new Promise((resolve) => {
  let startUrl;
  try {
    startUrl = new URL(String(req && req.url || ''));
    if (startUrl.protocol !== 'https:' || !ALLOWED_OAUTH_HOSTS.has(startUrl.hostname)) {
      resolve({ ok: false, error: 'invalid auth url' });
      return;
    }
  } catch {
    resolve({ ok: false, error: 'invalid auth url' });
    return;
  }
  const authSession = session.fromPartition(`auth-${Date.now()}`); // чистые куки на каждый вход
  authSession.setUserAgent(AUTH_UA);
  const w = new BrowserWindow({
    parent: win, modal: true, width: 520, height: 680, title: 'Вход', backgroundColor: '#fff', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, partition: authSession.partition, nodeIntegration: false },
  });
  w.webContents.setUserAgent(AUTH_UA);
  w.webContents.on('will-prevent-unload', (e) => e.preventDefault());
  let done = false;
  const finish = (value) => { if (done) return; done = true; cancelAuth = null; if (!w.isDestroyed()) w.destroy(); resolve(value); };
  cancelAuth = () => finish({ ok: false, error: 'canceled' });

  const check = (raw) => {
    if (!raw) return false;
    let u;
    try { u = new URL(raw); } catch { return false; }
    const matchHost = req.redirectHost && u.host === req.redirectHost;
    const matchScheme = req.redirectScheme && u.protocol === `${req.redirectScheme}:`;
    const matchPrefix = req.redirectPrefix && raw.startsWith(req.redirectPrefix);
    if (!matchHost && !matchScheme && !matchPrefix) return false;
    const q = u.searchParams;
    const frag = new URLSearchParams((u.hash || '').replace(/^#/, ''));
    const get = (k) => q.get(k) || frag.get(k);
    if (req.tokenInFragment) {
      const at = get('access_token');
      if (at) { finish({ ok: true, params: { access_token: at, state: get('state') || '' } }); return true; }
    }
    const code = get('code');
    if (code) { finish({ ok: true, params: { code, device_id: get('device_id') || '', state: get('state') || '' } }); return true; }
    if (get('error')) { finish({ ok: false, error: get('error_description') || get('error') }); return true; }
    return false;
  };

  const openApp = (u) => {
    if (!/^tg:/i.test(String(u))) return false;
    shell.openExternal(u).catch(() => {});
    return true;
  };
  w.webContents.setWindowOpenHandler(({ url }) => { if (!openApp(url) && /^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  for (const ev of ['will-redirect', 'will-navigate']) {
    w.webContents.on(ev, (e, u) => { if (openApp(u) || check(u)) e.preventDefault(); });
  }
  if (req.redirectScheme) {
    authSession.webRequest.onBeforeRequest({ urls: ['*://*/blank.html*'] }, (d, cb) => {
      if (check(d.url)) { cb({ cancel: true }); return; }
      cb({});
    });
  }
  w.webContents.on('did-navigate', (_ev, u) => check(u));
  w.on('closed', () => finish({ ok: false, error: 'canceled' }));
  w.loadURL(startUrl.toString(), { userAgent: AUTH_UA }).catch((err) => finish({ ok: false, error: String(err && err.message || err) }));
}));

// Один экземпляр: второй запуск занял бы запасной порт — вместо этого показываем уже открытое окно.
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', (_e, argv) => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); } openLink(linkIn(argv)); });

// Приглашения и ссылки приложения: anixdesktop://, navix://, anixart://
const PROTOCOLS = ['anixdesktop', 'navix', 'anixart'];
if (app.isPackaged) {
  for (const proto of PROTOCOLS) app.setAsDefaultProtocolClient(proto);
}
const linkIn = (argv) => (argv || []).find((a) => {
  const s = String(a);
  return PROTOCOLS.some((p) => s.startsWith(`${p}://`));
}) || null;
let pendingLink = linkIn(process.argv);
function openLink(url) {
  if (!url) return;
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) win.webContents.send('deep-link', url);
  else pendingLink = url;
}
app.on('open-url', (e, url) => {
  e.preventDefault();
  if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); }
  openLink(url);
});
ipcMain.handle('deep-link-pending', () => { const u = pendingLink; pendingLink = null; return u; });

async function clearCacheOnVersionChange() {
  try {
    const stampFile = path.join(app.getPath('userData'), 'app-version.stamp');
    const cur = app.getVersion();
    const prev = fs.existsSync(stampFile) ? fs.readFileSync(stampFile, 'utf8').trim() : '';
    if (prev !== cur) {
      await session.defaultSession.clearCache().catch(() => {});
      fs.mkdirSync(path.dirname(stampFile), { recursive: true });
      fs.writeFileSync(stampFile, cur);
    }
  } catch { /* ignore */ }
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(['fullscreen', 'clipboard-sanitized-write'].includes(permission)));
  await clearCacheOnVersionChange();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (!IS_MAC) app.quit(); });

