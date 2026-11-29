/**
 * Unit 65: the clustered light list. The cluster lookup below re-implements `CLUSTER_LOOP`'s indexing on the
 * CPU (no GL), so a light is "seen" by a view-space point exactly when the shader would loop over it there.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  CLUSTER_COUNT,
  CLUSTER_FAR,
  CLUSTER_LAYOUT,
  CLUSTER_NEAR,
  CLUSTER_X,
  CLUSTER_Y,
  CLUSTER_Z,
  type ClusterLight,
  clusterSlice,
  clusterUniforms,
  LightClusters,
  MAX_FRAME_LIGHTS,
  VOL_FETCH,
} from './lightingClusters';
import { giFunctions } from './lightingShader';

const L = CLUSTER_LAYOUT;

function light(
  pos: [number, number, number],
  range: number,
  box?: { min: number[]; max: number[] },
): ClusterLight {
  const p = new THREE.Vector3(...pos);
  return {
    pos: new THREE.Vector4(p.x, p.y, p.z, range), // world = view here (camera at the origin)
    color: new THREE.Vector4(1, 1, 1, 0.3),
    dir: new THREE.Vector4(0, 0, -1, -2),
    min: new THREE.Vector4(-1e6, -1e6, -1e6, 1),
    max: new THREE.Vector4(1e6, 1e6, 1e6, 0),
    boxMin: box ? new THREE.Vector3(...box.min) : p.clone().subScalar(range),
    boxMax: box ? new THREE.Vector3(...box.max) : p.clone().addScalar(range),
  };
}

/** The shader's lookup: lights (indices into the frame list) of the cluster holding view-space point `p`. */
function lightsAt(c: LightClusters, cam: THREE.Camera, p: THREE.Vector3): number[] {
  const proj = clusterUniforms.r6ClusterProj.value;
  const z = clusterUniforms.r6ClusterZ.value;
  const q = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(proj);
  const w = z.z > 0.5 ? 1 : Math.max(q.w, 1e-5);
  const cx = Math.max(0, Math.min(CLUSTER_X - 1, Math.floor(((q.x / w) * 0.5 + 0.5) * CLUSTER_X)));
  const cy = Math.max(0, Math.min(CLUSTER_Y - 1, Math.floor(((q.y / w) * 0.5 + 0.5) * CLUSTER_Y)));
  const cz = Math.max(0, Math.min(CLUSTER_Z - 1, Math.floor(Math.log(Math.max(-p.z, 1e-4)) * z.x + z.y)));
  const ci = (cz * CLUSTER_Y + cy) * CLUSTER_X + cx;
  const d = c.data;
  const h = (L.headBase + (ci >> 1)) * 4 + (ci & 1) * 2;
  const off = d[h];
  const n = d[h + 1];
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(d[L.indexBase * 4 + off + i]);
  void cam;
  return out;
}

const record = (c: LightClusters, i: number, k: number) =>
  Array.from(
    c.data.slice((L.lightBase + i * L.lightTexels + k) * 4, (L.lightBase + i * L.lightTexels + k + 1) * 4),
  );

function camera(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 500); // at the origin looking down −Z
  cam.updateMatrixWorld();
  return cam;
}

describe('cluster grid', () => {
  it('slices depth logarithmically between the near and far bounds', () => {
    expect(clusterSlice(0.01)).toBe(0);
    expect(clusterSlice(CLUSTER_NEAR * 1.0001)).toBe(0);
    expect(clusterSlice(1e5)).toBe(CLUSTER_Z - 1);
    expect(clusterSlice(CLUSTER_FAR * 0.999)).toBe(CLUSTER_Z - 1);
    let last = 0;
    for (let d = 0.3; d < CLUSTER_FAR; d *= 1.07) {
      const s = clusterSlice(d);
      expect(s).toBeGreaterThanOrEqual(last);
      last = s;
    }
    // equal depth ratios span equal slice counts (± the floor)
    const per4 = CLUSTER_Z * (Math.log(4) / Math.log(CLUSTER_FAR / CLUSTER_NEAR));
    for (const d of [0.5, 2, 8, 32])
      expect(Math.abs(clusterSlice(d * 4) - clusterSlice(d) - per4)).toBeLessThan(1);
  });

  it('fits its records, headers and a full index list in the texture', () => {
    expect(L.headBase).toBe(L.lightBase + MAX_FRAME_LIGHTS * L.lightTexels);
    expect(L.indexBase * 4).toBeLessThan(L.width * L.height * 4);
    // 32 volumes × 6 texels of GI table ahead of the records
    expect(32 * 6).toBeLessThanOrEqual(L.lightBase);
    expect(L.indexBase).toBe(L.headBase + Math.ceil(CLUSTER_COUNT / 2));
  });
});

describe('cluster lists', () => {
  it('lists a light in the clusters its influence box covers and nowhere else', () => {
    const c = new LightClusters();
    const cam = camera();
    c.build([light([0, 0, -10], 2)], cam, new THREE.Matrix4(), 8);
    expect(lightsAt(c, cam, new THREE.Vector3(0, 0, -10))).toEqual([0]);
    expect(lightsAt(c, cam, new THREE.Vector3(1.5, -1, -11))).toEqual([0]);
    expect(lightsAt(c, cam, new THREE.Vector3(0, 0, -30))).toEqual([]); // farther slice
    expect(lightsAt(c, cam, new THREE.Vector3(-10, 0, -10))).toEqual([]); // other tile
    expect(c.stats).toMatchObject({ lights: 1, frameDropped: 0, clusterDropped: 0, maxPerCluster: 1 });
    expect(record(c, 0, 0)).toEqual([0, 0, -10, 2]);
    c.dispose();
  });

  it('caps each cluster, keeping the lights strongest there', () => {
    const c = new LightClusters();
    const cam = camera();
    // listed weakest first: the cap keeps lights 2 and 3 (intensity 3, 4) where all four reach
    const ls = [0, 1, 2, 3].map((i) => {
      const l = light([0.01 * i, 0, -10], 1);
      l.color.set(i + 1, i + 1, i + 1, 0.3);
      return l;
    });
    c.build(ls, cam, new THREE.Matrix4(), 2);
    expect(lightsAt(c, cam, new THREE.Vector3(0, 0, -10)).sort()).toEqual([2, 3]);
    expect(c.stats.maxPerCluster).toBe(2);
    expect(c.stats.clusterDropped).toBeGreaterThan(0);
    c.dispose();
  });

  it('skips cells the range sphere misses inside the screen rectangle of its box', () => {
    const c = new LightClusters();
    const cam = camera();
    // a long, thin clip box across the view: its screen rectangle spans many tiles, the range only a few
    c.build(
      [light([0, 0, -10], 1, { min: [-20, -0.5, -11], max: [20, 0.5, -9] })],
      cam,
      new THREE.Matrix4(),
      8,
    );
    expect(lightsAt(c, cam, new THREE.Vector3(0, 0, -10))).toEqual([0]);
    expect(lightsAt(c, cam, new THREE.Vector3(8, 0, -10))).toEqual([]);
    c.dispose();
  });

  it('bins a light around the camera into every tile, and skips one wholly behind it', () => {
    const c = new LightClusters();
    const cam = camera();
    c.build([light([0, 0, 10], 2), light([0, 0, 0], 3)], cam, new THREE.Matrix4(), 8);
    expect(lightsAt(c, cam, new THREE.Vector3(-0.5, 0.3, -1))).toEqual([1]);
    expect(lightsAt(c, cam, new THREE.Vector3(0.6, -0.3, -1))).toEqual([1]);
    expect(lightsAt(c, cam, new THREE.Vector3(0, 0, -5))).toEqual([]); // beyond the range box
    c.dispose();
  });

  it('bins by the clipped influence box, not the range sphere', () => {
    const c = new LightClusters();
    const cam = camera();
    // range 6 around (0, 0, −10), clipped to x ∈ [−1, 1]
    c.build(
      [light([0, 0, -10], 6, { min: [-1.3, -6, -16], max: [1.3, 6, -4] })],
      cam,
      new THREE.Matrix4(),
      8,
    );
    expect(lightsAt(c, cam, new THREE.Vector3(0.5, 0, -10))).toEqual([0]);
    expect(lightsAt(c, cam, new THREE.Vector3(-5, 0, -10))).toEqual([]);
    c.dispose();
  });

  it('drops lights beyond the frame cap and reports them', () => {
    const c = new LightClusters();
    const cam = camera();
    const ls = Array.from({ length: MAX_FRAME_LIGHTS + 5 }, (_, i) =>
      light([(i % 20) - 10, 0, -20 - i * 0.1], 0.5),
    );
    c.build(ls, cam, new THREE.Matrix4(), 4);
    expect(c.stats.lights).toBe(MAX_FRAME_LIGHTS);
    expect(c.stats.frameDropped).toBe(5);
    c.dispose();
  });

  it('clears the headers when the lights go and uploads the rows once more', () => {
    const c = new LightClusters();
    const cam = camera();
    c.build([light([0, 0, -10], 2)], cam, new THREE.Matrix4(), 8);
    const v = c.tex.version;
    c.clear();
    expect(lightsAt(c, cam, new THREE.Vector3(0, 0, -10))).toEqual([]);
    expect(c.tex.version).toBeGreaterThan(v);
    expect(c.stats.lights).toBe(0);
    c.dispose();
  });
});

describe('GI volume table in the light texture', () => {
  it('copies the volume table into the first texels and follows a swapped table', () => {
    const c = new LightClusters();
    const a = new Float32Array(6 * 32 * 4).map((_, i) => i);
    const ta = new THREE.DataTexture(a, 6, 32, THREE.RGBAFormat, THREE.FloatType);
    c.syncVolumes(ta);
    expect(Array.from(c.data.slice(0, 8))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // volume 1, row 2 = texel 6·1 + 2
    expect(c.data[(6 + 2) * 4]).toBe(a[(1 * 6 + 2) * 4]);
    const b = new Float32Array(6 * 32 * 4).fill(7);
    c.syncVolumes(new THREE.DataTexture(b, 6, 32, THREE.RGBAFormat, THREE.FloatType));
    expect(c.data[0]).toBe(7);
    c.syncVolumes(null);
    expect(c.data[0]).toBe(0);
    c.dispose();
  });

  it('reads the table rows through the light texture in the materials', () => {
    const g = giFunctions('r6GiIrr', 'r6GiVol', '', VOL_FETCH);
    expect(g).toContain('r6LtFetch( 6 * (v) + (0) )');
    expect(g).toContain('r6LtFetch( 6 * (v) + (5) )');
    expect(g).not.toContain('texelFetch( r6GiVol');
    expect(g).not.toMatch(/__\w+__/);
    const plain = giFunctions('r6GiIrrB', 'r6GiVolB', 'B');
    expect(plain).toContain('texelFetch( r6GiVolB, ivec2( 3, v ), 0 )');
  });
});
