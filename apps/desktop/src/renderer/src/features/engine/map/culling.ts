/**
 * Per-frame visibility for a loaded MapScene (runs after the camera controller, before render).
 *
 * 1. Culling cells (manifest `cells`, else the merge grid): frustum + max draw distance + floor clip.
 * 2. Instanced groups: group sphere test, then per instance frustum / distance / clip, LOD picked by
 *    distance against each LOD's `maxDistance` (scaled by quality and FOV); visible matrices are packed
 *    into one instance buffer per LOD (shared by that LOD's submesh draws) and uploaded only on change.
 * 3. Merged chunks: cell visibility + distance + clip; three's own frustum test does the rest.
 * Destruction (unit 35): breakable instances whose element is hidden (`elemVisible[e] = 0`) are skipped,
 * and chunks flagged `stateHidden` (every element in them hidden) are not drawn, even in the `all` pass.
 * Nothing runs while the camera, settings, clip height and destruction state are unchanged (the
 * destruction system calls `invalidate()` when it changes visibility).
 */
import * as THREE from 'three';
import type { Category, ChunkLodData } from './batching';

export interface CellRt {
  min: [number, number, number];
  max: [number, number, number];
  visible: boolean;
}

export interface LodRt {
  /** Max effective distance for this LOD (Infinity for the last). */
  maxDistance: number;
  /**
   * The game's switch distance for this LOD (MapPlacementGroup.lodDistances), in instance bounding radii from
   * the instance centre; Infinity for the last LOD; absent when the placement has no LOD selector.
   */
  game?: number;
  /** LOD triangles per instance (diagnostics). */
  tris?: number;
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
  /** Per instance: bounding radius for the game's LOD distances (mesh half diagonal × largest scale). */
  lodR?: Float32Array;
}

/** Per-item LODs of a merged chunk (batching.ts ChunkLodData) and its dynamic index. */
export interface ChunkLodRt {
  data: ChunkLodData;
  /** Per LOD item: level in the dynamic index (255 = not built yet). */
  level: Uint8Array;
  /** The chunk's own LOD0 index (drawn while per-item levels are off, and in the `all` pass). */
  lod0: THREE.BufferAttribute;
  /** `fixed` + each LOD item's chosen range; `len` indices in use. */
  dyn: THREE.BufferAttribute;
  len: number;
}

export interface ChunkRt {
  mesh: THREE.Mesh;
  /** Per-item LODs (absent: the chunk is always drawn at LOD0). */
  lod?: ChunkLodRt;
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
  /**
   * Hide the `backdrop` category (distant scenery placed far out or huge: hills, mountain rings). The
   * tactical overhead looks straight down from above the map, where a backdrop is a lid over the whole
   * view (the overhead's basement and roof were a blurred backdrop texture with a black wedge where its
   * back faces were culled), and nothing of it belongs on a floor plan.
   */
  hideBackdrop?: boolean;
  /** Ignore camera culling: everything visible at LOD0 (static shadow-map refresh). */
  all?: boolean;
}

export interface CullStats {
  visibleInstances: number;
  visibleGroups: number;
  visibleChunks: number;
  visibleCells: number;
  lodCounts: number[];
  updates: number;
  uploads: number;
  /** Merged chunks whose per-item LOD index was rebuilt. */
  chunkRebuilds: number;
}

const REF_TAN = Math.tan(THREE.MathUtils.degToRad(35));

/**
 * LOD switches (A/B through `engine.experiment({ gameLod })`).
 * `game` > 0: placements with the game's LOD selector switch at its distances (in bounding radii, scaled by
 * `game`, the FOV and the quality LOD bias); 0: the builder's heuristic distances (`maxDistance`), as before.
 * `ortho` scales them again for an ortho view (the top-down overhead), which is picked by on-screen size: its
 * view height as the distance of a 70° camera that shows the same height. Off (0) by default: the game's coarse
 * LODs are made for the side view and look different from straight above (tree cards thin out, grates turn
 * solid, some props change colour with their LOD's vertex paint) even at 8×, so the overhead keeps the
 * builder's distances and every merged chunk's LOD0.
 */
export const LOD_TUNING = { game: 1, ortho: 0 };
export const lodTuning = { ...LOD_TUNING };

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

/**
 * Per-item LOD state of a merged chunk: a dynamic index sized for the largest level of every item, starting
 * as LOD0 (`fixed` + each item's LOD0 range; the culler rebuilds it on its first pass).
 */
export function chunkLod(d: ChunkLodData, lod0: THREE.BufferAttribute): ChunkLodRt {
  const L = d.levels;
  let cap = d.fixed.length;
  for (let i = 0; i < d.items; i++) {
    let m = 0;
    for (let k = 0; k < L; k++) m = Math.max(m, d.count[i * L + k]);
    cap += m;
  }
  const arr = d.fixed instanceof Uint32Array ? new Uint32Array(cap) : new Uint16Array(cap);
  arr.set(d.fixed);
  let o = d.fixed.length;
  for (let i = 0; i < d.items; i++) {
    const st = d.start[i * L];
    const n = d.count[i * L];
    arr.set(d.ranges.subarray(st, st + n), o);
    o += n;
  }
  const dyn = new THREE.BufferAttribute(arr, 1);
  dyn.setUsage(THREE.DynamicDrawUsage);
  return { data: d, level: new Uint8Array(d.items).fill(255), lod0, dyn, len: o };
}

/**
 * Pick each LOD item's level (the game's distances: `k` = effective metres per metre; `orthoD` > 0 = the ortho
 * view's distance × k for every item). Returns true when any level changed.
 */
function chunkLevels(cl: ChunkLodRt, cx: number, cy: number, cz: number, k: number, orthoD: number): boolean {
  const d = cl.data;
  const L = d.levels;
  const sp = d.sphere;
  let changed = false;
  for (let i = 0; i < d.items; i++) {
    const r = Math.max(1e-3, sp[i * 4 + 3]);
    const de =
      (orthoD > 0 ? orthoD : Math.hypot(sp[i * 4] - cx, sp[i * 4 + 1] - cy, sp[i * 4 + 2] - cz) * k) / r;
    let li = 0;
    const o = i * (L - 1);
    while (li < L - 1 && de > d.dist[o + li]) li++;
    // past the item's last LOD the distance is Infinity: li stops there
    if (cl.level[i] !== li) {
      cl.level[i] = li;
      changed = true;
    }
  }
  return changed;
}

/** Write the dynamic index for the current levels and point the geometry at it. */
function rebuildChunk(cl: ChunkLodRt, geo: THREE.BufferGeometry): void {
  const d = cl.data;
  const L = d.levels;
  const out = cl.dyn.array as Uint16Array | Uint32Array;
  let o = d.fixed.length;
  for (let i = 0; i < d.items; i++) {
    const s = d.start[i * L + cl.level[i]];
    const n = d.count[i * L + cl.level[i]];
    out.set(d.ranges.subarray(s, s + n), o);
    o += n;
  }
  cl.len = o;
  cl.dyn.clearUpdateRanges();
  cl.dyn.addUpdateRange(d.fixed.length, o - d.fixed.length);
  cl.dyn.needsUpdate = true;
  if (geo.index !== cl.dyn) geo.setIndex(cl.dyn);
  geo.setDrawRange(0, o);
}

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
    updates: 0,
    uploads: 0,
    chunkRebuilds: 0,
  };
  private last = new Float64Array(16 + 16 + 9);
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
    put(38, view.hideBackdrop ? 1 : 0);
    put(39, lodTuning.game);
    put(40, lodTuning.ortho);
    this.dirty = false;
    return diff;
  }

  /** Diagnostics: instanced groups by visible triangles at their current LODs (top `n`). */
  topGroups(
    n = 20,
  ): { placement: number; category: Category; counts: number[]; tris: number; game: boolean }[] {
    const rows = this.groups.map((g) => ({
      placement: g.placement,
      category: g.category,
      counts: g.lods.map((l) => l.count),
      tris: g.lods.reduce((s, l) => s + l.count * (l.tris ?? 0), 0),
      game: g.lods[0].game !== undefined,
    }));
    return rows.sort((a, b) => b.tris - a.tris).slice(0, n);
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
    // an ortho camera (the top-down overhead / minimap) sees everything under it at one scale whatever its
    // height: the draw distance is horizontal (its eye sits above the map's top bound, which a tall
    // backdrop can put hundreds of metres up: the unclipped roof view culled the whole map)
    const kz = ortho === null ? 1 : 0;
    const camK = cameraLodScale(camera);
    const lodK = camK / Math.max(0.05, view.lodBias);
    // the game's distances: effective distance per bounding radius (ortho: by view height, like a camera at
    // the distance that shows the same height)
    const gameScale = lodTuning.game * (ortho === null ? 1 : lodTuning.ortho);
    const gameK = gameScale > 0 ? 1 / (Math.max(0.05, view.lodBias) * gameScale) : 0;
    const gameD = ortho ?? 0;
    const st = this.stats;
    st.updates++;
    st.visibleInstances = 0;
    st.visibleGroups = 0;
    st.visibleChunks = 0;
    st.visibleCells = 0;
    st.lodCounts.fill(0);

    for (const c of this.cells) {
      if (all) c.visible = true;
      else {
        _box.min.set(c.min[0], c.min[1], c.min[2]);
        _box.max.set(c.max[0], c.max[1], c.max[2]);
        if (!kz) cam.z = Math.min(Math.max(cz, c.min[2]), c.max[2]);
        const d = _box.distanceToPoint(cam);
        c.visible = c.min[2] <= clip && d <= maxD && _frustum.intersectsBox(_box);
      }
      if (c.visible) st.visibleCells++;
    }

    for (const g of this.groups) {
      const hidden =
        (g.category === 'breakable' && !view.showBreakables) ||
        (g.category === 'backdrop' && !!view.hideBackdrop && !all);
      const cellOk = g.cell < 0 || this.cells[g.cell]?.visible !== false;
      const [sx, sy, sz, sr] = g.sphere;
      const gd = Math.hypot(sx - cx, sy - cy, (sz - cz) * kz) - sr;
      const groupOk =
        !hidden && (all || (cellOk && g.groupMinZ <= clip && gd <= maxD && sphereIn(planes, sx, sy, sz, sr)));
      for (const l of g.lods) l.count = 0;
      const lr = gameK > 0 && g.lods[0].game !== undefined ? g.lodR : undefined;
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
            const d = Math.max(0, Math.hypot(x - cx, y - cy, (z - cz) * kz) - r);
            if (d > maxD || !sphereIn(planes, x, y, z, r)) continue;
            if (lr) {
              const dc = ortho === null ? Math.hypot(x - cx, y - cy, z - cz) * camK : gameD;
              const de = (dc * gameK) / Math.max(1e-3, lr[i]);
              while (li < nl - 1 && de > (g.lods[li].game as number)) li++;
            } else {
              const de = ortho ?? d * lodK;
              while (li < nl - 1 && de > g.lods[li].maxDistance) li++;
            }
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
      const hidden =
        (c.category === 'breakable' && !view.showBreakables) ||
        (c.category === 'backdrop' && !!view.hideBackdrop && !all) ||
        !!c.stateHidden;
      let vis = !hidden;
      if (vis && !all) {
        const cellOk = c.cell < 0 || this.cells[c.cell]?.visible !== false;
        const [sx, sy, sz, sr] = c.sphere;
        const d = Math.hypot(sx - cx, sy - cy, (sz - cz) * kz) - sr;
        vis = cellOk && c.minZ <= clip && d <= maxD;
      }
      c.mesh.visible = vis;
      if (vis) st.visibleChunks++;
      const cl = c.lod;
      if (cl) {
        const geo = c.mesh.geometry;
        if (all || gameK <= 0) {
          if (geo.index !== cl.lod0) {
            geo.setIndex(cl.lod0);
            geo.setDrawRange(0, Number.POSITIVE_INFINITY);
          }
        } else if (vis && chunkLevels(cl, cx, cy, cz, camK * gameK, ortho === null ? 0 : gameD * gameK)) {
          rebuildChunk(cl, geo);
          st.chunkRebuilds++;
        } else if (vis && geo.index !== cl.dyn) {
          geo.setIndex(cl.dyn);
          geo.setDrawRange(0, cl.len);
        }
      }
    }
    return true;
  }
}
