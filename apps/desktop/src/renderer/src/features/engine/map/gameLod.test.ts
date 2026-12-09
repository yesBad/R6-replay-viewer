import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { giVolumeBox } from '../lightingClusters';
import {
  type DecodedMesh,
  type MergeItem,
  mergeItems,
  type PlacementInfo,
  validLodDistances,
} from './batching';
import {
  type ChunkRt,
  type CullView,
  chunkLod,
  type InstancedGroupRt,
  LOD_TUNING,
  lodTuning,
  MapCuller,
} from './culling';

afterEach(() => Object.assign(lodTuning, LOD_TUNING));

/** LOD0: two triangles over vertices 0..3; LOD1: one triangle that also uses vertex 4 (outside LOD0's range). */
const MESH: DecodedMesh = {
  pos: Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 2, 2, 0]),
  nrm: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
  uv: null,
  index: Uint16Array.from([0, 1, 2, 1, 3, 2, 0, 4, 2]),
};
const LOD0 = { start: 0, count: 6, slot: 0, minV: 0, maxV: 3 };
const LOD1 = { start: 6, count: 3, slot: 0, minV: 0, maxV: 4 };

function placement(index: number, xs: number[], lodDistances?: number[]): PlacementInfo {
  return {
    index,
    mesh: {
      id: index,
      lods: [
        { submeshes: [LOD0], tris: 2 },
        { submeshes: [LOD1], tris: 1 },
      ],
      lod0Tris: 2,
      center: [1, 1, 0],
      half: [1, 1, 0],
    },
    matrices: Float32Array.from(xs.flatMap((x) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1])),
    count: xs.length,
    category: 'main',
    materials: [0],
    lodDistances,
  };
}

const items = (p: PlacementInfo): MergeItem[] =>
  Array.from({ length: p.count }, (_, inst) => ({ p, inst, sub: LOD0, material: 0 }));

function view(camera: THREE.Camera, extra: Partial<CullView> = {}): CullView {
  return {
    camera,
    root: new THREE.Group(),
    clipZ: Number.POSITIVE_INFINITY,
    maxDrawDistance: 1000,
    lodBias: 1,
    showBreakables: true,
    ...extra,
  };
}

/** A 70° camera at (x, −d, 0) looking along +Y (cameraLodScale = 1). */
function camAt(x: number, d: number): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(70, 1, 0.1, 2000);
  c.up.set(0, 0, 1);
  c.position.set(x, -d, 0);
  c.lookAt(x, 0, 0);
  c.updateMatrixWorld();
  return c;
}

describe('validLodDistances', () => {
  it('keeps positive increasing distances for all but the last LOD, cut to the LODs loaded', () => {
    expect(validLodDistances([3, 6], 3)).toEqual([3, 6]);
    expect(validLodDistances([3, 6, 10], 2)).toEqual([3]);
    expect(validLodDistances([3], 3)).toBeUndefined();
    expect(validLodDistances([6, 3], 3)).toBeUndefined();
    expect(validLodDistances([3], 1)).toBeUndefined();
    expect(validLodDistances(undefined, 2)).toBeUndefined();
  });
});

describe('merged chunks with per-item LODs', () => {
  const lodP = placement(0, [0, 100], [3]);
  const plainP = placement(1, [50]);
  const all = [...items(lodP), ...items(plainP)];

  it('keeps the LOD0 buffers and adds each LOD item’s coarser range', () => {
    const plain = mergeItems('k', { material: 0, category: 'main', cell: 0 }, all, () => MESH);
    const d = mergeItems('k', { material: 0, category: 'main', cell: 0 }, all, () => MESH, true);
    // LOD0 index and the LOD0 vertices are unchanged; the LOD1 range's vertices come after them
    expect([...d.index]).toEqual([...plain.index]);
    expect([...d.positions.subarray(0, plain.positions.length)]).toEqual([...plain.positions]);
    expect(d.positions.length).toBe(plain.positions.length + 2 * 5 * 3);
    expect(d.min).toEqual(plain.min);
    const lod = d.lod;
    if (!lod) throw new Error('lod data');
    expect(lod.items).toBe(2);
    expect(lod.fixed.length).toBe(6); // the plain item: always LOD0
    expect([...lod.count.subarray(0, 2)]).toEqual([6, 3]);
    // item 1's LOD1 triangle uses its own copy of vertices 0, 4, 2
    const s = lod.start[lod.levels];
    const tri = [...lod.ranges.subarray(lod.start[lod.levels + 1], lod.start[lod.levels + 1] + 3)];
    expect(s).toBe(9);
    const at = (v: number) => [...d.positions.subarray(v * 3, v * 3 + 3)];
    expect(tri.map(at)).toEqual([
      [100, 0, 0],
      [102, 2, 0],
      [100, 1, 0],
    ]);
    // and item 0's (another instance of the same mesh: same submesh objects) its own, at x = 0
    const tri0 = [...lod.ranges.subarray(lod.start[1], lod.start[1] + 3)];
    expect(tri0.map(at)).toEqual([
      [0, 0, 0],
      [2, 2, 0],
      [0, 1, 0],
    ]);
    expect(lod.sphere[3]).toBeCloseTo(Math.SQRT2, 5);
    // breakable chunks never get per-item LODs
    const broken = { ...lodP, elems: Int32Array.from([0, -1]) };
    expect(
      mergeItems('k', { material: 0, category: 'main', cell: 0 }, items(broken), () => MESH, true).lod,
    ).toBe(undefined);
  });

  it('the culler draws each item at its game LOD, LOD0 in the all pass and with gameLod off', () => {
    const d = mergeItems('k', { material: 0, category: 'main', cell: 0 }, all, () => MESH, true);
    const geo = new THREE.BufferGeometry();
    const lod0 = new THREE.BufferAttribute(d.index, 1);
    geo.setIndex(lod0);
    const mesh = new THREE.Mesh(geo);
    const rt: ChunkRt = { mesh, category: 'main', cell: -1, sphere: [50, 1, 0, 60], minZ: 0 };
    rt.lod = chunkLod(d.lod as NonNullable<typeof d.lod>, lod0);
    const culler = new MapCuller([], [], [rt]);
    // 2 m from item 0 (≈ 1.4 radii: LOD0), ~100 m from item 1 (LOD1)
    culler.update(view(camAt(1, 1)));
    expect(geo.index).toBe(rt.lod.dyn);
    expect(geo.drawRange.count).toBe(6 + 6 + 3);
    expect([...rt.lod.level]).toEqual([0, 1]);
    // the static shadow pass: LOD0 everywhere
    culler.update(view(camAt(1, 1), { all: true }));
    expect(geo.index).toBe(lod0);
    // back in view: the dynamic index again, levels unchanged (no rebuild)
    const rebuilds = culler.stats.chunkRebuilds;
    culler.update(view(camAt(1, 1.01)));
    expect(geo.index).toBe(rt.lod.dyn);
    expect(culler.stats.chunkRebuilds).toBe(rebuilds);
    // far from both: LOD1 for both
    culler.update(view(camAt(50, 300)));
    expect([...rt.lod.level]).toEqual([1, 1]);
    expect(geo.drawRange.count).toBe(6 + 3 + 3);
    // the builder's heuristic instead: the chunk's own LOD0 index
    lodTuning.game = 0;
    culler.update(view(camAt(50, 300)));
    expect(geo.index).toBe(lod0);
  });
});

describe('instanced groups with the game LOD distances', () => {
  function group(): InstancedGroupRt {
    const lod = (game: number) => ({
      maxDistance: game === Number.POSITIVE_INFINITY ? game : 1000,
      game,
      attr: new THREE.InstancedBufferAttribute(new Float32Array(32), 16),
      meshes: [],
      count: 0,
      sig: 0,
    });
    return {
      placement: 0,
      category: 'main',
      count: 1,
      matrices: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      spheres: Float32Array.from([0, 0, 0, 2]),
      minZ: Float32Array.from([-2]),
      sphere: [0, 0, 0, 2],
      groupMinZ: -2,
      lods: [lod(3), lod(Number.POSITIVE_INFINITY)],
      cell: -1,
      lodR: Float32Array.from([2]),
    };
  }

  it('switches at distance / radius against the selector, scaled by gameLod', () => {
    const g = group();
    const culler = new MapCuller([], [g], []);
    culler.update(view(camAt(0, 5))); // 2.5 radii
    expect(g.lods.map((l) => l.count)).toEqual([1, 0]);
    culler.update(view(camAt(0, 7))); // 3.5 radii
    expect(g.lods.map((l) => l.count)).toEqual([0, 1]);
    lodTuning.game = 2; // twice as far
    culler.update(view(camAt(0, 7)));
    expect(g.lods.map((l) => l.count)).toEqual([1, 0]);
    // off: the builder's distance (1000 m)
    lodTuning.game = 0;
    culler.update(view(camAt(0, 50)));
    expect(g.lods.map((l) => l.count)).toEqual([1, 0]);
  });

  it('picks by on-screen size in an ortho view (its view height as a distance)', () => {
    const g = group();
    const culler = new MapCuller([], [g], []);
    const ortho = (half: number) => {
      const c = new THREE.OrthographicCamera(-half, half, half, -half, 0.1, 500);
      c.position.set(0, 0, 50);
      c.lookAt(0, 0, 0);
      c.updateMatrixWorld();
      return c;
    };
    // view height 2h ↔ a 70° camera at h / tan 35°: h = 4 → 5.7 m → 2.9 radii (LOD0); h = 5 → 3.6 (LOD1)
    lodTuning.ortho = 1;
    culler.update(view(ortho(4)));
    expect(g.lods.map((l) => l.count)).toEqual([1, 0]);
    culler.update(view(ortho(5)));
    expect(g.lods.map((l) => l.count)).toEqual([0, 1]);
    // the overhead's own scale: 4× as far before it switches
    lodTuning.ortho = 4;
    culler.update(view(ortho(5)));
    expect(g.lods.map((l) => l.count)).toEqual([1, 0]);
    culler.update(view(ortho(20)));
    expect(g.lods.map((l) => l.count)).toEqual([0, 1]);
  });
});

describe('GI volume world box', () => {
  it('holds every point a (rotated) volume blends into', () => {
    // origin, rotation 30° about z, spacing (1, 2, 4), counts (4, 3, 2)
    const a = Math.PI / 6;
    const R = [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1]; // local → replay, row-major
    const tbl = Float32Array.from([
      ...[10, 20, 30, 1],
      // replay → local rows (columns of R) + spacing
      ...[R[0], R[3], R[6], 1],
      ...[R[1], R[4], R[7], 2],
      ...[R[2], R[5], R[8], 4],
      ...[4, 3, 2, 0],
      ...[0, 0, 0, 0],
    ]);
    const box = new Float32Array(8);
    giVolumeBox(tbl, 0, box, 0);
    const counts = [4, 3, 2];
    const spacing = [1, 2, 4];
    // corners of the blend region (grid coordinate −0.5 … counts − 0.5) are inside, and touch the box
    let touches = 0;
    for (let c = 0; c < 8; c++) {
      const local = [0, 1, 2].map((k) => ((c >> k) & 1 ? 1 : -1) * (counts[k] / 2) * spacing[k]);
      const p = [0, 1, 2].map(
        (j) => tbl[j] + R[j * 3] * local[0] + R[j * 3 + 1] * local[1] + R[j * 3 + 2] * local[2],
      );
      for (let j = 0; j < 3; j++) {
        expect(p[j]).toBeGreaterThanOrEqual(box[j]);
        expect(p[j]).toBeLessThanOrEqual(box[4 + j]);
        if (Math.abs(p[j] - box[j]) < 0.02 || Math.abs(p[j] - box[4 + j]) < 0.02) touches++;
      }
    }
    expect(touches).toBeGreaterThan(0);
  });
});
