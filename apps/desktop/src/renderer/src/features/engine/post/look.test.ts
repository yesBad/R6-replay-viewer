/** Unit 47 map look: the Hable curve, its exposure anchor and the LUT lookup the composite shader does. */
import { describe, expect, it } from 'vitest';
import {
  ANCHOR_KEY,
  acesGrey,
  applyLutCpu,
  GAME_TONE,
  gameTone,
  getPostLook,
  hable,
  hableScale,
  setPostLook,
  validHable,
} from './look';

const OUTBACK = { a: 0.002, b: 0.075, c: 0.25, d: 0.02, e: 0.175, f: 5, w: 100 };
const HABLE_PUBLISHED = { a: 0.22, b: 0.3, c: 0.1, d: 0.2, e: 0.01, f: 0.3, w: 100 };

describe('map tone curve', () => {
  it('is zero at black and 1 at the white point after normalisation', () => {
    for (const p of [OUTBACK, HABLE_PUBLISHED]) {
      expect(hable(p, 0)).toBeCloseTo(0, 9);
      expect(hable(p, p.w) / hable(p, p.w)).toBe(1);
      expect(validHable(p)).toBe(true);
    }
    expect(validHable({ ...OUTBACK, f: 0 })).toBe(false);
    expect(validHable(undefined)).toBe(false);
  });

  it('anchors the metered key where ACES put it', () => {
    for (const p of [OUTBACK, HABLE_PUBLISHED]) {
      const s = hableScale(p);
      expect(hable(p, s * ANCHOR_KEY) / hable(p, p.w)).toBeCloseTo(acesGrey(ANCHOR_KEY), 5);
    }
    // the shared PvP curve is much flatter: 4.3 stops under the key it keeps far more than ACES
    const s = hableScale(OUTBACK);
    expect(hable(OUTBACK, s * 0.01) / hable(OUTBACK, OUTBACK.w)).toBeGreaterThan(5 * acesGrey(0.01));
  });
});

describe('grading LUT', () => {
  /** Identity strip: texel (r + 16g, b) = (r, g, b) · 17. */
  const identity = new Uint8Array(256 * 16 * 4);
  for (let b = 0; b < 16; b++)
    for (let g = 0; g < 16; g++)
      for (let r = 0; r < 16; r++) identity.set([r * 17, g * 17, b * 17, 255], (b * 256 + g * 16 + r) * 4);

  it('maps colours through the strip with trilinear filtering', () => {
    for (const c of [
      [0, 0, 0],
      [1, 1, 1],
      [0.3, 0.62, 0.11],
    ] as [number, number, number][]) {
      const o = applyLutCpu(identity, c);
      for (let k = 0; k < 3; k++) expect(o[k]).toBeCloseTo(c[k], 5);
    }
    const red = new Uint8Array(identity).map((v, i) => (i % 4 === 0 ? 255 : v));
    expect(applyLutCpu(red, [0.2, 0.4, 0.6])[0]).toBeCloseTo(1, 5);
  });

  it('hands the look from the rig to the post chain per renderer', () => {
    const r = {};
    expect(getPostLook(r)).toBeUndefined();
    setPostLook(r, { hable: OUTBACK, lut: null });
    expect(getPostLook(r)?.hable).toBe(OUTBACK);
    setPostLook(r, null);
    expect(getPostLook(r)).toBeUndefined();
  });
});

describe("the game's display chain (unit 57)", () => {
  it('saturates at x = 64 and encodes with 1 / 2.2', () => {
    expect(GAME_TONE.b / (1 - GAME_TONE.a)).toBeCloseTo(64, 1);
    expect(gameTone(64)).toBeCloseTo(1, 3);
    expect(gameTone(0)).toBe(0);
    expect(gameTone(0.18)).toBeCloseTo(0.3664, 3);
    expect(gameTone(1000)).toBe(1);
  });

  it('keeps more of the channel ratios than the Hable curve at the same display level', () => {
    // where each curve puts Outback's art level (display linear 0.175), the log-log slope: a per-channel
    // curve scales channel ratios by its slope, so the flatter one desaturates
    const at = (f: (x: number) => number) => {
      let lo = 1e-3;
      let hi = 64;
      for (let i = 0; i < 60; i++) {
        const m = Math.sqrt(lo * hi);
        if (f(m) < 0.175) lo = m;
        else hi = m;
      }
      return lo;
    };
    const slope = (f: (x: number) => number, x: number) => Math.log(f(x * 1.1) / f(x / 1.1)) / Math.log(1.21);
    const game = (x: number) => gameTone(x) ** 2.2;
    const hab = (x: number) => hable(OUTBACK, x) / hable(OUTBACK, OUTBACK.w);
    expect(slope(game, at(game))).toBeGreaterThan(0.8);
    expect(slope(hab, at(hab))).toBeLessThan(0.75);
  });
});
