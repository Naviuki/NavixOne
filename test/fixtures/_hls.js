'use strict';
// Загрузчик бинарных MPEG-TS сегментов для HLS-фикстур: хранятся как ASCII Base64 (*.b64),
// чтобы текстовые/архивные конвейеры не повреждали байты файлов *.ts как UTF-8 TypeScript.
const fs = require('fs');
const path = require('path');

function readFixtureSegment(dir, name) {
  const safe = path.basename(name);
  const direct = path.join(dir, safe);
  if (fs.existsSync(direct)) {
    const buf = fs.readFileSync(direct);
    return buf;
  }
  if (safe.endsWith('.ts')) {
    const b64Path = path.join(dir, safe.replace(/\.ts$/, '.b64'));
    if (fs.existsSync(b64Path)) {
      return Buffer.from(fs.readFileSync(b64Path, 'ascii'), 'base64');
    }
  }
  return null;
}

function assertValidMpegTs(buf, label = 'segment') {
  if (!buf || !buf.length) throw new Error(`${label}: пустой сегмент`);
  if (buf.length % 188 !== 0) throw new Error(`${label}: размер ${buf.length} не кратен 188 байтам`);
  for (let i = 0; i < buf.length; i += 188) {
    if (buf[i] !== 0x47) throw new Error(`${label}: неверный синхробайт 0x${buf[i].toString(16)} на смещении ${i}`);
  }
  return buf;
}

module.exports = { readFixtureSegment, assertValidMpegTs };
