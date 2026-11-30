'use strict';
// Автообновление (electron-updater, GitHub Releases). Окно в приложении (public/js/update.js): при запуске проверка →
// «Вышла новая версия» с «Что нового» → «Обновить»: скачивание с прогрессом → тихая установка поверх и перезапуск.
// Скачивается только с согласия (autoDownload выключен). Для обновления в релизе лежат latest.yml, установщик и
// его .blockmap (их выкладывает .github/workflows/release.yml): по blockmap докачиваются только изменённые части.
// «Что нового» — описание релиза (Markdown) из GitHub API: electron-updater отдаёт его уже в HTML.
// Тесты: ANIX_UPDATE_FEED — свой сервер вместо GitHub (generic: latest.yml, установщик, release.json с полем body).
const { app, net } = require('electron');
const { autoUpdater, CancellationToken } = require('electron-updater');

const REPO = 'Naviuki/navixone';
const FEED = process.env.ANIX_UPDATE_FEED || null;
const MANIFEST = process.platform === 'darwin' ? 'latest-mac.yml' : process.platform === 'linux' ? 'latest-linux.yml' : 'latest.yml';
const IS_LINUX_NON_APPIMAGE = process.platform === 'linux' && !process.env.APPIMAGE;

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false; // ставим только по «Обновить»
autoUpdater.disableWebInstaller = true;
autoUpdater.allowPrerelease = false;
autoUpdater.logger = null;
if (FEED) {
  autoUpdater.forceDevUpdateConfig = true;
  autoUpdater.setFeedURL({ provider: 'generic', url: FEED, useMultipleRangeRequest: false });
} else {
  const [owner, repo] = REPO.split('/');
  autoUpdater.setFeedURL({ provider: 'github', owner, repo });
}

const cmpVer = (a, b) => {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
};

// Последний релиз, в котором есть манифест для текущей ОС (latest.yml / latest-mac.yml / latest-linux.yml)
async function findPlatformRelease() {
  if (FEED) return null;
  try {
    const r = await net.fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const list = await r.json();
    const rel = list.find((x) => !x.draft && !x.prerelease && (x.assets || []).some((a) => a.name === MANIFEST))
      || list.find((x) => !x.draft && !x.prerelease);
    if (rel && (rel.assets || []).some((a) => a.name === MANIFEST)) {
      autoUpdater.setFeedURL({ provider: 'generic', url: `https://github.com/${REPO}/releases/download/${rel.tag_name}/`, useMultipleRangeRequest: false });
    }
    return rel || null;
  } catch { return null; }
}

const supported = () => app.isPackaged || !!FEED;

async function notes(version) {
  const url = FEED ? new URL('release.json', FEED.replace(/\/?$/, '/')).href : `https://api.github.com/repos/${REPO}/releases/tags/v${version}`;
  try {
    const r = await net.fetch(url, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10000) });
    return r.ok ? String((await r.json()).body || '') : '';
  } catch { return ''; }
}

let token = null;

function register(ipcMain) {
  ipcMain.handle('update-check', async () => {
    const current = app.getVersion();
    if (!supported()) return { supported: false, current };
    const rel = await findPlatformRelease();
    if (IS_LINUX_NON_APPIMAGE && rel) {
      const latestVer = String(rel.tag_name || '').replace(/^v/i, '');
      if (latestVer && cmpVer(latestVer, current) > 0) {
        return { supported: true, current, version: latestVer, notes: String(rel.body || ''), manualOnly: true, url: rel.html_url };
      }
      return { supported: true, current };
    }
    try {
      const r = await autoUpdater.checkForUpdates();
      if (!r || !r.cancellationToken) return { supported: true, current };
      const { version } = r.updateInfo;
      return { supported: true, current, version, notes: await notes(version) };
    } catch {
      if (rel) {
        const latestVer = String(rel.tag_name || '').replace(/^v/i, '');
        if (latestVer && cmpVer(latestVer, current) > 0) {
          return { supported: true, current, version: latestVer, notes: String(rel.body || ''), manualOnly: true, url: rel.html_url };
        }
      }
      return { supported: true, current };
    }
  });
  ipcMain.handle('update-notes', (_e, version) => notes(version || app.getVersion()));
  ipcMain.handle('update-download', async (e) => {
    if (token) token.cancel();
    const my = token = new CancellationToken();
    const onProgress = (p) => { if (!e.sender.isDestroyed()) e.sender.send('update-progress', { percent: p.percent, transferred: p.transferred, total: p.total, speed: p.bytesPerSecond }); };
    autoUpdater.on('download-progress', onProgress);
    try { await autoUpdater.downloadUpdate(my); return { ok: true }; } catch (err) {
      return { ok: false, canceled: my.cancelled, error: String(err && err.message || err) };
    } finally { autoUpdater.removeListener('download-progress', onProgress); if (token === my) token = null; }
  });
  ipcMain.handle('update-cancel', () => { if (token) token.cancel(); return true; });
  ipcMain.handle('update-install', () => { setImmediate(() => module.exports.quitAndInstall()); return true; });
}

module.exports = { register, quitAndInstall: () => autoUpdater.quitAndInstall(true, true) };

