/**
 * Kill-feed weapon icons (unit 150). A replay's weapon hash is the uid of the weapon's GUI image object
 * (`0x87CE3D94`): the white silhouette of the game's kill feed (136×48, two tiers, BC3 in Y11S3). Verified on the
 * corpus: every kill's `weaponHash` of the Y10S4, Y11S1 and Y11S3 rounds resolves to one in the live index.
 *
 * `extractWeaponIcons` decodes the given uids into `<cacheDir>/ui/weapons/<uid>.png` (the caller passes the game
 * build's cache dir). Only image objects of icon size are written, so a hash that names something else (or a big
 * texture) never turns into a file.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Forge } from '../core/forge';
import { encodePng } from '../core/png';
import { decodeGuiImage, KIND_GUI_IMAGE, type ResolvedGuiImage, resolveGuiImage } from './gui';

/** Largest icon accepted (the kill-feed silhouettes are 136×48). */
export const WEAPON_ICON_MAX = { w: 1024, h: 512 };

export const WEAPON_ICON_DIR = 'ui/weapons';

export interface WeaponIconFile {
  w: number;
  h: number;
}

/** Decimal u64 with a non-zero digit. */
function isIconUid(u: unknown): u is string {
  return typeof u === 'string' && /^\d{1,20}$/.test(u) && /[1-9]/.test(u);
}

/**
 * Decode weapon icons into `<cacheDir>/ui/weapons/<uid>.png`. Returns the written (or already present) size per
 * uid, null for a uid that is not a decodable icon-sized GUI image object.
 */
export async function extractWeaponIcons(
  forge: Forge,
  uids: readonly string[],
  cacheDir: string,
): Promise<Record<string, WeaponIconFile | null>> {
  const out: Record<string, WeaponIconFile | null> = {};
  const dir = path.join(cacheDir, ...WEAPON_ICON_DIR.split('/'));
  for (const u of uids) {
    if (!isIconUid(u)) {
      out[String(u)] = null;
      continue;
    }
    let res: ResolvedGuiImage | undefined;
    try {
      res = resolveGuiImage(forge, u);
    } catch {
      res = undefined;
    }
    if (
      !res ||
      res.kind !== KIND_GUI_IMAGE ||
      res.width > WEAPON_ICON_MAX.w ||
      res.height > WEAPON_ICON_MAX.h
    ) {
      out[u] = null;
      continue;
    }
    const img = await decodeGuiImage(forge, res, 'largest').catch(() => undefined);
    if (!img) {
      out[u] = null;
      continue;
    }
    const file = path.join(dir, `${u}.png`);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmp, encodePng(img.rgba, img.width, img.height));
      fs.renameSync(tmp, file);
      out[u] = { w: img.width, h: img.height };
    } catch {
      // one icon that cannot be written (a locked file, a full disk) does not lose the others
      fs.rmSync(tmp, { force: true });
      out[u] = null;
    }
  }
  return out;
}
