'use strict';
// Сборка trt/bin/anix-trt.exe (только Windows): нужны Visual Studio Build Tools (C++), CUDA Toolkit 13.x и SDK
// TensorRT for RTX (заголовки и import-библиотеки). Если CUDA_PATH не задан, скрипт сам скачает минимальный
// портативный набор CUDA 13.x (nvcc + cudart + cccl + crt) в trt/cuda, а SDK TensorRT-RTX — в trt/sdk.
//   node trt/build.js
// CUDA подключается статически, рантайм MSVC — тоже (/MT): exe не требует ничего, кроме драйвера NVIDIA и
// tensorrt_rtx_*.dll, которые грузятся отложенно (/DELAYLOAD) из папки, переданной в --dlls.
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const TRT_VERSION = '1.7.1.116';
const SDK_URL = `https://developer.nvidia.com/downloads/trt/rtx_sdk/secure/1.7/tensorrt-rtx-${TRT_VERSION}-windows-amd64-cuda-13.4-release-external.zip`;
const CUDA_REDIST_BASE = 'https://developer.download.nvidia.com/compute/cuda/redist';
// CUDA 13.3+ — первая ветка, чей nvcc поддерживает Visual Studio 2026 (MSVC 19.5x): более старый nvcc падает
// на её заголовках STL («cudafe++ died with status 0xC0000005»). 13.4.x — та же ветка, что у SDK TensorRT-RTX.
const CUDA_MANIFESTS = [
  'redistrib_13.4.3.json',
  'redistrib_13.4.2.json',
  'redistrib_13.4.1.json',
  'redistrib_13.5.1.json',
  'redistrib_13.5.0.json',
  'redistrib_13.3.1.json',
  'redistrib_13.3.0.json',
  'redistrib_13.2.0.json',
  'redistrib_13.1.0.json',
  'redistrib_13.0.2.json',
  'redistrib_13.0.0.json',
];
// с CUDA 13.3 пакет cccl в манифесте называется без префикса cuda_ (скрипт ниже пробует оба имени);
// libnvvm обязателен: из него nvcc берёт cicc.exe и libdevice.10.bc (nvcc.profile: nvvm/bin, nvvm/libdevice)
const CUDA_PACKAGES = ['cuda_nvcc', 'libnvvm', 'cuda_cudart', 'cuda_cccl', 'cuda_crt'];

const DIR = __dirname;
const SDK = process.env.TRT_RTX_DIR || path.join(DIR, 'sdk', `TensorRT-RTX-${TRT_VERSION}`);
const PORTABLE_CUDA = path.join(DIR, 'cuda');
const OUT = path.join(DIR, 'bin');
// архитектуры: Turing … Blackwell + PTX для будущих
const ARCH = ['75', '80', '86', '89', '120']
  .map((a) => `-gencode arch=compute_${a},code=sm_${a}`)
  .concat('-gencode arch=compute_120,code=compute_120');

function sh(cmd) {
  console.log('>', cmd.length > 240 ? cmd.slice(0, 240) + '…' : cmd);
  execSync(cmd, { stdio: 'inherit', shell: 'cmd.exe' });
}

function download(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  sh(`curl -L --fail --retry 3 --retry-delay 5 -o "${dest}" "${url}"`);
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

function findInstalledCuda() {
  const candidates = [];
  if (process.env.CUDA_PATH) candidates.push(process.env.CUDA_PATH);
  for (const [k, v] of Object.entries(process.env)) {
    if (/^CUDA_PATH_V13_/i.test(k) && v) candidates.push(v);
  }
  const prog = process.env.ProgramFiles || 'C:\\Program Files';
  const cudaBase = path.join(prog, 'NVIDIA GPU Computing Toolkit', 'CUDA');
  if (fs.existsSync(cudaBase)) {
    const dirs = fs.readdirSync(cudaBase)
      .filter((d) => /^v13\./i.test(d))
      .sort()
      .reverse()
      .map((d) => path.join(cudaBase, d));
    candidates.push(...dirs);
  }
  candidates.push(PORTABLE_CUDA);
  for (const dir of candidates) {
    if (!dir || !fs.existsSync(path.join(dir, 'bin', 'nvcc.exe'))) continue;
    // у портативного набора cicc.exe/libdevice берутся из пакета libnvvm: набор без них не соберёт
    if (path.resolve(dir) === path.resolve(PORTABLE_CUDA) && !fs.existsSync(path.join(dir, 'nvvm', 'bin', 'cicc.exe'))) continue;
    return dir;
  }
  return null;
}

function ensurePortableCuda() {
  const existing = findInstalledCuda();
  if (existing) return existing;

  console.log('CUDA 13.x не найден в системе — загружаю минимальный портативный набор (nvcc + cudart)...');
  const tmpDir = path.join(DIR, 'cuda-tmp');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  // прошлый неполный набор (например, без libnvvm) не смешиваем с новым
  fs.rmSync(PORTABLE_CUDA, { recursive: true, force: true });
  fs.mkdirSync(PORTABLE_CUDA, { recursive: true });

  let manifest = null;
  for (const file of CUDA_MANIFESTS) {
    const mPath = path.join(tmpDir, file);
    try {
      download(`${CUDA_REDIST_BASE}/${file}`, mPath);
      manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      console.log('Используется CUDA манифест:', file);
      break;
    } catch { /* try next manifest */ }
  }
  if (!manifest) throw new Error('Не удалось загрузить манифест CUDA 13.x redist');

  for (const pkg of CUDA_PACKAGES) {
    // до 13.3 пакет назывался cuda_cccl, начиная с 13.3 — cccl
    const entry = manifest[pkg] || manifest[pkg.replace(/^cuda_/, '')];
    const rel = entry && entry['windows-x86_64'] && entry['windows-x86_64'].relative_path;
    if (!rel) continue;
    const zip = path.join(tmpDir, `${pkg}.zip`);
    const ext = path.join(tmpDir, pkg);
    fs.mkdirSync(ext, { recursive: true });
    download(`${CUDA_REDIST_BASE}/${rel}`, zip);
    sh(`tar -xf "${zip}" -C "${ext}"`);
    const roots = fs.readdirSync(ext).map((n) => path.join(ext, n)).filter((p) => fs.statSync(p).isDirectory());
    const srcRoot = roots.length === 1 ? roots[0] : ext;
    copyTree(srcRoot, PORTABLE_CUDA);
    fs.rmSync(zip, { force: true });
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (!fs.existsSync(path.join(PORTABLE_CUDA, 'bin', 'nvcc.exe'))) {
    throw new Error('Портативный CUDA 13.x не содержит bin/nvcc.exe');
  }
  return PORTABLE_CUDA;
}

if (!fs.existsSync(path.join(SDK, 'include', 'NvInfer.h'))) {
  const zip = path.join(DIR, 'sdk', 'trt-rtx.zip');
  download(SDK_URL, zip);
  sh(`tar -xf "${zip}" -C "${path.join(DIR, 'sdk')}"`);
  fs.rmSync(zip, { force: true });
}

const vswhere = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
// nvcc CUDA 13.3+ принимает Visual Studio 2019–2026; на совсем свежих компиляторах -allow-unsupported-compiler
// снимает проверку версии (с VS 2026 нужный nvcc приходит портативным набором, см. CUDA_MANIFESTS)
const findVs = (range) => {
  try {
    return execSync(`"${vswhere}" -latest -products * ${range} -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`).toString().trim();
  } catch { return ''; }
};
const vs = findVs('-version [16.0,18.0)') || findVs('');
if (!vs) throw new Error('Visual Studio Build Tools (VC++ x64) не найдены');
const vcvars = path.join(vs, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
const cuda = ensurePortableCuda();
fs.mkdirSync(OUT, { recursive: true });

const lib = path.join(SDK, 'lib');
const cudaInc = path.join(cuda, 'include');
const cudaCcclInc = path.join(cudaInc, 'cccl');
const cudaLib = path.join(cuda, 'lib', 'x64');
const extraFlags = [
  '-allow-unsupported-compiler',
  ...(fs.existsSync(cudaInc) ? [`-I "${cudaInc}"`] : []),
  ...(fs.existsSync(cudaCcclInc) ? [`-I "${cudaCcclInc}"`] : []),
  ...(fs.existsSync(cudaLib) ? [`-L "${cudaLib}"`] : []),
];

sh([
  `call "${vcvars}" >nul &&`,
  `"${path.join(cuda, 'bin', 'nvcc.exe')}"`,
  '-O2 -std=c++17',
  ...extraFlags,
  ...ARCH,
  '-Xcompiler "/utf-8 /EHsc /MT" -cudart static',
  `-I "${path.join(SDK, 'include')}"`,
  `"${path.join(DIR, 'anix-trt.cu')}"`,
  `-o "${path.join(OUT, 'anix-trt.exe')}"`,
  `-L "${lib}" -ltensorrt_rtx_1_7 -ltensorrt_onnxparser_rtx_1_7 -ld3d11 -ldxgi -ldelayimp`,
  '-Xlinker /DELAYLOAD:tensorrt_rtx_1_7.dll -Xlinker /DELAYLOAD:tensorrt_onnxparser_rtx_1_7.dll -Xlinker /NODEFAULTLIB:MSVCRT',
].join(' '));

for (const f of fs.readdirSync(OUT)) if (/\.(exp|lib)$/.test(f)) fs.rmSync(path.join(OUT, f));
const exePath = path.join(OUT, 'anix-trt.exe');
if (!fs.existsSync(exePath) || fs.statSync(exePath).size < 100000) {
  throw new Error('anix-trt.exe не был создан или повреждён');
}
console.log('готово:', exePath, (fs.statSync(exePath).size / 1048576).toFixed(1), 'МБ');
