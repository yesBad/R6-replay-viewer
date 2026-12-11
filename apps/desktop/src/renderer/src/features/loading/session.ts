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
 * Shown progress (unit 96): a stage's bar never moves back while it runs, and during a step that reports
 * nothing until it ends (the stage's `ceiling`) it eases toward that step's end over the step's expected
 * time, never reaching it. Time left (eta.ts) comes from this load's rates and earlier loads' timings
 * (history.ts, recorded when a load is ready).
 * Unit 94: before the frame pacing, the scene gate waits for the map's lighting (GI bake, environment; a
 * failure continues with the default sun and sky and says so in the stage note), then asks the engine to
 * compile everything the scene can draw (`warmScene`), and waits until no warm-up (engine/warmups.ts:
 * viewmodels, decals, gadgets, the map's clipped programs, the sweep) and no gated program is pending, with
 * the counts in the stage detail. While the overlay is up, warm-ups may use the GPU harder (`setWarmLoading`).
 * Test hook: `__r6test.call('loading')` → `loadingTestState()`.
 */
import { create } from 'zustand';
import { useLoadSignals } from '../../data';
import { type AudioWarmSignal, getAudioWarm, setAudioHold } from '../audio/warm';
import { type CharacterLoadSignal, characterLoadSignal, roundToken } from '../characters/readiness';
import { getEngine } from '../engine/Viewport3D';
import { warmFlags } from '../engine/warmFlags';
import { noteReveal, setWarmupLoading, warmupsByName } from '../engine/warmups';
import { type EquipmentSignal, equipmentSignal } from '../equipment/progress';
import {
  type EtaTrack,
  estimateOverall,
  estimateStage,
  expectedDuration,
  formatEta,
  measurePace,
  type StageClock,
  type StageEstimate,
  smoothEta,
  stageTimings,
  stageVariant,
} from './eta';
import { readTimings, recordTimings } from './history';
import {
  computeStages,
  deliveredBy,
  overallOf,
  type Stage,
  type StageId,
  type StageInput,
  type StageResult,
} from './stages';

export interface StageView extends Stage {
  /** performance.now() when the stage started running / finished. */
  startedAt?: number;
  endedAt?: number;
  /** Time left shown for the stage (seconds, smoothed), when confident. */
  etaSeconds?: number;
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
  /** Time left until the loading screen goes (seconds, smoothed), when confident; undefined = not shown. */
  etaSeconds?: number;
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
  /** The audio system's warm window when it runs `round` (unit 95). */
  audioWarm?(round: unknown): AudioWarmSignal | undefined;
  /** The overlay holds playback of the attached round: audio keeps its context running (unit 95). */
  holdAudio?(on: boolean): void;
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
  /**
   * Unit 93: the equipment prefetch of a round (null: not started for it yet). Absent: not tracked (the
   * Equipment stage is skipped).
   */
  equipment?(round: unknown): EquipmentSignal | null;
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
/** A step without reports eases at most this far toward its end (the rest when it reports). */
export const CREEP_MAX = 0.9;
/** Shortest easing time of a silent step (ms). */
const CREEP_MIN_MS = 400;
/** A stage's own time left is shown from this many seconds up. */
const STAGE_ETA_MIN_S = 3;
/**
 * Stages that stay without measurable progress until they finish (frame pacing; the operators' model loads):
 * the overall bar eases through their share over their expected time. Not the map scene stage: its "Checking
 * map cache" turns into a build with real progress from 0.
 */
const EASED_STAGES: ReadonlySet<StageId> = new Set(['scene', 'characters']);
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
  charactersLoad: characterLoadSignal,
  frames: () => (raf ? { lastFrameAt, lastLongAt } : undefined),
  compiling: () => getEngine()?.pendingPrograms() ?? 0,
  holdRender: (on) => getEngine()?.setLoadingHold(on),
  audioWarm: (round) => {
    const w = getAudioWarm();
    return w.round === round ? w : undefined;
  },
  holdAudio: setAudioHold,
  // a ghost map (no map scene) has no map lighting to wait for
  lighting: () => {
    const e = getEngine();
    return warmFlags.scene && e?.ctx.map ? e.lighting.loadState() : undefined;
  },
  warmups: () => (warmFlags.scene ? warmupsByName() : {}),
  warmScene: () => void getEngine()?.warmScene(),
  setWarmLoading: setWarmupLoading,
  settleMs: SETTLE_MS,
  equipment: equipmentSignal,
};
let env: LoadingEnv = defaultEnv;

/** Override parts of the environment (the player wires the engine; tests inject everything). */
export function setLoadingEnv(patch: Partial<LoadingEnv>): void {
  env = { ...env, ...patch };
}
export function resetLoadingEnv(): void {
  env = defaultEnv;
  lastWorld = undefined;
  worldGuess = undefined;
}

// every optional field is listed: `setState` merges, and a round must not inherit the last one's (a held
// `continueAt` would keep the next degraded load from ever continuing by itself)
const idle = (): LoadingState => ({
  key: null,
  startedAt: 0,
  active: false,
  ready: false,
  readyAt: undefined,
  overall: 0,
  stages: [],
  phaseText: '',
  fatal: undefined,
  degraded: undefined,
  continueAt: undefined,
  log: [],
});

export const useLoading = create<LoadingState>(idle);

let feed: RoundFeed = { loaded: false };
/** The previous session's match and map: the rounds of a match share their map. */
let lastWorld: { match: string; worldId: string } | undefined;
/**
 * The map this session's round is on, guessed before the round arrives: a round switch inside the match keeps
 * the map, so the time left can use that map's history while the round still parses (unit 96).
 */
let worldGuess: string | undefined;
/** The match part of a round key (`<match>#<round>`); undefined for keys without one (mock, file). */
const matchOf = (key: string): string | undefined => {
  if (key.startsWith('file:') || key.startsWith('mock:')) return undefined; // a path may hold a '#'
  const i = key.lastIndexOf('#');
  return i > 0 ? key.slice(0, i) : undefined;
};
/** Keep the current session's match and map for the next session (a switch ends this one first). */
function rememberWorld(): void {
  // the round's own match id (a round opened by file or as `mock:<n>` has no match in its key)
  const own = (feed.round as { matchId?: unknown } | undefined)?.matchId;
  const key = useLoading.getState().key;
  const match = typeof own === 'string' && own ? own : key ? matchOf(key) : undefined;
  if (match && feed.worldId) lastWorld = { match, worldId: feed.worldId };
}
let timer: ReturnType<typeof setInterval> | undefined;
let unsubSignals: (() => void) | undefined;
let dismissed = false;
/** The user asked to keep a degraded load on screen (reading the failure, copying diagnostics; unit 108). */
let held = false;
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

/** Per-stage rate / easing bookkeeping of the session. */
interface Clock extends StageClock {
  /** Real progress last seen and when it last changed. */
  lastP?: number;
  lastPAt?: number;
  /** Ceiling of the step running now and when that step started (progress or ceiling changed). */
  ceiling?: number;
  stepAt?: number;
}
let clocks = new Map<StageId, Clock>();
let etaOverall: EtaTrack | undefined;
/**
 * Unit 145: this load's pace, as last measured (it stays once the build and the map are done), and the stage it
 * came from: the map scene build when it was built, else the map load.
 */
let loadPace: number | undefined;
let paceFrom: 'build' | 'map' | undefined;
let etaStages = new Map<StageId, EtaTrack>();
/** This load's timings went into the history. */
let recorded = false;

function resetSessionState(): void {
  clocks = new Map();
  etaOverall = undefined;
  etaStages = new Map();
  loadPace = undefined;
  paceFrom = undefined;
  recorded = false;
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
  rememberWorld();
  const match = matchOf(key);
  worldGuess = match && lastWorld?.match === match ? lastWorld.worldId : undefined;
  feed = { loaded: false };
  dismissed = false;
  held = false;
  settled = undefined;
  resetSessionState();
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

/**
 * Keep a degraded load on screen until the user continues ("Watch without map"): stops the countdown, e.g. while
 * they read the failure or copy its diagnostics.
 */
export function holdLoading(): void {
  held = true;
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
  rememberWorld();
  env.holdAudio?.(false);
  env.setWarmLoading?.(false);
  stopTimer();
  resetSessionState();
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
      x.endedAt !== y.endedAt ||
      x.etaSeconds !== y.etaSeconds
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
    equipment: env.equipment ? (attached ? env.equipment(feed.round) : null) : undefined,
    audioWarm: attached ? env.audioWarm?.(feed.round) : undefined,
    since: cur.startedAt,
    settle: settled ?? { state: 'waiting' },
    latched: latchedStages(cur.stages),
    previous: Object.fromEntries(cur.stages.map((st) => [st.id, st])),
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
  const timed: StageView[] = res.stages.map((s) => {
    const p = prev.get(s.id);
    if (completed && s.gate && p) return p;
    const running = s.state !== 'pending';
    const startedAt = p?.startedAt ?? (s.id === 'round' ? cur.startedAt : running ? t : undefined);
    const endedAt = TERMINAL.has(s.state) ? (p?.endedAt ?? t) : undefined;
    return { ...s, startedAt, endedAt };
  });
  // time left and shown progress (eased silent steps, never backwards)
  // before the round arrives, a switch inside the match is on the match's map (estimates only)
  const worldId = feed.worldId ?? worldGuess;
  const hints = {
    roundSource: deliveredBy(round, cur.startedAt)?.source,
    worldId,
    sameMap:
      !!worldId &&
      sig.map?.worldId === worldId &&
      sig.map.state === 'done' &&
      sig.map.startedAt < cur.startedAt,
    coldMap: false,
  };
  // unit 145: a map scene built in this load: the renderer gate compiles the new map's shaders
  const buildStage = timed.find((s) => s.id === 'build');
  hints.coldMap = !!buildStage && stageVariant(buildStage, hints) === 'built';
  const timings = readTimings();
  const est: Partial<Record<StageId, StageEstimate>> = {};
  /** Progress the overall bar counts for an indeterminate running stage (eased over its expected time). */
  const eased: Partial<Record<StageId, number>> = {};
  // unit 145: how much slower than expected the build (or the map) runs here scales the later stages' guesses
  const stages: StageView[] = timed.map((s) => {
    if (completed && s.gate) return s;
    const clock = trackClock(s, t);
    const expected = expectedDuration(s, stageVariant(s, hints), worldId, timings);
    // the pace's own source is measured unscaled (no feedback); the map takes the build's pace
    const source = s.id === 'build' || (s.id === 'map' && paceFrom !== 'build');
    const e = estimateStage(s, clock, expected, t, source ? undefined : loadPace);
    if (source) {
      const pace = measurePace({ estimate: e, expectedMs: expected.ms, progress: s.progress });
      if (pace !== undefined) {
        loadPace = pace;
        paceFrom = s.id === 'build' ? 'build' : 'map';
      }
    }
    if (s.gate) est[s.id] = e;
    const progress = shownProgress(s, prev.get(s.id), clock, e, t);
    if (
      s.state === 'running' &&
      progress === undefined &&
      s.startedAt !== undefined &&
      EASED_STAGES.has(s.id)
    )
      eased[s.id] = indeterminateShare(t - s.startedAt, expected.ms);
    let etaSeconds: number | undefined;
    if (s.state === 'running' && !completed) {
      const track = smoothEta(
        etaStages.get(s.id),
        { remainingMs: e.remainingMs, confident: e.source !== 'prior' },
        t,
      );
      if (track) etaStages.set(s.id, track);
      if (track?.shown && track.seconds >= STAGE_ETA_MIN_S) etaSeconds = track.seconds;
    } else etaStages.delete(s.id);
    return { ...s, progress, etaSeconds };
  });
  const ready = completed || res.ready;
  const fatal = completed ? undefined : res.fatal;
  const degraded = completed ? cur.degraded : res.degraded;
  const phaseText = completed
    ? (stages.find((s) => s.state === 'running')?.detail ?? 'Ready')
    : res.phaseText;
  const overall = completed
    ? 1
    : Math.max(
        cur.overall,
        res.ready
          ? 1
          : Math.min(
              0.995,
              overallOf(stages.map((s) => (eased[s.id] !== undefined ? { ...s, progress: eased[s.id] } : s))),
            ),
        res.overall,
      );
  const readyAt = ready ? (cur.readyAt ?? t) : undefined;
  let continueAt = cur.continueAt;
  if (ready && degraded && continueAt === undefined) continueAt = t + DEGRADED_CONTINUE_MS;
  if (held && degraded) continueAt = Number.POSITIVE_INFINITY;
  const holdForDegraded =
    !completed && !!degraded && !dismissed && (continueAt === undefined || t < continueAt);
  const active = !completed && (!!fatal || !ready || holdForDegraded);
  // time left until the screen goes: only while loading normally
  const raw = active && !fatal && !ready ? estimateOverall(stages, est) : undefined;
  etaOverall = smoothEta(etaOverall, raw, t);
  const etaSeconds = etaOverall?.shown ? etaOverall.seconds : undefined;
  if (ready && !completed && !recorded) {
    recorded = true;
    if (!fatal && !degraded)
      recordTimings(
        stageTimings(stages, feed.worldId, hints.roundSource, {
          mapStartedBefore: !!sig.map && sig.map.startedAt < cur.startedAt,
          sameMap: hints.sameMap,
        }),
      );
  }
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
  env.holdAudio?.(active && !fatal && attached);
  const log = appendSample(cur.log, { t: Math.round(t - cur.startedAt), overall, phase: phaseText });
  const changed =
    active !== cur.active ||
    ready !== cur.ready ||
    overall !== cur.overall ||
    phaseText !== cur.phaseText ||
    fatal?.message !== cur.fatal?.message ||
    degraded?.message !== cur.degraded?.message ||
    continueAt !== cur.continueAt ||
    etaSeconds !== cur.etaSeconds ||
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
      etaSeconds,
    });
  // keep ticking while the overlay is up or a background stage (sound) still runs
  const pending = active || stages.some((s) => !TERMINAL.has(s.state) && s.state !== 'pending');
  if (!pending && !fatal) stopTimer();
}

/** Rate bookkeeping of a stage: when it started, when its real progress first moved and last changed. */
function trackClock(s: StageView, t: number): Clock {
  let c = clocks.get(s.id);
  if (!c) {
    c = {};
    clocks.set(s.id, c);
  }
  c.startedAt = s.startedAt;
  const p = s.state === 'running' ? s.progress : undefined;
  if (p === undefined) return c;
  if (s.queued) {
    // unit 145: a queued extraction job: the rate counts from when the job runs
    c.movedAt = undefined;
    c.movedFrom = undefined;
    c.steps = 0;
  }
  if (c.lastP === undefined) {
    c.lastP = p;
    c.lastPAt = t;
  } else if (Math.abs(p - c.lastP) > 1e-9) {
    if (c.movedAt === undefined) {
      // the rate counts from the first move; a stage that sat at one value (queued) counts from now
      const sat = t - (c.lastPAt ?? t) > 1000;
      c.movedAt = sat ? t : (c.lastPAt ?? t);
      c.movedFrom = sat ? p : c.lastP;
      c.steps = sat ? 0 : 1;
    } else c.steps = (c.steps ?? 0) + 1;
    c.lastP = p;
    c.lastPAt = t;
    c.stepAt = t;
  }
  if (c.stepAt === undefined || s.ceiling !== c.ceiling) c.stepAt = t;
  c.ceiling = s.ceiling;
  return c;
}

/**
 * The progress shown for a stage: its real progress, eased toward `ceiling` while a step without reports
 * runs (at most CREEP_MAX of the way, over the step's expected time), and never below what was shown before
 * while the stage keeps running.
 */
export function shownProgress(
  s: Stage,
  prev: Pick<Stage, 'state' | 'progress'> | undefined,
  clock: { stepAt?: number },
  e: Pick<StageEstimate, 'totalMs'>,
  t: number,
): number | undefined {
  if (s.state !== 'running' || s.progress === undefined) return s.progress;
  let p = s.progress;
  if (s.ceiling !== undefined && s.ceiling > p && clock.stepAt !== undefined) {
    const gap = s.ceiling - p;
    const tau = Math.max(CREEP_MIN_MS, gap * e.totalMs);
    p += gap * CREEP_MAX * (1 - Math.exp(-Math.max(0, t - clock.stepAt) / tau));
  }
  if (prev?.state === 'running' && prev.progress !== undefined) p = Math.max(p, prev.progress);
  return Math.min(1, p);
}

/**
 * The share of an indeterminate stage (no measurable progress, e.g. the renderer gate's frame pacing) the
 * overall bar counts after `elapsedMs` of an expected `expectedMs`: eased (63 % of CREEP_MAX at the expected
 * time, CREEP_MAX at most). Only the overall bar uses it; the stage itself stays indeterminate.
 */
export function indeterminateShare(elapsedMs: number, expectedMs: number): number {
  return CREEP_MAX * (1 - Math.exp(-Math.max(0, elapsedMs) / Math.max(CREEP_MIN_MS, expectedMs)));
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
    /** Time left as shown (seconds) and its text; undefined while not confident. */
    etaSeconds: s.etaSeconds,
    etaText: s.etaSeconds !== undefined ? formatEta(s.etaSeconds) : undefined,
    /** The round request's last progress event (`library:roundProgress`), relative to the session start. */
    roundSignal: (() => {
      const r = s.key ? useLoadSignals.getState().rounds[s.key] : undefined;
      return (
        r && { phase: r.phase, source: r.source, progress: r.progress, at: Math.round(r.at - s.startedAt) }
      );
    })(),
    /** Session start and ready time on the performance.now() clock (for frame timing in e2e). */
    startedAt: Math.round(s.startedAt),
    readyAt: s.readyAt === undefined ? undefined : Math.round(s.readyAt),
    stages: s.stages.map((st) => ({
      id: st.id,
      label: st.label,
      state: st.state,
      progress: st.progress,
      ceiling: st.ceiling,
      detail: st.detail,
      note: st.note,
      error: st.error,
      gate: st.gate,
      background: !!st.background,
      weight: st.weight,
      etaSeconds: st.etaSeconds,
      elapsedMs: st.startedAt !== undefined ? Math.round((st.endedAt ?? t) - st.startedAt) : undefined,
    })),
    log: s.log,
  };
}
