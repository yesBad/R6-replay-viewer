import { describe, expect, it } from 'vitest';
import { MIP_SKIP_MIN, mapMipSkip, skipTopMips } from './textureBudget';

const chain = (top: number, h = top) => {
  const mips: { width: number; height: number; offset: number }[] = [];
  let w = top;
  let hh = h;
  let off = 0;
  for (;;) {
    mips.push({ width: w, height: hh, offset: off });
    off += w * hh;
    if (w === 1 && hh === 1) break;
    w = Math.max(1, w >> 1);
    hh = Math.max(1, hh >> 1);
  }
  return { id: 1, width: top, height: h, mips };
};

describe('skipTopMips', () => {
  it('drops the top level of a large texture (a quarter of the memory)', () => {
    const t = chain(512);
    const s = skipTopMips(t, 1);
    expect(s).not.toBe(t);
    expect([s.width, s.height]).toEqual([256, 256]);
    expect(s.mips).toEqual(t.mips.slice(1));
    expect(s.id).toBe(1);
  });

  it('keeps small textures, a single level, and level 0 when nothing is asked', () => {
    expect(skipTopMips(chain(MIP_SKIP_MIN), 1).width).toBe(MIP_SKIP_MIN);
    expect(skipTopMips(chain(64), 1).width).toBe(64);
    const one = { width: 512, height: 512, mips: [{ width: 512, height: 512 }] };
    expect(skipTopMips(one, 1)).toBe(one);
    const t = chain(1024);
    expect(skipTopMips(t, 0)).toBe(t);
  });

  it('uses the longest side for non-square textures', () => {
    expect(skipTopMips(chain(512, 128), 1)).toMatchObject({ width: 256, height: 64 });
  });

  it('skips one level only with Reduced texture memory on', () => {
    expect(mapMipSkip(true)).toBe(1);
    expect(mapMipSkip(false)).toBe(0);
    expect(mapMipSkip(undefined)).toBe(0);
  });
});
