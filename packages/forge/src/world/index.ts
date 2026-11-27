/**
 * Map world & placements (map3d.md). OWNER: unit 09.
 * World resource (0xB4F9751B, uid == replay worldid) → entities (0x3ADFCF6C, 4×4 matrix at +16) →
 * wrapper 0x7DFEB735 (mesh uid at +33, material uids) → MapPlacements. Includes breakable groups
 * (0xADBF7FFE) and the catalogue of map forges (package descriptor worldid).
 * SCAFFOLD STUB.
 */
import type { MapPlacements } from '../contracts';
import type { Forge } from '../core/forge';

export interface MapForgeInfo {
  worldId: string;
  packageName?: string;
  forges: string[];
}

/** Map forges by worldid from package descriptors (forge trailer). */
export function catalogueMapForges(forge: Forge): MapForgeInfo[] {
  const byWorld = new Map<string, MapForgeInfo>();
  for (const f of forge.index.forges) {
    if (!f.packageWorldId) continue;
    const m = byWorld.get(f.packageWorldId) ?? {
      worldId: f.packageWorldId,
      packageName: f.packageName,
      forges: [],
    };
    m.forges.push(f.name);
    byWorld.set(f.packageWorldId, m);
  }
  return [...byWorld.values()];
}

export async function readMapPlacements(_forge: Forge, worldId: string): Promise<MapPlacements> {
  return {
    worldId,
    worldUid: BigInt(worldId),
    forges: [],
    instances: [],
    bounds: { min: [0, 0, 0], max: [0, 0, 0] },
    stats: { entities: 0, placed: 0, unresolved: 0, breakableGroups: 0 },
  };
}
