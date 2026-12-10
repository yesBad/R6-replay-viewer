/**
 * Gadget / device models (phase 4, unit 36): `assets:ensureGadgets` (asset service) → GadgetAsset
 * manifests → `model.glb` via GLTFLoader. GLBs are in the game model frame (Z up, +Y forward), pivot =
 * the entity root the replay positions, so a clone goes under the device's replay pose as is.
 *
 * Module-level caches (per spawn resource uid) are shared by the device renderer and the HUD; failures
 * resolve to null (callers keep their proxy shapes). `useGadgets` is the React hook form (names for the
 * HUD / kill feed); engine systems call `loadGadgets` / `gadgetModel` directly.
 */
import type { GadgetAsset, GadgetInfo, GadgetRef, U64 } from '@r6/shared';
import * as THREE from 'three';
import { type GLTF, GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { invoke } from '../bridge';
import { assetBuildOptions, buildTag } from './assetBuild';
import { type AsyncState, useAsync } from './index';

/** A loaded gadget model: the manifest and a template scene to clone per device. */
export interface GadgetModel {
  asset: GadgetAsset & { model: NonNullable<GadgetAsset['model']> };
  template: THREE.Object3D;
}

const manifests = new Map<string, Promise<GadgetAsset | null>>();
const models = new Map<string, Promise<GadgetModel | null>>();
const ready = new Map<string, GadgetModel | null>();
const infos = new Map<string, GadgetInfo>();
let loader: GLTFLoader | null = null;

const isUid = (u: unknown): u is string => typeof u === 'string' && /^\d{1,20}$/.test(u) && /[1-9]/.test(u);
/** Canonical cache key of a spawn resource uid (no leading zeros). */
export const gadgetKey = (u: string): string => BigInt(u).toString();
/** Model / manifest cache key: the uid within the current game build (older-season builds have their own models). */
const cacheKey = (u: string): string => `${buildTag()}:${gadgetKey(u)}`;

/** Unit 124: why a uid has no model (the last error), for the fallback registry (devices.ts). */
const errors = new Map<string, string>();
export function gadgetError(assetUid: U64): string | undefined {
  return isUid(assetUid) ? errors.get(gadgetKey(assetUid)) : undefined;
}
const noteError = (uid: string, e: unknown) => {
  if (isUid(uid)) errors.set(gadgetKey(uid), e instanceof Error ? e.message : String(e));
};

async function fetchManifest(ref: GadgetRef | null | undefined): Promise<GadgetAsset | null> {
  if (!ref) return null;
  try {
    const res = await fetch(ref.manifestUrl);
    if (!res.ok) throw new Error(`manifest ${res.status}`);
    const a = (await res.json()) as GadgetAsset;
    if (a?.format !== 'r6-gadget') throw new Error('not an r6-gadget manifest');
    infos.set(gadgetKey(a.assetUid), a.info);
    return a;
  } catch (e) {
    console.warn(`[gadgets] ${ref.assetUid} manifest unavailable`, e instanceof Error ? e.message : e);
    noteError(ref.assetUid, e);
    return null;
  }
}

/**
 * Manifests for the given uids (one `assets:ensureGadgets` call for the ones not requested yet). Uid '0'
 * (map objects) and non-uids resolve to null.
 */
export async function loadGadgets(assetUids: readonly U64[]): Promise<Record<U64, GadgetAsset | null>> {
  const build = buildTag();
  const ck = (k: string): string => `${build}:${k}`;
  const keys = [...new Set(assetUids.filter(isUid).map(gadgetKey))];
  const todo = keys.filter((k) => !manifests.has(ck(k)));
  if (todo.length) {
    const refs = (async (): Promise<Record<string, GadgetRef | null>> => {
      try {
        return (await invoke('assets:ensureGadgets', todo, assetBuildOptions())) ?? {};
      } catch (e) {
        // older main process / mock bridge without the channel: no models, proxies stay
        console.warn('[gadgets] ensureGadgets failed', e instanceof Error ? e.message : e);
        for (const k of todo) noteError(k, e);
        return {};
      }
    })();
    for (const k of todo) {
      const p = refs.then((r) => {
        if (r[k] === null) noteError(k, 'no model could be built for this spawn resource');
        return fetchManifest(r[k]);
      });
      manifests.set(ck(k), p);
      // a missing manifest may become available later (extraction enabled, Oodle found): retry next round
      p.then((a) => {
        if (!a) manifests.delete(ck(k));
      });
    }
  }
  const out: Record<U64, GadgetAsset | null> = {};
  for (const u of assetUids) out[u] = isUid(u) ? await (manifests.get(ck(gadgetKey(u))) ?? null) : null;
  return out;
}

/**
 * Memory unit: set by the characters feature (textureShare.ts): shares embedded images with the character
 * GLBs and releases decoded images after upload. Kept as hooks so this data module imports no feature.
 */
export const gadgetLoaderHooks: {
  setup?: (loader: GLTFLoader) => void;
  loaded?: (gltf: GLTF) => void;
} = {};

/** Load (once) the model of a uid whose manifest is loaded or loading; null when it has none. */
export function gadgetModel(assetUid: U64): Promise<GadgetModel | null> {
  if (!isUid(assetUid)) return Promise.resolve(null);
  const k = gadgetKey(assetUid);
  const ck = cacheKey(assetUid);
  let p = models.get(ck);
  if (p) return p;
  p = (async () => {
    const asset = await (manifests.get(ck) ?? loadGadgets([k]).then((r) => r[k]));
    if (!asset?.model) return null;
    try {
      if (!loader) {
        loader = new GLTFLoader();
        gadgetLoaderHooks.setup?.(loader);
      }
      const gltf: GLTF = await loader.loadAsync(asset.model.url);
      gadgetLoaderHooks.loaded?.(gltf);
      const template = gltf.scene;
      template.name = `gadget-${k}`;
      template.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        m.castShadow = true;
        m.receiveShadow = true;
        // bones move (drone wheels); the bind-pose bounds are tiny anyway
        if ((m as THREE.SkinnedMesh).isSkinnedMesh) m.frustumCulled = false;
      });
      return { asset: asset as GadgetModel['asset'], template };
    } catch (e) {
      console.warn(`[gadgets] ${k} model unavailable`, e instanceof Error ? e.message : e);
      noteError(k, e);
      return null;
    }
  })();
  models.set(ck, p);
  p.then(
    (m) => {
      ready.set(ck, m);
      if (!m) models.delete(ck);
    },
    () => models.delete(ck),
  );
  return p;
}

/** The model if it finished loading (synchronous, for per-frame code); undefined while pending. */
export function readyGadgetModel(assetUid: U64): GadgetModel | null | undefined {
  return isUid(assetUid) ? ready.get(cacheKey(assetUid)) : null;
}

/** A per-device instance of a loaded model (skinned models get their own skeleton). Materials are shared. */
export function instantiateGadget(model: GadgetModel): THREE.Object3D {
  return model.asset.model.skinned ? cloneSkinned(model.template) : model.template.clone(true);
}

/** Name / category of a uid whose manifest has loaded (HUD, kill feed, sound cues). */
export function gadgetInfo(assetUid: U64): GadgetInfo | undefined {
  return isUid(assetUid) ? infos.get(gadgetKey(assetUid)) : undefined;
}

/** React hook: manifests (names, categories, model availability) for a list of spawn resource uids. */
export function useGadgets(assetUids: readonly U64[] | null): AsyncState<Record<U64, GadgetAsset | null>> {
  const keys = assetUids ? [...new Set(assetUids)].sort() : null;
  return useAsync(keys ? `gadgets:${keys.join(',')}` : null, () => loadGadgets(keys ?? []));
}

/** Drop loaded models (GPU resources are freed by the caller disposing its instances' shared materials). */
export function clearGadgetCache(): void {
  for (const m of ready.values()) {
    m?.template.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        for (const v of Object.values(mat)) if (v instanceof THREE.Texture) v.dispose();
        mat.dispose();
      }
    });
  }
  ready.clear();
  models.clear();
  manifests.clear();
}
