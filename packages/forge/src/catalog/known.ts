/**
 * `known-icons.json` schema: curated uid → IconKey (HUD icons) and worldId → map art, identified by
 * reading the contact sheets. uids only — never images. A uid may be a GUI image object (0x87CE3D94),
 * a descriptor (0x07CA0C90) or bare texture data; `alt` lists fallbacks tried in order.
 */
import type { IconKey } from '@r6/shared';

export interface KnownImageRef {
  /** Decimal uid string. */
  uid: string;
  alt?: string[];
  /** Optional crop [x, y, w, h] as fractions (0..1) of the decoded image (for atlas sub-images). */
  rect?: [number, number, number, number];
  note?: string;
}

export interface KnownMapArtRef extends KnownImageRef {
  /** `@r6/game-data` map key, for humans. */
  map?: string;
}

export interface KnownIconsFile {
  version: 1;
  /** Game build the uids were verified against. */
  build: string;
  icons: Partial<Record<IconKey, KnownImageRef>>;
  /** Keyed by worldId (decimal). */
  mapArt: Record<string, KnownMapArtRef>;
  /** IconKeys with no matching game icon found (yet). */
  unresolved?: IconKey[];
}

/** Every IconKey of the contract (compile-time checked to be exhaustive). */
export const ICON_KEYS = [
  'headshot',
  'kill',
  'dbno',
  'death',
  'defuser',
  'defuserPlanted',
  'attack',
  'defense',
  'roundWin.elimination',
  'roundWin.time',
  'roundWin.objective',
  'roundLoss.elimination',
  'roundLoss.time',
  'roundLoss.objective',
  'drone',
  'camera',
  'gadget',
  'reinforce',
  'score',
  'assist',
  'ping',
  'teamkill',
  'suicide',
] as const satisfies readonly IconKey[];

type MissingKeys = Exclude<IconKey, (typeof ICON_KEYS)[number]>;
const exhaustive: [MissingKeys] extends [never] ? true : false = true;
void exhaustive;

const UID_RE = /^[1-9][0-9]{0,19}$/;

function checkRef(where: string, r: unknown, errors: string[]): void {
  if (!r || typeof r !== 'object') {
    errors.push(`${where}: not an object`);
    return;
  }
  const o = r as Record<string, unknown>;
  if (typeof o.uid !== 'string' || !UID_RE.test(o.uid)) errors.push(`${where}.uid: not a decimal uid`);
  else if (BigInt(o.uid) >= 1n << 64n) errors.push(`${where}.uid: exceeds u64`);
  if (o.alt !== undefined) {
    if (!Array.isArray(o.alt)) errors.push(`${where}.alt: not an array`);
    else
      o.alt.forEach((a, i) => {
        if (typeof a !== 'string' || !UID_RE.test(a)) errors.push(`${where}.alt[${i}]: not a decimal uid`);
      });
  }
  if (o.rect !== undefined) {
    const rc = o.rect;
    const ok =
      Array.isArray(rc) &&
      rc.length === 4 &&
      rc.every((v) => typeof v === 'number' && v >= 0 && v <= 1) &&
      (rc[0] as number) + (rc[2] as number) <= 1 + 1e-9 &&
      (rc[1] as number) + (rc[3] as number) <= 1 + 1e-9 &&
      (rc[2] as number) > 0 &&
      (rc[3] as number) > 0;
    if (!ok) errors.push(`${where}.rect: expected [x, y, w, h] fractions inside 0..1`);
  }
  if (o.note !== undefined && typeof o.note !== 'string') errors.push(`${where}.note: not a string`);
  if (o.map !== undefined && typeof o.map !== 'string') errors.push(`${where}.map: not a string`);
  const allowed = new Set(['uid', 'alt', 'rect', 'note', 'map']);
  for (const k of Object.keys(o)) if (!allowed.has(k)) errors.push(`${where}: unknown field "${k}"`);
}

/** Validate a parsed known-icons file; returns a list of errors (empty = valid). */
export function validateKnownIcons(j: unknown): string[] {
  const errors: string[] = [];
  if (!j || typeof j !== 'object') return ['root: not an object'];
  const o = j as Record<string, unknown>;
  if (o.version !== 1) errors.push('version: must be 1');
  if (typeof o.build !== 'string' || !o.build) errors.push('build: missing');
  const keys = new Set<string>(ICON_KEYS);
  if (!o.icons || typeof o.icons !== 'object') errors.push('icons: not an object');
  else
    for (const [k, v] of Object.entries(o.icons)) {
      if (!keys.has(k)) errors.push(`icons.${k}: not an IconKey`);
      checkRef(`icons.${k}`, v, errors);
    }
  if (!o.mapArt || typeof o.mapArt !== 'object') errors.push('mapArt: not an object');
  else
    for (const [w, v] of Object.entries(o.mapArt)) {
      if (!UID_RE.test(w)) errors.push(`mapArt.${w}: key is not a decimal worldId`);
      checkRef(`mapArt.${w}`, v, errors);
    }
  if (o.unresolved !== undefined) {
    if (!Array.isArray(o.unresolved)) errors.push('unresolved: not an array');
    else
      for (const k of o.unresolved) {
        if (typeof k !== 'string' || !keys.has(k))
          errors.push(`unresolved: "${String(k)}" is not an IconKey`);
        else if (o.icons && typeof o.icons === 'object' && k in o.icons)
          errors.push(`unresolved: "${k}" is also mapped in icons`);
      }
  }
  for (const k of Object.keys(o))
    if (!['$comment', 'version', 'build', 'icons', 'mapArt', 'unresolved'].includes(k))
      errors.push(`root: unknown field "${k}"`);
  return errors;
}
