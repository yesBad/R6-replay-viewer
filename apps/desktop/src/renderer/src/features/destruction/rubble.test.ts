/**
 * Unit 134: rubble under large holes: which holes leave it, where it lies, determinism, time order and the
 * draw range that shows it.
 */
import { describe, expect, it } from 'vitest';
import { SURFACE_CLASS } from './edges';
import type { HoleRec } from './fold';
import { surfaceFrame } from './holes';
import {
  HoleRubble,
  RUBBLE_MAX_PER_SURFACE,
  RUBBLE_MIN_RADIUS,
  type RubbleSurface,
  rubbleChunks,
  rubbleCount,
  shownCount,
} from './rubble';

// a drywall face in the XZ plane at y = 0, facing −Y, its floor at z = 0
const frame = surfaceFrame(
  { min: [0, -0.01, 0], max: [3, 0.01, 2.6] },
  { center: [1.5, 0, 1.3], normal: [0, -1, 0], size: [3, 2.6], thickness: 0.02 },
);
const floorAt = (_x: number, _y: number, top: number) => (top > 0 ? 0 : -3);
const hole = (t: number, radius: number, extra: Partial<HoleRec> = {}): HoleRec => ({
  t,
  pos: [1.5, 0, 1.2],
  radius,
  ...extra,
});
const wall = (holes: HoleRec[], seed = 7): RubbleSurface => ({ frame, cls: SURFACE_CLASS.wall, holes, seed });

describe('rubble', () => {
  it('only blast-sized holes leave rubble, more for bigger ones', () => {
    expect(rubbleCount(0.011)).toBe(0);
    expect(rubbleCount(0.025)).toBe(0);
    expect(rubbleCount(RUBBLE_MIN_RADIUS)).toBeGreaterThan(0);
    expect(rubbleCount(0.95)).toBeGreaterThan(rubbleCount(0.433));
    expect(rubbleCount(3)).toBe(rubbleCount(1));
    expect(rubbleChunks([wall([hole(1, 0.011), hole(2, 0.02)])], floorAt)).toEqual([]);
  });

  it('lies on the floor at the foot of the wall, inside the hole width, mostly on the far side', () => {
    const cs = rubbleChunks([wall([hole(5, 0.5, { dir: [0, 1, 0] })])], floorAt);
    expect(cs.length).toBe(rubbleCount(0.5));
    for (const c of cs) {
      expect(c.t).toBe(5);
      expect(c.pos[2]).toBeCloseTo(c.size[2] / 2 + 0.002, 6); // resting on z = 0
      expect(Math.abs(c.pos[0] - 1.5)).toBeLessThanOrEqual(0.8 * 0.5 + 1e-9);
      expect(Math.abs(c.pos[1])).toBeGreaterThanOrEqual(0.04 - 1e-9);
      expect(Math.abs(c.pos[1])).toBeLessThan(0.5);
      expect(c.size[2]).toBeLessThanOrEqual(0.02 + 1e-9); // drywall thickness
      expect(c.color).toBe('gypsum');
    }
    // the hit travels along +Y: most chunks land at y > 0
    expect(cs.filter((c) => c.pos[1] > 0).length).toBeGreaterThan(cs.length / 2);
  });

  it('is deterministic, capped per surface, charred near blasts, wood under floors', () => {
    const s = wall([hole(1, 0.5, { scorch: 1 }), hole(2, 0.9), hole(3, 0.9), hole(4, 0.9), hole(5, 0.9)]);
    const a = rubbleChunks([s], floorAt);
    expect(rubbleChunks([s], floorAt)).toEqual(a);
    expect(a.length).toBeLessThanOrEqual(RUBBLE_MAX_PER_SURFACE);
    expect(a.some((c) => c.color === 'charred')).toBe(true);
    expect(a.filter((c) => c.t > 1).every((c) => c.color === 'gypsum')).toBe(true);
    // a floor hole: chunks fall to the floor below, in splintered wood
    const fl = surfaceFrame(
      { min: [0, 0, -0.15], max: [4, 4, 0] },
      { center: [2, 2, 0], normal: [0, 0, 1], size: [4, 4], thickness: 0.15 },
    );
    const fc = rubbleChunks(
      [{ frame: fl, cls: SURFACE_CLASS.floor, holes: [{ t: 1, pos: [2, 2, 0], radius: 0.5 }], seed: 1 }],
      floorAt,
    );
    expect(fc.length).toBeGreaterThan(0);
    for (const c of fc) {
      expect(c.pos[2]).toBeLessThan(-2.9);
      expect(Math.hypot(c.pos[0] - 2, c.pos[1] - 2)).toBeLessThanOrEqual(0.55 + 1e-9);
      expect(c.color).toBe('wood');
    }
    // nothing below: no rubble
    expect(rubbleChunks([wall([hole(1, 0.5)])], () => null)).toEqual([]);
  });

  it('time order and the shown count are a pure function of the time', () => {
    const cs = rubbleChunks([wall([hole(9, 0.5)]), wall([hole(3, 0.5)], 8)], floorAt);
    for (let i = 1; i < cs.length; i++) expect(cs[i].t).toBeGreaterThanOrEqual(cs[i - 1].t);
    const times = Float64Array.from([1, 2, 2, 5]);
    expect(shownCount(times, 0)).toBe(0);
    expect(shownCount(times, 2)).toBe(3);
    expect(shownCount(times, 99)).toBe(4);
    const r = new HoleRubble();
    r.bind(cs);
    expect(r.count).toBe(cs.length);
    r.update(5);
    expect(r.shown).toBe(cs.filter((c) => c.t <= 5).length);
    r.update(100);
    expect(r.shown).toBe(cs.length);
    r.update(0); // seeking back
    expect(r.shown).toBe(0);
    expect(r.group.children.every((m) => !m.visible)).toBe(true);
    expect(r.compileProxies().every((m) => m.visible)).toBe(true);
    r.dispose();
  });
});
