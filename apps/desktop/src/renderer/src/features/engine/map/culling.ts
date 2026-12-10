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
 *
 * Unit 117 (`cullBins`): merged chunks whose sphere lies outside the view's frustum cannot be drawn by it, so
 * their per-item LOD pick is left until another view of the scene renders (`prepareRender`, called by the
 * engine's render wrapper before every scene render, picks them with this pass's parameters: every view draws
 * what the full pass gives). Their visibility is still set every pass, as other systems read it outside renders.
 * Spatial bins of the chunks' own (./cullGrid.ts `ChunkBins`) find them a bin at a time. `cullInside`: a group
 * wholly inside the frustum skips the per-instance frustum test, which cannot fail there.
 */
import * as THREE from 'three';
import { profileMark, profileResume } from '../EngineProfile';
import type { Category, ChunkLodData } from './batching';
import {
  boxOutside,
  buildChunkBins,
  buildCullIndex,
  type ChunkBins,
  type ChunkLodSlack,
  type CullIndex,
  cullGridFlags,
  groupReach,
  INSIDE_EPS,
  NO_SLACK,
  OUTSIDE_EPS,
  setLodSlack,
  withinLodSlack,
} from './cullGrid';

/*
 * Vector lengths: `cullFastDist` on, `Math.sqrt(x * x + y * y + z * z)` (./cullGrid.ts `sqrtLen`); off,
 * `Math.hypot`, as before. Written out at each use (unit 117): called through a function variable (unit 106), or
 * even through a small function, every length came back as a boxed number in V8, 90–150 KB of garbage per pass
 * on a Chalet-sized map.
 */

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
  /** Unit 106 (`cullGrid`): the last pass. */
  grid?: CullGridStats;
}

export interface CullGridStats {
  /** The last pass was incremental; groups / chunks it visited; chunk LOD picks it skipped (slack). */
  incremental: boolean;
  groupsVisited: number;
  chunksVisited: number;
  slackSkips: number;
  /** Full passes with the switch on, and all passes. */
  full: number;
  passes: number;
  /**
   * Unit 117 (`cullBins`): the last pass went through the chunk bins; drawn chunks whose LOD pick it left for
   * other views (outside its frustum); bins wholly outside it; groups wholly inside it (no per-instance test).
   */
  binned?: boolean;
  chunksDeferred?: number;
  binsDeferred?: number;
  groupsInside?: number;
  /** Renders that finished the left picks (`prepareRender`), and the chunks they picked, since the culler was made. */
  syncs?: number;
  synced?: number;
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
  const rt: ChunkLodSlack = {
    data: d,
    level: new Uint8Array(d.items).fill(255),
    lod0,
    dyn,
    len: o,
    ...NO_SLACK,
  };
  return rt;
}

/**
 * What a LOD pick reads: the camera (root-local), effective metres per metre and, ortho, the view's distance × that
 * (> 0; every item at it). In one object, not as arguments (unit 117): numbers passed to a call V8 does not inline
 * are boxed, one or more per chunk and pass.
 */
interface PickIn {
  cx: number;
  cy: number;
  cz: number;
  pickK: number;
  pickO: number;
}

/**
 * Pick each LOD item's level (the game's distances: `k` = effective metres per metre; `orthoD` > 0 = the ortho
 * view's distance × k for every item). Returns true when any level changed. With `slack`, also returns through
 * it the camera move (m) within which no item's level can change (./cullGrid.ts). Distances by `Math.sqrt`
 * (`cullFastDist`); `chunkLevelsHypot` is the same pick by `Math.hypot`. Unit 117: the function calls nothing
 * (with a `Math.hypot` or any other call in it, V8 boxed every item's distance, about 30 KB of garbage per pass
 * on a Chalet-sized map).
 */
function chunkLevels(cl: ChunkLodRt, q: PickIn, slack?: Float64Array): boolean {
  const cx = q.cx;
  const cy = q.cy;
  const cz = q.cz;
  const k = q.pickK;
  const orthoD = q.pickO;
  const d = cl.data;
  const L = d.levels;
  const sp = d.sphere;
  const dist = d.dist;
  const level = cl.level;
  let changed = false;
  let margin = Number.POSITIVE_INFINITY;
  for (let i = 0; i < d.items; i++) {
    const r = Math.max(1e-3, sp[i * 4 + 3]);
    // each branch divides: a value merged from the `orthoD` argument and a computed one came back boxed in V8
    let de: number;
    if (orthoD > 0) de = orthoD / r;
    else {
      const dx = sp[i * 4] - cx;
      const dy = sp[i * 4 + 1] - cy;
      const dz = sp[i * 4 + 2] - cz;
      de = (Math.sqrt(dx * dx + dy * dy + dz * dz) * k) / r;
    }
    let li = 0;
    const o = i * (L - 1);
    while (li < L - 1 && de > dist[o + li]) li++;
    // past the item's last LOD the distance is Infinity: li stops there
    if (level[i] !== li) {
      level[i] = li;
      changed = true;
    }
    if (slack && orthoD <= 0) {
      // the level holds while every switch distance before it stays below de and the one at it stays at or above
      let m = li < L - 1 ? dist[o + li] - de : Number.POSITIVE_INFINITY;
      for (let j = 0; j < li; j++) m = Math.min(m, de - dist[o + j]);
      // effective units → metres of camera distance (de = distance · k / r)
      m = (m * r) / k;
      if (!(m >= 0)) m = 0; // NaN distances: no slack
      if (m < margin) margin = m;
    }
  }
  if (slack) slack[0] = margin;
  return changed;
}

/** `chunkLevels` with `Math.hypot` distances (`cullFastDist` off: the culler before unit 106). */
function chunkLevelsHypot(cl: ChunkLodRt, q: PickIn, slack?: Float64Array): boolean {
  const { cx, cy, cz, pickK: k, pickO: orthoD } = q;
  const d = cl.data;
  const L = d.levels;
  const sp = d.sphere;
  let changed = false;
  let margin = Number.POSITIVE_INFINITY;
  for (let i = 0; i < d.items; i++) {
    const r = Math.max(1e-3, sp[i * 4 + 3]);
    const de =
      (orthoD > 0 ? orthoD : Math.hypot(sp[i * 4] - cx, sp[i * 4 + 1] - cy, sp[i * 4 + 2] - cz) * k) / r;
    let li = 0;
    const o = i * (L - 1);
    while (li < L - 1 && de > d.dist[o + li]) li++;
    if (cl.level[i] !== li) {
      cl.level[i] = li;
      changed = true;
    }
    if (slack && orthoD <= 0) {
      let m = li < L - 1 ? d.dist[o + li] - de : Number.POSITIVE_INFINITY;
      for (let j = 0; j < li; j++) m = Math.min(m, de - d.dist[o + j]);
      m = (m * r) / k;
      if (!(m >= 0)) m = 0;
      if (m < margin) margin = m;
    }
  }
  if (slack) slack[0] = margin;
  return changed;
}

/** Write the dynamic index for the current levels and point the geometry at it. */
function rebuildChunk(cl: ChunkLodRt, geo: THREE.BufferGeometry): void {
  const d = cl.data;
  const L = d.levels;
  const out = cl.dyn.array as Uint16Array | Uint32Array;
  let o = d.fixed.length;
  const ranges = d.ranges;
  for (let i = 0; i < d.items; i++) {
    const s = d.start[i * L + cl.level[i]];
    const n = d.count[i * L + cl.level[i]];
    // a copy loop for the short ranges most items have: `subarray` allocated a view per item (unit 117)
    if (n > 256) out.set(ranges.subarray(s, s + n), o);
    else for (let k = 0; k < n; k++) out[o + k] = ranges[s + k];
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

/**
 * Unit 117: 0 = the sphere lies outside one of the planes (the culler's test, as `sphereIn`), 2 = its centre lies
 * at least `reach + INSIDE_EPS` inside every plane, 1 = otherwise.
 */
function sphereSide(
  planes: THREE.Plane[],
  x: number,
  y: number,
  z: number,
  r: number,
  reach: number,
): number {
  let inside = 2;
  const need = reach + INSIDE_EPS;
  for (let k = 0; k < 6; k++) {
    const p = planes[k];
    const d = p.normal.x * x + p.normal.y * y + p.normal.z * z + p.constant;
    if (d < -r) return 0;
    if (!(d >= need)) inside = 1;
  }
  return inside;
}

/** Unit 117: the sphere lies more than `OUTSIDE_EPS` outside one of the planes (three cannot draw it in this view). */
function sphereOutside(planes: THREE.Plane[], x: number, y: number, z: number, r: number): boolean {
  const lim = -r - OUTSIDE_EPS;
  for (let k = 0; k < 6; k++) {
    const p = planes[k];
    if (p.normal.x * x + p.normal.y * y + p.normal.z * z + p.constant < lim) return true;
  }
  return false;
}

/** Per-pass parameters, set by `updateInner` and read by the group / chunk tests. */
interface CullPass {
  planes: THREE.Plane[];
  cx: number;
  cy: number;
  cz: number;
  all: boolean;
  clip: number;
  maxD: number;
  /** Ortho camera, and the perspective distance that shows its view height (0 when perspective). */
  isOrtho: boolean;
  orthoD: number;
  kz: number;
  camK: number;
  lodK: number;
  gameK: number;
  gameD: number;
  showBreakables: boolean;
  hideBackdrop: boolean;
  /** `cullFastDist` for this pass (chunks finished later use the same distance function). */
  fast: boolean;
  /** The chunks' per-item LOD pick: `camK × gameK`, and ortho `gameD × gameK` (else 0). */
  pickK: number;
  pickO: number;
}

export class MapCuller {
  /** Unit 106 (`cullGrid`): groups / chunks visited and LOD picks skipped by the slack in the last pass. */
  readonly gridStats: CullGridStats = {
    incremental: false,
    groupsVisited: 0,
    chunksVisited: 0,
    slackSkips: 0,
    full: 0,
    passes: 0,
    binned: false,
    chunksDeferred: 0,
    binsDeferred: 0,
    groupsInside: 0,
    syncs: 0,
    synced: 0,
  };
  stats: CullStats = {
    visibleInstances: 0,
    visibleGroups: 0,
    visibleChunks: 0,
    visibleCells: 0,
    lodCounts: [],
    updates: 0,
    uploads: 0,
    chunkRebuilds: 0,
    grid: this.gridStats,
  };
  private last = new Float64Array(16 + 16 + 9);
  private readonly tail = new Float64Array(9);
  private dirty = true;
  /** This culler's frustum (root-local): the pass's planes. */
  private readonly frustum = new THREE.Frustum();
  private readonly P: CullPass = {
    planes: this.frustum.planes,
    cx: 0,
    cy: 0,
    cz: 0,
    all: false,
    clip: 0,
    maxD: 0,
    isOrtho: false,
    orthoD: 0,
    kz: 1,
    camK: 1,
    lodK: 1,
    gameK: 0,
    gameD: 0,
    showBreakables: true,
    hideBackdrop: false,
    fast: true,
    // not integers: V8 then keeps these fields as doubles from the start
    pickK: 0.5,
    pickO: 0.5,
  };
  /** cullGrid: cell member lists (built on first use). */
  private index: CullIndex | null = null;
  /** cullGrid: a group drew something after its last pass (any LOD count > 0); those groups; those chunks. */
  private gOn: Uint8Array;
  // fixed buffers with counts (unit 117): emptying a JS array (`length = 0`) dropped its backing store, and the
  // pushes of every pass grew it again (about 40 KB per pass on Chalet's 1,345 chunks)
  private gList: Int32Array;
  private nG = 0;
  private gNext: Int32Array;
  private nGNext = 0;
  private cList: Int32Array;
  private nC = 0;
  private cNext: Int32Array;
  private nCNext = 0;
  private gSeen: Uint32Array;
  private cSeen: Uint32Array;
  private seen = 0;
  /** The group lists above describe the current state (the last pass ran with `cullGrid` on). */
  private listsValid = false;
  /** The chunk list does (the last pass visited every chunk with `cullGrid` on, or kept the list). */
  private chunkListsValid = false;
  /** The pick's slack (m), out of `chunkLevels` (a typed array: a number field could come back boxed). */
  private readonly slackOut = new Float64Array(1);
  /**
   * cullBins (unit 117): chunk bins (built on first use), those outside the frustum, whether this pass leaves
   * picks; per group `groupReach` (NaN = not yet).
   */
  private bins: ChunkBins | null = null;
  private binOut: Uint8Array = new Uint8Array(0);
  private binning = false;
  private reach: Float64Array;
  /**
   * Drawn chunks with per-item LODs whose pick the last pass left for other views (`prepareRender`); a flag per
   * chunk for them; whether any are left.
   */
  private defChunks: Int32Array;
  private nDefChunks = 0;
  private defFlag: Uint8Array;
  private pending = false;
  /** The map root of the last pass (renders of the scene with it hidden draw no chunk). */
  private root: THREE.Object3D | null = null;

  constructor(
    readonly cells: CellRt[],
    readonly groups: InstancedGroupRt[],
    readonly chunks: ChunkRt[],
  ) {
    this.gOn = new Uint8Array(groups.length);
    this.gList = new Int32Array(groups.length);
    this.gNext = new Int32Array(groups.length);
    this.cList = new Int32Array(chunks.length);
    this.cNext = new Int32Array(chunks.length);
    this.gSeen = new Uint32Array(groups.length);
    this.cSeen = new Uint32Array(chunks.length);
    this.reach = new Float64Array(groups.length).fill(Number.NaN);
    this.defChunks = new Int32Array(chunks.length);
    this.defFlag = new Uint8Array(chunks.length);
  }

  invalidate(): void {
    this.dirty = true;
  }

  private changed(view: CullView, m: THREE.Matrix4): boolean {
    const l = this.last;
    const pm = (view.camera as THREE.PerspectiveCamera).projectionMatrix?.elements;
    const me = m.elements;
    let diff = this.dirty || !!view.all;
    for (let i = 0; i < 16; i++) {
      if (l[i] !== me[i]) {
        l[i] = me[i];
        diff = true;
      }
    }
    for (let i = 0; i < 16; i++) {
      const v = pm ? pm[i] : 0;
      if (l[16 + i] !== v) {
        l[16 + i] = v;
        diff = true;
      }
    }
    const t = this.tail;
    t[0] = view.clipZ;
    t[1] = view.maxDrawDistance;
    t[2] = view.lodBias;
    t[3] = view.showBreakables ? 1 : 0;
    t[4] = view.all ? 1 : 0;
    t[5] = (view.camera as THREE.PerspectiveCamera).zoom ?? 1;
    t[6] = view.hideBackdrop ? 1 : 0;
    t[7] = lodTuning.game;
    t[8] = lodTuning.ortho;
    for (let i = 0; i < 9; i++) {
      if (l[32 + i] !== t[i]) {
        l[32 + i] = t[i];
        diff = true;
      }
    }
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
    const prev = profileMark('cull'); // nested in the map system's frame listener (`frame-event`)
    try {
      return this.updateInner(view);
    } finally {
      profileResume(prev);
    }
  }

  /**
   * Unit 117: call right before rendering the scene with `camera` (the engine's render wrapper does, for every
   * render of the scene). When the last pass left LOD picks of chunks outside its frustum for later and this render
   * does not see exactly that frustum (another camera, a moved one, a view offset, a near-plane cut) or refreshes
   * the shadow map (`shadow`), pick them now with that pass's parameters. Returns whether it did.
   */
  prepareRender(camera: THREE.Camera, shadow = false): boolean {
    if (!this.pending) return false;
    const root = this.root;
    if (!shadow && root) {
      // nothing of the map is drawn while its root (or a parent) is hidden: the minimap's live pass over its tiles
      for (let o: THREE.Object3D | null = root; o; o = o.parent) if (!o.visible) return false;
      root.updateWorldMatrix(true, false);
      camera.updateMatrixWorld();
      _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(root.matrixWorld);
      const me = _m.elements;
      const l = this.last;
      let same = true;
      for (let i = 0; i < 16; i++) {
        if (l[i] !== me[i]) {
          same = false;
          break;
        }
      }
      if (same) return false;
    }
    const prev = profileMark('cull');
    try {
      this.finishDeferred();
    } finally {
      profileResume(prev);
    }
    return true;
  }

  /**
   * Unit 117: pick the per-item LODs the last pass left for other views, with that pass's parameters, as the full
   * pass would have. Returns the chunks picked.
   */
  finishDeferred(): number {
    if (!this.pending) return 0;
    this.pending = false;
    const n = this.nDefChunks;
    const def = this.defChunks;
    for (let k = 0; k < n; k++) {
      const i = def[k];
      this.defFlag[i] = 0;
      // drawn at the pass (whatever a caller toggled since): its levels as the full pass would pick them
      this.chunkIndex(this.chunks[i], true, true);
    }
    this.nDefChunks = 0;
    const gs = this.gridStats;
    gs.syncs = (gs.syncs ?? 0) + 1;
    gs.synced = (gs.synced ?? 0) + n;
    return n;
  }

  /** Unit 117 (tests, the cull check): chunk `i`'s LOD pick was left by the last pass and is not finished yet. */
  isDeferred(i: number): boolean {
    return this.pending && this.defFlag[i] === 1;
  }

  /** Drop what the last pass left (a new pass decides again). */
  private clearDeferred(): void {
    for (let k = 0; k < this.nDefChunks; k++) this.defFlag[this.defChunks[k]] = 0;
    this.nDefChunks = 0;
    this.pending = false;
  }

  private updateInner(view: CullView): boolean {
    const { camera, root } = view;
    root.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();
    // frustum in root-local (replay) space
    _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(root.matrixWorld);
    const wasDirty = this.dirty;
    if (!this.changed(view, _m)) return false;
    // a new pass: what the last one left is decided again (left again, or picked now)
    this.clearDeferred();
    this.root = root;
    const P = this.P;
    P.fast = cullGridFlags.fastDist;
    const frustum = this.frustum;
    frustum.setFromProjectionMatrix(_m);
    P.planes = frustum.planes;
    _inv.copy(root.matrixWorld).invert();
    const cam = _v.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_inv);
    P.cx = cam.x;
    P.cy = cam.y;
    P.cz = cam.z;
    const cz = cam.z;
    P.all = !!view.all;
    P.clip = view.clipZ;
    P.maxD = view.maxDrawDistance > 0 ? view.maxDrawDistance : Number.POSITIVE_INFINITY;
    const ortho = orthoDistance(camera);
    P.isOrtho = ortho !== null;
    P.orthoD = ortho ?? 0;
    // an ortho camera (the top-down overhead / minimap) sees everything under it at one scale whatever its
    // height: the draw distance is horizontal (its eye sits above the map's top bound, which a tall
    // backdrop can put hundreds of metres up: the unclipped roof view culled the whole map)
    P.kz = P.isOrtho ? 0 : 1;
    P.camK = cameraLodScale(camera);
    P.lodK = P.camK / Math.max(0.05, view.lodBias);
    // the game's distances: effective distance per bounding radius (ortho: by view height, like a camera at
    // the distance that shows the same height)
    const gameScale = lodTuning.game * (P.isOrtho ? lodTuning.ortho : 1);
    P.gameK = gameScale > 0 ? 1 / (Math.max(0.05, view.lodBias) * gameScale) : 0;
    P.gameD = P.orthoD;
    P.pickK = P.camK * P.gameK;
    P.pickO = P.isOrtho ? P.gameD * P.gameK : 0;
    P.showBreakables = view.showBreakables;
    P.hideBackdrop = !!view.hideBackdrop;
    const all = P.all;
    const clip = P.clip;
    const maxD = P.maxD;
    const st = this.stats;
    st.updates++;
    st.visibleInstances = 0;
    st.visibleGroups = 0;
    st.visibleChunks = 0;
    st.visibleCells = 0;
    st.lodCounts.fill(0);

    const cells = this.cells;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (all) c.visible = true;
      else {
        _box.min.set(c.min[0], c.min[1], c.min[2]);
        _box.max.set(c.max[0], c.max[1], c.max[2]);
        if (!P.kz) cam.z = Math.min(Math.max(cz, c.min[2]), c.max[2]);
        const d = _box.distanceToPoint(cam);
        c.visible = c.min[2] <= clip && d <= maxD && frustum.intersectsBox(_box);
      }
      if (c.visible) st.visibleCells++;
    }

    const grid = cullGridFlags.on;
    const gs = this.gridStats;
    gs.passes++;
    // incremental only on top of a pass that left the lists right, and not where the full pass also writes
    // state of what it hides (the `all` pass draws everything; without per-item LODs every chunk index resets)
    const lean = grid && !wasDirty && !all && P.gameK > 0;
    const incremental = lean && this.listsValid;
    gs.incremental = incremental;
    gs.groupsVisited = 0;
    gs.chunksVisited = 0;
    gs.slackSkips = 0;
    gs.groupsInside = 0;
    gs.chunksDeferred = 0;
    gs.binsDeferred = 0;
    if (incremental) this.groupsIncremental();
    else {
      if (grid) gs.full++;
      const groups = this.groups;
      const gOn = this.gOn;
      const gl = this.gList;
      let n = 0;
      for (let i = 0; i < groups.length; i++) {
        const any = this.applyGroup(i, this.groupOk(groups[i]));
        if (grid) {
          gOn[i] = any ? 1 : 0;
          if (any) gl[n++] = i;
        }
      }
      this.nG = n;
      gs.groupsVisited = groups.length;
      this.listsValid = grid;
    }
    // chunks: the cell lists (unit 106) on top of a pass that left them right, else every chunk. With cullBins
    // (unit 117), drawn chunks outside the frustum leave their per-item LOD pick for other views
    const binned = grid && cullGridFlags.bins && !all && P.gameK > 0;
    gs.binned = binned;
    this.binning = binned;
    if (binned) this.classifyBins();
    if (lean && this.chunkListsValid) this.chunksIncremental();
    else {
      const chunks = this.chunks;
      const cl = this.cList;
      let n = 0;
      for (let i = 0; i < chunks.length; i++) {
        this.applyChunk(i, this.chunkVisible(chunks[i]), grid);
        if (grid && chunks[i].mesh.visible) cl[n++] = i;
      }
      this.nC = n;
      gs.chunksVisited = chunks.length;
      this.chunkListsValid = grid;
    }
    this.pending = this.nDefChunks > 0;
    gs.chunksDeferred = this.nDefChunks;
    return true;
  }

  /** cullGrid: visit only what can be drawn now (visible cells, no cell) or was drawn after the last pass. */
  private groupsIncremental(): void {
    if (!this.index) this.index = buildCullIndex(this.cells.length, this.groups, this.chunks);
    const idx = this.index;
    const cells = this.cells;
    const gSeen = this.gSeen;
    const mark = this.nextMark();
    this.nGNext = 0;
    for (let c = 0; c < cells.length; c++) {
      if (!cells[c].visible) continue;
      const l = idx.cellGroups[c];
      for (let k = 0; k < l.length; k++) this.visitGroup(l[k], mark);
    }
    for (let k = 0; k < idx.freeGroups.length; k++) this.visitGroup(idx.freeGroups[k], mark);
    // drawn after the last pass, in a cell hidden now: the full pass hides it
    const prev = this.gList;
    for (let k = 0; k < this.nG; k++) if (gSeen[prev[k]] !== mark) this.visitGroup(prev[k], mark);
    this.gList = this.gNext;
    this.nG = this.nGNext;
    this.gNext = prev;
  }

  /** cullGrid: the chunks of visible cells, with no cell, or drawn after the last pass. */
  private chunksIncremental(): void {
    if (!this.index) this.index = buildCullIndex(this.cells.length, this.groups, this.chunks);
    const idx = this.index;
    const cells = this.cells;
    const cSeen = this.cSeen;
    const mark = this.nextMark();
    this.nCNext = 0;
    for (let c = 0; c < cells.length; c++) {
      if (!cells[c].visible) continue;
      const l = idx.cellChunks[c];
      for (let k = 0; k < l.length; k++) this.visitChunk(l[k], mark);
    }
    for (let k = 0; k < idx.freeChunks.length; k++) this.visitChunk(idx.freeChunks[k], mark);
    const prev = this.cList;
    for (let k = 0; k < this.nC; k++) if (cSeen[prev[k]] !== mark) this.visitChunk(prev[k], mark);
    this.cList = this.cNext;
    this.nC = this.nCNext;
    this.cNext = prev;
  }

  private nextMark(): number {
    let mark = ++this.seen;
    if (mark >= 0xffffffff) {
      this.gSeen.fill(0);
      this.cSeen.fill(0);
      this.seen = 1;
      mark = 1;
    }
    return mark;
  }

  /** cullBins (unit 117): which chunk bins lie outside the pass's frustum (the large-chunk bin never does). */
  private classifyBins(): void {
    let bins = this.bins;
    if (!bins) {
      bins = buildChunkBins(this.chunks.map((c) => c.sphere));
      this.bins = bins;
      this.binOut = new Uint8Array(bins.count);
    }
    const planes = this.P.planes;
    const { box, start } = bins;
    const out = this.binOut;
    const large = bins.count - 1;
    let n = 0;
    for (let b = 0; b < large; b++) {
      const o = start[b] !== start[b + 1] && boxOutside(planes, box, b * 6) ? 1 : 0;
      out[b] = o;
      n += o;
    }
    out[large] = 0;
    this.gridStats.binsDeferred = n;
  }

  /** cullBins: chunk `i` (sphere `s`) cannot be drawn by this pass's view. */
  private outsideView(i: number, s: readonly number[]): boolean {
    const bins = this.bins as ChunkBins;
    if (this.binOut[bins.binOf[i]] === 1) return true;
    return sphereOutside(this.P.planes, s[0], s[1], s[2], s[3]);
  }

  private visitGroup(i: number, mark: number): void {
    this.gSeen[i] = mark;
    this.gridStats.groupsVisited++;
    const ok = this.groupOk(this.groups[i]);
    // hidden before and now: its LOD counts and meshes already read 0 / hidden
    if (!ok && !this.gOn[i]) return;
    const any = this.applyGroup(i, ok);
    this.gOn[i] = any ? 1 : 0;
    if (any) this.gNext[this.nGNext++] = i;
  }

  private visitChunk(i: number, mark: number): void {
    this.cSeen[i] = mark;
    this.gridStats.chunksVisited++;
    const c = this.chunks[i];
    const vis = this.chunkVisible(c);
    // hidden before and now: with per-item LODs on (this pass) the full pass writes nothing else
    if (!vis && !c.mesh.visible) return;
    this.applyChunk(i, vis, true);
    if (c.mesh.visible) this.cNext[this.nCNext++] = i;
  }

  /** The group-level test (category, cell, clip, draw distance, frustum). */
  private groupOk(g: InstancedGroupRt): boolean {
    const P = this.P;
    const all = P.all;
    if (
      (g.category === 'breakable' && !P.showBreakables) ||
      (g.category === 'backdrop' && P.hideBackdrop && !all)
    )
      return false;
    if (all) return true;
    const cellOk = g.cell < 0 || this.cells[g.cell]?.visible !== false;
    const s = g.sphere;
    const sx = s[0];
    const sy = s[1];
    const sz = s[2];
    const sr = s[3];
    const dx = sx - P.cx;
    const dy = sy - P.cy;
    const dz = (sz - P.cz) * P.kz;
    // a boolean out of each branch: a number merged from `Math.sqrt` and `Math.hypot` comes back boxed
    const near = P.fast
      ? Math.sqrt(dx * dx + dy * dy + dz * dz) - sr <= P.maxD
      : Math.hypot(dx, dy, dz) - sr <= P.maxD;
    return cellOk && g.groupMinZ <= P.clip && near && sphereIn(P.planes, sx, sy, sz, sr);
  }

  /**
   * Per instance: test, LOD, pack; then upload and show / hide the group's meshes. Returns whether any drew.
   * `cullInside` (unit 117): in a group whose instances all lie inside the frustum, the per-instance frustum
   * test is skipped (it cannot fail there).
   */
  private applyGroup(gi: number, groupOk: boolean): boolean {
    const g = this.groups[gi];
    const P = this.P;
    const st = this.stats;
    const { planes, cx, cy, cz, all, clip, maxD, isOrtho, orthoD, kz, camK, lodK, gameK, gameD, fast } = P;
    const lods = g.lods;
    const nl = lods.length;
    for (let li = 0; li < nl; li++) lods[li].count = 0;
    const lr = gameK > 0 && lods[0].game !== undefined ? g.lodR : undefined;
    if (groupOk) {
      const sp = g.spheres;
      const src = g.matrices;
      const ge = g.elems;
      const gv = g.elemVisible;
      let test = true;
      if (!all && cullGridFlags.on && cullGridFlags.inside) {
        let reach = this.reach[gi];
        if (Number.isNaN(reach)) {
          reach = groupReach(g.sphere, sp, g.count);
          this.reach[gi] = reach;
        }
        const s = g.sphere;
        if (sphereSide(planes, s[0], s[1], s[2], s[3], reach) === 2) {
          test = false;
          this.gridStats.groupsInside = (this.gridStats.groupsInside ?? 0) + 1;
        }
      }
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
          // kz is 1 in perspective: then this is also the 3D distance the game's LOD pick uses
          const dx = x - cx;
          const dy = y - cy;
          const dz = (z - cz) * kz;
          const dist = fast ? Math.sqrt(dx * dx + dy * dy + dz * dz) : Math.hypot(dx, dy, dz);
          const d = Math.max(0, dist - r);
          if (d > maxD || (test && !sphereIn(planes, x, y, z, r))) continue;
          if (lr) {
            const dc = isOrtho ? gameD : dist * camK;
            const de = (dc * gameK) / Math.max(1e-3, lr[i]);
            while (li < nl - 1 && de > (lods[li].game as number)) li++;
          } else {
            const de = isOrtho ? orthoD : d * lodK;
            while (li < nl - 1 && de > lods[li].maxDistance) li++;
          }
        }
        const lod = lods[li];
        const dst = lod.attr.array as Float32Array;
        const o = lod.count * 16;
        const s = i * 16;
        for (let k = 0; k < 16; k++) dst[o + k] = src[s + k];
        lod.count++;
        lod.sig = (lod.sig * 31 + i + 1) | 0;
      }
    }
    let any = false;
    for (let li = 0; li < nl; li++) {
      const l = lods[li];
      const sig = (l.count * 7919) ^ l.sig;
      if (l.count > 0 && sig !== l.uploaded) {
        l.uploaded = sig;
        l.attr.clearUpdateRanges();
        l.attr.addUpdateRange(0, l.count * 16);
        l.attr.needsUpdate = true;
        st.uploads++;
      }
      l.sig = 0;
      const meshes = l.meshes;
      for (let k = 0; k < meshes.length; k++) {
        const m = meshes[k];
        m.count = l.count;
        m.visible = l.count > 0;
      }
      if (l.count > 0) any = true;
      st.visibleInstances += l.count;
      st.lodCounts[li] = (st.lodCounts[li] ?? 0) + l.count;
    }
    if (any) st.visibleGroups++;
    return any;
  }

  /** Whether a merged chunk is drawn (category, destruction state, cell, clip, draw distance). */
  private chunkVisible(c: ChunkRt): boolean {
    const P = this.P;
    const all = P.all;
    if (
      (c.category === 'breakable' && !P.showBreakables) ||
      (c.category === 'backdrop' && P.hideBackdrop && !all) ||
      c.stateHidden
    )
      return false;
    if (all) return true;
    if (!(c.cell < 0 || this.cells[c.cell]?.visible !== false) || !(c.minZ <= P.clip)) return false;
    const s = c.sphere;
    const dx = s[0] - P.cx;
    const dy = s[1] - P.cy;
    const dz = (s[2] - P.cz) * P.kz;
    if (!P.fast) return Math.hypot(dx, dy, dz) - s[3] <= P.maxD;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) - s[3] <= P.maxD;
  }

  /**
   * Show / hide chunk `i` and pick its items' LODs (`slack`: skip the pick while it cannot change). cullBins
   * (unit 117): a drawn chunk outside the view leaves its pick for other views (`prepareRender`). Its visibility
   * is always set: other systems read it outside renders (the sun bounce, the section caps, picking).
   */
  private applyChunk(i: number, vis: boolean, slack: boolean): void {
    const c = this.chunks[i];
    c.mesh.visible = vis;
    if (vis) this.stats.visibleChunks++;
    if (!c.lod) return;
    if (vis && this.binning && this.outsideView(i, c.sphere)) {
      this.defChunks[this.nDefChunks++] = i;
      this.defFlag[i] = 1;
    } else this.chunkIndex(c, vis, slack);
  }

  /** A chunk's index: LOD0, or its per-item LODs picked (`vis`) and written when a level changed. */
  private chunkIndex(c: ChunkRt, vis: boolean, slack: boolean): void {
    const P = this.P;
    const st = this.stats;
    const cl = c.lod as ChunkLodRt;
    const geo = c.mesh.geometry;
    if (P.all || P.gameK <= 0) {
      if (geo.index !== cl.lod0) {
        geo.setIndex(cl.lod0);
        geo.setDrawRange(0, Number.POSITIVE_INFINITY);
      }
    } else if (vis && this.levels(cl, slack)) {
      rebuildChunk(cl, geo);
      st.chunkRebuilds++;
    } else if (vis && geo.index !== cl.dyn) {
      geo.setIndex(cl.dyn);
      geo.setDrawRange(0, cl.len);
    }
  }

  /** `chunkLevels`, skipped while the camera stays within the last pick's slack (cullGrid). */
  private levels(cl: ChunkLodSlack, slack: boolean): boolean {
    const P = this.P;
    const hyp = !P.fast;
    if (!slack) {
      // the levels move without the slack: a later pass with `cullGrid` back on must pick again
      cl.slack2 = 0;
      return hyp ? chunkLevelsHypot(cl, P) : chunkLevels(cl, P);
    }
    if (withinLodSlack(cl, P.cx, P.cy, P.cz, P.pickK, P.pickO)) {
      this.gridStats.slackSkips++;
      return false;
    }
    const out = this.slackOut;
    const changed = hyp ? chunkLevelsHypot(cl, P, out) : chunkLevels(cl, P, out);
    setLodSlack(cl, P.cx, P.cy, P.cz, P.pickK, P.pickO, out[0]);
    return changed;
  }
}
