import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GI_RAY_REACH } from '../engine/lightingShader';
import {
  chebyshev,
  combineVisibilities,
  type GiView,
  OcclusionCache,
  octEncode,
  pickProbes,
  probeVisibilities,
  visibilityAt,
} from './occlusion';

const toHalf = THREE.DataUtils.toHalfFloat;

/** RTXGI octahedral decode (inverse of `octEncode`). */
function octDecode(u: number, v: number): Vec3 {
  let x = u;
  let y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  if (z < 0) {
    x = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1);
    y = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1);
  }
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/**
 * One axis-aligned volume of 4 × 3 × 3 probes, 1 m apart, at x −1 / 0 / 1 / 2, y −1 / 0 / 1, z 0.5 / 1.5 /
 * 2.5 (replay frame = local frame + origin), with a wall plane at x = `wall` (null: open space). Each probe's
 * distance texels hold the distance to the wall along the texel's direction (10 m where it misses), with a
 * small variance, in the atlas layout of `buildGiGpu` (RG16F, mean / 2 and mean² / 2).
 */
function syntheticGi(
  wall: number | null,
  inactive: number[] = [],
  texels = 8,
  { nx: width = 4, cap = 10 }: { nx?: number; cap?: number } = {},
): GiView {
  const counts: Vec3 = [width, 3, 3];
  // probes from replay x = −1, 1 m apart
  const origin: Vec3 = [(width - 1) / 2 - 1, 0, 1.5];
  const [nx, ny, nz] = counts;
  const probeW = nx;
  const probeH = ny * nz;
  const probe = new Uint16Array(probeW * probeH * 4);
  for (const i of inactive) probe[i * 4 + 3] = toHalf(1);
  const distW = probeW * texels;
  const distH = probeH * texels;
  const dist = new Uint16Array(distW * distH * 2);
  for (let pz = 0; pz < nz; pz++)
    for (let py = 0; py < ny; py++)
      for (let px = 0; px < nx; px++) {
        const p: Vec3 = [origin[0] + px - (nx - 1) / 2, origin[1] + py - 1, origin[2] + pz - 1];
        const tile = [px, pz * ny + py];
        for (let j = 0; j < texels; j++)
          for (let i = 0; i < texels; i++) {
            const ou = Math.max(-1, Math.min(1, (i + 0.5 - 0.5 * texels) / (0.5 * (texels - 2))));
            const ov = Math.max(-1, Math.min(1, (j + 0.5 - 0.5 * texels) / (0.5 * (texels - 2))));
            const d = octDecode(ou, ov);
            let t = cap;
            if (wall !== null && Math.abs(d[0]) > 1e-6) {
              const h = (wall - p[0]) / d[0];
              if (h > 0) t = Math.min(cap, h);
            }
            const at = ((tile[1] * texels + j) * distW + tile[0] * texels + i) * 2;
            dist[at] = toHalf(t / 2);
            dist[at + 1] = toHalf((t * t + 0.01) / 2);
          }
      }
  const vol = new Float32Array(6 * 32 * 4);
  vol.set([origin[0], origin[1], origin[2], 5], 0);
  vol.set([1, 0, 0, 1], 4);
  vol.set([0, 1, 0, 1], 8);
  vol.set([0, 0, 1, 1], 12);
  vol.set([nx, ny, nz, 0.25], 16);
  // tile origin, the ray reach (unit 60: the largest stored distance)
  vol.set([0, 0, cap, 0], 20);
  return {
    count: 1,
    vol,
    probe,
    probeW,
    dist,
    distW,
    distH,
    texels,
    key: `wall-${wall}-${inactive.join()}-${width}-${cap}`,
  };
}

describe('octEncode', () => {
  it('round-trips with the RTXGI decode in both hemispheres', () => {
    for (const d of [
      [0.3, -0.5, 0.81],
      [-0.7, 0.2, -0.68],
      [0, 0, 1],
      [0.1, 0.9, -0.42],
    ] as Vec3[]) {
      const l = Math.hypot(...d);
      const n: Vec3 = [d[0] / l, d[1] / l, d[2] / l];
      const back = octDecode(...octEncode(n));
      for (let k = 0; k < 3; k++) expect(back[k]).toBeCloseTo(n[k], 5);
    }
  });
});

describe('chebyshev', () => {
  it('is 1 in front of the stored surface and falls off behind it', () => {
    expect(chebyshev([2, 4.01], 1.5)).toBe(1);
    expect(chebyshev([2, 4.01], 2.05)).toBeGreaterThan(0.5);
    expect(chebyshev([2, 4.01], 3)).toBeLessThan(1e-4);
  });
});

describe('pickProbes', () => {
  it('keeps the probes on the light side of a wall', () => {
    const gi = syntheticGi(1.5);
    // 0.2 m from the wall: its cell's x = 1 probes are on its side, the x = 2 probes behind the wall
    const light: Vec3 = [1.3, 0.2, 1.3];
    const occ = pickProbes(gi, light);
    expect(occ).not.toBeNull();
    if (!occ) return;
    expect(occ.vol).toBe(0);
    expect(occ.ring).toBe(1);
    expect(occ.probes.length).toBeGreaterThan(0);
    expect(occ.probes.length).toBeLessThanOrEqual(4);
    for (const p of occ.probes) {
      // local frame = replay − origin: replay x = local x + 0.5
      expect(p.local[0] + 0.5).toBeLessThan(1.5);
      expect(p.w).toBeGreaterThan(0);
      expect(p.sees).toBeGreaterThan(0.25);
    }
    // sorted by weight
    for (let i = 1; i < occ.probes.length; i++)
      expect(occ.probes[i - 1].w).toBeGreaterThanOrEqual(occ.probes[i].w);
  });

  it('takes the probes beyond the wall for a light beyond it', () => {
    const occ = pickProbes(syntheticGi(1.5), [1.8, 0, 1.5]);
    expect(occ).not.toBeNull();
    // the light's cell spans x 1 … 2: only the x = 2 probes see it
    for (const p of occ?.probes ?? []) expect(p.local[0] + 0.5).toBeGreaterThan(1.5);
  });

  it('skips inactive probes and searches the block around a cell no probe of which sees the light', () => {
    // inactive: the x = 0 and x = 1 columns of the whole volume (probe index = (z·ny + y)·nx + x)
    const inactive: number[] = [];
    for (let i = 0; i < 36; i++) if (i % 4 === 1 || i % 4 === 2) inactive.push(i);
    const occ = pickProbes(syntheticGi(null, inactive), [0.5, 0, 1.5]);
    expect(occ?.ring).toBe(2);
    for (const p of occ?.probes ?? []) expect([-1, 2]).toContain(Math.round(p.local[0] + 0.5));
  });

  it('gives no term outside every volume', () => {
    expect(pickProbes(syntheticGi(1.5), [9, 0, 1.5])).toBeNull();
    expect(pickProbes({ ...syntheticGi(1.5), count: 0 }, [0, 0, 1.5])).toBeNull();
  });
});

describe('visibilityAt', () => {
  const gi = syntheticGi(1.5);
  const light: Vec3 = [0.4, 0.2, 1.3];
  const occ = pickProbes(gi, light);

  it('lights the light side and the lit face of the wall, and nothing behind the wall', () => {
    expect(occ).not.toBeNull();
    if (!occ) return;
    // in the room, on the light's side
    expect(visibilityAt(gi, occ, light, [-0.6, 0.8, 0.6], null, 0.1)).toBeGreaterThan(0.95);
    expect(visibilityAt(gi, occ, light, [0.9, -0.7, 2.2], null, 0.1)).toBeGreaterThan(0.95);
    // the wall's lit face (normal −x, towards the light): within the light's probes' reach, so they alone
    // decide (its cage holds probes behind the wall that cannot see the light)
    expect(visibilityAt(gi, occ, light, [1.5, 0.3, 1.4], [-1, 0, 0], 0.1)).toBeGreaterThan(0.95);
    // behind the wall: the 8² texels blur the wall's distance, so the first 0.3 m past it keep some light
    // (the bias moves the test point 0.1 m back towards the light), and it is gone by 0.6 m
    const behind = (dx: number) => visibilityAt(gi, occ, light, [1.5 + dx, 0.1, 1.4], null, 0.1);
    expect(behind(0.3)).toBeLessThan(0.2);
    expect(behind(0.6)).toBeLessThan(0.03);
    expect(behind(1)).toBeLessThan(0.01);
    expect(visibilityAt(gi, occ, light, [2.5, -0.5, 1.6], null, 0.1)).toBeLessThan(0.01);
    // monotonic with depth
    for (const [a, b] of [
      [0.1, 0.3],
      [0.3, 0.6],
      [0.6, 1],
    ])
      expect(behind(b)).toBeLessThanOrEqual(behind(a));
  });

  it('stops a light next to the wall at the wall', () => {
    const near: Vec3 = [1.3, 0.2, 1.3];
    const o = pickProbes(gi, near);
    expect(o).not.toBeNull();
    if (!o) return;
    expect(visibilityAt(gi, o, near, [0.2, -0.5, 1], null, 0.1)).toBeGreaterThan(0.95);
    expect(visibilityAt(gi, o, near, [2.2, 0.2, 1.3], null, 0.1)).toBeLessThan(0.03);
  });

  it('sees everything in open space', () => {
    const open = syntheticGi(null);
    const o = pickProbes(open, light);
    expect(o).not.toBeNull();
    if (!o) return;
    for (const x of [
      [2.5, 0, 1.5],
      [-1, -1, 0.5],
      [1.9, 0.9, 2.4],
    ] as Vec3[])
      expect(visibilityAt(open, o, light, x, null, 0.1)).toBeGreaterThan(0.99);
  });
});

describe('two-sided lights (breaching gadgets in the plane of their wall)', () => {
  const gi = syntheticGi(1.5);
  const onWall: Vec3 = [1.47, 0.2, 1.3];
  const sides = (o: ReturnType<typeof pickProbes>) =>
    (o?.probes ?? []).map((p) => (p.local[0] + 0.5 < 1.5 ? 'a' : 'b'));

  it('takes the probes of both sides, one side per group', () => {
    const o = pickProbes(gi, onWall, 4, true);
    expect(o).not.toBeNull();
    if (!o) return;
    expect(o.split).toBeGreaterThan(0);
    expect(o.split).toBeLessThan(o.probes.length);
    const s = sides(o);
    const first = s.slice(0, o.split);
    const rest = s.slice(o.split);
    expect(new Set(first).size).toBe(1);
    expect(new Set(rest).size).toBe(1);
    expect(first[0]).not.toBe(rest[0]);
    // the one-sided pick keeps one side only
    const one = pickProbes(gi, onWall);
    expect(one?.split ?? 0).toBe(0);
    expect(new Set(sides(one)).size).toBe(1);
  });

  it('lights both rooms and stays exact per position', () => {
    const o = pickProbes(gi, onWall, 4, true);
    const one = pickProbes(gi, onWall);
    if (!o || !one) throw new Error('no pick');
    const a: Vec3 = [0.2, -0.4, 1.1];
    const b: Vec3 = [2.4, 0.6, 1.6];
    expect(visibilityAt(gi, o, onWall, a, null, 0.1)).toBeGreaterThan(0.9);
    expect(visibilityAt(gi, o, onWall, b, null, 0.1)).toBeGreaterThan(0.9);
    expect(
      Math.min(visibilityAt(gi, one, onWall, a, null, 0.1), visibilityAt(gi, one, onWall, b, null, 0.1)),
    ).toBeLessThan(0.1);
    expect(pickProbes(gi, onWall, 4, true)).toEqual(o);
  });

  it('falls back to the one-sided pick when only one side sees the light', () => {
    const light: Vec3 = [0.4, 0.2, 1.3];
    expect(pickProbes(gi, light, 4, true)).toEqual(pickProbes(gi, light));
  });

  it('combines per side: weighted mean, the better side wins', () => {
    const probe = (w: number) => ({ local: [0, 0, 0] as Vec3, w, tile: [0, 0] as [number, number], sees: 1 });
    const occ = { vol: 0, ring: 2 as const, probes: [probe(3), probe(1), probe(1), probe(1)] };
    expect(combineVisibilities(occ, [1, 0, 0, 0])).toBeCloseTo(0.5, 6);
    expect(combineVisibilities({ ...occ, split: 2 }, [1, 0, 0, 0])).toBeCloseTo(0.75, 6);
    expect(combineVisibilities({ ...occ, split: 2 }, [0, 0, 1, 0.5])).toBeCloseTo(0.75, 6);
    expect(combineVisibilities({ ...occ, split: 2 }, [0, 0, 0, 0])).toBe(0);
  });
});

describe('the ray reach (texels stop at 1.5 · √3 · spacing)', () => {
  const reach = GI_RAY_REACH;

  it('reads a texel at the reach as a miss, so open space stays lit beyond it', () => {
    // 8 m of open space, every texel at the reach (as in the game's atlas)
    const gi = syntheticGi(null, [], 8, { nx: 8, cap: reach });
    const light: Vec3 = [-0.7, -0.6, 0.7];
    const occ = pickProbes(gi, light);
    if (!occ) throw new Error('no pick');
    const far: Vec3 = [5.8, 0.8, 2.3];
    expect(Math.hypot(far[0] - light[0], far[1] - light[1], far[2] - light[2])).toBeGreaterThan(2 * reach);
    expect(visibilityAt(gi, occ, light, far, null, 0.1)).toBeGreaterThan(0.99);
  });

  it("stops a light at a wall beyond its probes' reach with the far end", () => {
    // wall at x = 3.5: the light's probes (x = −1 … 1) reach 2.6 m, so their texels towards it are misses;
    // the cage of a point behind the wall sees the wall 0.5 m away
    const gi = syntheticGi(3.5, [], 8, { nx: 8, cap: reach });
    const light: Vec3 = [-0.6, 0.1, 1.4];
    const occ = pickProbes(gi, light);
    if (!occ) throw new Error('no pick');
    const behind: Vec3 = [4.6, 0.2, 1.5];
    const near = combineVisibilities(occ, probeVisibilities(gi, occ, light, behind, null, 0.1));
    expect(near).toBeGreaterThan(0.9);
    expect(visibilityAt(gi, occ, light, behind, null, 0.1)).toBeLessThan(0.05);
    // in front of the wall, in the light's room: both ends see each other
    expect(visibilityAt(gi, occ, light, [2.6, -0.5, 1.2], null, 0.1)).toBeGreaterThan(0.9);
  });
});

describe('OcclusionCache', () => {
  it('picks once per position and starts over when the GI data changes', () => {
    const cache = new OcclusionCache();
    const a = syntheticGi(1.5);
    const p: Vec3 = [0.4, 0.2, 1.3];
    const first = cache.get(a, p);
    expect(cache.get(a, p)).toBe(first);
    const b = syntheticGi(null);
    const other = cache.get(b, p);
    expect(other).not.toBe(first);
    expect(other).toEqual(pickProbes(b, p));
    // the two-sided pick is cached apart from the one-sided one
    const wall: Vec3 = [1.47, 0.2, 1.3];
    expect(cache.get(b, wall, true)).toEqual(pickProbes(b, wall, 4, true));
    expect(cache.get(a, wall, true)?.split).toBeGreaterThan(0);
    expect(cache.get(a, wall)?.split ?? 0).toBe(0);
  });
});
