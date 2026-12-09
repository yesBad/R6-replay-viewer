/**
 * Section caps for the floor-clipped overhead / minimap.
 *
 * Clipping the map at a floor's cut height opens every wall it cuts; seen from above you would look
 * straight into hollow walls (their back faces are culled), so cut walls vanish. For each map mesh we
 * keep a "cap twin" sharing its geometry and instance matrices, drawn BACK faces only in a flat light
 * colour with a small polygon offset. Wherever the camera looks into a cut solid, the twin's inner back
 * faces are the first surface hit, so the cut reads as a solid plan-view wall; front faces (floors, tops
 * of uncut props) still win everywhere else. Twins live in our own group (the map's objects are never
 * modified), mirror their source's visibility / count / instances every shown frame and are excluded
 * from raycasts. The map tree is rescanned incrementally every `SCAN_EVERY` syncs, so streamed-in or
 * removed meshes (at any depth) and moved placements are picked up.
 *
 * A translucent "under-floor" sheet just below the viewed floor dims whatever is visible underneath
 * (lower floors through stairwells, the ground outside when viewing an upper floor).
 */
import * as THREE from 'three';

/** Cap colour (tone mapped like the map, so the overhead and the minimap match). */
export const CAP_COLOR = '#EEF2F7';
const DIM_COLOR = '#05070C';
/** Rescan the map tree every N syncs (~0.5 s at 60 fps). */
export const SCAN_EVERY = 30;

type Drawable = THREE.Mesh | THREE.InstancedMesh;

/**
 * Open-edge fraction (MapMesh.openEdges, carried in the map meshes' userData) from which a mesh counts as
 * an open surface. Walls and props measure below ~0.25; leaf cards and tree canopies 0.38 and up.
 */
export const OPEN_SURFACE = 0.3;

/**
 * Only closed solids get a twin: a cut through them shows their inside. Alpha-tested, double-sided and
 * open surfaces (foliage, fences, cloth, cards, opaque tree canopies) have no inside, and their back
 * faces are visible surfaces: a flat twin would paint over them (canopies cut by the clip plane drew as
 * white blobs).
 */
function isCappable(mesh: Drawable): boolean {
  const open = (mesh.userData as { openEdges?: number }).openEdges;
  if (open !== undefined && open >= OPEN_SURFACE) return false;
  const m = mesh.material;
  const list = Array.isArray(m) ? m : [m];
  return list.some(
    (x) =>
      x.visible && x.alphaTest === 0 && x.side !== THREE.DoubleSide && !(x.transparent && x.opacity < 0.95),
  );
}

function visibleInTree(o: THREE.Object3D, stop: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = o; n && n !== stop; n = n.parent) if (!n.visible) return false;
  return stop.visible;
}

const _inv = new THREE.Matrix4();

/** Replay-z extent of a twin's geometry; `v` / `n` key an instanced twin's cached range. */
interface ZRange {
  lo: number;
  hi: number;
  v?: number;
  n?: number;
}

/**
 * Replay-z extent of `geo`'s box under the affine whose z row is (r0, r1, r2, r3): centre ± the box's
 * half extents along |row|.
 */
function zExtent(box: THREE.Box3, r0: number, r1: number, r2: number, r3: number, out: ZRange): void {
  const cx = (box.min.x + box.max.x) / 2;
  const cy = (box.min.y + box.max.y) / 2;
  const cz = (box.min.z + box.max.z) / 2;
  const c = r0 * cx + r1 * cy + r2 * cz + r3;
  const e =
    Math.abs(r0) * (box.max.x - cx) + Math.abs(r1) * (box.max.y - cy) + Math.abs(r2) * (box.max.z - cz);
  if (c - e < out.lo) out.lo = c - e;
  if (c + e > out.hi) out.hi = c + e;
}

/**
 * Replay-z range of a twin (its `matrix` maps to the replay frame): the geometry box through the matrix,
 * and for an instanced twin through each of its first `count` instances.
 */
export function twinZRange(twin: Drawable, out: ZRange = { lo: 0, hi: 0 }): ZRange {
  const geo = twin.geometry;
  // the map frees its vertex arrays once uploaded (null `array`): only a box computed before that counts
  if (!geo.boundingBox && geo.getAttribute('position')?.array) geo.computeBoundingBox();
  const box = geo.boundingBox;
  if (!box) {
    // extent unknown: keep the cap
    out.lo = Number.NEGATIVE_INFINITY;
    out.hi = Number.POSITIVE_INFINITY;
    return out;
  }
  const t = twin.matrix.elements; // column-major: row 2 = t[2], t[6], t[10], t[14]
  out.lo = Number.POSITIVE_INFINITY;
  out.hi = Number.NEGATIVE_INFINITY;
  const im = twin as THREE.InstancedMesh;
  if (!im.isInstancedMesh) {
    zExtent(box, t[2], t[6], t[10], t[14], out);
    return out;
  }
  const a = im.instanceMatrix.array;
  for (let i = 0; i < im.count; i++) {
    const o = i * 16;
    // z row of twin.matrix × instance
    const r0 = t[2] * a[o] + t[6] * a[o + 1] + t[10] * a[o + 2];
    const r1 = t[2] * a[o + 4] + t[6] * a[o + 5] + t[10] * a[o + 6];
    const r2 = t[2] * a[o + 8] + t[6] * a[o + 9] + t[10] * a[o + 10];
    const r3 = t[2] * a[o + 12] + t[6] * a[o + 13] + t[10] * a[o + 14] + t[14];
    zExtent(box, r0, r1, r2, r3, out);
  }
  return out;
}

/** Tolerance (m) around the cut for the straddle test. */
const CUT_SLACK = 0.05;

export class SectionCaps {
  readonly group = new THREE.Group();
  readonly dimmer: THREE.Mesh;
  private material = new THREE.MeshBasicMaterial({
    color: new THREE.Color(CAP_COLOR),
    side: THREE.BackSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    fog: false,
  });
  private twins = new Map<Drawable, Drawable>();
  /** Replay-z range per twin (meshes: at scan; instanced: per instanceMatrix version and count). */
  private zr = new Map<Drawable, ZRange>();
  /** Twins drawn in the last `show` (stats / tests). */
  shown = 0;
  private source: THREE.Object3D | null = null;
  private syncs = 0;

  constructor() {
    this.group.name = 'tactical-caps';
    this.group.visible = false;
    this.dimmer = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(DIM_COLOR),
        transparent: true,
        opacity: 0.6,
        depthWrite: false,
        toneMapped: false,
        fog: false,
      }),
    );
    this.dimmer.name = 'tactical-underfloor';
    this.dimmer.renderOrder = 5;
    this.dimmer.visible = false;
    this.dimmer.frustumCulled = false;
    this.dimmer.raycast = () => undefined;
    this.group.add(this.dimmer);
  }

  get twinCount(): number {
    return this.twins.size;
  }

  /**
   * Track the loaded map `root` (child of `world` = ctx.world). Switching roots drops all twins; the
   * tree is (re)scanned on the first sync and then every `SCAN_EVERY` syncs, or now with `force`.
   */
  sync(root: THREE.Object3D | null, world: THREE.Object3D, force = false): void {
    if (root !== this.source) {
      this.clear();
      this.source = root;
      this.syncs = 0;
    }
    if (!root) return;
    if (!force && this.syncs++ % SCAN_EVERY !== 0) return;
    this.scan(root, world);
  }

  private scan(root: THREE.Object3D, world: THREE.Object3D): void {
    world.updateWorldMatrix(true, false);
    root.updateMatrixWorld(true);
    _inv.copy(world.matrixWorld).invert();
    const seen = new Set<Drawable>();
    root.traverse((o) => {
      const mesh = o as Drawable;
      if (!(mesh as THREE.Mesh).isMesh || !mesh.geometry || !isCappable(mesh)) return;
      seen.add(mesh);
      let twin = this.twins.get(mesh);
      if (!twin) {
        twin = this.makeTwin(mesh);
        this.twins.set(mesh, twin);
        this.group.add(twin);
      }
      twin.matrix.multiplyMatrices(_inv, mesh.matrixWorld);
      twin.matrixWorldNeedsUpdate = true;
      this.zr.delete(twin);
    });
    for (const [src, twin] of this.twins) {
      if (seen.has(src)) continue;
      this.group.remove(twin);
      this.twins.delete(src);
      this.zr.delete(twin);
    }
  }

  private makeTwin(mesh: Drawable): Drawable {
    let twin: Drawable;
    if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
      const im = mesh as THREE.InstancedMesh;
      const t = new THREE.InstancedMesh(im.geometry, this.material, 0);
      t.count = im.count;
      t.instanceMatrix = im.instanceMatrix;
      t.boundingSphere = im.boundingSphere;
      t.boundingBox = im.boundingBox;
      twin = t;
    } else {
      twin = new THREE.Mesh(mesh.geometry, this.material);
    }
    twin.matrixAutoUpdate = false;
    twin.frustumCulled = mesh.frustumCulled;
    twin.raycast = () => undefined;
    twin.name = 'cap';
    twin.userData.source = mesh.name; // debugging (engine.pick)
    return twin;
  }

  private clear(): void {
    for (const t of this.twins.values()) this.group.remove(t);
    this.twins.clear();
    this.zr.clear();
    this.source = null;
  }

  /**
   * Show caps for a cut at `clipZ` (replay z; ∞ = nothing cut, no caps) and place the under-floor dimmer
   * at `dimZ` (−∞ = none). Mirrors source state. A cap only shows where the cut opens its solid: twins
   * of meshes wholly below the cut sit behind their own front faces and those wholly above are clipped
   * away, so only the twins whose geometry straddles the cut are drawn (each twin is a draw call: on real
   * Chalet R04 about half the overhead's draws were caps that could not show).
   */
  show(
    dimZ: number,
    bounds: { min: [number, number, number]; max: [number, number, number] } | null,
    clipZ = Number.POSITIVE_INFINITY,
  ): void {
    this.group.visible = true;
    const root = this.source;
    const cut = Number.isFinite(clipZ);
    let shown = 0;
    for (const [src, twin] of this.twins) {
      twin.visible = cut && !!root && visibleInTree(src, root);
      if (!twin.visible) continue;
      if (twin.geometry !== src.geometry) {
        twin.geometry = src.geometry;
        this.zr.delete(twin);
      }
      if ((src as THREE.InstancedMesh).isInstancedMesh) {
        const s = src as THREE.InstancedMesh;
        const t = twin as THREE.InstancedMesh;
        t.count = s.count;
        if (t.instanceMatrix !== s.instanceMatrix) t.instanceMatrix = s.instanceMatrix;
        if (t.boundingSphere !== s.boundingSphere) t.boundingSphere = s.boundingSphere;
      }
      twin.visible = this.straddles(twin, clipZ);
      if (twin.visible) shown++;
    }
    this.shown = shown;
    const on = Number.isFinite(dimZ);
    this.dimmer.visible = on;
    if (on) {
      const b = bounds ?? { min: [-500, -500, 0], max: [500, 500, 0] };
      const w = Math.max(50, b.max[0] - b.min[0]) * 3;
      const h = Math.max(50, b.max[1] - b.min[1]) * 3;
      this.dimmer.position.set((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, dimZ - 0.05);
      this.dimmer.scale.set(w, h, 1);
    }
  }

  /** True when the twin's replay-z range spans the cut (cached; instanced: per instance set). */
  private straddles(twin: Drawable, clipZ: number): boolean {
    let r = this.zr.get(twin);
    const im = twin as THREE.InstancedMesh;
    const v = im.isInstancedMesh ? im.instanceMatrix.version : undefined;
    const n = im.isInstancedMesh ? im.count : undefined;
    if (!r || r.v !== v || r.n !== n) {
      r = twinZRange(twin, r);
      r.v = v;
      r.n = n;
      this.zr.set(twin, r);
    }
    return r.lo <= clipZ + CUT_SLACK && r.hi >= clipZ - CUT_SLACK;
  }

  hide(): void {
    this.group.visible = false;
  }

  dispose(): void {
    this.clear();
    this.material.dispose();
    this.dimmer.geometry.dispose();
    (this.dimmer.material as THREE.Material).dispose();
  }
}
