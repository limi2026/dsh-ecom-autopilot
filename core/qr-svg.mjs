// Compact zero-dependency QR Code (Byte mode, ECC Level L, Versions 1..10) -> SVG generator.
// Used for offline LAN mobile publish QR codes (typically 45~80 ASCII chars -> Version 3~5).

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// Version 1..10 Level L specs: [totalDataCodewords, ecPerBlock, blocksGroup1, dataPerBlock1, blocksGroup2, dataPerBlock2, alignmentCenters]
const VER_L = {
  1: [19, 7, 1, 19, 0, 0, []],
  2: [34, 10, 1, 34, 0, 0, [6, 18]],
  3: [55, 15, 1, 55, 0, 0, [6, 22]],
  4: [80, 20, 1, 80, 0, 0, [6, 26]],
  5: [108, 26, 1, 108, 0, 0, [6, 30]],
  6: [136, 18, 2, 68, 0, 0, [6, 34]],
  7: [156, 20, 2, 78, 0, 0, [6, 22, 38]],
  8: [194, 24, 2, 97, 0, 0, [6, 24, 42]],
  9: [232, 30, 2, 116, 0, 0, [6, 26, 46]],
  10: [274, 18, 2, 68, 2, 69, [6, 28, 50]],
};

function pickVersion(byteLen) {
  for (let v = 1; v <= 10; v += 1) {
    const countBits = v < 10 ? 8 : 16;
    const capBits = VER_L[v][0] * 8;
    if (4 + countBits + byteLen * 8 <= capBits) return v;
  }
  throw new Error('QR payload too long (max 270 bytes)');
}

function buildCodewords(bytes, ver) {
  const [totalData, ecLen, b1, d1, b2, d2] = VER_L[ver];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver < 10 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);
  const capBits = totalData * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (data.length < totalData) {
    data.push(pads[pi & 1]);
    pi += 1;
  }

  const blocks = [];
  let offset = 0;
  for (let i = 0; i < b1; i += 1) {
    const slice = data.slice(offset, offset + d1);
    offset += d1;
    blocks.push({ d: slice, e: rsEncode(slice, ecLen) });
  }
  for (let i = 0; i < b2; i += 1) {
    const slice = data.slice(offset, offset + d2);
    offset += d2;
    blocks.push({ d: slice, e: rsEncode(slice, ecLen) });
  }

  const out = [];
  const maxD = Math.max(d1, d2);
  for (let i = 0; i < maxD; i += 1) {
    for (const blk of blocks) {
      if (i < blk.d.length) out.push(blk.d[i]);
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const blk of blocks) out.push(blk.e[i]);
  }
  return out;
}

function formatBits(maskIdx) {
  // Level L = 01
  const data = (0b01 << 3) | (maskIdx & 7);
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ (((rem >> 9) & 1) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(ver) {
  let rem = ver;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ (((rem >> 11) & 1) * 0x1f25);
  return (ver << 12) | rem;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const ver = pickVersion(bytes.length);
  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (cr, cc) => {
    for (let dr = -4; dr <= 4; dr += 1) {
      for (let dc = -4; dc <= 4; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFunc(cr + dr, cc + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0);
    if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = VER_L[ver][6];
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) continue;
      const cr = centers[i];
      const cc = centers[j];
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format & dark module
  setFunc(size - 8, 8, true);
  for (let i = 0; i < 9; i += 1) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  if (ver >= 7) {
    const vb = versionBits(ver);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vb >> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits (mask 0: (r + c) % 2 === 0 — clean & standard)
  const codewords = buildCodewords(bytes, ver);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? (size - 1 - step) : step;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let dark = false;
        if (bitIdx < codewords.length * 8) {
          dark = ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        if ((r + c) % 2 === 0) dark = !dark;
        modules[r][c] = dark ? 1 : 0;
      }
    }
  }

  // Write format bits for mask 0 (setFunc takes (row, col))
  const fb = formatBits(0);
  // First copy: col 8 top-to-bottom (bits 0..7), then row 8 right-to-left (bits 8..14)
  for (let i = 0; i <= 5; i += 1) setFunc(i, 8, ((fb >> i) & 1) === 1);
  setFunc(7, 8, ((fb >> 6) & 1) === 1);
  setFunc(8, 8, ((fb >> 7) & 1) === 1);
  setFunc(8, 7, ((fb >> 8) & 1) === 1);
  for (let i = 9; i < 15; i += 1) setFunc(8, 14 - i, ((fb >> i) & 1) === 1);
  // Second copy: row 8 right-to-left (bits 0..7), then col 8 top-to-bottom (bits 8..14)
  for (let i = 0; i < 8; i += 1) setFunc(8, size - 1 - i, ((fb >> i) & 1) === 1);
  for (let i = 8; i < 15; i += 1) setFunc(size - 15 + i, 8, ((fb >> i) & 1) === 1);

  return { size, modules };
}

export function renderQrSvg(text, { pxSize = 180, margin = 4, fg = '#18181b', bg = '#ffffff' } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + margin * 2;
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${pxSize}" height="${pxSize}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${bg}"/><path d="${parts.join('')}" fill="${fg}"/></svg>`;
}
