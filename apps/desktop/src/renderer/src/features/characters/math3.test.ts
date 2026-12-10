import { describe, expect, it } from 'vitest';
import { type Delta, deltaBlend, deltaMatrix, hypot2, hypot3, hypot4 } from './math3';

/** Deterministic xorshift in [0, 1). */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

/** A number over many magnitudes and both signs, with the odd exact zero. */
function wide(r: () => number): number {
  const k = r();
  if (k < 0.03) return 0;
  if (k < 0.05) return -0;
  const mag = 10 ** (r() * 40 - 20);
  return (r() < 0.5 ? -1 : 1) * mag * r();
}

/** A quaternion-like component in [−1, 1] (the posing path's inputs). */
const unit = (r: () => number) => r() * 2 - 1;

const same = (a: number, b: number) => Object.is(a, b);

describe('hypot (unit 120)', () => {
  it('equals Math.hypot to the bit over random inputs', () => {
    const r = rng(120);
    let bad = 0;
    for (let i = 0; i < 200_000; i++) {
      const g = i % 2 ? wide : unit;
      const a = g(r);
      const b = g(r);
      const c = g(r);
      const d = g(r);
      if (!same(hypot4(a, b, c, d), Math.hypot(a, b, c, d))) bad++;
      if (!same(hypot3(a, b, c), Math.hypot(a, b, c))) bad++;
      if (!same(hypot2(a, b), Math.hypot(a, b))) bad++;
    }
    expect(bad).toBe(0);
  });

  it('equals Math.hypot on the special values', () => {
    const special = [
      0,
      -0,
      1,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1e-310,
      1e308,
    ];
    for (const a of special)
      for (const b of special) {
        expect(same(hypot2(a, b), Math.hypot(a, b))).toBe(true);
        for (const c of special) {
          expect(same(hypot3(a, b, c), Math.hypot(a, b, c))).toBe(true);
          for (const d of special) expect(same(hypot4(a, b, c, d), Math.hypot(a, b, c, d))).toBe(true);
        }
      }
  });

  it('is not a plain square root (the test can tell the two apart)', () => {
    const r = rng(7);
    let differs = 0;
    for (let i = 0; i < 20_000; i++) {
      const a = unit(r);
      const b = unit(r);
      const c = unit(r);
      const d = unit(r);
      if (!same(Math.sqrt(a * a + b * b + c * c + d * d), hypot4(a, b, c, d))) differs++;
    }
    expect(differs).toBeGreaterThan(0);
  });
});

describe('deltaBlend / deltaMatrix by index (unit 120)', () => {
  const a: Delta = { q: [0.1, 0.2, 0.3, 0.927], p: [1, 2, 3], b: [0.5, 0.6, 0.7] };
  const b: Delta = { q: [-0.2, 0.1, 0.05, 0.97], p: [4, 5, 6], b: [0.8, 0.9, 1] };

  it('copies at the ends and never aliases its inputs', () => {
    const lo = deltaBlend(a, b, 0);
    const hi = deltaBlend(a, b, 1);
    expect(lo).toEqual(a);
    expect(hi).toEqual(b);
    expect(lo.q).not.toBe(a.q);
    expect(lo.p).not.toBe(a.p);
    expect(hi.b).not.toBe(b.b);
    expect(deltaBlend(a, b, 0.5).b).toEqual(a.b);
    expect(deltaBlend(a, b, 0.5).b).not.toBe(a.b);
  });

  it('writes the same matrix from a typed-array quaternion as from a plain one', () => {
    const t = { q: Float64Array.from(a.q), p: a.p, b: a.b } as unknown as Delta;
    expect(Array.from(deltaMatrix(t))).toEqual(Array.from(deltaMatrix(a)));
  });
});
