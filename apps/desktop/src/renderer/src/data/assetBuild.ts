/**
 * The game build the current round's assets come from (phase 5): `round.build` (library service) names the
 * install or downloaded build that matches the replay's season; asset requests (`assets:ensureMapScene`,
 * `ensureCharacters`, `ensureGadgets`, `ensureAttachments`) carry it as `AssetBuildOptions` so an older-season
 * replay renders with that build's models instead of the live install's.
 *
 * `undefined` = the live install (main normalises a missing key and `live` the same way). Set by the engine
 * before it emits `round`, so systems reacting to the round already see the new build.
 */
import { type AssetBuildOptions, LIVE_BUILD_KEY, type RoundData } from '@r6/shared';
import { assetDemandToken } from './demand';

let current: string | undefined;

/** Build key a round's assets should come from: its resolved build when that is available and not the live one. */
export function roundBuildKey(round: RoundData | null | undefined): string | undefined {
  const b = round?.build;
  if (!b?.available || !b.buildKey || b.buildKey === LIVE_BUILD_KEY) return undefined;
  return b.buildKey;
}

/** Make `round`'s build current; returns true when it changed. */
export function setAssetBuild(round: RoundData | null | undefined): boolean {
  const next = roundBuildKey(round);
  if (next === current) return false;
  current = next;
  return true;
}

/** The current build key (undefined = live install). */
export function assetBuildKey(): string | undefined {
  return current;
}

/**
 * IPC options for the current build (undefined for the live install, so requests stay unchanged), plus the
 * player's demand token (unit 97, ./demand.ts).
 */
export function assetBuildOptions(key: string | undefined = current): AssetBuildOptions | undefined {
  const demand = assetDemandToken();
  if (!key && !demand) return undefined;
  return { ...(key ? { buildKey: key } : {}), ...(demand ? { demand } : {}) };
}

/** IPC options for a live-install request of the player (only its demand token, unit 97). */
export function liveAssetOptions(): AssetBuildOptions | undefined {
  const demand = assetDemandToken();
  return demand ? { demand } : undefined;
}

/** Cache-key prefix that separates per-build entries (`live` for the install). */
export function buildTag(key: string | undefined = current): string {
  return key ?? LIVE_BUILD_KEY;
}
