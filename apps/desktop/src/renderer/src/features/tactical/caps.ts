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
 */
import * as THREE from 'three';
import { buildingFootprint, type Footprint, inFootprint } from './footprint';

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
    if (breakables !== undefined) this.setBreakables(breakables);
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
    const b = bounds ?? { min: [-500, -500, 0], max: [500, 500, 0] };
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
    this.setBreakables(null);
    this.material.dispose();
    this.dimmer.geometry.dispose();
    (this.dimmer.material as THREE.Material).dispose();
    this.exterior.geometry.dispose();
    this.exteriorMaterial.dispose();
  }
}
