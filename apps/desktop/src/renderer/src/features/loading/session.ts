/**
 * Loading session (unit 32): one per round the player opens. Combines the round request, the load
 * signals (data/loading.ts), the engine (has it attached this round?) and the readiness flags of the
 * characters / audio systems into the stage model (stages.ts), with per-stage timings and a monotonic
 * overall bar. Re-evaluated on every signal change and every 100 ms while anything is pending (the
 * readiness flags are not observable).
 *
 * Lifecycle: `beginLoading(key)` on open / round switch → `feedLoading(key, …)` as the round arrives →
 * `ready` (all gate stages finished) → `active` false (the overlay fades out). A failed parse keeps the
 * overlay up (fatal); a failed map build keeps it up with "continue without the map" (degraded), which
 * continues on its own after DEGRADED_CONTINUE_MS.
 * The last gate (`scene`) watches frame pacing (requestAnimationFrame) once everything else is done and
 * waits for SETTLE_MS without a frame longer than LONG_FRAME_MS (at most SETTLE_CAP_MS): the first frames
 * with a fresh map or new operators link shader programs synchronously (seconds on Outback).
 * Test hook: `__r6test.call('loading')` → `loadingTestState()`.
 */
import { create } from 'zustand';
import { useLoadSignals } from '../../data';
import { type CharacterLoadSignal, characterLoadSignal, roundToken } from '../characters/readiness';
import { getEngine } from '../engine/Viewport3D';
import { computeStages, type Stage, type StageId, type StageInput, type StageResult } from './stages';

export interface StageView extends Stage {
  /** performance.now() when the stage started running / finished. */
  startedAt?: number;
  endedAt?: number;
}

export interface LoadingSample {
  /** ms since the session began. */
  t: number;
  overall: number;
  phase: string;
}

export interface LoadingState {
  key: string | null;
  startedAt: number;
  /** The overlay is up (covers the viewport, HUD, controls). */
  active: boolean;
  ready: boolean;
  readyAt?: number;
  /** Weighted overall progress, never decreasing within a session. */
  overall: number;
  stages: StageView[];
  phaseText: string;
  fatal?: StageResult['fatal'];
  degraded?: StageResult['degraded'];
  /** When a degraded load continues by itself (performance.now()). */
  continueAt?: number;
  /** Overall progress over time (for tests / the report). */
  log: LoadingSample[];
}

export interface RoundFeed {
  loaded: boolean;
  error?: string;
  worldId?: string;
  heroes?: string[];
  /** The RoundData object (compared with the engine's round to know it is attached). */
  round?: unknown;
}

/** What the session reads from the app; replaced in tests. */
export interface LoadingEnv {
  now(): number;
  /** A 3D engine exists. */
  engine(): boolean;
  /** The round the engine currently runs. */
  engineRound(): unknown;
  featureReady(feature: string): boolean;
  /** Unit 92: the characters system's report of its current round's operator load. */
  charactersLoad?(): CharacterLoadSignal | null;
  /** Frame pacing: when the last frame was drawn and when the last long frame ended (performance.now()). */
  frames(): { lastFrameAt: number; lastLongAt: number } | undefined;
  /**
   * Programs the engine still links before it draws what they are for (its program gate); the scene is not
   * settled while any are pending (at most COMPILE_CAP_MS).
   */
  compiling?(): number;
  /** The overlay covers the scene while the map loads: the engine may draw at a low rate. */
  holdRender?(on: boolean): void;
  /** Smooth time needed after the other gates finished (0 in unit tests). */
  settleMs: number;
}

export const DEGRADED_CONTINUE_MS = 10_000;
/** A frame longer than this counts as a stall. */
export const LONG_FRAME_MS = 250;
/** Smooth frames needed before the overlay goes. */
export const SETTLE_MS = 500;
/** Never wait longer than this for smooth frames (slow GPU, hidden window). */
export const SETTLE_CAP_MS = 8_000;
/** Never wait longer than this for pending programs (they draw once linked; nothing stalls meanwhile). */
export const COMPILE_CAP_MS = 30_000;
const TICK_MS = 100;
const MAX_LOG = 600;
/** Samples closer than this with the same kind of phase text replace the previous one. */
const LOG_STEP_MS = 250;

/** The progress log: one sample per phase change (ignoring counters) or per LOG_STEP_MS, never more than MAX_LOG. */
export function appendSample(log: LoadingSample[], next: LoadingSample): LoadingSample[] {
  const last = log[log.length - 1];
  if (!last) return [next];
  if (last.overall === next.overall && last.phase === next.phase) return log;
  const kind = (p: string) => p.replace(/\d+/g, '#');
  const prev = log[log.length - 2];
  // fold a burst of counter updates into the newest sample (the first one of the burst stays)
  if (
    prev &&
    kind(prev.phase) === kind(next.phase) &&
    kind(last.phase) === kind(next.phase) &&
    next.t - prev.t < LOG_STEP_MS
  ) {
    return [...log.slice(0, -1), next];
  }
  return [...log, next].slice(-MAX_LOG);
}

const perfNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// ── frame pacing (requestAnimationFrame while a session is pending) ──
let raf = 0;
let lastFrameAt = 0;
let lastLongAt = Number.NEGATIVE_INFINITY;
function startFrames(): void {
  if (raf || typeof requestAnimationFrame !== 'function') return;
  lastFrameAt = perfNow();
  const loop = (t: number) => {
    if (t - lastFrameAt > LONG_FRAME_MS) lastLongAt = t;
    lastFrameAt = t;
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
}
function stopFrames(): void {
  if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
  raf = 0;
}

const defaultEnv: LoadingEnv = {
  now: perfNow,
  engine: () => !!getEngine(),
  engineRound: () => getEngine()?.ctx.round,
  featureReady: (f) => (typeof window !== 'undefined' ? !!window.__r6test?.isReady(f) : false),
  charactersLoad: characterLoadSignal,
  frames: () => (raf ? { lastFrameAt, lastLongAt } : undefined),
  compiling: () => getEngine()?.pendingPrograms() ?? 0,
  holdRender: (on) => getEngine()?.setLoadingHold(on),
  settleMs: SETTLE_MS,
};
let env: LoadingEnv = defaultEnv;

/** Override parts of the environment (the player wires the engine; tests inject everything). */
export function setLoadingEnv(patch: Partial<LoadingEnv>): void {
  env = { ...env, ...patch };
}
export function resetLoadingEnv(): void {
  env = defaultEnv;
}

const idle = (): LoadingState => ({
  key: null,
  startedAt: 0,
  active: false,
  ready: false,
  overall: 0,
  stages: [],
  phaseText: '',
  log: [],
});

export const useLoading = create<LoadingState>(idle);

let feed: RoundFeed = { loaded: false };
let timer: ReturnType<typeof setInterval> | undefined;
let unsubSignals: (() => void) | undefined;
let dismissed = false;
/** The scene gate's result once reached (kept for the session). */
let settled: StageInput['settle'];

/**
 * Frame pacing for the scene gate, which started running at `since`: settled after env.settleMs without a
 * long frame (a frame overdue right now counts as one: the main thread just came out of a stall).
 */
function settleState(t: number, since: number): NonNullable<StageInput['settle']> {
  if (settled) return settled;
  const fr = env.frames();
  const lastLong = fr
    ? Math.max(fr.lastLongAt, t - fr.lastFrameAt > LONG_FRAME_MS ? t : Number.NEGATIVE_INFINITY)
    : Number.NEGATIVE_INFINITY;
  const ms = Math.round(t - since);
  // programs still linking: what they draw is not on screen yet (frames stay smooth meanwhile)
  if ((env.compiling?.() ?? 0) > 0) {
    if (t - since >= COMPILE_CAP_MS) settled = { state: 'timeout', ms };
    return settled ?? { state: 'waiting' };
  }
  if (!fr || t - Math.max(since, lastLong) >= env.settleMs) settled = { state: 'settled', ms };
  else if (t - since >= SETTLE_CAP_MS) settled = { state: 'timeout', ms };
  return settled ?? { state: 'waiting' };
}

function stopTimer(): void {
  stopFrames();
  if (timer) clearInterval(timer);
  timer = undefined;
  unsubSignals?.();
  unsubSignals = undefined;
}

function startTimer(): void {
  startFrames();
  if (!timer) timer = setInterval(update, TICK_MS);
  unsubSignals ??= useLoadSignals.subscribe(() => update());
}

/** Start (or keep) the session for `key`. A different key starts over. */
export function beginLoading(key: string): void {
  const cur = useLoading.getState();
  if (cur.key === key && (cur.active || cur.ready)) return;
  feed = { loaded: false };
  dismissed = false;
  settled = undefined;
  const t = env.now();
  useLoading.setState({ ...idle(), key, startedAt: t, active: true });
  startTimer();
  update();
}

/** New facts about the session's round (ignored for another key). */
export function feedLoading(key: string, f: RoundFeed): void {
  if (useLoading.getState().key !== key) return;
  feed = { ...feed, ...f };
  update();
}

/** Continue without the failed stage (degraded) — the ghost map is already in place. */
export function dismissLoading(): void {
  dismissed = true;
  update();
}

/** The player closed (or switched away): stop tracking. */
export function endLoading(key?: string): void {
  if (key !== undefined && useLoading.getState().key !== key) return;
  stopTimer();
  useLoading.setState(idle());
}

function sameStages(a: StageView[], b: StageView[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.state !== y.state ||
      x.progress !== y.progress ||
      x.detail !== y.detail ||
      x.note !== y.note ||
      x.error !== y.error ||
      x.weight !== y.weight ||
      x.startedAt !== y.startedAt ||
      x.endedAt !== y.endedAt
    )
      return false;
  }
  return true;
}

const TERMINAL = new Set(['done', 'failed', 'skipped']);

/** Gate stages that finished (done / failed) in this session: they keep that state (stages.ts `latched`). */
function latchedStages(stages: StageView[]): Partial<Record<StageId, Stage>> {
  const out: Partial<Record<StageId, Stage>> = {};
  for (const st of stages) if (st.gate && (st.state === 'done' || st.state === 'failed')) out[st.id] = st;
  return out;
}

/** The characters system's report when it is for `round` (the session's round). */
function charactersLoadOf(round: unknown): CharacterLoadSignal | undefined {
  const s = env.charactersLoad?.();
  return s && round && typeof round === 'object' && s.round === roundToken(round) ? s : undefined;
}

/** Recompute the session from its inputs (also called by the timer). */
export function update(): void {
  const cur = useLoading.getState();
  if (!cur.key) return;
  const t = env.now();
  const sig = useLoadSignals.getState();
  const round = sig.rounds[cur.key];
  const engine = env.engine();
  const attached = engine && feed.loaded && !!feed.round && env.engineRound() === feed.round;
  const charactersLoad = attached ? charactersLoadOf(feed.round) : undefined;
  const input: StageInput = {
    roundLoaded: feed.loaded,
    roundError: feed.error,
    roundSignal: round,
    worldId: feed.worldId,
    heroes: feed.heroes ?? [],
    engine,
    attached,
    mapScene: feed.worldId ? sig.mapScenes[feed.worldId] : undefined,
    map: sig.map,
    jobs: sig.jobs,
    // unit 92: the flag alone may still be the previous round's (systems that react to the round before the
    // characters system update the signals synchronously): with the report, it must be this round's, finished
    charactersReady:
      attached &&
      env.featureReady('characters') &&
      (!env.charactersLoad || (charactersLoad !== undefined && charactersLoad.state !== 'loading')),
    charactersLoad,
    audioReady: attached && env.featureReady('audio'),
    since: cur.startedAt,
    settle: settled ?? { state: 'waiting' },
    latched: latchedStages(cur.stages),
  };
  let res = computeStages(input);
  // the scene gate: once it runs, decide from the frame pacing since it started (this update included)
  const sceneRunning = res.stages.find((s) => s.id === 'scene')?.state === 'running';
  if (sceneRunning) {
    const since = cur.stages.find((s) => s.id === 'scene')?.startedAt ?? t;
    const st = settleState(t, since);
    if (st.state !== 'waiting') res = computeStages({ ...input, settle: st });
  }
  // A completed session (ready, loading screen gone) stays complete: later engine work (a map reload after
  // a quality change or a restored GL context, test hooks) never brings the loading screen back. Its gate
  // stages are frozen; background stages (sound) keep updating for the chip.
  const completed = cur.ready && !cur.active;
  const prev = new Map<StageId, StageView>(cur.stages.map((s) => [s.id, s]));
  const stages: StageView[] = res.stages.map((s) => {
    const p = prev.get(s.id);
    if (completed && s.gate && p) return p;
    const running = s.state !== 'pending';
    const startedAt = p?.startedAt ?? (s.id === 'round' ? cur.startedAt : running ? t : undefined);
    const endedAt = TERMINAL.has(s.state) ? (p?.endedAt ?? t) : undefined;
    return { ...s, startedAt, endedAt };
  });
  const ready = completed || res.ready;
  const fatal = completed ? undefined : res.fatal;
  const degraded = completed ? cur.degraded : res.degraded;
  const phaseText = completed
    ? (stages.find((s) => s.state === 'running')?.detail ?? 'Ready')
    : res.phaseText;
  const overall = completed ? 1 : Math.max(cur.overall, res.overall);
  const readyAt = ready ? (cur.readyAt ?? t) : undefined;
  let continueAt = cur.continueAt;
  if (ready && degraded && continueAt === undefined) continueAt = t + DEGRADED_CONTINUE_MS;
  const holdForDegraded =
    !completed && !!degraded && !dismissed && (continueAt === undefined || t < continueAt);
  const active = !completed && (!!fatal || !ready || holdForDegraded);
  // the overlay hides the scene until the map is in: the engine draws a few frames a second meanwhile, and
  // the map load gets the main thread and the GPU
  const mapStage = stages.find((st) => st.id === 'map');
  env.holdRender?.(active && !fatal && !!mapStage && !TERMINAL.has(mapStage.state));
  const log = appendSample(cur.log, { t: Math.round(t - cur.startedAt), overall, phase: phaseText });
  const changed =
    active !== cur.active ||
    ready !== cur.ready ||
    overall !== cur.overall ||
    phaseText !== cur.phaseText ||
    fatal?.message !== cur.fatal?.message ||
    degraded?.message !== cur.degraded?.message ||
    continueAt !== cur.continueAt ||
    !sameStages(stages, cur.stages);
  if (changed)
    useLoading.setState({
      active,
      ready,
      readyAt,
      overall,
      stages,
      phaseText,
      fatal,
      degraded,
      continueAt,
      log,
    });
  // keep ticking while the overlay is up or a background stage (sound) still runs
  const pending = active || stages.some((s) => !TERMINAL.has(s.state) && s.state !== 'pending');
  if (!pending && !fatal) stopTimer();
}

/** `__r6test.call('loading')`. */
export function loadingTestState() {
  const s = useLoading.getState();
  const t = env.now();
  return {
    key: s.key,
    active: s.active,
    ready: s.ready,
    overall: s.overall,
    phaseText: s.phaseText,
    fatal: s.fatal,
    degraded: s.degraded,
    elapsedMs: s.key ? Math.round((s.readyAt ?? t) - s.startedAt) : 0,
    /** Session start and ready time on the performance.now() clock (for frame timing in e2e). */
    startedAt: Math.round(s.startedAt),
    readyAt: s.readyAt === undefined ? undefined : Math.round(s.readyAt),
    stages: s.stages.map((st) => ({
      id: st.id,
      label: st.label,
      state: st.state,
      progress: st.progress,
      detail: st.detail,
      note: st.note,
      error: st.error,
      gate: st.gate,
      background: !!st.background,
      weight: st.weight,
      elapsedMs: st.startedAt !== undefined ? Math.round((st.endedAt ?? t) - st.startedAt) : undefined,
    })),
    log: s.log,
  };
}
