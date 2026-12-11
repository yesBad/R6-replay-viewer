/**
 * Map table keyed by replay `worldid` (== map World resource uid). OWNER: unit 06.
 *
 * Sources:
 * - Current world ids + package names: read from the installed map forges' package trailers (Y11S3,
 *   `learn.ts maps`), matching docs/research/rec-format.md §6.
 * - Older world ids (`worldIds[1..]`: a map's World before the game re-exported it): ported from
 *   redraskal/r6-dissect `dissect/header.go` (MIT, © 2022 Benjamin Ryan). Local replays use them up to Y10S4
 *   (Outback: Y11S1); the current install no longer holds them. Seasons and floors: `olderLayouts.ts` (unit 140).
 * - Bomb site names: Holdi601/3DHeat-Ext-R6 `sites.json` (MIT, © 2026 Holdi601), newest map version.
 * - Floors: derived from pawn feet-height histograms of the local replays (`learned.ts`, see
 *   `floors.ts`); maps never seen locally use generic storeys with the map's real floor list. An older
 *   layout uses its own measured levels, else the current layout's (`floorsOf`).
 */
import type { FloorInfo, FloorKey, MapInfo } from '@r6/shared';
import { MOCK_FLOORS, MOCK_MAP_KEY, MOCK_MAP_NAME, MOCK_WORLD_ID } from '@r6/shared';
import { FLOOR_LABELS, floorsFromLevels } from './floors';
import { LEARNED_MAPS } from './learned';
import { OLDER_LAYOUTS, type OlderLayout } from './olderLayouts';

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

/** Generic bands for a floor list (e.g. `['B', '1F', '2F']`), ground floor at `z0`. */
export function genericFloorsFor(keys: readonly FloorKey[], z0 = 0, storey = 3.6): FloorInfo[] {
  const ground = Math.max(0, keys.indexOf('1F'));
  const levels = keys.map((key, i) => ({ key, z: z0 + (i - ground) * storey }));
  levels.push({ key: 'R', z: z0 + (keys.length - ground) * storey });
  return floorsFromLevels(levels);
}

interface Row {
  key: string;
  name: string;
  /** Newest first. */
  worldIds: string[];
  package?: string;
  ranked?: boolean;
  /** Playable floors bottom-up (roof is implied). */
  floors: FloorKey[];
  sites?: string[];
}

const BF2: FloorKey[] = ['B', '1F', '2F'];
const F2: FloorKey[] = ['1F', '2F'];
const F3: FloorKey[] = ['1F', '2F', '3F'];
const BF3: FloorKey[] = ['B', '1F', '2F', '3F'];

const ROWS: Row[] = [
  {
    key: 'house',
    name: 'House',
    worldIds: ['446546313105', '237873412352'],
    package: 'PVP01_House_V3_MOD',
    floors: BF2,
  },
  {
    key: 'oregon',
    name: 'Oregon',
    worldIds: ['434715462383', '231702797556'],
    package: 'PVP02_Oregon_V2_MOD',
    ranked: true,
    floors: BF3,
    sites: [
      '1F Kitchen, 1F Dining Hall',
      '1F Meeting Hall, 1F Kitchen',
      "2F Kids' Dorms, 2F Dorms Main Hall",
      'B Laundry Room, B Supply Room',
    ],
  },
  {
    key: 'clubhouse',
    name: 'Clubhouse',
    worldIds: ['407193663917', '837214085'],
    package: 'PVP04_ClubHouse_MOD',
    ranked: true,
    floors: BF2,
    sites: [
      '1F Bar, 1F Stage',
      '2F CCTV Room, 2F Cash Room',
      '2F Gym, 2F Bedroom',
      'B Church, B Arsenal Room',
    ],
  },
  {
    key: 'presidential_plane',
    name: 'Presidential Plane',
    worldIds: ['439976373310', '2609218856'],
    package: 'PVP05_Plane_V2',
    floors: BF2,
  },
  {
    key: 'yacht',
    name: 'Yacht',
    worldIds: ['454336658645', '1767965020'],
    package: 'PVP06_Yacht_V2',
    floors: BF3,
  },
  {
    key: 'consulate',
    name: 'Consulate',
    worldIds: ['418126004176', '379218689149', '2609221242'],
    package: 'PVP07_Consulate_V2_MOD',
    ranked: true,
    floors: BF2,
    sites: [
      '1F Exposition Room, 1F Piano Room',
      '2F Consul Office, 2F Meeting Room',
      'B Cafeteria, B Garage',
      'B Servers, 1F Tellers',
    ],
  },
  {
    key: 'bank',
    name: 'Bank',
    worldIds: ['413779563590', '355496559878'],
    package: 'PVP08_Bank_V2_MOD',
    ranked: true,
    floors: BF2,
    sites: [
      '1F Staff Room, 1F Open Area',
      "1F Tellers' Office, 1F Archives",
      '2F Executive Lounge, 2F CEO Office',
      'B Lockers, B CCTV Room',
    ],
  },
  {
    key: 'kanal',
    name: 'Kanal',
    worldIds: ['441408792952', '1460220617'],
    package: 'PVP09_Kanal_MOD',
    ranked: true,
    floors: BF3,
  },
  {
    key: 'chalet',
    name: 'Chalet',
    worldIds: ['407558616688', '259816839773'],
    package: 'PVP10_Chalet_V2_MOD',
    ranked: true,
    floors: BF2,
    sites: [
      '1F Bar, 1F Gaming Room',
      '1F Kitchen, 1F Dining Room',
      '2F Master Bedroom, 2F Office',
      'B Wine Cellar, B Snowmobile Garage',
    ],
  },
  { key: 'bartlett', name: 'Bartlett U.', worldIds: ['2697268122'], package: 'PVP11_University', floors: F2 },
  {
    key: 'kafe',
    name: 'Kafe Dostoyevsky',
    worldIds: ['413845419788', '1378191338'],
    package: 'PVP12_RussianCafe_MOD',
    ranked: true,
    floors: F3,
    sites: [
      '1F Kitchen Service, 1F Kitchen Cooking',
      '2F Fireplace Hall, 2F Mining Room',
      '2F Reading Room, 2F Fireplace Hall',
      '3F Bar, 3F Cocktail Lounge',
    ],
  },
  {
    key: 'border',
    name: 'Border',
    worldIds: ['407987100456', '305979357167'],
    package: 'PVP13_Border_V2_MOD',
    ranked: true,
    floors: F2,
    sites: [
      '1F Bathroom, 1F Tellers',
      '1F Customs Inspections, 1F Supply Room',
      '1F Ventilation Room, 1F Workshop',
      '2F Armory Lockers, 2F Archives',
    ],
  },
  {
    key: 'favela',
    name: 'Favela',
    worldIds: ['453996545976', '329867321446'],
    package: 'PVP14_Favela_V2',
    floors: F3,
  },
  {
    key: 'skyscraper',
    name: 'Skyscraper',
    worldIds: ['423767322185', '276279025182'],
    package: 'PVP15_Temple_V2_MOD',
    ranked: true,
    floors: F2,
    sites: [
      '1F BBQ, 1F Kitchen',
      '1F Bathroom, 1F Bedroom',
      '2F Exhibition Room, 2F Office',
      '2F Karaoke, 2F Tea Room',
    ],
  },
  {
    key: 'coastline',
    name: 'Coastline',
    worldIds: ['436375283234', '42090092951'],
    package: 'PVP16_Ibiza_MOD',
    ranked: true,
    floors: F2,
  },
  {
    key: 'theme_park',
    name: 'Theme Park',
    worldIds: ['430788891316', '199824623654'],
    package: 'PVP17_ThemePark_V2_MOD',
    ranked: true,
    floors: F2,
  },
  {
    key: 'tower',
    name: 'Tower',
    worldIds: ['454245490351', '53627213396'],
    package: 'PVP19_Tower',
    floors: F2,
  },
  {
    key: 'villa',
    name: 'Villa',
    worldIds: ['409325881472', '88107330328'],
    package: 'PVP20_Italy_MOD',
    ranked: true,
    floors: BF2,
    sites: [
      '1F Kitchen, 1F Dining Room',
      '2F Aviator Room, 2F Games Room',
      '2F Trophy Room, 2F Statuary Room',
      'B Art Storage, B Old Office',
    ],
  },
  {
    key: 'fortress',
    name: 'Fortress',
    worldIds: ['398899676157', '126196841359'],
    package: 'PVP22_Morocco_V2_MOD',
    ranked: true,
    floors: F2,
    sites: [
      '1F Waiting Room, 1F Cafeteria',
      "2F Bathroom, 2F Commander's Office",
      '2F Dormitory, 2F Games Room',
    ],
  },
  {
    key: 'outback',
    name: 'Outback',
    worldIds: ['441825219764', '362605108559'],
    package: 'PVP23_Australia_V2_MOD',
    ranked: true,
    floors: F2,
  },
  {
    key: 'emerald_plains',
    name: 'Emerald Plains',
    worldIds: ['441842102525', '365284490964'],
    package: 'PVP24_CountryClub_MOD',
    ranked: true,
    floors: F2,
  },
  {
    key: 'nighthaven_labs',
    name: 'Nighthaven Labs',
    worldIds: ['418119057546', '378595635123'],
    package: 'PVP25_NightHaven_MOD',
    ranked: true,
    floors: BF2,
    sites: [
      '1F Kitchen, 1F Cafeteria',
      '1F Storage, 1F Control Room',
      '2F Command Center, 2F Servers',
      'B Assembly, B Tank',
    ],
  },
  {
    key: 'lair',
    name: 'Lair',
    worldIds: ['417890697769', '388073319671'],
    package: 'PVP26_Viperstrike_MOD',
    ranked: true,
    floors: BF2,
    sites: [
      '1F Bunks, 1F Briefing',
      '1F Weapon Maintenance, 1F Armory',
      '2F Master Office, 2F R6 Room',
      'B Lab Support, B Lab',
    ],
  },
  {
    key: 'stadium_alpha',
    name: 'Stadium Alpha',
    worldIds: ['447445273533'],
    package: 'PVP27_StadiumAlpha_V2_MOD',
    floors: F2,
  },
  {
    key: 'stadium_bravo',
    name: 'Stadium Bravo',
    worldIds: ['447442858240', '270063334510'],
    package: 'PVP28_StadiumBeta_V2_MOD',
    floors: F2,
  },
  {
    key: 'calypso_casino',
    name: 'Calypso Casino',
    worldIds: ['419965653950'],
    package: 'PVP29_PrivateCasino_MOD',
    ranked: true,
    floors: BF2,
  },
  {
    key: 'close_quarter',
    name: 'Close Quarter',
    worldIds: ['376550097074'],
    package: 'TDM01_MTown',
    floors: ['1F'],
  },
  { key: 'hereford_base', name: 'Hereford Base', worldIds: ['127951053400'], floors: BF3 },
  { key: 'stadium_2020', name: 'Stadium 2020', worldIds: ['405306299908'], floors: F2 },
  {
    key: 'shooting_range',
    name: 'Shooting Range',
    worldIds: ['446929267545'],
    package: 'ONB00_ShootingRange_MOD',
    floors: ['1F'],
  },
  {
    key: 'tutorial_1',
    name: 'Tutorial',
    worldIds: ['447332005093'],
    package: 'ONB01_Tutorial_MOD_playgo',
    floors: ['1F'],
  },
  {
    key: 'tutorial_2',
    name: 'Tutorial 2',
    worldIds: ['447332144735'],
    package: 'ONB02_Tutorial_MOD_playgo',
    floors: ['1F'],
  },
];

/** Expected playable floors per map key (bottom-up, roof implied). Used by `learn.ts` to name peaks. */
export const MAP_FLOOR_KEYS: Record<string, readonly FloorKey[]> = Object.fromEntries(
  ROWS.map((r) => [r.key, r.floors]),
);

/**
 * Bands of one World of a map: the levels learned on it (current layout: `learned.ts`; older layout: its own
 * `olderLayouts.ts` levels), else, for an older layout, the current layout's learned levels (every measured
 * older layout matched them within 0.05 m, docs/units/140-older-maps.md), else generic storeys.
 */
function floorsOf(r: Row, worldId = r.worldIds[0]): FloorInfo[] {
  const learned = LEARNED_MAPS[r.key];
  const current = learned?.levels.length && learned.worldId === r.worldIds[0] ? learned : undefined;
  if (learned?.levels.length && learned.worldId === worldId) return floorsFromLevels(learned.levels);
  if (worldId === r.worldIds[0]) return genericFloorsFor(r.floors);
  const own = OLDER_LAYOUTS[worldId]?.levels;
  if (own?.length) return floorsFromLevels(own);
  if (current) return floorsFromLevels(current.levels);
  return genericFloorsFor(r.floors);
}

/** Older map versions whose bands differ from the current layout's (same identity otherwise). */
const LEGACY: [worldId: string, map: MapInfo][] = [];

export const MAPS: MapInfo[] = [
  ...ROWS.map(
    (r): MapInfo => ({
      key: r.key,
      name: r.name,
      worldIds: r.worldIds,
      package: r.package,
      forgeStem: r.package ? `datapc64_${r.package.toLowerCase()}` : undefined,
      floors: floorsOf(r),
      sites: r.sites,
      ranked: !!r.ranked,
    }),
  ),
  { key: MOCK_MAP_KEY, name: MOCK_MAP_NAME, worldIds: [MOCK_WORLD_ID], floors: MOCK_FLOORS, ranked: false },
];

for (const r of ROWS) {
  const main = MAPS.find((m) => m.key === r.key) as MapInfo;
  for (const w of r.worldIds.slice(1)) {
    const floors = floorsOf(r, w);
    if (JSON.stringify(floors) !== JSON.stringify(main.floors)) LEGACY.push([w, { ...main, floors }]);
  }
}

const byWorld = new Map<string, MapInfo>();
const byKey = new Map<string, MapInfo>();
for (const m of MAPS) {
  byKey.set(m.key, m);
  for (const w of m.worldIds) byWorld.set(w, m);
}
for (const [w, m] of LEGACY) byWorld.set(w, m);

export function mapByWorldId(worldId: string | undefined): MapInfo | undefined {
  return worldId ? byWorld.get(worldId) : undefined;
}
export function mapByKey(key: string | undefined): MapInfo | undefined {
  return key ? byKey.get(key) : undefined;
}
/** A replay world id that is an older layout of a known map (not the map's current World). */
export interface OlderLayoutInfo {
  map: MapInfo;
  worldId: string;
  /** The map's current World (what the installed game has). */
  currentWorldId: string;
  /** Local-replay facts (`olderLayouts.ts`), when this World was seen in the corpus. */
  seen?: OlderLayout;
}

/** The older layout behind `worldId`, or undefined for a current World or an unknown id. */
export function olderLayout(worldId: string | undefined): OlderLayoutInfo | undefined {
  const map = mapByWorldId(worldId);
  if (!map || !worldId || map.worldIds[0] === worldId) return undefined;
  const seen = OLDER_LAYOUTS[worldId];
  return { map, worldId, currentWorldId: map.worldIds[0], ...(seen ? { seen } : {}) };
}

/** Display name for a world id, falling back to "Unknown map (<id>)". */
export function mapName(worldId: string | undefined): string {
  return mapByWorldId(worldId)?.name ?? `Unknown map${worldId ? ` (${worldId})` : ''}`;
}
/** Floor label ("2nd Floor") for a key. */
export function floorLabel(key: FloorKey): string {
  return FLOOR_LABELS[key];
}
