/**
 * Load signals (unit 32): the raw progress the loading screen is computed from, in one store.
 *
 *  - `rounds`    `library:roundProgress` per round key (`roundKey(ref)`): cache / parse steps / transfer
 *  - `jobs`      latest `assets:progress` per job (`kind:key`): index, map scene, characters, sound builds
 *  - `mapScenes` `loadMapScene` per world id: ensure (may wait for a build) → manifest → ready / null / error
 *  - `map`       the engine map system's load of the current world (`mapLoadProgress`, called by
 *                engine/mapSystem.ts): fetch → textures → merge → compile → done / ghost / error
 *
 * Everything here is real progress reported by the code doing the work; nothing is estimated.
 */
import type { ExtractionProgress, JobKind, RoundLoadProgress } from '@r6/shared';
import { create } from 'zustand';
import { subscribe } from './events';

export interface RoundSignal extends RoundLoadProgress {
  /** Wall time of the last event (ms, performance.now()). */
  at: number;
  /**
   * Earlier finished requests for this round, oldest first (at most {@link MAX_EARLIER}): where each got the
   * round from and when it finished. Main also requests the launch round itself (its prefetch), and that
   * request can start after the player's finished; the player's round still came from the earlier one.
   */
  earlier?: readonly RoundDelivery[];
}

/** Where a finished request got the round from, and when it finished. */
export interface RoundDelivery {
  source?: RoundLoadProgress['source'];
  bytes?: number;
  at: number;
}

export interface JobSignal extends ExtractionProgress {
  at: number;
  /** When this job was first seen running (or first seen at all while it is still queued). */
  startedAt: number;
}

export interface MapSceneSignal {
  worldId: string;
  state: 'ensuring' | 'manifest' | 'ready' | 'unavailable' | 'error';
  error?: string;
  startedAt: number;
  at: number;
}

export interface MapLoadSignal {
  /** World being loaded (`override:<id>` for test scenes; undefined for a round without a map id). */
  worldId: string | undefined;
  /** Increments with every load the map system starts. */
  seq: number;
  state: 'loading' | 'done' | 'ghost' | 'error';
  /** Last loader phase: ensure | fetch | textures | merge | compile. */
  phase: string;
  done: number;
  total: number;
  /** Per-phase progress seen so far (phase → done/total). */
  phases: Record<string, { done: number; total: number }>;
  /** Readable line from the loader for the current phase (unit 98: bytes, the build step). */
  detail?: string;
  error?: string;
  startedAt: number;
  at: number;
}

export interface LoadSignals {
  rounds: Record<string, RoundSignal>;
  jobs: Record<string, JobSignal>;
  mapScenes: Record<string, MapSceneSignal>;
  map: MapLoadSignal | null;
}

export const useLoadSignals = create<LoadSignals>(() => ({ rounds: {}, jobs: {}, mapScenes: {}, map: null }));

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Key of a round ref (same as data/index.ts `roundKey`; duplicated to avoid an import cycle). */
export function refKey(ref: RoundLoadProgress['ref']): string {
  return 'mock' in ref
    ? `mock:${ref.mock}`
    : 'file' in ref
      ? `file:${ref.file}`
      : `${ref.matchId}#${ref.roundIndex}`;
}

export function jobKey(kind: JobKind, key?: string): string {
  return `${kind}:${key ?? ''}`;
}

const MAX_ROUNDS = 16;
const MAX_EARLIER = 4;
const MAX_JOBS = 48;

function trim<T extends { at: number }>(rec: Record<string, T>, max: number): Record<string, T> {
  const keys = Object.keys(rec);
  if (keys.length <= max) return rec;
  const keep = keys.sort((a, b) => rec[b].at - rec[a].at).slice(0, max);
  return Object.fromEntries(keep.map((k) => [k, rec[k]]));
}

export function applyRoundProgress(p: RoundLoadProgress): void {
  const key = refKey(p.ref);
  useLoadSignals.setState((s) => {
    const prev = s.rounds[key];
    const finished = !!prev && (prev.phase === 'done' || prev.phase === 'error');
    // late events of a finished request (e.g. a joined prefetch) never reopen it; a new request does
    if (finished && p.phase !== 'queued') return s;
    const t = now();
    if (!prev || finished) {
      const earlier =
        prev?.phase === 'done'
          ? [...(prev.earlier ?? []), { source: prev.source, bytes: prev.bytes, at: prev.at }].slice(
              -MAX_EARLIER,
            )
          : prev?.earlier;
      return { rounds: trim({ ...s.rounds, [key]: { ...p, at: t, earlier } }, MAX_ROUNDS) };
    }
    // several requests for one round (prefetch + player) share one load: never step backwards
    const next: RoundSignal =
      p.progress >= prev.progress || p.phase === 'error'
        ? {
            ...p,
            source: p.source ?? prev.source,
            bytes: p.bytes ?? prev.bytes,
            at: t,
            earlier: prev.earlier,
          }
        : { ...prev, at: t };
    return { rounds: trim({ ...s.rounds, [key]: next }, MAX_ROUNDS) };
  });
}

export function applyJobProgress(p: ExtractionProgress): void {
  const key = jobKey(p.kind, p.key);
  useLoadSignals.setState((s) => {
    const prev = s.jobs[key];
    const t = now();
    // restart the clock when a queued job starts running (a build's time excludes its wait in the queue)
    const same = prev && prev.jobId === p.jobId && !(prev.state === 'queued' && p.state !== 'queued');
    const startedAt = same ? prev.startedAt : t;
    return { jobs: trim({ ...s.jobs, [key]: { ...p, at: t, startedAt } }, MAX_JOBS) };
  });
}

let initialized = false;
/** Subscribe to the load events (idempotent; one shared bridge listener each). */
export function initLoadSignals(): void {
  if (initialized) return;
  initialized = true;
  subscribe('library:roundProgress', applyRoundProgress);
  subscribe('assets:progress', applyJobProgress);
}

/** An invoke rejection without Electron's "Error invoking remote method '…': Error: " wrapper. */
export function ipcErrorMessage(message: string): string {
  return message.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '');
}

/** Mark a round request as finished in the renderer (the IPC reply arrived) or failed. */
export function finishRound(key: string, error?: string): void {
  useLoadSignals.setState((s) => {
    const prev = s.rounds[key];
    const base: RoundSignal = prev ?? { ref: { mock: 0 }, phase: 'queued', progress: 0, at: now() };
    return {
      rounds: {
        ...s.rounds,
        [key]: error
          ? {
              ...base,
              phase: 'error',
              message: prev?.phase === 'error' && prev.message ? prev.message : ipcErrorMessage(error),
              at: now(),
            }
          : { ...base, phase: 'done', progress: 1, at: now() },
      },
    };
  });
}

/** `loadMapScene` bookkeeping (data/index.ts). */
export function trackMapScene(worldId: string, state: MapSceneSignal['state'], error?: string): void {
  useLoadSignals.setState((s) => {
    const prev = s.mapScenes[worldId];
    const t = now();
    const startedAt = state === 'ensuring' || !prev ? t : prev.startedAt;
    return { mapScenes: { ...s.mapScenes, [worldId]: { worldId, state, error, startedAt, at: t } } };
  });
}

let mapSeq = 0;
/**
 * Hook for the engine map system (engine/mapSystem.ts): one `begin` per load it starts, the loader's
 * `onProgress`, a `compile` step, `fail` when loading threw, and `end` when the map (or the ghost
 * fallback) is in the scene.
 */
export const mapLoadProgress = {
  begin(worldId: string | undefined): void {
    const t = now();
    useLoadSignals.setState({
      map: {
        worldId,
        seq: ++mapSeq,
        state: 'loading',
        phase: 'ensure',
        done: 0,
        total: 0,
        phases: {},
        startedAt: t,
        at: t,
      },
    });
  },
  progress(p: { phase: string; done: number; total: number; detail?: string }): void {
    useLoadSignals.setState((s) => {
      const m = s.map;
      if (m?.state !== 'loading') return s;
      return {
        map: {
          ...m,
          phase: p.phase,
          done: p.done,
          total: p.total,
          detail: p.detail,
          phases: { ...m.phases, [p.phase]: { done: p.done, total: p.total } },
          at: now(),
        },
      };
    });
  },
  fail(e: unknown): void {
    useLoadSignals.setState((s) =>
      s.map ? { map: { ...s.map, error: e instanceof Error ? e.message : String(e), at: now() } } : s,
    );
  },
  /** The load finished: `ghost` = the ghost map is shown instead of a scene. */
  end(ghost: boolean): void {
    useLoadSignals.setState((s) =>
      s.map ? { map: { ...s.map, state: ghost ? (s.map.error ? 'error' : 'ghost') : 'done', at: now() } } : s,
    );
  },
};

/** Reset (tests). */
export function resetLoadSignals(): void {
  useLoadSignals.setState({ rounds: {}, jobs: {}, mapScenes: {}, map: null });
}
