// Squeeze screenshots into the smallest PNG — lossless recompressor.
// Pipeline per image: decode -> analyse -> candidate colour forms (palette orders /
// channel forms) x filter strategies (none / pairs / brute-force per-row) screened with
// zlib, winner finished with libzopfli (WebAssembly) at a size-scaled iteration count,
// verified pixel-exact before writing; any failure falls back to a plain copy.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ZOPFLI_WASM_B64 } from './zopfli-data.ts';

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


// Minimal loader for the libzopfli WASM build (from @gfx/zopfli, Apache-2.0).
// Replicates just the Emscripten runtime surface the module imports.

async function loadZopfli(wasmB64) {
  const bytes = Buffer.from(wasmB64, 'base64');
  const memory = new WebAssembly.Memory({ initial: 256, maximum: 32768 });
  const table = new WebAssembly.Table({ initial: 8, maximum: 8, element: 'anyfunc' });
  const heap = () => new Uint8Array(memory.buffer);
  const imports = {
    a: {
      a: (status) => { throw new Error('zopfli wasm exit ' + status); }, // _exit
      b: (fd, iov, iovcnt, pnum) => { // _fd_write: consume output silently, report length
        const view = new DataView(memory.buffer);
        let num = 0;
        for (let i = 0; i < iovcnt; i++) num += view.getUint32(iov + i * 8 + 4, true);
        view.setUint32(pnum, num, true);
        return 0;
      },
      c: () => {}, // _fd_seek
      d: (dest, src, num) => { heap().copyWithin(dest, src, src + num); }, // _emscripten_memcpy_big
      e: (requestedSize) => { // _emscripten_resize_heap
        try {
          const cur = memory.buffer.byteLength;
          if (requestedSize <= cur) return 1;
          const target = Math.ceil(Math.max(requestedSize, cur * 1.25) / 65536);
          memory.grow(target - cur / 65536);
          return 1;
        } catch { return 0; }
      },
      f: () => 0, // _fd_close
      memory,
      table,
    },
  };
  const { instance } = await WebAssembly.instantiate(bytes, imports);
  const ex = instance.exports;
  // Emscripten heap-top pointer (DYNAMICTOP_PTR / DYNAMIC_BASE from the stock glue)
  new DataView(memory.buffer).setUint32(10624, 5253664, true);
  ex.g(); // ___wasm_call_ctors
  const malloc = ex.h, deallocate = ex.i, createOutput = ex.j, getBuffer = ex.k, getBufferSize = ex.l, compress = ex.m;
  return {
    /** Compress to a zlib stream with libzopfli. Deterministic. */
    zlib(data, numiterations = 15, blocksplittingmax = 15) {
      const inPtr = malloc(data.length);
      heap().set(data, inPtr);
      const output = createOutput();
      compress(inPtr, data.length, output, 1, 0, 0, numiterations, 1, blocksplittingmax);
      const outPtr = getBuffer(output);
      const outSize = getBufferSize(output);
      const result = heap().slice(outPtr, outPtr + outSize);
      deallocate(outPtr);
      deallocate(output);
      deallocate(inPtr);
      return result;
    },
  };
}


// ---------- entry pipeline ----------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const Z6 = { level: 6, memLevel: 8 };
const Z9 = { level: 9, memLevel: 9 };

let zopfli = null;
try { zopfli = await loadZopfli(ZOPFLI_WASM_B64); } catch { zopfli = null; }

function iterationsFor(size) {
  if (size <= 1200000) return 5;
  if (size <= 2200000) return 3;
  if (size <= 3200000) return 1;
  return 1;
}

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
  const candidates = [];
  if (zopfli) { try { candidates.push(zopfli.zlib(best.data, iterationsFor(best.data.length))); } catch { /* fall through */ } }
  candidates.push(deflateSync(best.data, Z9));
  let stream = candidates[0];
  for (const c of candidates) if (c.length < stream.length) stream = c;
  let png = pngOf(width, height, best.form.colourType, best.form.plte, best.form.trns, stream);
  // verify pixel-exact; if anything is off, fall back to the zlib-9 stream, then to a copy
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
