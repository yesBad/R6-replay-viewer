/**
 * Materials & textures: Material 0x505A2021 → TextureSelector records (28 B) → TextureMapSpec
 * 0x87CE3D94 (role) → TextureMap 0x07CA0C90 (5 tier uids) → compiled BCn surfaces in textures0..4.
 * OWNER: unit 11. Layouts: ./layout.ts; format codes: ./formats.ts; tier assembly: ./texture.ts.
 */
import type { MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { resolveMaterial } from './material';
import { forgeSource } from './source';
import { type ResolveTextureOptions, resolveTextureMap } from './texture';

export { dumpMaterialPngs, type MaterialDump } from './dump';
export {
  chainBytes,
  type FormatInfo,
  FormatReport,
  formatInfo,
  formatReport,
  levelBytes,
  TEXTURE_FORMATS,
} from './formats';
export * from './layout';
export {
  GLASS_OPACITY,
  type MaterialLayerDef,
  type MaterialTextureRef,
  type ResolveStats,
  resolveMaterial,
} from './material';
export { forgeSource, memorySource, type ResourceSource, type SourceResource } from './source';
export { collectMapMaterials, type MaterialSweep, sweepMaterials } from './sweep';
export { decodeTextureData, mipForSize, resolveTextureMap, surfaceLevels } from './texture';
export {
  isNeutralTint,
  KIND_TINT_RECORD,
  parseMaterialTints,
  type Rgba,
  srgbToLinear,
  TINT_NEUTRAL,
  type TintSet,
  tintFactor,
  tintKey,
} from './tints';

export async function readMaterial(forge: Forge, uid: bigint): Promise<MaterialDef | undefined> {
  return resolveMaterial(forgeSource(forge), uid);
}

/**
 * Resolve a TextureMap uid (or a compiled tier uid) to the best tier ≤ `tierCap` (0..4) and return the
 * raw payload + contiguous mips (largest first). Unknown format codes are recorded in `formatReport`.
 */
export async function readTextureMap(
  forge: Forge,
  uid: bigint,
  tierCap: number,
  opts?: ResolveTextureOptions,
): Promise<TextureData | undefined> {
  return resolveTextureMap(forgeSource(forge), uid, tierCap, opts);
}
