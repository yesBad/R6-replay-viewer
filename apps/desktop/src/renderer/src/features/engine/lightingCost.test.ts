/**
 * Unit 119 (`lightCost`): the light pool and cluster build give the legacy path's lists for less work, reuse
 * them while nothing changes, and upload only changed texels; the GI gamma skip is a uniform branch.
 */
import type { MapLight } from '@r6/shared';
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { CLUSTER_COUNT, CLUSTER_LAYOUT, type ClusterLight, LightClusters } from './lightingClusters';
import { LIGHT_COST_DEFAULT, lightCostFlags } from './lightingCostFlags';
import { lightCostSwitches } from './lightingCostSwitches';
import { LightPool } from './lightingPool';
import { giFunctions, lightingUniforms } from './lightingShader';

const L = CLUSTER_LAYOUT;

afterEach(() => {
  lightCostFlags.on = LIGHT_COST_DEFAULT;
});

/** Deterministic pseudo-random numbers in [0, 1). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Each cluster's index list, and the first `n` light records. */
function lists(c: LightClusters): string[] {
  const d = c.data;
  const out: string[] = [];
  for (let k = 0; k < CLUSTER_COUNT; k++) {
    const h = (L.headBase + (k >> 1)) * 4 + (k & 1) * 2;
    const a: number[] = [];
    for (let i = 0; i < d[h + 1]; i++) a.push(d[L.indexBase * 4 + d[h] + i]);
    out.push(a.join(','));
  }
  return out;
}

function records(c: LightClusters, n: number): number[] {
  return Array.from(c.data.slice(L.lightBase * 4, (L.lightBase + n * L.lightTexels) * 4));
}

/** View-space lights around a camera at the origin looking down −Z, some clipped, some behind or around it. */
function scene(seed: number, count: number): ClusterLight[] {
  const r = rng(seed);
  return Array.from({ length: count }, () => {
    const p = new THREE.Vector3((r() - 0.5) * 60, (r() - 0.5) * 30, -r() * 80 + 6);
    const range = 0.5 + r() * 8;
    const boxMin = p.clone().subScalar(range);
    const boxMax = p.clone().addScalar(range);
    if (r() < 0.5) {
      // a clip box narrower than the range on some axes
      boxMin.x = Math.max(boxMin.x, p.x - r() * range);
      boxMax.y = Math.min(boxMax.y, p.y + r() * range);
    }
    const k = 0.2 + r() * 5;
    return {
      pos: new THREE.Vector4(p.x, p.y, p.z, range),
      color: new THREE.Vector4(k, k * r(), k * r(), 0.3),
      dir: new THREE.Vector4(0, 0, -1, -2),
      min: new THREE.Vector4(-1e6, -1e6, -1e6, 1),
      max: new THREE.Vector4(1e6, 1e6, 1e6, 0),
      boxMin,
      boxMax,
    };
  });
}

function cameras(): THREE.Camera[] {
  const a = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 500);
  const b = new THREE.PerspectiveCamera(95, 4 / 3, 0.05, 2000);
  const c = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
  c.setViewOffset(1920, 1080, 200, 100, 1600, 900); // an off-centre frustum
  const o = new THREE.OrthographicCamera(-40, 40, 22, -22, 0.1, 400);
  for (const cam of [a, b, c, o]) {
    (cam as THREE.PerspectiveCamera).updateProjectionMatrix();
    cam.updateMatrixWorld();
  }
  return [a, b, c, o];
}

describe('cluster build (lightCost)', () => {
  it('lists the same lights per cluster as the legacy build', () => {
    const legacy = new LightClusters();
    const fast = new LightClusters();
    // a view matrix that is not the identity: the box test runs in the replay frame
    const toView = new THREE.Matrix4().makeRotationY(0.3).setPosition(2, -1, 3);
    for (const cam of cameras())
      for (const cap of [1, 4, 16])
        for (const seed of [1, 2, 3]) {
          const ls = scene(seed * 7 + cap, 120);
          lightCostFlags.on = false;
          legacy.build(ls, cam, toView, cap);
          lightCostFlags.on = true;
          fast.build(ls, cam, toView, cap);
          expect(lists(fast)).toEqual(lists(legacy));
          expect(records(fast, ls.length)).toEqual(records(legacy, ls.length));
          expect(fast.stats).toMatchObject({
            clusters: legacy.stats.clusters,
            clusterDropped: legacy.stats.clusterDropped,
            indices: legacy.stats.indices,
          });
          // fewer cells tested for the same lists
          expect(fast.stats.visited).toBeLessThanOrEqual(legacy.stats.visited);
        }
    legacy.dispose();
    fast.dispose();
  });

  it('reuses the lists while the inputs are the same and uploads only what changed', () => {
    const c = new LightClusters();
    const cam = cameras()[0];
    const id = new THREE.Matrix4();
    const ls = scene(5, 40);
    c.build(ls, cam, id, 8);
    expect(c.stats.reused).toBe(false);
    const listed = lists(c);
    const v = c.tex.version;
    c.build(ls, cam, id, 8);
    expect(c.stats.reused).toBe(true);
    expect(c.stats.uploadTexels).toBe(0);
    expect(c.tex.version).toBe(v); // nothing to upload
    // the exposure moves: the colours change, the lists (ranked without it) do not
    for (const l of ls) {
      l.rank = 0.2126 * l.color.x + 0.7152 * l.color.y + 0.0722 * l.color.z;
      l.color.multiplyScalar(1.5);
    }
    c.build(ls, cam, id, 8);
    expect(c.stats.reused).toBe(true); // the ranks equal the luminance the lists were binned with
    for (const l of ls) l.color.multiplyScalar(1.5);
    const t = c.tex.updateRanges.length;
    c.build(ls, cam, id, 8);
    expect(c.stats.reused).toBe(true);
    expect(c.stats.uploadTexels).toBe(40 * L.lightTexels);
    expect(c.tex.updateRanges.length).toBeGreaterThan(t);
    expect(lists(c)).toEqual(listed);
    // the camera moves: binned again
    const moved = new THREE.Matrix4().makeTranslation(0.5, 0, 0);
    c.build(ls, cam, moved, 8);
    expect(c.stats.reused).toBe(false);
    // clear() forgets the lists
    c.clear();
    c.build(ls, cam, moved, 8);
    expect(c.stats.reused).toBe(false);
    expect(lists(c).some((x) => x.length > 0)).toBe(true);
    c.dispose();
  });

  it('switching back to the legacy build bins again', () => {
    const c = new LightClusters();
    const cam = cameras()[1];
    const id = new THREE.Matrix4();
    const ls = scene(9, 30);
    c.build(ls, cam, id, 8);
    const a = lists(c);
    lightCostFlags.on = false;
    c.build(scene(10, 30), cam, id, 8);
    lightCostFlags.on = true;
    c.build(ls, cam, id, 8);
    expect(c.stats.reused).toBe(false);
    expect(lists(c)).toEqual(a);
    c.dispose();
  });
});

describe('light pool (lightCost)', () => {
  const lights = (seed: number, n: number): MapLight[] => {
    const r = rng(seed);
    return Array.from({ length: n }, (_, i) => {
      const pos: [number, number, number] = [(r() - 0.5) * 200, (r() - 0.5) * 200, r() * 12 - 2];
      const clip =
        r() < 0.6
          ? {
              min: [pos[0] - 1 - r() * 6, pos[1] - 1 - r() * 6, pos[2] - 3] as [number, number, number],
              max: [pos[0] + 1 + r() * 6, pos[1] + 1 + r() * 6, pos[2] + 1] as [number, number, number],
            }
          : undefined;
      return {
        uid: String(i),
        type: r() < 0.5 ? 'point' : 'spot',
        pos,
        dir: [0, 0, -1],
        color: [1, 0.4 + r() * 0.6, 0.2 + r() * 0.8],
        // duplicates: equal scores must keep the pool order
        lumens: i % 7 === 0 ? 400 : 100 + Math.floor(r() * 2000),
        range: 2 + r() * 10,
        sourceRadius: 0.1,
        innerCone: 0.4,
        outerCone: 0.8,
        clip,
      };
    });
  };

  it('picks, orders, fades and records the lights as the full scan does', () => {
    const world = new THREE.Group();
    world.rotation.x = -Math.PI / 2;
    world.updateMatrixWorld();
    const ls = lights(3, 900);
    let now = 1000;
    const real = performance.now;
    performance.now = () => now; // the fades follow the clock: both pools see the same steps
    try {
      const a = new LightPool();
      const b = new LightPool();
      a.setLights(ls);
      b.setLights(ls);
      const cam = new THREE.PerspectiveCamera(80, 16 / 9, 0.05, 2000);
      for (let f = 0; f < 60; f++) {
        now += 16.7;
        const x = 10 * Math.cos(f * 0.2);
        const y = 10 * Math.sin(f * 0.13);
        cam.position.set(x, 1.7, -y); // replay (x, y, 1.7)
        cam.rotation.set(0, f * 0.3, 0);
        cam.updateMatrixWorld();
        const clip = f % 10 !== 5;
        lightCostFlags.on = false;
        a.update(cam, world, [x, y, 1.7], 16, 1, clip);
        lightCostFlags.on = true;
        b.update(cam, world, [x, y, 1.7], 16, 1, clip);
        expect(b.inspect()).toEqual(a.inspect());
        expect(b.stats.active).toBe(a.stats.active);
        const ra = (a as unknown as { clusters: LightClusters }).clusters;
        const rb = (b as unknown as { clusters: LightClusters }).clusters;
        expect(records(rb, b.stats.active)).toEqual(records(ra, a.stats.active));
        expect(lists(rb)).toEqual(lists(ra));
        if (f === 30) {
          // a still camera: the candidates and the lists are reused
          b.update(cam, world, [x, y, 1.7], 16, 1, clip);
          expect(b.stats.clusters?.reused).toBe(true);
          lightCostFlags.on = false;
          a.update(cam, world, [x, y, 1.7], 16, 1, clip);
        }
      }
      expect(a.stats.candidates).toBeGreaterThan(0);
    } finally {
      performance.now = real;
    }
  });
});

describe('light grid with bad data', () => {
  it('keeps the other lights when one has a non-finite position', () => {
    const world = new THREE.Group();
    world.updateMatrixWorld();
    const cam = new THREE.PerspectiveCamera(70, 1, 0.1, 500); // at the origin looking down −Z
    cam.updateMatrixWorld();
    const base = { type: 'point' as const, color: [1, 1, 1] as [number, number, number], sourceRadius: 0.1 };
    const pool = new LightPool();
    pool.setLights([
      { ...base, uid: 'bad', pos: [Number.NaN, 0, -5], lumens: 800, range: 6 },
      { ...base, uid: 'a', pos: [0, 0, -5], lumens: 800, range: 6 },
      { ...base, uid: 'b', pos: [40, 0, -60], lumens: 800, range: 6 },
    ]);
    pool.update(cam, world, [0, 0, 0], 4, 1);
    const uids = pool.inspect().map((l) => l.uid);
    expect(uids).toContain('a');
    expect(uids).toContain('b');
  });
});

describe('GI gamma skip and the switches', () => {
  it('skips the per-probe pow by a uniform branch, not a define', () => {
    const g = giFunctions('r6GiIrr', 'r6GiVol', '');
    expect(g).toContain('bool r6Pow = gh != 1.0 || r6GiGammaSkip < 0.5;');
    expect(g).toContain('if ( r6Pow ) r6In = pow( r6In, vec3( gh ) );');
    expect(g).not.toContain('#if R6_GI_GAMMA');
  });

  it('sets and resets the unit 119 switches', () => {
    const s = lightCostSwitches({ lightCost: false, skyLate: false, giGammaSkip: false });
    expect(s).toEqual({ lightCost: false, skyLate: false, giGammaSkip: false });
    expect(lightingUniforms.r6GiGammaSkip.value).toBe(0);
    const r = lightCostSwitches({ reset: true });
    expect(r.lightCost).toBe(LIGHT_COST_DEFAULT);
    expect(lightCostFlags.on).toBe(LIGHT_COST_DEFAULT);
  });
});
