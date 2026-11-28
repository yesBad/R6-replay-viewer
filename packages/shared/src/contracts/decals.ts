/**
 * Decal library (phase 4, unit 41; additive contract). Replay decals (`RoundData.misc` kinds `impact`,
 * `blood`, `decal` from channel `6F97875F`) name a **decal definition** by a u64 forge uid: the replay
 * entry's `k` is its high dword and `type` its low dword (`uid = k << 32 | type`). A definition (forge
 * kind `65F6B5B2`, 70 B) points at a decal Material (shader class 5) and gives the base size, the atlas
 * grid and a few shading flags. The library holds every definition the build found, their materials and
 * the textures (same payload format as MapScene textures), extracted once per install into the asset
 * cache:
 *
 *   decals/library.json        DecalLibrary (written last)
 *   decals/textures/<id>.bin   MapTexture payloads (BCn / rgba8, mips back to back)
 *
 * Everything is in the replay frame (metres). Ids are decimal-string u64.
 */
import { cacheUrl } from './assets';
import type { U64 } from './common';
import type { MapTexture } from './mapscene';

/** Cache-relative directory of the decal library. */
export const DECAL_LIBRARY_DIR = 'decals';

/** r6asset URL of a decal library file (default: the library manifest). */
export function decalLibraryUrl(file = 'library.json'): string {
  return cacheUrl(`${DECAL_LIBRARY_DIR}/${file}`);
}

/** Decal definition uid (decimal U64) of a replay decal entry (`MiscObject.data.k` / `.type`). */
export function decalDefUid(k: number, typeHex: string): U64 | undefined {
  if (!Number.isInteger(k) || k < 0 || k > 0xffffffff || !/^[0-9a-f]{1,8}$/i.test(typeHex)) return undefined;
  return ((BigInt(k) << 32n) | BigInt(`0x${typeHex}`)).toString();
}

/** One decal definition (forge kind 65F6B5B2). */
export interface DecalDefInfo {
  uid: U64;
  /** Index into `DecalLibrary.materials`; absent when the material did not resolve. */
  material?: number;
  /** Base edge length in metres (def +16): 0.06 for bullet holes, 1.0 blood, 2.0 blood trail. */
  size: number;
  /** Def +20 (0.15 blood, 0.001 trail, else 0); meaning unverified (size jitter?). */
  jitter: number;
  /** Def +24: projection depth in metres (0.1 bullet holes, 1.0 others). */
  depth: number;
  /** Atlas grid of the textures: [columns along u, rows along v] of variants (2×2, 4×1, 8×1, 1×1). */
  atlas: [number, number];
  /**
   * Def +49: the textures are greyscale and the game's shader tints them (blood, blood trail, blood pool).
   * The tint colour itself is not in the definition or the material.
   */
  tinted: boolean;
  /** Def +36 flag with +37 / +41 / +45 (seconds): timed decal (fade in, hold, fade out). */
  fade?: { in: number; hold: number; out: number };
  /** Def +12 (u32, 0 except 4 on the timed decal). */
  flags: number;
}

/** A decal material (forge Material, shader class 5). */
export interface DecalMaterialInfo {
  id: number;
  uid: U64;
  /** Texture ids (index into `DecalLibrary.textures`). */
  albedo?: number;
  normal?: number;
  spec?: number;
  /** Role-3 texture: the colour/opacity mask of decals that have no albedo. */
  mask?: number;
  /** Base colour (linear RGBA). */
  color: [number, number, number, number];
  alphaMode: 'opaque' | 'mask' | 'blend';
  alphaCutoff?: number;
  shaderClass?: number;
  hint?: string;
}

export interface DecalLibraryStats {
  defs: number;
  /** Definitions whose material resolved with at least one texture. */
  textured: number;
  materials: number;
  textures: number;
  textureBytes: number;
  unresolvedMaterials: number;
  unresolvedTextures: number;
  ms: number;
}

export interface DecalLibrary {
  format: 'r6-decals';
  /** Builder version (`DECAL_LIBRARY_VERSION`); a reader treats another value as stale. */
  version: number;
  builtAt: string;
  gameBuild?: string;
  textureTier: number;
  /** Install fingerprint the library was built from (asset service). */
  fingerprint?: string;
  /** Mock libraries are procedural (R6_MOCK). */
  mock?: boolean;
  defs: DecalDefInfo[];
  materials: DecalMaterialInfo[];
  /** Texture uris are relative to the `decals/` directory. */
  textures: MapTexture[];
  stats: DecalLibraryStats;
}
