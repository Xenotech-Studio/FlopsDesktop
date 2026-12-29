'use strict';

/**
 * Pure, zero-dependency ISO/IEC 18004 QR Code matrix & SVG encoder for local
 * main-process rendering of standard FIDO hybrid (`FIDO:/...`) URIs.
 *
 * Security boundary:
 * - Runs strictly locally in the Electron main process (zero external network calls).
 * - Uses Alphanumeric mode automatically for `FIDO:/0123456789...` URIs (smaller,
 *   higher scan reliability for nearby iPhone cameras), with UTF-8 Byte mode fallback.
 */

const ALPHANUMERIC_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

// Version 1..12 ECC Level M tables: [totalCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCw, group2Blocks, group2DataCw]
const VERSION_M_SPEC = {
  1: [26, 10, 1, 16, 0, 0],
  2: [44, 16, 1, 28, 0, 0],
  3: [70, 26, 1, 44, 0, 0],
  4: [100, 18, 2, 32, 0, 0],
  5: [134, 24, 2, 43, 0, 0],
  6: [172, 16, 4, 27, 0, 0],
  7: [196, 18, 4, 31, 0, 0],
  8: [242, 22, 2, 38, 2, 39],
  9: [292, 22, 3, 36, 2, 37],
  10: [346, 26, 4, 43, 1, 44],
  11: [404, 30, 1, 50, 4, 51],
  12: [466, 22, 6, 36, 2, 37],
};

const ALIGNMENT_PATTERNS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
};

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function isAlphanumeric(str) {
  for (let i = 0; i < str.length; i++) {
    if (ALPHANUMERIC_CHARS.indexOf(str[i]) === -1) return false;
  }
  return true;
}

function pushBits(bits, value, count) {
  for (let i = count - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1);
  }
}

function encodePayloadBits(text, version, alpha) {
  const bits = [];
  if (alpha) {
    pushBits(bits, 0b0010, 4); // Alphanumeric mode
    const countBits = version <= 9 ? 9 : 11;
    pushBits(bits, text.length, countBits);
    for (let i = 0; i < text.length; i += 2) {
      const a = ALPHANUMERIC_CHARS.indexOf(text[i]);
      if (i + 1 < text.length) {
        const b = ALPHANUMERIC_CHARS.indexOf(text[i + 1]);
        pushBits(bits, a * 45 + b, 11);
      } else {
        pushBits(bits, a, 6);
      }
    }
  } else {
    const bytes = Buffer.from(text, 'utf8');
    pushBits(bits, 0b0100, 4); // Byte mode
    const countBits = version <= 9 ? 8 : 16;
    pushBits(bits, bytes.length, countBits);
    for (let i = 0; i < bytes.length; i++) pushBits(bits, bytes[i], 8);
  }
  return bits;
}

function selectVersionAndCodewords(text) {
  const alpha = isAlphanumeric(text);
  for (let v = 1; v <= 12; v++) {
    const spec = VERSION_M_SPEC[v];
    const totalDataCw = spec[2] * spec[3] + spec[4] * spec[5];
    const bits = encodePayloadBits(text, v, alpha);
    const capacityBits = totalDataCw * 8;
    if (bits.length <= capacityBits) {
      // Terminator (up to 4 zero bits)
      const termLen = Math.min(4, capacityBits - bits.length);
      for (let i = 0; i < termLen; i++) bits.push(0);
      while (bits.length % 8 !== 0) bits.push(0);
      const dataCw = [];
      for (let i = 0; i < bits.length; i += 8) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
        dataCw.push(b);
      }
      const padBytes = [0xec, 0x11];
      let pi = 0;
      while (dataCw.length < totalDataCw) {
        dataCw.push(padBytes[pi % 2]);
        pi++;
      }
      return { version: v, alpha, dataCw, spec };
    }
  }
  throw new Error('qr_payload_too_large');
}

function buildFinalCodewords(dataCw, spec) {
  const [, ecLen, g1Blocks, g1Data, g2Blocks, g2Data] = spec;
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const block = dataCw.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecLen));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const block = dataCw.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEc(block, ecLen));
  }
  const maxData = Math.max(g1Data, g2Data);
  const out = [];
  for (let i = 0; i < maxData; i++) {
    for (const b of dataBlocks) if (i < b.length) out.push(b[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const eb of ecBlocks) out.push(eb[i]);
  }
  return out;
}

function bchFormatBits(maskPattern) {
  // ECC Level M = 00
  const data = (0b00 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function buildQrMatrix(text) {
  if (typeof text !== 'string' || !text.length) throw new Error('qr_empty_input');
  const { version, alpha, dataCw, spec } = selectVersionAndCodewords(text);
  const codewords = buildFinalCodewords(dataCw, spec);
  const size = version * 4 + 17;

  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const base = Array.from({ length: size }, () => new Uint8Array(size));

  function setFunc(r, c, dark) {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    isFunc[r][c] = 1;
    base[r][c] = dark ? 1 : 0;
  }

  // Finder patterns + separators
  function placeFinder(top, left) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = dist !== 2 && dist !== 4;
        setFunc(r, c, dark);
      }
    }
  }
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = ALIGNMENT_PATTERNS[version] || [];
  for (const r of centers) {
    for (const c of centers) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info (v >= 7)
  if (version >= 7) {
    const vbits = bchVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vbits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in upward/downward zigzag
  const dataBits = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) dataBits.push((cw >>> b) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          base[r][c] = bitIdx < dataBits.length ? dataBits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  function applyMaskAndFormat(mask) {
    const grid = base.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskCondition(mask, r, c)) {
          grid[r][c] ^= 1;
        }
      }
    }
    const fmt = bchFormatBits(mask);
    for (let i = 0; i <= 5; i++) grid[8][i] = (fmt >>> i) & 1;
    grid[8][7] = (fmt >>> 6) & 1;
    grid[8][8] = (fmt >>> 7) & 1;
    grid[7][8] = (fmt >>> 8) & 1;
    for (let i = 9; i < 15; i++) grid[14 - i][8] = (fmt >>> i) & 1;
    for (let i = 0; i < 8; i++) grid[size - 1 - i][8] = (fmt >>> i) & 1;
    for (let i = 8; i < 15; i++) grid[8][size - 15 + i] = (fmt >>> i) & 1;
    grid[size - 8][8] = 1;
    return grid;
  }

  function penalty(grid) {
    let score = 0;
    // Rule 1: runs of 5+
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r][c] === grid[r][c - 1]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (grid[r][c] === grid[r - 1][c]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
      }
    }
    // Rule 4: balance
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += grid[r][c];
    const pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  }

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;
  for (let m = 0; m < 8; m++) {
    const g = applyMaskAndFormat(m);
    const s = penalty(g);
    if (s < bestScore) {
      bestScore = s;
      bestMask = m;
      bestGrid = g;
    }
  }

  // Flat boolean/0-1 array for safe IPC transfer (no HTML string injection).
  const modules = new Array(size * size);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      modules[r * size + c] = bestGrid[r][c];
    }
  }
  return { version, size, mask: bestMask, mode: alpha ? 'alphanumeric' : 'byte', modules };
}

function renderQrSvg(text, { quietZone = 4 } = {}) {
  const { size, modules, version, mode } = buildQrMatrix(text);
  const full = size + quietZone * 2;
  const parts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r * size + c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="WebAuthn QR Code">` +
    `<rect width="${full}" height="${full}" fill="#ffffff"/>` +
    `<path d="${parts.join('')}" fill="#000000"/>` +
    `</svg>`;
  return { svg, size, full, version, mode };
}

module.exports = { buildQrMatrix, renderQrSvg };
