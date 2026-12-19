'use strict';
// Хук electron-builder (afterPack): максимально облегчает готовые сборки Windows, macOS и Linux
// без потери качества и функциональности:
// 1) Удаляет ненужные локали Chromium (.pak / .lproj), оставляя только ru и en-US/en-GB (~28 МБ экономии).
// 2) Удаляет тяжёлые платформенные бинарники @anthropic-ai/claude-agent-sdk-* (~280 МБ!), если они попали в unpacked —
//    при установленном в системе Claude Code CLI приложение автоматически находит его в PATH.
// 3) Удаляет source maps (.map), TypeScript-файлы (.ts/.d.ts), исходники src/ и тесты/документацию из unpacked.
// 4) На Windows копирует ONNX-модели TensorRT только если рядом лежит anix-trt.exe (иначе экономит ещё ~10 МБ).
const fs = require('fs');
const path = require('path');

const ARCH_NAME = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
const PLAT_NAME = { win32: 'win32', darwin: 'darwin', linux: 'linux', windows: 'win32', mac: 'darwin' };
const KEEP_LOCALES = new Set(['ru.pak', 'en-US.pak', 'en-GB.pak', 'ru.lproj', 'en.lproj', 'en_GB.lproj', 'en_US.lproj']);

function rmSafe(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

function sizeOf(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) return st.size;
    return fs.readdirSync(p).reduce((acc, f) => acc + sizeOf(path.join(p, f)), 0);
  } catch { return 0; }
}

function pruneJunkFiles(dir) {
  let freed = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const low = ent.name.toLowerCase();
      if (low === 'test' || low === 'tests' || low === '__tests__' || low === 'docs' || low === 'example' || low === 'examples' || low === '.github' || low === 'coverage') {
        freed += sizeOf(full);
        rmSafe(full);
      } else {
        freed += pruneJunkFiles(full);
      }
    } else {
      const n = ent.name.toLowerCase();
      if (n.endsWith('.map') || n.endsWith('.d.ts') || n.endsWith('.d.mts') || n.endsWith('.d.cts') || n.endsWith('.ts')
        || n.endsWith('.tsbuildinfo') || n.endsWith('.pdb') || n.endsWith('.lib') || n.endsWith('.exp')
        || n.endsWith('.obj') || n.endsWith('.o') || n.endsWith('.c') || n.endsWith('.cc') || n.endsWith('.cpp')
        || n.endsWith('.h') || n.endsWith('.hpp') || n.endsWith('.gyp') || n.endsWith('.gypi')
        || n === 'makefile' || n === 'tsconfig.json' || n === '.eslintrc' || n === '.eslintrc.json'
        || n === '.eslintrc.js' || n === '.prettierrc' || n === '.prettierrc.json'
        || n === 'readme.md' || n === 'changelog.md' || n === 'history.md' || n === 'contributing.md') {
        freed += sizeOf(full);
        rmSafe(full);
      }
    }
  }
  return freed;
}

async function afterPack(context) {
  const appOutDir = context.appOutDir;
  const plat = PLAT_NAME[context.electronPlatformName] || context.electronPlatformName;
  const arch = ARCH_NAME[context.arch] || String(context.arch || 'x64');
  let freed = 0;

  // 1. Локали Chromium (Windows / Linux: locales/*.pak; macOS: *.lproj внутри Electron Framework)
  const localesDir = path.join(appOutDir, 'locales');
  if (fs.existsSync(localesDir)) {
    for (const f of fs.readdirSync(localesDir)) {
      if (!KEEP_LOCALES.has(f)) {
        const full = path.join(localesDir, f);
        freed += sizeOf(full);
        rmSafe(full);
      }
    }
  }

  // Путь к resources/ (на macOS — внутри NavixOne.app/Contents/Resources)
  const resDir = plat === 'darwin'
    ? path.join(appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');

  if (plat === 'darwin') {
    const fwRes = path.join(appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Resources');
    if (fs.existsSync(fwRes)) {
      for (const f of fs.readdirSync(fwRes)) {
        if (f.endsWith('.lproj') && !KEEP_LOCALES.has(f)) {
          const full = path.join(fwRes, f);
          freed += sizeOf(full);
          rmSafe(full);
        }
      }
    }
  }

  // 2. В app.asar.unpacked удаляем 280-МБ платформенные бинарники Claude SDK (используется системный claude CLI при наличии) и мусор
  const unpacked = path.join(resDir, 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) {
    const scanAnthropic = (base) => {
      if (!fs.existsSync(base)) return;
      for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith('claude-agent-sdk-')) {
          const full = path.join(base, ent.name);
          freed += sizeOf(full);
          rmSafe(full);
        }
      }
    };
    scanAnthropic(path.join(unpacked, 'node_modules', '@anthropic-ai'));
    scanAnthropic(path.join(unpacked, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'node_modules', '@anthropic-ai'));
    // Исходники TypeScript @anthropic-ai/sdk не нужны в рантайме
    const sdkSrc = path.join(unpacked, 'node_modules', '@anthropic-ai', 'sdk', 'src');
    if (fs.existsSync(sdkSrc)) { freed += sizeOf(sdkSrc); rmSafe(sdkSrc); }
    freed += pruneJunkFiles(path.join(unpacked, 'node_modules'));
  }

  // 3. На Windows копируем ONNX-модели TensorRT только если собран и присутствует anix-trt.exe
  if (plat === 'win32') {
    const trtExe = path.join(resDir, 'anix-trt.exe');
    if (fs.existsSync(trtExe)) {
      const srcOnnx = path.join(__dirname, '..', 'public', 'models', 'upscale-onnx');
      const dstOnnx = path.join(resDir, 'models', 'upscale-onnx');
      if (fs.existsSync(srcOnnx)) {
        fs.mkdirSync(path.dirname(dstOnnx), { recursive: true });
        fs.cpSync(srcOnnx, dstOnnx, { recursive: true });
        console.log(`afterPack (${plat}-${arch}): упакованы anix-trt.exe и ONNX-модели TensorRT`);
      }
    } else {
      console.warn(`afterPack (${plat}-${arch}): предупреждение — anix-trt.exe отсутствует в resources/`);
    }
  }

  if (freed > 0) {
    console.log(`afterPack (${plat}-${arch}): освобождено ${(freed / (1024 * 1024)).toFixed(1)} МБ`);
  }
}

module.exports = afterPack;
module.exports.default = afterPack;
