// Minimal zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1..10, up to 271 UTF-8 bytes).
// Used solely for local offline Android pairing QR rendering so login URLs/tokens never touch any external QR service.

// [version, totalDataCw, eccPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw, alignCenters]
const QR_VERSIONS_L = [
  null,
  [1, 19, 7, 1, 19, 0, 0, []],
  [2, 34, 10, 1, 34, 0, 0, [6, 18]],
  [3, 55, 15, 1, 55, 0, 0, [6, 22]],
  [4, 80, 20, 1, 80, 0, 0, [6, 26]],
  [5, 108, 26, 1, 108, 0, 0, [6, 30]],
  [6, 136, 18, 2, 68, 0, 0, [6, 34]],
  [7, 156, 20, 2, 78, 0, 0, [6, 22, 38]],
  [8, 194, 24, 2, 97, 0, 0, [6, 24, 42]],
  [9, 232, 30, 2, 116, 0, 0, [6, 26, 46]],
  [10, 274, 18, 2, 68, 2, 69, [6, 28, 50]],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, eccLen) {
  const gen = rsGenerator(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j += 1) rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function bchFormatBits(mask) {
  const data = (0b01 << 3) | (mask & 7); // ECC Level L = 01
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function buildCodewords(bytes, spec) {
  const [ver, totalDataCw, eccPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = spec;
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const capBits = totalDataCw * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = new Uint8Array(totalDataCw);
  let pos = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i + b];
    dataCw[pos++] = v;
  }
  const pads = [0xec, 0x11];
  for (let p = 0; pos < totalDataCw; p += 1) dataCw[pos++] = pads[p & 1];

  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i += 1) {
    const blk = dataCw.subarray(offset, offset + g1DataCw);
    offset += g1DataCw;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, eccPerBlock));
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const blk = dataCw.subarray(offset, offset + g2DataCw);
    offset += g2DataCw;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, eccPerBlock));
  }

  const out = [];
  const maxDataLen = Math.max(g1DataCw, g2DataCw);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < eccPerBlock; i += 1) {
    for (const ecc of eccBlocks) out.push(ecc[i]);
  }
  return out;
}

function maskCond(mask, r, c) {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) & 1) + ((r * c) % 3) === 0;
    case 6: return ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0;
    case 7: return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0;
    default: return false;
  }
}

function penaltyScore(grid, size) {
  let score = 0;
  for (let r = 0; r < size; r += 1) {
    let runH = 1; let runV = 1;
    for (let c = 1; c < size; c += 1) {
      if (grid[r * size + c] === grid[r * size + c - 1]) runH += 1;
      else { if (runH >= 5) score += 3 + (runH - 5); runH = 1; }
      if (grid[c * size + r] === grid[(c - 1) * size + r]) runV += 1;
      else { if (runV >= 5) score += 3 + (runV - 5); runV = 1; }
    }
    if (runH >= 5) score += 3 + (runH - 5);
    if (runV >= 5) score += 3 + (runV - 5);
  }
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = grid[r * size + c];
      if (v === grid[r * size + c + 1] && v === grid[(r + 1) * size + c] && v === grid[(r + 1) * size + c + 1]) score += 3;
    }
  }
  let dark = 0;
  for (let i = 0; i < grid.length; i += 1) dark += grid[i];
  const pct = (dark * 100) / grid.length;
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

function placeFunctions(ver, size, alignCenters) {
  const mod = new Uint8Array(size * size);
  const fn = new Uint8Array(size * size);
  const setFn = (r, c, v) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    mod[r * size + c] = v ? 1 : 0;
    fn[r * size + c] = 1;
  };
  const finder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(tr + dr, tc + dc, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    setFn(6, i, (i & 1) === 0);
    setFn(i, 6, (i & 1) === 0);
  }
  for (const r of alignCenters) {
    for (const c of alignCenters) {
      const overlapsFinder = (r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  // Reserve format info areas + dark module
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) { setFn(8, i, 0); setFn(i, 8, 0); }
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(8, size - 1 - i, 0);
    setFn(size - 1 - i, 8, 0);
  }
  setFn(size - 8, 8, 1);
  if (ver >= 7) {
    const vbits = bchVersionBits(ver);
    for (let i = 0; i < 18; i += 1) {
      const bit = (vbits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }
  return { mod, fn };
}

function writeFormat(grid, size, mask) {
  const fbits = bchFormatBits(mask);
  const topLeftCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    const bit = (fbits >> (14 - i)) & 1;
    const [r1, c1] = topLeftCoords[i];
    grid[r1 * size + c1] = bit;
    const r2 = i < 7 ? size - 1 - i : 8;
    const c2 = i < 7 ? 8 : size - 15 + i;
    grid[r2 * size + c2] = bit;
  }
}

export function encodeQrMatrix(input) {
  const bytes = Buffer.from(String(input ?? ''), 'utf8');
  let spec = null;
  for (let v = 1; v < QR_VERSIONS_L.length; v += 1) {
    const cand = QR_VERSIONS_L[v];
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (headerBits + bytes.length * 8 <= cand[1] * 8) { spec = cand; break; }
  }
  if (!spec) throw new Error(`QR payload too long (${bytes.length} bytes, max 271)`);

  const ver = spec[0];
  const size = 17 + ver * 4;
  const codewords = buildCodewords(bytes, spec);
  const { mod, fn } = placeFunctions(ver, size, spec[7]);

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (fn[r * size + c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        mod[r * size + c] = bit;
      }
    }
    upward = !upward;
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;
  for (let m = 0; m < 8; m += 1) {
    const trial = new Uint8Array(mod);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!fn[r * size + c] && maskCond(m, r, c)) trial[r * size + c] ^= 1;
      }
    }
    writeFormat(trial, size, m);
    const sc = penaltyScore(trial, size);
    if (sc < bestScore) { bestScore = sc; bestMask = m; bestGrid = trial; }
  }

  const rows = [];
  for (let r = 0; r < size; r += 1) {
    let row = '';
    for (let c = 0; c < size; c += 1) row += bestGrid[r * size + c] ? '1' : '0';
    rows.push(row);
  }
  return { version: ver, size, mask: bestMask, rows };
}
