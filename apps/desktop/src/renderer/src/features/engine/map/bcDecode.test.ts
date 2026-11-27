import { mulberry32 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { encodeBc } from '../testing/bcEncode';
import { bcLevelBytes, decodeBcLevel, decodeBcSoftware, loadWasmDecoder, resetWasmDecoder } from './bcDecode';

function image(w: number, h: number, seed = 1, alpha = false): Uint8Array {
  const rnd = mulberry32(seed);
  const px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      // smooth gradients + noise: representable by block endpoints
      px[o] = (x * 255) / Math.max(1, w - 1);
      px[o + 1] = (y * 255) / Math.max(1, h - 1);
      px[o + 2] = 128 + rnd() * 20;
      px[o + 3] = alpha ? (((x >> 2) + (y >> 2)) % 2 ? 255 : 0) : 255;
    }
  return px;
}

function maxDiff(a: Uint8Array, b: Uint8Array, channels: number[]): number {
  let m = 0;
  for (let i = 0; i < a.length; i += 4)
    for (const c of channels) m = Math.max(m, Math.abs(a[i + c] - b[i + c]));
  return m;
}

describe('BCn software decoders', () => {
  it('sizes levels by 4×4 blocks', () => {
    expect(bcLevelBytes('bc1', 64, 64)).toBe(16 * 16 * 8);
    expect(bcLevelBytes('bc5', 2, 1)).toBe(16);
    expect(bcLevelBytes('bc7', 6, 6)).toBe(4 * 16);
  });

  it('round-trips BC1 / BC3 / BC4 / BC5 within block-compression error', () => {
    const w = 16;
    const h = 8;
    const src = image(w, h);
    for (const [fmt, ch, tol] of [
      ['bc1', [0, 1, 2], 56],
      ['bc3', [0, 1, 2, 3], 56],
      ['bc4', [0], 24],
      ['bc5', [0, 1], 24],
    ] as const) {
      const enc = encodeBc(fmt, src, w, h);
      expect(enc.length).toBe(bcLevelBytes(fmt, w, h));
      const dec = decodeBcSoftware(fmt, enc, w, h);
      expect(dec, fmt).not.toBeNull();
      expect(maxDiff(src, dec as Uint8Array, [...ch]), fmt).toBeLessThanOrEqual(tol);
    }
  });

  it('BC1 1-bit alpha: transparent texels decode to alpha 0', () => {
    const src = image(8, 8, 2, true);
    const dec = decodeBcSoftware('bc1', encodeBc('bc1', src, 8, 8, true), 8, 8) as Uint8Array;
    for (let i = 0; i < 64; i++) expect(dec[i * 4 + 3]).toBe(src[i * 4 + 3] < 128 ? 0 : 255);
  });

  it('matches the GPU channel layout (BC4 → r001, BC5 → rg01)', () => {
    const src = image(4, 4);
    const d4 = decodeBcSoftware('bc4', encodeBc('bc4', src, 4, 4), 4, 4) as Uint8Array;
    const d5 = decodeBcSoftware('bc5', encodeBc('bc5', src, 4, 4), 4, 4) as Uint8Array;
    for (let i = 0; i < 16; i++) {
      expect([d4[i * 4 + 1], d4[i * 4 + 2], d4[i * 4 + 3]]).toEqual([0, 0, 255]);
      expect([d5[i * 4 + 2], d5[i * 4 + 3]]).toEqual([0, 255]);
    }
  });

  it('handles non-multiple-of-4 sizes and rejects short payloads', () => {
    const src = image(6, 3);
    const enc = encodeBc('bc1', src, 6, 3);
    expect(decodeBcSoftware('bc1', enc, 6, 3)?.length).toBe(6 * 3 * 4);
    expect(decodeBcSoftware('bc1', enc.subarray(0, 4), 6, 3)).toBeNull();
    expect(decodeBcSoftware('bc7', new Uint8Array(16), 4, 4)).toBeNull();
  });
});

describe('texture2ddecoder.js fallback', () => {
  it('agrees with the TS decoders and decodes BC7 mode 6', async () => {
    resetWasmDecoder();
    const dec = await loadWasmDecoder();
    if (!dec) {
      // the WASM module may not load in every environment; the TS path must still work
      const lvl = await decodeBcLevel('bc1', encodeBc('bc1', image(4, 4), 4, 4), 4, 4);
      expect(lvl?.via).toBe('ts');
      return;
    }
    const w = 16;
    const h = 16;
    const src = image(w, h, 3);
    for (const fmt of ['bc1', 'bc3', 'bc4', 'bc5'] as const) {
      const enc = encodeBc(fmt, src, w, h);
      const viaWasm = await decodeBcLevel(fmt, enc, w, h);
      const viaTs = decodeBcSoftware(fmt, enc, w, h) as Uint8Array;
      expect(viaWasm?.via).toBe('wasm');
      const ch = fmt === 'bc4' ? [0] : fmt === 'bc5' ? [0, 1] : fmt === 'bc3' ? [0, 1, 2, 3] : [0, 1, 2];
      expect(maxDiff(viaWasm?.data as Uint8Array, viaTs, ch), fmt).toBeLessThanOrEqual(2);
    }
    const bc7 = await decodeBcLevel('bc7', encodeBc('bc7', src, w, h), w, h);
    expect(bc7?.via).toBe('wasm');
    expect(maxDiff(src, bc7?.data as Uint8Array, [0, 1, 2, 3])).toBeLessThanOrEqual(32);
  });

  it('falls back to TS when WASM is disabled', async () => {
    resetWasmDecoder(true);
    const lvl = await decodeBcLevel('bc5', encodeBc('bc5', image(8, 8), 8, 8), 8, 8);
    expect(lvl?.via).toBe('ts');
    expect(await decodeBcLevel('bc7', new Uint8Array(16), 4, 4)).toBeNull();
    resetWasmDecoder();
  });
});
