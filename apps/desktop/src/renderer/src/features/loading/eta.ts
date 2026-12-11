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
 *    progress first moved, blended in as more progress is seen; before that, expected × (1 - p). Unit 145: the
 *    rate runs to the progress's last change (a stage that moves in steps, like operator extraction per hero,
 *    is not slower between two steps), unless the pause grew past STALL_STEPS of its usual step time. A stage
 *    whose extraction job is queued has no rate: expected × (1 - p).
 *  - Pace (unit 145): how much slower than expected this machine runs the map scene build or the map load,
 *    measured from their rate; guessed durations (priors) of the other stages are scaled by it, and a scaled
 *    guess counts as known.
 *  - Overall: replay data, then the map scene build + map load alongside the operators (whichever takes
 *    longer; unit 145: operators whose extraction is queued behind the build come after it), then the
 *    equipment warm-up (unit 93: it compiles once the map is in), then the renderer gate. Background stages
 *    (sound) never count.
 *  - Confidence: at least CONFIDENT_SHARE of the time left comes from measured rates or history. The time
 *    is shown after CONFIDENT_FOR_MS of confidence and hidden after HIDE_AFTER_MS without.
 *  - Smoothing: once shown, the value counts down in real time and eases toward the estimate (quickly when
 *    the load runs ahead, slowly when it falls behind); its label only goes up when clearly behind. While
 *    hidden it follows the estimate as it is.
 */
import type { TimingEntry, TimingRecord } from './history';
import { type Stage, type StageId, WEIGHTS } from './stages';

export type EtaSource = 'done' | 'rate' | 'history' | 'paced' | 'prior';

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
/**
 * Unit 145: a stage that extracts its models first, without history (the stage in all: extraction, then the
 * files / shader groups). Measured on cold Chalet R04 loads (docs/units/145-load-robustness.md): operators 75 s at a
 * build pace of 1.7 and 54 s at 1.0; equipment 21 s and 28 s. The priors are those at pace 1.
 */
export const PRIOR_EXTRACT_MS: Partial<Record<StageId, number>> = {
  characters: 50_000,
  equipment: 25_000,
};
/**
 * Unit 145: the renderer gate after a cold map scene build compiles the new map's shaders ("Compiling shaders (2652
 * left)"): 23 s and 31 s measured, against 1.5 s on a warm load. Its own kind of work, `scene:cold`.
 */
export const PRIOR_SCENE_COLD_MS = 20_000;
/** Unit 145: a measured pace is kept within these bounds (a noisy early rate must not run away). */
export const PACE_MIN = 0.75;
export const PACE_MAX = 3;
/** Unit 145: a pause of this many usual step times means the stage really slowed down. */
export const STALL_STEPS = 3;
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
  /** Unit 145: this load builds the map scene (the renderer gate then compiles the new map's shaders). */
  coldMap?: boolean;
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
      if (st.state === 'pending') return undefined;
      // unit 145: gadget models or attachments extract first
      return st.weight === WEIGHTS.equipmentExtract ? 'extract' : 'load';
    case 'scene':
      return hints.coldMap ? 'cold' : 'settle';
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
    if (variant === 'extract') return { ms: PRIOR_EXTRACT_MS[id] ?? prior, source: 'prior' };
    if (id === 'scene' && variant === 'cold') return { ms: PRIOR_SCENE_COLD_MS, source: 'prior' };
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
  /** Unit 145: when the real progress last changed, and how often it changed since `movedAt`. */
  lastPAt?: number;
  steps?: number;
}

export interface StageEstimate {
  remainingMs: number;
  source: EtaSource;
  /** Best guess of the stage's whole duration (elapsed + remaining). */
  totalMs: number;
}

/**
 * Time left of one stage at `now`. `progress` is the stage's real progress (no easing). `pace` (unit 145): this
 * load's measured pace (`measurePace`); a guessed duration is scaled by it and then counts as known (`paced`).
 */
export function estimateStage(
  st: Stage,
  clock: StageClock,
  expected: Expected,
  now: number,
  pace?: number,
): StageEstimate {
  if (TERMINAL.has(st.state)) return { remainingMs: 0, source: 'done', totalMs: 0 };
  const paced = expected.source === 'prior' && pace !== undefined;
  const E = Math.max(1, paced ? expected.ms * pace : expected.ms);
  const src: EtaSource = paced ? 'paced' : expected.source;
  if (st.state === 'pending' || clock.startedAt === undefined)
    return { remainingMs: E, source: src, totalMs: E };
  const elapsed = Math.max(0, now - clock.startedAt);
  const p = st.progress;
  if (p === undefined) {
    // indeterminate: what is left of the expected time (past it, a quarter of it again: less sure)
    const left = E - elapsed;
    const remainingMs = left > 0 ? left : Math.max(500, 0.25 * E);
    return { remainingMs, source: left > 0 ? src : 'prior', totalMs: elapsed + remainingMs };
  }
  const q = Math.min(1, Math.max(0, p));
  // unit 145: an extraction job of the stage queued or running: its progress does not count the extraction (the
  // equipment stage sat at 87 % through 21 s of gadget extraction), so the time left is the expected time's share
  // the job still has, and there is no rate (its wait would read as a slow stage)
  const left = st.extractLeft !== undefined ? Math.max(1 - q, Math.min(1, st.extractLeft)) : 1 - q;
  const histRem = E * left;
  if (st.queued || st.extractLeft !== undefined)
    return { remainingMs: histRem, source: src, totalMs: elapsed + histRem };
  let w = 0;
  let rateRem = histRem;
  if (clock.movedAt !== undefined && clock.movedFrom !== undefined) {
    const moved = q - clock.movedFrom;
    const dt = now - clock.movedAt;
    if (moved > 0.005 && dt >= 300) {
      rateRem = steppedRemaining(q, moved, dt, clock, now);
      w = Math.min(1, moved / 0.2) * Math.min(1, dt / 1500);
    }
  }
  const remainingMs = Math.max(0, w * rateRem + (1 - w) * histRem);
  const source: EtaSource = w >= 0.5 ? 'rate' : src;
  return { remainingMs, source, totalMs: elapsed + remainingMs };
}

/**
 * Unit 145: time left at the measured rate. A stage that moves in steps (one per operator, per gadget batch)
 * pauses between them: up to the last change the rate is the progress over that time, and the pause since
 * counts down from it, until it grew past STALL_STEPS usual step times (then the pause counts in the rate:
 * the stage really slowed down). Without step bookkeeping: progress over the whole time since it first moved.
 */
export function steppedRemaining(
  q: number,
  moved: number,
  dt: number,
  clock: StageClock,
  now: number,
): number {
  const slow = ((1 - q) * dt) / moved;
  const last = clock.lastPAt;
  const steps = clock.steps ?? 0;
  if (last === undefined || clock.movedAt === undefined || steps < 1 || last <= clock.movedAt) return slow;
  const span = last - clock.movedAt;
  const since = Math.max(0, now - last);
  if (since > STALL_STEPS * (span / steps)) return slow;
  const atLast = ((1 - q) * span) / moved;
  // never below the remaining share of one usual step: the next change is still to come
  return Math.max(atLast - since, Math.min(atLast, span / steps) * 0.5);
}

/**
 * Unit 145: progress from which a stage's measured pace counts at all (PACE_FROM) and in full (PACE_FULL_AT; in
 * between it is eased in from 1).
 */
export const PACE_FROM = 0.3;
export const PACE_FULL_AT = 0.6;

/**
 * Unit 145: how much slower than expected this load runs (1 = as expected), from a stage whose rate is measured
 * (the map scene build; the map load when nothing was built): its measured total over its expected duration,
 * eased in from 1 until the stage is PACE_FULL_AT through (an early rate is noisy), within PACE_MIN…PACE_MAX.
 * Undefined while the stage has no measured rate or is less than PACE_FROM through.
 */
export function measurePace(m: {
  estimate: StageEstimate;
  expectedMs: number;
  progress?: number;
}): number | undefined {
  if (m.estimate.source !== 'rate' || m.expectedMs <= 0 || (m.progress ?? 0) < PACE_FROM) return undefined;
  const r = m.estimate.totalMs / m.expectedMs;
  const w = Math.min(1, Math.max(0, m.progress ?? 0) / PACE_FULL_AT);
  return Math.min(PACE_MAX, Math.max(PACE_MIN, 1 + (r - 1) * w));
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
  const building = stages.some((s) => s.id === 'build' && s.state === 'running');
  for (const st of stages) {
    if (!st.gate || st.background || ['round', 'build', 'map', 'equipment', 'scene'].includes(st.id))
      continue;
    // unit 145: an extraction queued while the map scene builds runs after the build (its job waits behind it)
    const p = st.queued && building ? add(part('build'), part(st.id)) : part(st.id);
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
  const build = stages.find((s) => s.id === 'build');
  const coldMap = !!build && stageVariant(build, { worldId }) === 'built';
  for (const st of stages) {
    if (!st.gate || st.state !== 'done' || st.startedAt === undefined || st.endedAt === undefined) continue;
    if (st.id === 'map' && st.note?.startsWith('Ghost map')) continue;
    if (st.id === 'map' && opts.mapStartedBefore && st.note !== 'Already loaded') continue;
    const variant = stageVariant(st, { roundSource, worldId, sameMap: opts.sameMap, coldMap });
    if (!variant) continue;
    const ms = Math.round(st.endedAt - st.startedAt);
    out[`${st.id}:${variant}`] = ms;
    if (PER_MAP.has(st.id) && worldId) out[`${st.id}:${variant}:${worldId}`] = ms;
  }
  return out;
}
