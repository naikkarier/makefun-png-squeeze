// Squeeze screenshots into the smallest PNG (png-squeeze-01-run-20261127).
//
// One program, run as `node main.ts`, reads 8 screenshots from /input/<id>/image.png
// (1280x720 RGBA, stored PNG) and writes a lossless PNG of each to
// /output/<id>/image.png, as small as it can.
//
// How it squeezes:
//   - Colour reduction: a palette (type 3) when the picture holds at most 256
//     colours, grey (type 0) or grey+alpha (type 4) when every pixel is grey,
//     RGB (type 2) when every pixel is opaque, a tRNS key when exactly one
//     fully transparent value is used, RGBA (type 6) only when nothing else
//     holds the picture exactly.
//   - Filter search: for each form it tries the four fixed filters, a
//     per-row minimum-sum choice, a per-row fewest-pairs choice and a
//     per-row brute-force choice (each filter weighed by a real deflate of
//     the row against the 32 KiB before it), and keeps the smallest.
//   - Deflate: the winner is written with zlib at level 9.
// Everything is deterministic: no clock, no randomness, no environment input,
// so two runs write the same bytes.
//
// Outside the grader, MAKEFUN_INPUT_DIR and MAKEFUN_OUTPUT_DIR stand in for
// /input and /output.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the one PNG uses).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG writing: signature, chunks, IHDR, and the chunk assembler.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG reading: a small decoder for bit depth 8, colour types 0, 2, 3, 4, 6,
// no interlace. It returns the pixels as RGBA bytes.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('not a PNG');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let bitDepth = -1;
  let palette = null;
  let trns = null;
  const idat = [];
  let seenIhdr = false;
  let seenIend = false;
  while (at + 8 <= bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported PNG compression, filter or interlace');
      seenIhdr = true;
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    }
    at += 12 + len;
  }
  if (!seenIhdr || !seenIend) throw new Error('PNG missing IHDR or IEND');
  if (bitDepth !== 8) throw new Error('only bit depth 8 is read');
  const channels = CHANNELS[colourType];
  if (channels === undefined) throw new Error('unsupported colour type ' + colourType);
  const total = idat.reduce((n, d) => n + d.length, 0);
  const zipped = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    zipped.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(zipped);
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  const bpp = channels;
  for (let y = 0; y < height; y++) {
    const rowAt = y * (stride + 1);
    const filter = raw[rowAt];
    const row = raw.subarray(rowAt + 1, rowAt + 1 + stride);
    const prev = y === 0 ? null : raw.subarray((y - 1) * (stride + 1) + 1, (y - 1) * (stride + 1) + 1 + stride);
    const out = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? row[x - bpp] : 0;
      const up = prev ? prev[x] : 0;
      const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + left) & 0xff;
      else if (filter === 2) v = (v + up) & 0xff;
      else if (filter === 3) v = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paethPredictor(left, up, upLeft)) & 0xff;
      row[x] = v;
    }
    // Expand the unfiltered row samples into RGBA.
    for (let px = 0; px < width; px++) {
      const s = px * channels;
      const d = px * 4;
      if (colourType === 0) {
        out[d] = out[d + 1] = out[d + 2] = row[s];
        out[d + 3] = trns ? (row[s] === trns[1] ? 0 : 255) : 255;
      } else if (colourType === 2) {
        out[d] = row[s];
        out[d + 1] = row[s + 1];
        out[d + 2] = row[s + 2];
        out[d + 3] = trns && row[s] === trns[1] && row[s + 1] === trns[3] && row[s + 2] === trns[5] ? 0 : 255;
      } else if (colourType === 3) {
        const idx = row[s] * 3;
        out[d] = palette[idx];
        out[d + 1] = palette[idx + 1];
        out[d + 2] = palette[idx + 2];
        out[d + 3] = trns && row[s] < trns.length ? trns[row[s]] : 255;
      } else if (colourType === 4) {
        out[d] = out[d + 1] = out[d + 2] = row[s];
        out[d + 3] = row[s + 1];
      } else {
        out[d] = row[s];
        out[d + 1] = row[s + 1];
        out[d + 2] = row[s + 2];
        out[d + 3] = row[s + 3];
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: opacity, greyness, and the distinct colours (at most 256).
// A colour key packs r, g, b, a from the bytes, so it reads back the same on
// any platform.
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!tooMany) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) tooMany = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  return { opaque, grey, colours: tooMany ? null : counts };
}

// ---------------------------------------------------------------------------
// The one fully transparent value the picture may key by tRNS: every pixel
// opaque or that exact value at alpha 0, and no opaque pixel of that value.
// ---------------------------------------------------------------------------

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Samples in a colour type, and the palette forms.
// ---------------------------------------------------------------------------

function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteForm(rgba, counts, order) {
  const luminance = (key) => 299 * ((key >>> 24) & 0xff) + 587 * ((key >>> 16) & 0xff) + 114 * ((key >>> 8) & 0xff);
  const entries = [...counts.entries()].map(([key, count]) => ({ key, count }));
  entries.sort((x, y) => {
    const ta = (x.key & 0xff) === 255 ? 1 : 0;
    const tb = (y.key & 0xff) === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && (x.key & 0xff) !== (y.key & 0xff)) return (x.key & 0xff) - (y.key & 0xff);
    if (order === 'luminance') return luminance(x.key) - luminance(y.key) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = (c.key >>> 24) & 0xff;
    plte[i * 3 + 1] = (c.key >>> 16) & 0xff;
    plte[i * 3 + 2] = (c.key >>> 8) & 0xff;
    if ((c.key & 0xff) !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.key & 0xff);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// The five PNG filters, the minimum-sum and fewest-pairs heuristics, and the
// per-row brute force that weighs each filter by a real deflate of the row
// against the 32 KiB written before it.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let p = 0;
    if (type === 1) p = left;
    else if (type === 2) p = up;
    else if (type === 3) p = (left + up) >> 1;
    else p = paethPredictor(left, up, upLeft);
    out[x] = cur[x] - p;
  }
}

function signedSum(row) {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;

function pairsOf(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1));
      else {
        const opts = { level: BRUTE_LEVEL, memLevel: 9 };
        if (before.length > 0) opts.dictionary = before;
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screening: every form the picture can take, each filter choice weighed by
// one zlib run at level 6; the smallest total (zlib stream plus PLTE/tRNS
// chunks) wins, and the winner is re-written at level 9.
// ---------------------------------------------------------------------------

const SCREEN = { level: 6, memLevel: 8 };
const FINAL = { level: 9, memLevel: 8 };

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let colourType;
  let trns = null;
  if (grey) {
    colourType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  forms.push({
    colourType,
    bpp,
    samples: samplesOf(rgba, colourType),
    plte: null,
    trns,
    filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function squeeze(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, data, bytes };
      }
    }
  }
  const finalZlib = deflateSync(best.data, FINAL);
  const out = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) out.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) out.push(['tRNS', best.form.trns]);
  out.push(['IDAT', new Uint8Array(finalZlib)]);
  out.push(['IEND', new Uint8Array(0)]);
  return pngOf(out);
}

// ---------------------------------------------------------------------------
// Main: answer every instance under the input directory.
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
