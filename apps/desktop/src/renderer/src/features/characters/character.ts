/**
 * three.js side of a character: a SkinnedRig (flat bones driven by the procedural deltas) wrapping either
 * the game GLB parts (body + head re-bound by joint name) or the proxy mannequin, plus outline / x-ray
 * siblings, the held weapon (GLB or proxy) and a muzzle flash. T0 is a team-coloured capsule.
 *
 * Bone matrix per joint = delta(driver) · bindWorld(joint), bindWorld = inverse(glTF inverse bind), so the
 * skinning matrix reduces to the model-space delta whatever the bind orientations are.
 */
import { crc32, type Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { recordFallback } from '../diagnostics/fallbacks';
import { applyLightingHook } from '../engine/lightingShader';
import { warmFlags } from '../engine/warmFlags';
import type { LoadedCharacter, LoadedPart, LoadedWeapon, SkinnedSource } from './assets';
import { CharacterCull } from './cull';
import { gripCurl } from './hands';
import { asViewmodelMaterial, cloneForCharacter, RENDER_ORDER, type TeamMaterials } from './materials';
import { type Delta, deltaMatrix, qrot, qz, vadd } from './math3';
import { sharedOutline } from './outlineShare';
import { deathCurves, type Tier } from './pose';
import { charCpuFlags, charCpuStats } from './poseSkip';
import {
  buildCapsule,
  buildMannequin,
  buildOpticGeometry,
  buildWeaponGeometry,
  PROXY_WEAPON,
  type WeaponModelInfo,
} from './proxy';
import type { RigPose, WeaponKind } from './rig';
import { MergedRigSkeleton, RigFrameSkeleton, RigSkinnedMesh } from './rigSkin';
import { roundViewFlags } from './roundViews';
import {
  CANON,
  hashFromName,
  inverseBindPosition,
  jointDriver,
  nearestCanon,
  type RigSkeleton,
} from './skeleton';
import { flashTexture } from './textures';

interface SkinEntry {
  meshes: THREE.SkinnedMesh[];
  /** Rig-frame bones (not in the scene graph, see ./rigSkin.ts). */
  bones: THREE.Bone[];
  skeleton: RigFrameSkeleton;
  drivers: Int16Array;
  /** null → identity bind (proxy mannequin). */
  bindWorld: THREE.Matrix4[] | null;
  owned: THREE.Material[];
  /** glTF node of the source mesh (LOD matching). */
  node?: string;
  /** Unit 54: joint hashes, nearest-joint parents and original (uncurled) bind worlds of a GLB part. */
  joints?: { hash: Uint32Array; parent: Int16Array; bind: THREE.Matrix4[] };
  /**
   * Unit 120 (`charSkinShare`): the meshes use the bones and skeleton of this earlier entry, whose binding is
   * the same to the bit (a glTF node's primitives), so the pose writes skip this one.
   */
  shareOf?: number;
}

/** A LOD mesh (./lod.ts) on the skeleton of LOD0 entry `entry`. */
interface LodMesh {
  mesh: RigSkinnedMesh;
  entry: number;
}

/** One glTF node of a part (one binding) and its LOD meshes by level. */
interface LodGroup {
  /** LOD0 entries (one per primitive). */
  lod0: number[];
  levels: Map<number, LodMesh[]>;
}

/** Level a group draws for a requested one: the highest it has up to `level` (0: its LOD0 entries). */
function groupLevel(g: LodGroup, level: number): number {
  let best = 0;
  for (const k of g.levels.keys()) if (k <= level && k > best) best = k;
  return best;
}

function sameJoints(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

function sameArray(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

function sameMatrices(a: readonly THREE.Matrix4[], b: readonly THREE.Matrix4[]): boolean {
  return a.length === b.length && a.every((m, i) => sameArray(m.elements, b[i].elements));
}

/**
 * Unit 120: two GLB skin entries whose bone matrices and skin matrices are the same for every pose: the same
 * drivers, curled bind worlds, inverse binds and joints (hash, parent, uncurled bind), compared to the bit.
 */
export function sameBinding(
  a: Pick<SkinEntry, 'drivers' | 'bindWorld' | 'skeleton' | 'joints'>,
  b: Pick<SkinEntry, 'drivers' | 'bindWorld' | 'skeleton' | 'joints'>,
): boolean {
  if (!a.bindWorld || !b.bindWorld || !a.joints || !b.joints) return false;
  return (
    sameArray(a.drivers, b.drivers) &&
    sameMatrices(a.bindWorld, b.bindWorld) &&
    sameMatrices(a.skeleton.boneInverses, b.skeleton.boneInverses) &&
    sameArray(a.joints.hash, b.joints.hash) &&
    sameArray(a.joints.parent, b.joints.parent) &&
    sameMatrices(a.joints.bind, b.joints.bind)
  );
}

/** Unit 54: explicit joint transforms (rig frame) by bone hash, for `SkinnedRig.applyJoints`. */
export interface JointPose {
  index: ReadonlyMap<number, number>;
  /** 4 floats (x y z w) / 3 floats per bone. */
  q: Float64Array;
  p: Float64Array;
}

const jm = new THREE.Matrix4();
const jq = new THREE.Quaternion();
const jv = new THREE.Vector3();
const ONE = new THREE.Vector3(1, 1, 1);

/** Bone hash of a GLB joint name: an encoded hash ("b_38E4FAFF") or the CRC32 of the name. */
export function jointHash(name: string): number {
  return hashFromName(name) ?? crc32(name) >>> 0;
}

interface RigidEntry {
  mesh: THREE.Mesh;
  driver: number;
  local: THREE.Matrix4;
}

export interface RigBuildOptions {
  /** Outline / x-ray materials (3P only). */
  outline?: TeamMaterials;
  /** Material adapter for GLB materials (rim patch / viewmodel pass). */
  material: (m: THREE.Material) => THREE.Material;
  renderOrder: number;
  castShadow?: boolean;
  /**
   * Unit 111: the model the parts come from (the LoadedCharacter): the merged outline geometry is shared by
   * every rig of it (./outlineShare.ts). Unset: the rig builds and owns its own.
   */
  shareKey?: object;
}

type OutlineAttr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/** A tightly packed, non-normalized attribute of `n` items of `size` whose array can be copied as it is. */
function plainArray(a: OutlineAttr, size: number, n: number): boolean {
  return (
    !(a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute &&
    !a.normalized &&
    a.itemSize === size &&
    a.array.length >= n * size
  );
}

/** Copy a plain float attribute (`plainArray`) into `out` at item `at`; false when it is not one. */
function copyPlain(a: OutlineAttr, size: number, n: number, out: Float32Array, at: number): boolean {
  if (!plainArray(a, size, n) || !(a.array instanceof Float32Array)) return false;
  out.set(n * size === a.array.length ? a.array : a.array.subarray(0, n * size), at * size);
  return true;
}

/** Copy a plain skin index attribute offset by `base`; false when it is not one. */
function copySkinIndex(a: OutlineAttr, n: number, base: number, out: Uint16Array, at: number): boolean {
  if (!plainArray(a, 4, n)) return false;
  const src = a.array;
  const o = at * 4;
  for (let k = 0; k < n * 4; k++) out[o + k] = src[k] + base;
  return true;
}

/**
 * Unit 111: a rig bone. Rig bones stay out of the scene graph and only their `matrix` (and `name`) is read
 * (./rigSkin.ts), so with `roundViewFlags.rigShare` they are plain records instead of `THREE.Bone`s, whose
 * Object3D construction was ~3 µs each: 8,800 per round change's view build on real Chalet R04.
 */
class RigBone {
  readonly isBone = true;
  readonly type = 'Bone';
  readonly matrix = new THREE.Matrix4();
  matrixAutoUpdate = false;
  constructor(public name: string) {}
}

function rigBone(name: string): THREE.Bone {
  if (roundViewFlags.rigShare) return new RigBone(name) as unknown as THREE.Bone;
  const b = new THREE.Bone();
  b.name = name;
  return b;
}

/** What a skinned source's entry derives from the source and the skeleton alone (never written after). */
interface PartBinding {
  drivers: Int16Array;
  /** Bind world per joint (inverse of the glTF inverse bind). */
  bindWorld: THREE.Matrix4[];
  /** The same with the grip curl on the finger joints (the bind the pose uses). */
  curled: THREE.Matrix4[];
  /** Inverses of `bindWorld` (the skin's inverse binds). */
  inverses: THREE.Matrix4[];
  joints: NonNullable<SkinEntry['joints']>;
}

/** Unit 111: part bindings per source, skeleton and fallback socket (`roundViewFlags.rigShare`). */
const bindings = new WeakMap<SkinnedSource, { skeleton: RigSkeleton; fallback: number; b: PartBinding }[]>();

function partBinding(src: SkinnedSource, skeleton: RigSkeleton, fallback: number): PartBinding {
  if (!roundViewFlags.rigShare) return derivePartBinding(src, skeleton, fallback);
  let list = bindings.get(src);
  if (!list) {
    list = [];
    bindings.set(src, list);
  }
  const hit = list.find((x) => x.skeleton === skeleton && x.fallback === fallback);
  if (hit) return hit.b;
  const b = derivePartBinding(src, skeleton, fallback);
  list.push({ skeleton, fallback, b });
  return b;
}

function derivePartBinding(src: SkinnedSource, skeleton: RigSkeleton, fallback: number): PartBinding {
  const drivers = Int16Array.from(
    src.jointNames.map((n, j) => {
      const d = jointDriver(skeleton, n);
      if (d >= 0) return d;
      const inv = src.boneInverses[j];
      return inv ? nearestCanon(skeleton.canon, inverseBindPosition(inv.elements)) : fallback;
    }),
  );
  const bindWorld = src.boneInverses.map((m) => m.clone().invert());
  const curl = gripCurl(
    src.jointNames,
    (j) => {
      const m = bindWorld[j];
      return m ? [m.elements[12], m.elements[13], m.elements[14]] : undefined;
    },
    src.jointParents,
  );
  const curled = curl.some(Boolean)
    ? bindWorld.map((m, j) => {
        const c = curl[j];
        return c ? c.clone().multiply(m) : m;
      })
    : bindWorld;
  return {
    drivers,
    bindWorld,
    curled,
    inverses: bindWorld.map((m) => m.clone().invert()),
    joints: {
      hash: Uint32Array.from(src.jointNames, (n) => jointHash(n)),
      parent: Int16Array.from(src.jointNames, (_, j) => src.jointParents?.[j] ?? -1),
      bind: bindWorld,
    },
  };
}

/** Outline draws: merged over a character's parts (`SkinnedRig.mergeOutlines`); `engine.experiment({ outlineMerge })`. */
export const outlineFlags = { merge: true };

/** Flat-bone skinned rig shared by third-person characters and the first-person viewmodel. */
export class SkinnedRig {
  readonly group = new THREE.Group();
  private entries: SkinEntry[] = [];
  private rigid: RigidEntry[] = [];
  private dm: THREE.Matrix4[] = CANON.map(() => new THREE.Matrix4());
  private hull: THREE.Object3D[] = [];
  private xray: THREE.Object3D[] = [];
  /** One outline hull and x-ray mesh for every skinned part (`mergeOutlines`). */
  private merged: { hull: THREE.SkinnedMesh; xray: THREE.SkinnedMesh } | null = null;
  /** Merged outline geometry per LOD level (built on first use; shared per model, ./outlineShare.ts). */
  private mergedGeo: (THREE.BufferGeometry | undefined)[] = [];
  /** Levels whose geometry this rig built for itself (disposed with it); the others belong to the share. */
  private mergedOwned: boolean[] = [];
  /** Character LODs (./lod.ts): the parts' nodes with LOD meshes, the highest level and the one drawn. */
  private lodGroups: LodGroup[] = [];
  private lodMax = 0;
  private lodLevel = 0;
  /** Unit 103 (`boneUploadDirty`): the canonical matrices the bones were last written from (`samePose`). */
  private lastDm = new Float64Array(CANON.length * 16);
  private lastValid = false;
  /** Unit 120: joints `applyJoints` matched per entry (a shared entry counts its skeleton's). */
  private readonly matchedPer: number[] = [];

  constructor(
    readonly skeleton: RigSkeleton,
    private readonly opts: RigBuildOptions,
  ) {
    this.group.name = 'rig';
  }

  /** Proxy mannequin (identity binds, bone i = canonical i). */
  addProxy(material: THREE.Material, only?: readonly number[]): void {
    // unit 111: one mannequin per skeleton and part list, shared by the rigs (built ~2.5 ms each before)
    const shared = roundViewFlags.rigShare;
    const geometry = shared ? sharedMannequin(this.skeleton, only) : buildMannequin(this.skeleton, only);
    const bones = CANON.map(() => rigBone(''));
    const drivers = Int16Array.from(CANON.map((_, i) => i));
    this.addEntry(geometry, material, bones, drivers, null, [], !shared);
    if (shared) this.entries[this.entries.length - 1].meshes[0].userData.sharedMannequin = geometry;
  }

  /** GLB part: skinned meshes re-bound to flat bones by joint name; rigid meshes follow a socket bone. */
  addPart(part: LoadedPart, fallbackSocket: number): void {
    const first = this.entries.length;
    for (const src of part.skinned) {
      const bones = src.jointNames.map((n) => rigBone(n));
      // unit 111: what follows from the source and the skeleton alone is derived once per model (read-only)
      const bind = partBinding(src, this.skeleton, fallbackSocket);
      const mats = (Array.isArray(src.material) ? src.material : [src.material]).map((m) =>
        this.opts.material(m),
      );
      this.addEntry(
        src.geometry,
        Array.isArray(src.material) ? mats : mats[0],
        bones,
        bind.drivers,
        bind.bindWorld,
        mats,
        false,
        bind.inverses,
      );
      const entry = this.entries[this.entries.length - 1];
      entry.node = src.node;
      entry.joints = bind.joints;
      // hands hold the weapon: finger joints pose from a grip-curled bind (inverse binds stay original)
      entry.bindWorld = bind.curled;
      if (charCpuFlags.skinShare) this.shareSkin(this.entries.length - 1);
    }
    for (const r of part.rigid) {
      const mats = (Array.isArray(r.material) ? r.material : [r.material]).map((m) => this.opts.material(m));
      const mesh = new THREE.Mesh(r.geometry, Array.isArray(r.material) ? mats : mats[0]);
      mesh.matrixAutoUpdate = false;
      mesh.renderOrder = this.opts.renderOrder;
      mesh.castShadow = !!this.opts.castShadow;
      mesh.frustumCulled = false;
      const d = r.socket ? jointDriver(this.skeleton, r.socket) : -1;
      this.rigid.push({ mesh, driver: d >= 0 ? d : fallbackSocket, local: r.matrix.clone() });
      this.lastValid = false;
      this.group.add(mesh);
    }
    if (part.lods) this.addLods(part, part.lods, first);
  }

  /**
   * A part's LOD 1…n meshes (./lod.ts), each on the skeleton of a LOD0 entry of the node it stands in for (same
   * binding: same joints, so the same bone matrices), drawn with that part's LOD0 materials (matched by name;
   * the LOD file carries no textures). Hidden until `setLod` picks their level.
   */
  private addLods(part: LoadedPart, lods: LoadedPart, first: number): void {
    const groups = new Map<string, LodGroup>();
    const mats = new Map<string, THREE.Material>();
    for (let e = first; e < this.entries.length; e++) {
      const entry = this.entries[e];
      if (!entry.node) continue;
      let g = groups.get(entry.node);
      if (!g) {
        g = { lod0: [], levels: new Map() };
        groups.set(entry.node, g);
      }
      g.lod0.push(e);
      const src = part.skinned[e - first];
      const orig = Array.isArray(src?.material) ? src.material : src ? [src.material] : [];
      entry.owned.forEach((m, i) => {
        const name = orig[i]?.name;
        if (name && !mats.has(name)) mats.set(name, m);
      });
    }
    for (const src of lods.skinned) {
      if (!src.lod || src.lod.level < 1) continue;
      const g = groups.get(src.lod.node);
      const e = g?.lod0.find((i) => {
        const j = this.entries[i].joints;
        return !!j && sameJoints(part.skinned[i - first]?.jointNames ?? [], src.jointNames);
      });
      if (!g || e === undefined) continue;
      const srcMats = Array.isArray(src.material) ? src.material : [src.material];
      const use = srcMats.map((m) => mats.get(m.name));
      if (use.some((m) => !m)) continue;
      const mat = Array.isArray(src.material) ? (use as THREE.Material[]) : (use[0] as THREE.Material);
      const mesh = new RigSkinnedMesh(src.geometry, mat, this.entries[e].skeleton);
      mesh.name = `lod${src.lod.level}`;
      mesh.frustumCulled = false;
      mesh.renderOrder = this.opts.renderOrder;
      mesh.castShadow = !!this.opts.castShadow;
      mesh.visible = false;
      this.group.add(mesh);
      let list = g.levels.get(src.lod.level);
      if (!list) {
        list = [];
        g.levels.set(src.lod.level, list);
      }
      list.push({ mesh, entry: e });
      this.lodMax = Math.max(this.lodMax, src.lod.level);
    }
    for (const g of groups.values()) if (g.levels.size) this.lodGroups.push(g);
  }

  /** Highest LOD level of the parts (0: none). */
  get lodLevels(): number {
    return this.lodMax;
  }

  /** The level drawn (`setLod`). */
  get lod(): number {
    return this.lodLevel;
  }

  /**
   * Draw LOD `level` (clamped; each node falls back to its highest level up to it). The outline follows only
   * as one merged mesh: with per-part outlines (`outlineMerge` off) the rig stays at LOD0.
   */
  setLod(level: number): void {
    let k = Math.max(0, Math.min(this.lodMax, Math.floor(level)));
    if (this.opts.outline && !(this.merged && outlineFlags.merge)) k = 0;
    if (k === this.lodLevel) return;
    this.lodLevel = k;
    for (const g of this.lodGroups) {
      const c = groupLevel(g, k);
      for (const e of g.lod0) {
        const m = this.entries[e]?.meshes[0];
        if (m) m.visible = c === 0;
      }
      for (const [lvl, list] of g.levels) for (const x of list) x.mesh.visible = lvl === c;
    }
    if (this.merged) {
      const geo = this.outlineGeometry(k);
      if (geo) {
        this.merged.hull.geometry = geo;
        this.merged.xray.geometry = geo;
      }
    }
  }
  /**
   * Unit 120 (`charSkinShare`): bind entry `e`'s meshes to the bones and skeleton of an earlier entry with the
   * same binding to the bit (drivers, curled bind worlds, inverse binds, joints). three's glTF loader gives each
   * primitive of a node its own skeleton (a body's 7–9 materials: 7–9 copies of ~90 bones), and the rig wrote,
   * multiplied and uploaded every copy each pose. The shared skeleton computes the same matrices once.
   */
  private shareSkin(e: number): void {
    const entry = this.entries[e];
    for (let k = 0; k < e; k++) {
      const o = this.entries[k];
      if (o.shareOf !== undefined || !sameBinding(o, entry)) continue;
      entry.skeleton.dispose();
      entry.shareOf = k;
      entry.bones = o.bones;
      entry.skeleton = o.skeleton;
      for (const m of entry.meshes) m.skeleton = o.skeleton;
      return;
    }
  }

  private addEntry(
    geometry: THREE.BufferGeometry,
    material: THREE.Material | THREE.Material[],
    bones: THREE.Bone[],
    drivers: Int16Array,
    bindWorld: THREE.Matrix4[] | null,
    owned: THREE.Material[],
    ownsGeometry: boolean,
    /** The inverses of `bindWorld` when already known (unit 111: shared, read-only). */
    knownInverses?: THREE.Matrix4[],
  ) {
    // the bones stay out of the scene graph: their matrices are in the rig frame (./rigSkin.ts)
    for (const b of bones) b.matrixAutoUpdate = false;
    const inverses =
      knownInverses ??
      (bindWorld ? bindWorld.map((m) => m.clone().invert()) : bones.map(() => new THREE.Matrix4()));
    const skeleton = new RigFrameSkeleton(bones, inverses);
    const make = (mat: THREE.Material | THREE.Material[], order: number) => {
      const m = new RigSkinnedMesh(geometry, mat, skeleton);
      m.frustumCulled = false;
      m.renderOrder = order;
      this.group.add(m);
      return m;
    };
    const body = make(material, this.opts.renderOrder);
    body.castShadow = !!this.opts.castShadow;
    body.userData.ownsGeometry = ownsGeometry;
    const meshes = [body];
    if (this.opts.outline) {
      const hull = make(this.opts.outline.hull, RENDER_ORDER.body);
      const xray = make(this.opts.outline.xray, RENDER_ORDER.xray);
      this.hull.push(hull);
      this.xray.push(xray);
      meshes.push(hull, xray);
    }
    this.entries.push({ meshes, bones, skeleton, drivers, bindWorld, owned });
    this.lastValid = false;
  }

  setOutline(hull: boolean, xray: boolean): void {
    const merged = !!this.merged && outlineFlags.merge;
    for (const o of this.hull) o.visible = hull && !merged;
    for (const o of this.xray) o.visible = xray && !merged;
    if (this.merged) {
      this.merged.hull.visible = hull && merged;
      this.merged.xray.visible = xray && merged;
    }
  }

  /**
   * One outline hull and one x-ray mesh over every skinned part (body pieces, head, gear: 15–25 per character)
   * instead of one of each per part, which made the outlines two thirds of a character's draws. The merged
   * geometry holds what the outline shader reads (position, normal, skin), with each part's bone indices
   * offset into a skeleton of all the parts' bones (./rigSkin.ts MergedRigSkeleton). Call once the parts
   * are added; `outlineFlags.merge` picks the merged or the per-part meshes.
   */
  mergeOutlines(): void {
    const o = this.opts.outline;
    if (!o || this.merged || this.entries.length < 2) return;
    const geo = this.outlineGeometry(0);
    if (!geo) return;
    // unit 120: each shared skeleton once (the outline geometry's bone offsets skip the entries sharing it)
    const skeleton = new MergedRigSkeleton(
      this.entries.filter((e) => e.shareOf === undefined).map((e) => e.skeleton),
    );
    const make = (mat: THREE.Material, order: number) => {
      const m = new RigSkinnedMesh(geo, mat, skeleton);
      m.name = 'outline';
      m.frustumCulled = false;
      m.renderOrder = order;
      m.visible = false;
      this.group.add(m);
      return m;
    };
    this.merged = { hull: make(o.hull, RENDER_ORDER.body), xray: make(o.xray, RENDER_ORDER.xray) };
  }

  /**
   * The merged outline geometry of LOD `level` (cached): the meshes that level draws, each with its bone indices
   * offset to its entry's skeleton in the MergedRigSkeleton. Undefined when a mesh lacks what the outline reads.
   */
  private outlineGeometry(level: number): THREE.BufferGeometry | undefined {
    const hit = this.mergedGeo[level];
    if (hit) return hit;
    const { geometry, owned } = sharedOutline(this.opts.shareKey, level, () =>
      this.buildOutlineGeometry(level),
    );
    if (geometry) {
      this.mergedGeo[level] = geometry;
      this.mergedOwned[level] = owned;
    }
    return geometry;
  }

  private buildOutlineGeometry(level: number): THREE.BufferGeometry | undefined {
    const parts: { geometry: THREE.BufferGeometry; entry: number }[] = [];
    const shown = new Set<number>();
    for (const g of this.lodGroups) {
      const c = groupLevel(g, level);
      if (c === 0) continue;
      for (const e of g.lod0) shown.add(e);
      for (const x of g.levels.get(c) ?? []) parts.push({ geometry: x.mesh.geometry, entry: x.entry });
    }
    this.entries.forEach((e, i) => {
      if (!shown.has(i) && e.meshes[0]) parts.push({ geometry: e.meshes[0].geometry, entry: i });
    });
    parts.sort((a, b) => a.entry - b.entry);
    const boneBase: number[] = [];
    let b = 0;
    for (const e of this.entries) {
      // unit 120: an entry sharing a skeleton reads that entry's bones (one copy in the merged skeleton)
      if (e.shareOf !== undefined) {
        boneBase.push(boneBase[e.shareOf]);
        continue;
      }
      boneBase.push(b);
      b += e.bones.length;
    }
    let nv = 0;
    let ni = 0;
    for (const p of parts) {
      const a = p.geometry.attributes;
      if (!a.position || !a.normal || !a.skinIndex || !a.skinWeight) return undefined;
      nv += a.position.count;
      ni += p.geometry.index?.count ?? a.position.count;
    }
    const pos = new Float32Array(nv * 3);
    const nor = new Float32Array(nv * 3);
    const si = new Uint16Array(nv * 4);
    const sw = new Float32Array(nv * 4);
    const index = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
    let v0 = 0;
    let i0 = 0;
    for (const p of parts) {
      const g = p.geometry;
      const a = g.attributes;
      const b0 = boneBase[p.entry];
      const n = a.position.count;
      // unit 111: plain attributes are copied as arrays (the same values `getX` reads)
      if (
        copyPlain(a.position, 3, n, pos, v0) &&
        copyPlain(a.normal, 3, n, nor, v0) &&
        copyPlain(a.skinWeight, 4, n, sw, v0) &&
        copySkinIndex(a.skinIndex, n, b0, si, v0)
      ) {
        const idx = g.index;
        const m = idx?.count ?? n;
        if (idx && plainArray(idx, 1, m)) {
          const src = idx.array;
          for (let k = 0; k < m; k++) index[i0 + k] = src[k] + v0;
        } else for (let k = 0; k < m; k++) index[i0 + k] = (idx ? idx.getX(k) : k) + v0;
        v0 += n;
        i0 += m;
        continue;
      }
      for (let k = 0; k < n; k++) {
        const v = v0 + k;
        pos[3 * v] = a.position.getX(k);
        pos[3 * v + 1] = a.position.getY(k);
        pos[3 * v + 2] = a.position.getZ(k);
        nor[3 * v] = a.normal.getX(k);
        nor[3 * v + 1] = a.normal.getY(k);
        nor[3 * v + 2] = a.normal.getZ(k);
        si[4 * v] = a.skinIndex.getX(k) + b0;
        si[4 * v + 1] = a.skinIndex.getY(k) + b0;
        si[4 * v + 2] = a.skinIndex.getZ(k) + b0;
        si[4 * v + 3] = a.skinIndex.getW(k) + b0;
        sw[4 * v] = a.skinWeight.getX(k);
        sw[4 * v + 1] = a.skinWeight.getY(k);
        sw[4 * v + 2] = a.skinWeight.getZ(k);
        sw[4 * v + 3] = a.skinWeight.getW(k);
      }
      const idx = g.index;
      const m = idx?.count ?? n;
      for (let k = 0; k < m; k++) index[i0 + k] = (idx ? idx.getX(k) : k) + v0;
      v0 += n;
      i0 += m;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
    geo.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
    geo.setIndex(new THREE.BufferAttribute(index, 1));
    return geo;
  }

  /** Write bone matrices from the pose deltas; `hidden(driver)` collapses bones to `collapseAt`. */
  apply(deltas: readonly Delta[], hidden?: (driver: number) => boolean, collapseAt?: Vec3): void {
    for (let i = 0; i < CANON.length; i++) deltaMatrix(deltas[i], this.dm[i].elements);
    // unit 103: the pose of the last write (paused, a settled body): the bones, their skin matrices and the
    // bone texture upload stay as they are
    if (!hidden && this.samePose()) {
      charCpuStats.boneSkips++;
      return;
    }
    if (hidden) this.lastValid = false;
    charCpuStats.boneWrites++;
    for (const e of this.entries) {
      if (e.shareOf !== undefined) continue; // unit 120: its bones are an earlier entry's, written there
      for (let j = 0; j < e.bones.length; j++) {
        const bone = e.bones[j];
        const d = e.drivers[j];
        if (hidden?.(d)) {
          bone.matrix.makeScale(1e-4, 1e-4, 1e-4);
          if (collapseAt) bone.matrix.setPosition(collapseAt[0], collapseAt[1], collapseAt[2]);
        } else if (e.bindWorld) bone.matrix.multiplyMatrices(this.dm[d], e.bindWorld[j]);
        else bone.matrix.copy(this.dm[d]);
      }
      e.skeleton.touch();
    }
    for (const r of this.rigid) {
      r.mesh.visible = !hidden?.(r.driver);
      r.mesh.matrix.multiplyMatrices(this.dm[r.driver], r.local);
      r.mesh.matrixWorldNeedsUpdate = true;
    }
  }

  /**
   * Unit 103 (`boneUploadDirty`, ./poseSkip.ts): whether `dm` equals the matrices of the last write without
   * hidden bones; otherwise records it (the write follows).
   */
  private samePose(): boolean {
    const last = this.lastDm;
    const n = CANON.length;
    if (charCpuFlags.boneDirty && this.lastValid) {
      let same = true;
      for (let i = 0; i < n && same; i++) {
        const e = this.dm[i].elements;
        const o = i * 16;
        for (let k = 0; k < 16; k++)
          if (e[k] !== last[o + k]) {
            same = false;
            break;
          }
      }
      if (same) return true;
    }
    for (let i = 0; i < n; i++) last.set(this.dm[i].elements, i * 16);
    this.lastValid = charCpuFlags.boneDirty;
    return false;
  }

  /**
   * Unit 54: pose GLB joints from explicit transforms (rig frame), matched by bone hash. A joint without
   * one follows its nearest posed ancestor joint rigidly (bind-relative: twist / helper bones); a joint
   * with neither collapses. Proxy parts and rigid meshes are hidden. Returns the joints matched.
   */
  applyJoints(pose: JointPose): number {
    let matched = 0;
    this.lastValid = false;
    const per = this.matchedPer;
    for (let ei = 0; ei < this.entries.length; ei++) {
      const e = this.entries[ei];
      const before = matched;
      per[ei] = 0;
      // unit 120: posed with the entry whose bones it uses (and counted as it counted)
      if (e.shareOf !== undefined) {
        matched += per[e.shareOf] ?? 0;
        per[ei] = matched - before;
        continue;
      }
      const J = e.joints;
      const n = e.bones.length;
      e.skeleton.touch();
      if (!J) {
        for (const b of e.bones) b.matrix.makeScale(1e-4, 1e-4, 1e-4);
        continue;
      }
      const done = new Uint8Array(n);
      const ok = new Uint8Array(n);
      const visit = (j: number, depth: number): void => {
        if (done[j]) return;
        done[j] = 1;
        const bone = e.bones[j];
        const k = pose.index.get(J.hash[j]);
        if (k !== undefined) {
          jq.set(pose.q[4 * k], pose.q[4 * k + 1], pose.q[4 * k + 2], pose.q[4 * k + 3]);
          jv.set(pose.p[3 * k], pose.p[3 * k + 1], pose.p[3 * k + 2]);
          bone.matrix.compose(jv, jq, ONE);
          ok[j] = 1;
          matched++;
        } else {
          const p = J.parent[j];
          if (p >= 0 && p !== j && depth < 64) visit(p, depth + 1);
          if (p >= 0 && ok[p]) {
            // posed(parent) · bind(parent)⁻¹ · bind(joint)
            jm.copy(J.bind[p]).invert().premultiply(e.bones[p].matrix).multiply(J.bind[j]);
            bone.matrix.copy(jm);
            ok[j] = 1;
          } else bone.matrix.makeScale(1e-4, 1e-4, 1e-4);
        }
      };
      for (let j = 0; j < n; j++) visit(j, 0);
      per[ei] = matched - before;
    }
    for (const r of this.rigid) r.mesh.visible = false;
    return matched;
  }

  dispose(): void {
    for (const e of this.entries) {
      for (const m of e.owned) m.dispose();
      if (e.meshes[0]?.userData.ownsGeometry) e.meshes[0].geometry.dispose();
      const mannequin = e.meshes[0]?.userData.sharedMannequin as THREE.BufferGeometry | undefined;
      if (mannequin) {
        e.meshes[0].userData.sharedMannequin = undefined;
        releaseMannequin(mannequin);
      }
      // unit 120: a shared skeleton is disposed with the entry that owns it
      if (e.shareOf === undefined) e.meshes[0]?.skeleton.dispose();
    }
    for (const r of this.rigid) {
      const ms = Array.isArray(r.mesh.material) ? r.mesh.material : [r.mesh.material];
      for (const m of ms) m.dispose();
    }
    if (this.merged) {
      this.merged.hull.skeleton.dispose();
      this.merged = null;
    }
    this.mergedGeo.forEach((g, i) => {
      if (this.mergedOwned[i]) g?.dispose();
    });
    this.mergedGeo = [];
    this.mergedOwned = [];
    // LOD meshes: geometries belong to the cached GLTF, materials and skeletons to their LOD0 entries
    this.lodGroups = [];
    this.lodMax = 0;
    this.lodLevel = 0;
    this.entries = [];
    this.rigid = [];
    this.lastValid = false;
    this.group.clear();
  }
}

// ── weapons ──

const proxyWeaponGeo = new Map<string, THREE.BufferGeometry>();
let proxyWeaponMat: THREE.MeshStandardMaterial | null = null;
let proxyWeaponMatVm: THREE.MeshStandardMaterial | null = null;

function proxyWeaponMaterial(viewmodel: boolean): THREE.MeshStandardMaterial {
  if (viewmodel) {
    proxyWeaponMatVm ??= asViewmodelMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        metalness: 0.18,
        roughness: 0.55,
        emissive: 0x0e0f12,
        name: 'r6-weapon-vm',
      }),
    );
    return proxyWeaponMatVm;
  }
  proxyWeaponMat ??= new THREE.MeshStandardMaterial({
    vertexColors: true,
    metalness: 0.18,
    roughness: 0.58,
    emissive: 0x0e0f12,
    name: 'r6-weapon',
  });
  return proxyWeaponMat;
}

export function disposeSharedWeaponResources(): void {
  for (const g of proxyWeaponGeo.values()) g.dispose();
  proxyWeaponGeo.clear();
  proxyWeaponMat?.dispose();
  proxyWeaponMatVm?.dispose();
  proxyWeaponMat = null;
  proxyWeaponMatVm = null;
}

/** Unit 124: why a held weapon has no model (the fallback registry's reason). */
export function proxyWeaponReason(character: LoadedCharacter | undefined): string {
  if (!character) return 'the operator model is not loaded';
  if (!character.weapons.length) return `the ${character.heroName} export has no weapon models`;
  return `no model of this weapon in the ${character.heroName} export, and the replay weapon did not load`;
}

/** Choose the GLB weapon for a held weapon (item uid, then slot), if loaded. */
export function pickWeapon(
  character: LoadedCharacter | undefined,
  slot: number | undefined,
  itemUid: string | undefined,
  kind: WeaponKind,
): LoadedWeapon | undefined {
  const list = character?.weapons;
  if (!list?.length || kind === 'none') return undefined;
  return (
    (itemUid ? list.find((w) => w.itemUid === itemUid) : undefined) ??
    (slot !== undefined ? list.find((w) => w.slot === slot) : undefined) ??
    list.find((w) => w.slot === (kind === 'pistol' ? 3 : 2))
  );
}

/** Unit 115: a weapon build a holder keeps off-screen (`WeaponHolder` `keep`), restored on a switch back. */
interface KeptWeapon {
  objects: THREE.Object3D[];
  owned: THREE.Material[];
  ownedGeo: THREE.BufferGeometry[];
  undecorate: (() => void) | undefined;
  info: WeaponModelInfo;
}

/**
 * Weapon model holder: rebuilds its content when the held weapon changes, or (unit 115, `keep` > 0: the
 * viewmodel's) reattaches an earlier build of that weapon.
 */
export class WeaponHolder {
  readonly group = new THREE.Group();
  info: WeaponModelInfo = PROXY_WEAPON.rifle;
  private key = '';
  private owned: THREE.Material[] = [];
  private ownedGeo: THREE.BufferGeometry[] = [];
  private undecorate: (() => void) | undefined;
  /** Unit 115: earlier builds by key (LRU: Map order), when `keep` allows any. */
  private kept = new Map<string, KeptWeapon>();
  /** Builds made (tests / stats). */
  builds = 0;
  /**
   * Unit 124: set by the holders that show a replay's weapon (character, viewmodel): why no model was found, so a
   * proxy gun is recorded as a fallback. Warm-up holders leave it unset (their proxies are on purpose).
   */
  proxyWhy?: () => string;

  /**
   * `keep` (unit 115, the viewmodel's): how many earlier builds to keep for a switch back (0: none, every change
   * rebuilds, as the third-person holders do).
   */
  constructor(
    private readonly viewmodel: boolean,
    private readonly adapt: (m: THREE.Material) => THREE.Material,
    private readonly renderOrder: number,
    private readonly keep: () => number = () => 0,
  ) {
    this.group.matrixAutoUpdate = false;
    this.group.name = 'weapon';
  }

  /** Earlier builds kept (tests / stats). */
  get keptBuilds(): number {
    return this.kept.size;
  }

  set(kind: WeaponKind, glb?: LoadedWeapon): void {
    const key = glb ? (glb.key ?? `glb:${glb.itemUid}:${glb.slot}`) : kind;
    if (this.kept.size && this.keep() <= 0) this.trim(0); // keeping switched off: release what was kept
    if (key === this.key) return;
    const keep = Math.max(0, this.keep());
    if (keep > 0 && this.key && this.key !== 'none') this.stash();
    else this.clear();
    this.key = key;
    // the key names the model (item, slot, attachments, skin): any build under it looks the same; a new round's
    // composed weapons are new objects, and the viewmodel drops the kept builds with the round (`forget`)
    const back = this.kept.get(key);
    this.kept.delete(key);
    if (back) {
      for (const o of back.objects) this.group.add(o);
      this.owned = back.owned;
      this.ownedGeo = back.ownedGeo;
      this.undecorate = back.undecorate;
      this.info = back.info;
      this.trim(keep);
      return;
    }
    this.trim(keep);
    if (kind === 'none') return;
    this.builds++;
    if (glb) {
      const offset = new THREE.Matrix4().makeTranslation(glb.offset[0], glb.offset[1], glb.offset[2]);
      const srcs = [
        ...glb.part.rigid.map((r) => ({
          g: r.geometry,
          m: r.material,
          local: offset.clone().multiply(r.matrix),
        })),
        ...glb.part.skinned.map((s) => ({ g: s.geometry, m: s.material, local: offset.clone() })),
      ];
      for (const s of srcs) {
        const mats = (Array.isArray(s.m) ? s.m : [s.m]).map((m) => this.adapt(m));
        this.owned.push(...mats);
        const mesh = new THREE.Mesh(s.g, Array.isArray(s.m) ? mats : mats[0]);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(s.local);
        mesh.renderOrder = this.renderOrder;
        mesh.frustumCulled = false;
        this.group.add(mesh);
      }
      if (glb.optic) {
        // unit 124: the procedural rail optic stands in for the replay weapon's real sight (unit 55)
        if (this.proxyWhy)
          recordFallback(
            'optics',
            `weapon ${glb.itemUid} (${this.viewmodel ? 'first person' : 'third person'})`,
            'procedural rail optic',
            'the replay weapon with its attachments did not load; the operator export gun has no sight',
          );
        // the export has no attachments: mount the optic the sight line was computed for
        const geo = buildOpticGeometry(glb.optic.railTop, glb.sightHeight, glb.optic.y);
        this.ownedGeo.push(geo);
        const optic = new THREE.Mesh(geo, proxyWeaponMaterial(this.viewmodel));
        optic.renderOrder = this.renderOrder;
        optic.frustumCulled = false;
        this.group.add(optic);
      }
      if (glb.decorate) this.undecorate = glb.decorate(this.group, this.viewmodel, this.renderOrder);
      this.info = {
        muzzle: glb.muzzle,
        sightHeight: glb.sightHeight,
        aim: glb.aim,
        magnification: glb.magnification,
        eyepiece: glb.eyepiece,
        suppressed: glb.suppressed,
      };
      return;
    }
    // unit 124: once per weapon change (the key check above returns early on repeats), never per frame
    if (this.proxyWhy)
      recordFallback(
        'weapons',
        `${kind} (${this.viewmodel ? 'first person' : 'third person'})`,
        'proxy gun',
        this.proxyWhy(),
      );
    let geo = proxyWeaponGeo.get(kind);
    if (!geo) {
      geo = buildWeaponGeometry(kind);
      proxyWeaponGeo.set(kind, geo);
    }
    const mesh = new THREE.Mesh(geo, proxyWeaponMaterial(this.viewmodel));
    mesh.renderOrder = this.renderOrder;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.info = PROXY_WEAPON[kind];
  }

  /** Place at a pose transform (grip origin, parent frame). */
  place(w: RigPose['weapon']): void {
    this.group.visible = !!w && this.group.children.length > 0;
    if (!w) return;
    this.group.matrix.compose(
      new THREE.Vector3(w.p[0], w.p[1], w.p[2]),
      new THREE.Quaternion(w.q[0], w.q[1], w.q[2], w.q[3]),
      new THREE.Vector3(1, 1, 1),
    );
    this.group.matrixWorldNeedsUpdate = true;
  }

  /** Muzzle point in the parent frame for a pose. */
  muzzle(w: NonNullable<RigPose['weapon']>): Vec3 {
    return vadd(w.p, qrot(w.q, this.info.muzzle));
  }

  private clear() {
    this.undecorate?.();
    this.undecorate = undefined;
    for (const m of this.owned) m.dispose();
    this.owned = [];
    for (const g of this.ownedGeo) g.dispose();
    this.ownedGeo = [];
    this.group.clear();
  }

  /** Unit 115: take the shown build off the group and keep it under its key. */
  private stash() {
    const objects = [...this.group.children];
    this.group.clear();
    this.kept.set(this.key, {
      objects,
      owned: this.owned,
      ownedGeo: this.ownedGeo,
      undecorate: this.undecorate,
      info: this.info,
    });
    this.owned = [];
    this.ownedGeo = [];
    this.undecorate = undefined;
  }

  /** Dispose a kept build (off the group already: its decoration's undo only disposes). */
  private release(k: KeptWeapon) {
    k.undecorate?.();
    for (const m of k.owned) m.dispose();
    for (const g of k.ownedGeo) g.dispose();
  }

  /** Dispose the least recently used kept builds beyond `keep`. */
  private trim(keep: number) {
    for (const [key, k] of this.kept) {
      if (this.kept.size <= keep) break;
      this.release(k);
      this.kept.delete(key);
    }
  }

  /** Unit 115: drop every kept build (the shown one stays). */
  forget(): void {
    this.trim(0);
  }

  dispose(): void {
    this.clear();
    this.trim(0);
  }
}

// ── muzzle flash ──

export function createFlashSprite(renderOrder: number, viewmodel: boolean): THREE.Sprite {
  const mat = new THREE.SpriteMaterial({
    map: flashTexture(),
    color: 0xffd7a0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: !viewmodel,
    transparent: true,
    toneMapped: false,
  });
  const s = new THREE.Sprite(mat);
  s.renderOrder = renderOrder;
  s.visible = false;
  s.frustumCulled = false;
  s.name = 'muzzle-flash';
  return s;
}

/** Show a flash at `at` (parent frame) with a per-shot size/rotation variation. */
export function showFlash(s: THREE.Sprite, at: Vec3, intensity: number, seed: number, size: number): void {
  s.visible = intensity > 0;
  if (!s.visible) return;
  const r = Math.abs(Math.sin(seed * 12.9898) * 43758.5453) % 1;
  const k = size * (0.75 + 0.5 * r) * (0.6 + 0.4 * intensity);
  s.position.set(at[0], at[1], at[2]);
  s.scale.set(k, k, k);
  const m = s.material as THREE.SpriteMaterial;
  m.rotation = r * Math.PI * 2;
  m.opacity = Math.min(1, 0.35 + intensity);
}

// ── third-person character ──

const CAPSULE_HEIGHT = [1.8, 1.25, 0.5] as const;
let capsuleGeo: ReturnType<typeof buildCapsule> | null = null;

export interface CharacterViewOptions {
  index: number;
  tier: Tier;
  mats: TeamMaterials;
  skeleton: RigSkeleton;
  character?: LoadedCharacter;
}

export class CharacterView {
  readonly root = new THREE.Group();
  readonly tier: Tier;
  readonly skeleton: RigSkeleton;
  readonly character?: LoadedCharacter;
  /** The team materials it was built with. */
  readonly mats: TeamMaterials;
  readonly flash: THREE.Sprite;
  readonly weapon: WeaponHolder;
  /** Unit 71: the left hand's item (the knife during a melee swing), body frame. */
  readonly held: WeaponHolder;
  /** Unit 83: a carrier's shield on the left hand, body frame. */
  readonly shield: WeaponHolder;
  /** Frustum culling of the whole character as one sphere (./cull.ts); `cull.sync()` once per frame. */
  readonly cull: CharacterCull;
  private rig?: SkinnedRig;
  private capsule?: { inner: THREE.Group; hull: THREE.Mesh; xray: THREE.Mesh };
  /** Last applied pose (body frame) and root transform. */
  pose: RigPose | null = null;
  yaw = 0;
  pos: Vec3 = [0, 0, 0];
  /** The capsule's own copy of its feet position: the snapshot's `pos` is reused every tick (unit 104). */
  private readonly capsulePos: Vec3 = [0, 0, 0];
  /** `placeRoot`'s own position array. */
  private readonly rootPos: Vec3 = [0, 0, 0];
  /**
   * Unit 103: the characters system's frame when this view was last drawn with a current pose (posed, or kept
   * by the animation rate); a rate skip needs it to be the previous frame (./poseSkip.ts).
   */
  shownAt = -1;

  constructor(o: CharacterViewOptions) {
    this.tier = o.tier;
    this.skeleton = o.skeleton;
    this.character = o.character;
    this.mats = o.mats;
    this.root.name = `pawn${o.index}`;
    this.root.userData.playerIndex = o.index;
    // unit 93: lit from the first draw (the lighting rig's scan would hook the clone a frame later, after its
    // first draw built a throwaway unlit program), so it uses the program the equipment prefetch compiled
    const adapt = (m: THREE.Material) => {
      const c = cloneForCharacter(m, o.mats.rim);
      if (warmFlags.equipment) applyLightingHook(c);
      return c;
    };
    this.weapon = new WeaponHolder(false, adapt, RENDER_ORDER.body);
    this.weapon.proxyWhy = () => proxyWeaponReason(this.character); // unit 124
    this.held = new WeaponHolder(false, adapt, RENDER_ORDER.body);
    this.shield = new WeaponHolder(false, adapt, RENDER_ORDER.body);
    this.flash = createFlashSprite(RENDER_ORDER.flash - 990, false);
    if (o.tier === 0) {
      capsuleGeo ??= buildCapsule();
      const inner = new THREE.Group();
      const body = new THREE.Mesh(capsuleGeo.body, o.mats.capsule);
      body.add(new THREE.Mesh(capsuleGeo.nose, o.mats.capsule));
      const hull = new THREE.Mesh(capsuleGeo.body, o.mats.hull);
      const xray = new THREE.Mesh(capsuleGeo.body, o.mats.xray);
      body.renderOrder = RENDER_ORDER.body;
      hull.renderOrder = RENDER_ORDER.body;
      xray.renderOrder = RENDER_ORDER.xray;
      inner.add(body, hull, xray);
      this.root.add(inner);
      this.capsule = { inner, hull, xray };
    } else {
      const c = o.character;
      const rig = new SkinnedRig(o.skeleton, {
        outline: o.mats,
        material: adapt,
        renderOrder: RENDER_ORDER.body,
        castShadow: true,
        shareKey: c?.body ? c : undefined,
      });
      if (c?.body) {
        rig.addPart(c.body, 0);
        if (c.head) rig.addPart(c.head, 5);
      } else rig.addProxy(o.mats.body);
      rig.mergeOutlines();
      this.rig = rig;
      this.root.add(rig.group, this.weapon.group, this.held.group, this.shield.group);
    }
    this.root.add(this.flash);
    this.cull = new CharacterCull(this.root);
  }

  /** Character LOD level to draw (./lod.ts; clamped to the parts' levels, 0 for capsules and proxies). */
  setLod(level: number): void {
    this.rig?.setLod(level);
  }

  /** The LOD level drawn. */
  get lod(): number {
    return this.rig?.lod ?? 0;
  }

  setOutline(hull: boolean, xray: boolean): void {
    this.rig?.setOutline(hull, xray);
    if (this.capsule) {
      this.capsule.hull.visible = hull;
      this.capsule.xray.visible = xray;
    }
  }

  /** `real`: the replay weapon with its attachments (unit 55), preferred over the operator export. */
  setWeapon(kind: WeaponKind, slot?: number, itemUid?: string, real?: LoadedWeapon): void {
    if (this.tier === 0) return;
    this.weapon.set(kind, real ?? pickWeapon(this.character, slot, itemUid, kind));
  }

  /** Unit 71: the left hand's item model and its frame (body frame; null / no model: hidden). */
  setHeld(model: LoadedWeapon | undefined, frame: RigPose['weapon']): void {
    if (this.tier === 0) return;
    // no model: hidden, the meshes kept (no rebuild when the next swing shows it again)
    if (model) this.held.set('rifle', model);
    this.held.place(model ? frame : null);
  }

  /** Unit 83: the shield model and its frame (body frame; null / no model: hidden, meshes kept). */
  setShield(model: LoadedWeapon | undefined, frame: RigPose['weapon']): void {
    if (this.tier === 0) return;
    if (model) this.shield.set('rifle', model);
    this.shield.place(model ? frame : null);
  }

  /** T1/T2: apply a rig pose at the root (feet position, body yaw). */
  applyPose(pose: RigPose, pos: Vec3, yaw: number): void {
    this.pose = pose;
    this.pos = pos;
    this.yaw = yaw;
    this.root.position.set(pos[0], pos[1], pos[2]);
    const q = qz(yaw);
    this.root.quaternion.set(q[0], q[1], q[2], q[3]);
    this.rig?.apply(pose.deltas);
    this.weapon.place(pose.weapon);
  }

  /**
   * Unit 103: move the root (feet position, body yaw) and keep the last pose: a frame whose pose is skipped
   * (./poseSkip.ts). The position is copied (the caller's array may be reused).
   */
  placeRoot(pos: Readonly<Vec3>, yaw: number): void {
    const own = this.rootPos;
    own[0] = pos[0];
    own[1] = pos[1];
    own[2] = pos[2];
    this.pos = own;
    this.yaw = yaw;
    this.root.position.set(own[0], own[1], own[2]);
    this.root.quaternion.set(0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2));
  }

  /** T0: capsule scaled by stance, tipped over when dead. */
  applyCapsule(stance: 0 | 1 | 2, alive: boolean, deadFor: number | undefined, pos: Vec3, yaw: number): void {
    const own = this.capsulePos;
    own[0] = pos[0];
    own[1] = pos[1];
    own[2] = pos[2];
    this.pos = own;
    this.yaw = yaw;
    this.pose = null;
    this.root.position.set(pos[0], pos[1], pos[2]);
    this.root.rotation.set(0, 0, yaw);
    const inner = this.capsule?.inner;
    if (!inner) return;
    if (alive) {
      inner.rotation.set(0, 0, 0);
      inner.position.set(0, 0, 0);
      inner.scale.set(1, 1, CAPSULE_HEIGHT[stance] / CAPSULE_HEIGHT[0]);
    } else {
      const fall = deathCurves(deadFor ?? 10).fall;
      inner.scale.set(1, 1, 1);
      inner.rotation.set(fall * (Math.PI / 2 - 0.05), 0, 0);
      inner.position.set(0, 0, 0.28 * fall);
    }
  }

  /** Replay-frame point for a body-frame point. */
  toWorld(p: Readonly<Vec3>): Vec3 {
    const r = qrot(qz(this.yaw), p);
    return [r[0] + this.pos[0], r[1] + this.pos[1], r[2] + this.pos[2]];
  }

  /** Head top (replay frame) for name tags. */
  headTop(): Vec3 {
    if (this.pose) return this.toWorld(this.pose.headTop);
    const h = this.capsule?.inner.scale.z ?? 1;
    return [this.pos[0], this.pos[1], this.pos[2] + 1.8 * h];
  }

  dispose(): void {
    this.rig?.dispose();
    this.weapon.dispose();
    this.held.dispose();
    this.shield.dispose();
    (this.flash.material as THREE.Material).dispose();
    this.root.clear();
  }
}

/**
 * Unit 111: proxy mannequins by skeleton and part list (`SkinnedRig.addProxy`), counted by the rigs that use them;
 * the last rig's dispose frees one, so mannequins of released skeletons do not pile up.
 */
interface SharedMannequin {
  refs: number;
  skeleton: RigSkeleton;
  key: string;
}
let mannequins = new WeakMap<RigSkeleton, Map<string, THREE.BufferGeometry>>();
const mannequinRefs = new Map<THREE.BufferGeometry, SharedMannequin>();

function sharedMannequin(skeleton: RigSkeleton, only?: readonly number[]): THREE.BufferGeometry {
  let bySkeleton = mannequins.get(skeleton);
  if (!bySkeleton) {
    bySkeleton = new Map();
    mannequins.set(skeleton, bySkeleton);
  }
  const key = only ? only.join(',') : '*';
  let g = bySkeleton.get(key);
  if (!g) {
    g = buildMannequin(skeleton, only);
    bySkeleton.set(key, g);
    mannequinRefs.set(g, { refs: 0, skeleton, key });
  }
  const ref = mannequinRefs.get(g);
  if (ref) ref.refs++;
  return g;
}

function releaseMannequin(g: THREE.BufferGeometry): void {
  const ref = mannequinRefs.get(g);
  if (!ref || --ref.refs > 0) return;
  mannequinRefs.delete(g);
  const bySkeleton = mannequins.get(ref.skeleton);
  if (bySkeleton?.get(ref.key) === g) bySkeleton.delete(ref.key);
  g.dispose();
}

/** Shared proxy mannequins alive now (tests). */
export function sharedMannequinCount(): number {
  return mannequinRefs.size;
}

/** Free the shared proxy mannequins (the characters system's dispose). */
export function disposeSharedMannequins(): void {
  for (const g of mannequinRefs.keys()) g.dispose();
  mannequinRefs.clear();
  mannequins = new WeakMap();
}

export function disposeCapsuleGeometry(): void {
  capsuleGeo?.body.dispose();
  capsuleGeo?.nose.dispose();
  capsuleGeo = null;
}
