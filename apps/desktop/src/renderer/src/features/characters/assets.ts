/**
 * Character asset loading: `assets:ensureCharacters` (unit 19) → CharacterAsset manifests → GLB parts
 * (body.glb, head.glb, fparms.glb, weapon_<slot>.glb; unit 13) via GLTFLoader. GLBs are in the game model
 * frame (Z up, +Y forward); joints are matched to manifest bones by name/hash, never by index.
 * A part that fails keeps the procedural proxy in its place (console.warn); unit 92: `loadRoundCharacters`
 * reports every manifest and file to the readiness tracker (./readiness.ts), so the loading screen waits for
 * them and names what failed.
 */
import type { CharacterAsset, CharacterRef, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { type GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { invoke } from '../../bridge';
import { assetBuildOptions, getSettings, ipcErrorMessage } from '../../data';
import { recordFallback } from '../diagnostics/fallbacks';
import { memoryFlags } from '../engine/memoryFlags';
import { qualityOf } from '../engine/quality';
import { releaseOutlines } from './outlineShare';
import { type RigSkeleton, resolveSkeleton } from './skeleton';
import {
  clearSharedTextures,
  prepareGltfTextures,
  releaseSharedTextures,
  SHARE_PLUGIN,
  sharedTexturesPlugin,
} from './textureShare';

export interface SkinnedSource {
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  jointNames: string[];
  /** Index of each joint's nearest ancestor joint in `jointNames` (-1: none). */
  jointParents?: number[];
  /** glTF inverse bind matrices (model frame). */
  boneInverses: THREE.Matrix4[];
  /** glTF node the mesh belongs to (`body_0`: one per binding; a node's primitives share it). */
  node?: string;
  /** A LOD file's mesh: its level and the LOD0 node it stands in for (CharacterPartLods). */
  lod?: { level: number; node: string };
}

export interface RigidSource {
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  /** Node world matrix inside the GLB (model frame). */
  matrix: THREE.Matrix4;
  /** Nearest ancestor bone / node name (socket hint). */
  socket?: string;
}

export interface LoadedPart {
  skinned: SkinnedSource[];
  rigid: RigidSource[];
  /** The part's LOD 1…n meshes (`<part>_lods.glb`; skinned sources with `lod` set), if any. */
  lods?: LoadedPart;
}

export interface LoadedWeapon {
  slot: number;
  itemUid: string;
  part: LoadedPart;
  /** Translation applied so the grip sits at the weapon-frame origin. */
  offset: Vec3;
  muzzle: Vec3;
  /** Sight-line height above the grip origin (see `weaponSight`). */
  sightHeight: number;
  /** Procedural rail optic for long guns (exports carry no attachments); absent for iron sights. */
  optic?: WeaponOptic;
  // ── unit 55 (features/optics): the replay weapon with its real attachments ──
  /** Holder cache key (default `glb:<itemUid>:<slot>`): differs per attachment set. */
  key?: string;
  /** Adds per-holder extras (lens glass, reticles) under the holder group; returns their disposer. */
  decorate?: (group: THREE.Group, viewmodel: boolean, renderOrder: number) => () => void;
  /** Aim point of the real sight (holder frame); `sightHeight` is its height. */
  aim?: Vec3;
  /** Sight magnification from the item name (1 for red dot / holo / reflex / iron). */
  magnification?: number;
  /** Holder-frame Y of the sight's rear lens (eyepiece / rear window), for the ADS eye distance. */
  eyepiece?: number;
  /** The barrel attachment is a suppressor: the game draws no muzzle flash (unit 59's muzzle data). */
  suppressed?: boolean;
}

export interface WeaponOptic {
  /** Rail (receiver) top height above the grip, weapon frame. */
  railTop: number;
  /** Optic position along the barrel (weapon-frame y). */
  y: number;
}

export interface LoadedCharacter {
  heroName: string;
  asset: CharacterAsset;
  skeleton: RigSkeleton;
  body?: LoadedPart;
  head?: LoadedPart;
  fpArms?: LoadedPart;
  weapons: LoadedWeapon[];
}

const gltfCache = new Map<string, Promise<GLTF>>();
let loader: GLTFLoader | null = null;

/** Longest character texture edge of the current quality preset (0 = no cap; unit 48). */
export function characterTextureCap(): number {
  try {
    return qualityOf(getSettings()).maxTextureSize ?? 0;
  } catch {
    return 0;
  }
}

/** Textures of the materials under `root` (each once). */
function sceneTextures(root: THREE.Object3D): THREE.Texture[] {
  const out = new Set<THREE.Texture>();
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    for (const mat of Array.isArray(m) ? m : m ? [m] : [])
      for (const v of Object.values(mat))
        if ((v as THREE.Texture | null)?.isTexture) out.add(v as THREE.Texture);
  });
  return [...out];
}

/**
 * Downscale the textures of a loaded GLB to the quality preset's longest edge (the forge bakes albedos up
 * to 2048 px; low / medium keep 512 / 1024). Returns how many were resized.
 */
export async function capTextures(root: THREE.Object3D, cap: number): Promise<number> {
  if (!cap || typeof createImageBitmap !== 'function') return 0;
  let n = 0;
  await Promise.all(
    sceneTextures(root).map(async (t) => {
      const img = t.image as { width?: number; height?: number } | null;
      const w = img?.width ?? 0;
      const h = img?.height ?? 0;
      if (Math.max(w, h) <= cap) return;
      const k = cap / Math.max(w, h);
      try {
        const bmp = await createImageBitmap(t.image as ImageBitmapSource, {
          resizeWidth: Math.max(1, Math.round(w * k)),
          resizeHeight: Math.max(1, Math.round(h * k)),
          resizeQuality: 'high',
          premultiplyAlpha: 'none',
          colorSpaceConversion: 'none',
        });
        (t.image as Partial<ImageBitmap>).close?.();
        t.image = bmp;
        t.needsUpdate = true;
        n++;
      } catch {
        // keep the full-size image
      }
    }),
  );
  return n;
}

function gltfKey(url: string): string {
  return `${url}|${characterTextureCap()}`;
}

function loadGltf(url: string): Promise<GLTF> {
  const cap = characterTextureCap();
  const key = gltfKey(url);
  let p = gltfCache.get(key);
  if (!p) {
    if (!loader) {
      loader = new GLTFLoader();
      // memory unit: one texture per distinct embedded image across every GLB (textureShare.ts)
      loader.register((p) => sharedTexturesPlugin(p, 'characters', characterTextureCap));
    }
    p = loader.loadAsync(url).then(async (g) => {
      await capTextures(g.scene, cap);
      prepareGltfTextures(g.scene, 'characters');
      return releaseParser(g);
    });
    gltfCache.set(key, p);
    p.catch(() => gltfCache.delete(key));
  }
  return p;
}

/** The shared-texture keys a GLB holds (kept on the GLTF once its parser is dropped). */
function shareKeys(g: GLTF): string[] {
  return (
    (g.userData?.r6ShareKeys as string[] | undefined) ??
    (g.parser?.plugins?.[SHARE_PLUGIN] as { keys?: string[] } | undefined)?.keys ??
    []
  );
}

/**
 * Memory unit: the cached GLTF keeps its parser, and the parser the whole GLB binary plus a copy of every
 * buffer view it read (embedded PNGs included): ~2× the file per cached GLB. Nothing uses the parser after
 * load (the scene owns its geometry arrays), so it is dropped.
 */
function releaseParser(g: GLTF): GLTF {
  if (!memoryFlags.releaseGltfBuffers) return g;
  g.userData = { ...(g.userData ?? {}), r6ShareKeys: shareKeys(g) };
  (g as { parser?: unknown }).parser = undefined;
  return g;
}

function disposeGltf(g: GLTF): void {
  g.scene.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose();
  });
  const keys = shareKeys(g);
  releaseSharedTextures(keys);
  // textures the plugin did not share (flag off) belong to this GLB alone
  for (const t of sceneTextures(g.scene)) if (!t.userData.r6Shared) t.dispose();
}

export function clearGltfCache(): void {
  for (const p of gltfCache.values()) p.then(disposeGltf, () => undefined);
  gltfCache.clear();
  glbRefs.clear();
  clearSharedTextures();
}

// ── memory unit: per-round eviction ──

/** GLB cache keys a loaded character holds (each counted in `glbRefs`). */
const characterGlbs = new WeakMap<LoadedCharacter, string[]>();
const glbRefs = new Map<string, number>();
const heroLastRound = new Map<string, number>();
let roundSeq = 0;

function holdGlbs(c: LoadedCharacter, urls: string[]): void {
  const keys = urls.map(gltfKey);
  for (const k of keys) glbRefs.set(k, (glbRefs.get(k) ?? 0) + 1);
  characterGlbs.set(c, keys);
}

/** Drop a character's GLBs: geometries and (last-user) textures are freed. */
export function releaseCharacter(c: LoadedCharacter): void {
  releaseOutlines(c); // unit 111: its views' shared outline geometry
  const keys = characterGlbs.get(c);
  if (!keys) return;
  characterGlbs.delete(c);
  releaseGlbs(keys);
}

/**
 * Unit 146: count a GLB `loadPart(url, base)` loaded as held by its caller (weapon attachments), like a
 * character's. Returns the key to pass to `releaseGlbs`.
 */
export function holdGlb(url: string, base: string): string {
  const k = gltfKey(resolveUrl(url, base));
  glbRefs.set(k, (glbRefs.get(k) ?? 0) + 1);
  return k;
}

/** Drop one hold of each GLB key: a GLB with no holder left is freed (geometries, last-user textures). */
export function releaseGlbs(keys: readonly string[]): void {
  for (const k of keys) {
    const n = (glbRefs.get(k) ?? 1) - 1;
    if (n > 0) {
      glbRefs.set(k, n);
      continue;
    }
    glbRefs.delete(k);
    const p = gltfCache.get(k);
    gltfCache.delete(k);
    p?.then(disposeGltf, () => undefined);
  }
}

/**
 * Called once per round change with the round's heroes: characters no round of the last `keepRounds`
 * (current one included) used are removed from `loaded` and released. Returns the evicted heroes.
 */
export function evictStaleCharacters(
  loaded: Map<string, LoadedCharacter>,
  heroes: readonly string[],
  keepRounds = 2,
): string[] {
  roundSeq++;
  for (const h of heroes) heroLastRound.set(h, roundSeq);
  if (!memoryFlags.evictRoundCharacters) return [];
  const out: string[] = [];
  for (const [h, c] of loaded) {
    if ((heroLastRound.get(h) ?? 0) > roundSeq - keepRounds) continue;
    loaded.delete(h);
    releaseCharacter(c);
    out.push(h);
  }
  return out;
}

/** Nearest ancestor of each bone within the same bone list (-1 when none of its ancestors is listed). */
function jointParents(bones: readonly THREE.Object3D[]): number[] {
  const at = new Map(bones.map((b, i) => [b, i]));
  return bones.map((b) => {
    for (let p = b.parent; p; p = p.parent) {
      const i = at.get(p);
      if (i !== undefined) return i;
    }
    return -1;
  });
}

/**
 * The glTF node of a mesh (the mesh itself for a one-primitive node, else the group of its primitives) and
 * its LOD tag (node extras `r6lod`).
 */
function gltfNode(o: THREE.Object3D, root: THREE.Object3D): Pick<SkinnedSource, 'node' | 'lod'> {
  for (let p: THREE.Object3D | null = o; p && p !== root; p = p.parent) {
    const name = p.userData?.name;
    if (typeof name !== 'string') continue;
    const r = p.userData.r6lod as { level?: unknown; node?: unknown } | undefined;
    const lod =
      typeof r?.level === 'number' && typeof r.node === 'string'
        ? { level: r.level, node: r.node }
        : undefined;
    return { node: name, lod };
  }
  return {};
}

/** Flatten a GLB scene into skinned and rigid mesh sources (model frame). */
export function extractPart(root: THREE.Object3D): LoadedPart {
  root.updateMatrixWorld(true);
  const part: LoadedPart = { skinned: [], rigid: [] };
  root.traverse((o) => {
    const sm = o as THREE.SkinnedMesh;
    if (sm.isSkinnedMesh && sm.skeleton) {
      part.skinned.push({
        geometry: sm.geometry,
        material: sm.material,
        jointNames: sm.skeleton.bones.map((b) => b.name),
        jointParents: jointParents(sm.skeleton.bones),
        boneInverses: sm.skeleton.boneInverses.map((m) => m.clone()),
        ...gltfNode(sm, root),
      });
      return;
    }
    const m = o as THREE.Mesh;
    if (m.isMesh) {
      // socket = nearest ancestor bone, else the nearest named ancestor
      let socket: string | undefined;
      for (let p = m.parent; p && p !== root; p = p.parent) {
        if ((p as THREE.Bone).isBone) {
          socket = p.name;
          break;
        }
        socket ??= p.name || undefined;
      }
      part.rigid.push({ geometry: m.geometry, material: m.material, matrix: m.matrixWorld.clone(), socket });
    }
  });
  return part;
}

function resolveUrl(url: string, base: string): string {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

/** `done` (unit 92) is called once the file finished, with the error message when it failed. */
export async function loadPart(
  url: string | undefined,
  base: string,
  what: string,
  done?: (error?: string) => void,
): Promise<LoadedPart | undefined> {
  if (!url) return undefined;
  try {
    const g = await loadGltf(resolveUrl(url, base));
    const part = extractPart(g.scene);
    done?.();
    return part.skinned.length || part.rigid.length ? part : undefined;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[characters] ${what} failed to load`, msg);
    // unit 124 (weapon attachments are reported by the optics library with the failed step)
    if (!what.startsWith('attachment ')) recordFallback('characters', what, 'procedural proxy part', msg);
    done?.(msg);
    return undefined;
  }
}

/** Grip origin and muzzle of a weapon GLB, from its bounds (origin assumed at the grip). */
export function weaponFrame(box: THREE.Box3): { offset: Vec3; muzzle: Vec3 } {
  if (box.isEmpty()) return { offset: [0, 0, 0], muzzle: [0, 0.6, 0.05] };
  const grow = box.clone().expandByScalar(0.1);
  const offset: Vec3 = [0, 0, 0];
  if (!grow.containsPoint(new THREE.Vector3(0, 0, 0))) {
    const c = box.getCenter(new THREE.Vector3());
    offset[0] = -c.x;
    offset[1] = -(box.min.y + 0.35 * (box.max.y - box.min.y));
    offset[2] = -(box.min.z + 0.35 * (box.max.z - box.min.z));
  }
  const h = box.max.z - box.min.z;
  return {
    offset,
    muzzle: [
      box.getCenter(new THREE.Vector3()).x + offset[0],
      box.max.y + offset[1],
      box.min.z + 0.72 * h + offset[2],
    ],
  };
}

/** Weapons shorter than this aim over iron sights (pistols, machine pistols); longer ones carry an optic. */
export const IRON_SIGHT_MAX_LENGTH = 0.3;
/** Sight line of a rail optic above the rail top (holo / red dot / scope mounts: 4–5 cm). */
export const OPTIC_RISE = 0.045;
/** Receiver section the optic mounts on (weapon-frame y, grip at 0). */
const RECEIVER_Y: [number, number] = [-0.02, 0.14];
/** Optic centre along the barrel (just ahead of the grip, over the receiver). */
const OPTIC_Y = 0.06;

/**
 * Sight line of a weapon model, from its vertices (xyz triples, grip frame). Unit 13 exports weapons
 * without attachments, so a long gun's top is its bare receiver / rail: putting the sight line there (or
 * below it) makes the receiver cover the crosshair when aiming down sights, while in game the target is
 * seen through the optic. Long guns get a rail optic: sight line `OPTIC_RISE` above the receiver top (and
 * clear of any taller front sight). Short weapons aim over their iron sights: the sight line grazes the top.
 */
export function weaponSight(points: ArrayLike<number>): { sightHeight: number; optic?: WeaponOptic } {
  let minY = Infinity;
  let maxY = -Infinity;
  let top = -Infinity;
  let rail = -Infinity;
  let front = -Infinity;
  for (let i = 0; i + 2 < points.length; i += 3) {
    const y = points[i + 1];
    const z = points[i + 2];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z > top) top = z;
    if (y >= RECEIVER_Y[0] && y <= RECEIVER_Y[1]) {
      if (z > rail) rail = z;
    } else if (y > RECEIVER_Y[1] && z > front) front = z;
  }
  if (!Number.isFinite(top)) return { sightHeight: 0.1 };
  if (maxY - minY < IRON_SIGHT_MAX_LENGTH) return { sightHeight: top + 0.004 };
  const railTop = Number.isFinite(rail) ? rail : top;
  const sightHeight = Math.max(railTop + OPTIC_RISE, Number.isFinite(front) ? front + 0.006 : -Infinity);
  return { sightHeight, optic: { railTop, y: OPTIC_Y } };
}

/** Every vertex of a part in the GLB model frame (rigid nodes through their matrices), as xyz triples. */
function partPoints(part: LoadedPart): Float32Array {
  const srcs = [
    ...part.rigid.map((r) => ({ g: r.geometry, m: r.matrix as THREE.Matrix4 | null })),
    ...part.skinned.map((s) => ({ g: s.geometry, m: null })),
  ];
  let n = 0;
  for (const s of srcs) n += s.g.getAttribute('position')?.count ?? 0;
  const out = new Float32Array(n * 3);
  const v = new THREE.Vector3();
  let o = 0;
  for (const s of srcs) {
    const pos = s.g.getAttribute('position');
    if (!pos) continue;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i);
      if (s.m) v.applyMatrix4(s.m);
      out[o++] = v.x;
      out[o++] = v.y;
      out[o++] = v.z;
    }
  }
  return out;
}

function pointsBounds(points: Float32Array): THREE.Box3 {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (let i = 0; i + 2 < points.length; i += 3)
    box.expandByPoint(v.set(points[i], points[i + 1], points[i + 2]));
  return box;
}

/** Every GLB file a character manifest lists (body, head, their LOD files, first-person arms, weapons). */
export function characterUrls(asset: CharacterAsset): string[] {
  return [
    asset.body?.url,
    asset.head?.url,
    asset.fpArms?.url,
    asset.body?.lods?.url,
    asset.head?.lods?.url,
    ...asset.weapons.map((w) => w.url),
  ].filter((u): u is string => !!u);
}

/** `file` (unit 92) is called as each GLB file finishes (`what`: body, head, arms, body LODs, weapon 2…). */
export async function loadCharacter(
  asset: CharacterAsset,
  manifestUrl: string,
  file?: (what: string, error?: string) => void,
): Promise<LoadedCharacter> {
  const part = (url: string | undefined, what: string) =>
    loadPart(url, manifestUrl, `${asset.heroName} ${what}`, file && ((e) => file(what, e)));
  const [body, head, fpArms, bodyLods, headLods, ...weapons] = await Promise.all([
    part(asset.body?.url, 'body'),
    part(asset.head?.url, 'head'),
    part(asset.fpArms?.url, 'arms'),
    part(asset.body?.lods?.url, 'body LODs'),
    part(asset.head?.lods?.url, 'head LODs'),
    ...asset.weapons.map((w) => part(w.url, `weapon ${w.slot}`)),
  ]);
  // a part's LODs: copies of its source lists (the cached GLTF part may be shared by other loads)
  const withLods = (p: LoadedPart | undefined, lods: LoadedPart | undefined): LoadedPart | undefined =>
    p && lods?.skinned.some((s) => s.lod) ? { ...p, lods } : p;
  const loadedWeapons: LoadedWeapon[] = [];
  asset.weapons.forEach((w, i) => {
    const part = weapons[i];
    if (!part) return;
    const points = partPoints(part);
    const f = weaponFrame(pointsBounds(points));
    for (let k = 0; k < points.length; k++) points[k] += f.offset[k % 3];
    loadedWeapons.push({ slot: w.slot, itemUid: w.itemUid, part, ...f, ...weaponSight(points) });
  });
  const character: LoadedCharacter = {
    heroName: asset.heroName,
    asset,
    // the manifest skeleton also skins fparms.glb / head.glb, so it is used even without a body GLB
    // (resolveSkeleton falls back to the default pivots when it is missing or not sane)
    skeleton: resolveSkeleton(asset.skeleton?.bones, asset.heights?.eye),
    body: withLods(body, bodyLods),
    head: withLods(head, headLods),
    fpArms,
    weapons: loadedWeapons,
  };
  holdGlbs(
    character,
    characterUrls(asset).map((u) => resolveUrl(u, manifestUrl)),
  );
  return character;
}

/** Unit 92: what `loadRoundCharacters` reports while it loads (the readiness tracker, ./readiness.ts). */
export interface CharacterLoadReport {
  /** `assets:ensureCharacters` answered with `refs`, or failed with `error`. */
  ensured(refs: Record<string, CharacterRef | null> | undefined, error?: string): void;
  /** A hero's manifest arrived, listing `files` GLB files. */
  manifest(hero: string, files: number, name?: string): void;
  /** One GLB file of a hero finished (`error`: it failed to load). */
  file(hero: string, what: string, error?: string): void;
  /** A hero with a ref could not be loaded at all (manifest missing or unreadable). */
  failed(hero: string, reason: string): void;
}

/**
 * Same chain as the `useCharacters` data hook (engine systems cannot use hooks): ensure, fetch manifests,
 * then load every GLB part. Resolves to the characters that loaded (possibly none).
 */
export async function loadRoundCharacters(
  heroes: string[],
  report?: CharacterLoadReport,
): Promise<Map<string, LoadedCharacter>> {
  const out = new Map<string, LoadedCharacter>();
  if (!heroes.length) return out;
  let refs: Record<string, CharacterRef | null>;
  try {
    refs = await invoke('assets:ensureCharacters', heroes, assetBuildOptions());
  } catch (e) {
    const msg = ipcErrorMessage(e instanceof Error ? e.message : String(e));
    console.warn('[characters] ensureCharacters failed', msg);
    recordFallback('characters', 'operator models', 'stand-in mannequins', msg); // unit 124
    report?.ensured(undefined, msg);
    return out;
  }
  report?.ensured(refs ?? {});
  await Promise.all(
    Object.entries(refs ?? {}).map(async ([hero, ref]) => {
      if (!ref) {
        recordFallback(
          'characters',
          `operator ${hero}`,
          'stand-in mannequin',
          'its model could not be extracted',
        );
        return;
      }
      try {
        const res = await fetch(ref.manifestUrl);
        if (!res.ok) throw new Error(`manifest ${res.status}`);
        const asset = (await res.json()) as CharacterAsset;
        if (asset?.format !== 'r6-character') throw new Error('not an r6-character manifest');
        report?.manifest(hero, characterUrls(asset).length, asset.name);
        out.set(
          hero,
          await loadCharacter(asset, ref.manifestUrl, report && ((what, e) => report.file(hero, what, e))),
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[characters] ${hero} unavailable`, msg);
        recordFallback('characters', `operator ${hero}`, 'stand-in mannequin', msg); // unit 124
        report?.failed(hero, msg);
      }
    }),
  );
  return out;
}
