/** Floors, modes, weapons and team colours. OWNER: unit 06. */
import type { FloorInfo, FloorKey } from '@r6/shared';
import { floorForZIn } from '@r6/shared';
import { genericFloors, mapByKey, mapByWorldId } from './maps';

export type { WeaponClass, WeaponInfo } from './weapons';
export { normalizeWeaponHash, WEAPONS, weaponByHash, weaponType } from './weapons';

// ── floors ──
/**
 * Floors of a map: the current layout's, or with `worldId` (the replay's `worldid`) that World's bands, which
 * differ for an older layout measured on its own (unit 140).
 */
export function floorsFor(mapKey: string | undefined, worldId?: string): FloorInfo[] {
  const w = worldId ? mapByWorldId(worldId) : undefined;
  if (w && w.key === mapKey) return w.floors;
  return mapByKey(mapKey)?.floors ?? genericFloors();
}
/** Floors for a replay `worldid` (generic storeys for unknown maps). */
export function floorsForWorld(worldId: string | undefined): FloorInfo[] {
  return mapByWorldId(worldId)?.floors ?? genericFloors();
}
/** Floor for feet height `z` on a map (World `worldId`, see `floorsFor`), with hysteresis against `prev`. */
export function floorForZ(
  mapKey: string | undefined,
  z: number,
  prev?: FloorKey,
  worldId?: string,
): FloorKey | undefined {
  return floorForZIn(floorsFor(mapKey, worldId), z, prev);
}

// ── modes ──
// Ids from redraskal/r6-dissect `dissect/header.go` (MIT, © 2022 Benjamin Ryan); Bomb + Ranked are the
// only values in the local Y11S3 replays.
export const GAME_MODES: Record<string, string> = {
  '327933806': 'Bomb',
  '1983085217': 'Secure Area',
  '2838806006': 'Hostage',
  '400168582901': 'Bomb',
};
export const MATCH_TYPES: Record<number, string> = {
  1: 'Quick Match',
  2: 'Ranked',
  3: 'Custom Game',
  4: 'Custom Game (Online)',
  8: 'Standard',
  9: 'Unranked',
};
/** Header `playlistcategory` values seen locally (all ranked). */
export const PLAYLIST_CATEGORIES: Record<string, string> = { '245225348570': 'Ranked' };
/**
 * Header `playlistcategory` values of the local replays (Y11S3). The map scene builder reads which optional map
 * layers each one, the modes it lists and their settings switch on (unit 135, forge `world/layers.ts`); a round
 * whose game mode is not among them draws every layer.
 */
export const LAYER_PLAYLISTS: readonly string[] = ['245225348570', '414625537378', '416350367764'];

export function gameModeName(id: string | undefined): string {
  return (id && GAME_MODES[id]) || 'Unknown mode';
}
export function matchTypeName(t: number | undefined): string {
  return (t !== undefined && MATCH_TYPES[t]) || 'Match';
}

// ── team colours ──
export interface TeamColorPreset {
  id: string;
  name: string;
  colors: [string, string];
}

/** The game's selectable team colours (Options › Accessibility), Siege X palette values. */
export const TEAM_COLORS: Record<string, string> = {
  blue: '#2499FF',
  orange: '#F58223',
  red: '#FF3D2C',
  purple: '#A66BFF',
  green: '#4FD16E',
  yellow: '#FFC113',
  lightBlue: '#45ABF3',
  pink: '#DB287F',
  white: '#F2F4F7',
};

export const TEAM_COLOR_PRESETS: TeamColorPreset[] = [
  { id: 'default', name: 'Siege (blue / orange)', colors: ['#2499FF', '#F58223'] },
  { id: 'contrast', name: 'High contrast', colors: ['#3FA9F5', '#FFC113'] },
  { id: 'red-blue', name: 'Blue / red', colors: ['#2499FF', '#FF3D2C'] },
  { id: 'green-purple', name: 'Green / purple', colors: ['#4FD16E', '#A66BFF'] },
  { id: 'colorblind', name: 'Colour-blind safe (blue / amber)', colors: ['#0072B2', '#E69F00'] },
  { id: 'mono', name: 'White / pink', colors: ['#F2F4F7', '#DB287F'] },
];
export const DEFAULT_TEAM_COLORS: [string, string] = ['#2499FF', '#F58223'];

export function teamColorPreset(id: string | undefined): TeamColorPreset {
  return TEAM_COLOR_PRESETS.find((p) => p.id === id) ?? TEAM_COLOR_PRESETS[0];
}
