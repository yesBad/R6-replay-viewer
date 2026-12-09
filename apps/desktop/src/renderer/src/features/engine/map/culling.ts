/**
 * Per-frame visibility for a loaded MapScene (runs after the camera controller, before render).
 *
 * 1. Culling cells (manifest `cells`, else the merge grid): frustum + max draw distance + floor clip.
 * 2. Instanced groups: group sphere test, then per instance frustum / distance / clip, LOD picked by
 *    distance against each LOD's `maxDistance` (scaled by quality and FOV); visible matrices are packed
 *    into one instance buffer per LOD (shared by that LOD's submesh draws) and uploaded only on change.
 * 3. Merged chunks: cell visibility + distance + clip; three's own frustum test does the rest. A chunk with
 *    coarser levels (`lods`, built from its meshes' own LODs) shows the coarsest one whose distance its
 *    nearest point is past (`cullTuning.chunkLods`; LOD0 in the `all` pass).
 * Destruction (unit 35): breakable instances whose element is hidden (`elemVisible[e] = 0`) are skipped,
 * and chunks flagged `stateHidden` (every element in them hidden) are not drawn, even in the `all` pass.
 * Nothing runs while the camera, settings, clip height and destruction state are unchanged (the
 * destruction system calls `invalidate()` when it changes visibility).
 */
import * as THREE from 'three';
import type { Category } from './batching';

export interface CellRt {
  min: [number, number, number];
  max: [number, number, number];
  visible: boolean;
}

export interface LodRt {
  /** Max effective distance for this LOD (Infinity for the last). */
  maxDistance: number;
  attr: THREE.InstancedBufferAttribute;
  meshes: THREE.InstancedMesh[];
  count: number;
  sig: number;
  /** Signature of the instance set last uploaded. */
  uploaded?: number;
}

export interface InstancedGroupRt {
  placement: number;
  category: Category;
  count: number;
  /** Matrices used for rendering (count × 16). */
  matrices: Float32Array;
  /** World bounding spheres (count × 4: x, y, z, r) and AABB min z. */
  spheres: Float32Array;
  minZ: Float32Array;
  /** Group sphere + min z. */
  sphere: [number, number, number, number];
  groupMinZ: number;
  lods: LodRt[];
  cell: number;
  /** Breakable element id per (group-local) instance, -1 = ordinary geometry. */
  elems?: Int32Array;
  /** Shared element visibility (1 = drawn), indexed by element id. */
  elemVisible?: Uint8Array;
}

/**
 * Runtime switches (`engine.experiment({ chunkLod, lodScale })`): chunk levels on/off; `lodScale` multiplies
 * the quality preset's LOD bias (1 = the preset; below 1 switches to coarser LODs nearer).
 */
export const CULL_TUNING = { chunkLods: true, lodScale: 1 } as const;
export const cullTuning: { chunkLods: boolean; lodScale: number } = { ...CULL_TUNING };

export interface ChunkLodRt {
  mesh: THREE.Mesh;
  /** Effective distance from which this level is shown (see batching.ts MergedLod). */
  distance: number;
}

export interface ChunkRt {
  mesh: THREE.Mesh;
  /** Coarser levels (finest first) and the chunk's box (for the distance to its nearest point). */
  lods?: ChunkLodRt[];
  box?: THREE.Box3;
  category: Category;
  cell: number;
  sphere: [number, number, number, number];
  minZ: number;
  /** Destruction: nothing in this chunk is visible right now (set by the destruction system). */
  stateHidden?: boolean;
}

export interface CullView {
  camera: THREE.Camera;
  /** Map root (replay frame) — frustum and distances are evaluated in its local space. */
  root: THREE.Object3D;
  clipZ: number;
  maxDrawDistance: number;
  /** Multiplies LOD switch distances (quality). */
  lodBias: number;
  showBreakables: boolean;
  /** Ignore camera culling: everything visible at LOD0 (static shadow-map refresh). */
  all?: boolean;
}

export interface CullStats {
  visibleInstances: number;
  visibleGroups: number;
  visibleChunks: number;
  visibleCells: number;
  lodCounts: number[];
  /** Visible chunks per level (0 = LOD0 or no levels) and their triangles. */
  chunkLodCounts: number[];
  chunkTris: number;
  updates: number;
  uploads: number;
}

const REF_TAN = Math.tan(THREE.MathUtils.degToRad(35));

/** Effective-distance multiplier for a camera (narrow FOV / zoom → finer LODs further away). */
export function cameraLodScale(camera: THREE.Camera): number {
  const p = camera as THREE.PerspectiveCamera;
  if (p.isPerspectiveCamera) {
    const t = Math.tan(THREE.MathUtils.degToRad(p.fov / 2)) / Math.max(1e-3, p.zoom);
    return t / REF_TAN;
  }
  return 1;
}

/** Ortho cameras: the perspective distance that shows the same view height. */
function orthoDistance(camera: THREE.Camera): number | null {
  const o = camera as THREE.OrthographicCamera;
  if (!o.isOrthographicCamera) return null;
  return (o.top - o.bottom) / Math.max(1e-6, o.zoom) / (2 * REF_TAN);
}

const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _v = new THREE.Vector3();
const _box = new THREE.Box3();

function sphereIn(planes: THREE.Plane[], x: number, y: number, z: number, r: number): boolean {
  for (let k = 0; k < 6; k++) {
    const p = planes[k];
    if (p.normal.x * x + p.normal.y * y + p.normal.z * z + p.constant < -r) return false;
  }
  return true;
}

export class MapCuller {
  stats: CullStats = {
    visibleInstances: 0,
    visibleGroups: 0,
    visibleChunks: 0,
    visibleCells: 0,
    lodCounts: [],
    chunkLodCounts: [],
    chunkTris: 0,
    updates: 0,
    uploads: 0,
  };
  private last = new Float64Array(16 + 16 + 8);
  private dirty = true;

  constructor(
    readonly cells: CellRt[],
    readonly groups: InstancedGroupRt[],
    readonly chunks: ChunkRt[],
  ) {}

  invalidate(): void {
    this.dirty = true;
  }

  private changed(view: CullView, m: THREE.Matrix4): boolean {
    const l = this.last;
    const pm = (view.camera as THREE.PerspectiveCamera).projectionMatrix?.elements;
    let diff = this.dirty || !!view.all;
    const put = (i: number, v: number) => {
      if (l[i] !== v) {
        l[i] = v;
        diff = true;
      }
    };
    for (let i = 0; i < 16; i++) put(i, m.elements[i]);
    for (let i = 0; i < 16; i++) put(16 + i, pm ? pm[i] : 0);
    put(32, view.clipZ);
    put(33, view.maxDrawDistance);
    put(34, view.lodBias);
    put(35, view.showBreakables ? 1 : 0);
    put(36, view.all ? 1 : 0);
    put(37, (view.camera as THREE.PerspectiveCamera).zoom ?? 1);
    put(38, cullTuning.chunkLods ? 1 : 0);
    put(39, cullTuning.lodScale);
    this.dirty = false;
    return diff;
  }

  /** Returns true when visibility was recomputed. */
  update(view: CullView): boolean {
    const { camera, root } = view;
    root.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();
    // frustum in root-local (replay) space
    _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(root.matrixWorld);
    if (!this.changed(view, _m)) return false;
    _frustum.setFromProjectionMatrix(_m);
    const planes = _frustum.planes;
    _inv.copy(root.matrixWorld).invert();
    const cam = _v.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_inv);
    const cx = cam.x;
    const cy = cam.y;
    const cz = cam.z;
    const all = !!view.all;
    const clip = view.clipZ;
    const maxD = view.maxDrawDistance > 0 ? view.maxDrawDistance : Number.POSITIVE_INFINITY;
    const ortho = orthoDistance(camera);
    const lodK = cameraLodScale(camera) / Math.max(0.05, view.lodBias * cullTuning.lodScale);
    const st = this.stats;
    st.updates++;
    st.visibleInstances = 0;
    st.visibleGroups = 0;
    st.visibleChunks = 0;
    st.visibleCells = 0;
    st.lodCounts.fill(0);
    st.chunkLodCounts.fill(0);
    st.chunkTris = 0;
    const chunkLods = cullTuning.chunkLods && !all;

    for (const c of this.cells) {
      if (all) c.visible = true;
      else {
        _box.min.set(c.min[0], c.min[1], c.min[2]);
        _box.max.set(c.max[0], c.max[1], c.max[2]);
        const d = _box.distanceToPoint(cam);
        c.visible = c.min[2] <= clip && d <= maxD && _frustum.intersectsBox(_box);
      }
      if (c.visible) st.visibleCells++;
    }

    for (const g of this.groups) {
      const hidden = g.category === 'breakable' && !view.showBreakables;
      const cellOk = g.cell < 0 || this.cells[g.cell]?.visible !== false;
      const [sx, sy, sz, sr] = g.sphere;
      const gd = Math.hypot(sx - cx, sy - cy, sz - cz) - sr;
      const groupOk =
        !hidden && (all || (cellOk && g.groupMinZ <= clip && gd <= maxD && sphereIn(planes, sx, sy, sz, sr)));
      for (const l of g.lods) l.count = 0;
      if (groupOk) {
        const sp = g.spheres;
        const src = g.matrices;
        const nl = g.lods.length;
        const ge = g.elems;
        const gv = g.elemVisible;
        for (let i = 0; i < g.count; i++) {
          if (ge && gv) {
            const e = ge[i];
            if (e >= 0 && gv[e] === 0) continue;
          }
          const x = sp[i * 4];
          const y = sp[i * 4 + 1];
          const z = sp[i * 4 + 2];
          const r = sp[i * 4 + 3];
          let li = 0;
          if (!all) {
            if (g.minZ[i] > clip) continue;
            const d = Math.max(0, Math.hypot(x - cx, y - cy, z - cz) - r);
            if (d > maxD || !sphereIn(planes, x, y, z, r)) continue;
            const de = ortho ?? d * lodK;
            while (li < nl - 1 && de > g.lods[li].maxDistance) li++;
          }
          const lod = g.lods[li];
          const dst = lod.attr.array as Float32Array;
          const o = lod.count * 16;
          const s = i * 16;
          for (let k = 0; k < 16; k++) dst[o + k] = src[s + k];
          lod.count++;
          lod.sig = (lod.sig * 31 + i + 1) | 0;
        }
      }
      let any = false;
      for (let li = 0; li < g.lods.length; li++) {
        const l = g.lods[li];
        const sig = (l.count * 7919) ^ l.sig;
        if (l.count > 0 && sig !== l.uploaded) {
          l.uploaded = sig;
          l.attr.clearUpdateRanges();
          l.attr.addUpdateRange(0, l.count * 16);
          l.attr.needsUpdate = true;
          st.uploads++;
        }
        l.sig = 0;
        for (const m of l.meshes) {
          m.count = l.count;
          m.visible = l.count > 0;
        }
        if (l.count > 0) any = true;
        st.visibleInstances += l.count;
        st.lodCounts[li] = (st.lodCounts[li] ?? 0) + l.count;
      }
      if (any) st.visibleGroups++;
    }

    for (const c of this.chunks) {
      const hidden = (c.category === 'breakable' && !view.showBreakables) || !!c.stateHidden;
      let vis = !hidden;
      if (vis && !all) {
        const cellOk = c.cell < 0 || this.cells[c.cell]?.visible !== false;
        const [sx, sy, sz, sr] = c.sphere;
        const d = Math.hypot(sx - cx, sy - cy, sz - cz) - sr;
        vis = cellOk && c.minZ <= clip && d <= maxD;
      }
      let li = 0;
      if (vis && chunkLods && c.lods && c.box) {
        const de = ortho ?? c.box.distanceToPoint(cam) * lodK;
        while (li < c.lods.length && de > c.lods[li].distance) li++;
      }
      c.mesh.visible = vis && li === 0;
      if (c.lods) for (let k = 0; k < c.lods.length; k++) c.lods[k].mesh.visible = vis && li === k + 1;
      if (vis) {
        st.visibleChunks++;
        st.chunkLodCounts[li] = (st.chunkLodCounts[li] ?? 0) + 1;
        const g = (li === 0 ? c.mesh : (c.lods as ChunkLodRt[])[li - 1].mesh).geometry;
        st.chunkTris += (g.index?.count ?? 0) / 3;
      }
    }
    return true;
  }
}
