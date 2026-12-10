/**
 * Map world & placements (map3d.md). OWNER: unit 09.
 * World resource (0xB4F9751B, uid == replay worldid) → layers (0xFAEB9AB4) → entities (0x3ADFCF6C) and
 * group entities (0x745FDD6D) → wrappers 0x7DFEB735 (mesh uid at +21, material uids at +33), visual
 * lists 0x49191185, breakable groups 0xADBF7FFE (pre-fractured pieces) and scatter lists → MapPlacements,
 * with the entities' material swaps (0x73F86CAC) applied per instance.
 * Prefab resources are shared between map forges; uids resolve through the global index.
 * See docs/units/09-map-world.md for layouts and validation numbers.
 */
import type { MapPlacements } from '../contracts';
import type { Forge } from '../core/forge';
import { buildPlacements, type ReadPlacementsOptions } from './placements';
import { forgeWorldSource } from './source';

export {
  type BreakableGroupEvidence,
  type BreakableSurfaceInfo,
  GROUP_CLASS,
  groupComponents,
  KIND_SURFACE_TYPE,
  parseBreakableGroup,
  parseGroupSurfaces,
} from './breakables';
export {
  entityLayers,
  LAYER_RECORD,
  layerActivators,
  layerSources,
  referencedTags,
  TAG_KIND,
  type WorldLayerRef,
  worldLayerRefs,
} from './layers';
export {
  ensureWorldIndexed,
  parseWorldMissing,
  type WorldMissingDetail,
  type WorldMissingReason,
  WorldNotFoundError,
  worldPackageForges,
} from './missing';
export {
  type BreakableInfo,
  buildPlacements,
  type CollectedEntities,
  collectEntities,
  MAP_PLACEMENTS_VERSION,
  type MapPlacementDetail,
  type ReadPlacementsOptions,
  readWorld,
} from './placements';
export {
  forgeWorldSource,
  memoryWorldSource,
  readExact,
  type WorldResource,
  type WorldSource,
} from './source';

export interface MapForgeInfo {
  worldId: string;
  packageName?: string;
  forges: string[];
  /** Lower-case code name from the package (`PVP04_ClubHouse_MOD` → `clubhouse`, Villa → `italy`). */
  codeName?: string;
  /** PvP map package (`PVPnn_…`). */
  pvp?: boolean;
  /** Total bytes of the package forges. */
  bytes?: number;
}

/** `PVP04_ClubHouse_MOD` → `clubhouse`; `PVP22_Morocco_V2_MOD` → `morocco`; `R6_MenuWorld_playgo` → `menuworld`. */
export function mapCodeName(packageName: string | undefined): string | undefined {
  if (!packageName) return undefined;
  const parts = packageName.split('_').filter(Boolean);
  const keep = parts.filter(
    (p, i) => !(i === 0 && /^(pvp|tdm|onb|r6)\d*$/i.test(p)) && !/^(mod|playgo|v\d+)$/i.test(p),
  );
  return keep.join('_').toLowerCase() || undefined;
}

/** Map forges by worldid from package descriptors (forge trailer), sorted by package name. */
export function catalogueMapForges(forge: Forge): MapForgeInfo[] {
  const byWorld = new Map<string, MapForgeInfo>();
  for (const f of forge.index.forges) {
    if (!f.packageWorldId) continue;
    const m = byWorld.get(f.packageWorldId) ?? { worldId: f.packageWorldId, forges: [], bytes: 0 };
    m.packageName ??= f.packageName;
    m.forges.push(f.name);
    m.bytes = (m.bytes ?? 0) + f.size;
    byWorld.set(f.packageWorldId, m);
  }
  // derived after grouping: the first forge of a world may carry no package name
  for (const m of byWorld.values()) {
    m.codeName = mapCodeName(m.packageName);
    m.pvp = /^pvp\d+/i.test(m.packageName ?? '');
  }
  return [...byWorld.values()].sort((a, b) =>
    (a.packageName ?? a.worldId).localeCompare(b.packageName ?? b.worldId),
  );
}

/**
 * All placements of a map world. `worldId` is the replay worldid (decimal string). Throws when the
 * World resource is not in the index. `opts` (optional) can add breakable fragments or drop scatter
 * instances. Fold `MAP_PLACEMENTS_VERSION` and `forges` into any cache key built from the result.
 */
export async function readMapPlacements(
  forge: Forge,
  worldId: string,
  opts: ReadPlacementsOptions = {},
): Promise<MapPlacements> {
  const info = catalogueMapForges(forge).find((m) => m.worldId === worldId);
  return buildPlacements(forgeWorldSource(forge), worldId, {
    ...opts,
    packageName: opts.packageName ?? info?.packageName,
  });
}

/** Instances a renderer should draw: everything except breakable fragments (when requested). */
export function visiblePlacements(p: MapPlacements): MapPlacements['instances'] {
  return p.instances.filter((i) => !i.fragment);
}
