/**
 * Round assembly for destruction / melee events (units 33, 43).
 *  - hits whose instigator is a gadget or projectile (not a pawn) get the device owner as `player`;
 *  - kill-feed kills with the melee weapon hash become `melee` events with a `victim` (`source: 'kill'`).
 *    When the killer's swing also hit a destructible (a destruction melee event of the same player within
 *    MELEE_MERGE_S), that swing gains the victim instead, so there is still one event per swing.
 */
import { MELEE_WEAPON_HASH } from '@r6/game-data';
import type { DestructionEvent, DeviceTrack, GameEvent, KillEvent, MeleeEvent } from '@r6/shared';
import { MELEE_MERGE_S } from '../channels/destruction/events';

export function assembleDestruction(
  destruction: GameEvent[],
  devices: DeviceTrack[],
  kills: GameEvent[],
): GameEvent[] {
  const owner = new Map<string, number>();
  for (const d of devices) if (d.ownerPlayerIndex !== undefined) owner.set(d.entityId, d.ownerPlayerIndex);
  const out: GameEvent[] = [];
  for (const e of destruction) {
    if (e?.kind === 'destruction') {
      const d = e as DestructionEvent;
      if (d.player === undefined && d.instigator && owner.has(d.instigator)) {
        out.push({ ...d, player: owner.get(d.instigator) });
        continue;
      }
    }
    out.push(e);
  }
  for (const k of kills) {
    if (k?.kind !== 'kill') continue;
    const kill = k as KillEvent;
    if (kill.weaponHash !== MELEE_WEAPON_HASH || kill.killer === undefined) continue;
    const same = out.findIndex(
      (e) =>
        e?.kind === 'melee' &&
        (e as MeleeEvent).player === kill.killer &&
        (e as MeleeEvent).victim === undefined &&
        Math.abs(e.t - kill.t) <= MELEE_MERGE_S,
    );
    if (same >= 0) {
      out[same] = { ...(out[same] as MeleeEvent), victim: kill.victim, source: 'kill' };
      continue;
    }
    const m: MeleeEvent = {
      kind: 'melee',
      t: kill.t,
      player: kill.killer,
      victim: kill.victim,
      hit: true,
      source: 'kill',
    };
    out.push(m);
  }
  return out;
}
