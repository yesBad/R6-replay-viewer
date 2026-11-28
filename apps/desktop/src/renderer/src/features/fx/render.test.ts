import { describe, expect, it } from 'vitest';
import { PARTICLE_VS } from './render';

/**
 * The particle material culls back faces, so a quad must stay counter-clockwise on screen. The streak
 * path places corner c (±1, ±1) at ay·c.x·w/2 + ax·c.y·len/2; this reads the shader's `ay` and checks
 * the winding of the index order (0 1 2, 0 2 3) for streaks in several screen directions (unit 52: the
 * other perpendicular culled every streak since unit 42).
 */
describe('particle shader', () => {
  const m = /vec2 ay = vec2\(\s*(-?)ax\.([xy]),\s*(-?)ax\.([xy])\s*\);/.exec(PARTICLE_VS);

  it('declares the streak basis', () => {
    expect(m).not.toBeNull();
  });

  it('keeps streak quads front-facing in every direction', () => {
    if (!m) return;
    const comp = (sign: string, k: string, ax: [number, number]) => (sign ? -1 : 1) * ax[k === 'x' ? 0 : 1];
    const corners: [number, number][] = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];
    for (const deg of [0, 37, 90, 160, 200, 300]) {
      const r = (deg * Math.PI) / 180;
      const ax: [number, number] = [Math.cos(r), Math.sin(r)];
      const ay: [number, number] = [comp(m[1], m[2], ax), comp(m[3], m[4], ax)];
      const at = ([cx, cy]: [number, number]) => [
        ay[0] * cx * 0.24 + ax[0] * cy * 0.35,
        ay[1] * cx * 0.24 + ax[1] * cy * 0.35,
      ];
      for (const [i, j, k] of [
        [0, 1, 2],
        [0, 2, 3],
      ]) {
        const [a, b, c] = [at(corners[i]), at(corners[j]), at(corners[k])];
        const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        expect(area, `streak at ${deg}°`).toBeGreaterThan(0);
      }
    }
  });
});
