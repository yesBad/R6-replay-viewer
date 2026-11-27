/**
 * Minimal BCn encoders (bounding-box endpoints + nearest index) for synthetic test textures:
 * BC1 (opaque / 1-bit alpha), BC3, BC4, BC5 and BC7 mode 6. Quality is irrelevant; validity is what
 * the stress scene and the decoder round-trip tests need. Input is RGBA8, row-major.
 */
import type { BcFormat } from '../map/bcDecode';

function to565(r: number, g: number, b: number): number {
  return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
}
function from565(c: number): [number, number, number] {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
}

/** 16 texels (RGBA) of the block at (bx, by), edge texels replicated. */
function block(src: Uint8Array, w: number, h: number, bx: number, by: number, out: Uint8Array): void {
  for (let py = 0; py < 4; py++) {
    for (let px = 0; px < 4; px++) {
      const x = Math.min(w - 1, bx * 4 + px);
      const y = Math.min(h - 1, by * 4 + py);
      const s = (y * w + x) * 4;
      const o = (py * 4 + px) * 4;
      out[o] = src[s];
      out[o + 1] = src[s + 1];
      out[o + 2] = src[s + 2];
      out[o + 3] = src[s + 3];
    }
  }
}

function colourBlock(px: Uint8Array, out: Uint8Array, at: number, allowAlpha: boolean): void {
  const lo = [255, 255, 255];
  const hi = [0, 0, 0];
  let transparent = false;
  for (let i = 0; i < 16; i++) {
    if (allowAlpha && px[i * 4 + 3] < 128) {
      transparent = true;
      continue;
    }
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], px[i * 4 + k]);
      hi[k] = Math.max(hi[k], px[i * 4 + k]);
    }
  }
  if (lo[0] > hi[0]) {
    lo.fill(0);
    hi.fill(0);
  }
  let c0 = to565(hi[0], hi[1], hi[2]);
  let c1 = to565(lo[0], lo[1], lo[2]);
  if (transparent) {
    if (c0 > c1) [c0, c1] = [c1, c0]; // 3-colour mode: c0 <= c1
  } else if (c0 === c1) {
    c1 = c0 > 0 ? c0 - 1 : 0;
    if (c0 === 0) c0 = 1;
  } else if (c0 < c1) [c0, c1] = [c1, c0];
  const e0 = from565(c0);
  const e1 = from565(c1);
  const pal: number[][] =
    c0 > c1
      ? [e0, e1, e0.map((v, k) => (2 * v + e1[k]) / 3), e0.map((v, k) => (v + 2 * e1[k]) / 3)]
      : [e0, e1, e0.map((v, k) => (v + e1[k]) / 2)];
  let bits = 0;
  for (let i = 0; i < 16; i++) {
    let best = 0;
    if (transparent && px[i * 4 + 3] < 128) best = 3;
    else {
      let bd = Infinity;
      for (let p = 0; p < pal.length; p++) {
        const d =
          (pal[p][0] - px[i * 4]) ** 2 + (pal[p][1] - px[i * 4 + 1]) ** 2 + (pal[p][2] - px[i * 4 + 2]) ** 2;
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
    }
    bits |= best << (2 * i);
  }
  out[at] = c0 & 255;
  out[at + 1] = c0 >> 8;
  out[at + 2] = c1 & 255;
  out[at + 3] = c1 >> 8;
  out[at + 4] = bits & 255;
  out[at + 5] = (bits >>> 8) & 255;
  out[at + 6] = (bits >>> 16) & 255;
  out[at + 7] = (bits >>> 24) & 255;
}

function scalarBlock(px: Uint8Array, ch: number, out: Uint8Array, at: number): void {
  let lo = 255;
  let hi = 0;
  for (let i = 0; i < 16; i++) {
    lo = Math.min(lo, px[i * 4 + ch]);
    hi = Math.max(hi, px[i * 4 + ch]);
  }
  if (hi === lo) {
    if (hi < 255) hi++;
    else lo--;
  }
  const pal = [hi, lo];
  for (let i = 1; i < 7; i++) pal.push(((7 - i) * hi + i * lo) / 7);
  out[at] = hi;
  out[at + 1] = lo;
  let acc = 0n;
  for (let i = 0; i < 16; i++) {
    const v = px[i * 4 + ch];
    let best = 0;
    let bd = Infinity;
    for (let p = 0; p < 8; p++) {
      const d = Math.abs(pal[p] - v);
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    acc |= BigInt(best) << BigInt(3 * i);
  }
  for (let k = 0; k < 6; k++) out[at + 2 + k] = Number((acc >> BigInt(8 * k)) & 255n);
}

const BC7_W4 = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64];

/** BC7 mode 6 (single subset, RGBA 7+p bits, 4-bit indices). */
function bc7Block(px: Uint8Array, out: Uint8Array, at: number): void {
  const lo = [255, 255, 255, 255];
  const hi = [0, 0, 0, 0];
  for (let i = 0; i < 16; i++)
    for (let k = 0; k < 4; k++) {
      lo[k] = Math.min(lo[k], px[i * 4 + k]);
      hi[k] = Math.max(hi[k], px[i * 4 + k]);
    }
  let e0 = lo.map((v) => v >> 1); // 7-bit, p-bit 0
  let e1 = hi.map((v) => Math.min(127, (v + 1) >> 1)); // p-bit 1 → (c << 1) | 1
  const ep = (e: number[], p: number) => e.map((c) => (c << 1) | p);
  let p0 = 0;
  let p1 = 1;
  const pick = () => {
    const a = ep(e0, p0);
    const b = ep(e1, p1);
    const idx: number[] = [];
    for (let i = 0; i < 16; i++) {
      let best = 0;
      let bd = Infinity;
      for (let j = 0; j < 16; j++) {
        const w = BC7_W4[j];
        let d = 0;
        for (let k = 0; k < 4; k++) {
          const v = ((64 - w) * a[k] + w * b[k] + 32) >> 6;
          d += (v - px[i * 4 + k]) ** 2;
        }
        if (d < bd) {
          bd = d;
          best = j;
        }
      }
      idx.push(best);
    }
    return idx;
  };
  let idx = pick();
  if (idx[0] >= 8) {
    // anchor index MSB must be 0: swap endpoints and invert indices
    [e0, e1] = [e1, e0];
    [p0, p1] = [p1, p0];
    idx = idx.map((i) => 15 - i);
  }
  let acc = 1n << 6n; // mode 6
  let bit = 7n;
  const put = (v: number, n: number) => {
    acc |= BigInt(v & ((1 << n) - 1)) << bit;
    bit += BigInt(n);
  };
  for (let k = 0; k < 4; k++) {
    put(e0[k], 7);
    put(e1[k], 7);
  }
  put(p0, 1);
  put(p1, 1);
  put(idx[0], 3);
  for (let i = 1; i < 16; i++) put(idx[i], 4);
  for (let k = 0; k < 16; k++) out[at + k] = Number((acc >> BigInt(8 * k)) & 255n);
}

export function encodeBc(
  format: BcFormat,
  rgba: Uint8Array,
  w: number,
  h: number,
  alpha = false,
): Uint8Array {
  const bw = Math.max(1, Math.ceil(w / 4));
  const bh = Math.max(1, Math.ceil(h / 4));
  const bb = format === 'bc1' || format === 'bc4' ? 8 : 16;
  const out = new Uint8Array(bw * bh * bb);
  const px = new Uint8Array(64);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      block(rgba, w, h, bx, by, px);
      const at = (by * bw + bx) * bb;
      if (format === 'bc1') colourBlock(px, out, at, alpha);
      else if (format === 'bc3') {
        scalarBlock(px, 3, out, at);
        colourBlock(px, out, at + 8, false);
      } else if (format === 'bc4') scalarBlock(px, 0, out, at);
      else if (format === 'bc5') {
        scalarBlock(px, 0, out, at);
        scalarBlock(px, 1, out, at + 8);
      } else bc7Block(px, out, at);
    }
  }
  return out;
}

/** 2×2 box-filter mip chain of an RGBA8 image down to 1×1 (level 0 first). */
export function mipChain(
  rgba: Uint8Array,
  w: number,
  h: number,
): { data: Uint8Array; w: number; h: number }[] {
  const out = [{ data: rgba, w, h }];
  let cur = rgba;
  let cw = w;
  let ch = h;
  while (cw > 1 || ch > 1) {
    const nw = Math.max(1, cw >> 1);
    const nh = Math.max(1, ch >> 1);
    const next = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++)
      for (let x = 0; x < nw; x++)
        for (let k = 0; k < 4; k++) {
          let s = 0;
          for (let dy = 0; dy < 2; dy++)
            for (let dx = 0; dx < 2; dx++) {
              const sx = Math.min(cw - 1, x * 2 + dx);
              const sy = Math.min(ch - 1, y * 2 + dy);
              s += cur[(sy * cw + sx) * 4 + k];
            }
          next[(y * nw + x) * 4 + k] = (s + 2) >> 2;
        }
    out.push({ data: next, w: nw, h: nh });
    cur = next;
    cw = nw;
    ch = nh;
  }
  return out;
}
