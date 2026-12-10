/**
 * Unit 111: the round change's character view builds.
 *  - `keep` (`engine.experiment({ roundViewKeep })`): when the round's models arrive the views are built again
 *    for the players whose operator just loaded; a player whose view already shows the model, tier and team it
 *    would get keeps it.
 *  - `slice` (`engine.experiment({ roundViewSlice })`): those views are built a few per frame (the loading
 *    screen waits for them, warm-up `characterViews`) instead of all in the task the models arrive in.
 *  - `rigShare` (`engine.experiment({ rigShare })`): a rig's part bindings (joint drivers, bind and inverse bind
 *    matrices, grip curl, joint hashes) are derived once per model and shared read-only by its views, and its
 *    bones are plain records instead of `THREE.Bone` scene objects; proxy mannequins are shared per skeleton and
 *    part list, counted by the rigs that use them (./character.ts).
 *  - `proxyWarm` (`engine.experiment({ proxyWarm })`): the proxy rig's programs (main view and the sun shadow's
 *    depth pass) are compiled under the loading screen once per map and quality (./index.ts `warmProxyPrograms`).
 *    A round change shows a proxy for every player whose operator is not loaded yet, and the full shadow refresh
 *    of that frame drew the proxy's depth program for the first time, built and linked inside the shadow pass.
 * All of them build the same views (A/B timing).
 */
import type { Tier } from './pose';

export const roundViewFlags = { keep: true, slice: true, rigShare: true, proxyWarm: true };

/** What a kept view must match (`C`: the model, `M`: the team materials). */
export interface ViewIdentity<C = unknown, M = unknown> {
  index: number;
  character: C;
  tier: Tier;
  mats: M;
}

/** The parts of a built view `sameView` reads. */
export interface BuiltView {
  readonly tier: Tier;
  readonly character?: unknown;
  readonly mats: unknown;
  readonly root: { userData: Record<string, unknown> };
}

/** True when `prev` already is the view `want` describes (same player, model, tier and team materials). */
export function sameView(prev: BuiltView, want: ViewIdentity): boolean {
  return (
    prev.root.userData.playerIndex === want.index &&
    prev.character === want.character &&
    prev.tier === want.tier &&
    prev.mats === want.mats
  );
}

/**
 * Replace the entries `stale(i)` says are out of date, in order, until `deadline` (at least one per call).
 * True when none is left; false when the deadline stopped it (call again).
 */
export function replaceStale(
  n: number,
  stale: (i: number) => boolean,
  replace: (i: number) => void,
  deadline: number,
  now: () => number = () => performance.now(),
): boolean {
  for (let i = 0; i < n; i++) {
    if (!stale(i)) continue;
    replace(i);
    if (now() >= deadline) {
      for (let j = i + 1; j < n; j++) if (stale(j)) return false;
      return true;
    }
  }
  return true;
}

export interface SliceRun {
  /** Main-thread ms a slice may take (the work gets the deadline and decides what fits). */
  budgetMs: number;
  /** Queue the next slice (`afterNextFrame` in the app). */
  schedule(next: () => void): void;
  /** False once the run is superseded (a new round, a full rebuild, dispose): nothing more runs. */
  current(): boolean;
  /** The work threw: the run ends here (the caller recovers). */
  failed(e: unknown): void;
  /** The run finished (all work done, or failed); not called when superseded. */
  done(): void;
  now?(): number;
}

/** Run `work(deadline)` now and once per `schedule` until it returns true, the run is superseded or it throws. */
export function runSliced(work: (deadline: number) => boolean, o: SliceRun): void {
  const now = o.now ?? (() => performance.now());
  const step = () => {
    if (!o.current()) return;
    let finished: boolean;
    try {
      finished = work(now() + o.budgetMs);
    } catch (e) {
      if (o.current()) o.failed(e);
      finished = true;
    }
    if (!o.current()) return;
    if (finished) o.done();
    else o.schedule(step);
  };
  step();
}
