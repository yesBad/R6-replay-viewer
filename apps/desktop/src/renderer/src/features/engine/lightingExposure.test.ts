/** Unit 57: the game's auto-exposure (compensation lerp, clamp, spring). */
import { describe, expect, it } from 'vitest';
import { compensation, EV_SCALE, gameExposure, type SpringState, springStep } from './lightingExposure';

const OUTBACK = [...Array(11).fill(0), 0.15, 0.6, 0.6, 1.2, 1.2, 0.8, 0.6, 0.6, 0.15, ...Array(12).fill(0)];

describe('game exposure', () => {
  it('lerps the compensation between whole EVs and clamps the EV index', () => {
    expect(compensation(OUTBACK, 4)).toBeCloseTo(1.2, 6); // index 14 = EV 4
    expect(compensation(OUTBACK, 5.5)).toBeCloseTo(1.0, 6);
    expect(compensation(OUTBACK, 1.5)).toBeCloseTo(0.375, 6);
    expect(compensation(OUTBACK, -30)).toBe(0);
    expect(compensation(OUTBACK, 40)).toBe(0);
  });

  it('adapts fully inside the range and holds the exposure outside it', () => {
    const flat = { compensation: Array(32).fill(0), minEv: 1, maxEv: 5, key: 1 };
    // inside the range: E · L = key (full adaptation), whatever the scale
    for (const s of [0, 2]) {
      const a = gameExposure(flat, 2 ** -10, s, -2); // EV 2.4 and 4.4
      expect(a.log2E - 10).toBeCloseTo(-2, 6);
    }
    // a scene brighter than maxEv keeps the exposure of maxEv
    const hi = gameExposure(flat, 1, 0, -2);
    expect(hi.evAdapted).toBe(5);
    expect(hi.log2E).toBeCloseTo(-2 + Math.log2(EV_SCALE) - 5, 6);
    expect(gameExposure(flat, 1e-9, 0, -2).evAdapted).toBe(1);
  });

  it('positive compensation darkens', () => {
    const x = { compensation: OUTBACK, minEv: -10, maxEv: 21, key: 1 };
    const L = 2 ** (5 - Math.log2(EV_SCALE)); // EV 5 at scale 1
    expect(gameExposure(x, L, 0, -2).evAdapted).toBeCloseTo(6.2, 6);
  });

  it("scales the exposure by the map's key", () => {
    const flat = { compensation: Array(32).fill(0), minEv: 1, maxEv: 5 };
    const a = gameExposure({ ...flat, key: 1 }, 2 ** -10, 2, -2);
    const b = gameExposure({ ...flat, key: 0.6 }, 2 ** -10, 2, -2);
    expect(b.log2E - a.log2E).toBeCloseTo(Math.log2(0.6), 6);
    expect(b.evAdapted).toBe(a.evAdapted); // the key does not move the metered EV
  });

  it('springs towards the target with the time of the direction, snaps at T = 0', () => {
    const s: SpringState = { x: 0, v: 0 };
    springStep(s, 3, [0, 0], 1 / 60);
    expect(s.x).toBe(3);
    const up: SpringState = { x: 0, v: 0 };
    for (let i = 0; i < 30; i++) springStep(up, 1, [0.2, 0.5], 1 / 60); // rising: T = 0.5
    expect(up.x).toBeGreaterThan(0.6);
    expect(up.x).toBeLessThan(1);
    for (let i = 0; i < 120; i++) springStep(up, 1, [0.2, 0.5], 1 / 60);
    expect(up.x).toBeCloseTo(1, 2);
    expect(Math.abs(up.v)).toBeLessThan(0.05);
    // falling uses the first time (faster here)
    const down: SpringState = { x: 1, v: 0 };
    for (let i = 0; i < 30; i++) springStep(down, 0, [0.2, 0.5], 1 / 60);
    expect(down.x).toBeLessThan(1 - up.x + 0.2);
  });
});
