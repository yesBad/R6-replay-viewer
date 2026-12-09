import { describe, expect, it } from 'vitest';
import {
  DYNRES_STEPS,
  DYNRES_TUNING,
  DynamicResolution,
  type DynResState,
  decideStep,
  initialDynResState,
} from './DynamicResolution';

const T = DYNRES_TUNING;

function state(step: number, ms: number, o: Partial<DynResState> = {}): DynResState {
  return { ...initialDynResState(), step, ms, samples: T.minSamples, lastChange: 0, ...o };
}

describe('decideStep', () => {
  it('holds until enough samples', () => {
    expect(decideStep({ ...state(0, 40), samples: T.minSamples - 1 }, 10_000)).toBe(0);
    expect(decideStep({ ...state(0, 40), ms: null }, 10_000)).toBe(0);
  });

  it('steps down over budget, one step at a time, after the down hold', () => {
    expect(decideStep(state(0, 30), T.downHoldMs)).toBe(1);
    expect(decideStep(state(0, 30), T.downHoldMs - 1)).toBe(0);
    expect(decideStep(state(DYNRES_STEPS.length - 1, 30), 10_000)).toBe(DYNRES_STEPS.length - 1);
  });

  it('stays inside the hysteresis band', () => {
    expect(decideStep(state(0, 14.5), 10_000)).toBe(0);
    // 13 ms at 10/12: the step up predicts 13 × (12/11 ÷ 10/12 …) over upMs
    expect(decideStep(state(2, 13), 10_000)).toBe(2);
  });

  it('steps up when the step above is predicted under budget, after the up hold', () => {
    expect(decideStep(state(2, 8), T.upHoldMs)).toBe(1);
    expect(decideStep(state(2, 8), T.upHoldMs - 1)).toBe(2);
  });

  it('does not go down when the step below was measured and was no faster (triangle-bound frame)', () => {
    const seen = DYNRES_STEPS.map(() => null) as DynResState['seen'];
    seen[1] = { ms: 29.5, at: 5_000 };
    expect(decideStep(state(0, 30, { seen }), 6_000)).toBe(0);
    // remembered for memoryMs only
    expect(decideStep(state(0, 30, { seen }), 5_000 + T.memoryMs + 1)).toBe(1);
  });

  it('goes back up when the step above was measured no slower than here', () => {
    const seen = DYNRES_STEPS.map(() => null) as DynResState['seen'];
    seen[0] = { ms: 30.5, at: 1_000 };
    expect(decideStep(state(1, 30, { seen }), 1_000 + T.upHoldMs)).toBe(0);
    // a real gain down here, still over budget: further down
    seen[0] = { ms: 40, at: 1_000 };
    expect(decideStep(state(1, 30, { seen }), 1_000 + T.upHoldMs)).toBe(2);
    // a real gain, inside the band: stay
    expect(decideStep(state(1, 14, { seen }), 1_000 + T.upHoldMs)).toBe(1);
  });
});

describe('DynamicResolution', () => {
  /** A context without the timer extension. */
  const gl = { getExtension: () => null } as unknown as WebGL2RenderingContext;

  it('applies full resolution when switched on and off, and steps down on a simulated slow GPU', () => {
    const applied: number[] = [];
    const d = new DynamicResolution(gl, (s) => applied.push(s));
    d.setEnabled(true);
    expect(applied.at(-1)).toBe(1);
    d.simulateMs = 40;
    let t = 0;
    const realNow = performance.now;
    try {
      performance.now = () => t;
      for (let i = 0; i < 400; i++) {
        t += 16;
        d.begin(true);
        d.end(t, 5);
      }
    } finally {
      performance.now = realNow;
    }
    expect(d.scale).toBeCloseTo(DYNRES_STEPS[DYNRES_STEPS.length - 1]);
    expect(applied.at(-1)).toBeCloseTo(8 / 12);
    expect(d.stats().steps).toBe(DYNRES_STEPS.length - 1);
    d.setEnabled(false);
    expect(applied.at(-1)).toBe(1);
  });

  it('stays at full resolution on a fast GPU', () => {
    const applied: number[] = [];
    const d = new DynamicResolution(gl, (s) => applied.push(s));
    d.setEnabled(true);
    d.simulateMs = 9;
    for (let i = 0; i < 300; i++) {
      d.begin(true);
      d.end(i * 16, 5);
    }
    expect(d.scale).toBe(1);
    expect(d.stats().steps).toBe(0);
  });
});
