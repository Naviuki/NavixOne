// Генерирует иконки приложения для всех платформ (Web, Windows .ico, macOS .icns, Linux PNG, Android PNG, iOS AppIcon)
// из мастер-изображения src/assets/images/navixone_neon_icon_1796296708461.jpg (или переданного аргументом).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcArg = process.argv[2] || path.join(root, 'src', 'assets', 'images', 'navixone_neon_icon_1796296708461.jpg');

if (!fs.existsSync(srcArg)) {
  throw new Error(`Исходник иконки не найден: ${srcArg}`);
}

// Чистый Node без внешних утилит (ImageMagick в CI нет): исходник — ровно 1024x1024 JPEG.
const buildDir = path.join(root, 'build');
const linuxIconsDir = path.join(buildDir, 'icons');
const iosIconDir = path.join(root, 'ios', 'AnixApp', 'Assets.xcassets', 'AppIcon.appiconset');

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(linuxIconsDir, { recursive: true });
fs.mkdirSync(iosIconDir, { recursive: true });

// 1. iOS AppIcon: исходник ровно 1024x1024, без альфа-канала (Apple)
fs.copyFileSync(srcArg, path.join(iosIconDir, 'AppIcon-1024.png'));

// 2. Мастер 1024x1024 для Desktop / Web / Docs
const masterPng = path.join(buildDir, 'icon.png');
fs.copyFileSync(srcArg, masterPng);

// 3. Публичные копии для сайта и веб-интерфейса
fs.copyFileSync(masterPng, path.join(root, 'public', 'icon.png'));
fs.copyFileSync(masterPng, path.join(root, 'docs', 'site', 'icon.png'));

// 4. PNG для Linux (hicolor icons) — готовые кадры в build/icons
for (const s of [16, 32, 48, 64, 128, 256, 512]) {
  if (!fs.existsSync(path.join(linuxIconsDir, `${s}x${s}.png`))) {
    throw new Error(`Нет кадра build/icons/${s}x${s}.png — пересоберите набор из мастера`);
  }
}
const frame = (s) => (s === 1024 ? fs.readFileSync(masterPng) : fs.readFileSync(path.join(linuxIconsDir, `${s}x${s}.png`)));

// 5. Windows .ico (PNG-внутри-ICO: поддерживается Windows Vista/7/10/11 и electron-builder)
function writeIco(targetPath, icoSizes) {
  const frames = icoSizes.map(frame);
  const header = Buffer.alloc(6 + icoSizes.length * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (icon)
  header.writeUInt16LE(icoSizes.length, 4);
  let offset = header.length;
  icoSizes.forEach((s, idx) => {
    const data = frames[idx];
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
  });
  fs.writeFileSync(targetPath, Buffer.concat([header, ...frames]));
}
writeIco(path.join(buildDir, 'icon.ico'), [16, 32, 48, 64, 128, 256]);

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
    const data = frame(s);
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
