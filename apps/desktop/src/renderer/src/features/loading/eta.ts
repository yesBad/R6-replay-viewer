/**
 * Time left (unit 96): per stage and overall, from the rate each stage makes progress at during this load,
 * blended with how long the same stage took in earlier loads (history.ts), and smoothed so the number on
 * screen counts down steadily instead of jumping. Pure functions; the session (session.ts) keeps the state.
 *
 *  - Expected duration of a stage: its history for this map and kind of work (a cold build, a cache hit, a
 *    same-map switch …), else across maps, else a built-in prior. Only a history for the kind of work this
 *    load does counts as known; a guess (a prior, or any record while the kind of work is not known yet)
 *    does not.
 *  - Running stage with real progress: remaining = (1 - p) / rate, the rate measured since the stage's
 *    progress first moved, blended in as more progress is seen; before that, expected × (1 - p).
 *  - Overall: replay data, then the map scene build + map load alongside the operators (whichever takes
 *    longer), then the equipment warm-up (unit 93: it compiles once the map is in), then the renderer gate.
 *    Background stages (sound) never count.
 *  - Confidence: at least CONFIDENT_SHARE of the time left comes from measured rates or history. The time
 *    is shown after CONFIDENT_FOR_MS of confidence and hidden after HIDE_AFTER_MS without.
 *  - Smoothing: once shown, the value counts down in real time and eases toward the estimate (quickly when
 *    the load runs ahead, slowly when it falls behind); its label only goes up when clearly behind. While
 *    hidden it follows the estimate as it is.
 */
import type { TimingEntry, TimingRecord } from './history';
import { type Stage, type StageId, WEIGHTS } from './stages';

export type EtaSource = 'done' | 'rate' | 'history' | 'prior';

/** Built-in durations (ms) when there is no history, from the unit 32 / 96 measurements (warm loads). */
export const PRIOR_MS: Partial<Record<StageId, number>> & { other: number } = {
  round: 1_000,
  build: 1_000,
  map: 12_000,
  characters: 5_000,
  /** Unit 93: the equipment items and their shader groups after the map (8-24 s measured on Chalet R04). */
  equipment: 10_000,
  scene: 1_500,
  other: 3_000,
};
/** A stage with nothing to do (the map is already loaded). */
const SHORT_MS = 300;
/** A cold map scene build without history (27-56 s measured, docs/units/96-loading-eta.md). */
export const PRIOR_BUILT_MS = 40_000;
/**
 * A same-map round switch's equipment without a record: the compiled groups are reused, only the new round's new
 * picks compile (0 s on the mock switch, unit 93). A guess, so it never makes the time left look certain.
 */
export const PRIOR_EQUIPMENT_SWITCH_MS = 2_000;
/** Stages whose duration depends on the map (history kept per world id). */
const PER_MAP: ReadonlySet<string> = new Set(['build', 'map', 'equipment', 'scene']);
const TERMINAL: ReadonlySet<string> = new Set(['done', 'failed', 'skipped']);

export const CONFIDENT_SHARE = 0.6;
export const CONFIDENT_FOR_MS = 800;
export const HIDE_AFTER_MS = 2_000;
/** Easing time constants of the shown value toward the estimate (ahead / behind schedule). */
const TAU_DOWN_MS = 1_500;
const TAU_UP_MS = 5_000;

export interface VariantHints {
  /** Where the round comes from (`RoundLoadProgress.source`), once known. */
  roundSource?: string;
  /** The round's map; unknown until the round arrived. */
  worldId?: string;
  /** The engine already shows this map (a same-map round switch keeps it). */
  sameMap?: boolean;
}

/** The kind of work a stage does in this load, or undefined while it is not known yet. */
export function stageVariant(st: Stage, hints: VariantHints = {}): string | undefined {
  switch (st.id) {
    case 'round':
      if (st.note === 'From memory cache') return 'cache';
      return hints.roundSource;
    case 'build':
      if (st.state === 'done') {
        if (st.note === 'Already loaded' || st.note === 'Already built') return 'loaded';
        if (st.note === 'From asset cache') return 'cached';
        return 'built';
      }
      if (!hints.worldId || st.state === 'skipped' || st.state === 'failed') return undefined;
      if (hints.sameMap) return 'loaded';
      if (st.detail === 'Map scene cached') return 'cached';
      return /^(Building|Indexing|Queued)/.test(st.detail ?? '') ? 'built' : undefined;
    case 'map':
      if (st.note === 'Already loaded') return 'loaded';
      if (st.state === 'running' || st.state === 'done') return 'load';
      return hints.worldId ? (hints.sameMap ? 'loaded' : 'load') : undefined;
    case 'characters':
      if (st.state === 'pending') return undefined;
      return st.weight === WEIGHTS.charactersExtract ? 'extract' : 'load';
    case 'equipment':
      // a same-map switch reuses the compiled groups (characters/equipment.ts), known before the stage starts
      if (hints.sameMap) return 'switch';
      return st.state === 'pending' ? undefined : 'load';
    case 'scene':
      return 'settle';
    default:
      return st.state === 'pending' ? undefined : 'run';
  }
}

export interface Expected {
  ms: number;
  /** `history` = a record of this kind of work (for this map when it matters); `prior` = a guess. */
  source: 'history' | 'prior';
}

function newest(timings: TimingRecord, match: (k: string) => boolean): TimingEntry | undefined {
  let best: TimingEntry | undefined;
  for (const [k, e] of Object.entries(timings)) if (match(k) && (!best || e.at > best.at)) best = e;
  return best;
}

/**
 * How long `st` is expected to take in total. `variant` undefined = the kind of work is not known yet: only a
 * guess then (a map seen before is assumed cached now, since a build is written to the cache).
 */
export function expectedDuration(
  st: Pick<Stage, 'id'>,
  variant: string | undefined,
  worldId: string | undefined,
  timings: TimingRecord,
): Expected {
  const id = st.id;
  const perMap = PER_MAP.has(id) && !!worldId;
  const prior = PRIOR_MS[id] ?? PRIOR_MS.other;
  if (variant) {
    const own = perMap ? timings[`${id}:${variant}:${worldId}`] : undefined;
    if (own) return { ms: own.ms, source: 'history' };
    const any = timings[`${id}:${variant}`];
    if (any) return { ms: any.ms, source: 'history' };
    // a same-map switch or a cache hit is short: known well enough without a record
    if (variant === 'loaded') return { ms: SHORT_MS, source: 'history' };
    if (id === 'equipment' && variant === 'switch') return { ms: PRIOR_EQUIPMENT_SWITCH_MS, source: 'prior' };
    if (variant === 'cached') return { ms: PRIOR_MS.build ?? prior, source: 'history' };
    if (id === 'build' && variant === 'built') return { ms: PRIOR_BUILT_MS, source: 'prior' };
    return { ms: prior, source: 'prior' };
  }
  const seen = perMap
    ? newest(timings, (k) => k.startsWith(`${id}:`) && k.endsWith(`:${worldId}`))
    : newest(timings, (k) => k.startsWith(`${id}:`) && k.split(':').length === 2);
  if (id === 'build') {
    // built before: its scene is in the cache now; never seen: it may need a cold build
    const cached = seen ? expectedDuration(st, 'cached', worldId, timings).ms : PRIOR_BUILT_MS;
    return { ms: cached, source: 'prior' };
  }
  return { ms: seen?.ms ?? prior, source: 'prior' };
}

/** Per-stage bookkeeping of the session for the rate. */
export interface StageClock {
  /** The stage started running (performance.now()). */
  startedAt?: number;
  /** When the stage's real progress first moved, and from which value. */
  movedAt?: number;
  movedFrom?: number;
}

export interface StageEstimate {
  remainingMs: number;
  source: EtaSource;
  /** Best guess of the stage's whole duration (elapsed + remaining). */
  totalMs: number;
}

/** Time left of one stage at `now`. `progress` is the stage's real progress (no easing). */
export function estimateStage(st: Stage, clock: StageClock, expected: Expected, now: number): StageEstimate {
  if (TERMINAL.has(st.state)) return { remainingMs: 0, source: 'done', totalMs: 0 };
  const E = Math.max(1, expected.ms);
  if (st.state === 'pending' || clock.startedAt === undefined)
    return { remainingMs: E, source: expected.source, totalMs: E };
  const elapsed = Math.max(0, now - clock.startedAt);
  const p = st.progress;
  if (p === undefined) {
    // indeterminate: what is left of the expected time (past it, a quarter of it again: less sure)
    const left = E - elapsed;
    const remainingMs = left > 0 ? left : Math.max(500, 0.25 * E);
    return { remainingMs, source: left > 0 ? expected.source : 'prior', totalMs: elapsed + remainingMs };
  }
  const q = Math.min(1, Math.max(0, p));
  const histRem = E * (1 - q);
  let w = 0;
  let rateRem = histRem;
  if (clock.movedAt !== undefined && clock.movedFrom !== undefined) {
    const moved = q - clock.movedFrom;
    const dt = now - clock.movedAt;
    if (moved > 0.005 && dt >= 300) {
      rateRem = ((1 - q) * dt) / moved;
      w = Math.min(1, moved / 0.2) * Math.min(1, dt / 1500);
    }
  }
  const remainingMs = Math.max(0, w * rateRem + (1 - w) * histRem);
  const source: EtaSource = w >= 0.5 ? 'rate' : expected.source;
  return { remainingMs, source, totalMs: elapsed + remainingMs };
}

export interface OverallEstimate {
  remainingMs: number;
  /** Share of the time left from rates and history (the rest is guessed). */
  known: number;
  confident: boolean;
}

/**
 * Time left until the loading screen goes: replay data → (map scene build + map) alongside the other gate
 * stages (operators) → equipment warm-up → renderer gate. Undefined when nothing is left to estimate.
 */
export function estimateOverall(
  stages: readonly Stage[],
  est: Partial<Record<string, StageEstimate>>,
): OverallEstimate | undefined {
  const part = (id: string) => {
    const e = est[id];
    if (!e) return { ms: 0, known: 0 };
    return { ms: e.remainingMs, known: e.source === 'prior' ? 0 : e.remainingMs };
  };
  const add = (a: { ms: number; known: number }, b: { ms: number; known: number }) => ({
    ms: a.ms + b.ms,
    known: a.known + b.known,
  });
  let branch = add(part('build'), part('map'));
  for (const st of stages) {
    if (!st.gate || st.background || ['round', 'build', 'map', 'equipment', 'scene'].includes(st.id))
      continue;
    const p = part(st.id);
    if (p.ms > branch.ms) branch = p;
  }
  const total = add(add(add(part('round'), branch), part('equipment')), part('scene'));
  if (!stages.some((s) => s.gate && !TERMINAL.has(s.state))) return undefined;
  const known = total.ms > 0 ? total.known / total.ms : 1;
  return { remainingMs: total.ms, known, confident: known >= CONFIDENT_SHARE };
}

/** A smoothed, gated time-left display. */
export interface EtaTrack {
  /** Smoothed time left (ms). */
  ms: number;
  at: number;
  shown: boolean;
  /** Seconds in the label (only goes up when clearly behind). */
  seconds: number;
  okSince?: number;
  badSince?: number;
}

/** Seconds as the label rounds them: whole seconds below 10 s, 5 s steps below 1 min, then 30 s / 1 min. */
export function quantizeSeconds(ms: number): number {
  const s = Math.max(0, ms) / 1000;
  if (s < 10) return Math.max(1, Math.ceil(s));
  if (s < 60) return Math.round(s / 5) * 5;
  if (s < 180) return Math.round(s / 30) * 30;
  return Math.round(s / 60) * 60;
}

/** Next state of a time-left display from the raw estimate at `now` (undefined estimate = nothing left). */
export function smoothEta(
  prev: EtaTrack | undefined,
  raw: { remainingMs: number; confident: boolean } | undefined,
  now: number,
): EtaTrack | undefined {
  if (!raw) return undefined;
  const dt = prev ? Math.max(0, now - prev.at) : 0;
  const base = prev ? Math.max(0, prev.ms - dt) : raw.remainingMs;
  const target = Math.max(0, raw.remainingMs);
  const tau = target < base ? TAU_DOWN_MS : TAU_UP_MS;
  // hidden: follow the estimate (a guess from before the map was known must not linger); shown: ease
  const ms = prev?.shown ? base + (target - base) * (1 - Math.exp(-dt / tau)) : target;
  const okSince = raw.confident ? (prev?.okSince ?? now) : undefined;
  const badSince = raw.confident ? undefined : (prev?.badSince ?? now);
  const shown = prev?.shown
    ? !(badSince !== undefined && now - badSince >= HIDE_AFTER_MS)
    : okSince !== undefined && now - okSince >= CONFIDENT_FOR_MS;
  const q = quantizeSeconds(ms);
  let seconds = q;
  if (prev?.shown && shown && q > prev.seconds) {
    // behind schedule: raise the label only when clearly past it (20 % and a step)
    const s = ms / 1000;
    seconds = s > prev.seconds * 1.2 + (prev.seconds < 10 ? 2 : 5) ? q : prev.seconds;
  }
  return { ms, at: now, shown, seconds, okSince, badSince };
}

/** Minutes in half-minute steps below 3 min ("1.5"), whole minutes above. */
function minutes(seconds: number): string {
  if (seconds >= 180) return String(Math.round(seconds / 60));
  const m = Math.round(seconds / 30) / 2;
  return Number.isInteger(m) ? String(m) : m.toFixed(1);
}

/** "about 12 s left", "about 1.5 min left", "almost done". */
export function formatEta(seconds: number): string {
  if (seconds <= 2) return 'almost done';
  if (seconds < 60) return `about ${seconds} s left`;
  return `about ${minutes(seconds)} min left`;
}

/** Short form for a stage row: "~12 s", "~1.5 min". */
export function formatEtaShort(seconds: number): string {
  if (seconds < 60) return `~${seconds} s`;
  return `~${minutes(seconds)} min`;
}

/** Durations to remember once the load is ready: key → ms (history.ts keys). */
export function stageTimings(
  stages: readonly (Stage & { startedAt?: number; endedAt?: number })[],
  worldId: string | undefined,
  roundSource?: string,
  opts: {
    /** The map load began before this load (a same-map switch while it ran): its time here is partial. */
    mapStartedBefore?: boolean;
    /** The engine already showed this map (a same-map switch: the equipment is recorded as `switch`). */
    sameMap?: boolean;
  } = {},
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const st of stages) {
    if (!st.gate || st.state !== 'done' || st.startedAt === undefined || st.endedAt === undefined) continue;
    if (st.id === 'map' && st.note?.startsWith('Ghost map')) continue;
    if (st.id === 'map' && opts.mapStartedBefore && st.note !== 'Already loaded') continue;
    const variant = stageVariant(st, { roundSource, worldId, sameMap: opts.sameMap });
    if (!variant) continue;
    const ms = Math.round(st.endedAt - st.startedAt);
    out[`${st.id}:${variant}`] = ms;
    if (PER_MAP.has(st.id) && worldId) out[`${st.id}:${variant}:${worldId}`] = ms;
  }
  return out;
}
