/**
 * Gadget / device models (phase 4, unit 36): replay spawn resource uid (`DeviceTrack.assetUid`,
 * misc barricade `assetUid`) → the game's own model as a GLB + GadgetAsset manifest under
 * `<cacheDir>/gadgets/<assetUid>/`, and a readable `uid → name / category` table.
 */
import type { GadgetInfo } from '@r6/shared';
import type { Forge } from '../core/forge';
import { forgeWorldSource } from '../world/source';
import { type GadgetHints, gadgetInfo } from './names';
import { resolveGadget } from './resolve';

export {
  type BuildGadgetOptions,
  buildGadget,
  buildGadgets,
  detectSpins,
  GADGET_BUILD_VERSION,
  type GadgetBuildInfo,
  gadgetKey,
} from './build';
export { CATEGORY_NAMES, type GadgetHints, gadgetInfo, UID_NAMES, UNIQUE_NAMES } from './names';
export { GKIND } from './records';
export {
  appearancePrefabs,
  type GadgetPart,
  pickWorld,
  type ResolvedGadget,
  type ResolvedPrefab,
  resolveGadget,
  resolvePrefab,
  worldParts,
} from './resolve';

/** Name / category of a spawn resource uid without building it (HUD, sound cues). */
export function lookupGadgetInfo(forge: Forge, assetUid: string, hints?: GadgetHints): GadgetInfo {
  const key = assetUid.trim();
  const ok = /^\d{1,20}$/.test(key) && key !== '0';
  const g = ok
    ? resolveGadget(forgeWorldSource(forge), BigInt(key))
    : { assetUid: 0n, prefabs: [], skins: 0 };
  return gadgetInfo(g, key, hints);
}
