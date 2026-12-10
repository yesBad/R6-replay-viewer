/**
 * Adaptive quality (unit 102): Settings › Graphics › "Target 60 fps" (`render.dynamicResolution`, off by
 * default). It extends unit 46's dynamic resolution, one lever for a frame bound by the GPU's pixels, to a ladder
 * of quality steps for frames bound by the GPU or by the CPU.
 *
 * Measuring (`AdaptiveQuality.frame`, per tick): the rAF interval, the tick's CPU time and the tick's GPU time
 * (GpuFrameTimer, a few frames late; none without the timer extension). The GPU timer counts CPU starvation as GPU
 * time (the query spans the tick on the GPU's timeline), so a GPU reading blames the GPU only when it is clearly
 * longer than the CPU tick. The same samples feed the performance overlay (`PerfWindow`), while anything watches
 * (`watchPerf`) or the controller is on; otherwise nothing is measured.
 *
 * Classifying (`classify`, pure; on the medians of the samples since the last change, at most `samples`, so a
 * hitch or a shader compile moves nothing):
 *  - GPU-bound: GPU ms over `gpuDownMs` and more than `starveMs` over the CPU tick; without the timer, a frame
 *    below the target rate whose CPU tick took under 60 % of the interval (the wait was not the CPU's);
 *  - CPU-bound: a frame below the target rate whose CPU tick took most of the interval (`cpuShare`), or a tick
 *    over `cpuDownMs` on its own;
 *  - both: the GPU first (its time is the longer one).
 *
 * Deciding (`decide` and `gainOf`, pure):
 *  - Down: under pressure, engage the next step of the bound kind in ladder order that is available, not engaged
 *    and not remembered as useless; `downHoldMs` after any change and `minSamples` fresh samples first.
 *  - Gain check: `minSamples` after a step, the frame's cost (the larger of CPU and GPU ms; the interval without the
 *    timer) is compared with the cost before it. A step that delivered less than half its expected saving
 *    (`factor`) is released at once and remembered for `memoryMs`, doubling on each repeat up to `memoryMaxMs`.
 *  - Up: per kind, the most recent engaged step is released when its kind's ms divided by the step's measured (or
 *    expected) factor is under `gpuUpMs` / `cpuUpMs`, after `upHoldMs`, doubled for each time the step had to
 *    come back within `returnMs` of a release. Without the GPU timer a GPU step is released after the hold while
 *    the frame is at the target rate (a probe: it comes back if it was needed, and then waits longer).
 *  - After any change the next `settleFrames` frames are dropped (targets reallocate), and so are the GPU samples
 *    of queries begun before it.
 *
 * Steps (`QUALITY_STEPS`, `DEFAULT_LADDER`, `registerQualityStep`) are plain objects that set fields of a
 * `QualityOverrides`; the engine applies the result on top of the preset (Engine.applyOverrides), and systems
 * read `qualityOverrides.current` (the map's draw distance; `extra` for steps other units register).
 */
import { DYNRES_STEPS, GpuFrameTimer } from './DynamicResolution';

export type StepKind = 'gpu' | 'cpu';
export type Bound = StepKind | null;

/** What the engaged steps change, on top of the render quality preset. */
export interface QualityOverrides {
  /** 3D render scale (post chain); 1 = full. */
  renderScale: number;
  msaaOff: boolean;
  ssaoOff: boolean;
  /** Largest sun shadow map side; 0 = the preset's. */
  shadowMax: number;
  /** GI off in the main view (the probes are not sampled; no program changes). */
  giOff: boolean;
  /** The map's depth pre-pass off (map/foliagePrepass.ts). */
  prepassOff: boolean;
  /** Draw distance cap in metres; 0 = the setting's. */
  drawMax: number;
  /** Minimap refresh interval in ms; 0 = the default. */
  minimapMs: number;
  /** Switches of steps other units register (`registerQualityStep`), by name. */
  extra: Record<string, number>;
}

export function baseOverrides(): QualityOverrides {
  return {
    renderScale: 1,
    msaaOff: false,
    ssaoOff: false,
    shadowMax: 0,
    giOff: false,
    prepassOff: false,
    drawMax: 0,
    minimapMs: 0,
    extra: {},
  };
}

/** The overrides in effect (systems read them: the map's draw distance, steps registered by other units). */
export const qualityOverrides: { current: QualityOverrides } = { current: baseOverrides() };

/** The map's draw distance with the adaptive cap applied (`setting` ≤ 0: unlimited). */
export function effectiveDrawDistance(setting: number): number {
  const cap = qualityOverrides.current.drawMax;
  return cap > 0 && (setting <= 0 || setting > cap) ? cap : setting;
}

/** What the engine can change right now (checked before a step is engaged). */
export interface QualityEnv {
  /** The post chain is on (render scale, MSAA and SSAO live there). */
  post: boolean;
  msaa: number;
  ssao: number;
  /** Sun shadow map side (0 = no shadows). */
  shadowMapSize: number;
  /** The map's GI is sampled. */
  gi: boolean;
  /** The map's depth pre-pass is on. */
  prepass: boolean;
  /** Settings › Graphics › Draw distance (m). */
  maxDrawDistance: number;
  /** The minimap is drawn, refreshing more often than the minimap step's MINIMAP_STEP_MS (Low: 10 Hz already). */
  minimap: boolean;
}

/** The minimap step's refresh interval (ms): 15 Hz. */
export const MINIMAP_STEP_MS = 66;

export interface QualityStep {
  id: string;
  kind: StepKind;
  /** Short label (performance overlay, stats). */
  label: string;
  /** Expected share of its kind's ms left after the step (0.8 = saves 20 %): up predictions and the gain check. */
  factor: number;
  /** Check the gain after engaging; false: the saving is below measurement noise (the step is cheap to keep). */
  verify?: boolean;
  /** Can it be engaged now (`engaged`: the engaged step ids)? Default: always. */
  available?(env: QualityEnv, engaged: readonly string[]): boolean;
  apply(o: QualityOverrides): void;
}

const scaleId = (i: number) => `scale${Math.round(DYNRES_STEPS[i] * 12)}`;

function scaleStep(i: number): QualityStep {
  const s = DYNRES_STEPS[i];
  return {
    id: scaleId(i),
    kind: 'gpu',
    label: `3D ${Math.round(s * 100)} %`,
    // pixels against the step above, which is engaged first (its factor holds only in that order)
    factor: (s / DYNRES_STEPS[i - 1]) ** 2,
    available: (e, engaged) => e.post && (i === 1 || engaged.includes(scaleId(i - 1))),
    apply: (o) => {
      o.renderScale = Math.min(o.renderScale, s);
    },
  };
}

function drawStep(m: number): QualityStep {
  return {
    id: `draw${m}`,
    kind: 'cpu',
    label: `Draw ${m} m`,
    factor: 0.9,
    available: (e) => e.maxDrawDistance <= 0 || e.maxDrawDistance > m,
    apply: (o) => {
      o.drawMax = o.drawMax > 0 ? Math.min(o.drawMax, m) : m;
    },
  };
}

/** Every step the controller knows, by id (the ladder picks from these). */
export const QUALITY_STEPS: Record<string, QualityStep> = {
  scale11: scaleStep(1),
  scale10: scaleStep(2),
  scale9: scaleStep(3),
  scale8: scaleStep(4),
  // unit 46: MSAA ×4 costs 4–5 ms of GPU on real maps (0.27 mean image difference)
  msaa: {
    id: 'msaa',
    kind: 'gpu',
    label: 'MSAA off',
    factor: 0.8,
    available: (e) => e.post && e.msaa > 0,
    apply: (o) => {
      o.msaaOff = true;
    },
  },
  // 0.7–1.2 ms at half resolution: under the noise of a moving camera
  ssao: {
    id: 'ssao',
    kind: 'gpu',
    label: 'SSAO off',
    factor: 0.95,
    verify: false,
    available: (e) => e.post && e.ssao > 0,
    apply: (o) => {
      o.ssaoOff = true;
    },
  },
  // 2–8 ms per frame; the largest change to the look, so the last GPU step
  gi: {
    id: 'gi',
    kind: 'gpu',
    label: 'GI off',
    factor: 0.8,
    available: (e) => e.gi,
    apply: (o) => {
      o.giOff = true;
    },
  },
  // Not in the default ladder: the sun shadow map is static (0 ms per frame, unit 46), so a smaller one saves
  // memory, not frame time, and each change re-renders it (a hitch). For A/B on integrated GPUs:
  // `engine.experiment({ adaptive: { ladder: [...] } })`.
  shadow: {
    id: 'shadow',
    kind: 'gpu',
    label: 'Shadow map 2048',
    factor: 0.97,
    verify: false,
    available: (e) => e.shadowMapSize > 2048,
    apply: (o) => {
      o.shadowMax = 2048;
    },
  },
  minimap: {
    id: 'minimap',
    kind: 'cpu',
    label: 'Minimap 15 Hz',
    factor: 0.97,
    verify: false,
    available: (e) => e.minimap,
    apply: (o) => {
      o.minimapMs = MINIMAP_STEP_MS;
    },
  },
  // 130–600 draws and 1–3 ms of CPU per frame; it saves GPU time, which the gain check weighs
  prepass: {
    id: 'prepass',
    kind: 'cpu',
    label: 'Pre-pass off',
    factor: 0.9,
    available: (e) => e.prepass,
    apply: (o) => {
      o.prepassOff = true;
    },
  },
  draw300: drawStep(300),
  draw200: drawStep(200),
};

/**
 * The default ladder, cheapest look change first within each kind. The GPU steps interleave the render scale with
 * MSAA and SSAO (each a similar, small change); GI comes last. The CPU steps: the minimap refresh, the pre-pass
 * (no look change; costs GPU), then the draw distance.
 */
export const DEFAULT_LADDER: readonly string[] = [
  'scale11',
  'scale10',
  'msaa',
  'scale9',
  'ssao',
  'scale8',
  'gi',
  'minimap',
  'prepass',
  'draw300',
  'draw200',
];

const registered: { step: QualityStep; after?: string }[] = [];
let ladderIds: string[] | null = null;
let ladderCache: QualityStep[] | null = null;

/**
 * Add a step to the ladder (after the step `after`, else at the end of its kind). Other units use it for their
 * own switches (unit 103: the characters' animation rate) and read them from `qualityOverrides.current.extra`.
 * Returns the unregister function.
 */
export function registerQualityStep(step: QualityStep, opts: { after?: string } = {}): () => void {
  const entry = { step, after: opts.after };
  // a step with a built-in id replaces it until unregistered
  const replaced = QUALITY_STEPS[step.id];
  registered.push(entry);
  QUALITY_STEPS[step.id] = step;
  ladderCache = null;
  return () => {
    const i = registered.indexOf(entry);
    if (i >= 0) registered.splice(i, 1);
    if (QUALITY_STEPS[step.id] === step) {
      if (replaced) QUALITY_STEPS[step.id] = replaced;
      else delete QUALITY_STEPS[step.id];
    }
    ladderCache = null;
  };
}

/** e2e / A-B: the ladder as a list of step ids (null: the default plus the registered steps). */
export function setQualityLadder(ids: string[] | null): void {
  ladderIds = ids ? ids.filter((id) => QUALITY_STEPS[id]) : null;
  ladderCache = null;
}

export function qualityLadder(): readonly QualityStep[] {
  if (ladderCache) return ladderCache;
  let ids: string[];
  if (ladderIds) ids = [...ladderIds];
  else {
    ids = [...DEFAULT_LADDER];
    for (const { step, after } of registered) {
      if (ids.includes(step.id)) continue;
      let at = after ? ids.indexOf(after) + 1 : 0;
      if (at <= 0) {
        // the end of its kind
        at = ids.length;
        while (at > 0 && QUALITY_STEPS[ids[at - 1]]?.kind !== step.kind) at--;
        if (at === 0) at = ids.length;
      }
      ids.splice(at, 0, step.id);
    }
  }
  ladderCache = ids.map((id) => QUALITY_STEPS[id]).filter((s): s is QualityStep => !!s);
  return ladderCache;
}

export const ADAPTIVE_TUNING = {
  /** The frame budget (60 fps). */
  budgetMs: 1000 / 60,
  /** The frame rate counts as below the target when the interval is over budget × slack (54.5 fps). */
  slack: 1.1,
  /** Smoothed GPU ms above which the GPU is under pressure (60 fps = 16.7 ms, minus headroom). */
  gpuDownMs: 15.5,
  /** Predicted GPU ms without a GPU step under which it is released. */
  gpuUpMs: 13,
  /** GPU ms must exceed the CPU tick by this before the GPU is blamed (the timer counts CPU starvation). */
  starveMs: 2,
  /** A frame below the target rate whose CPU tick took this share of the interval is CPU-bound. */
  cpuShare: 0.7,
  /** A CPU tick over this is CPU-bound on its own. */
  cpuDownMs: 16,
  /** Predicted CPU tick ms without a CPU step under which it is released. */
  cpuUpMs: 11,
  /** Samples kept for the medians (the latest since the last change). */
  samples: 32,
  /** Frames dropped after a change (reallocated targets, a frame or two of uploads). */
  settleFrames: 8,
  /** Fresh samples needed after a change before the next decision. */
  minSamples: 20,
  downHoldMs: 600,
  upHoldMs: 2500,
  /** The longest up hold after repeated returns. */
  upHoldMaxMs: 40_000,
  /** A step engaged again this soon after its release counts as a return (its next up hold doubles). */
  returnMs: 5_000,
  /** A release that held this long resets the step's returns. */
  returnResetMs: 30_000,
  /** How long a step that did not help is skipped (doubling on each repeat, up to memoryMaxMs). */
  memoryMs: 12_000,
  memoryMaxMs: 120_000,
  /** How long a step's measured factor is trusted for up predictions. */
  factorMs: 30_000,
  /** Intervals over this are gaps (a hidden window, the debugger), not frames: skipped. */
  gapMs: 1000,
  /**
   * A step taken while frames were slow that moved the interval by less than this share did nothing for the frame
   * rate (no gain); two such steps in a row: the interval is capped outside the engine (a display under 55 Hz,
   * other programs), and only frames slower than that cap count as slow.
   */
  flatShare: 0.03,
};
export type AdaptiveTuning = typeof ADAPTIVE_TUNING;
/** The live tuning (`engine.experiment({ adaptive: { tuning } })`; reset restores ADAPTIVE_TUNING). */
export const adaptiveTuning: AdaptiveTuning = { ...ADAPTIVE_TUNING };

export interface Metrics {
  /** Median rAF interval ms. */
  iv: number;
  /** Median CPU tick ms. */
  cpu: number;
  /** Median GPU ms; null without a GPU measurement. */
  gpu: number | null;
}

/** The last `size` samples and their median (no allocation per sample). */
export class MedianRing {
  private readonly v: Float32Array;
  private readonly scratch: Float32Array;
  private n = 0;
  private i = 0;

  constructor(readonly size = ADAPTIVE_TUNING.samples) {
    this.v = new Float32Array(size);
    this.scratch = new Float32Array(size);
  }

  get count(): number {
    return this.n;
  }

  push(x: number): void {
    this.v[this.i] = x;
    this.i = (this.i + 1) % this.size;
    if (this.n < this.size) this.n++;
  }

  clear(): void {
    this.n = this.i = 0;
  }

  median(): number | null {
    const n = this.n;
    if (!n) return null;
    const a = this.scratch.subarray(0, n);
    a.set(this.v.subarray(0, n));
    a.sort();
    return n % 2 ? a[n >> 1] : (a[n / 2 - 1] + a[n / 2]) / 2;
  }
}

/** The interval above which frames are slow: the budget, or a learned cap (`capIv`) above it. */
export function slowMs(t: AdaptiveTuning = adaptiveTuning, capIv: number | null = null): number {
  const b = t.budgetMs * t.slack;
  return capIv !== null ? Math.max(b, capIv * (1 + t.flatShare * 2)) : b;
}

/** The ms thresholds' scale under a learned cap (its frame time against the budget; 1 without one). */
export function capScale(t: AdaptiveTuning = adaptiveTuning, capIv: number | null = null): number {
  return capIv !== null ? Math.max(1, capIv / t.budgetMs) : 1;
}

/** Which resource holds the frame back (null: none, or neither CPU nor GPU explains it). */
export function classify(m: Metrics, t: AdaptiveTuning = adaptiveTuning, capIv: number | null = null): Bound {
  const slow = m.iv > slowMs(t, capIv);
  const k = capScale(t, capIv);
  const gpuOver =
    m.gpu !== null ? m.gpu > t.gpuDownMs * k && m.gpu > m.cpu + t.starveMs : slow && m.cpu < m.iv * 0.6;
  if (gpuOver) return 'gpu';
  const cpuOver = (slow && m.cpu > m.iv * t.cpuShare) || m.cpu > t.cpuDownMs * k;
  return cpuOver ? 'cpu' : null;
}

/** A frame's cost for the gain check: the larger of CPU and GPU ms (the interval without a GPU measurement). */
export function frameCost(m: Metrics): number {
  return m.gpu !== null ? Math.max(m.cpu, m.gpu) : m.iv;
}

export interface StepMemo {
  /** Measured cost after / before when last engaged, and when. */
  ratio?: number;
  at: number;
  /** Skipped until then (it did not help). */
  until?: number;
  noGains: number;
  /** Times it came back within returnMs of a release. */
  returns: number;
  releasedAt?: number;
}

export interface AdaptiveState {
  /** Engaged step ids, oldest first. */
  engaged: string[];
  /** Samples since the last change (the latest `samples` of them). */
  iv: MedianRing;
  cpu: MedianRing;
  gpu: MedianRing;
  samples: number;
  gpuSamples: number;
  lastChange: number;
  /** The step engaged at the last change, the frame cost and interval before it (gain check pending). */
  check: { id: string; before: number; beforeIv: number } | null;
  memo: Record<string, StepMemo>;
  /** Steps in a row that did not move a slow interval (`flatShare`), and the interval cap they imply. */
  flat: number;
  capIv: number | null;
  /**
   * Unit 150: the display's refresh interval measured up front (`RefreshEstimate`; null: not known yet). Under
   * 54.5 Hz it caps the interval from the start, as a learned cap would after two flat steps.
   */
  displayIv: number | null;
}

export function initialAdaptiveState(t: AdaptiveTuning = adaptiveTuning): AdaptiveState {
  return {
    engaged: [],
    iv: new MedianRing(t.samples),
    cpu: new MedianRing(t.samples),
    gpu: new MedianRing(t.samples),
    samples: 0,
    gpuSamples: 0,
    lastChange: Number.NEGATIVE_INFINITY,
    check: null,
    memo: {},
    flat: 0,
    capIv: null,
    displayIv: null,
  };
}

/**
 * The interval cap in force (pure): the larger of a learned cap and the display's refresh interval when that is
 * slower than the budget's slack (a display under 54.5 Hz); null for none.
 */
export function capOf(
  s: Pick<AdaptiveState, 'capIv' | 'displayIv'>,
  t: AdaptiveTuning = adaptiveTuning,
): number | null {
  const d = s.displayIv !== null && s.displayIv > t.budgetMs * t.slack ? s.displayIv : null;
  if (d === null) return s.capIv;
  return s.capIv === null ? d : Math.max(d, s.capIv);
}

/** The medians once enough samples are in (`gpu`: a GPU measurement is expected). */
export function metricsOf(
  s: AdaptiveState,
  gpu: boolean,
  t: AdaptiveTuning = adaptiveTuning,
): Metrics | null {
  if (s.samples < t.minSamples || (gpu && s.gpuSamples < t.minSamples / 2)) return null;
  const iv = s.iv.median();
  const cpu = s.cpu.median();
  const g = gpu ? s.gpu.median() : null;
  if (iv === null || cpu === null || (gpu && g === null)) return null;
  return { iv, cpu, gpu: g };
}

/**
 * The gain check of a step engaged with the frame cost `before` and interval `beforeIv` (pure). Checked: steps
 * with `verify`, and every step without a GPU measurement (the cost is then the interval). No gain: the cost fell
 * by less than half the step's promise, or the frames were slow and the interval did not move (`flat`: the step
 * did nothing for the frame rate, whatever it saved).
 */
export function gainOf(
  step: QualityStep,
  before: number,
  m: Metrics,
  beforeIv?: number,
  capIv: number | null = null,
  t: AdaptiveTuning = adaptiveTuning,
): { ratio: number; noGain: boolean; checked: boolean; flat: boolean } | null {
  if (!(before > 0)) return null;
  const ratio = frameCost(m) / before;
  const checked = step.verify !== false || m.gpu === null;
  const flat =
    checked && beforeIv !== undefined && beforeIv > slowMs(t, capIv) && m.iv > beforeIv * (1 - t.flatShare);
  return { ratio, checked, flat, noGain: flat || (checked && ratio > 1 - (1 - step.factor) * 0.5) };
}

export interface Decision {
  action: 'engage' | 'release';
  id: string;
  reason: string;
}

/** The next change for state `s` with metrics `m` at time `now` (pure). */
export function decide(
  s: AdaptiveState,
  m: Metrics,
  now: number,
  ladder: readonly QualityStep[],
  env: () => QualityEnv,
  t: AdaptiveTuning = adaptiveTuning,
): Decision | null {
  const since = now - s.lastChange;
  const cap = capOf(s, t);
  const bound = classify(m, t, cap);
  if (bound) {
    if (since < t.downHoldMs) return null;
    let e: QualityEnv | null = null;
    for (const st of ladder) {
      if (st.kind !== bound || s.engaged.includes(st.id)) continue;
      const mm = s.memo[st.id];
      if (mm?.until !== undefined && now < mm.until) continue;
      e ??= env();
      if (st.available && !st.available(e, s.engaged)) continue;
      return { action: 'engage', id: st.id, reason: bound };
    }
    // nothing left of that kind: the other kind may still give back what it has headroom for
  }
  // headroom: per kind, the most recent engaged step (a CPU-bound frame can still release GPU steps)
  let seenGpu = false;
  let seenCpu = false;
  for (let i = s.engaged.length - 1; i >= 0; i--) {
    const id = s.engaged[i];
    const st = QUALITY_STEPS[id];
    if (!st) return { action: 'release', id, reason: 'unknown' };
    const seen = st.kind === 'gpu' ? seenGpu : seenCpu;
    if (st.kind === 'gpu') seenGpu = true;
    else seenCpu = true;
    if (seen || st.kind === bound) continue;
    const mm = s.memo[id];
    const hold = Math.min(t.upHoldMaxMs, t.upHoldMs * 2 ** (mm?.returns ?? 0));
    if (since < hold) continue;
    const ms = st.kind === 'gpu' ? m.gpu : m.cpu;
    if (ms === null) {
      // no GPU measurement: probe while the frame is at the target rate
      if (m.iv <= slowMs(t, cap)) return { action: 'release', id, reason: 'probe' };
      continue;
    }
    const known = mm?.ratio !== undefined && now - mm.at < t.factorMs;
    const f = known ? Math.min(1, Math.max(0.3, mm.ratio as number)) : st.factor;
    if (ms / f < (st.kind === 'gpu' ? t.gpuUpMs : t.cpuUpMs) * capScale(t, cap))
      return { action: 'release', id, reason: 'headroom' };
    // the timer counts CPU starvation as GPU time: a reading within starveMs of the CPU tick does not tell how
    // much GPU work there is, so probe (a step that comes straight back holds longer: `returns`)
    if (st.kind === 'gpu' && ms <= m.cpu + t.starveMs) return { action: 'release', id, reason: 'probe' };
  }
  return null;
}

// ─────────────── the display's refresh rate (unit 150) ───────────────

export const REFRESH_TUNING = {
  /** Frames per estimate. */
  frames: 90,
  /** The refresh interval is this percentile of the window's rAF intervals (vsync-aligned timestamps). */
  pct: 0.1,
  /**
   * A slow interval is the display's only when the engine had headroom: its CPU tick and GPU ms p50 at most this
   * share of the 60 fps budget (it could have drawn 60 fps, so something outside held the frames).
   */
  headroom: 0.9,
  /** A slow window counts only when steady: its median interval within this factor of its low percentile. */
  steady: 1.06,
  /**
   * Slow windows in a row (agreeing within `agree`) before a slower rate replaces a known one: a stretch of frames
   * held back by work outside the engine (another app on the GPU, main-thread work) must not read as a new display.
   */
  confirm: 3,
  agree: 0.05,
  /** Plausible refresh intervals (ms): 250 Hz to 20 Hz. */
  minMs: 4,
  maxMs: 50,
};

/**
 * The display's refresh interval from rAF intervals, measured from the first frames on (no settings, no IPC):
 * every `frames` frames, the window's low percentile is the vsync interval when frames were not held back by the
 * engine. A window whose percentile is at the 60 fps budget or faster proves the display is that fast; a slower
 * one counts only at a steady cadence with GPU timings that show headroom (a GPU-bound 60 Hz display also gives
 * 30 Hz intervals), and replaces a known rate only after `confirm` agreeing windows. A window clearly faster than the
 * estimate lowers it at once (the window moved to a faster display). Allocation-free.
 */
export class RefreshEstimate {
  private readonly iv: Float32Array;
  private readonly cpu: Float32Array;
  private readonly gpu: Float32Array;
  private n = 0;
  private gn = 0;
  /** The refresh interval (ms); null until a window settles it. */
  periodMs: number | null = null;
  /** Windows evaluated (tests, stats). */
  windows = 0;
  /** The slower candidate and how many windows in a row agreed with it. */
  private cand = 0;
  private candN = 0;

  constructor(
    private readonly r = REFRESH_TUNING,
    private readonly t: AdaptiveTuning = adaptiveTuning,
  ) {
    this.iv = new Float32Array(r.frames);
    this.cpu = new Float32Array(r.frames);
    this.gpu = new Float32Array(r.frames);
  }

  get hz(): number | null {
    return this.periodMs === null ? null : 1000 / this.periodMs;
  }

  push(iv: number, cpuMs: number): void {
    if (!(iv > 0)) return;
    this.iv[this.n] = iv;
    this.cpu[this.n] = cpuMs;
    if (++this.n >= this.r.frames) {
      this.evaluate();
      this.n = 0;
      this.gn = 0;
    }
  }

  pushGpu(ms: number): void {
    if (this.gn < this.r.frames) this.gpu[this.gn++] = ms;
  }

  private evaluate(): void {
    this.windows++;
    const n = this.n;
    const sorted = this.iv.subarray(0, n).sort();
    const p = sorted[Math.min(n - 1, Math.floor(n * this.r.pct))];
    const median = sorted[n >> 1];
    if (!(p >= this.r.minMs && p <= this.r.maxMs)) return;
    const budget = this.t.budgetMs;
    if (p <= budget * this.t.slack || (this.periodMs !== null && p < this.periodMs * 0.9)) {
      this.periodMs = p;
      this.candN = 0;
      return;
    }
    // slower than the budget: the display only when the frames came at a steady cadence and the engine could have
    // kept up (GPU timings needed); replacing a known rate also needs `confirm` agreeing windows in a row
    const room = budget * this.r.headroom;
    const ok =
      median <= p * this.r.steady &&
      this.gn >= n / 2 &&
      this.cpu.subarray(0, n).sort()[n >> 1] <= room &&
      this.gpu.subarray(0, this.gn).sort()[this.gn >> 1] <= room;
    if (!ok) {
      this.candN = 0;
      return;
    }
    if (this.periodMs !== null && Math.abs(p - this.periodMs) <= this.periodMs * this.r.agree) {
      this.periodMs = Math.min(this.periodMs, p);
      return;
    }
    this.candN = this.candN > 0 && Math.abs(p - this.cand) <= this.cand * this.r.agree ? this.candN + 1 : 1;
    this.cand = this.candN > 1 ? Math.min(this.cand, p) : p;
    if (this.periodMs === null || this.candN >= this.r.confirm) {
      this.periodMs = this.cand;
      this.candN = 0;
    }
  }

  reset(): void {
    this.n = this.gn = this.candN = 0;
    this.periodMs = null;
  }
}

// ─────────────── the frame window (overlay) ───────────────

export interface PerfWindowSummary {
  /** Frames per second over the span. */
  fps: number;
  frames: number;
  /** rAF interval percentiles (ms). */
  frameP50: number;
  frameP99: number;
  /** CPU tick percentiles (ms). */
  cpuP50: number;
  cpuP99: number;
  /** GPU ms p50 (timer query), null when none arrived in the span. */
  gpuP50: number | null;
}

const WINDOW_N = 256;

/** The last frames' interval, CPU tick and GPU ms in ring buffers (no allocation per frame). */
export class PerfWindow {
  private readonly t = new Float64Array(WINDOW_N);
  private readonly iv = new Float32Array(WINDOW_N);
  private readonly cpu = new Float32Array(WINDOW_N);
  private readonly gt = new Float64Array(WINDOW_N);
  private readonly gpu = new Float32Array(WINDOW_N);
  private readonly scratch = new Float32Array(WINDOW_N);
  private n = 0;
  private i = 0;
  private gn = 0;
  private gi = 0;

  push(now: number, iv: number, cpu: number): void {
    this.t[this.i] = now;
    this.iv[this.i] = iv;
    this.cpu[this.i] = cpu;
    this.i = (this.i + 1) % WINDOW_N;
    if (this.n < WINDOW_N) this.n++;
  }

  pushGpu(now: number, ms: number): void {
    this.gt[this.gi] = now;
    this.gpu[this.gi] = ms;
    this.gi = (this.gi + 1) % WINDOW_N;
    if (this.gn < WINDOW_N) this.gn++;
  }

  clear(): void {
    this.n = this.i = this.gn = this.gi = 0;
  }

  private pct(k: number, p: number): number {
    const a = this.scratch.subarray(0, k);
    a.sort();
    // nearest rank
    return a[Math.min(k - 1, Math.max(0, Math.ceil(p * k) - 1))];
  }

  /** Over the frames of the last `spanMs` (at most WINDOW_N). Sorts copies: call it a few times a second. */
  summary(now: number, spanMs = 2000): PerfWindowSummary {
    const from = now - spanMs;
    let k = 0;
    let sum = 0;
    for (let j = 0; j < this.n; j++) {
      const at = (this.i - 1 - j + WINDOW_N) % WINDOW_N;
      if (this.t[at] < from) break;
      this.scratch[k++] = this.iv[at];
      sum += this.iv[at];
    }
    const fps = k > 0 && sum > 0 ? (k * 1000) / sum : 0;
    const frameP50 = k ? this.pct(k, 0.5) : 0;
    const frameP99 = k ? this.pct(k, 0.99) : 0;
    let c = 0;
    for (let j = 0; j < this.n; j++) {
      const at = (this.i - 1 - j + WINDOW_N) % WINDOW_N;
      if (this.t[at] < from) break;
      this.scratch[c++] = this.cpu[at];
    }
    const cpuP50 = c ? this.pct(c, 0.5) : 0;
    const cpuP99 = c ? this.pct(c, 0.99) : 0;
    let g = 0;
    for (let j = 0; j < this.gn; j++) {
      const at = (this.gi - 1 - j + WINDOW_N) % WINDOW_N;
      if (this.gt[at] < from) break;
      this.scratch[g++] = this.gpu[at];
    }
    return { fps, frames: k, frameP50, frameP99, cpuP50, cpuP99, gpuP50: g ? this.pct(g, 0.5) : null };
  }
}

/** The performance overlay's numbers (Engine.perf). */
export interface PerfSummary extends PerfWindowSummary {
  /**
   * The last frame's draw calls and triangles from the renderer's counter, reset after the systems' update: the
   * main view, its shadows and post passes; the minimap (drawn during the systems' update) is not counted.
   */
  draws: number;
  triangles: number;
  /** The 3D render scale. */
  renderScale: number;
  /** A GPU timer query is available. */
  timer: boolean;
  /** Target 60 fps is on. */
  target: boolean;
  bound: Bound;
  /** Engaged step ids, oldest first. */
  steps: string[];
  /** Unit 150: the display's measured refresh rate (Hz; null until measured). */
  displayHz: number | null;
}

/** Things that show measurements while the controller is off (the overlay, the Target 60 fps prompt). */
export const perfWatch = { count: 0 };

/** Measure frames while the returned function has not been called (overlay, prompt). */
export function watchPerf(): () => void {
  perfWatch.count++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    perfWatch.count = Math.max(0, perfWatch.count - 1);
  };
}

// ─────────────── the controller ───────────────

export interface AdaptiveStats {
  enabled: boolean;
  /** The 3D render scale the steps ask for. */
  scale: number;
  /** Median GPU ms since the last change (null: none). */
  ms: number | null;
  cpuMs: number | null;
  intervalMs: number | null;
  timer: boolean;
  /** Changes made (engaged + released). */
  steps: number;
  /** Frames measured. */
  samples: number;
  bound: Bound;
  /** The learned interval cap (ms; null: none): frames held back outside the engine. */
  capIv: number | null;
  /** Unit 150: the display's measured refresh interval (ms) and rate (Hz); null until measured. */
  displayIv: number | null;
  displayHz: number | null;
  /** Engaged step ids and labels, oldest first. */
  engaged: string[];
  labels: string[];
  memo: Record<string, StepMemo>;
  /** The last changes (newest last). */
  log: { at: number; action: 'engage' | 'release'; id: string; reason: string }[];
}

const round2 = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);

export class AdaptiveQuality {
  enabled = false;
  /**
   * e2e: replaces the measurement with ms per frame at full quality, scaled by the engaged steps' factors
   * (`engine.adaptive({ simulate })`, `engine.dynres({ simulateMs })` for the GPU). The interval is then the
   * larger of the 60 fps budget and the CPU and GPU ms.
   */
  simulate: { gpuMs?: number; cpuMs?: number } | null = null;
  readonly window = new PerfWindow();
  /** Unit 150: the display's refresh interval, measured on every frame (kept across resets). */
  readonly refresh = new RefreshEstimate();
  private readonly timer: GpuFrameTimer;
  private state = initialAdaptiveState();
  private settle = 0;
  private gpuSettle = 0;
  private lastNow = 0;
  private changes = 0;
  private measured = 0;
  private bound: Bound = null;
  private readonly log: AdaptiveStats['log'] = [];

  constructor(
    gl: WebGL2RenderingContext,
    private readonly env: () => QualityEnv,
    private readonly apply: (o: QualityOverrides) => void,
  ) {
    this.timer = new GpuFrameTimer(gl, (ms) => this.gpuSample(ms));
  }

  /** Measuring: the controller is on, or something watches (`watchPerf`). */
  get measuring(): boolean {
    return this.enabled || perfWatch.count > 0;
  }

  get timerAvailable(): boolean {
    return this.timer.available;
  }

  get engaged(): readonly string[] {
    return this.state.engaged;
  }

  get currentBound(): Bound {
    return this.bound;
  }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    this.reset();
  }

  /** Every step released (the preset's quality) and measurements forgotten: a new map or preset. */
  reset(): void {
    const had = this.state.engaged.length > 0;
    this.state = initialAdaptiveState();
    this.bound = null;
    this.settleNow(adaptiveTuning.settleFrames);
    if (had) this.applyNow();
  }

  /** Measurements forgotten, steps kept: a seek, a round change, the end of the loading hold, a new simulation. */
  disturb(frames = adaptiveTuning.settleFrames): void {
    // a pending gain check would compare two different views
    this.state.check = null;
    this.clearSamples();
    this.settleNow(frames);
  }

  private clearSamples(): void {
    const s = this.state;
    s.iv.clear();
    s.cpu.clear();
    s.gpu.clear();
    s.samples = s.gpuSamples = 0;
  }

  private settleNow(frames: number): void {
    this.settle = Math.max(this.settle, frames);
    this.gpuSettle = Math.max(this.gpuSettle, this.timer.inFlight + frames);
  }

  /** Start of a tick's GPU work. `timerFree`: no other timer query user runs. */
  begin(timerFree: boolean): void {
    if (!this.measuring || this.simulate?.gpuMs !== undefined) return;
    this.timer.begin(timerFree);
  }

  /** End of the tick's GPU work. */
  end(): void {
    this.timer.end();
  }

  /** After a tick: `now` the rAF time, `cpuMs` the tick's CPU time. */
  frame(now: number, cpuMs: number): void {
    const iv = this.lastNow > 0 ? now - this.lastNow : 0;
    this.lastNow = now;
    if (!this.measuring) return;
    const t = adaptiveTuning;
    if (!(iv > 0) || iv > t.gapMs) {
      this.settle = Math.max(this.settle, 2);
      return;
    }
    this.refresh.push(iv, cpuMs);
    this.window.push(now, iv, cpuMs);
    if (!this.enabled) return;
    let cpu = cpuMs;
    let ivs = iv;
    const sim = this.simulate;
    if (sim) {
      if (sim.cpuMs !== undefined) cpu = sim.cpuMs * this.simFactor('cpu');
      let gpu = 0;
      if (sim.gpuMs !== undefined) {
        gpu = sim.gpuMs * this.simFactor('gpu');
        this.gpuSample(gpu);
      }
      // the simulated frame's interval: vsync or its slower side (a test window's own interval says nothing)
      ivs = Math.max(adaptiveTuning.budgetMs, cpu, gpu);
    }
    if (this.settle > 0) {
      this.settle--;
      return;
    }
    const s = this.state;
    s.iv.push(ivs);
    s.cpu.push(cpu);
    s.samples++;
    this.measured++;
    this.step(now);
  }

  private simFactor(kind: StepKind): number {
    let f = 1;
    for (const id of this.state.engaged) {
      const st = QUALITY_STEPS[id];
      if (st?.kind === kind) f *= st.factor;
    }
    return f;
  }

  private gpuSample(ms: number): void {
    if (!(ms > 0) || ms > 1000) return;
    this.window.pushGpu(this.lastNow, ms);
    if (this.simulate?.gpuMs === undefined) this.refresh.pushGpu(ms);
    if (!this.enabled) return;
    if (this.gpuSettle > 0) {
      this.gpuSettle--;
      return;
    }
    const s = this.state;
    s.gpu.push(ms);
    s.gpuSamples++;
  }

  private get gpuKnown(): boolean {
    return this.simulate?.gpuMs !== undefined || this.timer.available;
  }

  private step(now: number): void {
    const s = this.state;
    // simulated frames (e2e) say nothing about the display: the test window's own refresh would cap them
    s.displayIv = this.simulate ? null : this.refresh.periodMs;
    const m = metricsOf(s, this.gpuKnown);
    if (!m) return;
    // frames faster than a learned cap: the cap is gone (the other load ended)
    if (s.capIv !== null && m.iv < s.capIv * 0.9) {
      s.capIv = null;
      s.flat = 0;
    }
    this.bound = classify(m, adaptiveTuning, capOf(s));
    const c = s.check;
    if (c) {
      s.check = null;
      const st = QUALITY_STEPS[c.id];
      const g = st && s.engaged.includes(c.id) ? gainOf(st, c.before, m, c.beforeIv, capOf(s)) : null;
      if (g) {
        if (g.checked) s.flat = g.flat ? s.flat + 1 : 0;
        if (s.flat >= 2) s.capIv = Math.max(s.capIv ?? 0, Math.min(c.beforeIv, m.iv));
        const mm = this.memo(c.id);
        mm.ratio = g.ratio;
        mm.at = now;
        if (g.noGain) {
          mm.noGains++;
          const t = adaptiveTuning;
          mm.until = now + Math.min(t.memoryMaxMs, t.memoryMs * 2 ** (mm.noGains - 1));
          this.release(c.id, now, 'no gain');
          return;
        }
        mm.noGains = 0;
      }
    }
    const d = decide(s, m, now, qualityLadder(), this.env);
    if (!d) return;
    if (d.action === 'engage') {
      const mm = this.memo(d.id);
      const t = adaptiveTuning;
      if (mm.releasedAt !== undefined) {
        const off = now - mm.releasedAt;
        if (off < t.returnMs) mm.returns++;
        else if (off > t.returnResetMs) mm.returns = 0;
      }
      s.engaged.push(d.id);
      s.check = { id: d.id, before: frameCost(m), beforeIv: m.iv };
      this.changed(now, d);
    } else this.release(d.id, now, d.reason);
  }

  private memo(id: string): StepMemo {
    let mm = this.state.memo[id];
    if (!mm) {
      mm = { at: 0, noGains: 0, returns: 0 };
      this.state.memo[id] = mm;
    }
    return mm;
  }

  private release(id: string, now: number, reason: string): void {
    const s = this.state;
    const i = s.engaged.indexOf(id);
    if (i < 0) return;
    s.engaged.splice(i, 1);
    if (s.check?.id === id) s.check = null;
    this.memo(id).releasedAt = now;
    this.changed(now, { action: 'release', id, reason });
  }

  private changed(now: number, d: Decision): void {
    this.state.lastChange = now;
    this.clearSamples();
    this.settleNow(adaptiveTuning.settleFrames);
    this.changes++;
    this.log.push({ at: Math.round(now), action: d.action, id: d.id, reason: d.reason });
    if (this.log.length > 40) this.log.shift();
    this.applyNow();
  }

  private applyNow(): void {
    const o = baseOverrides();
    for (const id of this.state.engaged) QUALITY_STEPS[id]?.apply(o);
    qualityOverrides.current = o;
    this.apply(o);
  }

  /** The context was lost and restored: its queries are gone; start measuring afresh. */
  contextRestored(): void {
    this.timer.contextRestored();
    this.reset();
  }

  stats(): AdaptiveStats {
    const s = this.state;
    return {
      enabled: this.enabled,
      scale: Math.round(qualityOverrides.current.renderScale * 1000) / 1000,
      ms: round2(s.gpu.median()),
      cpuMs: round2(s.cpu.median()),
      intervalMs: round2(s.iv.median()),
      timer: this.timer.available,
      steps: this.changes,
      samples: this.measured,
      bound: this.bound,
      capIv: round2(s.capIv),
      displayIv: round2(this.refresh.periodMs),
      displayHz: round2(this.refresh.hz),
      engaged: [...s.engaged],
      labels: s.engaged.map((id) => QUALITY_STEPS[id]?.label ?? id),
      memo: JSON.parse(JSON.stringify(s.memo)) as Record<string, StepMemo>,
      log: [...this.log],
    };
  }

  dispose(): void {
    this.timer.dispose();
  }
}
