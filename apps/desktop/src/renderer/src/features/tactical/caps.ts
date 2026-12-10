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
 *
 * Ground caps. Terrain, rocks and snow banks are closed solids too, so a cut through a hillside was
 * capped like a wall: on a basement the hillside above the cut showed as flat white islands over the
 * clear colour. A plan (and the game's blueprints) draws walls in section and leaves the ground outside
 * the buildings as plain earth, so caps outside the building footprint (`footprint.ts`, from the map's
 * breakable walls, floors and windows) take a dim ground tone, picked per fragment from a small mask
 * texture: chunks merge a material across the whole map, so one twin can hold both a basement wall and
 * a hillside. Below ground (basement floors) an "exterior" sheet just under the cut also dims the
 * outdoor ground below the cut, so the basement plan is not lost in a sunlit snow field.
 *
 * Merged caps (unit 118, `engine.experiment({ capMerge })`). Each twin is a draw: 226 cap draws on real
 * Chalet's overhead, 585 on Clubhouse. The caps of the map's merged chunks covered by the depth batches
 * (../engine/map/depthBatch.ts: one position buffer with every opaque chunk, one index segment per chunk) draw
 * through one mesh per batch instead, which shares the batch's buffers and draws, in one call
 * (WEBGL_multi_draw), the segments of the chunks whose caps show: the same triangles (each segment holds the
 * chunk's current index content), positions copied from the chunk's, the same matrix and material, so the same
 * fragments. Only the order of cap triangles among themselves changes (one flat material whose colour depends
 * on the fragment's map position alone: only exactly coincident caps could tell, and they paint the same).
 * Instanced, breakable and other uncovered meshes keep their twins.
 */
import * as THREE from 'three';
import { type DepthBatches, multiDraw, type SegmentRef } from '../engine/map/depthBatch';
import { buildingFootprint, type Footprint, inFootprint } from './footprint';
import { overheadFlags } from './overheadFlags';

/** Cap colour (tone mapped like the map, so the overhead and the minimap match). */
export const CAP_COLOR = '#EEF2F7';
/** Cap colour outside the building footprint (cut terrain and rocks): a dim warm rock grey. */
export const GROUND_CAP_COLOR = '#5A554E';
const DIM_COLOR = '#05070C';
/** Exterior sheet opacity on floors below ground. */
export const EXTERIOR_DIM = 0.8;

/** Cap look switches (test hook `tactical.capStyle`, for A/B shots). */
export interface CapStyle {
  /** Ground tone outside the building footprint (else every cap is the light wall tone). */
  ground: boolean;
  /** Exterior sheet opacity on basement floors (0 = off). */
  exterior: number;
  /** Ground cap colour (sRGB hex). */
  groundColor: string;
}
export const DEFAULT_CAP_STYLE: Readonly<CapStyle> = {
  ground: true,
  exterior: EXTERIOR_DIM,
  groundColor: GROUND_CAP_COLOR,
};

type Breakables = Parameters<typeof buildingFootprint>[0];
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
      x.visible &&
      x.colorWrite && // depth-only draws (the map's depth pre-pass, engine/map/foliagePrepass.ts) are no surface
      x.alphaTest === 0 &&
      x.side !== THREE.DoubleSide &&
      !(x.transparent && x.opacity < 0.95),
  );
}

function visibleInTree(o: THREE.Object3D, stop: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = o; n && n !== stop; n = n.parent) if (!n.visible) return false;
  return stop.visible;
}

const _inv = new THREE.Matrix4();
const _proj = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _sphere = new THREE.Sphere();

type Bounds = { min: [number, number, number]; max: [number, number, number] };
/** The dimmer / exterior sheet's extent when the map has no bounds. */
const NO_BOUNDS: Bounds = { min: [-500, -500, 0], max: [500, 500, 0] };

const noRaycast = () => undefined;

/** Replay-z extent of a twin's geometry; `v` / `n` key an instanced twin's cached range. */
interface ZRange {
  lo: number;
  hi: number;
  v?: number;
  n?: number;
}

/** A source mesh and its twin. */
interface TwinRec {
  src: Drawable;
  twin: Drawable;
  /** Replay-z range (null: not computed; meshes: at scan; instanced: per instanceMatrix version and count). */
  zr: ZRange | null;
  /** Scan generation that last saw the source. */
  seen: number;
}

/** A covered chunk whose cap draws through a merged cap draw: its segment in the depth batch. */
interface CapMember {
  src: THREE.Mesh;
  seg: number;
  cap: number;
}

/** One merged cap draw over a depth batch's buffers. */
interface CapBatch {
  mesh: THREE.Mesh;
  /** Pooled members; the first `n` are this show's. */
  members: CapMember[];
  n: number;
  /** Ranges after the first (drawn in `onAfterRender`): byte offsets and counts. */
  offsets: Int32Array;
  counts: Int32Array;
  extra: number;
  extraIndices: number;
  /** Listener on the batch geometry's `dispose`: drops the merged draws. */
  onDispose: () => void;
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

/**
 * Uniforms of the cap material: the footprint mask (R = building), its rect (x0, y0, 1 / width, 1 /
 * height, metres) and the replay frame from three's world (the caps group's parent is ctx.world).
 */
interface CapUniforms {
  r6Fp: { value: THREE.Texture | null };
  r6FpRect: { value: THREE.Vector4 };
  r6FpOn: { value: number };
  r6Ground: { value: THREE.Color };
  r6ReplayFromWorld: { value: THREE.Matrix4 };
}

/** GLSL added to the cap material (exported for the unit tests). */
export const CAP_VERTEX = `#include <project_vertex>
{
  vec4 r6p = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  r6p = instanceMatrix * r6p;
#endif
  vR6Xy = ( r6ReplayFromWorld * ( modelMatrix * r6p ) ).xy;
}`;
export const CAP_FRAGMENT = `#include <color_fragment>
if ( r6FpOn > 0.5 ) {
  float r6In = texture2D( r6Fp, ( vR6Xy - r6FpRect.xy ) * r6FpRect.zw ).r;
  diffuseColor.rgb = mix( r6Ground, diffuseColor.rgb, smoothstep( 0.35, 0.65, r6In ) );
}`;

/** Back-face cap material: the wall tone inside the footprint, the ground tone outside. */
function capMaterial(u: CapUniforms): THREE.MeshBasicMaterial {
  const m = new THREE.MeshBasicMaterial({
    color: new THREE.Color(CAP_COLOR),
    side: THREE.BackSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    fog: false,
  });
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform mat4 r6ReplayFromWorld;\nvarying vec2 vR6Xy;')
      .replace('#include <project_vertex>', CAP_VERTEX);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform sampler2D r6Fp;\nuniform vec4 r6FpRect;\nuniform float r6FpOn;\nuniform vec3 r6Ground;\nvarying vec2 vR6Xy;',
      )
      .replace('#include <color_fragment>', CAP_FRAGMENT);
  };
  m.customProgramCacheKey = () => 'r6-section-cap';
  return m;
}

/**
 * RG mask texture of a footprint: R = building, G = outside and not walked (the exterior sheet's alphaMap
 * reads G; `SectionCaps.setWalked` clears the walked cells).
 */
function footprintTexture(fp: Footprint): THREE.DataTexture {
  const px = new Uint8Array(fp.w * fp.h * 2);
  for (let i = 0; i < fp.data.length; i++) {
    px[i * 2] = fp.data[i] ? 255 : 0;
    px[i * 2 + 1] = fp.data[i] ? 0 : 255;
  }
  const t = new THREE.DataTexture(px, fp.w, fp.h, THREE.RGFormat, THREE.UnsignedByteType);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  t.name = 'tactical-footprint';
  return t;
}

export class SectionCaps {
  readonly group = new THREE.Group();
  readonly dimmer: THREE.Mesh;
  /** Basement floors: dims the outdoor ground below the cut (outside the footprint). */
  readonly exterior: THREE.Mesh;
  readonly style: CapStyle = { ...DEFAULT_CAP_STYLE };
  /** The building footprint of the tracked map (null: none known, every cap is a wall cap). */
  footprint: Footprint | null = null;
  private uniforms: CapUniforms = {
    r6Fp: { value: null },
    r6FpRect: { value: new THREE.Vector4() },
    r6FpOn: { value: 0 },
    r6Ground: { value: new THREE.Color(GROUND_CAP_COLOR) },
    r6ReplayFromWorld: { value: new THREE.Matrix4() },
  };
  private material = capMaterial(this.uniforms);
  private exteriorMaterial = new THREE.MeshBasicMaterial({
    color: new THREE.Color(DIM_COLOR),
    transparent: true,
    opacity: EXTERIOR_DIM,
    depthWrite: false,
    toneMapped: false,
    fog: false,
  });
  private footprintSrc: Breakables | null = null;
  private footprintTex: THREE.DataTexture | null = null;
  private groundColor = GROUND_CAP_COLOR;
  private walkedKey = '';
  private twins = new Map<Drawable, TwinRec>();
  /** The twins in scan order (iterated every `show`: no per-frame Map entry arrays). */
  private recs: TwinRec[] = [];
  private gen = 0;
  /** Caps shown in the last `show`, by a twin or through a merged cap draw (stats / tests). */
  shown = 0;
  /** Of `shown`, the caps drawn through merged cap draws; draws of the last `show` (twins + merged). */
  merged = 0;
  draws = 0;
  /** Twins added / removed by the rescans (cumulative; each is a scene change). */
  added = 0;
  removed = 0;
  private source: THREE.Object3D | null = null;
  private world: THREE.Object3D | null = null;
  private syncs = 0;
  /** The map's depth batches the merged caps draw over, and one merged cap draw per batch. */
  private capSet: DepthBatches | null = null;
  private capBatches: (CapBatch | null)[] = [];
  private readonly ref: SegmentRef = { batch: -1, seg: 0, cap: 0 };
  /** Chunks a merged draw could not mirror at render time: their twins draw them. */
  private unmerged = new WeakSet<THREE.Object3D>();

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
    this.exterior = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.exteriorMaterial);
    this.exterior.name = 'tactical-exterior';
    this.exterior.renderOrder = 6;
    this.exterior.visible = false;
    this.exterior.frustumCulled = false;
    this.exterior.raycast = () => undefined;
    this.group.add(this.dimmer, this.exterior);
  }

  /**
   * Building footprint from the map's breakables (`MapSceneManifest.breakables`), rebuilt only when the
   * list changes. Without one every cap keeps the wall tone and there is no exterior sheet.
   */
  setBreakables(breakables: Breakables | null): void {
    if (breakables === this.footprintSrc) return;
    this.footprintSrc = breakables;
    this.footprintTex?.dispose();
    this.footprintTex = null;
    this.walkedKey = '';
    this.footprint = buildingFootprint(breakables ?? undefined);
    const fp = this.footprint;
    if (fp) {
      this.footprintTex = footprintTexture(fp);
      this.uniforms.r6FpRect.value.set(fp.x0, fp.y0, 1 / (fp.w * fp.cell), 1 / (fp.h * fp.cell));
    }
    this.uniforms.r6Fp.value = this.footprintTex;
    this.exteriorMaterial.alphaMap = this.footprintTex;
    this.exteriorMaterial.needsUpdate = true;
  }

  /**
   * Ground the round's players walked at the viewed level (`walkedMask`), which the exterior sheet keeps
   * bright: a basement's tunnels and yards are playable even outside the buildings. `key` names the mask
   * (round and cut); `make` runs only when it changes. A null mask dims all the ground outside.
   */
  setWalked(key: string, make: (fp: Footprint) => Uint8Array | null): void {
    const fp = this.footprint;
    const tex = this.footprintTex;
    if (!fp || !tex || key === this.walkedKey) return;
    this.walkedKey = key;
    const walked = make(fp);
    const px = tex.image.data as Uint8Array;
    for (let i = 0; i < fp.data.length; i++) px[i * 2 + 1] = fp.data[i] || walked?.[i] ? 0 : 255;
    tex.needsUpdate = true;
  }

  /** True when a cap at replay (x, y) takes the wall tone (inside the footprint, or no footprint known). */
  isWallAt(x: number, y: number): boolean {
    return !this.footprint || !this.style.ground || inFootprint(this.footprint, x, y);
  }

  get twinCount(): number {
    return this.twins.size;
  }

  /**
   * Track the loaded map `root` (child of `world` = ctx.world). Switching roots drops all twins; the
   * tree is (re)scanned on the first sync and then every `SCAN_EVERY` syncs, or now with `force`.
   * `breakables` (the manifest's list; undefined = keep) gives the building footprint for ground caps.
   */
  sync(
    root: THREE.Object3D | null,
    world: THREE.Object3D,
    force = false,
    breakables?: Breakables | null,
  ): void {
    if (root !== this.source) {
      this.clear();
      this.source = root;
      this.syncs = 0;
    }
    this.world = world;
    if (breakables !== undefined) this.setBreakables(breakables);
    if (!root) return;
    if (!force && this.syncs++ % SCAN_EVERY !== 0) return;
    this.scan(root, world);
  }

  private scan(root: THREE.Object3D, world: THREE.Object3D): void {
    world.updateWorldMatrix(true, false);
    root.updateMatrixWorld(true);
    _inv.copy(world.matrixWorld).invert();
    const gen = ++this.gen;
    root.traverse((o) => {
      const mesh = o as Drawable;
      if (!(mesh as THREE.Mesh).isMesh || !mesh.geometry || !isCappable(mesh)) return;
      let rec = this.twins.get(mesh);
      if (!rec) {
        rec = { src: mesh, twin: this.makeTwin(mesh), zr: null, seen: gen };
        this.twins.set(mesh, rec);
        this.recs.push(rec);
        this.group.add(rec.twin);
        this.added++;
      }
      rec.seen = gen;
      rec.twin.matrix.multiplyMatrices(_inv, mesh.matrixWorld);
      rec.twin.matrixWorldNeedsUpdate = true;
      rec.zr = null;
    });
    let gone = 0;
    for (const rec of this.recs) {
      if (rec.seen === gen) continue;
      this.group.remove(rec.twin);
      this.twins.delete(rec.src);
      gone++;
    }
    if (gone) {
      this.recs = this.recs.filter((r) => r.seen === gen);
      this.removed += gone;
    }
    // the merged cap draws sit at the map root's origin (the depth batches' frame)
    for (const b of this.capBatches) if (b) this.placeBatch(b.mesh, root);
  }

  /** A merged cap draw's matrix: the map root's, relative to the world root (as the twins' matrices). */
  private placeBatch(mesh: THREE.Mesh, root: THREE.Object3D): void {
    if (!this.world) return;
    _inv.copy(this.world.matrixWorld).invert();
    mesh.matrix.multiplyMatrices(_inv, root.matrixWorld);
    mesh.matrixWorldNeedsUpdate = true;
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
    twin.raycast = noRaycast;
    twin.name = 'cap';
    twin.userData.source = mesh.name; // debugging (engine.pick)
    return twin;
  }

  private clear(): void {
    for (const r of this.recs) this.group.remove(r.twin);
    this.twins.clear();
    this.recs = [];
    this.dropBatches();
    this.source = null;
  }

  /** Drop the merged cap draws (their geometry belongs to the depth batches: never disposed here). */
  private dropBatches(): void {
    for (const b of this.capBatches) {
      if (!b) continue;
      this.group.remove(b.mesh);
      b.mesh.geometry.removeEventListener('dispose', b.onDispose);
    }
    this.capBatches = [];
    this.capSet = null;
  }

  /** The map's depth batches when merged caps can draw over them now (switch on, built, map still loaded). */
  private depthSet(root: THREE.Object3D | null): DepthBatches | null {
    const set = root?.userData.r6DepthBatches as DepthBatches | undefined;
    if (!overheadFlags.capMerge || !set?.live) return null;
    if (set !== this.capSet) {
      this.dropBatches();
      this.capSet = set;
    }
    return set;
  }

  /** The merged cap draw over batch `i` of `set` (made on first use). */
  private capBatch(set: DepthBatches, i: number, root: THREE.Object3D): CapBatch | null {
    const have = this.capBatches[i];
    if (have) return have;
    const geo = set.batchGeometry(i);
    if (!geo) return null;
    const mesh = new THREE.Mesh(geo, this.material);
    mesh.name = 'cap-batch';
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false; // per chunk, in onBeforeRender
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.raycast = noRaycast;
    mesh.visible = false;
    const b: CapBatch = {
      mesh,
      members: [],
      n: 0,
      offsets: new Int32Array(16),
      counts: new Int32Array(16),
      extra: 0,
      extraIndices: 0,
      // the map unloads (its geometries disposed, the batch's arrays long released): never drawn again
      onDispose: () => {
        if (this.capSet === set) this.dropBatches();
      },
    };
    mesh.onBeforeRender = (_r, _s, camera) => this.prepareBatch(b, camera);
    mesh.onAfterRender = (renderer) => drawExtra(b, renderer);
    geo.addEventListener('dispose', b.onDispose);
    this.placeBatch(mesh, root);
    this.group.add(mesh);
    while (this.capBatches.length < i) this.capBatches.push(null);
    this.capBatches[i] = b;
    return b;
  }

  /**
   * onBeforeRender of a merged cap draw: the segments of this show's chunks inside the camera's frustum (the
   * test three makes for each twin), synced to the chunks' current index, in runs of adjacent segments; the
   * first run goes through three's own draw, the rest through `drawExtra`.
   */
  private prepareBatch(b: CapBatch, camera: THREE.Camera): void {
    const geo = b.mesh.geometry;
    const set = this.capSet;
    b.extra = 0;
    b.extraIndices = 0;
    if (!set?.live) {
      geo.setDrawRange(0, 0);
      return;
    }
    _proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_proj);
    const ref = this.ref;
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
        return;
      }
      if (k === b.offsets.length) grow(b);
      b.offsets[k] = runAt * 4;
      b.counts[k] = runN;
      extraN += runN;
      k++;
    };
    for (let i = 0; i < b.n; i++) {
      const src = b.members[i].src;
      const sphere = src.geometry.boundingSphere;
      if (src.frustumCulled && sphere) {
        _sphere.copy(sphere).applyMatrix4(src.matrixWorld);
        if (!_frustum.intersectsSphere(_sphere)) continue;
      }
      const n = set.segmentFor(src, ref);
      if (n <= 0) {
        // its index changed since `show` into one the segment cannot mirror (not seen in practice: the
        // culler keeps a chunk's index within its segment): its twin draws it from the next show on
        this.unmerged.add(src);
        continue;
      }
      if (runN > 0 && runAt + runN === ref.seg) runN += n;
      else {
        flush();
        runAt = ref.seg;
        runN = n;
      }
      // a segment not filled to its capacity ends the run
      if (n !== ref.cap) {
        flush();
        runN = 0;
      }
    }
    flush();
    b.extra = k;
    b.extraIndices = extraN;
    if (first >= 0) geo.setDrawRange(first, firstN);
    else geo.setDrawRange(0, 0);
  }

  /**
   * Show caps for a cut at `clipZ` (replay z; ∞ = nothing cut, no caps) and place the under-floor dimmer
   * at `dimZ` (−∞ = none). Mirrors source state. A cap only shows where the cut opens its solid: twins
   * of meshes wholly below the cut sit behind their own front faces and those wholly above are clipped
   * away, so only the twins whose geometry straddles the cut are drawn (each twin is a draw call: on real
   * Chalet R04 about half the overhead's draws were caps that could not show). `basement`: the viewed
   * floor lies below ground, so the outdoor ground under the cut is dimmed (`exterior`).
   */
  show(
    dimZ: number,
    bounds: { min: [number, number, number]; max: [number, number, number] } | null,
    clipZ = Number.POSITIVE_INFINITY,
    basement = false,
  ): void {
    this.group.visible = true;
    const fpOn = !!this.footprint && this.style.ground;
    this.uniforms.r6FpOn.value = fpOn ? 1 : 0;
    if (this.style.groundColor !== this.groundColor) {
      this.groundColor = this.style.groundColor;
      this.uniforms.r6Ground.value.set(this.groundColor);
    }
    if (fpOn) {
      this.group.updateWorldMatrix(true, false);
      this.uniforms.r6ReplayFromWorld.value.copy(this.group.matrixWorld).invert();
    }
    const root = this.source;
    const cut = Number.isFinite(clipZ);
    const set = cut ? this.depthSet(root) : null;
    for (const b of this.capBatches) if (b) b.n = 0;
    const ref = this.ref;
    let shown = 0;
    let merged = 0;
    for (const rec of this.recs) {
      const src = rec.src;
      const twin = rec.twin;
      let vis = cut && !!root && visibleInTree(src, root);
      if (vis && root) {
        if (twin.geometry !== src.geometry) {
          twin.geometry = src.geometry;
          rec.zr = null;
        }
        const inst = (src as THREE.InstancedMesh).isInstancedMesh === true;
        if (inst) {
          const s = src as THREE.InstancedMesh;
          const t = twin as THREE.InstancedMesh;
          t.count = s.count;
          if (t.instanceMatrix !== s.instanceMatrix) t.instanceMatrix = s.instanceMatrix;
          if (t.boundingSphere !== s.boundingSphere) t.boundingSphere = s.boundingSphere;
        }
        vis = this.straddles(rec, clipZ);
        if (vis) shown++;
        // a covered chunk's cap draws through its depth batch's merged cap draw
        if (vis && set && !inst && !this.unmerged.has(src) && set.segmentFor(src, ref) > 0) {
          const b = this.capBatch(set, ref.batch, root);
          if (b) {
            addMember(b, src as THREE.Mesh, ref.seg, ref.cap);
            merged++;
            vis = false;
          }
        }
      }
      twin.visible = vis;
    }
    let draws = shown - merged;
    for (const b of this.capBatches) {
      if (!b) continue;
      b.mesh.visible = b.n > 0;
      if (b.n > 0) {
        sortMembers(b);
        draws++;
      }
    }
    this.shown = shown;
    this.merged = merged;
    this.draws = draws;
    const on = Number.isFinite(dimZ);
    this.dimmer.visible = on;
    if (on) {
      const b = bounds ?? NO_BOUNDS;
      const w = Math.max(50, b.max[0] - b.min[0]) * 3;
      const h = Math.max(50, b.max[1] - b.min[1]) * 3;
      this.dimmer.position.set((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, dimZ - 0.05);
      this.dimmer.scale.set(w, h, 1);
    }
    this.placeExterior(basement && cut ? clipZ : Number.NaN, bounds);
  }

  /** The exterior sheet just under the cut `z` (NaN: hidden), its mask mapped onto the footprint grid. */
  private placeExterior(
    z: number,
    bounds: { min: [number, number, number]; max: [number, number, number] } | null,
  ): void {
    const fp = this.footprint;
    const tex = this.footprintTex;
    const on = Number.isFinite(z) && !!fp && !!tex && this.style.exterior > 0;
    this.exterior.visible = on;
    if (!on || !fp || !tex) return;
    const b = bounds ?? NO_BOUNDS;
    const w = Math.max(50, b.max[0] - b.min[0]) * 3;
    const h = Math.max(50, b.max[1] - b.min[1]) * 3;
    const cx = (b.min[0] + b.max[0]) / 2;
    const cy = (b.min[1] + b.max[1]) / 2;
    this.exterior.position.set(cx, cy, z - 0.1);
    this.exterior.scale.set(w, h, 1);
    this.exteriorMaterial.opacity = this.style.exterior;
    // sheet uv (0..1 across the sheet) → footprint uv; the clamped border cells are outside
    const fw = fp.w * fp.cell;
    const fh = fp.h * fp.cell;
    tex.repeat.set(w / fw, h / fh);
    tex.offset.set((cx - w / 2 - fp.x0) / fw, (cy - h / 2 - fp.y0) / fh);
    tex.updateMatrix();
  }

  /** True when the twin's replay-z range spans the cut (cached; instanced: per instance set). */
  private straddles(rec: TwinRec, clipZ: number): boolean {
    const twin = rec.twin;
    const im = twin as THREE.InstancedMesh;
    const v = im.isInstancedMesh ? im.instanceMatrix.version : undefined;
    const n = im.isInstancedMesh ? im.count : undefined;
    let r = rec.zr;
    if (!r || r.v !== v || r.n !== n) {
      r = twinZRange(twin, r ?? undefined);
      r.v = v;
      r.n = n;
      rec.zr = r;
    }
    return r.lo <= clipZ + CUT_SLACK && r.hi >= clipZ - CUT_SLACK;
  }

  hide(): void {
    this.group.visible = false;
  }

  /** The merged cap draws (tests / stats). */
  get batchMeshes(): THREE.Mesh[] {
    const out: THREE.Mesh[] = [];
    for (const b of this.capBatches) if (b) out.push(b.mesh);
    return out;
  }

  dispose(): void {
    this.clear();
    this.setBreakables(null);
    this.material.dispose();
    this.dimmer.geometry.dispose();
    (this.dimmer.material as THREE.Material).dispose();
    this.exterior.geometry.dispose();
    this.exteriorMaterial.dispose();
  }
}

/** Add a member to a merged cap draw (pooled). */
function addMember(b: CapBatch, src: THREE.Mesh, seg: number, cap: number): void {
  const m = b.members[b.n];
  if (m) {
    m.src = src;
    m.seg = seg;
    m.cap = cap;
  } else b.members.push({ src, seg, cap });
  b.n++;
}

/**
 * Order a merged draw's first `n` members by segment, so adjacent segments draw as one range (insertion sort
 * in place: the members come in the map's child order, which is nearly the segment order).
 */
export function sortMembers(b: { members: { seg: number }[]; n: number }): void {
  const a = b.members;
  for (let i = 1; i < b.n; i++) {
    const x = a[i];
    let j = i - 1;
    while (j >= 0 && a[j].seg > x.seg) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = x;
  }
}

/** Double a merged draw's range arrays. */
function grow(b: CapBatch): void {
  const o = new Int32Array(b.offsets.length * 2);
  o.set(b.offsets);
  b.offsets = o;
  const c = new Int32Array(b.counts.length * 2);
  c.set(b.counts);
  b.counts = c;
}

/** onAfterRender of a merged cap draw: the other ranges, with three's program, vertex array and state bound. */
function drawExtra(b: CapBatch, renderer: THREE.WebGLRenderer): void {
  const n = b.extra;
  if (n <= 0) return;
  b.extra = 0;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const md = multiDraw(renderer);
  if (md) md.multiDrawElementsWEBGL(gl.TRIANGLES, b.counts, 0, gl.UNSIGNED_INT, b.offsets, 0, n);
  else for (let i = 0; i < n; i++) gl.drawElements(gl.TRIANGLES, b.counts[i], gl.UNSIGNED_INT, b.offsets[i]);
  renderer.info.update(b.extraIndices, gl.TRIANGLES, 1);
}
