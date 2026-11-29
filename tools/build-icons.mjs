// Генерирует иконки приложения для всех платформ (Web, Windows .ico, macOS .icns, Linux PNG, iOS AppIcon)
// из мастер-изображения src/assets/images/anix_app_icon_1795985815609.jpg (или переданного аргументом).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcArg = process.argv[2] || path.join(root, 'src', 'assets', 'images', 'anix_app_icon_1795985815609.jpg');

if (!fs.existsSync(srcArg)) {
  throw new Error(`Исходник иконки не найден: ${srcArg}`);
}

const buildDir = path.join(root, 'build');
const linuxIconsDir = path.join(buildDir, 'icons');
const iosIconDir = path.join(root, 'ios', 'AnixApp', 'Assets.xcassets', 'AppIcon.appiconset');

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(linuxIconsDir, { recursive: true });
fs.mkdirSync(iosIconDir, { recursive: true });

const tmpDir = path.join(buildDir, '.icon-tmp');
fs.rmSync(tmpDir, { recursive: true, force: true });
fs.mkdirSync(tmpDir, { recursive: true });

try {
  // 1. iOS AppIcon: 1024x1024 строго БЕЗ альфа-канала (Apple требует непрозрачный PNG)
  // Заполняем белые углы исходного скруглённого квадрата тёмным фоном #100f14, чтобы iOS-маска ложилась чисто
  const iosPng = path.join(iosIconDir, 'AppIcon-1024.png');
  execFileSync('convert', [
    srcArg,
    '-resize', '1024x1024!',
    '-fuzz', '18%',
    '-fill', '#100f14',
    '-draw', 'color 0,0 floodfill',
    '-draw', 'color 1023,0 floodfill',
    '-draw', 'color 0,1023 floodfill',
    '-draw', 'color 1023,1023 floodfill',
    '-alpha', 'off',
    '-strip',
    `PNG24:${iosPng}`,
  ]);

  // 2. Прозрачный сквиркл 1024x1024 для Desktop / Web / Docs (без зависимости от rsvg-convert)
  const maskPng = path.join(tmpDir, 'mask.png');
  execFileSync('convert', [
    '-size', '1024x1024',
    'xc:black',
    '-fill', 'white',
    '-draw', 'roundrectangle 8,8 1015,1015 224,224',
    maskPng,
  ]);

  const masterPng = path.join(buildDir, 'icon.png');
  execFileSync('convert', [
    iosPng,
    maskPng,
    '-alpha', 'off',
    '-compose', 'CopyOpacity',
    '-composite',
    '-strip',
    `PNG32:${masterPng}`,
  ]);

  // 3. Копии для веба и сайта документации
  execFileSync('convert', [masterPng, '-resize', '512x512', '-strip', `PNG32:${path.join(root, 'public', 'icon.png')}`]);
  execFileSync('convert', [masterPng, '-resize', '512x512', '-strip', `PNG32:${path.join(root, 'docs', 'site', 'icon.png')}`]);

  // 4. Набор PNG для Linux (hicolor icons) и для сборки .ico / .icns
  const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
  const pngBySize = new Map();
  for (const s of sizes) {
    const out = s === 1024 ? masterPng : path.join(tmpDir, `icon-${s}.png`);
    if (s !== 1024) {
      execFileSync('convert', [masterPng, '-resize', `${s}x${s}`, '-strip', `PNG32:${out}`]);
    }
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

  // 7. iOS Contents.json (универсальный single-size 1024x1024 для Xcode 14+)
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

  console.log('icons built: build/icon.{png,ico,icns}, build/icons/*, public/icon.png, docs/site/icon.png, ios AppIcon');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
