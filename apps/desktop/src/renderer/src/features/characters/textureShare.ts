/**
 * Memory unit: character / weapon textures shared across GLBs.
 *
 * Every operator's GLBs embed their own copy of the images they use: the same weapon albedo sits in each
 * operator that carries the weapon, and skins of one operator repeat most of their maps (the extracted
 * cache of 16 characters holds 971 embedded images, 491 distinct). The plugin keys each embedded image by
 * the SHA-1 of its bytes plus its sampler and hands every GLB the one texture loaded first, reference
 * counted per GLB so the last release disposes it.
 *
 * Optionally (`memoryFlags.releaseCharacterImages`) the decoded image (an ImageBitmap, 4 bytes per texel
 * of renderer RAM) is closed once three has uploaded it: nothing reads it back, and every user of a
 * shared texture shares its three `Source`, so it is uploaded once.
 */
import * as THREE from 'three';
import type { GLTFLoaderPlugin, GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { gadgetLoaderHooks } from '../../data/gadgets';
import { releaseAfterUpload } from '../engine/map/textures';
import { memoryFlags, memoryRuntime } from '../engine/memoryFlags';
import { tagTexture } from '../engine/memoryStats';
import { encodeImage } from './bcPool';

export const SHARE_PLUGIN = 'R6_shared_textures';

interface Entry {
  promise: Promise<THREE.Texture | null>;
  refs: number;
}

const shared = new Map<string, Entry>();

/** Distinct shared textures alive (tests / `engine.memory`). */
export function sharedTextureCount(): number {
  return shared.size;
}

function hex(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

/** Content key of an embedded image: SHA-1 of its bytes (byte length + FNV-1a where SubtleCrypto is missing). */
export async function imageKey(bytes: ArrayBuffer, sampler: unknown): Promise<string> {
  const s = JSON.stringify(sampler ?? null);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) return `${hex(await subtle.digest('SHA-1', bytes))}:${bytes.byteLength}:${s}`;
  const b = new Uint8Array(bytes);
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193);
  return `fnv${(h >>> 0).toString(16)}:${bytes.byteLength}:${s}`;
}

/** Close the decoded image after three uploaded it (keeps width / height for code that reads them). */
export function releaseImageAfterUpload(tex: THREE.Texture): void {
  if (tex.userData.r6ReleaseHooked) return;
  tex.userData.r6ReleaseHooked = true;
  const prev = tex.onUpdate;
  tex.onUpdate = (t: THREE.Texture) => {
    prev?.call(tex, t);
    tex.onUpdate = prev ?? (null as never);
    const img = tex.image as { width?: number; height?: number; close?: () => void } | null;
    if (!img || typeof img.close !== 'function') return;
    const { width = 0, height = 0 } = img;
    img.close();
    // three reads image.width/height for cache keys / sizes; data is gone (a re-upload would draw nothing)
    tex.source.data = { width, height, data: null };
    // a disposed texture must not be uploaded again from the empty image: version 0 makes three bind its
    // empty texture for any material still holding it (see map/textures.ts releaseAfterUpload)
    tex.addEventListener('dispose', () => {
      tex.version = 0;
    });
  };
}

type GltfSampler = { magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number };

interface GltfJson {
  textures: { source?: number; sampler?: number; name?: string }[];
  images: { bufferView?: number; uri?: string; mimeType?: string; name?: string }[];
  samplers?: GltfSampler[];
  materials?: { pbrMetallicRoughness?: { baseColorTexture?: { index: number } } }[];
}

type MapKind = 'albedo' | 'data';
const DATA_SLOTS = new Set(['normalTexture', 'metallicRoughnessTexture', 'occlusionTexture']);

/**
 * Compressible texture indices of a GLB: `albedo` when used as a base colour only, `data` when used only
 * as normal / metallic-roughness / occlusion maps. Anything else (emissive, eye matcaps, mixed use) stays.
 */
function mapKinds(json: GltfJson): Map<number, MapKind> {
  const slots = new Map<number, Set<string>>();
  const walk = (o: unknown) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const idx = (v as { index?: unknown } | null)?.index;
      if (k.endsWith('Texture') && typeof idx === 'number') {
        const set = slots.get(idx) ?? new Set<string>();
        slots.set(idx, set);
        set.add(k);
      } else if (typeof v === 'object') walk(v);
    }
  };
  for (const m of json.materials ?? []) walk(m);
  const out = new Map<number, MapKind>();
  for (const [i, set] of slots) {
    if (set.size === 1 && set.has('baseColorTexture')) out.set(i, 'albedo');
    else if ([...set].every((k) => DATA_SLOTS.has(k))) out.set(i, 'data');
  }
  return out;
}

/** PNG colour type 2 / 0 (no alpha channel) or JPEG: an opaque image. */
function opaqueImage(bytes: ArrayBuffer): boolean {
  const b = new Uint8Array(bytes, 0, Math.min(32, bytes.byteLength));
  if (b[0] === 0xff && b[1] === 0xd8) return true;
  return b[0] === 0x89 && b[1] === 0x50 && (b[25] === 2 || b[25] === 0);
}

const WRAP: Record<number, THREE.Wrapping> = {
  33071: THREE.ClampToEdgeWrapping,
  33648: THREE.MirroredRepeatWrapping,
  10497: THREE.RepeatWrapping,
};

/** A BC1 / BC3 texture of an opaque map, or null (no workers, encode failure). */
async function compressedMap(
  bytes: ArrayBuffer,
  mime: string,
  sampler: GltfSampler | undefined,
  name: string,
  maxEdge: number,
  srgb: boolean,
): Promise<THREE.Texture | null> {
  const enc = await encodeImage(bytes, mime, { srgb, maxEdge });
  if (!enc) return null;
  const l0 = enc.levels[0];
  const tex = new THREE.CompressedTexture(
    enc.levels as never,
    l0.width,
    l0.height,
    enc.format === 'bc3' ? THREE.RGBA_S3TC_DXT5_Format : THREE.RGB_S3TC_DXT1_Format,
  );
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.name = name;
  tex.wrapS = WRAP[sampler?.wrapS ?? 10497] ?? THREE.RepeatWrapping;
  tex.wrapT = WRAP[sampler?.wrapT ?? 10497] ?? THREE.RepeatWrapping;
  tex.magFilter = sampler?.magFilter === 9728 ? THREE.NearestFilter : THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.userData.r6Bc = enc.format;
  tex.needsUpdate = true;
  if (memoryFlags.releaseCharacterImages) releaseAfterUpload(tex);
  return tex;
}

let uniq = 0;

/**
 * The GLTFLoader plugin (register once per loader: `loader.register((p) => sharedTexturesPlugin(p))`).
 * `maxEdge` is the quality preset's longest texture edge (0 = all), applied to compressed albedos (the
 * others are capped after load).
 */
export function sharedTexturesPlugin(
  parser: GLTFParser,
  category = 'characters',
  maxEdge: () => number = () => 0,
): GLTFLoaderPlugin & { keys: string[] } {
  const keys: string[] = [];
  let kinds: Map<number, MapKind> | null = null;
  return {
    name: SHARE_PLUGIN,
    keys,
    loadTexture(textureIndex: number) {
      const share = memoryFlags.shareCharacterTextures;
      const compressOn = memoryFlags.compressCharacterTextures && memoryRuntime.s3tcSrgb;
      if (!share && !compressOn) return null;
      const json = parser.json as GltfJson;
      const def = json.textures[textureIndex];
      const src = def?.source;
      const img = src !== undefined ? json.images[src] : undefined;
      if (src === undefined || img?.bufferView === undefined) return null;
      kinds ??= mapKinds(json);
      const kind = kinds.get(textureIndex);
      const sampler = def.sampler !== undefined ? json.samplers?.[def.sampler] : undefined;
      return (parser.getDependency('bufferView', img.bufferView) as Promise<ArrayBuffer>).then(
        async (bytes) => {
          const compress =
            compressOn &&
            (kind === 'albedo' || (kind === 'data' && memoryFlags.compressCharacterDataMaps)) &&
            opaqueImage(bytes);
          const cap = compress ? maxEdge() : 0;
          let key = await imageKey(bytes, sampler ?? null);
          if (compress) key += `|bc|${cap}`;
          if (!share) key += `#${++uniq}`;
          let e = shared.get(key);
          if (!e) {
            const plain = () =>
              parser.loadTextureImage(
                textureIndex,
                src,
                parser.textureLoader,
              ) as Promise<THREE.Texture | null>;
            const promise = (
              compress
                ? compressedMap(
                    bytes,
                    img.mimeType ?? 'image/png',
                    sampler,
                    def.name || img.name || '',
                    cap,
                    kind === 'albedo',
                  ).then((t) => t ?? plain())
                : plain()
            ).then((t) => {
              if (t) {
                t.userData.r6Shared = true;
                tagTexture(t, category);
                if (memoryFlags.releaseCharacterImages && !t.userData.r6Bc) releaseImageAfterUpload(t);
              }
              return t;
            });
            e = { promise, refs: 0 };
            shared.set(key, e);
            promise.catch(() => shared.delete(key));
          }
          e.refs++;
          keys.push(key);
          return e.promise as Promise<THREE.Texture>;
        },
      );
    },
  };
}

/** Tag a loaded GLB's own (not shared) textures and release their decoded images after upload. */
export function prepareGltfTextures(root: THREE.Object3D, category: string): void {
  const seen = new Set<THREE.Texture>();
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    for (const mat of Array.isArray(m) ? m : m ? [m] : [])
      for (const v of Object.values(mat))
        if ((v as THREE.Texture | null)?.isTexture) seen.add(v as THREE.Texture);
  });
  for (const t of seen) {
    if (t.userData.memCategory) continue;
    tagTexture(t, category);
    if (memoryFlags.releaseCharacterImages) releaseImageAfterUpload(t);
  }
}

// gadget GLBs (data/gadgets.ts) load through their own loader: same sharing and release
gadgetLoaderHooks.setup = (loader) => loader.register((p) => sharedTexturesPlugin(p, 'gadgets'));
gadgetLoaderHooks.loaded = (gltf) => prepareGltfTextures(gltf.scene, 'gadgets');

/** Drop one GLB's references (its plugin's keys); textures no GLB uses any more are disposed. */
export function releaseSharedTextures(keys: readonly string[]): number {
  let disposed = 0;
  for (const k of keys) {
    const e = shared.get(k);
    if (!e) continue;
    if (--e.refs > 0) continue;
    shared.delete(k);
    disposed++;
    e.promise.then(
      (t) => t?.dispose(),
      () => undefined,
    );
  }
  return disposed;
}

/** Dispose every shared texture (engine teardown). */
export function clearSharedTextures(): void {
  for (const e of shared.values())
    e.promise.then(
      (t) => t?.dispose(),
      () => undefined,
    );
  shared.clear();
}
