/**
 * The map's opaque depth pre-pass in a handful of draws (unit 105, `engine.experiment({ prepassBatch })`).
 *
 * The pre-pass (./foliagePrepass.ts) gives every opaque merged chunk a depth-only child: one more draw per chunk
 * in view, 200–600 draws a frame on real maps, each paying three's whole per-draw path. Here the chunks' depth goes
 * through a few batch meshes instead (per side, and per static / per-item-LOD chunks): one vertex buffer with a
 * second copy of every covered chunk's positions, and an index buffer with one segment per chunk. Each frame a
 * batch draws, in one call (WEBGL_multi_draw; else a plain loop of draws with no state change), the segments of
 * exactly the chunks three draws in colour this render.
 *
 * Exactness:
 *  - Which chunks: the ones in this render's opaque list (three's own visibility, layers, frustum test and the
 *    program gate decided it). A chunk whose colour draw is missing gets no depth either; one that is drawn but not
 *    covered here just has no pre-pass (always safe: the pre-pass only saves shading).
 *  - What triangles: the segment holds the chunk's current index content (LOD0, or the culler's per-item LOD index,
 *    rewritten when its version or draw range changes), rebased to the batch's vertices.
 *  - Same material as the per-chunk children (depth only, colour writes off, the same polygon offset) and the same
 *    vertex positions under the same matrix, so the depth values are the same.
 *  - Built in the first render of a chunk (any view) once the map's culler exists (load finished), from the arrays
 *    captured when each chunk registered (the chunk's own copies are released on upload); the captures are dropped
 *    then. Until then, and for chunks that cannot be covered, the per-chunk children draw as before. Not built
 *    while `prepassBatch` is off at that moment (the children then draw for this map).
 *  - The batches draw only in a render whose opaque list holds them (a nested render reads another list: no
 *    depth there).
 *
 * Memory: positions (12 B a vertex) and indices (4 B each) of the covered chunks on the GPU; the index of the
 * per-item-LOD chunks also stays on the CPU (its segments are rewritten). Stats: `depthBatchStats()`.
 *
 * Unit 118 (the overhead view), additive:
 *  - The batch meshes are also on `SLAB_PREPASS_LAYER`, which the orthographic overhead camera enables with
 *    `engine.experiment({ overheadPrepass })` (the per-chunk children and the cut-out cards stay on
 *    `PREPASS_LAYER` alone).
 *  - `setDepthSlab(camera, { near, far })`: in that camera's renders only the chunks whose box reaches into the
 *    view-depth slab get depth (the viewed floor; the floors under it are covered by it, not covering).
 *  - `segmentFor` / `batchGeometry`: another draw over the same buffers (the overhead's section caps,
 *    tactical/caps.ts). Its segment syncs count in `stats.rewrites` too.
 */
import * as THREE from 'three';
import type { ChunkLodRt, ChunkRt } from './culling';

export const prepassBatchFlags = { on: true };

/** Layer of the batch meshes the orthographic overhead camera enables (unit 118, `overheadPrepass`). */
export const SLAB_PREPASS_LAYER = 6;

/** A view-depth range (camera space, metres in front of the camera). */
export interface DepthSlab {
  near: number;
  far: number;
}
/** Per camera: the slab outside which a chunk gets no depth in its renders (unit 118). */
const slabs = new WeakMap<THREE.Camera, DepthSlab>();

/** Restrict `camera`'s chunk depth to the chunks reaching into `slab` (null: every drawn chunk, the default). */
export function setDepthSlab(camera: THREE.Camera, slab: DepthSlab | null): void {
  if (slab) {
    const s = slabs.get(camera);
    if (s) {
      s.near = slab.near;
      s.far = slab.far;
    } else slabs.set(camera, { near: slab.near, far: slab.far });
  } else slabs.delete(camera);
}

/**
 * Whether a box (local frame) under the transform whose camera-space z row is (r0, r1, r2, r3) reaches into
 * the view-depth range [near, far] (depth = −z in camera space).
 */
export function boxInSlab(
  box: THREE.Box3,
  r0: number,
  r1: number,
  r2: number,
  r3: number,
  near: number,
  far: number,
): boolean {
  const cx = (box.min.x + box.max.x) / 2;
  const cy = (box.min.y + box.max.y) / 2;
  const cz = (box.min.z + box.max.z) / 2;
  const depth = -(r0 * cx + r1 * cy + r2 * cz + r3);
  const e =
    Math.abs(r0) * (box.max.x - cx) + Math.abs(r1) * (box.max.y - cy) + Math.abs(r2) * (box.max.z - cz);
  return depth + e >= near && depth - e <= far;
}

/** A covered chunk's segment (`DepthBatches.segmentFor`). */
export interface SegmentRef {
  /** Batch index (`batchGeometry`). */
  batch: number;
  /** First index in the batch's index buffer, and the segment's capacity. */
  seg: number;
  cap: number;
}

type IndexArray = Uint16Array | Uint32Array;

interface Member {
  chunk: THREE.Mesh;
  /** The chunk's own pre-pass child (hidden while the batch covers the chunk). */
  kid: THREE.Mesh;
  material: THREE.Material;
  /** Captured at registration, dropped once built. */
  pos: Float32Array | null;
  idx: IndexArray | null;
  /** The chunk's own (LOD0) index attribute. */
  lod0: THREE.BufferAttribute;
  lod?: ChunkLodRt;
  /** First vertex in the batch's vertex buffer. */
  base: number;
  /**
   * Unit 116: first vertex of the chunk in its shared vertex array (./chunkShare.ts; 0 = own buffers). Its
   * indices count from there, so segments are rebased by `base - shift`.
   */
  shift: number;
  /** Segment in the batch index: first index and capacity. */
  seg: number;
  cap: number;
  /** What the segment holds: the source attribute (`lod0` = the LOD0 content), its version and range. */
  src: THREE.BufferAttribute | null;
  ver: number;
  from: number;
  len: number;
  /** Render token of the last render that draws the chunk in colour. */
  stamp: number;
  /** Index of the member's batch in `DepthBatches.batches` (unit 118). */
  bi: number;
  /** Puts the chunk's own `onBeforeRender` back (the build trigger). */
  unhook: () => void;
}

interface Batch {
  mesh: THREE.Mesh;
  index: THREE.BufferAttribute;
  /** Segments rewritten as the chunks' LOD indices change (array kept). */
  dynamic: boolean;
  members: Member[];
  /** Ranges after the first (drawn in `onAfterRender`): byte offsets and counts. */
  offsets: Int32Array;
  counts: Int32Array;
  extra: number;
  extraIndices: number;
  /** Render token of the last render whose opaque list holds this batch. */
  stamp: number;
}

export interface DepthBatchStats {
  batches: number;
  members: number;
  /** Chunks that registered but could not be covered (arrays already released, odd layout). */
  skipped: number;
  vertices: number;
  indices: number;
  /** GPU bytes of the batch buffers; CPU bytes kept for the rewritable segments. */
  gpuBytes: number;
  cpuBytes: number;
  /** Last render: chunks drawn through a batch, ranges, segment rewrites (cumulative). */
  drawn: number;
  ranges: number;
  rewrites: number;
  /** Last render: drawn chunks left out by the camera's depth slab (unit 118, `setDepthSlab`). */
  slabSkipped: number;
}

/** Live batch sets (one per map root). */
const sets = new Set<WeakRef<DepthBatches>>();
/** Whether the chunk pre-pass kind is on (./foliagePrepass.ts `setFoliagePrepass`). */
let chunksOn = true;

function noRaycast(): void {}

const IDENTITY = new THREE.Matrix4();

export type MultiDraw = {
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

export function multiDraw(r: THREE.WebGLRenderer): MultiDraw | null {
  let e = multiDrawExt.get(r);
  if (e === undefined) {
    e = r.extensions.has('WEBGL_multi_draw') ? (r.extensions.get('WEBGL_multi_draw') as MultiDraw) : null;
    multiDrawExt.set(r, e);
  }
  return e;
}

/** Copy `src[from, from + n)` rebased by `base` into `dst` at `at`. */
export function writeSegment(
  dst: Uint32Array,
  at: number,
  src: ArrayLike<number>,
  from: number,
  n: number,
  base: number,
) {
  for (let i = 0; i < n; i++) dst[at + i] = src[from + i] + base;
}

/** A chunk's LOD0 content from its per-item LOD data: `fixed`, then every LOD item's level-0 range. */
export function lod0Content(d: ChunkLodRt['data']): Uint32Array {
  const L = d.levels;
  let n = d.fixed.length;
  for (let i = 0; i < d.items; i++) n += d.count[i * L];
  const out = new Uint32Array(n);
  out.set(d.fixed);
  let o = d.fixed.length;
  for (let i = 0; i < d.items; i++) {
    const s = d.start[i * L];
    const c = d.count[i * L];
    out.set(d.ranges.subarray(s, s + c), o);
    o += c;
  }
  return out;
}

export class DepthBatches {
  private pending: Member[] = [];
  private members: Member[] = [];
  private byChunk = new WeakMap<THREE.Object3D, Member>();
  private byMesh = new WeakMap<THREE.Object3D, Batch>();
  batches: Batch[] = [];
  built = false;
  private token = 0;
  private lastFrame = -1;
  private lastCamera: THREE.Camera | null = null;
  readonly stats: DepthBatchStats = {
    batches: 0,
    members: 0,
    skipped: 0,
    vertices: 0,
    indices: 0,
    gpuBytes: 0,
    cpuBytes: 0,
    drawn: 0,
    ranges: 0,
    rewrites: 0,
    slabSkipped: 0,
  };
  /** This render's slab (null: none) and the camera-space z row of the root's matrix (unit 118). */
  private slab: DepthSlab | null = null;
  private readonly slabRow = new Float64Array(4);

  constructor(readonly root: THREE.Object3D) {
    sets.add(new WeakRef(this));
  }

  /** A chunk and its pre-pass child; its arrays are captured now (they are released on upload). */
  register(chunk: THREE.Mesh, kid: THREE.Mesh): void {
    const g = chunk.geometry;
    const pos = g.attributes.position as THREE.BufferAttribute | undefined;
    const index = g.index;
    const material = kid.material as THREE.Material;
    if (
      this.built ||
      !pos ||
      !index ||
      !(pos.array instanceof Float32Array) ||
      pos.itemSize !== 3 ||
      (pos as unknown as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute ||
      !(index.array instanceof Uint16Array || index.array instanceof Uint32Array) ||
      Array.isArray(chunk.material)
    ) {
      this.stats.skipped++;
      return;
    }
    // unit 116: a chunk in a shared vertex array (./chunkShare.ts) captures its own range of it
    const share = g.userData.r6Share as { vbase: number; nv: number } | undefined;
    const shift = share ? share.vbase : 0;
    const m: Member = {
      chunk,
      kid,
      material,
      pos: share ? pos.array.subarray(shift * 3, (shift + share.nv) * 3) : pos.array,
      idx: index.array as IndexArray,
      lod0: index,
      base: 0,
      shift,
      seg: 0,
      cap: 0,
      src: null,
      ver: -1,
      from: 0,
      len: -1,
      stamp: -1,
      bi: -1,
      unhook: () => {},
    };
    this.pending.push(m);
    // the first render of the chunk in any view (main, overhead, minimap tiles) after the load finished builds
    const prev = chunk.onBeforeRender;
    const self = this;
    const trigger: THREE.Object3D['onBeforeRender'] = function (this: THREE.Object3D, ...a) {
      prev.apply(this, a);
      if (!self.built) self.build();
    };
    chunk.onBeforeRender = trigger;
    m.unhook = () => {
      if (chunk.onBeforeRender === trigger) chunk.onBeforeRender = prev;
    };
  }

  /** Build the batches once the culler exists (load done). Returns whether built. */
  build(): boolean {
    if (this.built) return true;
    const culler = this.root.userData.culler as { chunks?: ChunkRt[] } | undefined;
    if (!culler?.chunks) return false;
    this.built = true;
    for (const m of this.pending) m.unhook();
    if (!prepassBatchFlags.on) {
      // switched off: no second copy for this map (the per-chunk children draw); drop the captures
      this.stats.skipped += this.pending.length;
      this.pending = [];
      return true;
    }
    const lods = new Map<THREE.Object3D, ChunkLodRt>();
    for (const c of culler.chunks) if (c.lod) lods.set(c.mesh, c.lod);
    const ok: Member[] = [];
    let verts = 0;
    for (const m of this.pending) {
      // the batch sits at the root's origin: a chunk with a transform of its own is not covered
      if (m.chunk.parent !== this.root || !m.pos || !m.idx || !m.chunk.matrix.equals(IDENTITY)) {
        this.stats.skipped++;
        continue;
      }
      const lod = lods.get(m.chunk);
      // a chunk's index must be its LOD0 or, with per-item LODs, the culler's dynamic index
      const cur = m.chunk.geometry.index;
      if (cur !== m.lod0 && !(lod && (cur === lod.dyn || cur === lod.lod0))) {
        this.stats.skipped++;
        continue;
      }
      m.lod = lod;
      m.base = verts;
      m.cap = Math.max(m.idx.length, lod ? lod.dyn.array.length : 0);
      verts += m.pos.length / 3;
      ok.push(m);
    }
    this.pending = [];
    if (!ok.length) return true;
    const positions = new Float32Array(verts * 3);
    for (const m of ok) positions.set(m.pos as Float32Array, m.base * 3);
    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.onUpload(releaseArray);
    const box = new THREE.Box3();
    for (const m of ok) {
      const g = m.chunk.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      if (g.boundingBox) box.union(g.boundingBox);
    }
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    // groups: material (side) × static / per-item LOD
    const groups = new Map<string, Member[]>();
    for (const m of ok) {
      const k = `${m.material.uuid}|${m.lod ? 1 : 0}`;
      let g = groups.get(k);
      if (!g) {
        g = [];
        groups.set(k, g);
      }
      g.push(m);
    }
    let renderOrder = 0;
    for (const m of ok) renderOrder = Math.min(renderOrder, m.kid.renderOrder);
    let indices = 0;
    let cpu = 0;
    for (const members of groups.values()) {
      const dynamic = !!members[0].lod;
      let n = 0;
      for (const m of members) {
        m.seg = n;
        n += m.cap;
      }
      const arr = new Uint32Array(n);
      for (const m of members) {
        const src = m.idx as IndexArray;
        writeSegment(arr, m.seg, src, 0, src.length, m.base - m.shift);
        m.src = m.lod0;
        m.ver = -1;
        m.from = 0;
        m.len = src.length;
        m.idx = null;
        m.pos = null;
      }
      const index = new THREE.BufferAttribute(arr, 1);
      if (dynamic) {
        index.setUsage(THREE.DynamicDrawUsage);
        cpu += arr.byteLength;
      } else index.onUpload(releaseArray);
      indices += n;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', posAttr);
      geom.setIndex(index);
      geom.boundingBox = box.clone();
      geom.boundingSphere = sphere.clone();
      const mesh = new THREE.Mesh(geom, members[0].material);
      mesh.name = `prez-batch:${dynamic ? 'lod' : 'static'}:${members[0].material.side}`;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.renderOrder = renderOrder;
      mesh.matrixAutoUpdate = false;
      mesh.raycast = noRaycast;
      mesh.layers.mask = members[0].kid.layers.mask;
      mesh.layers.enable(SLAB_PREPASS_LAYER);
      mesh.userData = { prepass: members[0].kid.userData.prepass, prepassBatch: true };
      const batch: Batch = {
        mesh,
        index,
        dynamic,
        members,
        offsets: new Int32Array(members.length),
        counts: new Int32Array(members.length),
        extra: 0,
        extraIndices: 0,
        stamp: -1,
      };
      mesh.onBeforeRender = (renderer, scene, camera) =>
        this.prepare(batch, renderer, scene as THREE.Scene, camera);
      mesh.onAfterRender = (renderer) => this.drawExtra(batch, renderer);
      this.batches.push(batch);
      this.byMesh.set(mesh, batch);
      this.root.add(mesh);
      for (const m of members) {
        m.bi = this.batches.length - 1;
        this.byChunk.set(m.chunk, m);
        m.kid.userData.batched = true;
      }
    }
    this.members = ok;
    const s = this.stats;
    s.batches = this.batches.length;
    s.members = ok.length;
    s.vertices = verts;
    s.indices = indices;
    s.gpuBytes = positions.byteLength + indices * 4;
    s.cpuBytes = cpu;
    this.applyVisibility();
    return true;
  }

  /** Batch meshes on while the batch switch and the chunk pre-pass are on; covered children the other way. */
  applyVisibility(): void {
    const on = prepassBatchFlags.on && chunksOn;
    for (const b of this.batches) b.mesh.visible = on;
    for (const m of this.members) m.kid.visible = chunksOn && !prepassBatchFlags.on;
  }

  /** Stamp the chunks and batches of this render's opaque list (once per render). */
  private scan(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): number {
    const frame = renderer.info.render.frame;
    if (frame === this.lastFrame && camera === this.lastCamera) return this.token;
    this.lastFrame = frame;
    this.lastCamera = camera;
    const token = ++this.token;
    const list = renderer.renderLists.get(scene, 0) as unknown as {
      opaque: { object: THREE.Object3D; group: { r6Members?: THREE.Object3D[] } | null }[];
    };
    for (const it of list.opaque) {
      const m = this.byChunk.get(it.object);
      // unit 116 (./chunkSubmit.ts): an item that draws a run of chunks lists them in its group
      const more = it.group?.r6Members;
      if (more)
        for (let i = 1; i < more.length; i++) {
          const x = this.byChunk.get(more[i]);
          if (x) x.stamp = token;
        }
      if (m) m.stamp = token;
      else {
        const b = this.byMesh.get(it.object);
        if (b) b.stamp = token;
      }
    }
    this.stats.drawn = 0;
    this.stats.ranges = 0;
    this.stats.slabSkipped = 0;
    this.slab = slabs.get(camera) ?? null;
    if (this.slab) {
      // camera-space z row of the root's world matrix (the batch and its chunks sit at the root's origin)
      const v = camera.matrixWorldInverse.elements;
      const w = this.root.matrixWorld.elements;
      for (let c = 0; c < 4; c++)
        this.slabRow[c] = v[2] * w[c * 4] + v[6] * w[c * 4 + 1] + v[10] * w[c * 4 + 2] + v[14] * w[c * 4 + 3];
    }
    return token;
  }

  /** Whether a drawn member reaches into this render's slab (no slab, or no box: yes). */
  private inSlab(m: Member): boolean {
    const s = this.slab;
    const box = m.chunk.geometry.boundingBox;
    if (!s || !box) return true;
    const r = this.slabRow;
    return boxInSlab(box, r[0], r[1], r[2], r[3], s.near, s.far);
  }

  /**
   * Bring a drawn member's segment up to date with the chunk's current index. Returns the index count to draw
   * (0 = no depth for this chunk this render).
   */
  private sync(b: Batch, m: Member): number {
    const g = m.chunk.geometry;
    const cur = g.index as THREE.BufferAttribute | null;
    if (!cur) return 0;
    const start = g.drawRange.start;
    const end = Math.min(cur.count, start + g.drawRange.count);
    const n = end - start;
    if (n <= 0) return 0;
    // unchanged: the chunk's LOD0 index as built (static chunks never change), or the same LOD index version
    if (cur === m.src && (cur === m.lod0 || cur.version === m.ver) && start === m.from && n === m.len)
      return n;
    if (!b.dynamic || !m.lod || n > m.cap) return 0;
    const arr = b.index.array as Uint32Array | null;
    if (!arr) return 0;
    if (cur === m.lod.dyn) {
      writeSegment(arr, m.seg, cur.array, start, n, m.base - m.shift);
    } else if (cur === m.lod0 && start === 0) {
      const c = lod0Content(m.lod.data);
      if (c.length !== n) return 0;
      writeSegment(arr, m.seg, c, 0, n, m.base - m.shift);
    } else return 0;
    b.index.addUpdateRange(m.seg, n);
    b.index.needsUpdate = true;
    m.src = cur;
    m.ver = cur.version;
    m.from = start;
    m.len = n;
    this.stats.rewrites++;
    return n;
  }

  /** onBeforeRender: the ranges of the chunks drawn this render; the first goes through three's own draw. */
  private prepare(b: Batch, renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    const token = this.scan(renderer, scene, camera);
    const geo = b.mesh.geometry;
    if (b.stamp !== token) {
      // the list read is not this render's (a nested render): no depth rather than another render's
      b.extra = 0;
      geo.setDrawRange(0, 0);
      return;
    }
    let first = -1;
    let firstN = 0;
    let k = 0;
    let runAt = -1;
    let runN = 0;
    let extraN = 0;
    const flush = () => {
      if (runN <= 0) return;
      if (first < 0) {
        first = runAt;
        firstN = runN;
      } else {
        b.offsets[k] = runAt * 4;
        b.counts[k] = runN;
        extraN += runN;
        k++;
      }
    };
    for (const m of b.members) {
      if (m.stamp !== token) continue;
      if (!this.inSlab(m)) {
        this.stats.slabSkipped++;
        continue;
      }
      const n = this.sync(b, m);
      if (n <= 0) continue;
      this.stats.drawn++;
      if (runN > 0 && runAt + runN === m.seg) runN += n;
      else {
        flush();
        runAt = m.seg;
        runN = n;
      }
      // a segment not filled to its capacity ends the run
      if (n !== m.cap) {
        flush();
        runN = 0;
      }
    }
    flush();
    b.extra = k;
    b.extraIndices = extraN;
    this.stats.ranges += (first >= 0 ? 1 : 0) + k;
    // nothing to draw: an empty range (three's draw of 0 indices is a no-op)
    if (first >= 0) geo.setDrawRange(first, firstN);
    else geo.setDrawRange(0, 0);
  }

  /**
   * Unit 118: a covered chunk's segment for another draw over the batch buffers (the overhead's section caps),
   * brought up to date with the chunk's current index. Returns the index count at `out.seg` (0: not covered,
   * or its current index cannot be mirrored now).
   */
  segmentFor(chunk: THREE.Object3D, out: SegmentRef): number {
    const m = this.byChunk.get(chunk);
    const b = m ? this.batches[m.bi] : undefined;
    if (!m || !b) return 0;
    out.batch = m.bi;
    out.seg = m.seg;
    out.cap = m.cap;
    return this.sync(b, m);
  }

  /** The geometry of batch `i` (its position and index buffers; the draw range is set per draw). */
  batchGeometry(i: number): THREE.BufferGeometry | null {
    return this.batches[i]?.mesh.geometry ?? null;
  }

  /** Whether the batches are built and still in their map (an unloaded map's buffers are gone). */
  get live(): boolean {
    return this.built && this.batches.length > 0 && this.batches[0].mesh.parent === this.root;
  }

  /** onAfterRender: the other ranges, with three's program, vertex array and state still bound. */
  private drawExtra(b: Batch, renderer: THREE.WebGLRenderer): void {
    const n = b.extra;
    if (n <= 0) return;
    b.extra = 0;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const md = multiDraw(renderer);
    if (md) md.multiDrawElementsWEBGL(gl.TRIANGLES, b.counts, 0, gl.UNSIGNED_INT, b.offsets, 0, n);
    else
      for (let i = 0; i < n; i++) gl.drawElements(gl.TRIANGLES, b.counts[i], gl.UNSIGNED_INT, b.offsets[i]);
    renderer.info.update(b.extraIndices, gl.TRIANGLES, 1);
  }

  dispose(): void {
    for (const b of this.batches) {
      b.mesh.removeFromParent();
      b.mesh.geometry.dispose();
    }
    for (const m of this.members) {
      m.kid.userData.batched = false;
      m.kid.visible = chunksOn;
    }
    for (const m of this.pending) m.unhook();
    this.batches = [];
    this.members = [];
    this.pending = [];
  }
}

function releaseArray(this: THREE.BufferAttribute): void {
  (this as unknown as { array: ArrayLike<number> | null }).array = null;
}

/** Register a chunk's pre-pass child with its map root's batches (./foliagePrepass.ts `addPrepass`). */
export function registerDepthMember(chunk: THREE.Mesh, kid: THREE.Mesh): void {
  const root = chunk.parent;
  if (!root) return;
  let set = root.userData.r6DepthBatches as DepthBatches | undefined;
  if (!set) {
    set = new DepthBatches(root);
    root.userData.r6DepthBatches = set;
  }
  set.register(chunk, kid);
}

function eachSet(fn: (s: DepthBatches) => void): void {
  for (const r of [...sets]) {
    const s = r.deref();
    if (!s) sets.delete(r);
    else if (s.root.parent) fn(s);
  }
}

/** The chunk pre-pass kind turned on / off (`setFoliagePrepass`). */
export function setDepthBatchChunks(on: boolean): void {
  chunksOn = on;
  eachSet((s) => s.applyVisibility());
}

/** The switch: chunk depth through the batches (on) or the per-chunk children (off). */
export function setPrepassBatch(on: boolean): void {
  prepassBatchFlags.on = on;
  eachSet((s) => s.applyVisibility());
}

/** Stats of the live map's batches (the first live root). */
export function depthBatchStats(): (DepthBatchStats & { built: boolean }) | null {
  let out: (DepthBatchStats & { built: boolean }) | null = null;
  eachSet((s) => {
    out ??= { ...s.stats, built: s.built };
  });
  return out;
}
