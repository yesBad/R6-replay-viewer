/** Unit 132: bloom weights, white balance and the game's direct specular (post/grade.ts). */
import { describe, expect, it } from 'vitest';
import {
  apply3,
  BLOOM_CURVE,
  bloomChainGain,
  bloomWeightCurve,
  bloomWeightKnee,
  cctOf,
  gameBloomComposite,
  gameSpecular,
  planckXy,
  WB_KELVIN,
  WB_REF_K,
  whiteBalanceMatrix,
} from './grade';

const lum = (c: readonly number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

describe('bloom bright pass', () => {
  it('keeps unit 38 knee: nothing below half the threshold, the excess above it', () => {
    expect(bloomWeightKnee(0.4)).toBe(0);
    expect(bloomWeightKnee(4)).toBeCloseTo(3 / 4, 3);
    expect(bloomWeightKnee(1)).toBeGreaterThan(0);
  });

  it('the game-shaped curve lets lit surfaces through far less and the brightest sources fully', () => {
    // a sunlit wall (exposed 2) and a lamp or window (exposed 16+)
    expect(bloomWeightCurve(2)).toBeCloseTo((2 * BLOOM_CURVE.scale) ** BLOOM_CURVE.power, 9);
    expect(bloomWeightCurve(2)).toBeLessThan(bloomWeightKnee(2) / 20);
    expect(bloomWeightCurve(16)).toBe(1);
    expect(bloomWeightCurve(100)).toBe(1);
    expect(bloomWeightCurve(0)).toBe(0);
    // monotonic
    let prev = -1;
    for (let l = 0; l <= 32; l += 0.5) {
      const w = bloomWeightCurve(l);
      expect(w).toBeGreaterThanOrEqual(prev);
      prev = w;
    }
  });
});

describe('game bloom composite', () => {
  it("the chain's energy is 1 + s + s² + … over its levels", () => {
    expect(bloomChainGain(0.85, 1)).toBe(1);
    expect(bloomChainGain(0.85, 5)).toBeCloseTo(1 + 0.85 + 0.85 ** 2 + 0.85 ** 3 + 0.85 ** 4, 12);
  });

  it('adds nothing on a flat bright area and never darkens', () => {
    // a flat area: the blur returns exactly what the pixels gave away
    for (const x of [0.5, 2, 8, 30]) {
      const given = x * bloomWeightCurve(x);
      expect(gameBloomComposite(x, given, 1)).toBeCloseTo(x, 12);
      // the source of a small light: the blur spreads its light, the source keeps its own value
      expect(gameBloomComposite(x, given * 0.2, 1)).toBe(x);
    }
  });

  it('lifts a dark pixel next to a bright source by the light the blur brings', () => {
    const x = 0.05;
    const b = 0.3;
    expect(gameBloomComposite(x, b, 1)).toBeCloseTo(x * (1 - bloomWeightCurve(x)) + b, 12);
    expect(gameBloomComposite(x, b, 1)).toBeGreaterThan(x + 0.29);
    // the intensity scales only what the blur brings beyond the pixel's own share
    expect(gameBloomComposite(x, b, 0.5) - x).toBeCloseTo((gameBloomComposite(x, b, 1) - x) / 2, 12);
    expect(gameBloomComposite(x, b) - x).toBeCloseTo(
      (gameBloomComposite(x, b, 1) - x) * BLOOM_CURVE.intensity,
      12,
    );
    expect(gameBloomComposite(4, 4 * bloomWeightCurve(4), 0.5)).toBeCloseTo(4, 12);
  });
});

describe('white balance', () => {
  it('Planckian xy matches published values', () => {
    // CIE: 2856 K (illuminant A) ≈ (0.4476, 0.4074); 6504 K blackbody ≈ (0.3135, 0.3237); the cubic fit is
    // good to about 1e-3
    const a = planckXy(2856);
    expect(a[0]).toBeCloseTo(0.4476, 2);
    expect(a[1]).toBeCloseTo(0.4074, 2);
    const d = planckXy(6504);
    expect(d[0]).toBeCloseTo(0.3135, 3);
    expect(d[1]).toBeCloseTo(0.3237, 3);
  });

  it('is the identity at the reference white', () => {
    const m = whiteBalanceMatrix(WB_REF_K);
    const id = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    m.forEach((v, i) => {
      expect(v).toBeCloseTo(id[i], 6);
    });
  });

  it('maps the scene white to a neutral of the same luminance and keeps greys grey', () => {
    for (const k of [3000, 4000, WB_KELVIN, 8000]) {
      const m = whiteBalanceMatrix(k);
      // the scene white in linear sRGB, relative to the reference white's
      const w = apply3(whiteBalanceMatrix(WB_REF_K, k), [1, 1, 1]);
      const out = apply3(m, w);
      expect(out[0]).toBeCloseTo(out[1], 3);
      expect(out[2]).toBeCloseTo(out[1], 3);
      expect(lum(out)).toBeCloseTo(lum(w), 2);
    }
  });

  it('cools a warm scene: the 5400 K white balance moves a 4200 K grey towards 5400 K', () => {
    const warm = apply3(whiteBalanceMatrix(WB_REF_K, 4200), [1, 1, 1]);
    expect(cctOf(warm)).toBeGreaterThan(4000);
    expect(cctOf(warm)).toBeLessThan(4400);
    const out = apply3(whiteBalanceMatrix(WB_KELVIN), warm);
    // 1e6 / K: the shift is the mired distance between 5400 K and 6504 K
    const shift = 1e6 / cctOf(warm) - 1e6 / cctOf(out);
    expect(shift).toBeGreaterThan(25);
    expect(shift).toBeLessThan(40);
    expect(out[2] / out[0]).toBeGreaterThan(warm[2] / warm[0]);
  });
});

describe('game direct specular', () => {
  it('has three-like peak at normal incidence and no Fresnel term', () => {
    const f0 = 0.04;
    for (const r of [0.3, 0.5, 0.8]) {
      const peak = gameSpecular(f0, r, 1);
      // GGX peak with alpha = r²: D = 1 / (π α²), Smith V ≈ 1/4 at normal incidence
      const ggx = (f0 / (Math.PI * r ** 4)) * 0.25;
      expect(peak / ggx).toBeGreaterThan(0.8);
      expect(peak / ggx).toBeLessThan(1.3);
    }
  });

  it('falls off with N·H and never exceeds F0 · (n + 2) / 8π', () => {
    const r = 0.5;
    const n = 2 / r ** 4 - 2;
    expect(gameSpecular(0.04, r, 1)).toBeCloseTo((0.04 * (n + 2)) / (8 * Math.PI), 9);
    expect(gameSpecular(0.04, r, 0.9)).toBeLessThan(gameSpecular(0.04, r, 1));
    expect(gameSpecular(0.04, r, 0)).toBe(0);
    // fully rough: a flat lobe of F0 / 4π
    expect(gameSpecular(0.04, 1, 0.3)).toBeCloseTo(0.04 / (4 * Math.PI), 9);
  });
});
