/**
 * Device classification from entity-spawn archetype tags (the u32 list in a spawn record, see
 * entityScan.ts). Learned from a survey of 60 corpus rounds (docs/units/04-devices-health.md §Devices):
 *
 *   DDA8C5A6                       pawn (operator body)              → not a device
 *   F7D56BD9 …                     inventory item model (weapon / attachment / gadget item) → not a device
 *   725A7F58 + 00F6E547            drone (viewed by attackers; owner via the inventory drone slot)
 *   725A7F58 + B2133B51 + 16F69084 (no 00F6E547): thrown defender camera = Valkyrie Black Eye
 *   725A7F58 on a map-object spawn (class 0xFE857362): fixed security camera
 *   725A7F58 (other)               placed / gadget camera (Maestro Evil Eye, Zero Argus, …)
 *   16F69084 (no 725A7F58)         thrown / launched projectile (grenades, Airjabs, launcher rounds)
 *   9A86604C + 2959F6D0            defuser
 *   9A86604C + 351CA56E at t = 0   map default barricade (doors / windows) → misc, not a device
 *   9A86604C (other)               deployed gadget (reinforcements, shields, traps …)
 * Everything else (B2133B51-only per-player objects, untagged physics proxies, EB0B476D …) is ignored.
 */
import type { DeviceKind } from '@r6/shared';
import { ENT_SPAWN_MAP, type SpawnInfo } from './entityScan';

export const TAG = {
  pawn: 0xdda8c5a6,
  item: 0xf7d56bd9,
  viewable: 0x725a7f58,
  drone: 0x00f6e547,
  thrown: 0x16f69084,
  physics: 0xb2133b51,
  deployable: 0x9a86604c,
  defuser: 0x2959f6d0,
  barricade: 0x351ca56e,
} as const;

export interface DeviceClass {
  kind: DeviceKind;
  gadget?: string;
  /** Map-placed object (fixed camera): no deploy event and no owner; 'destroy' when shot out. */
  map?: boolean;
}

/** Class of a spawned entity, or undefined if it is not a device (pawn, item, proxy, barricade …). */
export function classifySpawn(s: SpawnInfo): DeviceClass | undefined {
  const has = (tag: number) => s.tags.includes(tag);
  if (has(TAG.pawn) || has(TAG.item)) return undefined;
  if (has(TAG.viewable)) {
    if (has(TAG.drone)) return { kind: 'drone', gadget: 'drone' };
    if (s.cls === ENT_SPAWN_MAP) return { kind: 'camera', gadget: 'security_camera', map: true };
    if (has(TAG.thrown) && has(TAG.physics)) return { kind: 'blackEye', gadget: 'black_eye' };
    return { kind: 'camera' };
  }
  if (has(TAG.thrown)) return has(TAG.drone) ? { kind: 'drone', gadget: 'drone' } : { kind: 'projectile' };
  if (has(TAG.deployable)) {
    if (has(TAG.defuser)) return { kind: 'gadget', gadget: 'defuser' };
    if (has(TAG.barricade) && s.t === 0) return undefined;
    return { kind: 'gadget' };
  }
  return undefined;
}

/** Map default barricade (static snapshot, deployable + 351CA56E). */
export function isMapBarricade(s: SpawnInfo): boolean {
  return s.t === 0 && s.tags.includes(TAG.deployable) && s.tags.includes(TAG.barricade);
}
