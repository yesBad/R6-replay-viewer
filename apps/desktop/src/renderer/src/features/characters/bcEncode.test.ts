import { describe, expect, it } from 'vitest';
import { decodeBcSoftware } from '../engine/map/bcDecode';
import { downsample, encodeLevel, encodeMipChain, hasAlpha } from './bcEncode';

/** Smooth colour field with some texture (what a character albedo looks like at block scale). */
function image(w: number, h: number, alpha = false): Uint8Array {
  const d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      d[i] = 60 + ((x * 3) % 140);
      d[i + 1] = 40 + ((y * 2 + x) % 120);
      d[i + 2] = 30 + (((x ^ y) * 5) % 90);
      d[i + 3] = alpha ? (x < w / 2 ? 0 : 255) : 255;
    }
  return d;
}

function psnr(a: Uint8Array, b: Uint8Array, channels = 3): number {
  let se = 0;
  let n = 0;
  for (let i = 0; i < a.length; i += 4)
    for (let c = 0; c < channels; c++) {
      se += (a[i + c] - b[i + c]) ** 2;
      n++;
    }
  return 10 * Math.log10((255 * 255) / (se / n));
}

describe('bcEncode', () => {
  it('BC1 round-trips a colour image through the reference decoder at high PSNR', () => {
    const src = image(64, 64);
    const bc = encodeLevel(src, 64, 64, false);
    expect(bc.length).toBe(16 * 16 * 8);
    const back = decodeBcSoftware('bc1', bc, 64, 64);
    expect(back).not.toBeNull();
    expect(psnr(src, back as Uint8Array)).toBeGreaterThan(30);
  });

  it('encodes solid blocks exactly', () => {
    const src = new Uint8Array(16 * 4);
    for (let i = 0; i < 16; i++) src.set([200, 100, 50, 255], i * 4);
    const back = decodeBcSoftware('bc1', encodeLevel(src, 4, 4, false), 4, 4) as Uint8Array;
    // 565 quantisation only
    expect(Math.abs(back[0] - 200)).toBeLessThanOrEqual(4);
    expect(Math.abs(back[1] - 100)).toBeLessThanOrEqual(2);
    expect(Math.abs(back[2] - 50)).toBeLessThanOrEqual(4);
  });

  it('BC3 keeps a cut-out alpha exactly', () => {
    const src = image(16, 16, true);
    expect(hasAlpha(src)).toBe(true);
    const back = decodeBcSoftware('bc3', encodeLevel(src, 16, 16, true), 16, 16) as Uint8Array;
    for (let i = 3; i < src.length; i += 4) expect(back[i]).toBe(src[i]);
    // colour where the texel is opaque
    let se = 0;
    let n = 0;
    for (let i = 0; i < src.length; i += 4)
      if (src[i + 3] === 255)
        for (let c = 0; c < 3; c++) {
          se += (src[i + c] - back[i + c]) ** 2;
          n++;
        }
    expect(10 * Math.log10((255 * 255) / (se / n))).toBeGreaterThan(28);
  });

  it('builds the mip chain down to 1×1 and skips levels over the cap', () => {
    const src = image(64, 32);
    const all = encodeMipChain(src, 64, 32, { srgb: true });
    expect(all.format).toBe('bc1');
    expect(all.levels.map((l) => `${l.width}x${l.height}`)).toEqual([
      '64x32',
      '32x16',
      '16x8',
      '8x4',
      '4x2',
      '2x1',
      '1x1',
    ]);
    expect(all.levels[3].data.length).toBe(2 * 1 * 8);
    const capped = encodeMipChain(src, 64, 32, { srgb: true, maxEdge: 16 });
    expect(capped.levels[0].width).toBe(16);
  });

  it('filters sRGB mips in linear light', () => {
    // black / white checker: linear mean 0.5 → sRGB 188, not 128
    const src = new Uint8Array(2 * 2 * 4);
    src.set([0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255]);
    expect(downsample(src, 2, 2, true).data[0]).toBe(188);
    expect(downsample(src, 2, 2, false).data[0]).toBe(128);
  });
});
