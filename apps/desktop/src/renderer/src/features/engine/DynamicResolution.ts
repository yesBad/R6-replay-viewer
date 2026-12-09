/**
 * Dynamic resolution (unit 46, Settings › Graphics › "Target 60 fps", `render.dynamicResolution`, off by
 * default): picks the 3D frame's render scale (PostPipeline.setRenderScale) from the measured GPU time of a
 * frame. Steps of 1/12 between 1 and 0.67; the HUD and the minimap are not scaled.
 *
 * Measuring: one EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query around the GPU work of a tick (systems,
 * minimap, shadows, scene, post). Results arrive a few frames late. Without the extension (or while another
 * timer query user runs: `engine.profile`, `engine.drawStats`, `engine.trace`), a frame counts only when its
 * rAF interval is long while the CPU tick was short (the wait was the GPU's), else it is skipped.
 *
 * Deciding (`decideStep`, pure, unit-tested):
 *  - down a step when the smoothed GPU ms is over `downMs`, unless the step below was measured recently and
 *    was not faster (a frame bound by triangles, not pixels: going down would only cost sharpness);
 *  - up a step when the step above is predicted under `upMs` (cost ∝ pixels, which over-predicts, so it is
 *    conservative), or when it was measured recently and was no slower than here (then nothing goes lower);
 *  - after a step, the next `settleFrames` samples are dropped (reallocated targets), and a step down waits
 *    `downHoldMs`, a step up `upHoldMs` since the last step: hysteresis in time as well as in ms.
 */

interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

export const DYNRES_STEPS = [1, 11 / 12, 10 / 12, 9 / 12, 8 / 12] as const;

export const DYNRES_TUNING = {
  /** Smoothed GPU ms above which the scale steps down (60 fps = 16.7 ms, minus headroom). */
  downMs: 15.5,
  /** Predicted GPU ms at the next step up below which the scale steps up. */
  upMs: 13,
  /** EMA weight of a new sample. */
  alpha: 0.12,
  /** Samples dropped after a step (target reallocation, a frame or two of uploads). */
  settleFrames: 8,
  /** Samples needed after a step before the next decision. */
  minSamples: 20,
  downHoldMs: 600,
  upHoldMs: 2500,
  /** How long a step's measured ms is trusted by the no-gain rule. */
  memoryMs: 12_000,
  /** A step below that is not at least this much faster is "no gain". */
  gain: 0.93,
};

export interface DynResState {
  /** Index into DYNRES_STEPS. */
  step: number;
  /** Smoothed GPU ms per frame at the current step (null: not enough samples). */
  ms: number | null;
  samples: number;
  /** Last measured smoothed ms per step and when (performance.now). */
  seen: ({ ms: number; at: number } | null)[];
  lastChange: number;
}

export function initialDynResState(): DynResState {
  return { step: 0, ms: null, samples: 0, seen: DYNRES_STEPS.map(() => null), lastChange: -1e9 };
}

/** The next step for state `s` at time `now` (pure). */
export function decideStep(s: DynResState, now: number, t = DYNRES_TUNING): number {
  if (s.ms === null || s.samples < t.minSamples) return s.step;
  const known = (i: number) => {
    const k = s.seen[i];
    return k && now - k.at < t.memoryMs ? k.ms : undefined;
  };
  const last = DYNRES_STEPS.length - 1;
  const since = now - s.lastChange;
  const above = s.step > 0 ? known(s.step - 1) : undefined;
  // the step above was measured no slower than here: coming down bought nothing (a frame bound by triangles
  // or by other GPU clients, not by pixels), so going further down would not either
  const noGain = above !== undefined && above < s.ms / t.gain;
  if (!noGain && s.ms > t.downMs && s.step < last && since >= t.downHoldMs) {
    const below = known(s.step + 1);
    if (below === undefined || below < s.ms * t.gain) return s.step + 1;
  }
  if (s.step > 0 && since >= t.upHoldMs) {
    // the pixel model from here (a remembered ms of the step above may be from a heavier view)
    const predicted = s.ms * (DYNRES_STEPS[s.step - 1] / DYNRES_STEPS[s.step]) ** 2;
    // up when it fits the budget, or when there was no gain down here
    if (predicted < t.upMs || noGain) return s.step - 1;
  }
  return s.step;
}

export interface DynResStats {
  enabled: boolean;
  scale: number;
  ms: number | null;
  timer: boolean;
  steps: number;
  /** Frames measured (timer query or interval fallback). */
  samples: number;
}

export class DynamicResolution {
  enabled = false;
  /**
   * e2e: a GPU ms per frame at full resolution instead of the measurement, scaled by the pixel count
   * (`engine.dynres({ simulateMs })`).
   */
  simulateMs: number | null = null;
  private ext: TimerExt | null;
  private state = initialDynResState();
  private open: WebGLQuery | null = null;
  private pending: WebGLQuery[] = [];
  private pool: WebGLQuery[] = [];
  private settle = 0;
  private steps = 0;
  private measured = 0;
  private lastStart = 0;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly apply: (scale: number) => void,
  ) {
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
  }

  get scale(): number {
    return DYNRES_STEPS[this.state.step];
  }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    this.reset();
    this.apply(on ? this.scale : 1);
  }

  /** Measurements forgotten, the scale kept (e2e: a new simulated GPU time). */
  forget(): void {
    this.drop();
    this.state = { ...initialDynResState(), step: this.state.step };
  }

  /** Back to full resolution, measurements forgotten. */
  reset(): void {
    this.drop();
    this.state = initialDynResState();
    if (this.enabled) this.apply(1);
  }

  /** Start of a tick's GPU work. `timerFree`: no other timer query user is running. */
  begin(timerFree: boolean): void {
    if (!this.enabled) return;
    this.poll();
    if (!this.ext || !timerFree || this.open || this.simulateMs !== null) return;
    const q = this.pool.pop() ?? this.gl.createQuery();
    if (!q) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.open = q;
  }

  /**
   * End of a tick's GPU work. `now`: the rAF time; `cpuMs`: the tick's CPU time (the interval fallback).
   */
  end(now: number, cpuMs: number): void {
    if (!this.enabled) return;
    if (this.open && this.ext) {
      this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.pending.push(this.open);
      this.open = null;
    } else if (this.simulateMs !== null) {
      this.sample(this.simulateMs * this.scale ** 2);
    } else if (!this.ext && this.lastStart > 0) {
      // no timer: the interval counts when the CPU was not what made it long
      const iv = now - this.lastStart;
      if (iv < 250 && cpuMs < iv * 0.6) this.sample(iv);
    }
    this.lastStart = now;
    this.step(performance.now());
  }

  private poll(): void {
    const ext = this.ext;
    if (!ext || !this.pending.length) return;
    const gl = this.gl;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      this.pool.push(...this.pending);
      this.pending = [];
      return;
    }
    while (this.pending.length) {
      const q = this.pending[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      this.pending.shift();
      this.pool.push(q);
      this.sample(ns / 1e6);
    }
  }

  private sample(ms: number): void {
    if (!(ms > 0) || ms > 1000) return;
    if (this.settle > 0) {
      this.settle--;
      return;
    }
    const s = this.state;
    s.ms = s.ms === null ? ms : s.ms + (ms - s.ms) * DYNRES_TUNING.alpha;
    s.samples++;
    this.measured++;
  }

  private step(now: number): void {
    const s = this.state;
    const next = decideStep(s, now);
    if (next === s.step) return;
    if (s.ms !== null) s.seen[s.step] = { ms: s.ms, at: now };
    s.step = next;
    s.ms = null;
    s.samples = 0;
    s.lastChange = now;
    // results of queries begun at the old scale are dropped with the settle count
    this.settle = DYNRES_TUNING.settleFrames + this.pending.length;
    this.steps++;
    this.apply(this.scale);
  }

  private drop(): void {
    const gl = this.gl;
    if (this.open && this.ext) {
      gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.pending.push(this.open);
      this.open = null;
    }
    // pending results are read (and dropped) by the settle count; queries stay pooled
    this.settle = this.pending.length;
  }

  /** The context was lost and restored: its queries are gone; start measuring afresh. */
  contextRestored(): void {
    this.ext = this.gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
    this.open = null;
    this.pending = [];
    this.pool = [];
    this.settle = 0;
    this.state = initialDynResState();
    if (this.enabled) this.apply(1);
  }

  stats(): DynResStats {
    return {
      enabled: this.enabled,
      scale: Math.round(this.scale * 1000) / 1000,
      ms: this.state.ms === null ? null : Math.round(this.state.ms * 100) / 100,
      timer: !!this.ext,
      steps: this.steps,
      samples: this.measured,
    };
  }

  dispose(): void {
    const gl = this.gl;
    if (this.open && this.ext) gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    for (const q of [...this.pending, ...this.pool]) gl.deleteQuery(q);
    if (this.open) gl.deleteQuery(this.open);
    this.open = null;
    this.pending = [];
    this.pool = [];
  }
}
