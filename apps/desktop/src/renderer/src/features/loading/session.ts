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
 * Unit 94: before the frame pacing, the scene gate waits for the map's lighting (GI bake, environment; a
 * failure continues with the default sun and sky and says so in the stage note), then asks the engine to
 * compile everything the scene can draw (`warmScene`), and waits until no warm-up (engine/warmups.ts:
 * viewmodels, decals, gadgets, the map's clipped programs, the sweep) and no gated program is pending, with
 * the counts in the stage detail. While the overlay is up, warm-ups may use the GPU harder (`setWarmLoading`).
 * Test hook: `__r6test.call('loading')` → `loadingTestState()`.
 */
import { create } from 'zustand';
import { useLoadSignals } from '../../data';
import { getEngine } from '../engine/Viewport3D';
import { warmFlags } from '../engine/warmFlags';
import { noteReveal, setWarmupLoading, warmupsByName } from '../engine/warmups';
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
  /** Frame pacing: when the last frame was drawn and when the last long frame ended (performance.now()). */
  frames(): { lastFrameAt: number; lastLongAt: number } | undefined;
  /**
   * Programs the engine still links before it draws what they are for (its program gate); the scene is not
   * settled while any are pending (at most COMPILE_CAP_MS).
   */
  compiling?(): number;
  /** The overlay covers the scene while the map loads: the engine may draw at a low rate. */
  holdRender?(on: boolean): void;
  /**
   * Unit 94: the map's lighting (GI bake + environment) is in; `error`: it failed (default sun and sky).
   * Undefined = nothing to wait for (no engine, switch off).
   */
  lighting?(): { ready: boolean; error?: string } | undefined;
  /** Unit 94: warm-up items still pending, by name (engine/warmups.ts). */
  warmups?(): Record<string, number>;
  /** Unit 94: compile everything the scene can draw (asked once per session, when the lighting is in). */
  warmScene?(): void;
  /** Unit 94: the overlay covers the scene: warm-ups may use the GPU harder. */
  setWarmLoading?(on: boolean): void;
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
/**
 * A gap this long between two updates (every TICK_MS) is a main-thread stall; COMPILE_CAP_MS counts without
 * it (no work moved meanwhile). The whole scene gate (lighting and warm-ups) never waits longer than
 * COMPILE_WALL_CAP_MS of wall time, stalls included.
 */
export const STALL_GAP_MS = 1_000;
export const COMPILE_WALL_CAP_MS = 120_000;
/** The scene gate holds the engine's frames while a long frame is this recent (see `settleState`). */
const HOLD_WINDOW_MS = 2_000;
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
  frames: () => (raf ? { lastFrameAt, lastLongAt } : undefined),
  compiling: () => getEngine()?.pendingPrograms() ?? 0,
  holdRender: (on) => getEngine()?.setLoadingHold(on),
  // a ghost map (no map scene) has no map lighting to wait for
  lighting: () => {
    const e = getEngine();
    return warmFlags.scene && e?.ctx.map ? e.lighting.loadState() : undefined;
  },
  warmups: () => (warmFlags.scene ? warmupsByName() : {}),
  warmScene: () => void getEngine()?.warmScene(),
  setWarmLoading: setWarmupLoading,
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
/** The scene sweep was asked for in this session (unit 94). */
let swept = false;
/** Most work items the scene gate has seen pending, and its progress so far (monotonic). */
let sceneMax = 0;
let sceneProgress = 0;
/** The scene gate waited for the lighting or warm-ups (unit 94); when it saw the lighting in; when all was done. */
let sceneWaited = false;
let lightingAt: number | undefined;
let workDoneAt: number | undefined;
/** The scene gate's last update, and the main-thread stalls since its cap started counting. */
let gateTickAt: number | undefined;
let stalledMs = 0;
/** The scene gate waits for warm-ups: the engine draws a few frames a second behind the overlay. */
let sceneHold = false;

/** Scene-gate work left (unit 94): the lighting, then programs and warm-up items. */
export interface SceneWork {
  lighting: boolean;
  lightingError?: string;
  programs: number;
  warmups: Record<string, number>;
  items: number;
}

function sceneWork(): SceneWork {
  const light = env.lighting?.();
  const warmups = env.warmups?.() ?? {};
  const programs = env.compiling?.() ?? 0;
  let items = programs;
  for (const n of Object.values(warmups)) items += n;
  return { lighting: !light || light.ready, lightingError: light?.error, programs, warmups, items };
}

/** The stage line while the scene gate waits: what for, with counts. */
export function sceneDetail(w: SceneWork): string {
  if (!w.lighting) return 'Loading map lighting';
  return w.items > 0 ? `Compiling shaders (${w.items} left)` : 'Compiling shaders';
}

/**
 * Frame pacing for the scene gate, which started running at `since`: settled after env.settleMs without a
 * long frame (a frame overdue right now counts as one: the main thread just came out of a stall). Unit 94:
 * first the lighting (COMPILE_CAP_MS from `since`), then the warm-ups (COMPILE_CAP_MS from when the lighting
 * was seen in); both caps leave out main-thread stalls (the first frames with the map's lighting took 11–220 s
 * on a loaded machine, and the sweep only starts after them), and both together stop at COMPILE_WALL_CAP_MS
 * from `since`. The frame pacing and its SETTLE_CAP_MS then count from when they were done.
 */
function settleState(t: number, since: number): NonNullable<StageInput['settle']> {
  if (settled) return settled;
  const fr = env.frames();
  const lastLong = fr
    ? Math.max(fr.lastLongAt, t - fr.lastFrameAt > LONG_FRAME_MS ? t : Number.NEGATIVE_INFINITY)
    : Number.NEGATIVE_INFINITY;
  const ms = Math.round(t - since);
  // `sceneWarm` off: master's gate (caps on wall time from the stage start)
  const unit94 = warmFlags.scene;
  if (unit94 && gateTickAt !== undefined && t - gateTickAt >= STALL_GAP_MS) stalledMs += t - gateTickAt;
  gateTickAt = t;
  let w = sceneWork();
  // the lighting first: a lighting change can rebuild programs, so the sweep comes after it (its own warm-up
  // item counts from the call on)
  if (w.lighting && lightingAt === undefined) {
    lightingAt = t;
    stalledMs = 0;
  }
  if (w.lighting && !swept) {
    swept = true;
    env.warmScene?.();
    w = sceneWork();
  }
  const note = w.lightingError ? `Default lighting (${w.lightingError})` : undefined;
  // programs still linking, warm-ups still running: what they are for is not ready yet (frames stay smooth
  // meanwhile)
  if (!w.lighting || w.items > 0) {
    sceneWaited = true;
    sceneMax = Math.max(sceneMax, w.items);
    if (w.lighting && sceneMax > 0) sceneProgress = Math.max(sceneProgress, 1 - w.items / sceneMax);
    const from = lightingAt ?? since;
    if (t - from - stalledMs >= COMPILE_CAP_MS || t - since >= COMPILE_WALL_CAP_MS) {
      settled = { state: 'timeout', ms, note };
    }
    // slow frames: the sweep and the other warm-ups get the main thread between two frames, as the map load
    // does. A frame of the whole map behind the overlay took 18–38 s on the loaded machine and left one 12 ms
    // compile slice per frame (real run new7: 270 of 3,074 items in 75 s). Fast frames are left alone (the
    // viewmodel and decal warm-ups step once per frame); the frame pacing below wants every frame.
    sceneHold = !settled && w.lighting && unit94 && t - lastLong < HOLD_WINDOW_MS;
    return settled ?? { state: 'waiting', detail: sceneDetail(w), progress: sceneProgress };
  }
  sceneHold = false;
  sceneProgress = 1;
  if (sceneWaited && unit94) workDoneAt ??= t;
  const from = workDoneAt ?? since;
  if (!fr || t - Math.max(from, lastLong) >= env.settleMs) settled = { state: 'settled', ms, note };
  else if (t - from >= SETTLE_CAP_MS) settled = { state: 'timeout', ms, note };
  return settled ?? { state: 'waiting', detail: 'Waiting for smooth frames', progress: 1 };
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
  swept = false;
  sceneMax = 0;
  sceneProgress = 0;
  sceneWaited = false;
  lightingAt = undefined;
  workDoneAt = undefined;
  gateTickAt = undefined;
  stalledMs = 0;
  sceneHold = false;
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
  env.setWarmLoading?.(false);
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

/** Recompute the session from its inputs (also called by the timer). */
export function update(): void {
  const cur = useLoading.getState();
  if (!cur.key) return;
  const t = env.now();
  const sig = useLoadSignals.getState();
  const round = sig.rounds[cur.key];
  const engine = env.engine();
  const attached = engine && feed.loaded && !!feed.round && env.engineRound() === feed.round;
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
    charactersReady: attached && env.featureReady('characters'),
    audioReady: attached && env.featureReady('audio'),
    since: cur.startedAt,
    settle: settled ?? { state: 'waiting' },
    latched: latchedStages(cur.stages),
  };
  let res = computeStages(input);
  // the scene gate: once it runs, decide from the lighting, the warm-ups and the frame pacing since it started
  // (this update included)
  const sceneRunning = res.stages.find((s) => s.id === 'scene')?.state === 'running';
  if (sceneRunning) {
    const since = cur.stages.find((s) => s.id === 'scene')?.startedAt ?? t;
    res = computeStages({ ...input, settle: settleState(t, since) });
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
  env.setWarmLoading?.(active && !fatal);
  // unit 94: what the scene gate saw when it let the round through (engine.warmups, e2e)
  if (ready && !cur.ready && !completed) {
    const w = sceneWork();
    noteReveal({ at: t, pending: w.items - w.programs, programs: w.programs, lighting: w.lighting });
  }
  // the overlay hides the scene until the map is in: the engine draws a few frames a second meanwhile, and
  // the map load gets the main thread and the GPU (and the scene gate's warm-ups, unit 94)
  const mapStage = stages.find((st) => st.id === 'map');
  const mapLoading = !!mapStage && !TERMINAL.has(mapStage.state);
  env.holdRender?.(active && !fatal && (mapLoading || (sceneHold && !ready)));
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
