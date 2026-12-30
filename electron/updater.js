'use strict';
// Автообновление (electron-updater, GitHub Releases). Окно в приложении (public/js/update.js): при запуске проверка →
// «Вышла новая версия» с «Что нового» → «Обновить»: скачивание с прогрессом → тихая установка поверх и перезапуск.
// Скачивается только с согласия (autoDownload выключен). Для обновления в релизе лежат latest.yml, установщик и
// его .blockmap (их выкладывает .github/workflows/release.yml): по blockmap докачиваются только изменённые части.
// На неподписанном macOS и Linux без AppImage (deb/rpm/pacman) отдаём прямую ссылку на свежий DMG / релиз GitHub.
// Тесты: NAVIX_UPDATE_FEED — свой сервер вместо GitHub (generic: latest.yml, установщик, release.json с полем body).
const { app, net } = require('electron');
const { autoUpdater, CancellationToken } = require('electron-updater');

const REPO = 'Naviuki/navixone';
const FEED = process.env.NAVIX_UPDATE_FEED || process.env.ANIX_UPDATE_FEED || null;
const MANIFEST = process.platform === 'darwin' ? 'latest-mac.yml' : process.platform === 'linux' ? 'latest-linux.yml' : 'latest.yml';
const IS_MAC = process.platform === 'darwin';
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
  const parse = (s) => String(s || '').trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
};

function macDmgAsset(rel) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const assets = rel?.assets || [];
  return assets.find((a) => new RegExp(`mac-${arch}\\.dmg$`, 'i').test(a.name))
    || assets.find((a) => /\.dmg$/i.test(a.name))
    || null;
}

// Последний релиз, в котором есть манифест/пакет для текущей ОС
async function findPlatformRelease() {
  if (FEED) return null;
  try {
    const r = await net.fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'NavixOneDesktop' },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return await findViaLatestRedirect();
    const list = await r.json();
    if (!Array.isArray(list)) return null;
    const rel = list.find((x) => !x.draft && !x.prerelease && (
      (x.assets || []).some((a) => a.name === MANIFEST)
      || (IS_MAC && macDmgAsset(x))
    )) || list.find((x) => !x.draft && !x.prerelease);
    if (rel && (rel.assets || []).some((a) => a.name === MANIFEST)) {
      autoUpdater.setFeedURL({ provider: 'generic', url: `https://github.com/${REPO}/releases/download/${rel.tag_name}/`, useMultipleRangeRequest: false });
    }
    return rel || null;
  } catch {
    return await findViaLatestRedirect();
  }
}

// Запасной способ при лимите GitHub API (403): редирект /releases/latest → /releases/tag/vX.Y.Z
async function findViaLatestRedirect() {
  try {
    const r = await net.fetch(`https://github.com/${REPO}/releases/latest`, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'NavixOneDesktop' },
      signal: AbortSignal.timeout(10000),
    });
    const loc = r.headers.get('location') || r.url || '';
    const m = /\/releases\/tag\/(v?[\d.]+)/i.exec(loc);
    if (!m) return null;
    const tag = m[1];
    const ver = tag.replace(/^v/i, '');
    const feedBase = `https://github.com/${REPO}/releases/download/${tag}/`;
    const head = await net.fetch(`${feedBase}${MANIFEST}`, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (head && head.ok) {
      autoUpdater.setFeedURL({ provider: 'generic', url: feedBase, useMultipleRangeRequest: false });
    }
    const dmgUrl = IS_MAC ? `${feedBase}NavixOne-${ver}-mac-${process.arch === 'arm64' ? 'arm64' : 'x64'}.dmg` : '';
    return {
      tag_name: tag,
      body: '',
      html_url: `https://github.com/${REPO}/releases/tag/${tag}`,
      assets: dmgUrl ? [{ name: `NavixOne-${ver}-mac-${process.arch === 'arm64' ? 'arm64' : 'x64'}.dmg`, browser_download_url: dmgUrl }] : [],
    };
  } catch { return null; }
}

const supported = () => app.isPackaged || !!FEED;

async function notes(version) {
  const url = FEED ? new URL('release.json', FEED.replace(/\/?$/, '/')).href : `https://api.github.com/repos/${REPO}/releases/tags/v${version}`;
  try {
    const r = await net.fetch(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'NavixOneDesktop' }, signal: AbortSignal.timeout(10000) });
    return r.ok ? String((await r.json()).body || '') : '';
  } catch { return ''; }
}

let token = null;

function register(ipcMain) {
  ipcMain.handle('update-check', async () => {
    const current = app.getVersion();
    if (!supported()) return { supported: false, current };
    const rel = await findPlatformRelease();
    const relVer = rel ? String(rel.tag_name || '').replace(/^v/i, '') : '';
    const relNotes = rel ? String(rel.body || '') : '';

    // На Linux без AppImage (.deb/.rpm/.pacman) и на неподписанном macOS (Squirrel.Mac требует notarized-подпись)
    // отдаём прямую ссылку на установщик / страницу релиза вместо сбоя проверки подписи.
    if (!FEED && (IS_LINUX_NON_APPIMAGE || IS_MAC) && rel) {
      if (relVer && cmpVer(relVer, current) > 0) {
        const dmg = IS_MAC ? macDmgAsset(rel) : null;
        return {
          supported: true,
          current,
          version: relVer,
          notes: relNotes,
          manualOnly: true,
          manualLabel: IS_MAC ? 'Скачать DMG' : 'Скачать обновление',
          url: (dmg && dmg.browser_download_url) || rel.html_url,
          releaseUrl: rel.html_url,
        };
      }
      return { supported: true, current };
    }

    try {
      const r = await autoUpdater.checkForUpdates();
      if (!r || !r.cancellationToken) return { supported: true, current };
      const { version } = r.updateInfo;
      const body = (rel && relVer === version && relNotes) ? relNotes : await notes(version);
      return { supported: true, current, version, notes: body, releaseUrl: rel?.html_url || '' };
    } catch (err) {
      if (rel && relVer && cmpVer(relVer, current) > 0) {
        return {
          supported: true,
          current,
          version: relVer,
          notes: relNotes,
          manualOnly: true,
          manualLabel: 'Скачать обновление',
          url: rel.html_url,
          releaseUrl: rel.html_url,
        };
      }
      return { supported: true, current, error: String(err && err.message || err || 'network') };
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
