/** Floors, modes, weapons and team colours. OWNER: unit 06 (may split into more files). */
import type { FloorInfo, FloorKey } from '@r6/shared';
import { floorForZIn } from '@r6/shared';
import { genericFloors, mapByKey } from './maps';

// ── floors ──
export function floorsFor(mapKey: string | undefined): FloorInfo[] {
  return mapByKey(mapKey)?.floors ?? genericFloors();
}
/** Floor for feet height `z` on a map, with hysteresis against `prev`. */
export function floorForZ(mapKey: string | undefined, z: number, prev?: FloorKey): FloorKey | undefined {
  return floorForZIn(floorsFor(mapKey), z, prev);
}

// ── modes ──
export const GAME_MODES: Record<string, string> = { '327933806': 'Bomb' };
export const MATCH_TYPES: Record<number, string> = { 2: 'Ranked' };
export function gameModeName(id: string | undefined): string {
  return (id && GAME_MODES[id]) || 'Unknown mode';
}
export function matchTypeName(t: number | undefined): string {
  return (t !== undefined && MATCH_TYPES[t]) || 'Match';
}

// ── weapons (SCAFFOLD: empty; unit 06 fills hash → name from research facts) ──
export interface WeaponInfo {
  hash: string;
  name: string;
  class?: 'ar' | 'smg' | 'lmg' | 'dmr' | 'shotgun' | 'pistol' | 'mp' | 'revolver' | 'shield' | 'other';
  auto?: boolean;
}
export const WEAPONS: WeaponInfo[] = [];
let weaponIndex: Map<string, WeaponInfo> | undefined;
export function weaponByHash(hash: string | undefined): WeaponInfo | undefined {
  if (!hash) return undefined;
  weaponIndex ??= new Map(WEAPONS.map((w) => [w.hash, w]));
  return weaponIndex.get(hash);
}

// ── team colours ──
export interface TeamColorPreset {
  id: string;
  name: string;
  colors: [string, string];
}
export const TEAM_COLOR_PRESETS: TeamColorPreset[] = [
  { id: 'default', name: 'Siege (blue / orange)', colors: ['#2499FF', '#F58223'] },
  { id: 'contrast', name: 'High contrast', colors: ['#3FA9F5', '#FFC113'] },
];
export const DEFAULT_TEAM_COLORS: [string, string] = ['#2499FF', '#F58223'];
