import { describe, expect, it } from 'vitest';
import { IRON_SIGHT_MAX_LENGTH, OPTIC_RISE, weaponSight } from './assets';
import { qrot, vadd } from './math3';
import { solveViewmodel } from './rig';
import { resolveSkeleton } from './skeleton';

/** Box of points (xyz triples) spanning y0..y1 and z0..z1 at x ±0.02. */
function slab(y0: number, y1: number, z0: number, z1: number): number[] {
  const out: number[] = [];
  for (const y of [y0, (y0 + y1) / 2, y1])
    for (const z of [z0, z1]) for (const x of [-0.02, 0.02]) out.push(x, y, z);
  return out;
}

/** Flat-top rifle in the grip frame, shaped like a real export (C8-SFW: stock, railed receiver, barrel). */
const RIFLE = [
  ...slab(-0.3, -0.2, -0.03, 0.105),
  ...slab(-0.05, 0.45, -0.037, 0.143),
  ...slab(0.45, 0.63, 0.092, 0.11),
];

describe('weapon sight line', () => {
  it('long guns: an optic sits on the rail, sight line OPTIC_RISE above it', () => {
    const s = weaponSight(RIFLE);
    expect(s.optic?.railTop).toBeCloseTo(0.143, 3);
    expect(s.sightHeight).toBeCloseTo(0.143 + OPTIC_RISE, 3);
  });

  it('short weapons aim over their iron sights', () => {
    const pistol = [...slab(-0.033, 0.179, -0.033, 0.095), ...slab(0.15, 0.17, 0.09, 0.1)];
    const s = weaponSight(pistol);
    expect(0.179 + 0.033).toBeLessThan(IRON_SIGHT_MAX_LENGTH);
    expect(s.optic).toBeUndefined();
    expect(s.sightHeight).toBeCloseTo(0.104, 3);
  });

  it('a front sight taller than the optic line raises the sight line above it', () => {
    const s = weaponSight([...RIFLE, ...slab(0.38, 0.4, 0.1, 0.2)]);
    expect(s.sightHeight).toBeGreaterThan(0.2);
  });

  it('ADS: no part of the bare weapon reaches the crosshair, the optic window is centred on it', () => {
    const sk = resolveSkeleton(undefined, 1.728);
    const motion = { bobX: 0, bobZ: 0, swayYaw: 0, swayPitch: 0, roll: 0 };
    const s = weaponSight(RIFLE);
    const pose = solveViewmodel(
      sk,
      { kind: 'rifle', ads: 1, recoil: 0, reload: -1, lower: 0 },
      motion,
      s.sightHeight,
    );
    const w = pose.weapon;
    if (!w) throw new Error('weapon expected');
    // eye frame: x right, y forward, z up; elevation of every weapon point in front of the near plane
    let maxElev = -90;
    for (let i = 0; i < RIFLE.length; i += 3) {
      const p = vadd(w.p, qrot(w.q, [RIFLE[i], RIFLE[i + 1], RIFLE[i + 2]]));
      if (p[1] < 0.05) continue;
      maxElev = Math.max(maxElev, (Math.atan2(p[2], p[1]) * 180) / Math.PI);
    }
    expect(maxElev).toBeLessThan(-3);
    const sight = vadd(w.p, qrot(w.q, [0, 0.08, s.sightHeight]));
    expect(Math.abs(sight[0])).toBeLessThan(0.005);
    expect(Math.abs(sight[2])).toBeLessThan(0.005);
  });
});
