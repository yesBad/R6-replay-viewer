import type { FloorKey, U64 } from './common';

/** Floor z-band for a map (metres, Z up, replay frame). */
export interface FloorInfo {
  key: FloorKey;
  label: string;
  zMin: number;
  zMax: number;
}

export interface MapInfo {
  /** Stable key, e.g. "clubhouse". */
  key: string;
  name: string;
  /** All known World resource uids (== replay `worldid`) for this map, newest first. */
  worldIds: U64[];
  /** Forge package name from the map forge trailer, e.g. "PVP04_ClubHouse_MOD". */
  package?: string;
  /** Install file stem, e.g. "datapc64_pvp04_clubhouse_mod". */
  forgeStem?: string;
  floors: FloorInfo[];
  /** Bomb site names (localised strings stripped of `<br/>`), if known. */
  sites?: string[];
  ranked?: boolean;
}
