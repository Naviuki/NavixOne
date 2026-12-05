// Собирает все иконки приложения из единственного исходника — build/icon.svg.
// Результат: build/icon.png (1024), build/icon.ico, build/icon.icns, build/icons/*.png,
// public/icon.png и docs/site/icon.{png,svg}, iOS AppIcon-1024.png (непрозрачный, как требует Apple).
//
// Для растеризации SVG нужен один из инструментов:
//   • rsvg-convert (librsvg)      — Linux/macOS, рекомендуемый
//   • resvg                        — кроссплатформенный, лучший рендер градиентов
//   • ImageMagick (magick/convert) — Windows/macOS/Linux
//   • Inkscape (--export-type=png) — запасной вариант
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(root, 'build');
const svgSrc = process.argv[2] || path.join(buildDir, 'icon.svg');

if (!fs.existsSync(svgSrc)) {
  throw new Error(`Исходник иконки не найден: ${svgSrc}`);
}

const linuxIconsDir = path.join(buildDir, 'icons');
const docsDir = path.join(root, 'docs', 'site');
const iosIconDir = path.join(root, 'ios', 'AnixApp', 'Assets.xcassets', 'AppIcon.appiconset');

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(linuxIconsDir, { recursive: true });
fs.mkdirSync(docsDir, { recursive: true });
fs.mkdirSync(iosIconDir, { recursive: true });

const tmpDir = path.join(buildDir, '.icon-tmp');
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });

const BG = '#14151B'; // цвет фона по краю SVG — для непрозрачной iOS-иконки

// Растеризация SVG в PNG заданного размера. background — сделать PNG непрозрачным (для iOS).
function render(svg, out, size, background = null) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const attempts = [
    () => execFileSync('rsvg-convert', [
      '-w', String(size), '-h', String(size),
      ...(background ? [`--background-color=${background}`] : []),
      '-o', out, svg,
    ], { stdio: 'pipe' }),
    () => execFileSync('resvg', [
      '--width', String(size), '--height', String(size),
      ...(background ? ['--background', background] : []),
      svg, out,
    ], { stdio: 'pipe' }),
    () => execFileSync('magick', [
      '-background', background || 'none',
      '-density', '384',
      svg, '-resize', `${size}x${size}`,
      ...(background ? ['-alpha', 'remove', '-alpha', 'off'] : []),
      out,
    ], { stdio: 'pipe' }),
    // На Windows «convert» — это системный конвертер файловых систем (system32), ImageMagick там только «magick»
    ...(process.platform === 'win32' ? [] : [() => execFileSync('convert', [
      '-background', background || 'none',
      '-density', '384',
      svg, '-resize', `${size}x${size}`,
      ...(background ? ['-alpha', 'remove', '-alpha', 'off'] : []),
      out,
    ], { stdio: 'pipe' })]),
    () => execFileSync('inkscape', [
      `--export-filename=${out}`,
      `--export-width=${size}`, `--export-height=${size}`,
      ...(background ? [`--export-background=${background}`, '--export-background-opacity=1'] : []),
      svg,
    ], { stdio: 'pipe' }),
  ];

  let lastErr = null;
  for (const attempt of attempts) {
    try {
      attempt();
      if (fs.existsSync(out) && fs.statSync(out).size > 0) return;
    } catch (err) {
      if (err.code !== 'ENOENT') lastErr = err;
    }
  }
  throw new Error(
    'Не удалось растеризовать SVG. Установите resvg или librsvg (rsvg-convert), либо ImageMagick/Inkscape.\n'
    + (lastErr ? String(lastErr.message || lastErr) : ''),
  );
}

try {
  // 1. Мастер 1024×1024 с прозрачностью (сквиркл уже нарисован в самом SVG)
  const masterPng = path.join(buildDir, 'icon.png');
  render(svgSrc, masterPng, 1024);

  // 2. iOS AppIcon: 1024×1024 строго без альфа-канала (Apple требует непрозрачный PNG).
  //    Фон совпадает с краем градиента, поэтому углы сквиркла не дают шва.
  render(svgSrc, path.join(iosIconDir, 'AppIcon-1024.png'), 1024, BG);

  fs.writeFileSync(path.join(iosIconDir, 'Contents.json'), JSON.stringify({
    images: [
      {
        filename: 'AppIcon-1024.png',
        idiom: 'universal',
        platform: 'ios',
        size: '1024x1024',
      },
    ],
    info: { author: 'xcode', version: 1 },
  }, null, 2) + '\n');

  // 3. Копии для веба и сайта документации + актуальный SVG рядом с PNG
  render(svgSrc, path.join(root, 'public', 'icon.png'), 512);
  render(svgSrc, path.join(docsDir, 'icon.png'), 512);
  fs.copyFileSync(svgSrc, path.join(docsDir, 'icon.svg'));

  // 4. Набор PNG: Linux hicolor и исходники для .ico / .icns
  const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
  const pngBySize = new Map();
  for (const s of sizes) {
    const out = s === 1024 ? masterPng : path.join(tmpDir, `icon-${s}.png`);
    if (s !== 1024) render(svgSrc, out, s);
    pngBySize.set(s, fs.readFileSync(out));
    if ([16, 32, 48, 64, 128, 256, 512].includes(s)) {
      fs.copyFileSync(out, path.join(linuxIconsDir, `${s}x${s}.png`));
    }
  }

  // 5. Windows .ico (PNG-внутри-ICO: поддерживается Windows Vista/7/10/11 и electron-builder)
  function writeIco(targetPath, icoSizes) {
    const count = icoSizes.length;
    const header = Buffer.alloc(6 + count * 16);
    header.writeUInt16LE(0, 0); // reserved
    header.writeUInt16LE(1, 2); // type = 1 (icon)
    header.writeUInt16LE(count, 4);
    let offset = header.length;
    const parts = [header];
    icoSizes.forEach((s, idx) => {
      const data = pngBySize.get(s);
      const pos = 6 + idx * 16;
      header.writeUInt8(s >= 256 ? 0 : s, pos);
      header.writeUInt8(s >= 256 ? 0 : s, pos + 1);
      header.writeUInt8(0, pos + 2);
      header.writeUInt8(0, pos + 3);
      header.writeUInt16LE(1, pos + 4);
      header.writeUInt16LE(32, pos + 6);
      header.writeUInt32LE(data.length, pos + 8);
      header.writeUInt32LE(offset, pos + 12);
      offset += data.length;
      parts.push(data);
    });
    fs.writeFileSync(targetPath, Buffer.concat(parts));
  }
  writeIco(path.join(buildDir, 'icon.ico'), [16, 24, 32, 48, 64, 128, 256]);

  // 6. macOS .icns (стандартные PNG-чанки Apple)
  function writeIcns(targetPath) {
    const entries = [
      ['icp4', 16],
      ['icp5', 32],
      ['icp6', 64],
      ['ic07', 128],
      ['ic08', 256],
      ['ic09', 512],
      ['ic10', 1024],
    ];
    const chunks = entries.map(([type, s]) => {
      const data = pngBySize.get(s);
      const h = Buffer.alloc(8);
      h.write(type, 0, 4, 'ascii');
      h.writeUInt32BE(data.length + 8, 4);
      return Buffer.concat([h, data]);
    });
    const body = Buffer.concat(chunks);
    const head = Buffer.alloc(8);
    head.write('icns', 0, 4, 'ascii');
    head.writeUInt32BE(body.length + 8, 4);
    fs.writeFileSync(targetPath, Buffer.concat([head, body]));
  }
  writeIcns(path.join(buildDir, 'icon.icns'));

  console.log('icons built from build/icon.svg: build/icon.{png,ico,icns}, build/icons/*, public/icon.png, docs/site/icon.{png,svg}, ios AppIcon');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
