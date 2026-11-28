/**
 * Replay loadout → the attachment set of each weapon (unit 55). `Loadout.attachments` lists one record per
 * part of the primary (slot 2) and secondary (slot 3) weapon; the part hash gives the role.
 */
import { ATTACHMENT_PARTS, type AttachmentRole, type Loadout, type RoundData } from '@r6/shared';

/** `Loadout.attachments` (rec-parser channels/loadout augments the contract; declared here for the renderer). */
type LoadoutWithAttachments = Loadout & { attachments?: { slot: number; part: string; uid: string }[] };

/** Roles the renderer draws (the skin is applied by the build, charms are not drawn). */
export const DRAWN_ROLES: readonly AttachmentRole[] = [
  'weapon',
  'sight',
  'barrel',
  'grip',
  'underBarrel',
  'magazine',
];

export type WeaponParts = Partial<Record<AttachmentRole, string>>;

export interface WeaponLoadout {
  player: number;
  slot: number;
  parts: WeaponParts;
}

/** `player:slot` key of a weapon. */
export const weaponKey = (player: number, slot: number) => `${player}:${slot}`;

/** Attachment parts per player weapon (only rounds whose loadouts carry attachments). */
export function roundWeaponLoadouts(
  round: Pick<RoundData, 'loadouts'> | null | undefined,
): Map<string, WeaponLoadout> {
  const out = new Map<string, WeaponLoadout>();
  for (const lo of (round?.loadouts ?? []) as LoadoutWithAttachments[]) {
    if (lo.playerIndex === undefined) continue;
    for (const a of lo.attachments ?? []) {
      const role = ATTACHMENT_PARTS[a.part.toUpperCase()];
      if (!role || !DRAWN_ROLES.includes(role) || !/^\d+$/.test(a.uid) || /^0+$/.test(a.uid)) continue;
      const k = weaponKey(lo.playerIndex, a.slot);
      let w = out.get(k);
      if (!w) {
        w = { player: lo.playerIndex, slot: a.slot, parts: {} };
        out.set(k, w);
      }
      w.parts[role] ??= a.uid;
    }
  }
  // a weapon needs its own model; attachments alone have nothing to mount on
  for (const [k, w] of out) if (!w.parts.weapon) out.delete(k);
  return out;
}

/** Every distinct uid to build. */
export function loadoutUids(loadouts: Iterable<WeaponLoadout>): string[] {
  const s = new Set<string>();
  for (const w of loadouts) for (const u of Object.values(w.parts)) if (u) s.add(u);
  return [...s].sort();
}
