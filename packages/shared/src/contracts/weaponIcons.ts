/**
 * Kill-feed weapon icons (unit 150). A replay's weapon hash (`KillEvent.weaponHash`, the loadout's and the weapon
 * tracks' `weaponHash`) is the uid of the weapon's GUI image object (`0x87CE3D94`): the white silhouette the game
 * draws in its kill feed (136×48 in Y10S4 to Y11S3). The main process decodes them on demand from the round's game
 * build into `ui/weapons/<uid>.png` of that build's asset cache.
 */
import type { AssetBuildOptions, ImageEntry } from './assets';
import { buildCacheRel, buildCacheUrl } from './assets';
import type { U64 } from './common';

/** Cache-relative path of a weapon icon (`builds/<key>/…` for a build other than the live install). */
export function weaponIconRel(uid: U64, buildKey?: string): string {
  return buildCacheRel(buildKey, `ui/weapons/${uid}.png`);
}

/** r6asset URL of a weapon icon. */
export function weaponIconUrl(uid: U64, buildKey?: string): string {
  return buildCacheUrl(buildKey, `ui/weapons/${uid}.png`);
}

declare module './ipc' {
  interface IpcInvokeMap {
    /**
     * Unit 150: kill-feed icons of weapon hashes, decoded from the request's game build when missing (null = not a
     * GUI image in that build, no install, or the decode failed). Under R6_MOCK: original placeholder silhouettes.
     */
    'assets:weaponIcons': { args: [U64[], AssetBuildOptions?]; result: Record<U64, ImageEntry | null> };
  }
}
