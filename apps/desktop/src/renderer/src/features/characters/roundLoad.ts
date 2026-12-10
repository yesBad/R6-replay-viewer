/**
 * Round operator load (unit 92): what the characters system waits for before it marks `characters` ready.
 *
 *   models   `assets:ensureCharacters` (extraction in the main process) → manifests → every GLB file
 *            (./assets.ts `loadRoundCharacters`, reporting to the tracker)
 *   anims    once the characters are ensured (the main process builds the library from the same forge
 *            index, starting it with ensureCharacters): `assets:ensureAnimLibrary` waits for that build,
 *            then the library is read (`AnimLibraryStore.refresh`). No polling of its URL and no 20 s retry
 *            gap, so a round is never revealed walking procedurally while the library can be built.
 *
 * `done` resolves when both are in or definitively failed. Safety caps end the wait failed-soft with a
 * reason, never while the load is visibly progressing: ENSURE_CAP_MS for the main process (its job shows
 * progress meanwhile), then STALL_MS without a manifest or file arriving while models load, or
 * MODELS_CAP_MS in all (the library build included). Whatever arrives later still replaces the stand-ins.
 * Progress and failures go to `setCharacterLoad` (./readiness.ts) while the load is the current one.
 */
import type { AnimLibrary, AnimLibraryEnsure, AssetBuildOptions, RoundData } from '@r6/shared';
import { invoke } from '../../bridge';
import { ipcErrorMessage } from '../../data';
import { assetBuildOptions, liveAssetOptions } from '../../data/assetBuild';
import { recordFallback } from '../diagnostics/fallbacks';
import type { AnimLibraryStore } from './anim';
import { locoLibraryComplete } from './animLoco';
import { type LoadedCharacter, loadRoundCharacters } from './assets';
import { isMockRound } from './mockMelee';
import { CharacterLoadTracker, heroNames, roundToken, setCharacterLoad } from './readiness';

/**
 * Extraction of the round's operators in the main process (its job shows progress meanwhile). A cold run on
 * the loaded 16-worker VM waited 4.5 min (2.5 min queued behind the map scene build).
 */
export const ENSURE_CAP_MS = 900_000;
/** Once the main process answered: no manifest or GLB file arrived for this long while models load. */
export const STALL_MS = 60_000;
/** Manifests, GLB files and the animation library once the main process answered, in all. */
export const MODELS_CAP_MS = 600_000;

export interface RoundLoadInput {
  round: RoundData;
  /** Heroes to load (not loaded yet and not known to be missing). */
  missing: string[];
  /** Failure entries of the round's other heroes, recorded when an earlier round loaded them. */
  carried: string[];
  /** An earlier round found the animation library unavailable, for this reason. */
  animKnownUnavailable?: string;
  /**
   * Unit 145: the game build the round's assets come from (undefined = the live install). Its own animation
   * library is read when it has one, else the live install's.
   */
  buildKey?: string;
  store: AnimLibraryStore;
  /** The load is still the characters system's current one (the round did not change). */
  current(): boolean;
  /**
   * The characters that loaded and each loaded hero's failure entries (also for a superseded round:
   * operators repeat within a match).
   */
  onModels(loaded: Map<string, LoadedCharacter>, failures: Map<string, string[]>): void;
  /** Test seams. */
  ensureAnimLibrary?: (opts?: AssetBuildOptions) => Promise<AnimLibraryEnsure>;
  loadCharacters?: typeof loadRoundCharacters;
  caps?: { ensureMs: number; stallMs: number; modelsMs: number };
}

export interface RoundLoad {
  tracker: CharacterLoadTracker;
  /**
   * The animation library wait: true when the library this round needs is in, false when it is not or the
   * load ended (capped) first.
   */
  anim: Promise<boolean>;
  /** Everything is in, failed, or capped. */
  done: Promise<'done' | 'failed'>;
}

/** The library a round needs: any for a mock round (its library has no locomotion), a complete one otherwise. */
export function animLibraryComplete(store: AnimLibraryStore, round: RoundData): boolean {
  return isMockRound(round) ? store.ready : locoLibraryComplete(store);
}

/**
 * Unit 145: the library in the store is the one a round of game build `buildKey` should play with: its build's
 * own, complete. Anything else (the live install's, or another build's) is asked for again, so a build whose
 * library is built later is picked up on its next round; main answers at once when nothing changed.
 */
export function animLibraryServes(store: AnimLibraryStore, round: RoundData, buildKey?: string): boolean {
  return animLibraryComplete(store, round) && store.serves(buildKey);
}

/**
 * Unit 123: why the library in the store can't serve a real round: the sections it lacks, its builder
 * version, the game build it was made from and the round's, and the builder's warnings (which machine or
 * clip was missing, read errors).
 */
export function animLibraryGap(lib: AnimLibrary | null | undefined, round: RoundData): string {
  if (!lib) return 'unreadable';
  const missing: string[] = [];
  if (!lib.locomotion?.length) missing.push('locomotion');
  if (!lib.deaths) missing.push('deaths');
  if (!lib.fp) missing.push('first person');
  const from = [`library v${lib.version}`];
  if (lib.gameBuild) from.push(`built from game build ${lib.gameBuild}`);
  if (round.header?.code) from.push(`round game build ${round.header.code}`);
  const w = lib.warnings?.length ? `: ${lib.warnings.join('; ')}` : '';
  return `out of date, without ${missing.join(', ') || 'nothing'} (${from.join(', ')})${w}`;
}

/**
 * Unit 145: a round of another game build reads that build's own animation library (its clips, melee and death
 * sets). Switch: `engine.experiment({ animBuildLibrary })`; off, every round reads the live install's (as before).
 */
export const ANIM_BUILD_DEFAULTS = { on: true };
export const animBuildFlags: { on: boolean } = { ...ANIM_BUILD_DEFAULTS };

export function setAnimBuildFlags(o: Record<string, unknown>): void {
  if (typeof o.animBuildLibrary === 'boolean') animBuildFlags.on = o.animBuildLibrary;
}

export function resetAnimBuildFlags(): void {
  animBuildFlags.on = ANIM_BUILD_DEFAULTS.on;
}

/** The switch as `engine.experiment` reports it. */
export function animBuildFlagState(): Record<string, unknown> {
  return { animBuildLibrary: animBuildFlags.on };
}

/** Unit 145: the live install's library stands in for game build `buildKey`'s, for `why` (logged, diagnostics). */
function noteLiveFallback(buildKey: string, why: string): void {
  console.info(
    `[characters] animation library of build ${buildKey} unavailable (${why}): using the live install's`,
  );
  recordFallback('animation', `library of build ${buildKey}`, "the live install's library", why);
}

/**
 * Ensure and read the animation library; never throws. Unit 145: a round of another game build (`buildKey`)
 * reads that build's library; when main has none for it, or it can't be read, the live install's. A library the
 * store already holds for the build main answered with is not read again.
 */
export async function ensureAnimations(
  store: AnimLibraryStore,
  round: RoundData,
  ensure: (opts?: AssetBuildOptions) => Promise<AnimLibraryEnsure>,
  buildKey?: string,
): Promise<{ ok: boolean; reason?: string }> {
  let reason: string | undefined;
  let served: string | undefined;
  try {
    const r = await ensure(buildKey ? assetBuildOptions(buildKey) : liveAssetOptions());
    if (!r.ready) reason = r.reason ?? 'not built';
    served = r.buildKey;
    if (buildKey && r.fallback) noteLiveFallback(buildKey, r.fallback);
  } catch (e) {
    reason = ipcErrorMessage(e instanceof Error ? e.message : String(e));
  }
  // nothing to read when the main process has none (a fetch of a missing file is a console 404)
  if (reason && !store.ready) {
    recordFallback('animation', 'library', 'procedural motion', reason); // unit 124
    return { ok: false, reason };
  }
  store.use(served);
  // unit 145: a build that falls back to the live library each round does not re-read it each round
  if (reason || !store.serves(served) || !animLibraryComplete(store, round)) await store.refresh();
  if (served && !store.serves(served)) {
    // main has the build's library but it can't be read: the live install's
    noteLiveFallback(served, 'its library could not be read');
    store.use(undefined);
    await store.refresh();
  } else if (!served && store.ready && store.libBuild !== undefined) {
    // the live library could not be read: the build's read last stays in use (better than procedural motion)
    recordFallback(
      'animation',
      'library',
      `the library of build ${store.libBuild}`,
      "the live install's library could not be read",
    );
  }
  if (animLibraryComplete(store, round)) return { ok: true };
  return { ok: false, reason: reason ?? animLibraryGap(store.ready ? store.lib : undefined, round) };
}

const duration = (ms: number) =>
  ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;

export function loadRound(o: RoundLoadInput): RoundLoad {
  const caps = o.caps ?? { ensureMs: ENSURE_CAP_MS, stallMs: STALL_MS, modelsMs: MODELS_CAP_MS };
  const animBuild = animBuildFlags.on ? o.buildKey : undefined; // unit 145
  // the stall cap restarts with every event once the main process answered, until the models settled
  // (the library build then has MODELS_CAP_MS: it reports no progress)
  let stall: ReturnType<typeof setTimeout> | undefined;
  const watchStall = () => {
    clearTimeout(stall);
    if (!tracker.ensured || tracker.isFinished || tracker.modelsSettled) return;
    stall = setTimeout(
      () => tracker.cap(`Operator models stalled: nothing loaded for ${duration(caps.stallMs)}`),
      caps.stallMs,
    );
  };
  const tracker: CharacterLoadTracker = new CharacterLoadTracker({
    round: roundToken(o.round),
    heroes: o.missing,
    name: heroNames(o.round),
    carried: o.carried,
    animReady: animLibraryServes(o.store, o.round, animBuild),
    animKnownUnavailable: o.animKnownUnavailable,
    onChange: (s) => {
      watchStall();
      if (o.current()) setCharacterLoad(s);
    },
  });
  if (o.current()) setCharacterLoad(tracker.signal());

  let ensured!: () => void;
  const ensuredP = new Promise<void>((r) => {
    ensured = r;
  });
  const timers: ReturnType<typeof setTimeout>[] = [];
  if (tracker.ensured) ensured();
  else
    timers.push(
      setTimeout(
        () =>
          !tracker.ensured &&
          tracker.cap(`Operator models still extracting after ${duration(caps.ensureMs)}`),
        caps.ensureMs,
      ),
    );
  void ensuredP.then(() => {
    watchStall();
    if (!tracker.isFinished)
      timers.push(
        setTimeout(
          () => tracker.cap(`Operator models still loading after ${duration(caps.modelsMs)}`),
          caps.modelsMs,
        ),
      );
  });
  void tracker.finished.then(() => {
    for (const t of timers) clearTimeout(t);
    clearTimeout(stall);
  });

  if (o.missing.length) {
    const load = o.loadCharacters ?? loadRoundCharacters;
    load(o.missing, {
      ensured: (refs, error) => {
        tracker.ensuredRefs(refs, error);
        ensured();
      },
      manifest: (hero, files, name) => tracker.manifest(hero, files, name),
      file: (hero, what, error) => tracker.file(hero, what, error),
      failed: (hero, reason) => tracker.heroFailed(hero, reason),
    })
      .catch((e) => {
        console.warn('[characters] asset load failed', e);
        return new Map<string, LoadedCharacter>();
      })
      .then((map) => {
        // whatever the loader did not report (it returned early) failed
        if (!tracker.ensured) tracker.ensuredRefs(undefined, 'the load stopped');
        ensured();
        tracker.settleAll('not loaded');
        o.onModels(map, tracker.failuresByHero());
      });
  }

  let animEnd!: (ok: boolean) => void;
  const anim = new Promise<boolean>((r) => {
    animEnd = r;
  });
  if (!tracker.animPending) animEnd(true);
  else {
    void ensuredP
      .then(() =>
        ensureAnimations(
          o.store,
          o.round,
          o.ensureAnimLibrary ?? ((opts) => invoke('assets:ensureAnimLibrary', opts)),
          animBuild,
        ),
      )
      .then((r) => {
        tracker.animDone(r.ok, r.reason);
        animEnd(r.ok);
      });
    // capped while the library is still pending: the wait is over (the loco poll's retries take over)
    void tracker.finished.then(() => {
      if (tracker.animPending) animEnd(false);
    });
  }
  return { tracker, anim, done: tracker.finished };
}
