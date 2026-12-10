import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChunkLodRt, ChunkRt } from './culling';
import {
  boxInSlab,
  type DepthBatches,
  lod0Content,
  prepassBatchFlags,
  type SegmentRef,
  SLAB_PREPASS_LAYER,
  setDepthSlab,
  setPrepassBatch,
  writeSegment,
} from './depthBatch';
import { addPrepass, FOLIAGE_PREPASS_DEFAULT, PREPASS_LAYER, setFoliagePrepass } from './foliagePrepass';

/** A merged chunk: `quads` quads side by side (4 vertices, 6 indices each). */
function chunk(quads: number, x0: number, side: THREE.Side = THREE.FrontSide): THREE.Mesh {
  const pos = new Float32Array(quads * 12);
  const idx = new Uint16Array(quads * 6);
  for (let q = 0; q < quads; q++) {
    const x = x0 + q;
    pos.set([x, 0, 0, x + 1, 0, 0, x + 1, 1, 0, x, 1, 0], q * 12);
    idx.set(
      [0, 1, 2, 0, 2, 3].map((i) => i + q * 4),
      q * 6,
    );
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  const m = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ side }));
  m.name = `chunk:${x0}`;
  return m;
}

/** Per-item LOD data for a chunk of 2 quads: item 0 = quad 0 (L0 2 tris, L1 1 tri), quad 1 fixed. */
function lodOf(mesh: THREE.Mesh): ChunkLodRt {
  const data = {
    fixed: new Uint16Array([4, 5, 6, 4, 6, 7]),
    ranges: new Uint16Array([0, 1, 2, 0, 2, 3, 0, 1, 2]),
    start: new Uint32Array([0, 6]),
    count: new Uint32Array([6, 3]),
    levels: 2,
    sphere: new Float32Array([0.5, 0.5, 0, 1]),
    dist: new Float32Array([4]),
    items: 1,
  };
  const dyn = new THREE.BufferAttribute(new Uint16Array(12), 1);
  return {
    data,
    level: new Uint8Array(1).fill(255),
    lod0: mesh.geometry.index as THREE.BufferAttribute,
    dyn,
    len: 0,
  };
}

interface Fake {
  renderer: THREE.WebGLRenderer;
  opaque: { object: THREE.Object3D }[];
  draws: { count: number; offset: number }[];
  multi: number[][];
}

function fakeRenderer(withMulti: boolean): Fake {
  const opaque: { object: THREE.Object3D }[] = [];
  const draws: { count: number; offset: number }[] = [];
  const multi: number[][] = [];
  const info = { render: { frame: 0, calls: 0, triangles: 0 }, update: vi.fn() };
  const gl = {
    TRIANGLES: 4,
    UNSIGNED_INT: 5125,
    drawElements: (_m: number, count: number, _t: number, offset: number) => draws.push({ count, offset }),
  };
  const ext = {
    multiDrawElementsWEBGL: (
      _m: number,
      counts: Int32Array,
      _co: number,
      _t: number,
      offs: Int32Array,
      _oo: number,
      n: number,
    ) => multi.push([...counts.subarray(0, n), ...offs.subarray(0, n)]),
  };
  const renderer = {
    info,
    renderLists: { get: () => ({ opaque }) },
    getContext: () => gl,
    extensions: { has: () => withMulti, get: () => ext },
  } as unknown as THREE.WebGLRenderer;
  return { renderer, opaque, draws, multi };
}

function setup(chunks: THREE.Mesh[], lods: Map<THREE.Mesh, ChunkLodRt> = new Map()) {
  const root = new THREE.Group();
  for (const c of chunks) {
    root.add(c);
    addPrepass(c);
  }
  const set = root.userData.r6DepthBatches as DepthBatches;
  const culler = { chunks: chunks.map((mesh) => ({ mesh, lod: lods.get(mesh) }) as ChunkRt) };
  return { root, set, culler };
}

/** One render: the opaque list holds `drawn`; returns the batch meshes' draw ranges. */
function render(
  f: Fake,
  set: DepthBatches,
  drawn: THREE.Mesh[],
  listed = true,
  cam: THREE.Camera = new THREE.PerspectiveCamera(),
) {
  f.opaque.length = 0;
  if (listed) for (const b of set.batches) f.opaque.push({ object: b.mesh });
  for (const c of drawn) f.opaque.push({ object: c });
  (f.renderer.info.render as { frame: number }).frame++;
  const scene = new THREE.Scene();
  return set.batches.map((b) => {
    const m = b.mesh;
    m.onBeforeRender(
      f.renderer,
      scene,
      cam,
      m.geometry,
      m.material as THREE.Material,
      null as unknown as THREE.Group,
    );
    const first = { start: m.geometry.drawRange.start, count: m.geometry.drawRange.count };
    m.onAfterRender(
      f.renderer,
      scene,
      cam,
      m.geometry,
      m.material as THREE.Material,
      null as unknown as THREE.Group,
    );
    return first;
  });
}

afterEach(() => {
  setPrepassBatch(true);
  setFoliagePrepass(FOLIAGE_PREPASS_DEFAULT);
});

describe('chunk depth batches', () => {
  it('wait for the culler, then cover every chunk with one segment each and hide their children', () => {
    const a = chunk(2, 0);
    const b = chunk(3, 10);
    // the chunk's own hook keeps running; the build trigger wraps it until the build
    let own = 0;
    const ownHook = () => {
      own++;
    };
    a.onBeforeRender = ownHook;
    const { root, set, culler } = setup([a, b]);
    const drawChunk = () =>
      a.onBeforeRender(
        null as unknown as THREE.WebGLRenderer,
        new THREE.Scene(),
        new THREE.PerspectiveCamera(),
        a.geometry,
        a.material as THREE.Material,
        null as unknown as THREE.Group,
      );
    // a chunk render in any view builds, once the culler exists (load finished)
    drawChunk();
    expect([set.built, own]).toEqual([false, 1]);
    root.userData.culler = culler;
    drawChunk();
    expect([set.built, own]).toEqual([true, 2]);
    expect(a.onBeforeRender).toBe(ownHook);
    expect(set.build()).toBe(true);
    expect(set.batches.length).toBe(1);
    const batch = set.batches[0];
    expect(batch.dynamic).toBe(false);
    // the main camera's layer, and the one the overhead camera takes them on (unit 118)
    expect(batch.mesh.layers.mask).toBe((1 << PREPASS_LAYER) | (1 << SLAB_PREPASS_LAYER));
    expect(batch.mesh.renderOrder).toBe(-1);
    expect((batch.mesh.material as THREE.MeshBasicMaterial).colorWrite).toBe(false);
    expect(batch.mesh.material).toBe(a.children[0] && (a.children[0] as THREE.Mesh).material);
    // positions: a's 8 vertices, then b's 12; b's segment rebased by 8
    const pos = batch.mesh.geometry.attributes.position.array as Float32Array;
    expect(pos.length).toBe(20 * 3);
    expect(Array.from(pos.subarray(8 * 3, 8 * 3 + 3))).toEqual([10, 0, 0]);
    const idx = batch.index.array as Uint32Array;
    expect(Array.from(idx.subarray(12, 18))).toEqual([8, 9, 10, 8, 10, 11]);
    expect(a.children[0].visible).toBe(false);
    expect(b.children[0].visible).toBe(false);
    expect(set.stats.members).toBe(2);
    expect(set.stats.gpuBytes).toBe(20 * 12 + 30 * 4);
  });

  it('draws exactly the chunks three draws in colour, contiguous segments in one range', () => {
    const cs = [chunk(1, 0), chunk(1, 2), chunk(1, 4)];
    const { root, set, culler } = setup(cs);
    root.userData.culler = culler;
    set.build();
    const f = fakeRenderer(true);
    // all three: one range through three's own draw, nothing extra
    expect(render(f, set, cs)).toEqual([{ start: 0, count: 18 }]);
    expect(f.multi.length).toBe(0);
    // the middle one is culled: two ranges, the second in one multi-draw call (byte offsets)
    expect(render(f, set, [cs[0], cs[2]])).toEqual([{ start: 0, count: 6 }]);
    expect(f.multi).toEqual([[6, 12 * 4]]);
    expect(set.stats.drawn).toBe(2);
    expect(set.stats.ranges).toBe(2);
    // none: an empty range
    expect(render(f, set, [])).toEqual([{ start: 0, count: 0 }]);
    // without WEBGL_multi_draw: a plain loop of draws
    const g = fakeRenderer(false);
    render(g, set, [cs[0], cs[2]]);
    expect(g.draws).toEqual([{ count: 6, offset: 48 }]);
    // a list that does not hold the batch is another render's (nested): no depth from it
    f.multi.length = 0;
    expect(render(f, set, cs, false)).toEqual([{ start: 0, count: 0 }]);
    expect(f.multi.length).toBe(0);
  });

  it('not built while the switch is off: the children keep drawing, the captures are dropped', () => {
    const c = chunk(1, 0);
    const { root, set, culler } = setup([c]);
    root.userData.culler = culler;
    setPrepassBatch(false);
    expect(set.build()).toBe(true);
    expect(set.batches.length).toBe(0);
    expect(set.stats.skipped).toBe(1);
    setPrepassBatch(true);
    expect(c.children[0].visible).toBe(true);
  });

  it('per-item LOD chunks: the segment follows the culler’s dynamic index and draw range', () => {
    const c = chunk(2, 0);
    const lod = lodOf(c);
    const { root, set, culler } = setup([c], new Map([[c, lod]]));
    root.userData.culler = culler;
    set.build();
    const batch = set.batches[0];
    expect(batch.dynamic).toBe(true);
    const f = fakeRenderer(true);
    // still on its LOD0 index: the LOD0 content as built
    expect(render(f, set, [c])).toEqual([{ start: 0, count: 12 }]);
    // the culler switches it to its dynamic index at level 1: fixed + item 0's level-1 range
    (lod.dyn.array as Uint16Array).set([4, 5, 6, 4, 6, 7, 0, 1, 2]);
    lod.dyn.needsUpdate = true;
    c.geometry.setIndex(lod.dyn);
    c.geometry.setDrawRange(0, 9);
    const v0 = batch.index.version;
    expect(render(f, set, [c])).toEqual([{ start: 0, count: 9 }]);
    expect(Array.from((batch.index.array as Uint32Array).subarray(0, 9))).toEqual([
      4, 5, 6, 4, 6, 7, 0, 1, 2,
    ]);
    expect(batch.index.version).toBe(v0 + 1);
    expect(batch.index.updateRanges).toEqual([{ start: 0, count: 9 }]);
    // unchanged: no rewrite
    render(f, set, [c]);
    expect(batch.index.version).toBe(v0 + 1);
    expect(set.stats.rewrites).toBe(1);
    // back on LOD0 (static shadow pass, gameLod 0): rebuilt from the LOD data
    c.geometry.setIndex(lod.lod0);
    c.geometry.setDrawRange(0, Number.POSITIVE_INFINITY);
    expect(render(f, set, [c])).toEqual([{ start: 0, count: 12 }]);
    expect(Array.from((batch.index.array as Uint32Array).subarray(0, 12)).sort()).toEqual(
      Array.from(lod0Content(lod.data)).sort(),
    );
  });

  it('switches: the per-chunk children come back when the batch or the chunk pre-pass is off', () => {
    const c = chunk(1, 0);
    const { root, set, culler } = setup([c]);
    root.userData.culler = culler;
    root.parent = new THREE.Scene(); // a live map
    set.build();
    const kid = c.children[0];
    const batch = set.batches[0].mesh;
    expect([kid.visible, batch.visible]).toEqual([false, true]);
    setPrepassBatch(false);
    expect(prepassBatchFlags.on).toBe(false);
    expect([kid.visible, batch.visible]).toEqual([true, false]);
    setFoliagePrepass(0);
    expect([kid.visible, batch.visible]).toEqual([false, false]);
    setPrepassBatch(true);
    setFoliagePrepass(FOLIAGE_PREPASS_DEFAULT);
    expect([kid.visible, batch.visible]).toEqual([false, true]);
  });

  it('separate batches per side; chunks whose arrays were released or that moved stay with their children', () => {
    const front = chunk(1, 0);
    const both = chunk(1, 2, THREE.DoubleSide);
    const released = chunk(1, 4);
    (released.geometry.attributes.position as unknown as { array: null }).array = null;
    const moved = chunk(1, 6);
    moved.matrix.makeTranslation(0, 0, 1);
    const { root, set, culler } = setup([front, both, released, moved]);
    root.userData.culler = culler;
    set.build();
    expect(set.batches.map((b) => (b.mesh.material as THREE.Material).side)).toEqual([
      THREE.FrontSide,
      THREE.DoubleSide,
    ]);
    expect(set.stats.skipped).toBe(2);
    expect(released.children[0].visible).toBe(true);
    expect(moved.children[0].visible).toBe(true);
  });

  it('segments and LOD0 content', () => {
    const dst = new Uint32Array(5);
    writeSegment(dst, 1, new Uint16Array([9, 0, 1, 2]), 1, 3, 100);
    expect(Array.from(dst)).toEqual([0, 100, 101, 102, 0]);
    const c = chunk(2, 0);
    expect(Array.from(lod0Content(lodOf(c).data))).toEqual([4, 5, 6, 4, 6, 7, 0, 1, 2, 0, 2, 3]);
  });
});

describe('unit 118: depth slab and shared segments', () => {
  /** A one-quad chunk at height `z` (local z = camera depth −z for a camera at the origin looking down −z). */
  function chunkAt(x0: number, z: number): THREE.Mesh {
    const c = chunk(1, x0);
    c.geometry.translate(0, 0, z);
    c.geometry.computeBoundingBox();
    c.geometry.computeBoundingSphere();
    return c;
  }

  it('boxInSlab: the box reaches into the camera-depth range', () => {
    const box = new THREE.Box3(new THREE.Vector3(-1, -1, -6), new THREE.Vector3(1, 1, -4));
    // camera at the origin looking down −z: depth = −z, the box spans depths 4 … 6
    expect(boxInSlab(box, 0, 0, 1, 0, 3, 10)).toBe(true);
    expect(boxInSlab(box, 0, 0, 1, 0, 5.5, 10)).toBe(true);
    expect(boxInSlab(box, 0, 0, 1, 0, 6.5, 10)).toBe(false);
    expect(boxInSlab(box, 0, 0, 1, 0, 0, 3.9)).toBe(false);
    // the camera 10 m further back: depths 14 … 16
    expect(boxInSlab(box, 0, 0, 1, -10, 13, 15)).toBe(true);
    expect(boxInSlab(box, 0, 0, 1, -10, 0, 13)).toBe(false);
  });

  it('a camera with a slab gets depth only for the chunks reaching into it; others are unaffected', () => {
    const cs = [chunkAt(0, 0), chunkAt(2, -5), chunkAt(4, -20)];
    const { root, set, culler } = setup(cs);
    root.userData.culler = culler;
    set.build();
    const f = fakeRenderer(true);
    const ortho = new THREE.OrthographicCamera();
    ortho.updateMatrixWorld();
    setDepthSlab(ortho, { near: 3, far: 10 });
    // only the middle chunk (depth 5): segment 6 … 12
    expect(render(f, set, cs, true, ortho)).toEqual([{ start: 6, count: 6 }]);
    expect(set.stats.slabSkipped).toBe(2);
    // another camera: every drawn chunk
    expect(render(f, set, cs)).toEqual([{ start: 0, count: 18 }]);
    expect(set.stats.slabSkipped).toBe(0);
    // the camera moved 20 m up (along +z): depths 20, 25, 40 → the first two
    ortho.position.set(0, 0, 20);
    ortho.updateMatrixWorld();
    setDepthSlab(ortho, { near: 15, far: 30 });
    expect(render(f, set, cs, true, ortho)).toEqual([{ start: 0, count: 12 }]);
    // cleared: all again
    setDepthSlab(ortho, null);
    expect(render(f, set, cs, true, ortho)).toEqual([{ start: 0, count: 18 }]);
  });

  it('segmentFor: a covered chunk’s segment and count for another draw over the batch buffers', () => {
    const cs = [chunk(1, 0), chunk(2, 2)];
    const other = chunk(1, 9);
    const { root, set, culler } = setup(cs);
    expect(set.live).toBe(false);
    root.userData.culler = culler;
    set.build();
    expect(set.live).toBe(true);
    const ref: SegmentRef = { batch: -1, seg: 0, cap: 0 };
    expect(set.segmentFor(cs[1], ref)).toBe(12);
    expect(ref).toEqual({ batch: 0, seg: 6, cap: 12 });
    expect(set.batchGeometry(ref.batch)).toBe(set.batches[0].mesh.geometry);
    // the chunk's draw range limits it
    cs[1].geometry.setDrawRange(0, 6);
    expect(set.segmentFor(cs[1], ref)).toBe(0); // static chunk: the segment cannot follow a new range
    cs[1].geometry.setDrawRange(0, Number.POSITIVE_INFINITY);
    expect(set.segmentFor(other, ref)).toBe(0);
    // the map unloaded (its root cleared): the buffers are gone
    root.clear();
    expect(set.live).toBe(false);
  });
});
