/**
 * Character asset loading: `assets:ensureCharacters` (unit 19) → CharacterAsset manifests → GLB parts
 * (body.glb, head.glb, fparms.glb, weapon_<slot>.glb; unit 13) via GLTFLoader. GLBs are in the game model
 * frame (Z up, +Y forward); joints are matched to manifest bones by name/hash, never by index.
 * Failures degrade silently (console.warn) to the procedural proxies.
 */
import type { CharacterAsset, CharacterRef, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { type GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { invoke } from '../../bridge';
import { type RigSkeleton, resolveSkeleton } from './skeleton';

export interface SkinnedSource {
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  jointNames: string[];
  /** glTF inverse bind matrices (model frame). */
  boneInverses: THREE.Matrix4[];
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
}

export interface LoadedWeapon {
  slot: number;
  itemUid: string;
  part: LoadedPart;
  /** Translation applied so the grip sits at the weapon-frame origin. */
  offset: Vec3;
  muzzle: Vec3;
  sightHeight: number;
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

function loadGltf(url: string): Promise<GLTF> {
  let p = gltfCache.get(url);
  if (!p) {
    loader ??= new GLTFLoader();
    p = loader.loadAsync(url);
    gltfCache.set(url, p);
    p.catch(() => gltfCache.delete(url));
  }
  return p;
}

export function clearGltfCache(): void {
  for (const p of gltfCache.values()) {
    p.then(
      (g) =>
        g.scene.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose();
        }),
      () => undefined,
    );
  }
  gltfCache.clear();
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
        boneInverses: sm.skeleton.boneInverses.map((m) => m.clone()),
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

async function loadPart(
  url: string | undefined,
  base: string,
  what: string,
): Promise<LoadedPart | undefined> {
  if (!url) return undefined;
  try {
    const g = await loadGltf(resolveUrl(url, base));
    const part = extractPart(g.scene);
    return part.skinned.length || part.rigid.length ? part : undefined;
  } catch (e) {
    console.warn(`[characters] ${what} failed to load`, e instanceof Error ? e.message : e);
    return undefined;
  }
}

/** Grip origin / muzzle / sight line of a weapon GLB, from its bounds (origin assumed at the grip). */
export function weaponFrame(box: THREE.Box3): { offset: Vec3; muzzle: Vec3; sightHeight: number } {
  if (box.isEmpty()) return { offset: [0, 0, 0], muzzle: [0, 0.6, 0.05], sightHeight: 0.1 };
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
    sightHeight: Math.max(0.03, box.max.z + offset[2] - 0.012),
  };
}

function partBounds(part: LoadedPart): THREE.Box3 {
  const box = new THREE.Box3();
  for (const r of part.rigid) {
    r.geometry.computeBoundingBox();
    if (r.geometry.boundingBox) box.union(r.geometry.boundingBox.clone().applyMatrix4(r.matrix));
  }
  for (const s of part.skinned) {
    s.geometry.computeBoundingBox();
    if (s.geometry.boundingBox) box.union(s.geometry.boundingBox);
  }
  return box;
}

export async function loadCharacter(asset: CharacterAsset, manifestUrl: string): Promise<LoadedCharacter> {
  const [body, head, fpArms, ...weapons] = await Promise.all([
    loadPart(asset.body?.url, manifestUrl, `${asset.heroName} body`),
    loadPart(asset.head?.url, manifestUrl, `${asset.heroName} head`),
    loadPart(asset.fpArms?.url, manifestUrl, `${asset.heroName} fpArms`),
    ...asset.weapons.map((w) => loadPart(w.url, manifestUrl, `${asset.heroName} weapon ${w.slot}`)),
  ]);
  const loadedWeapons: LoadedWeapon[] = [];
  asset.weapons.forEach((w, i) => {
    const part = weapons[i];
    if (!part) return;
    const f = weaponFrame(partBounds(part));
    loadedWeapons.push({ slot: w.slot, itemUid: w.itemUid, part, ...f });
  });
  return {
    heroName: asset.heroName,
    asset,
    // the manifest skeleton also skins fparms.glb / head.glb, so it is used even without a body GLB
    // (resolveSkeleton falls back to the default pivots when it is missing or not sane)
    skeleton: resolveSkeleton(asset.skeleton?.bones, asset.heights?.eye),
    body,
    head,
    fpArms,
    weapons: loadedWeapons,
  };
}

/**
 * Same chain as the `useCharacters` data hook (engine systems cannot use hooks): ensure, fetch manifests,
 * then load every GLB part. Resolves to the characters that loaded (possibly none).
 */
export async function loadRoundCharacters(heroes: string[]): Promise<Map<string, LoadedCharacter>> {
  const out = new Map<string, LoadedCharacter>();
  if (!heroes.length) return out;
  let refs: Record<string, CharacterRef | null>;
  try {
    refs = await invoke('assets:ensureCharacters', heroes);
  } catch (e) {
    console.warn('[characters] ensureCharacters failed', e instanceof Error ? e.message : e);
    return out;
  }
  await Promise.all(
    Object.entries(refs ?? {}).map(async ([hero, ref]) => {
      if (!ref) return;
      try {
        const res = await fetch(ref.manifestUrl);
        if (!res.ok) throw new Error(`manifest ${res.status}`);
        const asset = (await res.json()) as CharacterAsset;
        if (asset?.format !== 'r6-character') throw new Error('not an r6-character manifest');
        out.set(hero, await loadCharacter(asset, ref.manifestUrl));
      } catch (e) {
        console.warn(`[characters] ${hero} unavailable`, e instanceof Error ? e.message : e);
      }
    }),
  );
  return out;
}
