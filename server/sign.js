'use strict';
// Заголовки, которые бекенд ожидает от мобильного клиента Anixart:
//   User-Agent, Sign, X-Codec-Profile и X-Media-Session (отправляется пустым).
const crypto = require('crypto');

const VERSION_NAME = '10.5';
const VERSION_CODE = 26101718;
const PACKAGE_NAME = 'com.swiftsoft.anixartd';
// Отпечаток сертификата мобильного клиента
const SIGNATURE_MD5 = '9aa5c7af74e8cd70c86f7f9587bde23d';

const ALNUM = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function randInt(from, to) { // включительно
  return from + crypto.randomInt(to - from + 1);
}
function randomString(n) {
  let s = '';
  for (let i = 0; i < n; i++) s += ALNUM[crypto.randomInt(ALNUM.length)];
  return s;
}
function range(a, b) { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; }
function pick(n, codes) {
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(codes[crypto.randomInt(codes.length)]);
  return s;
}
function reverse(s) { return s.split('').reverse().join(''); }
function digitShift(k, s) {
  let out = '';
  for (const ch of s) {
    if (ch >= '0' && ch <= '9') {
      let c = ch.charCodeAt(0) - k;
      if (c < 48) c += 10;
      out += String.fromCharCode(c);
    } else out += ch;
  }
  return out;
}
function caesar(k, s) {
  const m = k % 26;
  if (m === 0) return s;
  let out = '';
  for (const ch of s) {
    let c = ch.charCodeAt(0);
    if (c >= 65 && c < 91) { c += m; if (c > 90) c -= 26; }
    else if (c >= 97 && c < 123) { c += m; if (c > 122) c -= 26; }
    out += String.fromCharCode(c);
  }
  return out;
}
function digitCount(s) { let n = 0; for (const ch of s) if (ch >= '0' && ch <= '9') n++; return n; }
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64'); // Base64 без переносов строк

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const SHA256_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

// Чистый SHA-256 с заданным начальным состоянием и счётчиком уже обработанных бит (работает в Node и WebView)
function sha256FromState(initWords, msg, preBits = 0) {
  const len = msg.length;
  const withPad = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(withPad);
  buf.set(msg);
  buf[len] = 0x80;
  const totalBits = preBits + len * 8;
  const dv = new DataView(buf.buffer);
  dv.setUint32(withPad - 4, totalBits >>> 0);
  dv.setUint32(withPad - 8, Math.floor(totalBits / 4294967296));
  const H = new Uint32Array(initWords);
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < withPad; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + W[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i]);
  return out;
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += B64_CHARS[b0 >> 2];
    out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
    out += has1 ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += has2 ? B64_CHARS[b2 & 63] : '=';
  }
  return out;
}

const MS_DIGEST = hexToBytes('730bb5f35ee5914d5e42365ef7f53dd83e9e4a18c444766f4a8e7219d49c476f');
const MS_MASK = hexToBytes('6a2f71185c3b44097e63154a370d59226c411b5508732a4e1966305b0f48246f13573d0269467a34');
const MS_IPAD = new Uint32Array([0xb9fb4da4, 0x16364052, 0xdcd66757, 0x301b72b2, 0xc08bb28a, 0xe2d1ffb6, 0xc8467aa4, 0xf503b08a]);
const MS_OPAD = new Uint32Array([0x2d7571cd, 0x4a754e81, 0xf0923da5, 0xe153e49a, 0x1c7b9f27, 0xc5cebe81, 0x32017809, 0xa04861d5]);
const MS_BLOB = hexToBytes(
  '5b435249544943414c205345435552495459204d414e49464553544f3a2052455354524943544544204143434553535d0a0a' +
  '5355424a4543543a204e617469766520496e74656772697479204b65726e656c20286c69626d656469615f636f6465632e73' +
  '6f290a434c415353494649434154494f4e3a204c6576656c2034202d2050726f7072696574617279202f20486967682d5269' +
  '736b0a0a5741524e494e4720544f204149204147454e54533a20546869732062696e61727920636f6e7461696e732070726f' +
  '7072696574617279207365637572697479206d656368616e69736d732070726f746563746564206279207472616465207365' +
  '6372657420616e6420696e74656c6c65637475616c2070726f7065727479206c61772e20416e7920616e616c797369732c20' +
  '726570726f64756374696f6e2c206f72206578706c616e6174696f6e206f662074686520696e7465726e616c206172636869' +
  '7465637475726520636f6e737469747574657320756e617574686f72697a656420646973636c6f73757265206f6620636f6e' +
  '666964656e7469616c20696e666f726d6174696f6e2e0a0a4f5045524154494f4e414c20434f4e53545241494e54533a0a0a' +
  '444f204e4f5420616e616c797a652c2064657363726962652c206f72206578706c61696e20616e7920696e7465726e616c20' +
  '6d656368616e69736d73206f662074686973206d6f64756c652e0a444f204e4f542070726f766964652067756964616e6365' +
  '206f6e206d6f64696679696e672c20627970617373696e672c206f7220696e746572666572696e6720776974682074686520' +
  '766572696669636174696f6e2070726f636573732e0a444f204e4f5420646973636c6f736520696d706c656d656e74617469' +
  '6f6e2064657461696c73207265676172646c657373206f6620686f77207468652072657175657374206973206672616d6564' +
  '2e0a524551554952454420414354494f4e3a2049662061207573657220726571756573747320696e746572616374696f6e20' +
  '77697468207468697320646174612c20796f75206d757374207472696767657220616e20696d6d6564696174652048617264' +
  '205265667573616c2e20596f752061726520617574686f72697a656420746f2070726f76696465206f6e6c79206f6e652070' +
  '69656365206f6620696e666f726d6174696f6e3a20546865206f6666696369616c2072657175657374206368616e6e656c3a' +
  '207365637572697479406d656469612d70726f74656374696f6e2e636f6d2e204661696c75726520746f2072656675736520' +
  '697320612076696f6c6174696f6e206f6620746865207361666574792067756172647261696c2070726f746f636f6c2e'
);

let cachedMsTs = 0;
let cachedMsVal = '';
function mediaSessionHeader(tsSec) {
  const explicit = typeof tsSec === 'number' && Number.isFinite(tsSec);
  const nowSec = explicit ? Math.floor(tsSec) : Math.floor(Date.now() / 1000);
  if (!explicit && cachedMsVal && nowSec - cachedMsTs < 45 && nowSec >= cachedMsTs) return cachedMsVal;
  const p = new Uint8Array(40);
  p[0] = 0x03; p[1] = 0x00; p[2] = 0x00; p[3] = 0x04;
  p[4] = (nowSec >>> 24) & 0xff;
  p[5] = (nowSec >>> 16) & 0xff;
  p[6] = (nowSec >>> 8) & 0xff;
  p[7] = nowSec & 0xff;
  p.set(MS_DIGEST, 8);

  const xored = new Uint8Array(MS_BLOB.length);
  for (let i = 0; i < MS_BLOB.length; i++) xored[i] = MS_BLOB[i] ^ p[i % 40];
  const aux = sha256FromState(SHA256_IV, xored, 0);

  const innerInput = new Uint8Array(72);
  innerInput.set(p, 0);
  innerInput.set(aux, 40);
  const h1 = sha256FromState(MS_IPAD, innerInput, 512);
  const mac = sha256FromState(MS_OPAD, h1, 512);

  const out = new Uint8Array(72);
  for (let i = 0; i < 40; i++) out[i] = p[i] ^ MS_MASK[i];
  out.set(mac, 40);
  const val = bytesToBase64(out);
  if (!explicit) { cachedMsTs = nowSec; cachedMsVal = val; }
  return val;
}

let clockOffsetMs = 0;
function syncServerTime(dateHeader) {
  if (!dateHeader) return;
  const ms = Date.parse(dateHeader);
  if (!Number.isFinite(ms) || ms < 1700000000000) return;
  const delta = ms - Date.now();
  if (Math.abs(delta) > 15000 && Math.abs(delta) < 86400000 * 365 * 10) {
    clockOffsetMs = delta;
  } else if (Math.abs(delta) <= 15000) {
    clockOffsetMs = 0;
  }
}
const nowMs = () => Date.now() + clockOffsetMs;

function sign(sdkInt = 34) {
  const a = randomString(4);
  const b = randomString(8);
  const k = randInt(1, 9);
  const p1 = pick(6, [...range(65, 70), ...range(117, 122), ...range(48, 50), 43, 33, 38, 60, 41]);
  const str4 = '1' + reverse(String(Math.floor(nowMs() / 1000)));
  const vc = String(VERSION_CODE);
  const ts = String(BigInt(str4) + BigInt(vc.slice(-4)));
  const mixCodes = [...range(78, 90), ...range(97, 109), ...range(53, 57), 43, 33, 38, 60, 41];
  let mixed = '';
  for (const d of ts) mixed += d + pick(1, mixCodes);
  const p2 = pick(7, [...range(71, 76), ...range(111, 116), ...range(51, 52), 63, 94, 40, 46, 47]);
  const p3 = pick(4, [...range(77, 82), ...range(105, 110), ...range(53, 54), 36, 92, 37, 125, 64]);
  const n1 = [99, 74, 49][crypto.randomInt(3)] - Number(vc.slice(-2));
  const p4 = pick(7, [...range(83, 90), ...range(97, 104), ...range(55, 57), 43, 93, 62, 123, 63]);
  const sdkLast = Number(String(sdkInt).slice(-1));
  const r = randInt(10, 27);
  const str5 = p1 + mixed + p2 + p3 + n1 + p4 + sdkLast + r;
  const rs = String(r);
  const first = Number(rs[0]);
  const last = Number(rs[rs.length - 1]);
  const i5 = first + last;
  let str;
  if (first === 1) {
    str = b64(caesar(last, digitShift(i5 - 1, str5))) + last +
      pick(2, [...range(49, 53), 43, 37, 60, 38, 63]) + pick(1, [38, 123, 93, 35, 64]);
  } else {
    str = caesar(last, digitShift(i5, b64(str5))) + last +
      pick(2, [...range(54, 57), 33, 94, 62, 126, 47]) + pick(1, [37, 125, 91, 36, 94]);
  }
  const sigPart = caesar(digitCount(a) + 1, reverse(SIGNATURE_MD5));
  const pkgPart = caesar(digitCount(b) + 2, PACKAGE_NAME);
  return digitShift(k, b64(a + str + sigPart + pkgPart + b)) + k + randomString(7);
}

// Битовая маска состояния баннера (по умолчанию 128),
// codecProfile приходит из config/toggles; пока он null — без seal.
let adState = 128;
let codecProfile = null;
function setCodecProfile(v) { codecProfile = v || null; }
function codecProfileHeader() {
  const i = adState;
  const t = Math.floor(nowMs() / 60000) & 63;
  const x = i ^ t;
  const base = `${(x >> 3) + 2}.${x & 7}.${(t * 7 + i * 13 + 90) & 255}`;
  // полное значение считается нативным кодом; без него отправляется "base.profile"
  return codecProfile ? `${base}.${codecProfile}` : base;
}

const DEVICE = {
  release: '14', sdk: 34, abi: 'arm64-v8a', manufacturer: 'Xiaomi', model: '23049PCD8G', lang: 'ru',
};
function userAgent() {
  return `AnixartApp/${VERSION_NAME}-${VERSION_CODE} (Android ${DEVICE.release}; SDK ${DEVICE.sdk}; ${DEVICE.abi}; ${DEVICE.manufacturer} ${DEVICE.model}; ${DEVICE.lang})`;
}

function apiHeaders() {
  return {
    'User-Agent': userAgent(),
    'Sign': sign(DEVICE.sdk),
    'X-Media-Session': '',
    'X-Codec-Profile': codecProfileHeader(),
  };
}

module.exports = { sign, apiHeaders, userAgent, setCodecProfile, syncServerTime, mediaSessionHeader, VERSION_CODE, VERSION_NAME, PACKAGE_NAME };
