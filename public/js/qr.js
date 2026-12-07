// Минимальный генератор QR-кодов (ISO/IEC 18004, версии 1–10, уровень коррекции M, режим Byte).
// Без внешних зависимостей; собирает SVG напрямую через createElementNS (без innerHTML).

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(deg) {
  let poly = [1];
  for (let i = 0; i < deg; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

// Версии 1..10 для уровня коррекции M: [totalDataCodewords, ecPerBlock, [[numBlocks, dataPerBlock], ...], alignmentCenters]
const VERSIONS_M = [
  null,
  [16, 10, [[1, 16]], []],
  [28, 16, [[1, 28]], [6, 18]],
  [44, 26, [[1, 44]], [6, 22]],
  [64, 18, [[2, 32]], [6, 26]],
  [86, 24, [[2, 43]], [6, 30]],
  [108, 16, [[4, 27]], [6, 34]],
  [124, 18, [[4, 31]], [6, 22, 38]],
  [154, 22, [[2, 38], [2, 39]], [6, 24, 42]],
  [182, 22, [[3, 36], [2, 37]], [6, 26, 46]],
  [216, 26, [[4, 43], [1, 44]], [6, 28, 50]],
];

// BCH(15,5) форматные биты для уровня коррекции M (индикатор 00) и масок 0..7, уже с XOR 0x5412
const FORMAT_M = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];

// BCH(18,6) биты версии для версий 7..10
const VERSION_BITS = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3 };

function encodeCodewords(bytes) {
  let ver = 0;
  for (let v = 1; v < VERSIONS_M.length; v++) {
    const capBits = VERSIONS_M[v][0] * 8;
    const lenBits = v < 10 ? 8 : 16;
    if (4 + lenBits + bytes.length * 8 <= capBits) { ver = v; break; }
  }
  if (!ver) throw new Error('QR payload too large');
  const [totalData, ecPerBlock, groups, align] = VERSIONS_M[ver];
  const bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4); // Byte mode
  push(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capBits = totalData * 8;
  push(0, Math.min(4, capBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data = new Uint8Array(totalData);
  let di = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data[di++] = b;
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (di < totalData) data[di++] = pads[pi++ & 1];

  const blocks = [];
  const ecs = [];
  let off = 0;
  let maxData = 0;
  for (const [count, len] of groups) {
    maxData = Math.max(maxData, len);
    for (let i = 0; i < count; i++) {
      const slice = data.subarray(off, off + len);
      off += len;
      blocks.push(slice);
      ecs.push(rsRemainder(slice, ecPerBlock));
    }
  }
  const out = [];
  for (let i = 0; i < maxData; i++) {
    for (const blk of blocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecs) out.push(ec[i]);
  }
  return { ver, codewords: out, align };
}

function buildMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const { ver, codewords, align } = encodeCodewords(bytes);
  const size = ver * 4 + 17;
  const grid = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  const drawFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr; const c = tc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunc(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, (i & 1) === 0);
    setFunc(i, 6, (i & 1) === 0);
  }

  for (const r of align) {
    for (const c of align) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist !== 1);
        }
      }
    }
  }

  // Резервируем форматные области + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFunc(8, i, false); setFunc(i, 8, false); }
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(size - 8, 8, true);

  if (ver >= 7) {
    const vbits = VERSION_BITS[ver];
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Размещение данных змейкой справа налево
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = (((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1);
          bitIdx++;
        }
        grid[r][c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }

  const maskFn = [
    (r, c) => ((r + c) & 1) === 0,
    (r) => (r & 1) === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (((r >>> 1) + Math.floor(c / 3)) & 1) === 0,
    (r, c) => ((r * c) & 1) + ((r * c) % 3) === 0,
    (r, c) => ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0,
    (r, c) => ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0,
  ];

  // ISO/IEC 18004 Figure 25: бит 14 (MSB) у (8,0) и (size-1,8), бит 0 (LSB) у (0,8) и (8,size-1)
  const writeFormat = (m, maskId) => {
    const bits = FORMAT_M[maskId];
    for (let i = 0; i <= 5; i++) m[8][i] = (bits >>> (14 - i)) & 1;
    m[8][7] = (bits >>> 8) & 1;
    m[8][8] = (bits >>> 7) & 1;
    m[7][8] = (bits >>> 6) & 1;
    for (let i = 0; i <= 5; i++) m[5 - i][8] = (bits >>> (5 - i)) & 1;
    for (let i = 0; i < 7; i++) m[size - 1 - i][8] = (bits >>> (14 - i)) & 1;
    m[size - 8][8] = 1;
    for (let i = 0; i < 8; i++) m[8][size - 8 + i] = (bits >>> (7 - i)) & 1;
  };

  const penalty = (m) => {
    let score = 0;
    for (let r = 0; r < size; r++) {
      let runC = 1; let runR = 1;
      for (let c = 1; c < size; c++) {
        if (m[r][c] === m[r][c - 1]) { runR++; if (runR === 5) score += 3; else if (runR > 5) score += 1; } else runR = 1;
        if (m[c][r] === m[c - 1][r]) { runC++; if (runC === 5) score += 3; else if (runC > 5) score += 1; } else runC = 1;
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
      }
    }
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += m[r][c];
    const pct = Math.abs((dark * 100) / (size * size) - 50);
    score += Math.floor(pct / 5) * 10;
    return score;
  };

  let best = null;
  let bestScore = Infinity;
  for (let mid = 0; mid < 8; mid++) {
    const fn = maskFn[mid];
    const m = grid.map((row, r) => {
      const copy = new Uint8Array(row);
      for (let c = 0; c < size; c++) if (!isFunc[r][c] && fn(r, c)) copy[c] ^= 1;
      return copy;
    });
    writeFormat(m, mid);
    const sc = penalty(m);
    if (sc < bestScore) { bestScore = sc; best = m; }
  }
  return { ver, size, matrix: best };
}

export { buildMatrix };

export function renderQrSvg(text, { quiet = 4, px = 228 } = {}) {
  const { size, matrix } = buildMatrix(text);
  const full = size + quiet * 2;
  const parts = [];
  for (let r = 0; r < size; r++) {
    let runStart = -1;
    for (let c = 0; c <= size; c++) {
      const dark = c < size && matrix[r][c] === 1;
      if (dark && runStart < 0) runStart = c;
      else if (!dark && runStart >= 0) {
        parts.push(`M${runStart + quiet},${r + quiet}h${c - runStart}v1h-${c - runStart}z`);
        runStart = -1;
      }
    }
  }
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${full} ${full}`);
  svg.setAttribute('width', String(px));
  svg.setAttribute('height', String(px));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'QR-код для входа в Anixart');
  svg.setAttribute('shape-rendering', 'crispEdges');
  const bg = document.createElementNS(NS, 'rect');
  bg.setAttribute('width', String(full));
  bg.setAttribute('height', String(full));
  bg.setAttribute('fill', '#ffffff');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', parts.join(''));
  path.setAttribute('fill', '#000000');
  svg.append(bg, path);
  return svg;
}
