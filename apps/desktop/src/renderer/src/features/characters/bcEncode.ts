/**
 * Memory unit: BC1 / BC3 encoder for character colour textures (written for this project from the public
 * D3D block-compression spec). The forge stores character maps as PNG; uploaded as RGBA8 with mips they
 * take 5.3 bytes per texel of VRAM. BC1 takes 0.67 (BC3, for maps with alpha, 1.33), as the game's own
 * colour maps do.
 *
 * Per 4×4 block: endpoints on the colours' principal axis (power iteration on the covariance), one
 * least-squares refit of the endpoints to the chosen indices, 4-colour mode (c0 > c1) always. BC3 alpha:
 * 8-value mode between the block's min and max. Mips are box filtered, in linear light for sRGB maps.
 */

export interface BcLevel {
  data: Uint8Array;
  width: number;
  height: number;
}

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
const LIN_TO_SRGB = new Uint8Array(4096);
for (let i = 0; i < 4096; i++) {
  const l = i / 4095;
  const s = l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055;
  LIN_TO_SRGB[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
}

/** Half-size level (box filter; odd edges clamp). `srgb` filters RGB in linear light. */
export function downsample(src: Uint8Array, w: number, h: number, srgb: boolean): BcLevel {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const out = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const y0 = Math.min(h - 1, y * 2);
    const y1 = Math.min(h - 1, y * 2 + 1);
    for (let x = 0; x < nw; x++) {
      const x0 = Math.min(w - 1, x * 2);
      const x1 = Math.min(w - 1, x * 2 + 1);
      const a = (y0 * w + x0) * 4;
      const b = (y0 * w + x1) * 4;
      const c = (y1 * w + x0) * 4;
      const d = (y1 * w + x1) * 4;
      const o = (y * nw + x) * 4;
      for (let k = 0; k < 3; k++) {
        if (srgb) {
          const l =
            (SRGB_TO_LIN[src[a + k]] +
              SRGB_TO_LIN[src[b + k]] +
              SRGB_TO_LIN[src[c + k]] +
              SRGB_TO_LIN[src[d + k]]) /
            4;
          out[o + k] = LIN_TO_SRGB[Math.round(l * 4095)];
        } else out[o + k] = (src[a + k] + src[b + k] + src[c + k] + src[d + k] + 2) >> 2;
      }
      out[o + 3] = (src[a + 3] + src[b + 3] + src[c + 3] + src[d + 3] + 2) >> 2;
    }
  }
  return { data: out, width: nw, height: nh };
}

const BR = new Float32Array(16);
const BG = new Float32Array(16);
const BB = new Float32Array(16);
const BA = new Uint8Array(16);
const IDX = new Uint8Array(16);
const BEST = new Uint8Array(16);
/** Endpoints (r0 g0 b0 r1 g1 b1) in 0..255. */
const EP = new Float32Array(6);
/** Decoded palette endpoints of the current 565 pair. */
const PE = new Float32Array(6);
/** Projection step q = round(3·s) (s = 0 at c1, 1 at c0) → BC1 index. */
const Q_TO_IDX = [1, 3, 2, 0];
/** Weight of c0 for BC1 indices 0..3. */
const W0 = [1, 0, 2 / 3, 1 / 3];

function q565(r: number, g: number, b: number): number {
  const rr = Math.min(31, Math.max(0, (r * 31) / 255 + 0.5) | 0);
  const gg = Math.min(63, Math.max(0, (g * 63) / 255 + 0.5) | 0);
  const bb = Math.min(31, Math.max(0, (b * 31) / 255 + 0.5) | 0);
  return (rr << 11) | (gg << 5) | bb;
}

function unpack565(c: number, o: number): void {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  PE[o] = (r << 3) | (r >> 2);
  PE[o + 1] = (g << 2) | (g >> 4);
  PE[o + 2] = (b << 3) | (b >> 2);
}

/** Indices for the pair (c0 > c1) by projection onto c1→c0; returns the squared error. */
function assign(c0: number, c1: number): number {
  unpack565(c0, 0);
  unpack565(c1, 3);
  const dr = PE[0] - PE[3];
  const dg = PE[1] - PE[4];
  const db = PE[2] - PE[5];
  const dd = dr * dr + dg * dg + db * db;
  let err = 0;
  for (let i = 0; i < 16; i++) {
    const s = dd > 0 ? ((BR[i] - PE[3]) * dr + (BG[i] - PE[4]) * dg + (BB[i] - PE[5]) * db) / dd : 0;
    const q = s <= 1 / 6 ? 0 : s >= 5 / 6 ? 3 : s < 0.5 ? 1 : 2;
    const k = Q_TO_IDX[q];
    IDX[i] = k;
    const w = W0[k];
    const er = BR[i] - (PE[3] + dr * w);
    const eg = BG[i] - (PE[4] + dg * w);
    const eb = BB[i] - (PE[5] + db * w);
    err += er * er + eg * eg + eb * eb;
  }
  return err;
}

/** Principal-axis endpoints of the block colours into EP; false when the block is one colour. */
function axisEndpoints(): boolean {
  let mr = 0;
  let mg = 0;
  let mb = 0;
  let lr = 255;
  let lg = 255;
  let lb = 255;
  let hr = 0;
  let hg = 0;
  let hb = 0;
  for (let i = 0; i < 16; i++) {
    const r = BR[i];
    const g = BG[i];
    const b = BB[i];
    mr += r;
    mg += g;
    mb += b;
    if (r < lr) lr = r;
    if (r > hr) hr = r;
    if (g < lg) lg = g;
    if (g > hg) hg = g;
    if (b < lb) lb = b;
    if (b > hb) hb = b;
  }
  mr /= 16;
  mg /= 16;
  mb /= 16;
  if (hr === lr && hg === lg && hb === lb) {
    EP[0] = EP[3] = mr;
    EP[1] = EP[4] = mg;
    EP[2] = EP[5] = mb;
    return false;
  }
  let crr = 0;
  let crg = 0;
  let crb = 0;
  let cgg = 0;
  let cgb = 0;
  let cbb = 0;
  for (let i = 0; i < 16; i++) {
    const r = BR[i] - mr;
    const g = BG[i] - mg;
    const b = BB[i] - mb;
    crr += r * r;
    crg += r * g;
    crb += r * b;
    cgg += g * g;
    cgb += g * b;
    cbb += b * b;
  }
  let vr = hr - lr;
  let vg = hg - lg;
  let vb = hb - lb;
  for (let it = 0; it < 4; it++) {
    const r = crr * vr + crg * vg + crb * vb;
    const g = crg * vr + cgg * vg + cgb * vb;
    const b = crb * vr + cgb * vg + cbb * vb;
    const n = Math.max(Math.abs(r), Math.abs(g), Math.abs(b));
    if (n < 1e-9) break;
    vr = r / n;
    vg = g / n;
    vb = b / n;
  }
  const len = Math.sqrt(vr * vr + vg * vg + vb * vb) || 1;
  vr /= len;
  vg /= len;
  vb /= len;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 16; i++) {
    const t = (BR[i] - mr) * vr + (BG[i] - mg) * vg + (BB[i] - mb) * vb;
    if (t < lo) lo = t;
    if (t > hi) hi = t;
  }
  EP[0] = mr + vr * hi;
  EP[1] = mg + vg * hi;
  EP[2] = mb + vb * hi;
  EP[3] = mr + vr * lo;
  EP[4] = mg + vg * lo;
  EP[5] = mb + vb * lo;
  return true;
}

/** Least-squares endpoints for the current IDX into EP; false when the indices do not span both. */
function refit(): boolean {
  let aa = 0;
  let bb = 0;
  let ab = 0;
  let ar = 0;
  let ag = 0;
  let ab2 = 0;
  let br = 0;
  let bg = 0;
  let bb2 = 0;
  for (let i = 0; i < 16; i++) {
    const a = W0[IDX[i]];
    const b = 1 - a;
    aa += a * a;
    bb += b * b;
    ab += a * b;
    ar += a * BR[i];
    ag += a * BG[i];
    ab2 += a * BB[i];
    br += b * BR[i];
    bg += b * BG[i];
    bb2 += b * BB[i];
  }
  const det = aa * bb - ab * ab;
  if (Math.abs(det) < 1e-6) return false;
  const f = 1 / det;
  EP[0] = (ar * bb - br * ab) * f;
  EP[1] = (ag * bb - bg * ab) * f;
  EP[2] = (ab2 * bb - bb2 * ab) * f;
  EP[3] = (br * aa - ar * ab) * f;
  EP[4] = (bg * aa - ag * ab) * f;
  EP[5] = (bb2 * aa - ab2 * ab) * f;
  return true;
}

function writeColour(out: Uint8Array, o: number, c0: number, c1: number, idx: Uint8Array | null): void {
  out[o] = c0 & 255;
  out[o + 1] = c0 >> 8;
  out[o + 2] = c1 & 255;
  out[o + 3] = c1 >> 8;
  let bits = 0;
  if (idx) for (let i = 15; i >= 0; i--) bits = (bits << 2) | idx[i];
  out[o + 4] = bits & 255;
  out[o + 5] = (bits >>> 8) & 255;
  out[o + 6] = (bits >>> 16) & 255;
  out[o + 7] = (bits >>> 24) & 255;
}

/** Write the 8-byte colour block for BR/BG/BB at out[o]. */
function colourBlock(out: Uint8Array, o: number): void {
  const varied = axisEndpoints();
  let c0 = q565(EP[0], EP[1], EP[2]);
  let c1 = q565(EP[3], EP[4], EP[5]);
  if (!varied || c0 === c1) {
    // one colour after quantisation: c0 = c1 and every index 0 decodes to it in either mode
    writeColour(out, o, c0, c0, null);
    return;
  }
  if (c0 < c1) [c0, c1] = [c1, c0];
  let bestErr = assign(c0, c1);
  BEST.set(IDX);
  let b0 = c0;
  let b1 = c1;
  if (refit()) {
    let r0 = q565(EP[0], EP[1], EP[2]);
    let r1 = q565(EP[3], EP[4], EP[5]);
    if (r0 !== r1) {
      if (r0 < r1) [r0, r1] = [r1, r0];
      const err = assign(r0, r1);
      if (err < bestErr) {
        bestErr = err;
        BEST.set(IDX);
        b0 = r0;
        b1 = r1;
      }
    }
  }
  writeColour(out, o, b0, b1, BEST);
}

/** Write the 8-byte BC3 alpha block for BA at out[o] (8-value mode). */
function alphaBlock(out: Uint8Array, o: number): void {
  let lo = 255;
  let hi = 0;
  for (let i = 0; i < 16; i++) {
    if (BA[i] < lo) lo = BA[i];
    if (BA[i] > hi) hi = BA[i];
  }
  out[o] = hi;
  out[o + 1] = lo;
  // palette: code 0 = hi, 1 = lo, 2..7 = ((7−k)·hi + k·lo)/7 for k = 1..6
  let bitsLo = 0;
  let bitsHi = 0;
  for (let i = 0; i < 16; i++) {
    let code = 0;
    if (hi > lo) {
      const t = Math.round(((hi - BA[i]) / (hi - lo)) * 7); // 0 = hi … 7 = lo
      code = t === 0 ? 0 : t === 7 ? 1 : t + 1;
    }
    if (i < 8) bitsLo |= code << (i * 3);
    else bitsHi |= code << ((i - 8) * 3);
  }
  out[o + 2] = bitsLo & 255;
  out[o + 3] = (bitsLo >> 8) & 255;
  out[o + 4] = (bitsLo >> 16) & 255;
  out[o + 5] = bitsHi & 255;
  out[o + 6] = (bitsHi >> 8) & 255;
  out[o + 7] = (bitsHi >> 16) & 255;
}

/** Encode one RGBA8 level (any size; partial blocks clamp to the edge). */
export function encodeLevel(rgba: Uint8Array, w: number, h: number, alpha: boolean): Uint8Array {
  const bw = Math.max(1, Math.ceil(w / 4));
  const bh = Math.max(1, Math.ceil(h / 4));
  const bsize = alpha ? 16 : 8;
  const out = new Uint8Array(bw * bh * bsize);
  for (let by = 0; by < bh; by++)
    for (let bx = 0; bx < bw; bx++) {
      for (let i = 0; i < 16; i++) {
        const x = Math.min(w - 1, bx * 4 + (i & 3));
        const y = Math.min(h - 1, by * 4 + (i >> 2));
        const s = (y * w + x) * 4;
        BR[i] = rgba[s];
        BG[i] = rgba[s + 1];
        BB[i] = rgba[s + 2];
        BA[i] = rgba[s + 3];
      }
      const o = (by * bw + bx) * bsize;
      if (alpha) {
        alphaBlock(out, o);
        colourBlock(out, o + 8);
      } else colourBlock(out, o);
    }
  return out;
}

/** True when any texel's alpha is below 255. */
export function hasAlpha(rgba: Uint8Array): boolean {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
}

/**
 * Full BC mip chain of an RGBA8 image, skipping levels longer than `maxEdge` (0 = keep all). Format: BC3
 * when the image has alpha, else BC1.
 */
export function encodeMipChain(
  rgba: Uint8Array,
  width: number,
  height: number,
  o: { srgb: boolean; maxEdge?: number },
): { format: 'bc1' | 'bc3'; levels: BcLevel[] } {
  const alpha = hasAlpha(rgba);
  const levels: BcLevel[] = [];
  let cur: BcLevel = { data: rgba, width, height };
  for (;;) {
    if (!o.maxEdge || Math.max(cur.width, cur.height) <= o.maxEdge)
      levels.push({
        data: encodeLevel(cur.data, cur.width, cur.height, alpha),
        width: cur.width,
        height: cur.height,
      });
    if (cur.width === 1 && cur.height === 1) break;
    cur = downsample(cur.data, cur.width, cur.height, o.srgb);
  }
  return { format: alpha ? 'bc3' : 'bc1', levels };
}
