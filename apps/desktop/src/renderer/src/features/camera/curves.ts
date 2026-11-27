/**
 * Pure interpolation helpers for the camera ViewSampler (no three.js, no DOM).
 *
 * Replay tracks are sent "only when the value changes" (rec-format.md §2), at a nominal ~28.6 Hz tick.
 * A gap much longer than one tick therefore means "the value did not change", so blindly interpolating
 * across it smears a later flick or a start-of-walk over the whole gap. The **hold rule** keeps the
 * earlier value until one tick before the next sample and only then moves (characters.md §2).
 */
import { lowerIndex, type Quat, slerp, type Vec3 } from '@r6/shared';

/** How a track is interpolated between samples. */
export interface HoldRule {
  /** Gaps longer than this (s) hold the earlier value until `next − tick`. */
  holdGap: number;
  /** Nominal sample interval (s); the move after a hold happens over this long. */
  tick: number;
  /** Steps longer than this (m) are teleports: hold, then jump (vec3 tracks only). */
  cutDist?: number;
}

/** Default replication tick (28.6 Hz, rec-format.md §2). */
export const DEFAULT_TICK = 1 / 28.6;

/** Median sample interval of a track (first ~400 deltas), clamped to [1/120, 0.1] s. */
export function nominalTick(times: ArrayLike<number>): number {
  const n = Math.min(times.length - 1, 400);
  const d: number[] = [];
  for (let i = 0; i < n; i++) {
    const g = times[i + 1] - times[i];
    if (g > 1e-4) d.push(g);
  }
  if (d.length < 3) return DEFAULT_TICK;
  d.sort((a, b) => a - b);
  return Math.max(1 / 120, Math.min(0.1, d[d.length >> 1]));
}

/** Interpolation factor inside segment [t0, t1] under the hold rule. */
export function holdFactor(t: number, t0: number, t1: number, rule: HoldRule): number {
  const gap = t1 - t0;
  if (gap <= 0) return 0;
  if (gap > rule.holdGap) {
    const start = t1 - Math.min(rule.tick, gap);
    return t <= start ? 0 : Math.min(1, (t - start) / (t1 - start));
  }
  return Math.max(0, Math.min(1, (t - t0) / gap));
}

/** Clamp to [0, 1]; NaN → 0. */
export const unit = (x: number): number => (x > 0 ? Math.min(x, 1) : 0);

export const smoothstep = (x: number): number => {
  const u = unit(x);
  return u * u * (3 - 2 * u);
};

export const smootherstep = (x: number): number => {
  const u = unit(x);
  return u * u * u * (u * (u * 6 - 15) + 10);
};

export const easeOutCubic = (x: number): number => 1 - (1 - unit(x)) ** 3;

/** Frame-rate independent exponential smoothing factor for a time constant `tau` (s). */
export const expSmoothing = (dt: number, tau: number): number =>
  tau <= 0 ? 1 : 1 - Math.exp(-Math.max(0, dt) / tau);

function dist(a: ArrayLike<number>, ai: number, b: ArrayLike<number>, bi: number): number {
  return Math.hypot(a[ai] - b[bi], a[ai + 1] - b[bi + 1], a[ai + 2] - b[bi + 2]);
}

const _p0: Vec3 = [0, 0, 0];
const _p3: Vec3 = [0, 0, 0];

/**
 * Centripetal Catmull-Rom (α = 0.5, Barry–Goldman pyramid) between p1 and p2 at u ∈ [0, 1].
 * Centripetal knots never form cusps or self-intersections and overshoot less than uniform
 * Catmull-Rom at sharp turns (a few % of the ~10 cm sample spacing), so the eye path stays smooth
 * through corners without the loops a uniform spline makes when sample spacing varies.
 */
export function catmullRomCentripetal(
  p0: Readonly<Vec3>,
  p1: Readonly<Vec3>,
  p2: Readonly<Vec3>,
  p3: Readonly<Vec3>,
  u: number,
  out: Vec3 = [0, 0, 0],
): Vec3 {
  const knot = (a: Readonly<Vec3>, b: Readonly<Vec3>) =>
    Math.max(Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])), 1e-4);
  const k0 = 0;
  const k1 = k0 + knot(p0, p1);
  const k2 = k1 + knot(p1, p2);
  const k3 = k2 + knot(p2, p3);
  const s = k1 + (k2 - k1) * u;
  for (let c = 0; c < 3; c++) {
    const a1 = ((k1 - s) / (k1 - k0)) * p0[c] + ((s - k0) / (k1 - k0)) * p1[c];
    const a2 = ((k2 - s) / (k2 - k1)) * p1[c] + ((s - k1) / (k2 - k1)) * p2[c];
    const a3 = ((k3 - s) / (k3 - k2)) * p2[c] + ((s - k2) / (k3 - k2)) * p3[c];
    const b1 = ((k2 - s) / (k2 - k0)) * a1 + ((s - k0) / (k2 - k0)) * a2;
    const b2 = ((k3 - s) / (k3 - k1)) * a2 + ((s - k1) / (k3 - k1)) * a3;
    out[c] = ((k2 - s) / (k2 - k1)) * b1 + ((s - k1) / (k2 - k1)) * b2;
  }
  return out;
}

/**
 * Sample a vec3 track (stride 3) with centripetal Catmull-Rom, the hold rule and the teleport cut.
 * Values are held before the first and after the last sample.
 */
export function sampleVec3Smooth(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  t: number,
  rule: HoldRule,
  out: Vec3 = [0, 0, 0],
): Vec3 | null {
  const n = times.length;
  if (n === 0) return null;
  const i = lowerIndex(times, t);
  const set = (j: number) => {
    out[0] = values[j * 3];
    out[1] = values[j * 3 + 1];
    out[2] = values[j * 3 + 2];
    return out;
  };
  if (i < 0) return set(0);
  if (i >= n - 1) return set(n - 1);
  const t0 = times[i];
  const t1 = times[i + 1];
  const i1 = i * 3;
  const i2 = (i + 1) * 3;
  const d12 = dist(values, i1, values, i2);
  if (d12 < 1e-6) return set(i);
  const cut = rule.cutDist ?? Number.POSITIVE_INFINITY;
  if (d12 > cut) return t < t1 ? set(i) : set(i + 1);
  const p1: Vec3 = [values[i1], values[i1 + 1], values[i1 + 2]];
  const p2: Vec3 = [values[i2], values[i2 + 1], values[i2 + 2]];
  const gap = t1 - t0;
  const u = holdFactor(t, t0, t1, rule);
  if (gap > rule.holdGap) {
    // held, then a one-tick move: no neighbours are meaningful here.
    for (let c = 0; c < 3; c++) out[c] = p1[c] + (p2[c] - p1[c]) * u;
    return out;
  }
  // neighbour before p1 (else reflect p2 through p1)
  let hasP0 = false;
  if (i > 0 && t0 - times[i - 1] <= rule.holdGap) {
    const d01 = dist(values, (i - 1) * 3, values, i1);
    if (d01 > 1e-4 && d01 <= cut) {
      _p0[0] = values[(i - 1) * 3];
      _p0[1] = values[(i - 1) * 3 + 1];
      _p0[2] = values[(i - 1) * 3 + 2];
      hasP0 = true;
    }
  }
  if (!hasP0) for (let c = 0; c < 3; c++) _p0[c] = 2 * p1[c] - p2[c];
  let hasP3 = false;
  if (i + 2 < n && times[i + 2] - t1 <= rule.holdGap) {
    const d23 = dist(values, i2, values, (i + 2) * 3);
    if (d23 > 1e-4 && d23 <= cut) {
      _p3[0] = values[(i + 2) * 3];
      _p3[1] = values[(i + 2) * 3 + 1];
      _p3[2] = values[(i + 2) * 3 + 2];
      hasP3 = true;
    }
  }
  if (!hasP3) for (let c = 0; c < 3; c++) _p3[c] = 2 * p2[c] - p1[c];
  return catmullRomCentripetal(_p0, p1, p2, _p3, u, out);
}

/** Sample a quaternion track (stride 4) with short-path slerp and the hold rule. */
export function sampleQuatHold(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  t: number,
  rule: HoldRule,
  out: Quat = [0, 0, 0, 1],
): Quat | null {
  const n = times.length;
  if (n === 0) return null;
  const i = lowerIndex(times, t);
  const set = (j: number) => {
    out[0] = values[j * 4];
    out[1] = values[j * 4 + 1];
    out[2] = values[j * 4 + 2];
    out[3] = values[j * 4 + 3];
    return out;
  };
  if (i < 0) return set(0);
  if (i >= n - 1) return set(n - 1);
  const u = holdFactor(t, times[i], times[i + 1], rule);
  if (u <= 0) return set(i);
  if (u >= 1) return set(i + 1);
  const a: Quat = [values[i * 4], values[i * 4 + 1], values[i * 4 + 2], values[i * 4 + 3]];
  const b: Quat = [values[i * 4 + 4], values[i * 4 + 5], values[i * 4 + 6], values[i * 4 + 7]];
  return slerp(a, b, u, out);
}

/** Sample a scalar track linearly under the hold rule (undefined when empty). */
export function sampleScalarHold(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  t: number,
  rule: HoldRule,
): number | undefined {
  const n = times.length;
  if (n === 0) return undefined;
  const i = lowerIndex(times, t);
  if (i < 0) return values[0];
  if (i >= n - 1) return values[n - 1];
  const u = holdFactor(t, times[i], times[i + 1], rule);
  return values[i] + (values[i + 1] - values[i]) * u;
}

/**
 * Eased step keys: a piecewise signal that moves to `target[k]` over `dur[k]` seconds (smoothstep)
 * starting at `t[k]`, from wherever the previous key had got to. `start[k]` caches the value at t[k],
 * so evaluation is a binary search plus one ease, and rapid changes chain without popping.
 */
export interface EaseKeys {
  t: Float64Array;
  target: Float32Array;
  dur: Float32Array;
  start: Float32Array;
  initial: number;
}

export interface EaseKey {
  t: number;
  target: number;
  dur: number;
}

export function buildEaseKeys(initial: number, keys: readonly EaseKey[]): EaseKeys {
  const sorted = [...keys].sort((a, b) => a.t - b.t);
  const n = sorted.length;
  const out: EaseKeys = {
    t: new Float64Array(n),
    target: new Float32Array(n),
    dur: new Float32Array(n),
    start: new Float32Array(n),
    initial,
  };
  for (let k = 0; k < n; k++) {
    out.t[k] = sorted[k].t;
    out.target[k] = sorted[k].target;
    out.dur[k] = Math.max(0, sorted[k].dur);
    out.start[k] = k === 0 ? initial : evalKey(out, k - 1, sorted[k].t);
  }
  return out;
}

function evalKey(keys: EaseKeys, k: number, t: number): number {
  const s = keys.start[k];
  const d = keys.dur[k];
  const e = d <= 0 ? 1 : smoothstep((t - keys.t[k]) / d);
  return s + (keys.target[k] - s) * e;
}

export function evalEaseKeys(keys: EaseKeys, t: number): number {
  const k = lowerIndex(keys.t, t);
  return k < 0 ? keys.initial : evalKey(keys, k, t);
}

/** Binomial 5-tap kernel offsets (fractions of the window) and weights. */
export const SMOOTH_TAPS = [-0.5, -0.25, 0, 0.25, 0.5] as const;
export const SMOOTH_WEIGHTS = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16] as const;
