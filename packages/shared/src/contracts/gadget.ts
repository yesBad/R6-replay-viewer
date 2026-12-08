/**
 * Gadget / device models (phase 4, unit 36). Additive contract.
 *
 * Every replicated device (`DeviceTrack.assetUid`) and map barricade (`MiscObject.assetUid`, kind
 * `barricade`) names a spawn resource uid. @r6/forge `buildGadget` resolves it to the game's own model
 * and writes `<cacheDir>/gadgets/<assetUid>/manifest.json` (GadgetAsset) + `model.glb`.
 *
 * The GLB is authored in the GAME MODEL FRAME (metres, Z up, +Y forward), pivot = the prefab root, which
 * is the entity root the replay positions. Draw it under the device's replay pose as is.
 */
import { type AssetBuildOptions, cacheUrl, type JobState } from './assets';
import type { U64, Vec3 } from './common';
import type { Box3 } from './mapscene';

export type GadgetCategory =
  | 'drone'
  | 'camera'
  | 'blackEye'
  | 'barricade'
  | 'reinforcement'
  | 'shield'
  | 'defuser'
  | 'trap'
  | 'grenade'
  | 'charge'
  | 'projectile'
  | 'device'
  | 'unknown';

/** Readable identity of a spawn resource uid (the `uid → name/kind` table; HUD and sound cues use it). */
export interface GadgetInfo {
  assetUid: U64;
  /** Display name, e.g. "Drone", "Barricade", "Exothermic Charge", "Frag Grenade". */
  name: string;
  category: GadgetCategory;
  /** Operator the item belongs to (`OperatorInfo.key`), for operator gadget items. */
  operatorKey?: string;
  /** Loadout role of the item: the operator's unique gadget, a secondary gadget, the drone slot … */
  role?: 'unique' | 'secondary' | 'drone' | 'general';
  /** Item record kind (hex), e.g. "963a496d". */
  itemKind?: string;
  /** Shared category record uid (0x04868BFE) — the same for every operator's copy of a general gadget. */
  categoryUid?: U64;
  /**
   * How the name was found: `table` = curated table keyed by uid / category / operator, `kind` = only the
   * replay device kind and the item kind are known (generic name).
   */
  source: 'table' | 'kind';
}

/** A node of the model that spins (drone wheels): rotate about `axis` (node-local, unit) by distance / radius. */
export interface GadgetSpin {
  /** glTF node name. */
  node: string;
  axis: Vec3;
  /** Wheel radius in metres (rolling distance / radius = angle). */
  radius: number;
}

export interface GadgetAsset {
  format: 'r6-gadget';
  version: 1;
  assetUid: U64;
  info: GadgetInfo;
  /** The world (deployed / thrown) model, when resolved. */
  model?: {
    url: string; // r6asset URL of model.glb
    triangles: number;
    /** The GLB has a skin (bones in their bind pose); `spin` lists wheel nodes. */
    skinned: boolean;
    /** Model-frame bounds. */
    bounds: Box3;
    /** Where the geometry came from: the intact visual, or the pre-fractured pieces (reinforcements). */
    from: 'parts' | 'pieces';
    spin?: GadgetSpin[];
  };
  /** Why no model was produced (unresolved chain, decode failure). */
  error?: string;
  builtAt: string;
}

export interface GadgetRef {
  assetUid: U64;
  manifestUrl: string;
}

/** URL of a gadget model file (`gadgets/<assetUid>/<file>` in the asset cache). */
export function gadgetUrl(assetUid: U64, file = 'manifest.json'): string {
  return cacheUrl(`gadgets/${assetUid}/${file}`);
}

declare module './ipc' {
  interface IpcInvokeMap {
    /** Resolves when gadget models for the given spawn resource uids are available (null = none). */
    'assets:ensureGadgets': { args: [U64[], AssetBuildOptions?]; result: Record<U64, GadgetRef | null> };
  }
}

declare module './assets' {
  interface AssetStatus {
    /** Gadget model builds per spawn resource uid. */
    gadgets?: Record<U64, JobState>;
  }
}
