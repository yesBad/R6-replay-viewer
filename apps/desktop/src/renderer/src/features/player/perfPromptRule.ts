/**
 * When to offer Target 60 fps (unit 102): the player shows a one-time banner when playback at the preset's
 * quality (Target 60 fps off) runs below 55 fps for 20 s of active playback, and the engine is the limit.
 *
 * `stepPrompt` (pure) runs on samples every `periodMs`:
 *  - `eligible`: Target 60 fps off, the prompt never answered (Enable / Don't ask again persist in
 *    `render.targetFpsPrompt`), and not put off this session (Not now). Not eligible clears the count.
 *  - `active`: playing, not scrubbing, the loading screen gone, the window visible and focused, and
 *    `quietMs` past the last seek, scrub, round, view or loading change (their first frames are no measure).
 *    Inactive samples hold the count where it is.
 *  - slow: the 2 s window's fps under `fps`, with the engine busy: the CPU tick or the GPU at `busyShare` of the
 *    60 fps budget or more. A display that refreshes below 60 Hz, or frames held back by something outside the
 *    engine, give no prompt (Target 60 fps could not help them).
 *  - The slow time adds up; a fast sample takes back `decay` × its time, so short recoveries do not restart it.
 */

export const PROMPT_TUNING = {
  /** fps under which a sample counts as slow. */
  fps: 55,
  /** Slow active playback before the banner shows (ms). */
  sustainMs: 20_000,
  /** A fast sample takes back this many ms of slow time per ms. */
  decay: 1,
  /** The engine is the limit: CPU tick p50 or GPU p50 at least this share of the 60 fps budget. */
  busyShare: 0.7,
  /** Samples ignored after a seek, scrub, round / view change, loading or refocus (ms). */
  quietMs: 3000,
  /** Sample period (ms). */
  periodMs: 500,
  /** Frames the 2 s window needs before a sample counts (4 fps). */
  minFrames: 8,
  /** The window must be focused (e2e turns it off: the test window may not hold the focus). */
  focus: true,
};
export type PromptTuning = typeof PROMPT_TUNING;

export interface PromptSample {
  /** ms since the previous sample. */
  dt: number;
  eligible: boolean;
  active: boolean;
  fps: number;
  frames: number;
  cpuMs: number;
  gpuMs: number | null;
}

export interface PromptState {
  /** Slow active time counted (ms). */
  slowMs: number;
  /** Show the banner. */
  show: boolean;
  /** Mean fps of the slow samples (the banner's number). */
  fps: number;
  slowSamples: number;
}

export function initialPromptState(): PromptState {
  return { slowMs: 0, show: false, fps: 0, slowSamples: 0 };
}

/** Is this sample slow playback the engine could speed up? */
export function slowSample(x: PromptSample, t: PromptTuning = PROMPT_TUNING): boolean {
  if (x.frames < t.minFrames || !(x.fps > 0)) return false;
  const busy = (1000 / 60) * t.busyShare;
  return x.fps < t.fps && (x.cpuMs >= busy || (x.gpuMs ?? 0) >= busy);
}

export function stepPrompt(s: PromptState, x: PromptSample, t: PromptTuning = PROMPT_TUNING): PromptState {
  if (!x.eligible) return s.slowMs || s.show ? initialPromptState() : s;
  if (s.show || !x.active) return s;
  if (slowSample(x, t)) {
    const n = s.slowSamples + 1;
    const slowMs = s.slowMs + x.dt;
    return { slowMs, show: slowMs >= t.sustainMs, fps: s.fps + (x.fps - s.fps) / n, slowSamples: n };
  }
  if (x.frames < t.minFrames) return s;
  const slowMs = Math.max(0, s.slowMs - x.dt * t.decay);
  return slowMs === 0 ? initialPromptState() : { ...s, slowMs };
}
