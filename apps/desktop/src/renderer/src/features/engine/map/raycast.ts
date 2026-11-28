/**
 * Map raycasts in the replay frame (3P camera collision, audio occlusion).
 *
 * Two levels, independent of how the map is batched for rendering:
 *  - TLAS: a flat AABB tree over every placed instance (world bounds);
 *  - BLAS: one `three-mesh-bvh` MeshBVH per unique mesh over its LOD0 triangles (blend-only submeshes
 *    excluded), built lazily on first use or in idle slices (`prebuild`).
 * A hit transforms the ray into mesh space, so 23k instances cost one tree per *unique* mesh.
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

const LEAF = 4;
const _m = new THREE.Matrix4();

export class MapRaycaster {
  private items: RayItem[];
  private boxes: Float32Array; // 6 per item (min xyz, max xyz)
  private nodeBox: Float32Array = new Float32Array(0);
  private nodeA: Int32Array = new Int32Array(0); // leaf: first item (in order); inner: left child
  private nodeB: Int32Array = new Int32Array(0); // leaf: −count; inner: right child
  private order: Int32Array;
  private blas = new Map<number, MeshBVH | null>();
  private pending: Set<number>;
  private inv = new Map<number, THREE.Matrix4>();
  disabled = new Set<number>();
  /** Destruction state (null = every element solid). */
  elementFilter: RayElementFilter | null = null;
  /** Triangles currently covered by built BLASes. */
  builtTris = 0;

  /** Geometry source; dropped once every BLAS is built so the loader's buffers can be collected. */
  private source: BlasSource | null;

  constructor(items: RayItem[], boxes: Float32Array, source: BlasSource) {
    this.items = items;
    this.boxes = boxes;
    this.source = source;
    this.order = new Int32Array(items.length).map((_, i) => i);
    this.build();
    this.pending = new Set(items.map((i) => i.mesh));
    if (!this.pending.size) this.source = null;
  }

  get size(): number {
    return this.items.length;
  }

  get ready(): boolean {
    return this.pending.size === 0;
  }

  /** Median-split AABB tree over the item boxes (leaves of ≤ LEAF items; ≤ 2n nodes). */
  private build() {
    const n = this.items.length;
    if (!n) return;
    const boxes = this.boxes;
    const maxNodes = 2 * n + 1;
    const nb = new Float32Array(maxNodes * 6);
    const na = new Int32Array(maxNodes);
    const nbb = new Int32Array(maxNodes);
    let count = 0;
    const cent = new Float32Array(n * 3);
    for (let i = 0; i < n; i++)
      for (let a = 0; a < 3; a++) cent[i * 3 + a] = (boxes[i * 6 + a] + boxes[i * 6 + 3 + a]) / 2;
    const order = this.order;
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
    this.nodeBox = nb.slice(0, count * 6);
    this.nodeA = na.slice(0, count);
    this.nodeB = nbb.slice(0, count);
  }

  private getBlas(mesh: number): MeshBVH | null {
    let b = this.blas.get(mesh);
    if (b !== undefined) return b;
    this.pending.delete(mesh);
    const g = this.source?.(mesh) ?? null;
    if (this.pending.size === 0) this.source = null;
    b = null;
    if (g?.index && g.index.count >= 3) {
      b = new MeshBVH(g, { strategy: CENTER, targetLeafSize: 10, setBoundingBox: false });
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
      const it = this.items[i];
      m = new THREE.Matrix4().fromArray(it.matrices, it.offset).invert();
      this.inv.set(i, m);
    }
    return m;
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
    const ix = 1 / dx;
    const iy = 1 / dy;
    const iz = 1 / dz;
    let best = far;
    let hit: RayHit | null = null;
    const stack: number[] = [0];
    const nb = this.nodeBox;
    const slab = (node: number): number => {
      const b = node * 6;
      let t0 = 0;
      let t1 = best;
      let ta = (nb[b] - ox) * ix;
      let tb = (nb[b + 3] - ox) * ix;
      if (ta > tb) [ta, tb] = [tb, ta];
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      ta = (nb[b + 1] - oy) * iy;
      tb = (nb[b + 4] - oy) * iy;
      if (ta > tb) [ta, tb] = [tb, ta];
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      ta = (nb[b + 2] - oz) * iz;
      tb = (nb[b + 5] - oz) * iz;
      if (ta > tb) [ta, tb] = [tb, ta];
      if (ta > t0) t0 = ta;
      if (tb < t1) t1 = tb;
      return t0 <= t1 ? t0 : -1; // NaN-safe: comparisons with NaN fail → -1
    };
    if (slab(0) < 0) return null;
    const ray = new THREE.Ray();
    const p = new THREE.Vector3();
    const filter = this.elementFilter;
    const skipElements = !!opts?.skipElements;
    const pt: [number, number, number] = [0, 0, 0];
    while (stack.length) {
      const node = stack.pop() as number;
      if (slab(node) < 0) continue;
      const a = this.nodeA[node];
      const b = this.nodeB[node];
      if (b <= 0) {
        for (let k = a; k < a - b; k++) {
          const i = this.order[k];
          const it = this.items[i];
          if (this.disabled.has(it.placement)) continue;
          const e = it.elem;
          const isElem = e !== undefined && e >= 0;
          if (isElem && (skipElements || filter?.hidden(e))) continue;
          const bvh = this.getBlas(it.mesh);
          if (!bvh) continue;
          const inv = this.inverse(i);
          ray.origin.set(ox, oy, oz).applyMatrix4(inv);
          ray.direction.set(dx, dy, dz).transformDirection(inv);
          let d = Number.POSITIVE_INFINITY;
          if (isElem && filter?.porous(e)) {
            _m.fromArray(it.matrices, it.offset);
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
            p.copy(h.point).applyMatrix4(_m.fromArray(it.matrices, it.offset));
            d = Math.hypot(p.x - ox, p.y - oy, p.z - oz);
          }
          if (d < best) {
            best = d;
            hit = { distance: d, point: [p.x, p.y, p.z], placement: it.placement, mesh: it.mesh };
          }
        }
      } else {
        // visit the nearer child first (pushed last)
        const ta = slab(a);
        const tb = slab(b);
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
    this.blas.clear();
    this.inv.clear();
  }
}
