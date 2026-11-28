/**
 * Round assembly for destruction / melee events (unit 33).
 *  - hits whose instigator is a gadget or projectile (not a pawn) get the device owner as `player`;
 *  - kill-feed kills with the melee weapon hash become `melee` events with a `victim`.
 */
import { MELEE_WEAPON_HASH } from '@r6/game-data';
import type { DestructionEvent, DeviceTrack, GameEvent, KillEvent, MeleeEvent } from '@r6/shared';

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
    const m: MeleeEvent = { kind: 'melee', t: kill.t, player: kill.killer, victim: kill.victim, hit: true };
    out.push(m);
  }
  return out;
}
