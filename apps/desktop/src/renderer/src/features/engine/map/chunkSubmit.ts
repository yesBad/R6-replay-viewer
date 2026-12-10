/**
 * Map chunks of one material in one multi-draw (unit 116, `engine.experiment({ chunkMultiDraw })`).
 *
 * Every merged chunk in view is one item of three's opaque list, and every item pays three's whole per-draw
 * path (`renderObject`, `setProgram`'s checks and uniform uploads, the vertex array and attribute checks): the
 * `scene` section's largest cost on real maps. Chunks of one material sort next to each other (../EngineSort.ts:
 * render order, program, material, then near to far), and with `mapLoadTuning.chunkShare` (./chunkShare.ts) they
 * share one vertex array. So after three sorts a render list, every run of consecutive opaque items that are
 * chunks of one shared group drawn with the same material is drawn by its first item: three draws that chunk as
 * always, and the chunk's `onAfterRender` draws the run's other chunks in one call (WEBGL_multi_draw; else a plain
 * loop of draws) with three's program, uniforms, vertex array and render state still bound. Only the element
 * buffer differs: the group's batch index (a copy of each member chunk's indices), bound for the call and put
 * back after. The other members' items leave the list.
 *
 * Exactness: the same program and uniforms (every member is a mesh of the same kind under the map root with an
 * identity matrix, drawn with the same material), the same vertex buffers (shared), the same triangles in the
 * same order (each member has its LOD0 index as built and, with per-item LODs, a second region holding the
 * culler's dynamic index, rewritten when its version or draw range changes), member by member in three's list
 * order. Which chunks draw is still
 * three's decision (visibility, layers, frustum, the program gate): only items already in the sorted list merge.
 * A chunk the batch cannot draw this render (an index it does not hold) keeps its own item and ends the run.
 *
 * Other readers of the list: ./depthBatch.ts finds the merged members through the first item's
 * `group.r6Members`; the program gate and ClipUse see the first chunk with its material, as before.
 *
 * The batch index is a GL buffer of this module (three never sees it): created on the batch's first draw, from
 * the members' LOD0 indices captured at load; dynamic regions are rewritten (bufferSubData) from the culler's
 * index arrays. Memory: the batch indices on the GPU (2 or 4 B an index: the members' LOD0 indices plus the
 * dynamic regions), and their initial content on the CPU until a batch first draws. Stats: `chunkSubmitStats()`.
 */
import * as THREE from 'three';
import { invoke } from '../../../bridge';
import { mapLoadTuning } from '../mapTuning';
import type { ChunkLodRt, ChunkRt } from './culling';

export const chunkSubmitFlags = { on: true };

/**
 * Launch options → `chunkMultiDraw` and `mapLoad.chunkShare` (e2e A/B of a first load, as spec 83's `chunkOld`:
 * `R6_EXPERIMENT` is read before the map loads, `engine.experiment` only after).
 */
export function applyLaunchChunk(launch: { e2e?: boolean; experiment?: Record<string, unknown> }): void {
  if (!launch.e2e) return;
  const e = launch.experiment;
  if (typeof e?.chunkMultiDraw === 'boolean') chunkSubmitFlags.on = e.chunkMultiDraw;
  const ml = e?.mapLoad as { chunkShare?: unknown } | undefined;
  if (typeof ml?.chunkShare === 'boolean') mapLoadTuning.chunkShare = ml.chunkShare;
}

// the launch options arrive before the player screen (and so the first map load) exists
void invoke('app:getLaunchOptions').then(applyLaunchChunk, () => undefined);

type IndexArray = Uint16Array | Uint32Array;

interface Member {
  mesh: THREE.Mesh;
  batch: Batch;
  /** The chunk's own (LOD0) index attribute. */
  lod0: THREE.BufferAttribute;
  lod?: ChunkLodRt;
  /** The chunk's LOD0 index in the batch index (as built, never rewritten): first index and length. */
  seg: number;
  len0: number;
  /** Per-item LOD chunks: a second region for the culler's dynamic index (first index, capacity; -1 = none). */
  dyn: number;
  dynCap: number;
  /** What the dynamic region holds: the LOD index version and range (ver -1 = nothing yet). */
  ver: number;
  from: number;
  len: number;
  /** Where the last `sync` found the chunk's current indices in the batch index. */
  at: number;
}

interface Batch {
  /** 4-byte indices (the group has more than 65,535 vertices) or 2-byte. */
  wide: boolean;
  /** LOD0 content until the buffer is created (first draw). */
  init: IndexArray | null;
  buffer: WebGLBuffer | null;
  gl: WebGL2RenderingContext | null;
  /** Context generation the buffer was made in (a lost context invalidates it: `contextGen`). */
  gen: number;
  /** The map's batch set (all its batches' initial content goes up on the first draw of any). */
  owner: ChunkSubmit;
  /** Segment rewrites waiting for the next draw: segment start and content. */
  pending: { seg: number; data: IndexArray }[];
  members: Member[];
  stats: ChunkSubmitStats;
}

/** A merged run, set as the first item's `group`: three draws [start, start + count), the batch the rest. */
interface Run {
  start: number;
  count: number;
  materialIndex: number;
  /** Marks a run (other groups pass through `onAfterRender` untouched). */
  r6Batch: Batch | null;
  /** The member chunks drawn by this item, in draw order (./depthBatch.ts reads them). */
  r6Members: THREE.Object3D[];
  /** The ranges after the first: byte offsets and index counts. */
  offsets: Int32Array;
  counts: Int32Array;
  extra: number;
  extraIndices: number;
}

interface RenderItem {
  object: THREE.Object3D;
  geometry: THREE.BufferGeometry | null;
  material: THREE.Material;
  group: unknown;
}

export interface ChunkSubmitStats {
  batches: number;
  members: number;
  indices: number;
  /** GPU bytes of the batch indices; CPU bytes of initial content not uploaded yet (batches not drawn yet). */
  gpuBytes: number;
  cpuBytes: number;
  /** Shared vertex groups' vertices (the chunks draw from them too). */
  sharedVertices: number;
  /** Index bytes the shared groups added to the chunks' own indices (16 → 32 bit; ./chunkShare.ts). */
  widenedBytes: number;
  /** Members whose own LOD0 index is still on the CPU (three releases it when it uploads it; at stats time). */
  heldIndexBytes: number;
  /** Last list with chunk items: runs, chunk items merged into them, chunk items left alone. */
  runs: number;
  merged: number;
  single: number;
  /** Cumulative: runs, merged chunk items, segment rewrites. */
  runsTotal: number;
  mergedTotal: number;
  rewrites: number;
  multiDraw: boolean | null;
}

const byMesh = new WeakMap<THREE.Object3D, Member>();
const sets = new Set<WeakRef<ChunkSubmit>>();
/** Bumped when a GL context is lost: buffers made before are gone (batches without their content stop merging). */
let contextGen = 0;
/** Every list's run pool (dispose clears the runs, so an unloaded map's meshes are not kept reachable). */
const allPools = new Set<WeakRef<Run[]>>();

type MultiDraw = {
  multiDrawElementsWEBGL(
    mode: number,
    counts: Int32Array,
    countsOffset: number,
    type: number,
    offsets: Int32Array,
    offsetsOffset: number,
    drawcount: number,
  ): void;
};
const multiDrawExt = new WeakMap<THREE.WebGLRenderer, MultiDraw | null>();

function multiDraw(r: THREE.WebGLRenderer): MultiDraw | null {
  let e = multiDrawExt.get(r);
  if (e === undefined) {
    e = r.extensions.has('WEBGL_multi_draw') ? (r.extensions.get('WEBGL_multi_draw') as MultiDraw) : null;
    multiDrawExt.set(r, e);
  }
  return e;
}

const PROTO_BEFORE = THREE.Object3D.prototype.onBeforeRender;
const PROTO_AFTER = THREE.Object3D.prototype.onAfterRender;
const PROTO_MAT_BEFORE = THREE.Material.prototype.onBeforeRender;

function isIdentity(m: THREE.Matrix4): boolean {
  const e = m.elements;
  for (let i = 0; i < 16; i++) if (e[i] !== (i % 5 === 0 ? 1 : 0)) return false;
  return true;
}

/** The batches of one map root. */
export class ChunkSubmit {
  batches: Batch[] = [];
  readonly stats: ChunkSubmitStats = {
    batches: 0,
    members: 0,
    indices: 0,
    gpuBytes: 0,
    cpuBytes: 0,
    sharedVertices: 0,
    widenedBytes: 0,
    heldIndexBytes: 0,
    runs: 0,
    merged: 0,
    single: 0,
    runsTotal: 0,
    mergedTotal: 0,
    rewrites: 0,
    multiDraw: null,
  };

  constructor(readonly root: THREE.Object3D) {
    sets.add(new WeakRef(this));
  }

  /**
   * Build a batch per shared vertex group from the chunks that use one (`geometry.userData.r6Share`), with their
   * LOD0 index arrays still on the CPU (before the first upload). Chunks that cannot be covered are left alone.
   */
  build(chunks: readonly ChunkRt[]): void {
    const groups = new Map<THREE.BufferAttribute, { rt: ChunkRt; idx: IndexArray }[]>();
    for (const rt of chunks) {
      const mesh = rt.mesh;
      const g = mesh.geometry;
      const pos = g.attributes.position as THREE.BufferAttribute | undefined;
      const index = g.index;
      if (
        !g.userData.r6Share ||
        !pos ||
        !index ||
        !(index.array instanceof Uint16Array || index.array instanceof Uint32Array) ||
        Array.isArray(mesh.material) ||
        mesh.parent !== this.root ||
        mesh.matrixAutoUpdate ||
        !isIdentity(mesh.matrix) ||
        mesh.onAfterRender !== PROTO_AFTER
      )
        continue;
      let list = groups.get(pos);
      if (!list) {
        list = [];
        groups.set(pos, list);
      }
      list.push({ rt, idx: index.array as IndexArray });
    }
    const s = this.stats;
    for (const [pos, list] of groups) {
      if (list.length < 2) continue;
      const wide = pos.count > 65535;
      let n = 0;
      const members: Member[] = [];
      const batch: Batch = {
        wide,
        init: null,
        buffer: null,
        gl: null,
        gen: contextGen,
        owner: this,
        pending: [],
        members,
        stats: s,
      };
      for (const { rt, idx } of list) {
        const lod0 = rt.mesh.geometry.index as THREE.BufferAttribute;
        const dynCap = rt.lod ? rt.lod.dyn.array.length : 0;
        const m: Member = {
          mesh: rt.mesh,
          batch,
          lod0,
          seg: n,
          len0: idx.length,
          dyn: rt.lod ? n + idx.length : -1,
          dynCap,
          ver: -1,
          from: 0,
          len: 0,
          at: 0,
        };
        if (rt.lod) m.lod = rt.lod;
        members.push(m);
        n += idx.length + dynCap;
      }
      const arr = wide ? new Uint32Array(n) : new Uint16Array(n);
      for (let i = 0; i < list.length; i++) arr.set(list[i].idx, members[i].seg);
      batch.init = arr;
      for (const m of members) {
        byMesh.set(m.mesh, m);
        m.mesh.onAfterRender = afterChunk;
      }
      this.batches.push(batch);
      s.batches++;
      s.members += members.length;
      s.indices += n;
      s.gpuBytes += arr.byteLength;
      s.cpuBytes += arr.byteLength;
      s.sharedVertices += pos.count;
    }
  }

  /**
   * Upload every batch's initial content not up yet (the first draw of any batch: GL state as in `afterChunk`,
   * the element buffer binding is put back by the caller), so no CPU copy waits for a batch's first run.
   */
  uploadAll(gl: WebGL2RenderingContext): void {
    for (const b of this.batches) {
      if (!b.init) continue;
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf);
      gl.bufferData(
        gl.ELEMENT_ARRAY_BUFFER,
        b.init,
        b.members.some((m) => m.lod) ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW,
      );
      b.buffer = buf;
      b.gl = gl;
      b.gen = contextGen;
      this.stats.cpuBytes -= b.init.byteLength;
      b.init = null;
    }
  }

  /** Free the batch buffers (map unload); the chunks draw on their own again. */
  dispose(): void {
    for (const b of this.batches) {
      for (const m of b.members) {
        byMesh.delete(m.mesh);
        if (m.mesh.onAfterRender === afterChunk) m.mesh.onAfterRender = PROTO_AFTER;
      }
      if (b.buffer && b.gl && b.gen === contextGen && !b.gl.isContextLost()) b.gl.deleteBuffer(b.buffer);
      b.buffer = null;
      b.init = null;
      b.pending.length = 0;
      b.members = [];
    }
    this.batches = [];
    // pooled runs of every list drop their references to this map's meshes and batches
    for (const r of [...allPools]) {
      const pool = r.deref();
      if (!pool) allPools.delete(r);
      else
        for (const run of pool) {
          run.r6Members.length = 0;
          run.r6Batch = null;
          run.extra = 0;
        }
    }
    if (lastStats === this.stats) lastStats = null;
  }
}

/**
 * Find a member's current indices in the batch index (`m.at`): its LOD0 region, or its dynamic region brought
 * up to date with the culler's per-item LOD index (the rewrite waits for the batch's next draw). Returns the
 * index count to draw, or 0 when the batch cannot draw the chunk this render.
 */
function sync(b: Batch, m: Member): number {
  const g = m.mesh.geometry;
  const cur = g.index as THREE.BufferAttribute | null;
  if (!cur) return 0;
  const start = g.drawRange.start;
  const end = Math.min(cur.count, start + g.drawRange.count);
  const n = end - start;
  if (n <= 0) return 0;
  if (cur === m.lod0) {
    if (end > m.len0) return 0;
    m.at = m.seg + start;
    return n;
  }
  if (!m.lod || cur !== m.lod.dyn || n > m.dynCap) return 0;
  if (cur.version !== m.ver || start !== m.from || n !== m.len) {
    const a = cur.array as IndexArray | null;
    if (!a || a instanceof Uint32Array !== b.wide) return 0;
    const data = a.slice(start, end);
    if (b.init) b.init.set(data, m.dyn);
    else b.pending.push({ seg: m.dyn, data });
    m.ver = cur.version;
    m.from = start;
    m.len = n;
    b.stats.rewrites++;
  }
  m.at = m.dyn;
  return n;
}

/** Per list: the run objects (render items' groups), reused every time the list is sorted. */
const pools = new WeakMap<object, Run[]>();

function runOf(pool: Run[], k: number, size: number): Run {
  let r = pool[k];
  if (!r) {
    r = {
      start: 0,
      count: 0,
      materialIndex: 0,
      r6Batch: null,
      r6Members: [],
      offsets: new Int32Array(size),
      counts: new Int32Array(size),
      extra: 0,
      extraIndices: 0,
    };
    pool[k] = r;
  } else if (r.offsets.length < size) {
    r.offsets = new Int32Array(size);
    r.counts = new Int32Array(size);
  }
  r.r6Members.length = 0;
  r.extra = 0;
  r.extraIndices = 0;
  return r;
}

/** Whether the batch can draw now: content still to upload, or a buffer of the live context. */
function canDraw(b: Batch): boolean {
  return b.init !== null || (b.buffer !== null && b.gen === contextGen);
}

/** The member a list item can be merged as (a plain chunk item of a batch), or null. */
function memberOf(it: RenderItem): Member | null {
  const m = byMesh.get(it.object);
  if (!m) return null;
  const o = it.object;
  if (
    it.group !== null ||
    it.geometry !== m.mesh.geometry ||
    o.onBeforeRender !== PROTO_BEFORE ||
    o.onAfterRender !== afterChunk ||
    it.material.onBeforeRender !== PROTO_MAT_BEFORE ||
    !m.mesh.geometry.index ||
    !canDraw(m.batch)
  )
    return null;
  return m;
}

let lastStats: ChunkSubmitStats | null = null;

/**
 * After three sorted a render list: draw every run of consecutive opaque chunk items of one batch and material
 * through its first item (see the file comment). The list keeps its order; only merged members leave it.
 */
export function collapseOpaque(list: { opaque: RenderItem[] }): void {
  if (!chunkSubmitFlags.on) return;
  const arr = list.opaque;
  let pool: Run[] | undefined;
  let used = 0;
  let w = 0;
  let runs = 0;
  let merged = 0;
  let single = 0;
  const stats = lastStats;
  for (let i = 0; i < arr.length; ) {
    const it = arr[i];
    const m = memberOf(it);
    if (!m) {
      arr[w++] = it;
      i++;
      continue;
    }
    const b = m.batch;
    let j = i + 1;
    while (j < arr.length) {
      const x = arr[j];
      if (x.material !== it.material) break;
      const mx = memberOf(x);
      if (!mx || mx.batch !== b) break;
      j++;
    }
    if (j - i < 2) {
      arr[w++] = it;
      i++;
      single++;
      continue;
    }
    pool ??= pools.get(list) ?? [];
    let run: Run | null = null;
    let head: RenderItem | null = null;
    let runAt = -1;
    let runN = 0;
    const flush = () => {
      if (!run || runN <= 0) return;
      run.offsets[run.extra] = runAt * (b.wide ? 4 : 2);
      run.counts[run.extra] = runN;
      run.extra++;
      run.extraIndices += runN;
      runN = 0;
    };
    const close = () => {
      if (!run || !head) return;
      flush();
      if (run.extra === 0) {
        // nothing merged after all: the first chunk draws alone, as before
        head.group = null;
        used--;
        single++;
      } else {
        runs++;
        merged += run.r6Members.length;
      }
      run = null;
      head = null;
    };
    for (let k = i; k < j; k++) {
      const x = arr[k];
      const mx = byMesh.get(x.object) as Member;
      if (!run) {
        // the run's first item: three draws this chunk itself, exactly as before
        const g = mx.mesh.geometry;
        const idx = g.index as THREE.BufferAttribute;
        const start = g.drawRange.start;
        const n = Math.min(idx.count, start + g.drawRange.count) - start;
        arr[w++] = x;
        if (n <= 0) {
          single++;
          continue;
        }
        run = runOf(pool, used++, b.members.length);
        run.r6Batch = b;
        run.start = start;
        run.count = n;
        run.r6Members.push(x.object);
        head = x;
        x.group = run;
        continue;
      }
      const n = sync(b, mx);
      if (n <= 0) {
        // the batch cannot draw it: it keeps its own item, and the next chunk starts a new run
        close();
        arr[w++] = x;
        single++;
        continue;
      }
      run.r6Members.push(x.object);
      // indices continuing the previous range extend it
      if (runN > 0 && runAt + runN === mx.at) runN += n;
      else {
        flush();
        runAt = mx.at;
        runN = n;
      }
    }
    close();
    i = j;
  }
  if (pool && !pools.has(list)) {
    pools.set(list, pool);
    allPools.add(new WeakRef(pool));
  }
  arr.length = w;
  if (stats && runs + single > 0) {
    stats.runs = runs;
    stats.merged = merged;
    stats.single = single;
    stats.runsTotal += runs;
    stats.mergedTotal += merged;
  }
}

/**
 * A member chunk's onAfterRender: when its item heads a run, draw the run's other ranges from the batch index,
 * with three's program, vertex array (the shared vertex buffers) and state still bound. The element buffer is
 * the only binding changed (it is vertex array state), and it is put back.
 */
function afterChunk(
  this: THREE.Object3D,
  renderer: THREE.WebGLRenderer,
  _s: THREE.Scene,
  _c: THREE.Camera,
  _g: THREE.BufferGeometry,
  _m: THREE.Material,
  group: THREE.Group | null,
): void {
  const run = group as unknown as Run | null;
  const b = run?.r6Batch;
  if (!run || !b || run.extra <= 0) return;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const prev = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
  // the first draw of the map's batches uploads all of them (collapseOpaque only merges drawable batches)
  if (b.init) b.owner.uploadAll(gl);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b.buffer);
  for (const p of b.pending) gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, p.seg * (b.wide ? 4 : 2), p.data);
  b.pending.length = 0;
  const type = b.wide ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
  const n = run.extra;
  const md = multiDraw(renderer);
  if (md) md.multiDrawElementsWEBGL(gl.TRIANGLES, run.counts, 0, type, run.offsets, 0, n);
  else for (let i = 0; i < n; i++) gl.drawElements(gl.TRIANGLES, run.counts[i], type, run.offsets[i]);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, prev);
  b.stats.multiDraw = !!md;
  renderer.info.update(run.extraIndices, gl.TRIANGLES, 1);
}

/** Build the batches of a loaded map (mapLoader, once its chunks exist; before their first upload). */
export function buildChunkSubmit(root: THREE.Object3D, chunks: readonly ChunkRt[]): ChunkSubmit {
  const s = new ChunkSubmit(root);
  s.build(chunks);
  lastStats = s.stats;
  return s;
}

/** Wrap the renderer's render lists (once) so every sorted list has its chunk runs merged. Returns the undo. */
export function installChunkSubmit(renderer: THREE.WebGLRenderer): () => void {
  const lists = renderer.renderLists as unknown as {
    get(scene: THREE.Object3D, depth: number): { sort: (...a: unknown[]) => void; opaque: RenderItem[] };
  };
  const get = lists.get;
  const patched = new Map<{ sort: (...a: unknown[]) => void }, (...a: unknown[]) => void>();
  const wrapped = (scene: THREE.Object3D, depth: number) => {
    const l = get.call(lists, scene, depth);
    if (!patched.has(l)) {
      const sort = l.sort;
      patched.set(l, sort);
      l.sort = (...a: unknown[]) => {
        sort.apply(l, a);
        collapseOpaque(l);
      };
    }
    return l;
  };
  lists.get = wrapped;
  const canvas = (renderer as { domElement?: HTMLCanvasElement }).domElement;
  const lost = () => {
    contextGen++;
  };
  canvas?.addEventListener?.('webglcontextlost', lost);
  return () => {
    if (lists.get === wrapped) lists.get = get;
    for (const [l, sort] of patched) l.sort = sort;
    patched.clear();
    canvas?.removeEventListener?.('webglcontextlost', lost);
  };
}

/** Stats of the live map's batches (the first live root). */
export function chunkSubmitStats(): ChunkSubmitStats | null {
  for (const r of [...sets]) {
    const s = r.deref();
    if (!s) sets.delete(r);
    else if (s.root.parent) {
      let held = 0;
      for (const b of s.batches)
        for (const m of b.members) {
          const a = m.lod0.array as ArrayLike<number> | null;
          if (a) held += (a as IndexArray).byteLength;
        }
      s.stats.heldIndexBytes = held;
      return { ...s.stats };
    }
  }
  return null;
}

/** `engine.experiment({ chunkMultiDraw })` (and `reset`): the switch and its stats. */
export function chunkSubmitSwitch(o: Record<string, unknown>): Record<string, unknown> {
  if (o.reset) chunkSubmitFlags.on = true;
  if (typeof o.chunkMultiDraw === 'boolean') chunkSubmitFlags.on = o.chunkMultiDraw;
  return { on: chunkSubmitFlags.on, ...chunkSubmitStats() };
}
