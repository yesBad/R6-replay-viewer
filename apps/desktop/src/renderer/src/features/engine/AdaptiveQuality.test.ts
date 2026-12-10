import { afterEach, describe, expect, it } from 'vitest';
import {
  ADAPTIVE_TUNING,
  AdaptiveQuality,
  type AdaptiveState,
  baseOverrides,
  capOf,
  classify,
  DEFAULT_LADDER,
  decide,
  effectiveDrawDistance,
  gainOf,
  initialAdaptiveState,
  MedianRing,
  type Metrics,
  PerfWindow,
  perfWatch,
  QUALITY_STEPS,
  type QualityEnv,
  type QualityOverrides,
  qualityLadder,
  qualityOverrides,
  REFRESH_TUNING,
  RefreshEstimate,
  registerQualityStep,
  setQualityLadder,
  watchPerf,
} from './AdaptiveQuality';

const T = ADAPTIVE_TUNING;
const FULL_ENV: QualityEnv = {
  post: true,
  msaa: 4,
  ssao: 0.5,
  shadowMapSize: 4096,
  gi: true,
  prepass: true,
  maxDrawDistance: 600,
  minimap: true,
};
const env =
  (o: Partial<QualityEnv> = {}) =>
  () => ({ ...FULL_ENV, ...o });
const ladder = () => qualityLadder();

function state(o: Partial<AdaptiveState> = {}): AdaptiveState {
  return { ...initialAdaptiveState(), samples: T.minSamples, gpuSamples: T.minSamples, lastChange: 0, ...o };
}
const m = (iv: number, cpu: number, gpu: number | null): Metrics => ({ iv, cpu, gpu });

afterEach(() => {
  setQualityLadder(null);
  qualityOverrides.current = baseOverrides();
});

describe('classify', () => {
  it('blames the GPU when its time is over budget and not CPU starvation', () => {
    expect(classify(m(33, 8, 30))).toBe('gpu');
    // over the GPU budget at the target rate: headroom for the HUD and the compositor
    expect(classify(m(16.7, 5, 16))).toBe('gpu');
    // the timer counts starvation: a GPU reading close to the CPU tick is the CPU's
    expect(classify(m(33, 30, 31))).toBe('cpu');
  });

  it('blames the CPU when the tick takes most of a slow interval, or is over budget alone', () => {
    expect(classify(m(25, 20, 12))).toBe('cpu');
    expect(classify(m(17, 16.5, 17))).toBe('cpu');
  });

  it('blames neither at the target rate, or when the time goes elsewhere', () => {
    expect(classify(m(16.7, 8, 12))).toBe(null);
    // slow, but neither the tick nor the GPU explains it (GC, the compositor, a 50 Hz display)
    expect(classify(m(25, 10, 13))).toBe(null);
  });

  it('counts only frames slower than a learned cap as slow, and scales the thresholds to it', () => {
    // 50 Hz: a 14.5 ms tick is 72 % of the interval, but the display, not the CPU, holds the frame rate
    expect(classify(m(20, 14.5, 5))).toBe('cpu');
    expect(classify(m(20, 14.5, 5), T, 20)).toBe(null);
    expect(classify(m(20, 5, null), T, 20)).toBe(null);
    // the GPU budget grows with the cap (16.7 → 20 ms)
    expect(classify(m(20, 5, 17), T, 20)).toBe(null);
    expect(classify(m(20, 5, 19), T, 20)).toBe('gpu');
    // slower than the cap: slow again
    expect(classify(m(30, 6, null), T, 20)).toBe('gpu');
  });

  it('falls back to the interval without a GPU timer', () => {
    expect(classify(m(33, 8, null))).toBe('gpu');
    expect(classify(m(33, 28, null))).toBe('cpu');
    // a tick over budget on its own is the CPU's; between 60 and 70 % of the interval: neither
    expect(classify(m(33, 21, null))).toBe('cpu');
    expect(classify(m(25, 15.5, null))).toBe(null);
    expect(classify(m(16.7, 4, null))).toBe(null);
  });
});

describe('gainOf', () => {
  it('compares the frame cost with the cost before the step', () => {
    const scale = QUALITY_STEPS.scale11;
    expect(gainOf(scale, 40, m(33, 5, 33.6))?.noGain).toBe(false);
    // less than half the expected 16 % saving
    expect(gainOf(scale, 40, m(40, 5, 38))?.noGain).toBe(true);
    // the cost is the larger of CPU and GPU: a CPU step that moves the limit to the GPU gains nothing
    expect(gainOf(QUALITY_STEPS.prepass, 25, m(30, 21, 24.5))?.noGain).toBe(true);
    // without a GPU measurement: the interval
    expect(gainOf(QUALITY_STEPS.prepass, 30, m(30, 25, null))?.noGain).toBe(true);
  });

  it('never rejects a step whose saving is below the noise, unless there is no GPU measurement', () => {
    expect(gainOf(QUALITY_STEPS.ssao, 20, m(22, 5, 21))?.noGain).toBe(false);
    expect(gainOf(QUALITY_STEPS.minimap, 20, m(22, 21, 5))?.noGain).toBe(false);
    expect(gainOf(QUALITY_STEPS.minimap, 20, m(22, 21, 5), 22)?.noGain).toBe(false);
    // without the timer the interval is the cost: SSAO off has to show in it
    expect(gainOf(QUALITY_STEPS.ssao, 20, m(20, 5, null))).toMatchObject({ checked: true, noGain: true });
  });

  it('rejects a step that left a slow interval where it was (flat), whatever it saved', () => {
    // the CPU tick fell 10 %, the 20 ms interval (a 50 Hz display) did not move
    const g = gainOf(QUALITY_STEPS.prepass, 15, m(20, 13.5, 6), 20);
    expect(g).toMatchObject({ flat: true, noGain: true });
    // at the target rate (a step taken for headroom): only the cost counts
    expect(gainOf(QUALITY_STEPS.prepass, 15, m(16.7, 13.5, 6), 16.7)).toMatchObject({
      flat: false,
      noGain: false,
    });
    // the interval moved with the cost
    expect(gainOf(QUALITY_STEPS.prepass, 25, m(22.5, 22.5, 6), 25)?.noGain).toBe(false);
  });
});

describe('decide', () => {
  it('waits for the down hold after a change', () => {
    expect(decide(state({ lastChange: 0 }), m(33, 8, 30), T.downHoldMs - 1, ladder(), env())).toBe(null);
    expect(decide(state(), m(33, 8, 30), T.downHoldMs, ladder(), env())).toMatchObject({
      action: 'engage',
      id: 'scale11',
    });
  });

  it('walks the GPU steps in ladder order, skipping engaged and unavailable ones', () => {
    const at = 10_000;
    expect(decide(state({ engaged: ['scale11'] }), m(33, 8, 30), at, ladder(), env())?.id).toBe('scale10');
    expect(decide(state({ engaged: ['scale11', 'scale10'] }), m(33, 8, 30), at, ladder(), env())?.id).toBe(
      'msaa',
    );
    // no MSAA in the preset
    expect(
      decide(state({ engaged: ['scale11', 'scale10'] }), m(33, 8, 30), at, ladder(), env({ msaa: 0 }))?.id,
    ).toBe('scale9');
    // the low preset (no post chain): only GI is left for the GPU
    expect(decide(state(), m(33, 8, 30), at, ladder(), env({ post: false }))?.id).toBe('gi');
    expect(decide(state(), m(33, 8, 30), at, ladder(), env({ post: false, gi: false }))).toBe(null);
  });

  it('walks the CPU steps when the CPU is the limit, and leaves the render scale alone', () => {
    const at = 10_000;
    expect(decide(state(), m(30, 28, 29), at, ladder(), env())?.id).toBe('minimap');
    expect(decide(state({ engaged: ['minimap'] }), m(30, 28, 29), at, ladder(), env())?.id).toBe('prepass');
    expect(
      decide(
        state({ engaged: ['minimap', 'prepass'] }),
        m(30, 28, 29),
        at,
        ladder(),
        env({ maxDrawDistance: 250 }),
      )?.id,
    ).toBe('draw200');
  });

  it('skips a step remembered as useless until its memory runs out', () => {
    const memo = { scale11: { at: 0, until: 12_000, noGains: 1, returns: 0 } };
    // the smaller scales come only after 11/12 (their factor is against the scale above): MSAA next
    expect(decide(state({ memo }), m(33, 8, 30), 11_999, ladder(), env())?.id).toBe('msaa');
    expect(decide(state({ memo }), m(33, 8, 30), 12_000, ladder(), env())?.id).toBe('scale11');
  });

  it('takes the render scales in order', () => {
    expect(QUALITY_STEPS.scale10.available?.(FULL_ENV, [])).toBe(false);
    expect(QUALITY_STEPS.scale10.available?.(FULL_ENV, ['scale11'])).toBe(true);
    expect(QUALITY_STEPS.scale8.available?.(FULL_ENV, ['scale11', 'scale10'])).toBe(false);
  });

  it('releases the most recent step of a kind with headroom, after the up hold', () => {
    const s = state({ engaged: ['scale11', 'msaa'] });
    // 8 ms without MSAA's 0.8: 10 ms, under gpuUpMs
    expect(decide(s, m(16.7, 5, 8), T.upHoldMs - 1, ladder(), env())).toBe(null);
    expect(decide(s, m(16.7, 5, 8), T.upHoldMs, ladder(), env())).toMatchObject({
      action: 'release',
      id: 'msaa',
    });
    // inside the band: 11 / 0.8 = 13.75 ms over gpuUpMs
    expect(decide(s, m(16.7, 5, 11), T.upHoldMs, ladder(), env())).toBe(null);
  });

  it('uses the factor it measured for the step, when recent', () => {
    const memo = { msaa: { at: 1_000, ratio: 0.6, noGains: 0, returns: 0 } };
    const s = state({ engaged: ['msaa'], memo });
    // 9 / 0.6 = 15 ms: over gpuUpMs with the measured factor (9 / 0.8 = 11.25 with the expected one)
    expect(decide(s, m(16.7, 5, 9), 1_000 + T.upHoldMs, ladder(), env())).toBe(null);
    expect(decide(s, m(16.7, 5, 9), 1_000 + T.factorMs, ladder(), env())?.action).toBe('release');
  });

  it('doubles the up hold for a step that had to come back', () => {
    const memo = { msaa: { at: 0, noGains: 0, returns: 2 } };
    const s = state({ engaged: ['msaa'], memo });
    expect(decide(s, m(16.7, 5, 6), T.upHoldMs * 4 - 1, ladder(), env())).toBe(null);
    expect(decide(s, m(16.7, 5, 6), T.upHoldMs * 4, ladder(), env())?.action).toBe('release');
  });

  it('gives back GPU steps while the CPU is the limit (per kind, not last-in-first-out)', () => {
    const s = state({ engaged: ['scale11', 'minimap', 'prepass'] });
    const d = decide(s, m(30, 28, 8), 10_000, ladder(), env({ maxDrawDistance: 150 }));
    expect(d).toMatchObject({ action: 'release', id: 'scale11' });
  });

  it('probes a GPU step when the GPU reading is the CPU tick (starvation hides the GPU work)', () => {
    const s = state({ engaged: ['scale11', 'scale10', 'msaa', 'scale9', 'ssao', 'scale8'] });
    // 13.5 / 0.79 = 17 ms predicted: over gpuUpMs, but the reading is the 13 ms tick plus starvation
    expect(decide(s, m(16.7, 13, 13.5), T.upHoldMs, ladder(), env())).toMatchObject({
      action: 'release',
      id: 'scale8',
      reason: 'probe',
    });
    // a GPU clearly over the tick: no probe
    expect(decide(s, m(16.7, 8, 13.5), T.upHoldMs, ladder(), env())).toBe(null);
  });

  it('probes GPU steps at the target rate without a GPU timer', () => {
    const s = state({ engaged: ['scale11'] });
    expect(decide(s, m(16.7, 5, null), T.upHoldMs, ladder(), env())).toMatchObject({
      action: 'release',
      reason: 'probe',
    });
    // below the target rate, unexplained: no probe
    expect(decide(s, m(25, 15.5, null), T.upHoldMs, ladder(), env())).toBe(null);
  });
});

describe('ladder', () => {
  it('has the GPU steps first and GI last of them; the shadow map is not in it by default', () => {
    expect(DEFAULT_LADDER.slice(0, 7)).toEqual([
      'scale11',
      'scale10',
      'msaa',
      'scale9',
      'ssao',
      'scale8',
      'gi',
    ]);
    expect(DEFAULT_LADDER).not.toContain('shadow');
    expect(qualityLadder().map((s) => s.id)).toEqual([...DEFAULT_LADDER]);
  });

  it('takes steps registered by other units, at the end of their kind or after a given step', () => {
    const anim = { id: 'anim', kind: 'cpu' as const, label: 'Anim 30 Hz', factor: 0.9, apply: () => {} };
    const off = registerQualityStep(anim);
    expect(qualityLadder().at(-1)?.id).toBe('anim');
    off();
    const off2 = registerQualityStep(anim, { after: 'minimap' });
    const ids = qualityLadder().map((s) => s.id);
    expect(ids[ids.indexOf('minimap') + 1]).toBe('anim');
    off2();
    expect(qualityLadder().map((s) => s.id)).toEqual([...DEFAULT_LADDER]);
    expect(QUALITY_STEPS.anim).toBeUndefined();
  });

  it('can be replaced for A/B runs', () => {
    setQualityLadder(['shadow', 'nope', 'msaa']);
    expect(qualityLadder().map((s) => s.id)).toEqual(['shadow', 'msaa']);
    setQualityLadder(null);
    expect(qualityLadder().length).toBe(DEFAULT_LADDER.length);
  });
});

describe('effectiveDrawDistance', () => {
  it('caps the setting while a draw step is engaged', () => {
    expect(effectiveDrawDistance(600)).toBe(600);
    qualityOverrides.current = { ...baseOverrides(), drawMax: 200 };
    expect(effectiveDrawDistance(600)).toBe(200);
    expect(effectiveDrawDistance(150)).toBe(150);
    expect(effectiveDrawDistance(0)).toBe(200);
  });
});

/** The controller on a context without the timer extension, frames driven by hand. */
function controller(e: Partial<QualityEnv> = {}) {
  const gl = { getExtension: () => null } as unknown as WebGL2RenderingContext;
  const applied: QualityOverrides[] = [];
  const c = new AdaptiveQuality(gl, env(e), (o) => applied.push(o));
  let now = 1_000;
  const run = (frames: number, iv: number, cpu: number) => {
    for (let i = 0; i < frames; i++) {
      now += iv;
      c.begin(true);
      c.end();
      c.frame(now, cpu);
    }
  };
  return { c, applied, run, now: () => now };
}

describe('AdaptiveQuality', () => {
  it('walks a GPU-bound frame down the GPU steps until it fits, then back up', () => {
    const { c, applied, run } = controller();
    c.setEnabled(true);
    c.simulate = { gpuMs: 40, cpuMs: 5 };
    run(600, 16.7, 5);
    const down = c.stats();
    expect(down.engaged).toEqual(['scale11', 'scale10', 'msaa', 'scale9', 'ssao', 'scale8']);
    expect(down.bound).toBe(null);
    expect(qualityOverrides.current).toMatchObject({ renderScale: 8 / 12, msaaOff: true, ssaoOff: true });
    expect(applied.at(-1)?.renderScale).toBeCloseTo(8 / 12);
    // a fast GPU: every step goes back, one per up hold
    c.simulate = { gpuMs: 9, cpuMs: 5 };
    c.disturb();
    run(1200, 16.7, 5);
    expect(c.stats().engaged).toEqual([]);
    expect(qualityOverrides.current).toEqual(baseOverrides());
    expect(c.stats().log.filter((l) => l.reason === 'no gain')).toEqual([]);
  });

  it('walks a CPU-bound frame down the CPU steps and keeps the resolution', () => {
    const { c, run } = controller();
    c.setEnabled(true);
    c.simulate = { gpuMs: 8, cpuMs: 30 };
    run(600, 16.7, 30);
    expect(c.stats().engaged).toEqual(['minimap', 'prepass', 'draw300', 'draw200']);
    expect(qualityOverrides.current).toMatchObject({
      renderScale: 1,
      msaaOff: false,
      minimapMs: 66,
      prepassOff: true,
      drawMax: 200,
    });
  });

  it('takes the GPU first when both are over, then the CPU', () => {
    const { c, run } = controller();
    c.setEnabled(true);
    c.simulate = { gpuMs: 30, cpuMs: 20 };
    run(600, 16.7, 20);
    const e = c.stats().engaged;
    expect(e[0]).toBe('scale11');
    expect(e).toContain('minimap');
  });

  it('releases steps that did not help, then stops at a cap outside the engine; longer memory each time', () => {
    const { c, run, now } = controller();
    c.setEnabled(true);
    // a slow interval no step changes (no GPU timer: every step is checked against the interval)
    run(200, 30, 25);
    let s = c.stats();
    expect(s.engaged).toEqual([]);
    expect(s.log.filter((l) => l.reason === 'no gain').map((l) => l.id)).toEqual(['minimap', 'prepass']);
    // two flat steps in a row: 30 ms is a cap (another program, the display), not slow any more
    expect(s.capIv).toBe(30);
    expect(s.steps).toBe(4);
    run(200, 30, 25);
    expect(c.stats().steps).toBe(4);
    // faster frames: the cap is gone; once the memory runs out, slow frames get the steps again
    run(100, 16.7, 5);
    expect(c.stats().capIv).toBe(null);
    const until = s.memo.minimap.until as number;
    run(Math.ceil((until - now()) / 30) + 200, 30, 25);
    s = c.stats();
    expect(s.memo.minimap.noGains).toBe(2);
    expect((s.memo.minimap.until as number) - s.memo.minimap.at).toBe(T.memoryMs * 2);
    expect(s.capIv).toBe(30);
  });

  it('forgets a pending gain check on a disturbance (a seek would compare two views)', () => {
    const { c, run } = controller();
    c.setEnabled(true);
    c.simulate = { gpuMs: 22, cpuMs: 5 };
    // engaged after the settle frames and the samples; its gain check is still pending
    run(T.settleFrames + T.minSamples + 5, 16.7, 5);
    expect(c.stats().engaged).toEqual(['scale11']);
    // a heavier view right after the step: without the reset, scale11 would look useless
    c.disturb();
    c.simulate = { gpuMs: 26, cpuMs: 5 };
    run(T.settleFrames + T.minSamples, 16.7, 5);
    expect(c.stats().log.filter((l) => l.reason === 'no gain')).toEqual([]);
  });

  it('measures nothing while off and unwatched, and releases everything when switched off', () => {
    const { c, applied, run } = controller();
    run(100, 16.7, 5);
    expect(c.window.summary(1e9).frames).toBe(0);
    const unwatch = watchPerf();
    run(100, 20, 5);
    unwatch();
    unwatch();
    expect(perfWatch.count).toBe(0);
    expect(c.window.summary(1_000 + 200 * 18.35).fps).toBeCloseTo(50, 0);
    expect(c.stats().engaged).toEqual([]);
    c.setEnabled(true);
    c.simulate = { gpuMs: 40, cpuMs: 5 };
    run(200, 16.7, 5);
    expect(c.stats().engaged.length).toBeGreaterThan(0);
    c.setEnabled(false);
    expect(c.stats().engaged).toEqual([]);
    expect(applied.at(-1)).toEqual(baseOverrides());
  });

  it('is not moved by hitches (medians)', () => {
    const { c, run } = controller();
    c.setEnabled(true);
    run(200, 16.7, 6);
    // three shader-compile frames in a row, then normal again
    run(3, 400, 380);
    run(10, 16.7, 6);
    run(3, 400, 380);
    run(200, 16.7, 6);
    expect(c.stats().steps).toBe(0);
  });

  it('skips gaps and holds decisions after a disturbance', () => {
    const { c, run } = controller();
    c.setEnabled(true);
    c.simulate = { gpuMs: 40, cpuMs: 5 };
    run(T.settleFrames + T.minSamples - 1, 16.7, 5);
    expect(c.stats().steps).toBe(0);
    c.disturb();
    run(T.minSamples, 16.7, 5);
    expect(c.stats().steps).toBe(0);
    // a hidden window: one long gap is not a sample
    run(1, 2_000, 5);
    run(T.settleFrames + 2, 16.7, 5);
    expect(c.stats().steps).toBe(1);
  });
});

describe('MedianRing', () => {
  it('keeps the latest samples and gives their median', () => {
    const r = new MedianRing(4);
    expect(r.median()).toBe(null);
    r.push(5);
    expect(r.median()).toBe(5);
    r.push(1);
    r.push(9);
    expect(r.median()).toBe(5);
    r.push(100);
    expect(r.median()).toBe(7);
    // the oldest (5) drops out
    r.push(2);
    expect(r.count).toBe(4);
    expect(r.median()).toBe(5.5);
    r.clear();
    expect(r.median()).toBe(null);
  });
});

describe('PerfWindow', () => {
  it('gives fps and frame / CPU / GPU percentiles over the span', () => {
    const w = new PerfWindow();
    let t = 0;
    for (let i = 0; i < 100; i++) {
      t += 20;
      w.push(t, 20, 8);
      w.pushGpu(t, 12);
    }
    t += 100;
    w.push(t, 100, 30);
    const s = w.summary(t, 2000);
    // t = 100 … 2000 and 2100
    expect(s.frames).toBe(97);
    expect(s.frameP50).toBe(20);
    expect(s.frameP99).toBe(100);
    expect(s.cpuP50).toBe(8);
    expect(s.cpuP99).toBe(30);
    expect(s.gpuP50).toBe(12);
    expect(s.fps).toBeCloseTo((97 * 1000) / (96 * 20 + 100), 3);
    // nothing in the span
    expect(w.summary(t + 5_000).frames).toBe(0);
    expect(w.summary(t + 5_000).gpuP50).toBe(null);
  });

  it('keeps the last 256 frames', () => {
    const w = new PerfWindow();
    for (let i = 1; i <= 1000; i++) w.push(i * 4, 4, 1);
    expect(w.summary(4000, 60_000).frames).toBe(256);
  });
});

describe('display refresh rate (unit 150)', () => {
  /** `frames` frames at `iv` ms (alternating ±jitter), each with a CPU tick and, when given, a GPU time. */
  const feed = (r: RefreshEstimate, frames: number, iv: number, cpu: number, gpu?: number, jitter = 0) => {
    for (let i = 0; i < frames; i++) {
      r.push(iv + (i % 2 ? jitter : -jitter), cpu);
      if (gpu !== undefined) r.pushGpu(gpu);
    }
  };
  const W = REFRESH_TUNING.frames;

  it('reads 60 Hz and faster displays from the intervals alone', () => {
    const r = new RefreshEstimate();
    feed(r, W - 1, 16.67, 12);
    expect(r.periodMs).toBe(null);
    feed(r, 1, 16.67, 12);
    expect(r.periodMs).toBeCloseTo(16.67, 2);
    const fast = new RefreshEstimate();
    feed(fast, W, 6.94, 5);
    expect(fast.hz).toBeCloseTo(144, 0);
  });

  it('takes a slower display only when the engine had headroom (GPU timings)', () => {
    const r = new RefreshEstimate();
    feed(r, W, 18.52, 5); // no GPU timer: could be a GPU-bound frame
    expect(r.periodMs).toBe(null);
    feed(r, W, 18.52, 5, 9, 0.15);
    expect(r.periodMs).toBeCloseTo(18.37, 2); // the low percentile of the jitter
    expect(r.hz).toBeGreaterThan(54);
    // a GPU-bound 60 Hz display: every frame takes two refreshes, the GPU has no headroom
    const bound = new RefreshEstimate();
    feed(bound, W * 3, 33.33, 6, 21);
    expect(bound.periodMs).toBe(null);
    // known 60 Hz, then a heavy scene: stays 60 Hz
    feed(r, W, 16.67, 5, 9);
    feed(r, W * 2, 33.33, 6, 21);
    expect(r.periodMs).toBeCloseTo(16.67, 2);
    // moved to a faster display: lowered at once
    feed(r, W, 6.94, 5);
    expect(r.periodMs).toBeCloseTo(6.94, 2);
    // frames held back outside the engine at a steady 30 Hz (headroom in the engine): a known 60 Hz is replaced only
    // after REFRESH_TUNING.confirm windows in a row
    const held = new RefreshEstimate();
    feed(held, W, 16.67, 5, 9);
    for (let i = 1; i < REFRESH_TUNING.confirm; i++) {
      feed(held, W, 33.33, 5, 9);
      expect(held.periodMs).toBeCloseTo(16.67, 2);
    }
    feed(held, W, 33.33, 5, 9);
    expect(held.periodMs).toBeCloseTo(33.33, 2);
    // an unsteady window (hitches between display-rate frames) is no display rate
    const shaky = new RefreshEstimate();
    feed(shaky, W, 28, 5, 9, 6); // 22 and 34 ms
    expect(shaky.periodMs).toBe(null);
    // implausible intervals are ignored
    const odd = new RefreshEstimate();
    feed(odd, W, 2, 1, 1);
    feed(odd, W, 90, 1, 1);
    expect(odd.periodMs).toBe(null);
  });

  it('caps the interval at a display under 54.5 Hz', () => {
    expect(capOf({ capIv: null, displayIv: 16.67 })).toBe(null);
    expect(capOf({ capIv: null, displayIv: 18.18 })).toBe(null); // 55 Hz: the slack covers it
    expect(capOf({ capIv: null, displayIv: 18.52 })).toBe(18.52);
    expect(capOf({ capIv: 30, displayIv: 18.52 })).toBe(30);
    expect(capOf({ capIv: 17, displayIv: null })).toBe(17);
    expect(classify(m(18.52, 5, null), T, capOf({ capIv: null, displayIv: 18.52 }))).toBe(null);
    expect(classify(m(18.52, 5, null), T, null)).toBe('gpu');
  });

  it('a controller that knows the 54 Hz display stays at full quality at its rate, and still acts when slow', () => {
    // before: the display's refresh reads as slow frames, and steps are engaged and released
    const before = controller();
    before.c.setEnabled(true);
    before.run(600, 18.52, 5);
    expect(before.c.stats().steps).toBeGreaterThan(0);
    // after: the refresh is known up front
    const { c, run } = controller();
    c.refresh.periodMs = 18.52;
    c.setEnabled(true);
    run(600, 18.52, 5);
    let s = c.stats();
    expect(s.steps).toBe(0);
    expect(s.bound).toBe(null);
    expect(s.displayHz).toBeCloseTo(54, 0);
    // a CPU-bound frame on that display is still slow: the CPU steps are tried (and released, since this
    // simulated interval never moves)
    run(300, 30, 25);
    s = c.stats();
    expect(s.log.find((l) => l.action === 'engage')).toMatchObject({ id: 'minimap', reason: 'cpu' });
  });
});
