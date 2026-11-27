/**
 * Map table keyed by replay `worldid` (== map World resource uid). OWNER: unit 06.
 * Floors are PLACEHOLDERS (generic storey heights) until unit 06 derives them per map from position
 * clouds (`.fixtures/positions/<worldId>.bin`).
 */
import type { FloorInfo, MapInfo } from '@r6/shared';
import { MOCK_FLOORS, MOCK_MAP_KEY, MOCK_MAP_NAME, MOCK_WORLD_ID } from '@r6/shared';

/** Generic floors relative to ground level `z0` (storey ≈ 3.6 m). */
export function genericFloors(z0 = 0, storey = 3.6, basement = true, upper = 2): FloorInfo[] {
  const floors: FloorInfo[] = [];
  if (basement) floors.push({ key: 'B', label: 'Basement', zMin: z0 - storey - 3, zMax: z0 - 1.2 });
  floors.push({ key: '1F', label: '1st Floor', zMin: z0 - 1.2, zMax: z0 + storey - 1.2 });
  if (upper >= 2)
    floors.push({ key: '2F', label: '2nd Floor', zMin: z0 + storey - 1.2, zMax: z0 + 2 * storey - 1.2 });
  if (upper >= 3)
    floors.push({ key: '3F', label: '3rd Floor', zMin: z0 + 2 * storey - 1.2, zMax: z0 + 3 * storey - 1.2 });
  floors.push({ key: 'R', label: 'Roof', zMin: z0 + upper * storey - 1.2, zMax: z0 + 200 });
  return floors;
}

type Row = [worldId: string, key: string, name: string, ranked?: boolean];
const ROWS: Row[] = [
  ['446546313105', 'house', 'House'],
  ['434715462383', 'oregon', 'Oregon', true],
  ['407193663917', 'clubhouse', 'Clubhouse', true],
  ['439976373310', 'presidential_plane', 'Presidential Plane'],
  ['454336658645', 'yacht', 'Yacht'],
  ['418126004176', 'consulate', 'Consulate', true],
  ['413779563590', 'bank', 'Bank', true],
  ['441408792952', 'kanal', 'Kanal', true],
  ['407558616688', 'chalet', 'Chalet', true],
  ['2697268122', 'bartlett', 'Bartlett U.'],
  ['413845419788', 'kafe', 'Kafe Dostoyevsky', true],
  ['407987100456', 'border', 'Border', true],
  ['453996545976', 'favela', 'Favela'],
  ['423767322185', 'skyscraper', 'Skyscraper', true],
  ['436375283234', 'coastline', 'Coastline', true],
  ['430788891316', 'theme_park', 'Theme Park', true],
  ['454245490351', 'tower', 'Tower'],
  ['409325881472', 'villa', 'Villa', true],
  ['398899676157', 'fortress', 'Fortress', true],
  ['441825219764', 'outback', 'Outback', true],
  ['441842102525', 'emerald_plains', 'Emerald Plains', true],
  ['418119057546', 'nighthaven_labs', 'Nighthaven Labs', true],
  ['417890697769', 'lair', 'Lair', true],
  ['447445273533', 'stadium_alpha', 'Stadium Alpha'],
  ['447442858240', 'stadium_bravo', 'Stadium Bravo'],
  ['419965653950', 'calypso_casino', 'Calypso Casino', true],
  ['376550097074', 'close_quarter', 'Close Quarter'],
];

export const MAPS: MapInfo[] = [
  ...ROWS.map(([worldId, key, name, ranked]) => ({
    key,
    name,
    worldIds: [worldId],
    floors: genericFloors(),
    ranked: !!ranked,
  })),
  { key: MOCK_MAP_KEY, name: MOCK_MAP_NAME, worldIds: [MOCK_WORLD_ID], floors: MOCK_FLOORS, ranked: false },
];

const byWorld = new Map<string, MapInfo>();
const byKey = new Map<string, MapInfo>();
for (const m of MAPS) {
  byKey.set(m.key, m);
  for (const w of m.worldIds) byWorld.set(w, m);
}

export function mapByWorldId(worldId: string | undefined): MapInfo | undefined {
  return worldId ? byWorld.get(worldId) : undefined;
}
export function mapByKey(key: string | undefined): MapInfo | undefined {
  return key ? byKey.get(key) : undefined;
}
/** Display name for a world id, falling back to "Unknown map (<id>)". */
export function mapName(worldId: string | undefined): string {
  return mapByWorldId(worldId)?.name ?? `Unknown map${worldId ? ` (${worldId})` : ''}`;
}
