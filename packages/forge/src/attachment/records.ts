/**
 * Attachment records (unit 55, docs/research/attachments.md).
 *
 * The replay loadout names one record per attachment part (`Loadout.attachments`). Each record is an item
 * whose kind gives the role; the item references a name record (generic `5D2F43CC`, sights `5743597F`) with
 * the display name, sights a category record (`2AD039C6`: Magnifying / Non-Magnifying / IRON SIGHT), an
 * appearance (`7FE5F877`) → visual entities (`3ADFCF6C`) → bindings / skeletons, and their skins
 * (`0D94BADC`, one flagged default).
 */
import type { AttachmentRole, SightCategory } from '@r6/shared';

/** Item record kinds of each attachment role. */
export const AKIND = {
  sight: 0xf547edc2,
  barrel: 0x8aa20bd3,
  grip: 0x4582dd6f,
  underBarrel: 0x74ac0bdb,
  magazine: 0x116951d7,
  charm: 0x5f5123b0,
  /** Loadout weapon part: references the weapon item (`0x1C5C0E2D`). */
  weaponRef: 0x7ff0e4df,
  /** Equipped weapon skin (references a `0D94BADC` skin). */
  weaponSkin: 0x00ff18a8,
  nameGeneric: 0x5d2f43cc,
  nameSight: 0x5743597f,
  category: 0x2ad039c6,
  /** Weapon appearance → `E261EA92` → visual entities (weapon skeleton with the attachment sockets). */
  weaponVisualSet: 0xe261ea92,
  entity: 0x3adfcf6c,
} as const;

export const ROLE_OF_KIND: Readonly<Record<number, AttachmentRole>> = {
  [AKIND.sight]: 'sight',
  [AKIND.barrel]: 'barrel',
  [AKIND.grip]: 'grip',
  [AKIND.underBarrel]: 'underBarrel',
  [AKIND.magazine]: 'magazine',
  [AKIND.charm]: 'charm',
  [AKIND.weaponRef]: 'weapon',
  [AKIND.weaponSkin]: 'skin',
};

/** Skeleton node hashes (CRC32 of the node names; names unknown, roles from where they sit). */
export const NODE = {
  weaponRoot: 0xb6c65665,
  sightMount: 0x7c0ed6ed,
  /** Aim point of a sight / iron sight: on the reticle (front reference). */
  aim: 0xcf87bb02,
  /** Iron-sight mount of long guns (rear sight). */
  ironMount: 0x8750526e,
  barrelMount: 0xa0df02c8,
  /** Muzzle point (child of the barrel mount, inside barrel attachments too). */
  muzzle: 0x092ba12d,
  magazine: 0x857fe71d,
  /** Rounds inside a magazine (no skeleton node in the weapon: not placed). */
  bullets: 0x650079b4,
  gripMount: 0x0eda5d4c,
  underBarrelMount: 0x001521a9,
  /** Laser emitter of under-barrel lasers. */
  laser: 0x48189745,
} as const;

/** String record tag: `u32 0x5FC9CE4D, u32 length (chars, no NUL), chars`. */
const STRING_TAG = 0x5fc9ce4d;

function dv(p: Uint8Array): DataView {
  return new DataView(p.buffer, p.byteOffset, p.byteLength);
}

/** Strings of a record (tagged), in payload order; empty strings are skipped. */
export function recordStrings(p: Uint8Array): string[] {
  const d = dv(p);
  const out: string[] = [];
  const td = new TextDecoder();
  for (let o = 0; o + 8 <= p.length; o++) {
    if (d.getUint32(o, true) !== STRING_TAG) continue;
    const n = d.getUint32(o + 4, true);
    if (n === 0 || n > 256 || o + 8 + n > p.length) continue;
    const s = td.decode(p.subarray(o + 8, o + 8 + n)).replace(/\0+$/, '');
    if (s) out.push(s);
    o += 7 + n;
  }
  return out;
}

/** `REMOVE` = the "no attachment" item of a slot. */
export function isNoneName(name: string | undefined): boolean {
  return !!name && /^remove$/i.test(name.trim());
}

/** Category record name → category. */
export function sightCategory(name: string | undefined): SightCategory | undefined {
  if (!name) return undefined;
  const n = name.trim().toLowerCase();
  if (n.startsWith('iron')) return 'iron';
  if (n === 'non-magnifying') return 'nonMagnifying';
  if (n === 'magnifying') return 'magnifying';
  return undefined;
}

/**
 * Magnification from the item name ("SCOPE 2.5x B" → 2.5) — the only place the data states it. Non-magnifying
 * and iron sights are 1; a magnifying sight without a number in its name stays unknown.
 */
export function magnificationOf(name: string | undefined, category?: SightCategory): number | undefined {
  const m = name?.match(/(\d+(?:\.\d+)?)\s*x\b/i);
  if (m) return Number(m[1]);
  if (category === 'nonMagnifying' || category === 'iron') return 1;
  return undefined;
}

/** Hex form of a node hash / kind (upper case, 8 digits), the manifest key format. */
export function hex8(n: number): string {
  return (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
}
