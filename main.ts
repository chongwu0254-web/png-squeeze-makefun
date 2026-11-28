// Squeeze screenshots into the smallest PNG — lossless recompressor (pure-JS build).
// Pipeline per image: decode -> analyse -> candidate colour forms (palette orders /
// channel forms) x filter strategies (none / pairs / brute-force per-row) screened with
// zlib, winner finished with a cost-optimal deflate (hash-chain match scan, dynamic
// programming parse, length-limited Huffman), verified pixel-exact before writing;
// any failure falls back to a plain copy. No third-party code.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// PNG squeeze front-end: decode, analyse, colour forms, per-row filter choice, zlib screening.
import { deflateSync, inflateSync } from 'node:zlib';

// ---------- CRC32 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decode to RGBA ----------
function decodePng(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let pos = 8;
  let width = 0, height = 0, colourType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos < bytes.length) {
    const len = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      height = ((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) >>> 0;
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported png');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
    if (type === 'IEND') break;
  }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d.buffer, d.byteOffset, d.length))), { maxOutputLength: height * (width * ch + 1) + 16 });
  const stride = width * ch;
  const samples = new Uint8Array(height * stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    unfilter(f, row, prev, ch, out);
    prev = out;
  }
  // expand to RGBA
  const rgba = new Uint8Array(width * height * 4);
  const n = width * height;
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = 255; }
  } else if (colourType === 0) {
    const key = trns ? ((trns[0] << 8) | trns[1]) : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else if (colourType === 3) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const ix = samples[i];
      rgba[d] = plte[ix * 3]; rgba[d + 1] = plte[ix * 3 + 1]; rgba[d + 2] = plte[ix * 3 + 2];
      rgba[d + 3] = trns && ix < trns.length ? trns[ix] : 255;
    }
  }
  return { width, height, rgba };
}

function unfilter(f, row, prev, bpp, out) {
  const n = row.length;
  if (f === 0) { out.set(row); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? out[i - bpp] : 0;
    const b = prev[i];
    const c = i >= bpp ? prev[i - bpp] : 0;
    let v = row[i];
    if (f === 1) v = (v + a) & 0xff;
    else if (f === 2) v = (v + b) & 0xff;
    else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
    else { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff; }
    out[i] = v;
  }
}

// ---------- filters ----------
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = cur[i] - a;
    else if (type === 2) v = cur[i] - b;
    else if (type === 3) v = cur[i] - ((a + b) >> 1);
    else { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = cur[i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
    out[i] = v & 0xff;
  }
}

// cost of a filtered row: order-0 entropy in bits (approx), computed with freq counts
const freq = new Uint32Array(256);
function rowEntropyBits(row) {
  freq.fill(0);
  for (let i = 0; i < row.length; i++) freq[row[i]]++;
  let bits = 0;
  const n = row.length;
  for (let v = 0; v < 256; v++) { const f = freq[v]; if (f) bits -= f * Math.log2(f / n); }
  return bits;
}
function rowSignedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// Build filtered data for samples with per-row choice by `mode`: 'entropy' | 'minsum' | fixed number
function filteredData(samples, width, height, bpp, mode) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof mode === 'number') {
      raw[at] = mode;
      filterRowInto(mode, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let bestT = 0, bestC = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      const c = mode === 'entropy' ? rowEntropyBits(trials[t]) : rowSignedSum(trials[t]);
      if (c < bestC) { bestC = c; bestT = t; }
    }
    raw[at] = bestT;
    raw.set(trials[bestT], at + 1);
  }
  return raw;
}

// Brute-force per-row filter choice: try each filter, deflate the row with the
// previously chosen filtered data as dictionary, keep the smallest (like the reference).
function filteredBrute(samples, width, height, bpp, level = 4) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  let chosenLen = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const dictStart = Math.max(0, chosenLen - 32768);
    const dict = Buffer.from(raw.buffer, raw.byteOffset + dictStart, chosenLen - dictStart);
    let bestT = 0, bestSize = Infinity;
    for (let t = 0; t < 5; t++) {
      trials[t][0] = t;
      filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
      const z = deflateSync(trials[t], { level, dictionary: dict, strategy: 0 });
      if (z.length < bestSize) { bestSize = z.length; bestT = t; }
    }
    raw.set(trials[bestT], y * (stride + 1));
    chosenLen += stride + 1;
  }
  return raw;
}

// 'pairs' heuristic: choose the row filter minimising distinct adjacent byte pairs.
function filteredPairs(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestT = 0, bestC = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      const seenRow = new Set();
      for (let i = 1; i < stride; i++) seenRow.add((trials[t][i - 1] << 8) | trials[t][i]);
      if (seenRow.size < bestC) { bestC = seenRow.size; bestT = t; }
    }
    const at = y * (stride + 1);
    raw[at] = bestT;
    raw.set(trials[bestT], at + 1);
  }
  return raw;
}

// ---------- analyse & forms ----------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => {
      const b = new Uint8Array(Uint32Array.of(word).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word, count };
    });
  }
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const head = (x, y) => { // transparent (alpha<255) first, by alpha, so tRNS stays short
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    return 0;
  };
  if (order === 'sim') {
    // greedy similarity chain within the transparent group and within the opaque group
    const groups = [colours.filter((c) => c.rgba[3] !== 255).sort((a, b) => a.rgba[3] - b.rgba[3] || b.count - a.count),
                    colours.filter((c) => c.rgba[3] === 255)];
    const out = [];
    for (const g of groups) {
      if (!g.length) continue;
      const rest = new Set(g);
      let cur = g.reduce((a, b) => (b.count > a.count ? b : a));
      rest.delete(cur); out.push(cur);
      while (rest.size) {
        let bestC = null, bestD = Infinity;
        for (const c of rest) {
          const dr = c.rgba[0] - cur.rgba[0], dg = c.rgba[1] - cur.rgba[1], db = c.rgba[2] - cur.rgba[2];
          const dd = dr * dr * 3 + dg * dg * 6 + db * db;
          if (dd < bestD) { bestD = dd; bestC = c; }
        }
        cur = bestC; rest.delete(cur); out.push(cur);
      }
    }
    return out;
  }
  return [...colours].sort((x, y) => head(x, y) || (order === 'luminance' ? (lum(x) - lum(y) || x.word - y.word) : (y.count - x.count || x.word - y.word)));
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, grey, opaque) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) { ct = opaque || key !== null ? 0 : 4; if (key !== null) trns = Uint8Array.of(0, key); }
  else { ct = opaque || key !== null ? 2 : 6; if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff); }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const n = rgba.length >>> 2;
  let samples;
  if (ct === 6) samples = rgba;
  else {
    samples = new Uint8Array(n * ch);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
      if (ct === 0) samples[s] = rgba[d];
      else if (ct === 4) { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 3]; }
      else { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2]; }
    }
  }
  return { colourType: ct, bpp: ch, samples, plte: null, trns };
}

// ---------- PNG assembly ----------
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function pngOf(width, height, colourType, plte, trns, zlibStream) {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = colourType;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', zlibStream));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}


// Zopfli-lite deflate: hash-chain match finding, cost-based optimal parse (2 passes),
// length-limited Huffman (boundary package-merge), optional block splitting. Pure JS, deterministic.
const MAXLEN = 258;
const WIN = 32768;

// length code table: symbol 257..285
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Uint16Array(259);
for (let s = 0; s < 29; s++) for (let l = LEN_BASE[s]; l <= (s === 28 ? 258 : LEN_BASE[s + 1] - 1); l++) LEN_SYM[l] = 257 + s;
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) for (let d = DIST_BASE[s]; d <= (s === 29 ? 32768 : DIST_BASE[s + 1] - 1); d++) DIST_SYM[d] = s;

function hash4(data, i) {
  return ((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2] ^ (data[i + 3] << 4)) * 0x9e3779b1 >>> 17 & 0x7fff;
}

function matchLen(data, a, b, max) {
  let l = 0;
  while (l < max && data[a + l] === data[b + l]) l++;
  return l;
}

// Find per-position matches: returns arrays bestLen, bestDist, altLen, altDist (second dist's longest)
function scanMatches(data, maxChain) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Int32Array(n);
  const altLen = new Uint16Array(n);
  const altDist = new Int32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const maxL = Math.min(MAXLEN, n - i);
    if (maxL >= 4) {
      const h = hash4(data, i);
      let cand = head[h];
      let bl = 0, bd = 0, al = 0, ad = 0;
      let tries = 0;
      while (cand >= 0 && tries < maxChain) {
        const dist = i - cand;
        if (dist > WIN) break;
        // quick reject: byte at current best length must match
        if (bl === 0 || data[cand + bl] === data[i + bl]) {
          const l = matchLen(data, cand, i, maxL);
          if (l >= 3) {
            if (l > bl) { al = bl; ad = bd; bl = l; bd = dist; }
            else if (dist !== bd && l > al) { al = l; ad = dist; }
            if (bl >= maxL) break;
          }
        }
        cand = prev[cand];
        tries++;
      }
      if (bl >= 3) { bestLen[i] = bl; bestDist[i] = bd; altLen[i] = al; altDist[i] = ad; }
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { bestLen, bestDist, altLen, altDist };
}

// Greedy-lazy tokenization for initial statistics. tokens: arrays of (lit | len,dist)
function tokenize(data, scan) {
  const { bestLen, bestDist } = scan;
  const n = data.length;
  const toks = [];
  let i = 0;
  while (i < n) {
    let l = bestLen[i], d = bestDist[i];
    if (l >= 4 || (l === 3 && d <= 1024)) {
      // lazy: check next position for a longer match
      if (i + 1 < n && bestLen[i + 1] > l) { toks.push([data[i], 0]); i++; continue; }
      toks.push([l, d]);
      i += l;
    } else { toks.push([data[i], 0]); i++; }
  }
  return toks;
}

function statsFromTokens(toks) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (const [a, b] of toks) {
    if (b === 0) litFreq[a]++;
    else { litFreq[LEN_SYM[a]]++; distFreq[DIST_SYM[b]]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

// bit costs from frequencies (with floor so nothing is free/infinitely expensive)
function bitCosts(freq, maxSym) {
  let total = 0;
  for (let i = 0; i <= maxSym; i++) total += freq[i];
  const costs = new Float64Array(maxSym + 1);
  for (let i = 0; i <= maxSym; i++) {
    costs[i] = freq[i] > 0 ? Math.max(1, -Math.log2(freq[i] / total)) : 24;
  }
  return costs;
}

// Optimal parse with given costs. Returns tokens.
function optimalParse(data, scan, litCost, distCost) {
  const { bestLen, bestDist, altLen, altDist } = scan;
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const pickLen = new Int32Array(n + 1);
  const pickDist = new Int32Array(n + 1);
  // match cost helper
  const mc = (len, dist) => {
    const s = LEN_SYM[len];
    return litCost[s] + LEN_EXTRA[s - 257] + distCost[DIST_SYM[dist]] + DIST_EXTRA[DIST_SYM[dist]];
  };
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 0, bd = 0;
    const L = bestLen[i];
    if (L >= 3) {
      const d = bestDist[i];
      // try longest and a few shorter lengths with the best dist
      for (let len = L; len >= 3; len = len === L ? Math.max(3, L - 2) : len - 8) {
        const c = mc(len, d) + cost[i + len];
        if (c < best) { best = c; bl = len; bd = d; }
        if (len <= 4) break;
      }
      const L2 = altLen[i];
      if (L2 >= 3) {
        const d2 = altDist[i];
        for (let len = L2; len >= 3; len = len === L2 ? Math.max(3, L2 - 2) : len - 8) {
          const c = mc(len, d2) + cost[i + len];
          if (c < best) { best = c; bl = len; bd = d2; }
          if (len <= 4) break;
        }
      }
    }
    cost[i] = best;
    pickLen[i] = bl;
    pickDist[i] = bd;
  }
  const toks = [];
  let i = 0;
  while (i < n) {
    const l = pickLen[i];
    if (l >= 3) { toks.push([l, pickDist[i]]); i += l; }
    else { toks.push([data[i], 0]); i++; }
  }
  return toks;
}

// ---- Huffman: boundary package-merge for length-limited code lengths ----
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const items = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) items.push(i);
  if (items.length === 0) return lengths;
  if (items.length === 1) { lengths[items[0]] = 1; return lengths; }
  // count frequencies as floats -> use counts directly (package-merge on counts)
  // Implement via the "boundary PM" with sorted leaves.
  const leaves = items.map((s) => ({ sym: s, w: freq[s] })).sort((a, b) => a.w - b.w);
  // packages: lists per level
  let cur = leaves.map((l) => ({ w: l.w, syms: [l.sym] }));
  for (let level = 1; level < maxBits; level++) {
    const packaged = [];
    for (let j = 0; j + 1 < cur.length; j += 2) {
      packaged.push({ w: cur[j].w + cur[j + 1].w, syms: cur[j].syms.concat(cur[j + 1].syms) });
    }
    // merge packaged with leaves, sorted by weight
    const merged = [];
    let a = 0, b = 0;
    const leafObjs = leaves.map((l) => ({ w: l.w, syms: [l.sym] }));
    while (a < leafObjs.length || b < packaged.length) {
      if (b >= packaged.length || (a < leafObjs.length && leafObjs[a].w <= packaged[b].w)) merged.push(leafObjs[a++]);
      else merged.push(packaged[b++]);
    }
    cur = merged;
  }
  const take = 2 * items.length - 2;
  for (let j = 0; j < take && j < cur.length; j++) for (const s of cur[j].syms) lengths[s]++;
  return lengths;
}

function canonicalCodes(lengths) {
  const maxBits = 15;
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s]) codes[s] = nextCode[lengths[s]]++;
  return codes;
}

// ---- bit writer ----
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  huff(code, count) { // Huffman codes are packed MSB-first
    let rev = 0;
    for (let i = 0; i < count; i++) rev = (rev << 1) | ((code >>> i) & 1);
    this.bits(rev, count);
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  stored(data, start, end) {
    this.align();
    for (let i = start; i < end; i++) this.bytes.push(data[i]);
  }
  finish() { this.align(); return Uint8Array.from(this.bytes); }
}

// token bit cost under given code lengths (exact, excluding block header)
function tokensBits(toks, litLen, distLen) {
  let bits = 0;
  for (const [a, b] of toks) {
    if (b === 0) bits += litLen[a];
    else {
      const s = LEN_SYM[a];
      bits += litLen[s] + LEN_EXTRA[s - 257] + distLen[DIST_SYM[b]] + DIST_EXTRA[DIST_SYM[b]];
    }
  }
  return bits + litLen[256];
}

// Exact size in bits of a dynamic block header for the given code lengths.
function dynamicHeaderBits(litLengths, distLengths) {
  // trim trailing zeros
  let hlit = 286; while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30; while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const cl = new Uint8Array(hlit + hdist);
  cl.set(litLengths.subarray(0, hlit)); cl.set(distLengths.subarray(0, hdist), hlit);
  // RLE the code lengths with 16/17/18
  const seq = []; // [symbol, extraValue, extraBits]
  let i = 0;
  while (i < cl.length) {
    const v = cl[i];
    let run = 1;
    while (i + run < cl.length && cl[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push([18, take - 11, 7]); r -= take; }
      while (r >= 3) { const take = Math.min(r, 10); seq.push([17, take - 3, 3]); r -= take; }
      while (r-- > 0) seq.push([0, 0, 0]);
    } else {
      seq.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push([16, take - 3, 2]); r -= take; }
      while (r-- > 0) seq.push([v, 0, 0]);
    }
    i += run;
  }
  const clFreq = new Float64Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19; while (hclen > 4 && clLengths[ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3;
  for (const [s, , eb] of seq) bits += clLengths[s] + eb;
  return { bits, hlit, hdist, clLengths, seq };
}

function emitDynamicBlock(bw, toks, litFreq, distFreq, isFinal) {
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  // ensure at least two dist codes / handle single-dist case per spec practice
  const { hlit, hdist, clLengths, seq } = dynamicHeaderBits(litLengths, distLengths);
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const clCodes = canonicalCodes(clLengths);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  bw.bits(isFinal ? 1 : 0, 1);
  bw.bits(2, 2); // dynamic
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  let hclen = 19; while (hclen > 4 && clLengths[ORDER[hclen - 1]] === 0) hclen--;
  bw.bits(hclen - 4, 4);
  for (let j = 0; j < hclen; j++) bw.bits(clLengths[ORDER[j]], 3);
  for (const [s, ev, eb] of seq) { bw.huff(clCodes[s], clLengths[s]); if (eb) bw.bits(ev, eb); }
  for (const [a, b] of toks) {
    if (b === 0) bw.huff(litCodes[a], litLengths[a]);
    else {
      const s = LEN_SYM[a];
      bw.huff(litCodes[s], litLengths[s]);
      if (LEN_EXTRA[s - 257]) bw.bits(a - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const ds = DIST_SYM[b];
      bw.huff(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds]) bw.bits(b - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.huff(litCodes[256], litLengths[256]);
}

// Encode tokens as a full deflate stream; choose best of {single dynamic block, split dynamic blocks, static block}
function encodeTokens(data, toks, splitEvery) {
  const candidates = [];
  // split token list into groups by input bytes covered
  const groups = [];
  if (splitEvery > 0) {
    let cur = [], covered = 0;
    for (const t of toks) {
      cur.push(t);
      covered += t[1] === 0 ? 1 : t[0];
      if (covered >= splitEvery) { groups.push(cur); cur = []; covered = 0; }
    }
    if (cur.length) groups.push(cur);
  } else groups.push(toks);
  // dynamic cost
  {
    let bits = 0;
    const parts = [];
    for (const g of groups) {
      const { litFreq, distFreq } = statsFromTokens(g);
      const litLengths = huffmanLengths(litFreq, 15);
      const distLengths = huffmanLengths(distFreq, 15);
      bits += 3 + dynamicHeaderBits(litLengths, distLengths).bits + tokensBits(g, litLengths, distLengths);
      parts.push(g);
    }
    candidates.push({ kind: 'dynamic', groups: parts, bits });
  }
  // static cost (single block only)
  {
    const litLengths = new Uint8Array(288);
    for (let i = 0; i < 288; i++) litLengths[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
    const distLengths = new Uint8Array(30).fill(5);
    candidates.push({ kind: 'static', groups: [toks], bits: 3 + tokensBits(toks, litLengths, distLengths) });
  }
  candidates.sort((a, b) => a.bits - b.bits);
  const win = candidates[0];
  const bw = new BitWriter();
  if (win.kind === 'static') {
    const litLengths = new Uint8Array(288);
    for (let i = 0; i < 288; i++) litLengths[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
    const distLengths = new Uint8Array(30).fill(5);
    const litCodes = canonicalCodes(litLengths);
    const distCodes = canonicalCodes(distLengths);
    bw.bits(1, 1); bw.bits(1, 2);
    for (const [a, b] of toks) {
      if (b === 0) bw.huff(litCodes[a], litLengths[a]);
      else {
        const s = LEN_SYM[a];
        bw.huff(litCodes[s], litLengths[s]);
        if (LEN_EXTRA[s - 257]) bw.bits(a - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
        const ds = DIST_SYM[b];
        bw.huff(distCodes[ds], distLengths[ds]);
        if (DIST_EXTRA[ds]) bw.bits(b - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    bw.huff(litCodes[256], litLengths[256]);
  } else {
    win.groups.forEach((g, gi) => {
      const { litFreq, distFreq } = statsFromTokens(g);
      emitDynamicBlock(bw, g, litFreq, distFreq, gi === win.groups.length - 1);
    });
  }
  return bw.finish();
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Deflate `data` to a zlib stream with the optimal parser. opts: {chain, passes, splitEvery} */
function deflateOpt(data, opts = {}) {
  const chain = opts.chain ?? 128;
  const passes = opts.passes ?? 2;
  const scan = scanMatches(data, chain);
  let toks = tokenize(data, scan);
  for (let p = 0; p < passes; p++) {
    const { litFreq, distFreq } = statsFromTokens(toks);
    const litCost = bitCosts(litFreq, 287);
    const distCost = bitCosts(distFreq, 29);
    const next = optimalParse(data, scan, litCost, distCost);
    toks = next;
  }
  const splits = opts.splitEvery !== undefined ? [opts.splitEvery] : [0, 262144, 524288];
  let best = null;
  for (const se of splits) {
    const stream = encodeTokens(data, toks, se);
    if (!best || stream.length < best.length) best = stream;
  }
  const out = new Uint8Array(best.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(best, 2);
  const ad = adler32(data);
  out[best.length + 2] = (ad >>> 24) & 0xff;
  out[best.length + 3] = (ad >>> 16) & 0xff;
  out[best.length + 4] = (ad >>> 8) & 0xff;
  out[best.length + 5] = ad & 0xff;
  return out;
}

// ---------- entry pipeline ----------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const Z6 = { level: 6, memLevel: 8 };
const Z9 = { level: 9, memLevel: 9 };

function formOverhead(form) {
  return 57 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}

function streamFor(samples, width, height, bpp, mode) {
  if (mode === 'pairs') return filteredPairs(samples, width, height, bpp);
  if (mode === 'brute') return filteredBrute(samples, width, height, bpp, 4);
  return filteredData(samples, width, height, bpp, mode);
}

function squeezeOne(srcBytes) {
  const { width, height, rgba } = decodePng(srcBytes);
  const an = analyse(rgba);
  const forms = [];
  if (an.colours) for (const ord of ['count', 'luminance', 'sim']) forms.push(paletteForm(rgba, an.colours, ord));
  forms.push(channelForm(rgba, an.grey, an.opaque));
  let best = null;
  for (const form of forms) {
    const modes = form.colourType === 3 ? [0, 'pairs'] : form.bpp === 1 ? [0, 'pairs', 'brute'] : [0, 'brute'];
    for (const mode of modes) {
      const data = streamFor(form.samples, width, height, form.bpp, mode);
      const z = deflateSync(data, Z6);
      const total = z.length + formOverhead(form);
      if (!best || total < best.total) best = { total, form, data };
    }
  }
  const candidates = [deflateSync(best.data, Z9)];
  try { candidates.push(deflateOpt(best.data, { chain: 128, passes: 2 })); } catch { /* keep zlib */ }
  let stream = candidates[0];
  for (const c of candidates) if (c.length < stream.length) stream = c;
  let png = pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, stream);
  const check = (p) => {
    try {
      const back = decodePng(p);
      if (back.width !== width || back.height !== height || back.rgba.length !== rgba.length) return false;
      for (let i = 0; i < rgba.length; i++) if (back.rgba[i] !== rgba[i]) return false;
      return true;
    } catch { return false; }
  };
  if (!check(png)) {
    png = pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, deflateSync(best.data, Z9));
    if (!check(png)) return srcBytes;
  }
  return png.length < srcBytes.length ? png : srcBytes;
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  const src = readFileSync(join(INPUT_DIR, id, 'image.png'));
  let out;
  try { out = squeezeOne(src); } catch { out = src; }
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
