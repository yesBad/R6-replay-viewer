import { describe, expect, it } from 'vitest';
import { fitDoorway, type RayFn } from './barricades';

/**
 * A 1.2 m wide, 2.2 m high doorway in a wall along y = 5 (the wall spans y ∈ [4.9, 5.1]): jambs at
 * x = ±0.6, floor z = 0, header z = 2.2. Rays are tested against those planes only.
 */
const doorway: RayFn = (o, d, far) => {
  let best: { distance: number; point: [number, number, number] } | null = null;
  const consider = (t: number) => {
    if (!(t > 1e-6 && t <= far)) return;
    const p: [number, number, number] = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
    if (!best || t < best.distance) best = { distance: t, point: p };
  };
  // floor
  if (d[2] < 0) consider(-o[2] / d[2]);
  // header (inside the wall thickness only)
  if (d[2] > 0 && Math.abs(o[1] - 5) <= 0.1) consider((2.2 - o[2]) / d[2]);
  // jambs: planes x = ±0.6, only within the wall thickness and below the header
  for (const x of [-0.6, 0.6]) {
    if (Math.abs(d[0]) < 1e-9) continue;
    const t = (x - o[0]) / d[0];
    const y = o[1] + d[1] * t;
    const z = o[2] + d[2] * t;
    if (Math.abs(y - 5) <= 0.1 && z < 2.2) consider(t);
  }
  return best;
};

describe('fitDoorway', () => {
  it('finds floor, jambs and header around an off-centre position', () => {
    const f = fitDoorway([0.2, 5, 0.05], doorway);
    expect(f.fitted).toEqual({ floor: true, jambs: true, header: true, yaw: false });
    expect(f.width).toBeCloseTo(1.2, 2);
    expect(Math.abs(f.right[0])).toBeCloseTo(1, 3);
    expect(f.base[0]).toBeCloseTo(0, 2); // re-centred between the jambs
    expect(f.base[2]).toBeCloseTo(0, 6);
    expect(f.height).toBeCloseTo(2.2, 2);
    expect(Math.abs(f.normal[1])).toBeCloseTo(1, 3);
  });

  it('falls back to a 1 m opening facing +y with nothing around', () => {
    const f = fitDoorway([10, 10, 3], () => null);
    expect(f.fitted).toEqual({ floor: false, jambs: false, header: false, yaw: false });
    expect(f.width).toBe(1);
    expect(f.height).toBe(2.1);
    expect(f.base).toEqual([10, 10, 3]);
  });

  it('uses the decoded yaw when there is one', () => {
    const f = fitDoorway([0, 5, 0], doorway, 0);
    expect(f.fitted.yaw).toBe(true);
    expect(f.right).toEqual([1, 0, 0]);
    expect(f.width).toBeCloseTo(1.2, 2);
  });
});
