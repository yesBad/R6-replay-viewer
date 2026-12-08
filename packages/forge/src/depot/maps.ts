/**
 * Map ↔ depot forge names.
 *
 * Every map's files share the prefix `datapc64_<group>_` where `<group>` is the package's first token lower-cased
 * (`PVP04_ClubHouse_MOD` → `pvp04`). A group holds the map's package forge (`…_mod.forge`, the World resource and
 * the map's own prefabs), its `.depgraphbin`, and its GI banks (`…[_mod][_setNN]_bnk_gidata.forge`, one per
 * merged bank set the map's lit geometry lives in). Geometry and textures are **not** in the group: they are in the
 * shared `merged*_bnk_*` banks (see classify.ts), and prefabs are shared between map package forges (map3d.md:
 * Clubhouse wrappers come from its own forge, House's and Oregon's).
 *
 * `MAP_FORGE_KEYS` is the table for the live listing (depot 359551, manifest 4626296325385318099, 2026-11-25,
 * Y11S4 content). `resolveMapGroup` matches a replay `worldid` against any listing: by the group number of the
 * `@r6/game-data` package first, then by code name (a build that renumbered a map), else undefined.
 */
import { mapByKey, mapByWorldId } from '@r6/game-data';
import { mapCodeName } from '../world';
import { classifyDepotPath } from './classify';
import type { DepotFile } from './listing';

export interface MapForgeKey {
  /** Group prefix token: files are `datapc64_<group>_*`. */
  group: string;
  /** Code name as in the package (`mapCodeName`): `clubhouse`, `italy`, `viperstrike`. */
  codeName: string;
  /** `@r6/game-data` map key (worldIds come from there); undefined for event-only groups. */
  mapKey?: string;
  /** Distinct forge stems of the group in the live listing (package forges, GI banks, depgraphs). */
  stems: string[];
  /** Bytes of the group in the live listing (GI banks + package forge + depgraph). */
  bytes: number;
  /** Bytes of the group's GI banks alone. */
  giBytes: number;
}

/** The 32 map groups of the live listing (manifest 4626296325385318099). */
export const MAP_FORGE_KEYS: readonly MapForgeKey[] = [
  {
    group: 'pvp01',
    codeName: 'house',
    mapKey: 'house',
    stems: ['pvp01_house_v3', 'pvp01_house_v3_mod', 'pvp01_house_v3_mod_set01', 'pvp01_house_v3_set01'],
    bytes: 81_951_315,
    giBytes: 58_425_344,
  },
  {
    group: 'pvp02',
    codeName: 'oregon',
    mapKey: 'oregon',
    stems: ['pvp02_oregon_v2_mod', 'pvp02_oregon_v2_mod_set02', 'pvp02_oregon_v2_set02'],
    bytes: 92_926_541,
    giBytes: 69_894_144,
  },
  {
    group: 'pvp04',
    codeName: 'clubhouse',
    mapKey: 'clubhouse',
    stems: ['pvp04_clubhouse_mod', 'pvp04_clubhouse_mod_set01', 'pvp04_clubhouse_mod_set02'],
    bytes: 65_568_638,
    giBytes: 42_598_400,
  },
  {
    group: 'pvp05',
    codeName: 'plane',
    mapKey: 'presidential_plane',
    stems: ['pvp05_plane_set01', 'pvp05_plane_v2'],
    bytes: 181_845_810,
    giBytes: 177_438_720,
  },
  {
    group: 'pvp06',
    codeName: 'yacht',
    mapKey: 'yacht',
    stems: ['pvp06_yacht', 'pvp06_yacht_v2', 'pvp06_yacht_v2_mod'],
    bytes: 223_601_300,
    giBytes: 202_506_240,
  },
  {
    group: 'pvp07',
    codeName: 'consulate',
    mapKey: 'consulate',
    stems: [
      'pvp07_consulate_v2',
      'pvp07_consulate_v2_mod',
      'pvp07_consulate_v2_mod_set01',
      'pvp07_consulate_v2_set01',
    ],
    bytes: 178_391_758,
    giBytes: 154_402_816,
  },
  {
    group: 'pvp08',
    codeName: 'bank',
    mapKey: 'bank',
    stems: ['pvp08_bank_v2_mod'],
    bytes: 46_299_209,
    giBytes: 23_789_568,
  },
  {
    group: 'pvp09',
    codeName: 'kanal',
    mapKey: 'kanal',
    stems: ['pvp09_kanal_mod', 'pvp09_kanal_set02'],
    bytes: 89_095_486,
    giBytes: 66_748_416,
  },
  {
    group: 'pvp10',
    codeName: 'chalet',
    mapKey: 'chalet',
    stems: ['pvp10_chalet_v2_mod', 'pvp10_chalet_v2_mod_set02'],
    bytes: 82_210_462,
    giBytes: 59_670_528,
  },
  {
    group: 'pvp11',
    codeName: 'university',
    mapKey: 'bartlett',
    stems: ['pvp11_university'],
    bytes: 146_300_199,
    giBytes: 140_083_200,
  },
  {
    group: 'pvp12',
    codeName: 'russiancafe',
    mapKey: 'kafe',
    stems: ['pvp12_russiancafe_mod', 'pvp12_russiancafe_mod_set02'],
    bytes: 55_438_895,
    giBytes: 32_899_072,
  },
  {
    group: 'pvp13',
    codeName: 'border',
    mapKey: 'border',
    stems: ['pvp13_border_v2_mod'],
    bytes: 43_018_239,
    giBytes: 21_463_040,
  },
  {
    group: 'pvp14',
    codeName: 'favela',
    mapKey: 'favela',
    stems: ['pvp14_favela_v2', 'pvp14_favela_v2_mod'],
    bytes: 78_705_356,
    giBytes: 56_786_944,
  },
  {
    group: 'pvp15',
    codeName: 'temple',
    mapKey: 'skyscraper',
    stems: ['pvp15_temple_v2', 'pvp15_temple_v2_mod'],
    bytes: 94_791_912,
    giBytes: 72_876_032,
  },
  {
    group: 'pvp16',
    codeName: 'ibiza',
    mapKey: 'coastline',
    stems: ['pvp16_ibiza', 'pvp16_ibiza_mod'],
    bytes: 205_061_843,
    giBytes: 182_321_152,
  },
  {
    group: 'pvp17',
    codeName: 'themepark',
    mapKey: 'theme_park',
    stems: ['pvp17_themepark_v2', 'pvp17_themepark_v2_mod'],
    bytes: 89_779_653,
    giBytes: 68_091_904,
  },
  {
    group: 'pvp19',
    codeName: 'tower',
    mapKey: 'tower',
    stems: ['pvp19_tower', 'pvp19_tower_mod'],
    bytes: 185_468_972,
    giBytes: 162_168_832,
  },
  {
    group: 'pvp20',
    codeName: 'italy',
    mapKey: 'villa',
    stems: ['pvp20_italy', 'pvp20_italy_mod'],
    bytes: 99_777_421,
    giBytes: 73_793_536,
  },
  {
    group: 'pvp22',
    codeName: 'morocco',
    mapKey: 'fortress',
    stems: ['pvp22_morocco', 'pvp22_morocco_v2_mod'],
    bytes: 106_398_863,
    giBytes: 83_296_256,
  },
  {
    group: 'pvp23',
    codeName: 'australia',
    mapKey: 'outback',
    stems: ['pvp23_australia_v2', 'pvp23_australia_v2_mod'],
    bytes: 91_975_833,
    giBytes: 69_238_784,
  },
  {
    group: 'pvp24',
    codeName: 'countryclub',
    mapKey: 'emerald_plains',
    stems: ['pvp24_countryclub', 'pvp24_countryclub_mod'],
    bytes: 96_893_012,
    giBytes: 73_793_536,
  },
  {
    group: 'pvp25',
    codeName: 'nighthaven',
    mapKey: 'nighthaven_labs',
    stems: ['pvp25_nighthaven', 'pvp25_nighthaven_mod'],
    bytes: 107_538_018,
    giBytes: 86_179_840,
  },
  {
    group: 'pvp26',
    codeName: 'viperstrike',
    mapKey: 'lair',
    stems: ['pvp26_viperstrike', 'pvp26_viperstrike_mod'],
    bytes: 95_776_652,
    giBytes: 73_269_248,
  },
  {
    group: 'pvp27',
    codeName: 'stadiumalpha',
    mapKey: 'stadium_alpha',
    stems: ['pvp27_stadium2021', 'pvp27_stadium2021_v2', 'pvp27_stadiumalpha_v2_mod'],
    bytes: 199_215_920,
    giBytes: 179_634_176,
  },
  {
    group: 'pvp28',
    codeName: 'stadiumbeta',
    mapKey: 'stadium_bravo',
    stems: ['pvp28_stadiumalpha_v2', 'pvp28_stadiumbeta_v2_mod'],
    bytes: 145_836_271,
    giBytes: 126_091_264,
  },
  {
    group: 'pvp29',
    codeName: 'privatecasino',
    mapKey: 'calypso_casino',
    stems: ['pvp29_privatecasino_mod'],
    bytes: 40_669_921,
    giBytes: 18_251_776,
  },
  {
    group: 'tdm01',
    codeName: 'mtown',
    mapKey: 'close_quarter',
    stems: ['tdm01_mtown'],
    bytes: 12_005_408,
    giBytes: 9_895_936,
  },
  {
    group: 'onb00',
    codeName: 'shootingrange',
    mapKey: 'shooting_range',
    stems: ['onb00_shootingrange', 'onb00_shootingrange_mod'],
    bytes: 37_232_266,
    giBytes: 36_044_800,
  },
  {
    group: 'onb01',
    codeName: 'tutorial',
    mapKey: 'tutorial_1',
    stems: ['onb01_tutorial_mod_playgo', 'onb01_tutorial_playgo'],
    bytes: 43_361_708,
    giBytes: 41_713_664,
  },
  {
    group: 'onb02',
    codeName: 'tutorial',
    mapKey: 'tutorial_2',
    stems: ['onb02_tutorial_mod_playgo', 'onb02_tutorial_playgo', 'onb02_tutorial_set01'],
    bytes: 49_297_116,
    giBytes: 46_399_488,
  },
  {
    group: 'evn04',
    codeName: 'grandlarceny',
    stems: ['evn04_grandlarceny_events'],
    bytes: 2_359_296,
    giBytes: 2_359_296,
  },
  {
    group: 'evn14',
    codeName: 'freezeforall',
    stems: ['evn14_freezeforall_events'],
    bytes: 27_852_800,
    giBytes: 27_852_800,
  },
];

/** Map groups present in a listing: group → distinct stems (families) of its files. */
export function listMapGroups(files: readonly DepotFile[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const f of files) {
    const c = classifyDepotPath(f.path);
    if (!c.mapGroup || c.family === undefined) continue;
    const s = out.get(c.mapGroup) ?? new Set<string>();
    s.add(c.family);
    out.set(c.mapGroup, s);
  }
  return out;
}

export interface MapGroupMatch {
  group?: string;
  codeName?: string;
  mapKey?: string;
  /** How the group was found (or why not), for selection notes. */
  how: string;
}

const hasToken = (stem: string, token: string): boolean =>
  stem === token || stem.includes(`_${token}_`) || stem.endsWith(`_${token}`);

/**
 * Which map group of a listing serves `id`: a replay `worldid` (decimal), a `@r6/game-data` map key
 * (`clubhouse`), a code name (`italy`) or a group (`pvp20`).
 */
export function resolveMapGroup(files: readonly DepotFile[], id: string): MapGroupMatch {
  const groups = listMapGroups(files);
  const key = id.trim().toLowerCase();
  if (groups.has(key)) return { group: key, how: `group ${key}` };

  const info = /^\d+$/.test(key) ? mapByWorldId(key) : mapByKey(key);
  const known =
    MAP_FORGE_KEYS.find((k) => info && k.mapKey === info.key) ??
    (info ? undefined : MAP_FORGE_KEYS.find((k) => k.codeName === key));
  const pkg = info?.package;
  const want = pkg ? /^([a-z]+\d+)_/i.exec(pkg)?.[1]?.toLowerCase() : known?.group;
  const asName = info || /^\d+$/.test(key) ? undefined : key; // an unknown worldid is not a code name
  const codeName = (pkg ? mapCodeName(pkg) : undefined) ?? known?.codeName ?? asName;
  const mapKey = info?.key ?? known?.mapKey;
  if (!want && !codeName) return { how: `no map known for ${id}` };

  if (want) {
    const stems = groups.get(want);
    if (stems && (!codeName || [...stems].some((s) => hasToken(s, codeName))))
      return { group: want, codeName, mapKey, how: `${mapKey ?? id} → ${want} (package number)` };
  }
  if (codeName) {
    // Renumbered build: the code name under another group number. Prefer package forges (`…_mod`).
    const hits = [...groups].filter(([, stems]) => [...stems].some((s) => hasToken(s, codeName)));
    const pick =
      hits.find(([, stems]) => [...stems].some((s) => hasToken(s, codeName) && /_mod(_|$)/.test(s))) ??
      hits[0];
    if (pick)
      return {
        group: pick[0],
        codeName,
        mapKey,
        how: `${mapKey ?? id} → ${pick[0]} (code name ${codeName})`,
      };
  }
  return { codeName, mapKey, how: `${mapKey ?? id} (${want ?? codeName}) is not in this listing` };
}
