/**
 * Map raycasts in the replay frame (3P camera collision, audio occlusion).
 *
 * Two levels, independent of how the map is batched for rendering:
 *  - TLAS: a flat AABB tree over every placed instance (world bounds; `buildTlas`, pure);
 *  - BLAS: one `three-mesh-bvh` MeshBVH per unique mesh over its LOD0 triangles (blend-only submeshes
 *    excluded). Either built lazily on first use or in idle slices (`prebuild`) from a `BlasSource`, or
 *    built ahead in the map worker (unit 98: `buildBlasData`, serialized) and only deserialized here.
 * A hit transforms the ray into mesh space, so 23k instances cost one tree per *unique* mesh.
 * Items are kept packed (typed arrays: `PackedRayItems`), so the set crosses a worker boundary cheaply.
 *
 * Destruction (unit 35): items of breakable objects carry their element id. With an `elementFilter` set,
 * hidden elements (broken / removed objects) are skipped, and on porous elements (surfaces with holes)
 * every hit along the ray is tested and the ones inside a hole are passed through.
 */
import * as THREE from 'three';
import { CENTER, MeshBVH } from 'three-mesh-bvh';

export interface RayItem {
  /** Unique mesh key (BLAS). */
  mesh: number;
  /** Placement index (for enable/disable, e.g. hidden breakables). */
  placement: number;
  /** Column-major 4×4 at `matrices[offset..offset+16)`. */
  matrices: Float32Array;
  offset: number;
  /** Breakable element id (see batchingBreakables.ts). */
  elem?: number;
}

/** Destruction view of the breakables, consulted per ray. */
export interface RayElementFilter {
  /** Element not drawn right now (broken, removed, not yet spawned). */
  hidden(elem: number): boolean;
  /** Element has openings (holes): `open` is asked for each hit point on it. */
  porous(elem: number): boolean;
  open(elem: number, point: [number, number, number]): boolean;
}

export interface RayOptions {
  /** Ignore every breakable element (static-map queries, e.g. the floor under debris). */
  skipElements?: boolean;
}

export interface RayHit {
  distance: number;
  point: [number, number, number];
  placement: number;
  mesh: number;
}

export type BlasSource = (mesh: number) => THREE.BufferGeometry | null;

/** Ray items as columns (one entry per placed instance). */
export interface PackedRayItems {
  mesh: Int32Array;
  placement: Int32Array;
  /** Breakable element id, -1 = none. */
  elem: Int32Array;
  /** Column-major 4×4 per item (16 floats each). */
  matrices: Float32Array;
}

/** The instance tree (see `buildTlas`). */
export interface TlasData {
  nodeBox: Float32Array;
  /** Leaf: first item (in `order`); inner: left child. */
  nodeA: Int32Array;
  /** Leaf: −count; inner: right child. */
  nodeB: Int32Array;
  order: Int32Array;
}

/** One mesh's BLAS built elsewhere (the map worker): its triangles and the serialized MeshBVH. */
export interface BlasData {
  mesh: number;
  position: Float32Array;
  /** The index as rearranged by the BVH build. */
  index: Uint16Array | Uint32Array;
  roots: ArrayBuffer[];
  tris: number;
}

/** BLAS triangles of a mesh: LOD0 positions and the (non-blend) index. */
export interface BlasGeometry {
  position: Float32Array;
  index: Uint16Array | Uint32Array;
}

const LEAF = 4;
const _m = new THREE.Matrix4();
const BVH_OPTIONS = { strategy: CENTER, targetLeafSize: 10, setBoundingBox: false } as const;

export function packRayItems(items: readonly RayItem[]): PackedRayItems {
  const n = items.length;
  const out: PackedRayItems = {
    mesh: new Int32Array(n),
    placement: new Int32Array(n),
    elem: new Int32Array(n).fill(-1),
    matrices: new Float32Array(n * 16),
  };
  for (let i = 0; i < n; i++) {
    const it = items[i];
    out.mesh[i] = it.mesh;
    out.placement[i] = it.placement;
    if (it.elem !== undefined && it.elem >= 0) out.elem[i] = it.elem;
    out.matrices.set(it.matrices.subarray(it.offset, it.offset + 16), i * 16);
  }
  return out;
}

/** Median-split AABB tree over `n` item boxes (6 per item: min xyz, max xyz; leaves of ≤ LEAF items). */
export function buildTlas(boxes: Float32Array, n: number): TlasData {
  const order = new Int32Array(n).map((_, i) => i);
  if (!n) return { nodeBox: new Float32Array(0), nodeA: new Int32Array(0), nodeB: new Int32Array(0), order };
  const maxNodes = 2 * n + 1;
  const nb = new Float32Array(maxNodes * 6);
  const na = new Int32Array(maxNodes);
  const nbb = new Int32Array(maxNodes);
  let count = 0;
  const cent = new Float32Array(n * 3);
  for (let i = 0; i < n; i++)
    for (let a = 0; a < 3; a++) cent[i * 3 + a] = (boxes[i * 6 + a] + boxes[i * 6 + 3 + a]) / 2;
  const cmn = [0, 0, 0];
  const cmx = [0, 0, 0];
  const rec = (lo: number, hi: number): number => {
    const node = count++;
    const o = node * 6;
    nb.fill(Infinity, o, o + 3);
    nb.fill(-Infinity, o + 3, o + 6);
    cmn.fill(Infinity);
    cmx.fill(-Infinity);
    for (let k = lo; k < hi; k++) {
      const b = order[k] * 6;
      const c = order[k] * 3;
      for (let a = 0; a < 3; a++) {
        if (boxes[b + a] < nb[o + a]) nb[o + a] = boxes[b + a];
        if (boxes[b + 3 + a] > nb[o + 3 + a]) nb[o + 3 + a] = boxes[b + 3 + a];
        if (cent[c + a] < cmn[a]) cmn[a] = cent[c + a];
        if (cent[c + a] > cmx[a]) cmx[a] = cent[c + a];
      }
    }
    if (hi - lo <= LEAF) {
      na[node] = lo;
      nbb[node] = -(hi - lo);
      return node;
    }
    let axis = 0;
    for (let a = 1; a < 3; a++) if (cmx[a] - cmn[a] > cmx[axis] - cmn[axis]) axis = a;
    const slice = Array.from(order.subarray(lo, hi));
    slice.sort((p, q) => cent[p * 3 + axis] - cent[q * 3 + axis]);
    order.set(slice, lo);
    const mid = (lo + hi) >> 1;
    const left = rec(lo, mid);
    const right = rec(mid, hi);
    na[node] = left;
    nbb[node] = right;
    return node;
  };
  rec(0, n);
  return { nodeBox: nb.slice(0, count * 6), nodeA: na.slice(0, count), nodeB: nbb.slice(0, count), order };
}

function blasGeometry(g: BlasGeometry): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(g.position, 3));
  geom.setIndex(new THREE.BufferAttribute(g.index, 1));
  return geom;
}

/** Build one mesh's BLAS (worker side) and serialize it; null when it has no triangle. */
export function buildBlasData(mesh: number, g: BlasGeometry | null): BlasData | null {
  if (!g || g.index.length < 3) return null;
  const geom = blasGeometry(g);
  const bvh = new MeshBVH(geom, BVH_OPTIONS);
  const s = MeshBVH.serialize(bvh, { cloneBuffers: false });
  return {
    mesh,
    position: g.position,
    index: (s.index ?? g.index) as Uint16Array | Uint32Array,
    roots: s.roots as ArrayBuffer[],
    tris: (geom.index as THREE.BufferAttribute).count / 3,
  };
}

export class MapRaycaster {
  private items: PackedRayItems;
  private nodeBox: Float32Array;
  private nodeA: Int32Array;
  private nodeB: Int32Array;
  private order: Int32Array;
  private blas = new Map<number, MeshBVH | null>();
  /** Prebuilt BLASes not deserialized yet (deserialized on first use; cheap). */
  private built = new Map<number, BlasData>();
  private pending: Set<number>;
  private inv = new Map<number, THREE.Matrix4>();
  disabled = new Set<number>();
  /** Destruction state (null = every element solid). */
  elementFilter: RayElementFilter | null = null;
  /** Triangles currently covered by built BLASes. */
  builtTris = 0;

  /** Geometry source; dropped once every BLAS is built so the loader's buffers can be collected. */
  private source: BlasSource | null;

  /**
   * Unit 104: the traversal's scratch, reused by every `raycast` (no stack, closure, ray or vectors per ray):
   * the node stack, the local ray, the hit point, and the ray's origin, inverse direction and best distance
   * for `slab`. `raycast` is not re-entrant (nothing it calls casts again).
   */
  private readonly stack: number[] = [];
  private readonly ray = new THREE.Ray();
  private readonly hitP = new THREE.Vector3();
  private readonly hitPt: [number, number, number] = [0, 0, 0];
  private ox = 0;
  private oy = 0;
  private oz = 0;
  private ix = 0;
  private iy = 0;
  private iz = 0;
  private best = 0;

  /**
   * `pre`: the TLAS and every BLAS built ahead (the map worker). Meshes without a prebuilt BLAS then have none
   * (no triangle to hit) and `source` is not needed; the raycaster is `ready` from the start.
   */
  constructor(
    items: readonly RayItem[] | PackedRayItems,
    boxes: Float32Array,
    source: BlasSource | null,
    pre?: { tlas?: TlasData; blas?: readonly BlasData[] },
  ) {
    this.items = Array.isArray(items) ? packRayItems(items) : (items as PackedRayItems);
    const n = this.items.mesh.length;
    const tlas = pre?.tlas ?? buildTlas(boxes, n);
    this.nodeBox = tlas.nodeBox;
    this.nodeA = tlas.nodeA;
    this.nodeB = tlas.nodeB;
    this.order = tlas.order;
    if (pre?.blas) {
      for (const b of pre.blas) {
        this.built.set(b.mesh, b);
        this.builtTris += b.tris;
      }
      this.pending = new Set();
      this.source = null;
    } else {
      this.pending = new Set(this.items.mesh);
      this.source = this.pending.size ? source : null;
    }
  }

  get size(): number {
    return this.items.mesh.length;
  }

  get ready(): boolean {
    return this.pending.size === 0;
  }

  private getBlas(mesh: number): MeshBVH | null {
    let b = this.blas.get(mesh);
    if (b !== undefined) return b;
    const data = this.built.get(mesh);
    if (data) {
      this.built.delete(mesh);
      b = MeshBVH.deserialize(
        { version: 1, roots: data.roots, index: data.index, indirectBuffer: null } as never,
        blasGeometry(data),
        { setIndex: true },
      );
      this.blas.set(mesh, b);
      return b;
    }
    if (!this.pending.has(mesh)) {
      // prebuilt set without this mesh: nothing to hit
      this.blas.set(mesh, null);
      return null;
    }
    this.pending.delete(mesh);
    const g = this.source?.(mesh) ?? null;
    if (this.pending.size === 0) this.source = null;
    b = null;
    if (g?.index && g.index.count >= 3) {
      b = new MeshBVH(g, BVH_OPTIONS);
      this.builtTris += g.index.count / 3;
    }
    this.blas.set(mesh, b);
    return b;
  }

  /** Build pending BLASes for up to `budgetMs`. Returns true when everything is built. */
  prebuild(budgetMs: number): boolean {
    const t0 = performance.now();
    for (const m of this.pending) {
      if (performance.now() - t0 >= budgetMs) break;
      this.getBlas(m);
    }
    return this.pending.size === 0;
  }

  private inverse(i: number): THREE.Matrix4 {
    let m = this.inv.get(i);
    if (!m) {
      m = new THREE.Matrix4().fromArray(this.items.matrices, i * 16).invert();
      this.inv.set(i, m);
    }
    return m;
  }

  /** Entry distance of the current ray into node `node`'s box, or −1 (missed, or beyond `best`). */
  private slab(node: number): number {
    const nb = this.nodeBox;
    const b = node * 6;
    let t0 = 0;
    let t1 = this.best;
    let ta = (nb[b] - this.ox) * this.ix;
    let tb = (nb[b + 3] - this.ox) * this.ix;
    let s = ta;
    if (ta > tb) {
      ta = tb;
      tb = s;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    ta = (nb[b + 1] - this.oy) * this.iy;
    tb = (nb[b + 4] - this.oy) * this.iy;
    s = ta;
    if (ta > tb) {
      ta = tb;
      tb = s;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    ta = (nb[b + 2] - this.oz) * this.iz;
    tb = (nb[b + 5] - this.oz) * this.iz;
    s = ta;
    if (ta > tb) {
      ta = tb;
      tb = s;
    }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    return t0 <= t1 ? t0 : -1; // NaN-safe: comparisons with NaN fail → -1
  }

  /**
   * Nearest hit along `dir` (need not be normalised) within `far` metres, replay frame.
   * Both faces count (camera collision must see walls from either side).
   */
  raycast(origin: ArrayLike<number>, dir: ArrayLike<number>, far: number, opts?: RayOptions): RayHit | null {
    const n = this.nodeA.length;
    if (!n) return null;
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (!(len > 0)) return null;
    const dx = dir[0] / len;
    const dy = dir[1] / len;
    const dz = dir[2] / len;
    const ox = origin[0];
    const oy = origin[1];
    const oz = origin[2];
    this.ox = ox;
    this.oy = oy;
    this.oz = oz;
    this.ix = 1 / dx;
    this.iy = 1 / dy;
    this.iz = 1 / dz;
    this.best = far;
    let best = far;
    let hit: RayHit | null = null;
    if (this.slab(0) < 0) return null;
    const stack = this.stack;
    stack.length = 0;
    stack.push(0);
    const ray = this.ray;
    const p = this.hitP;
    const filter = this.elementFilter;
    const skipElements = !!opts?.skipElements;
    const pt = this.hitPt;
    while (stack.length) {
      const node = stack.pop() as number;
      if (this.slab(node) < 0) continue;
      const a = this.nodeA[node];
      const b = this.nodeB[node];
      if (b <= 0) {
        const items = this.items;
        for (let k = a; k < a - b; k++) {
          const i = this.order[k];
          const placement = items.placement[i];
          if (this.disabled.has(placement)) continue;
          const e = items.elem[i];
          const isElem = e >= 0;
          if (isElem && (skipElements || filter?.hidden(e))) continue;
          const mesh = items.mesh[i];
          const bvh = this.getBlas(mesh);
          if (!bvh) continue;
          const inv = this.inverse(i);
          ray.origin.set(ox, oy, oz).applyMatrix4(inv);
          ray.direction.set(dx, dy, dz).transformDirection(inv);
          let d = Number.POSITIVE_INFINITY;
          if (isElem && filter?.porous(e)) {
            _m.fromArray(items.matrices, i * 16);
            // every crossing, nearest first; skip the ones inside a hole
            const hits = bvh.raycast(ray, THREE.DoubleSide);
            const ds = hits.map((h) => {
              const q = h.point.clone().applyMatrix4(_m);
              return { q, d: Math.hypot(q.x - ox, q.y - oy, q.z - oz) };
            });
            ds.sort((a, b) => a.d - b.d);
            for (const c of ds) {
              if (c.d >= best) break;
              pt[0] = c.q.x;
              pt[1] = c.q.y;
              pt[2] = c.q.z;
              if (filter.open(e, pt)) continue;
              p.copy(c.q);
              d = c.d;
              break;
            }
            if (!Number.isFinite(d)) continue;
          } else {
            const h = bvh.raycastFirst(ray, THREE.DoubleSide);
            if (!h) continue;
            // back to world for a frame-independent distance
            p.copy(h.point).applyMatrix4(_m.fromArray(items.matrices, i * 16));
            d = Math.hypot(p.x - ox, p.y - oy, p.z - oz);
          }
          if (d < best) {
            best = d;
            this.best = d;
            hit = { distance: d, point: [p.x, p.y, p.z], placement, mesh };
          }
        }
      } else {
        // visit the nearer child first (pushed last)
        const ta = this.slab(a);
        const tb = this.slab(b);
        if (ta >= 0 && tb >= 0) {
          if (ta < tb) stack.push(b, a);
          else stack.push(a, b);
        } else if (ta >= 0) stack.push(a);
        else if (tb >= 0) stack.push(b);
      }
    }
    return hit;
  }

  dispose(): void {
    this.source = null;
    this.pending.clear();
    this.built.clear();
    this.blas.clear();
    this.inv.clear();
  }
}
