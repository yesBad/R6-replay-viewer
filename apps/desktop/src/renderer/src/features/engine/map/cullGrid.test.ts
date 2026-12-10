import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Category, ChunkLodData } from './batching';
import { cloneCuller, cullDiff, rng, runCullCheck } from './cullCompare';
import {
  boxOutside,
  buildChunkBins,
  buildCullIndex,
  cullGridFlags,
  groupReach,
  setLodSlack,
  sqrtLen,
  withinLodSlack,
} from './cullGrid';
import {
  type CellRt,
  type ChunkRt,
  chunkLod,
  type InstancedGroupRt,
  LOD_TUNING,
  type LodRt,
  lodTuning,
  MapCuller,
} from './culling';

/**
 * A random map: a grid of 32 m cells; instanced groups (1–24 instances, 1–3 LODs, some with the game's LOD
 * distances, some breakable with destruction elements, some backdrop, a few with no cell or a cell index
 * past the list); merged chunks, half with per-item LODs.
 */
function randomMap(seed: number, opts: { wideChunks?: boolean } = {}) {
  const rand = rng(seed);
  const N = 6;
  const S = 32;
  const cells: CellRt[] = [];
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++)
      cells.push({
        min: [x * S, y * S, -4],
        max: [(x + 1) * S, (y + 1) * S, 4 + rand() * 20],
        visible: false,
      });
  const elemVisible = new Uint8Array(64).fill(1);
  const cellOf = () => {
    const r = rand();
    if (r < 0.05) return -1;
    if (r < 0.08) return cells.length + 3; // no such cell: drawn like "no cell"
    return Math.floor(rand() * cells.length);
  };
  const inCell = (c: number) => {
    const cc = cells[c] ?? { min: [0, 0, -4], max: [N * S, N * S, 20] };
    return [
      cc.min[0] + rand() * (cc.max[0] - cc.min[0]),
      cc.min[1] + rand() * (cc.max[1] - cc.min[1]),
      cc.min[2] + rand() * (cc.max[2] - cc.min[2]),
    ];
  };
  const category = (): Category => {
    const r = rand();
    return r < 0.15 ? 'breakable' : r < 0.2 ? 'backdrop' : 'main';
  };
  const groups: InstancedGroupRt[] = [];
  for (let gi = 0; gi < 220; gi++) {
    const cell = cellOf();
    const n = 1 + Math.floor(rand() * (rand() < 0.1 ? 24 : 4));
    const matrices = new Float32Array(n * 16);
    const spheres = new Float32Array(n * 4);
    const minZ = new Float32Array(n);
    const lodR = new Float32Array(n);
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    const [bx, by, bz] = inCell(cell);
    for (let i = 0; i < n; i++) {
      const p = [bx + (rand() - 0.5) * 6, by + (rand() - 0.5) * 6, bz + (rand() - 0.5) * 2];
      const r = 0.2 + rand() * 3;
      new THREE.Matrix4().makeTranslation(p[0], p[1], p[2]).toArray(matrices, i * 16);
      spheres.set([p[0], p[1], p[2], r], i * 4);
      minZ[i] = p[2] - r;
      lodR[i] = r * (0.5 + rand());
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], p[a] - r);
        hi[a] = Math.max(hi[a], p[a] + r);
      }
    }
    const nl = 1 + Math.floor(rand() * 3);
    const game = rand() < 0.6;
    const lods: LodRt[] = [];
    for (let li = 0; li < nl; li++) {
      const last = li === nl - 1;
      const l: LodRt = {
        maxDistance: last ? Infinity : 10 * (li + 1) + rand() * 30,
        attr: new THREE.InstancedBufferAttribute(new Float32Array(n * 16), 16),
        meshes: Array.from({ length: 1 + Math.floor(rand() * 2) }, () => {
          const m = new THREE.InstancedMesh(new THREE.BufferGeometry(), undefined, 0);
          m.visible = false;
          return m;
        }),
        count: 0,
        sig: 0,
      };
      if (game) l.game = last ? Infinity : 2 + li * 4 + rand() * 4;
      lods.push(l);
    }
    const c = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
    const cat = category();
    const g: InstancedGroupRt = {
      placement: gi,
      category: cat,
      count: n,
      matrices,
      spheres,
      minZ,
      sphere: [c[0], c[1], c[2], Math.hypot(hi[0] - c[0], hi[1] - c[1], hi[2] - c[2])],
      groupMinZ: lo[2],
      lods,
      cell,
    };
    if (game) g.lodR = lodR;
    if (cat === 'breakable') {
      g.elems = Int32Array.from({ length: n }, () => (rand() < 0.7 ? Math.floor(rand() * 64) : -1));
      g.elemVisible = elemVisible;
    }
    groups.push(g);
  }
  const chunks: ChunkRt[] = [];
  // `wideChunks`: every chunk in one map-wide cell, as Chalet's (its chunks are cut per material, not per cell)
  const wide = cells.length;
  for (let ci = 0; ci < 160; ci++) {
    const at = cellOf();
    const [x, y, z] = inCell(at);
    const cell = opts.wideChunks ? wide : at;
    const geo = new THREE.BufferGeometry();
    const mesh = new THREE.Mesh(geo);
    const rt: ChunkRt = { mesh, category: category(), cell, sphere: [x, y, z, 2 + rand() * 20], minZ: z - 3 };
    if (rand() < 0.5) {
      // per-item LODs: L levels, items with own spheres and switch distances (Infinity past their last LOD)
      const L = 2 + Math.floor(rand() * 3);
      const items = 1 + Math.floor(rand() * 12);
      const start = new Uint32Array(items * L);
      const count = new Uint32Array(items * L);
      const ranges: number[] = [];
      const sphere = new Float32Array(items * 4);
      const dist = new Float32Array(items * (L - 1));
      for (let i = 0; i < items; i++) {
        sphere.set(
          [x + (rand() - 0.5) * 20, y + (rand() - 0.5) * 20, z + rand() * 3, 0.3 + rand() * 3],
          i * 4,
        );
        const levels = 1 + Math.floor(rand() * L);
        let d = 1 + rand() * 3;
        for (let k = 0; k < L - 1; k++) {
          dist[i * (L - 1) + k] = k < levels - 1 ? d : Infinity;
          d += 1 + rand() * 6;
        }
        for (let k = 0; k < L; k++) {
          const nTri = k < levels ? Math.max(1, 6 - 2 * k) : 0;
          start[i * L + k] = ranges.length;
          count[i * L + k] = nTri * 3;
          for (let t = 0; t < nTri * 3; t++) ranges.push((i * 7 + k * 3 + t) % 200);
        }
      }
      const data: ChunkLodData = {
        fixed: Uint16Array.from({ length: 9 }, (_, k) => k),
        ranges: Uint16Array.from(ranges),
        start,
        count,
        levels: L,
        sphere,
        dist,
        items,
      };
      const lod0 = new THREE.BufferAttribute(new Uint16Array(30), 1);
      geo.setIndex(lod0);
      rt.lod = chunkLod(data, lod0);
    }
    chunks.push(rt);
  }
  if (opts.wideChunks)
    cells.push({ min: [-50, -50, -10], max: [N * S + 50, N * S + 50, 40], visible: false });
  return new MapCuller(cells, groups, chunks);
}

function mapRoot(): THREE.Object3D {
  // the world root: replay frame (Z up) under a −π/2 rotation, as worldToThree
  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2;
  const root = new THREE.Group();
  world.add(root);
  world.updateMatrixWorld(true);
  return root;
}

const BOUNDS = {
  min: [0, 0, -2] as [number, number, number],
  max: [192, 192, 18] as [number, number, number],
};

afterEach(() => {
  cullGridFlags.on = true;
  cullGridFlags.fastDist = true;
  cullGridFlags.bins = true;
  cullGridFlags.inside = true;
  Object.assign(lodTuning, LOD_TUNING);
});

describe('cullGrid (unit 106): incremental culling', () => {
  it('lists each cell’s groups and chunks, the rest as free', () => {
    const idx = buildCullIndex(
      3,
      [{ cell: 0 }, { cell: 2 }, { cell: -1 }, { cell: 7 }, { cell: 0 }],
      [{ cell: 1 }, { cell: -1 }],
    );
    expect(idx.cellGroups.map((l) => [...l])).toEqual([[0, 4], [], [1]]);
    expect([...idx.freeGroups]).toEqual([2, 3]);
    expect(idx.cellChunks.map((l) => [...l])).toEqual([[], [0], []]);
    expect([...idx.freeChunks]).toEqual([1]);
  });

  it('the LOD slack holds while the camera stays inside it, for the same scale and ortho distance', () => {
    const s = {};
    expect(withinLodSlack(s, 0, 0, 0, 1, 0)).toBe(false);
    setLodSlack(s, 10, 0, 0, 2, 0, 1.5);
    expect(withinLodSlack(s, 11, 0, 0, 2, 0)).toBe(true);
    expect(withinLodSlack(s, 11.5, 0, 0, 2, 0)).toBe(false);
    expect(withinLodSlack(s, 10, 0, 0, 2.5, 0)).toBe(false);
    setLodSlack(s, 0, 0, 0, 2, 0, 0);
    expect(withinLodSlack(s, 0, 0, 0, 2, 0)).toBe(false);
    // ortho: the pick does not depend on the position
    setLodSlack(s, 0, 0, 0, 2, 40, 0);
    expect(withinLodSlack(s, 500, 0, 0, 2, 40)).toBe(true);
    expect(withinLodSlack(s, 500, 0, 0, 2, 41)).toBe(false);
  });

  it.each([1, 2, 3, 4, 5, 6])(
    'draws the same as the full pass over a random camera walk (seed %i)',
    (seed) => {
      const culler = randomMap(seed);
      const res = runCullCheck(culler, mapRoot(), BOUNDS, { steps: 400, seed: seed * 101 });
      expect(res.mismatches).toEqual([]);
      // the walk exercised the incremental pass and the slack, and it visited fewer members than the full pass
      expect(res.incremental).toBeGreaterThan(80);
      expect(res.slackSkips).toBeGreaterThan(0);
      expect(res.meanGroupsVisited).toBeLessThan(res.groups);
      expect(res.meanChunksVisited).toBeLessThan(res.chunks);
    },
  );

  it('cullFastDist off (Math.hypot, as before): the incremental pass still draws what the full pass draws', () => {
    cullGridFlags.fastDist = false;
    const res = runCullCheck(randomMap(2), mapRoot(), BOUNDS, { steps: 300, seed: 77 });
    expect(res.mismatches).toEqual([]);
    expect(res.incremental).toBeGreaterThan(50);
  });

  it('sqrtLen matches Math.hypot to the last bits', () => {
    const r = rng(4);
    for (let i = 0; i < 10000; i++) {
      const x = (r() - 0.5) * 400;
      const y = (r() - 0.5) * 400;
      const z = (r() - 0.5) * 60;
      const h = Math.hypot(x, y, z);
      expect(Math.abs(sqrtLen(x, y, z) - h)).toBeLessThanOrEqual(h * 4e-16);
    }
  });

  it('cullDiff sees a group drawn differently', () => {
    const a = randomMap(9);
    const b = cloneCuller(a);
    const root = mapRoot();
    const cam = new THREE.PerspectiveCamera(70, 1.6, 0.05, 1000);
    cam.position.set(96, 10, 96);
    cam.lookAt(96, 0, 0);
    root.parent?.add(cam);
    root.parent?.updateMatrixWorld(true);
    const view = {
      camera: cam,
      root,
      clipZ: Infinity,
      maxDrawDistance: 600,
      lodBias: 1,
      showBreakables: true,
    };
    a.update(view);
    b.update(view);
    expect(cullDiff(a, b)).toEqual([]);
    const g = b.groups.find((x) => x.lods[0].count > 0);
    expect(g).toBeDefined();
    if (g) g.lods[0].count--;
    expect(cullDiff(a, b).length).toBeGreaterThan(0);
  });

  it('a culled cell’s groups that were drawn get hidden, and stay skipped while hidden', () => {
    const culler = randomMap(11);
    const root = mapRoot();
    const cam = new THREE.PerspectiveCamera(60, 1.6, 0.05, 1000);
    root.parent?.add(cam); // under the world root: the position is in the replay frame
    const look = (x: number, y: number, tx: number, ty: number) => {
      cam.position.set(x, y, 3);
      cam.lookAt(tx, 3, -ty); // a world point: replay (x, y, z) → three (x, z, −y)
      root.parent?.updateMatrixWorld(true);
    };
    const view = {
      camera: cam,
      root,
      clipZ: Infinity,
      maxDrawDistance: 600,
      lodBias: 1,
      showBreakables: true,
    };
    look(10, 10, 180, 180);
    culler.update(view); // full
    look(10, 10.1, 180, 180);
    culler.update(view);
    expect(culler.gridStats.incremental).toBe(true);
    const before = culler.stats.visibleGroups;
    expect(before).toBeGreaterThan(20);
    // turn around: what was drawn is outside now
    look(10, 10.2, -100, -100);
    culler.update(view);
    expect(culler.gridStats.incremental).toBe(true);
    const drawn = culler.groups.filter((g) => g.lods.some((l) => l.count > 0)).length;
    expect(culler.stats.visibleGroups).toBe(drawn);
    expect(drawn).toBeLessThan(before / 2);
    for (const g of culler.groups)
      for (const l of g.lods) for (const m of l.meshes) expect(m.visible).toBe(l.count > 0);
    expect(culler.gridStats.groupsVisited).toBeLessThan(culler.groups.length);
  });

  it('turning the switch off and on again does not keep LOD levels picked elsewhere', () => {
    const a = randomMap(13);
    const b = cloneCuller(a);
    const root = mapRoot();
    const cam = new THREE.PerspectiveCamera(70, 1.6, 0.05, 1000);
    root.parent?.add(cam); // under the world root: the position is in the replay frame
    const view = {
      camera: cam,
      root,
      clipZ: Infinity,
      maxDrawDistance: 600,
      lodBias: 1,
      showBreakables: true,
    };
    // a chunk item whose level depends on the distance: stand next to it, then far away
    const ci = a.chunks.findIndex((c) => c.lod && c.cell < 0 && Number.isFinite(c.lod.data.dist[0]));
    expect(ci).toBeGreaterThanOrEqual(0);
    const sp = a.chunks[ci].lod?.data.sphere as Float32Array;
    const [x, y, z] = [sp[0], sp[1], sp[2]];
    const pass = (dx: number, gridA: boolean) => {
      cam.position.set(x + dx, y, z + 0.5);
      cam.lookAt(x, z, -y); // three's frame: (x, y, z) → (x, z, −y)
      root.parent?.updateMatrixWorld(true);
      cullGridFlags.on = gridA;
      a.update(view);
      cullGridFlags.on = false;
      b.update(view);
      return cullDiff(a, b);
    };
    expect(pass(0.5, true)).toEqual([]); // levels and slack picked here
    const near = a.chunks[ci].lod?.level.join();
    expect(pass(-400, false)).toEqual([]); // levels picked far away, without the slack
    expect(a.chunks[ci].lod?.level.join()).not.toBe(near);
    expect(pass(0.5001, true)).toEqual([]); // back inside the first pick's slack
    expect(a.chunks[ci].lod?.level.join()).toBe(near);
  });
});

describe('cullBins / cullInside (unit 117)', () => {
  it('bins every chunk once, by its sphere; each bin box holds its members; huge chunks go to the last bin', () => {
    const rand = rng(21);
    const spheres: number[][] = [];
    for (let i = 0; i < 300; i++)
      spheres.push([rand() * 120, rand() * 90, rand() * 12, i % 50 === 0 ? 400 : 0.5 + rand() * 6]);
    spheres.push([Number.NaN, 0, 0, 1]);
    const b = buildChunkBins(spheres);
    const large = b.count - 1;
    expect(b.size).toBeGreaterThanOrEqual(4);
    expect(b.start[b.count]).toBe(spheres.length);
    const seen = new Set<number>();
    for (let k = 0; k < b.count; k++)
      for (let j = b.start[k]; j < b.start[k + 1]; j++) {
        const i = b.items[j];
        expect(seen.has(i)).toBe(false);
        seen.add(i);
        expect(b.binOf[i]).toBe(k);
        const s = spheres[i];
        if (k === large) continue;
        for (let a = 0; a < 3; a++) {
          expect(b.box[k * 6 + a]).toBeLessThanOrEqual(s[a] - s[3]);
          expect(b.box[k * 6 + 3 + a]).toBeGreaterThanOrEqual(s[a] + s[3]);
        }
      }
    expect(seen.size).toBe(spheres.length);
    for (let i = 0; i < 300; i += 50) expect(b.binOf[i]).toBe(large);
    expect(b.binOf[300]).toBe(large); // NaN: never binned by position
    expect(buildChunkBins([]).start[0]).toBe(0);
    // a far outlier (a backdrop ring 3 km out) neither coarsens the grid nor multiplies its bins
    const far = buildChunkBins([...spheres, [3000, 2500, 0, 2]]);
    expect(far.size).toBeCloseTo(b.size, 1);
    expect(far.count).toBeLessThanOrEqual(b.count + 2);
    expect(far.binOf[301]).toBe(far.count - 1);
    // a huge map: at most 64 bins along an axis
    const wide = buildChunkBins(spheres.map((s) => [s[0] * 1000, s[1] * 1000, s[2], s[3]]));
    expect(wide.count).toBeLessThanOrEqual(64 * 64 + 1);
  });

  it('boxOutside and groupReach', () => {
    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    cam.position.set(0, 0, 0);
    cam.lookAt(0, 0, -1);
    cam.updateMatrixWorld();
    const f = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
    );
    const box = Float64Array.from([-1, -1, -11, 1, 1, -9, -1, -1, 9, 1, 1, 11]);
    expect(boxOutside(f.planes, box, 0)).toBe(false); // in front
    expect(boxOutside(f.planes, box, 6)).toBe(true); // behind
    const sp = Float32Array.from([1, 0, 0, 0.5, -2, 0, 0, 1]);
    expect(groupReach([0, 0, 0, 3], sp, 2)).toBeCloseTo(1, 6);
    expect(groupReach([0, 0, 0, 3], Float32Array.from([Number.NaN, 0, 0, 1]), 1)).toBe(Infinity);
  });

  it.each([1, 2, 3])(
    'leaves chunks outside the view, finishes them for other views: same as the full pass (seed %i)',
    (seed) => {
      const res = runCullCheck(randomMap(seed, { wideChunks: true }), mapRoot(), BOUNDS, {
        steps: 400,
        seed: seed * 31,
      });
      expect(res.mismatches).toEqual([]);
      expect(res.meanChunksDeferred ?? 0).toBeGreaterThan(10);
      expect(res.finishes ?? 0).toBeGreaterThan(20);
      expect(res.meanGroupsInside ?? 0).toBeGreaterThan(0);
    },
  );

  it('cullBins / cullInside off: the unit 106 paths still draw what the full pass draws', () => {
    cullGridFlags.bins = false;
    cullGridFlags.inside = false;
    const res = runCullCheck(randomMap(4), mapRoot(), BOUNDS, { steps: 300, seed: 5 });
    expect(res.mismatches).toEqual([]);
    expect(res.meanChunksDeferred ?? 0).toBe(0);
    expect(res.meanGroupsInside ?? 0).toBe(0);
    expect(res.meanChunksVisited).toBeLessThan(res.chunks);
  });

  it('prepareRender finishes the left chunks for another view, not for its own view or a hidden map', () => {
    const a = randomMap(17, { wideChunks: true });
    const b = cloneCuller(a);
    const root = mapRoot();
    const world = root.parent as THREE.Object3D;
    const cam = new THREE.PerspectiveCamera(60, 1.6, 0.05, 1000);
    world.add(cam); // the position is in the replay frame: replay (x, y, z) → three (x, z, −y)
    const view = {
      camera: cam,
      root,
      clipZ: Infinity,
      maxDrawDistance: 600,
      lodBias: 1,
      showBreakables: true,
    };
    const look = (x: number, y: number, tx: number, ty: number) => {
      cam.position.set(x, 3, -y);
      cam.lookAt(tx, 3, -ty);
      world.updateMatrixWorld(true);
    };
    const pass = () => {
      a.update(view);
      cullGridFlags.on = false;
      b.update(view);
      cullGridFlags.on = true;
    };
    look(96, 96, 190, 96);
    pass();
    look(96, 96.05, 0, 96); // turn around: what was in view before is behind now
    pass();
    expect(a.gridStats.binned).toBe(true);
    const left = a.chunks.map((_, i) => i).filter((i) => a.isDeferred(i));
    expect(left.length).toBeGreaterThan(10);
    // the camera the pass ran for: nothing to do
    expect(a.prepareRender(cam)).toBe(false);
    expect(a.isDeferred(left[0])).toBe(true);
    // what the view draws already matches; the left chunks are stale
    expect(cullDiff(a, b, 20, true)).toEqual([]);
    // the map hidden (the minimap's live pass over its tiles): nothing drawn, nothing to do
    root.visible = false;
    const top = new THREE.OrthographicCamera(-40, 40, 40, -40, 0.1, 500);
    world.add(top);
    top.position.set(96, 60, -96);
    top.lookAt(96, 0, -96);
    world.updateMatrixWorld(true);
    expect(a.prepareRender(top)).toBe(false);
    root.visible = true;
    // another view: finished, now the same as the full pass everywhere
    expect(a.prepareRender(top)).toBe(true);
    expect(left.some((i) => a.isDeferred(i))).toBe(false);
    expect(a.prepareRender(top)).toBe(false); // once
    expect(cullDiff(a, b, 20, true)).toEqual([]);
    expect(cullDiff(a, b)).toEqual([]);
    expect(a.stats.visibleChunks).toBe(b.stats.visibleChunks);
    // the shadow map refresh (sun's view): finished too
    look(96, 96.1, 190, 96);
    pass();
    expect(a.gridStats.chunksDeferred ?? 0).toBeGreaterThan(0);
    expect(a.prepareRender(cam, true)).toBe(true);
    expect(cullDiff(a, b, 20, true)).toEqual([]);
  });

  it('the check sees a left LOD pick that is never finished', () => {
    const a = randomMap(19, { wideChunks: true });
    const b = cloneCuller(a);
    const root = mapRoot();
    const world = root.parent as THREE.Object3D;
    const cam = new THREE.PerspectiveCamera(60, 1.6, 0.05, 1000);
    world.add(cam);
    const view = {
      camera: cam,
      root,
      clipZ: Infinity,
      maxDrawDistance: 600,
      lodBias: 1,
      showBreakables: true,
    };
    cam.position.set(96, 96, 3); // under the world root: the replay frame
    cam.lookAt(190, 3, -96); // a world point: replay (x, y, z) → three (x, z, −y)
    world.updateMatrixWorld(true);
    const pass = () => {
      a.update(view);
      cullGridFlags.on = false;
      b.update(view);
      cullGridFlags.on = true;
    };
    pass();
    expect(cullDiff(a, b)).toEqual([]);
    // coarser LODs everywhere: the full pass re-picks every drawn chunk, the grid copy only those in view
    view.lodBias = 0.05;
    pass();
    const i = a.chunks.findIndex(
      (c, k) => a.isDeferred(k) && c.lod?.level.join() !== b.chunks[k].lod?.level.join(),
    );
    expect(i).toBeGreaterThanOrEqual(0);
    expect(a.chunks[i].mesh.visible).toBe(true); // visibility is never left: other systems read it
    expect(cullDiff(a, b, 20, true)).toEqual([]);
    // skip the finish (as a render wrapper without the hook would): the full compare sees it
    const finish = a.finishDeferred.bind(a);
    a.finishDeferred = () => 0;
    expect(cullDiff(a, b, 200).some((d) => d.startsWith(`chunk ${i} `))).toBe(true);
    a.finishDeferred = finish;
    expect(cullDiff(a, b)).toEqual([]);
  });
});
