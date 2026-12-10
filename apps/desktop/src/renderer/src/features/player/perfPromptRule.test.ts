import { describe, expect, it } from 'vitest';
import {
  initialPromptState,
  PROMPT_TUNING,
  type PromptSample,
  type PromptState,
  slowSample,
  stepPrompt,
} from './perfPromptRule';

const T = PROMPT_TUNING;
const slow: PromptSample = {
  dt: T.periodMs,
  eligible: true,
  active: true,
  fps: 38,
  frames: 76,
  cpuMs: 21,
  gpuMs: 24,
};
const fast: PromptSample = { ...slow, fps: 60, frames: 120, cpuMs: 9, gpuMs: 11 };

function run(s: PromptState, x: PromptSample, ms: number): PromptState {
  let out = s;
  for (let t = 0; t < ms; t += x.dt) out = stepPrompt(out, x);
  return out;
}

describe('slowSample', () => {
  it('needs fps under 55 with the engine busy', () => {
    expect(slowSample(slow)).toBe(true);
    expect(slowSample(fast)).toBe(false);
    expect(slowSample({ ...slow, fps: 54.4 })).toBe(true);
    expect(slowSample({ ...slow, fps: 55 })).toBe(false);
    // a 50 Hz display (or frames held back outside the engine): nothing Target 60 fps could fix
    expect(slowSample({ ...slow, fps: 50, cpuMs: 6, gpuMs: 8 })).toBe(false);
    // the CPU alone, or the GPU alone, at 70 % of the budget
    expect(slowSample({ ...slow, cpuMs: 12, gpuMs: null })).toBe(true);
    expect(slowSample({ ...slow, cpuMs: 4, gpuMs: 12 })).toBe(true);
    // too few frames in the window
    expect(slowSample({ ...slow, frames: 5 })).toBe(false);
    // a very slow machine still counts
    expect(slowSample({ ...slow, fps: 6, frames: 12 })).toBe(true);
  });
});

describe('stepPrompt', () => {
  it('shows after 20 s of slow active playback, with the mean fps', () => {
    let s = run(initialPromptState(), slow, T.sustainMs - T.periodMs);
    expect(s.show).toBe(false);
    s = stepPrompt(s, { ...slow, fps: 42 });
    expect(s.show).toBe(true);
    expect(s.fps).toBeCloseTo((38 * (T.sustainMs / T.periodMs - 1) + 42) / (T.sustainMs / T.periodMs), 6);
    // stays shown
    expect(stepPrompt(s, fast).show).toBe(true);
  });

  it('holds the count while playback is paused, loading, scrubbing or unfocused', () => {
    let s = run(initialPromptState(), slow, 10_000);
    const held = run(s, { ...slow, active: false }, 60_000);
    expect(held).toEqual(s);
    s = run(held, slow, 10_000);
    expect(s.show).toBe(true);
  });

  it('takes slow time back on fast samples, so a short dip never adds up', () => {
    let s = initialPromptState();
    for (let i = 0; i < 20; i++) {
      s = run(s, slow, 5_000);
      s = run(s, fast, 5_000);
    }
    expect(s.show).toBe(false);
    expect(s.slowMs).toBe(0);
    // mostly slow with short recoveries still adds up
    for (let i = 0; i < 10 && !s.show; i++) {
      s = run(s, slow, 4_000);
      s = run(s, fast, 1_000);
    }
    expect(s.show).toBe(true);
  });

  it('clears when not eligible (Target 60 fps on, answered, Not now)', () => {
    const s = run(initialPromptState(), slow, 15_000);
    expect(stepPrompt(s, { ...slow, eligible: false })).toEqual(initialPromptState());
    const shown = run(initialPromptState(), slow, T.sustainMs);
    expect(shown.show).toBe(true);
    expect(stepPrompt(shown, { ...slow, eligible: false }).show).toBe(false);
  });

  it('follows its tuning (e2e shortens it)', () => {
    const t = { ...T, sustainMs: 2_000 };
    let s = initialPromptState();
    for (let i = 0; i < 4; i++) s = stepPrompt(s, slow, t);
    expect(s.show).toBe(true);
  });
});
