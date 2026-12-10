import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { mapLoadTuning } from '../mapTuning';
import {
  applyLaunchChunk,
  buildChunkSubmit,
  type ChunkSubmit,
  chunkSubmitFlags,
  collapseOpaque,
  installChunkSubmit,
} from './chunkSubmit';
import type { ChunkLodRt, ChunkRt } from './culling';
import type { DepthBatches } from './depthBatch';
import { addPrepass } from './foliagePrepass';

interface Item {
  object: THREE.Object3D;
  geometry: THREE.BufferGeometry | null;
  material: THREE.Material;
  group: unknown;
}

interface Run {
  start: number;
  count: number;
  r6Members: THREE.Object3D[];
  offsets: Int32Array;
  counts: Int32Array;
  extra: number;
  extraIndices: number;
}

/**
 * Chunks sharing one vertex array (`quads[i]` quads each, 4 vertices and 6 indices a quad), as mapLoader builds
 * them from ./chunkShare.ts: shared attributes, own index rebased onto the shared vertices.
 */
function sharedChunks(quads: number[], material: THREE.Material = new THREE.MeshStandardMaterial()) {
  const nv = quads.reduce((a, q) => a + q * 4, 0);
  const pos = new THREE.BufferAttribute(new Float32Array(nv * 3), 3);
  const nrm = new THREE.BufferAttribute(new Int8Array(nv * 4), 4, true);
  const root = new THREE.Group();
  const meshes: THREE.Mesh[] = [];
  let vb = 0;
  for (const q of quads) {
    const idx = new Uint16Array(q * 6);
    for (let k = 0; k < q; k++)
      idx.set(
        [0, 1, 2, 0, 2, 3].map((i) => vb + k * 4 + i),
        k * 6,
      );
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', pos);
    g.setAttribute('normal', nrm);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.userData.r6Share = { group: 0, vbase: vb, nv: q * 4 };
    const m = new THREE.Mesh(g, material);
    m.matrixAutoUpdate = false;
    m.name = `chunk:${meshes.length}`;
    root.add(m);
    meshes.push(m);
    vb += q * 4;
  }
  return { root, meshes, material };
}

const item = (m: THREE.Mesh, material = m.material as THREE.Material): Item => ({
  object: m,
  geometry: m.geometry,
  material,
  group: null,
});

function rts(meshes: THREE.Mesh[], lods = new Map<THREE.Mesh, ChunkLodRt>()): ChunkRt[] {
  return meshes.map(
    (mesh) =>
      ({ mesh, lod: lods.get(mesh), category: 'main', cell: 0, sphere: [0, 0, 0, 1], minZ: 0 }) as ChunkRt,
  );
}

interface GlCall {
  op: string;
  args: unknown[];
}

interface Fake {
  gl: unknown;
  renderer: THREE.WebGLRenderer;
  calls: GlCall[];
  bound: () => unknown;
}

/** A recording GL context and a renderer around it (`from`: the same context, another renderer). */
function fakeGl(withMulti: boolean, from?: Fake): Fake {
  if (from) {
    const renderer = {
      info: from.renderer.info,
      getContext: () => from.gl,
      extensions: { has: () => withMulti, get: () => null },
    } as unknown as THREE.WebGLRenderer;
    return { ...from, renderer };
  }
  const calls: GlCall[] = [];
  let bound: unknown = 'own-index';
  const rec =
    (op: string) =>
    (...args: unknown[]) => {
      calls.push({ op, args });
    };
  const gl = {
    TRIANGLES: 4,
    UNSIGNED_INT: 5125,
    UNSIGNED_SHORT: 5123,
    ELEMENT_ARRAY_BUFFER: 34963,
    ELEMENT_ARRAY_BUFFER_BINDING: 34965,
    STATIC_DRAW: 35044,
    DYNAMIC_DRAW: 35048,
    getParameter: () => bound,
    createBuffer: () => ({ buf: calls.length }),
    bindBuffer: (_t: number, b: unknown) => {
      bound = b;
      calls.push({ op: 'bind', args: [b] });
    },
    bufferData: (_t: number, data: ArrayBufferView) =>
      calls.push({ op: 'data', args: [Array.from(data as Uint16Array)] }),
    bufferSubData: (_t: number, off: number, data: ArrayBufferView) =>
      calls.push({ op: 'sub', args: [off, Array.from(data as Uint16Array)] }),
    drawElements: rec('draw'),
    deleteBuffer: rec('delete'),
    isContextLost: () => false,
  };
  const ext = {
    multiDrawElementsWEBGL: (
      _m: number,
      counts: Int32Array,
      _co: number,
      type: number,
      offs: Int32Array,
      _oo: number,
      n: number,
    ) =>
      calls.push({
        op: 'multi',
        args: [type, Array.from(counts.subarray(0, n)), Array.from(offs.subarray(0, n))],
      }),
  };
  const info = { render: { frame: 0, calls: 0, triangles: 0 }, update: () => info.render.calls++ };
  const renderer = {
    info,
    getContext: () => gl,
    extensions: { has: () => withMulti, get: () => ext },
  } as unknown as THREE.WebGLRenderer;
  return { gl, renderer, calls, bound: () => bound };
}

/** three's renderObject tail for a list: each item's onAfterRender with its group. */
function drawList(renderer: THREE.WebGLRenderer, items: Item[]) {
  for (const it of items)
    it.object.onAfterRender(
      renderer,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      it.geometry as THREE.BufferGeometry,
      it.material,
      it.group as THREE.Group,
    );
}

let built: ChunkSubmit[] = [];
function build(root: THREE.Object3D, chunks: ChunkRt[]) {
  const s = buildChunkSubmit(root, chunks);
  built.push(s);
  return s;
}

afterEach(() => {
  chunkSubmitFlags.on = true;
  mapLoadTuning.chunkShare = true;
  for (const s of built) s.dispose();
  built = [];
});

describe('chunk multi-draw', () => {
  it('one batch per shared group, segments holding each chunk’s LOD0 index', () => {
    const { root, meshes } = sharedChunks([1, 2, 1]);
    const lone = sharedChunks([1]).meshes[0]; // a group of one: no batch
    root.add(lone);
    const s = build(root, rts([...meshes, lone]));
    expect(s.stats.batches).toBe(1);
    expect(s.stats.members).toBe(3);
    expect(s.stats.indices).toBe(24);
    expect(s.stats.gpuBytes).toBe(48);
    expect(s.stats.sharedVertices).toBe(16);
    expect(meshes[0].onAfterRender).not.toBe(THREE.Object3D.prototype.onAfterRender);
    expect(lone.onAfterRender).toBe(THREE.Object3D.prototype.onAfterRender);
  });

  it('a run of a material’s chunks draws through its first item: same order, contiguous segments merged', () => {
    const { root, meshes } = sharedChunks([1, 1, 1, 1]);
    build(root, rts(meshes));
    const other = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    // three's order (near to far): 2, 3, other, 0, 1 → runs [2, 3] and [0, 1]
    const list = {
      opaque: [item(meshes[2]), item(meshes[3]), item(other), item(meshes[0]), item(meshes[1])],
    };
    collapseOpaque(list);
    expect(list.opaque.map((i) => i.object)).toEqual([meshes[2], other, meshes[0]]);
    const r1 = list.opaque[0].group as Run;
    expect([r1.start, r1.count]).toEqual([0, 6]); // the first chunk's own range, as three draws it
    expect(r1.r6Members).toEqual([meshes[2], meshes[3]]);
    expect([r1.extra, Array.from(r1.counts.subarray(0, 1)), Array.from(r1.offsets.subarray(0, 1))]).toEqual([
      1,
      [6],
      [18 * 2],
    ]);
    expect(list.opaque[1].group).toBeNull();
    const r2 = list.opaque[2].group as Run;
    expect(r2.r6Members).toEqual([meshes[0], meshes[1]]);
    // the members after the first: chunk 1's segment
    expect([Array.from(r2.counts.subarray(0, 1)), Array.from(r2.offsets.subarray(0, 1))]).toEqual([
      [6],
      [12],
    ]);

    // the draws: three's own draw of the first chunk, then one multi-draw from the batch index, element buffer put back
    const f = fakeGl(true);
    drawList(f.renderer, list.opaque);
    const ops = f.calls.map((c) => c.op);
    // the first batch draw uploads the map's batch indices, then binds this batch's
    expect(ops).toEqual(['bind', 'data', 'bind', 'multi', 'bind', 'bind', 'multi', 'bind']);
    expect(f.calls[1].args[0]).toEqual([
      0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11, 12, 13, 14, 12, 14, 15,
    ]);
    expect(f.calls[3].args).toEqual([5123, [6], [36]]);
    expect(f.bound()).toBe('own-index');
    expect(f.renderer.info.render.calls).toBe(2);

    // three chunks in segment order: one range for the two after the first
    const l2 = { opaque: [item(meshes[1]), item(meshes[2]), item(meshes[3])] };
    collapseOpaque(l2);
    const r3 = l2.opaque[0].group as Run;
    expect([r3.extra, r3.counts[0], r3.offsets[0], r3.extraIndices]).toEqual([1, 12, 24, 12]);
    // without WEBGL_multi_draw: a plain loop of draws
    const g = fakeGl(false, f);
    l2.opaque = [item(meshes[3]), item(meshes[0]), item(meshes[2])];
    collapseOpaque(l2);
    drawList(g.renderer, l2.opaque);
    expect(g.calls.filter((c) => c.op === 'draw').map((c) => c.args.slice(1))).toEqual([
      [6, 5123, 0],
      [6, 5123, 24],
    ]);
  });

  it('leaves alone: other materials, lone chunks, chunks with hooks or groups, and everything when off', () => {
    const { root, meshes } = sharedChunks([1, 1, 1, 1]);
    build(root, rts(meshes));
    const variant = new THREE.MeshStandardMaterial();
    const same = (l: Item[]) => {
      const list = { opaque: [...l] };
      collapseOpaque(list);
      expect(list.opaque).toEqual(l);
      expect(l.every((i) => i.group === null)).toBe(true);
    };
    // a material switch breaks the run
    same([item(meshes[0]), item(meshes[1], variant)]);
    // a chunk with its own onBeforeRender (the pre-pass build trigger) is not merged
    meshes[1].onBeforeRender = () => {};
    same([item(meshes[0]), item(meshes[1])]);
    meshes[1].onBeforeRender = THREE.Object3D.prototype.onBeforeRender;
    // switched off
    chunkSubmitFlags.on = false;
    same([item(meshes[0]), item(meshes[1])]);
  });

  it('a chunk the batch cannot draw keeps its item and starts the next run', () => {
    const { root, meshes } = sharedChunks([1, 1, 1, 1]);
    build(root, rts(meshes));
    // chunk 1 drawn from an index the batch does not hold
    meshes[1].geometry.setIndex(new THREE.BufferAttribute(new Uint16Array([4, 5, 6]), 1));
    const list = { opaque: meshes.map((m) => item(m)) };
    collapseOpaque(list);
    expect(list.opaque.map((i) => i.object)).toEqual([meshes[0], meshes[1], meshes[2]]);
    expect(list.opaque[0].group).toBeNull(); // a run of one: as before
    expect(list.opaque[1].group).toBeNull();
    expect((list.opaque[2].group as Run).r6Members).toEqual([meshes[2], meshes[3]]);
  });

  it('per-item LOD chunks: segments follow the culler’s index, rewritten before the next batch draw', () => {
    const { root, meshes } = sharedChunks([1, 2]);
    const c = meshes[1];
    // chunk 1 (vertices 4…11): item 0 = its first quad (L0 2 tris, L1 1 tri), the second quad fixed
    const dyn = new THREE.BufferAttribute(new Uint16Array(12), 1);
    const lod: ChunkLodRt = {
      data: {
        fixed: new Uint16Array([8, 9, 10, 8, 10, 11]),
        ranges: new Uint16Array([4, 5, 6, 4, 6, 7, 4, 5, 6]),
        start: new Uint32Array([0, 6]),
        count: new Uint32Array([6, 3]),
        levels: 2,
        sphere: new Float32Array(4),
        dist: new Float32Array([4]),
        items: 1,
      },
      level: new Uint8Array(1),
      lod0: c.geometry.index as THREE.BufferAttribute,
      dyn,
      len: 0,
    };
    const s = build(root, rts(meshes, new Map([[c, lod]])));
    // chunk 1: its LOD0 region (12) and a region for the dynamic index (12)
    expect(s.stats.indices).toBe(30);
    const f = fakeGl(true);
    const draw = () => {
      const list = { opaque: [item(meshes[0]), item(c)] };
      collapseOpaque(list);
      drawList(f.renderer, list.opaque);
      return list.opaque[0].group as Run;
    };
    let r = draw();
    expect([r.counts[0], r.offsets[0]]).toEqual([12, 12]);
    // the culler switches chunk 1 to level 1
    (dyn.array as Uint16Array).set([8, 9, 10, 8, 10, 11, 4, 5, 6]);
    dyn.needsUpdate = true;
    c.geometry.setIndex(dyn);
    c.geometry.setDrawRange(0, 9);
    f.calls.length = 0;
    r = draw();
    expect([r.counts[0], r.offsets[0]]).toEqual([9, 36]);
    expect(f.calls.find((x) => x.op === 'sub')?.args).toEqual([36, [8, 9, 10, 8, 10, 11, 4, 5, 6]]);
    expect(s.stats.rewrites).toBe(1);
    // unchanged: no rewrite
    f.calls.length = 0;
    draw();
    expect(f.calls.some((x) => x.op === 'sub')).toBe(false);
    // back on LOD0: its own LOD0 region again (as built: the chunk's own triangle order), nothing rewritten
    c.geometry.setIndex(lod.lod0);
    c.geometry.setDrawRange(0, Number.POSITIVE_INFINITY);
    f.calls.length = 0;
    r = draw();
    expect([r.counts[0], r.offsets[0]]).toEqual([12, 12]);
    expect(f.calls.some((x) => x.op === 'sub')).toBe(false);
  });

  it('the depth pre-pass batch stamps every chunk of a merged item', () => {
    const { root, meshes } = sharedChunks([1, 1, 1]);
    for (const m of meshes) addPrepass(m);
    // the pre-pass captured each chunk's own range of the shared positions
    const depth = root.userData.r6DepthBatches as DepthBatches;
    root.userData.culler = { chunks: rts(meshes) };
    depth.build();
    build(root, rts(meshes));
    expect(depth.batches.length).toBe(1);
    const posLen = depth.batches[0].mesh.geometry.attributes.position.count;
    expect(posLen).toBe(12);
    // chunk 2's depth segment: its indices (8…11) rebased to the batch's vertices (8…11)
    expect(Array.from((depth.batches[0].index.array as Uint32Array).subarray(12, 18))).toEqual([
      8, 9, 10, 8, 10, 11,
    ]);
    const list = { opaque: [{ ...item(depth.batches[0].mesh) }, item(meshes[0]), item(meshes[2])] };
    collapseOpaque(list);
    expect(list.opaque.length).toBe(2);
    const f = fakeGl(true);
    const multi: number[][] = [];
    const ext = {
      multiDrawElementsWEBGL: (
        _m: number,
        c: Int32Array,
        _a: number,
        _t: number,
        o: Int32Array,
        _b: number,
        n: number,
      ) => multi.push([...c.subarray(0, n), ...o.subarray(0, n)]),
    };
    const renderer = {
      ...f.renderer,
      info: f.renderer.info,
      getContext: f.renderer.getContext,
      extensions: { has: () => true, get: () => ext },
      renderLists: { get: () => list },
    } as unknown as THREE.WebGLRenderer;
    const b = depth.batches[0].mesh;
    b.onBeforeRender(
      renderer,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      b.geometry,
      b.material as THREE.Material,
      null as unknown as THREE.Group,
    );
    // chunks 0 and 2: the first through three's draw, chunk 2 by multi-draw
    expect(b.geometry.drawRange.count).toBe(6);
    b.onAfterRender(
      renderer,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      b.geometry,
      b.material as THREE.Material,
      null as unknown as THREE.Group,
    );
    expect(multi).toEqual([[6, 12 * 4]]);
  });

  it('installs on the render lists: every sorted list is collapsed; a lost context stops merging', () => {
    const { root, meshes } = sharedChunks([1, 1]);
    build(root, rts(meshes));
    const l = { opaque: [item(meshes[0]), item(meshes[1])], sort: () => {} };
    const sort = l.sort;
    const canvas = new EventTarget();
    const renderer = { renderLists: { get: () => l }, domElement: canvas } as unknown as THREE.WebGLRenderer;
    const undo = installChunkSubmit(renderer);
    const got = renderer.renderLists.get(new THREE.Scene(), 0) as unknown as typeof l;
    got.sort();
    expect(got.opaque.length).toBe(1);
    // the batch's buffer is made, then the context is lost: its content is gone, the chunks draw on their own
    const f = fakeGl(true);
    drawList(f.renderer, got.opaque);
    expect(f.calls.some((c) => c.op === 'multi')).toBe(true);
    canvas.dispatchEvent(new Event('webglcontextlost'));
    got.opaque = [item(meshes[0]), item(meshes[1])];
    got.sort();
    expect(got.opaque.length).toBe(2);
    // uninstalled: the lists sort as three's again
    undo();
    expect(l.sort).toBe(sort);
  });

  it('dispose: the chunks draw on their own, pooled runs let go of the map', () => {
    const { root, meshes } = sharedChunks([1, 1]);
    const s = build(root, rts(meshes));
    const list = { opaque: [item(meshes[0]), item(meshes[1])] };
    collapseOpaque(list);
    const run = list.opaque[0].group as Run;
    expect(run.r6Members.length).toBe(2);
    s.dispose();
    expect(run.r6Members.length).toBe(0);
    expect(meshes[0].onAfterRender).toBe(THREE.Object3D.prototype.onAfterRender);
    const again = { opaque: [item(meshes[0]), item(meshes[1])] };
    collapseOpaque(again);
    expect(again.opaque.length).toBe(2);
  });

  it('launch options set both switches before the first load (e2e only)', () => {
    applyLaunchChunk({ e2e: false, experiment: { chunkMultiDraw: false, mapLoad: { chunkShare: false } } });
    expect(chunkSubmitFlags.on).toBe(true);
    expect(mapLoadTuning.chunkShare).toBe(true);
    applyLaunchChunk({ e2e: true, experiment: { chunkMultiDraw: false, mapLoad: { chunkShare: false } } });
    expect(chunkSubmitFlags.on).toBe(false);
    expect(mapLoadTuning.chunkShare).toBe(false);
    applyLaunchChunk({ e2e: true, experiment: { trackGl: true } });
    expect(chunkSubmitFlags.on).toBe(false);
  });
});
