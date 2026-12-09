/**
 * Asset demand token of the player (unit 97). While the player is open, every `assets:ensure*` request carries
 * its token (`AssetBuildOptions.demand`, added by `assetBuildOptions`), so main knows which session waits for
 * which extraction job. Closing the player releases the token (`assets:releaseDemand`): jobs nobody else waits
 * for are dropped from the queue, and a running one finishes as cache warm-up unless the next replay needs
 * another asset of its kind (main/assets/service.ts `releaseDemand`).
 *
 * One token per player screen, not per round: the rounds of a match share the map and most operators, and the
 * engine keeps a same-map load going across a round switch without asking again.
 *
 * After the player closed, requests keep carrying its (released) token until the next player opens: a load
 * chain of the closed player that is still running (a fallback after its cancelled job) then starts no work in
 * main instead of a job nobody could release. Only the player's engine sends these requests.
 */

let current: string | undefined;
let seq = 0;

/** Start a demand session; it becomes the token of every asset request until the next session. */
export function beginAssetDemand(): string {
  current = `d${Date.now().toString(36)}-${(++seq).toString(36)}`;
  return current;
}

/** End a session: `release(token)` tells main (best-effort). */
export function endAssetDemand(token: string, release: (token: string) => void): void {
  try {
    release(token);
  } catch {
    /* best-effort */
  }
}

/** The player's token (the last one's after it closed), if a player was opened. */
export function assetDemandToken(): string | undefined {
  return current;
}
