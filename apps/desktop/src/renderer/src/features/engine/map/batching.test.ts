import { mulberry32 } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { analyzeMesh } from './attributes';
import { chooseChunking, DEFAULT_PLAN, mergeItems, type PlacementInfo, planBatches } from './batching';
import { MapRaycaster } from './raycast';

/** One triangle in the XY plane facing +Z: (0,0,0) (1,0,0) (0,1,0). */
const TRI = {
  pos: Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0]),
  nrm: Float32Array.from([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  uv: Float32Array.from([0, 0, 1, 0, 0, 1]),
  index: Uint16Array.from([0, 1, 2]),
};

function placement(index: number, mats: number[][], tris = 1, lods = 1, cell?: number): PlacementInfo {
  const sub = { start: 0, count: 3, slot: 0, minV: 0, maxV: 2 };
  return {
    index,
    mesh: {
      id: index,
      lods: Array.from({ length: lods }, () => ({ submeshes: [sub], tris })),
      lod0Tris: tris,
      center: [0.5, 0.5, 0],
      half: [0.5, 0.5, 0],
    },
    matrices: Float32Array.from(mats.flat()),
    count: mats.length,
    category: 'main',
    materials: [0],
    cell,
  };
}

const translate = (x: number, y: number, z: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];

describe('batching plan', () => {
  it('instances repeated / LOD meshes, merges singletons and tiny repeats', () => {
    const single = placement(0, [translate(0, 0, 0)], 100);
    const big = placement(1, [translate(0, 0, 0)], 50_000);
    const tiny = placement(2, [translate(0, 0, 0), translate(1, 0, 0)], 12);
    const lod = placement(3, [translate(0, 0, 0), translate(1, 0, 0)], 12, 2);
    const props = placement(
      4,
      Array.from({ length: 50 }, (_, i) => translate(i, 0, 0)),
      400,
    );
    const plan = planBatches([single, big, tiny, lod, props]);
    expect(plan.merged.map((p) => p.index).sort()).toEqual([0, 2]);
    expect(plan.instanced.map((p) => p.index).sort()).toEqual([1, 3, 4]);
  });

  it('demotes cheap groups to merging when over the instanced draw budget', () => {
    const groups = Array.from({ length: 40 }, (_, i) =>
      placement(i, [translate(0, 0, 0), translate(1, 0, 0), translate(2, 0, 0)], 100 + i * 10),
    );
    const plan = planBatches(groups, { ...DEFAULT_PLAN, instancedDrawBudget: 10 });
    expect(plan.instancedDraws).toBeLessThanOrEqual(10);
    expect(plan.instanced.length).toBe(10);
    // the most expensive to duplicate stay instanced
    expect(Math.min(...plan.instanced.map((p) => p.index))).toBe(30);
    expect(plan.duplicateTris).toBeGreaterThan(0);
  });

  it('chunks by manifest cell when available, else by an adaptive grid', () => {
    const a = placement(0, [translate(0, 0, 0)], 1, 1, 7);
    const b = placement(1, [translate(500, 0, 0)], 1, 1, 8);
    expect(chooseChunking([a, b], 100).mode).toBe('manifest');
    expect(chooseChunking([a, b], 100).groups.size).toBe(2);
    const c = placement(2, [translate(0, 0, 0)], 1);
    const d = placement(3, [translate(500, 0, 0)], 1);
    const grid = chooseChunking([c, d], 100);
    expect(grid.mode).toBe('grid');
    expect(grid.groups.size).toBe(2); // far apart → separate cells
    expect(chooseChunking([c, d], 1).groups.size).toBe(1); // budget forces one chunk
  });

  it('splits the heaviest materials spatially when only one chunk per material fits', () => {
    // 50 light materials at two far-apart spots + one heavy material at four spots
    const light = Array.from({ length: 50 }, (_, i) => {
      const p = placement(i, [translate(0, 0, 0), translate(1000, 0, 0)], 1);
      p.materials = [i];
      return p;
    });
    const heavy = placement(
      50,
      [0, 1000, 2000, 3000].map((x) => translate(x, 0, 0)),
      1000,
    );
    heavy.materials = [99];
    heavy.mesh.lods[0].submeshes = [{ start: 0, count: 3000, slot: 0, minV: 0, maxV: 2 }];
    const ch = chooseChunking([...light, heavy], 60);
    expect(ch.mode).toBe('mixed');
    expect(ch.draws).toBeLessThanOrEqual(60);
    expect(ch.groups.size).toBe(ch.draws);
    const heavyChunks = [...ch.groups.values()].filter((g) => g.material === 99);
    expect(heavyChunks.length).toBe(4);
    // every item lands in exactly one chunk
    const total = [...ch.groups.values()].reduce((n, g) => n + g.items.length, 0);
    expect(total).toBe(50 * 2 + 4);
  });
});

describe('mergeItems', () => {
  const decode = () => TRI;
  it('bakes transforms, rotates normals and keeps winding for mirrored instances', () => {
    const rot = new THREE.Matrix4()
      .makeRotationX(Math.PI / 2)
      .setPosition(10, 0, 0)
      .toArray();
    const mirror = new THREE.Matrix4().makeScale(-1, 1, 1).toArray();
    const p = placement(0, [rot, mirror], 1);
    const sub = p.mesh.lods[0].submeshes[0];
    const data = mergeItems(
      'k',
      { material: 0, category: 'main', cell: 0 },
      [
        { p, inst: 0, sub, material: 0 },
        { p, inst: 1, sub, material: 0 },
      ],
      decode,
    );
    expect(data.positions.length).toBe(18);
    // rotated: (0,1,0) → (10,0,1); normal +Z → −Y
    expect([...data.positions.slice(6, 9)].map((v) => Math.round(v * 1000) / 1000)).toEqual([10, 0, 1]);
    expect([data.normals[0], data.normals[1], data.normals[2]]).toEqual([0, -127, 0]);
    // mirrored triangle: normal still +Z (the cofactor transform), winding swapped so it still faces +Z
    // normals are snorm8×4 per vertex; the mirrored instance starts at vertex 3
    expect([data.normals[12], data.normals[13], data.normals[14]]).toEqual([0, 0, 127]);
    const i = data.index;
    const v = (k: number) => new THREE.Vector3().fromArray(data.positions, k * 3);
    const n = new THREE.Vector3()
      .subVectors(v(i[4]), v(i[3]))
      .cross(new THREE.Vector3().subVectors(v(i[5]), v(i[3])));
    expect(n.z).toBeGreaterThan(0);
    const wantMin = [-1, 0, 0];
    for (let k = 0; k < 3; k++) expect(data.min[k]).toBeCloseTo(wantMin[k], 6);
  });
});

describe('analyzeMesh', () => {
  it('drops ranges past the index buffer and indices past the vertex count', () => {
    const index = Uint16Array.from([0, 1, 2, 2, 1, 9]);
    const a = analyzeMesh(
      {
        id: 0,
        vertexCount: 3,
        attributes: { position: { view: { buffer: 0, byteOffset: 0, byteLength: 36 }, format: 'f32x3' } },
        index: { view: { buffer: 0, byteOffset: 0, byteLength: 12 }, type: 'u16' },
        lods: [
          {
            submeshes: [
              { start: 0, count: 3, slot: 0 },
              { start: 3, count: 3, slot: 1 },
              { start: 6, count: 3, slot: 2 },
            ],
          },
        ],
        bounds: { min: [0, 0, 0], max: [1, 1, 0] },
      },
      index,
    );
    expect(a.dropped).toBe(2);
    expect(a.lods[0].submeshes).toEqual([{ start: 0, count: 3, slot: 0, minV: 0, maxV: 2 }]);
  });
});

describe('MapRaycaster', () => {
  it('matches brute force over many instances', () => {
    const rnd = mulberry32(5);
    const geom = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
    const idx = new Uint32Array(geom.attributes.position.count).map((_, i) => i);
    geom.setIndex(new THREE.BufferAttribute(idx, 1));
    const n = 300;
    const mats = new Float32Array(n * 16);
    const boxes = new Float32Array(n * 6);
    const meshes: THREE.Mesh[] = [];
    for (let i = 0; i < n; i++) {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(rnd() * 60 - 30, rnd() * 60 - 30, rnd() * 10),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, rnd() * 6)),
        new THREE.Vector3(1, 1, 1).multiplyScalar(0.5 + rnd()),
      );
      m.toArray(mats, i * 16);
      const b = new THREE.Box3()
        .setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1))
        .applyMatrix4(m);
      boxes.set([...b.min.toArray(), ...b.max.toArray()], i * 6);
      const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(m);
      mesh.matrixWorld.copy(m);
      meshes.push(mesh);
    }
    const items = Array.from({ length: n }, (_, i) => ({
      mesh: 0,
      placement: i,
      matrices: mats,
      offset: i * 16,
    }));
    const rc = new MapRaycaster(items, boxes, () => geom.clone());
    const ref = new THREE.Raycaster();
    for (let k = 0; k < 200; k++) {
      const o: [number, number, number] = [rnd() * 80 - 40, rnd() * 80 - 40, rnd() * 20 - 5];
      const d: [number, number, number] = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
      const hit = rc.raycast(o, d, 100);
      ref.set(new THREE.Vector3(...o), new THREE.Vector3(...d).normalize());
      ref.far = 100;
      const want = ref.intersectObjects(meshes, false)[0];
      if (!want) expect(hit).toBeNull();
      else expect(hit?.distance).toBeCloseTo(want.distance, 4);
    }
    expect(rc.ready).toBe(true);
  });
});
