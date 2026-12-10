/**
 * Replay loadout → the attachment set of each weapon (unit 55). `Loadout.attachments` lists one record per
 * part of the primary (slot 2) and secondary (slot 3) weapon; the part hash gives the role.
 */
import {
  ATTACHMENT_PARTS,
  type AttachmentRole,
  attachmentSkinKey,
  type Loadout,
  type RoundData,
} from '@r6/shared';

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
  /** Unit 124: the weapon's game name from the loadout items (diagnostics only). */
  name?: string;
  parts: WeaponParts;
  /** Unit 85: the equipped skin record (`33E7DDEF` part), built into every part (`<uid>-<skin>` keys). */
  skin?: string;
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
      if (!role || !/^\d+$/.test(a.uid) || /^0+$/.test(a.uid)) continue;
      if (role !== 'skin' && !DRAWN_ROLES.includes(role)) continue;
      const k = weaponKey(lo.playerIndex, a.slot);
      let w = out.get(k);
      if (!w) {
        w = { player: lo.playerIndex, slot: a.slot, parts: {} };
        const name = lo.items?.find((i) => i.slot === a.slot)?.name;
        if (name) w.name = name;
        out.set(k, w);
      }
      if (role === 'skin') w.skin ??= a.uid;
      else w.parts[role] ??= a.uid;
    }
  }
  // a weapon needs its own model; attachments alone have nothing to mount on
  for (const [k, w] of out) if (!w.parts.weapon) out.delete(k);
  return out;
}

/**
 * Cache key of one part of a weapon: `<uid>-<skin>` with the weapon's equipped skin (unit 85), else `<uid>`
 * (the item's default skin, unit 55). `skins: false` asks for the default look (A/B).
 */
export function partKey(w: Pick<WeaponLoadout, 'skin'>, uid: string, skins = true): string {
  return skins ? attachmentSkinKey(uid, w.skin) : uid;
}

/** Every distinct key to build. */
export function loadoutUids(loadouts: Iterable<WeaponLoadout>, skins = true): string[] {
  const s = new Set<string>();
  for (const w of loadouts) for (const u of Object.values(w.parts)) if (u) s.add(partKey(w, u, skins));
  return [...s].sort();
}
