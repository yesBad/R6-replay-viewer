/**
 * Track sampling helpers. Tracks are parallel typed arrays: `t` (seconds, ascending) and values with
 * a fixed stride. Values are HELD outside the sampled range and across gaps larger than `maxGap`.
 */
import type { Quat, Vec3 } from '../contracts/common';
import { slerp } from './quat';

/** Index of the last sample with times[i] <= t, or -1 if t is before the first sample. */
export function lowerIndex(times: ArrayLike<number>, t: number): number {
  let lo = 0;
  let hi = times.length - 1;
  if (hi < 0 || t < times[0]) return -1;
  if (t >= times[hi]) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export interface SampleOptions {
  /** Do not interpolate across gaps longer than this (seconds); hold the earlier value. */
  maxGap?: number;
}

/** Sample a strided track (stride components per sample) with linear interpolation. */
export function sampleTrack(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  stride: number,
  t: number,
  out: number[] = new Array(stride).fill(0),
  opts: SampleOptions = {},
): number[] | null {
  const n = times.length;
  if (n === 0) return null;
  const i = lowerIndex(times, t);
  if (i < 0) {
    for (let k = 0; k < stride; k++) out[k] = values[k];
    return out;
  }
  if (i >= n - 1) {
    for (let k = 0; k < stride; k++) out[k] = values[(n - 1) * stride + k];
    return out;
  }
  const t0 = times[i];
  const t1 = times[i + 1];
  const gap = t1 - t0;
  const a = gap > 0 && !(opts.maxGap !== undefined && gap > opts.maxGap) ? (t - t0) / gap : 0;
  for (let k = 0; k < stride; k++) {
    const v0 = values[i * stride + k];
    const v1 = values[(i + 1) * stride + k];
    out[k] = v0 + (v1 - v0) * a;
  }
  return out;
}

export function sampleVec3(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  t: number,
  out: Vec3 = [0, 0, 0],
  opts?: SampleOptions,
): Vec3 | null {
  return sampleTrack(times, values, 3, t, out, opts) as Vec3 | null;
}

/** Sample a quaternion track with slerp (short path). */
export function sampleQuat(
  times: ArrayLike<number>,
  values: ArrayLike<number>,
  t: number,
  out: Quat = [0, 0, 0, 1],
  opts: SampleOptions = {},
): Quat | null {
  const n = times.length;
  if (n === 0) return null;
  const i = lowerIndex(times, t);
  const at = (j: number): Quat => [values[j * 4], values[j * 4 + 1], values[j * 4 + 2], values[j * 4 + 3]];
  if (i < 0) return Object.assign(out, at(0));
  if (i >= n - 1) return Object.assign(out, at(n - 1));
  const gap = times[i + 1] - times[i];
  if (gap <= 0 || (opts.maxGap !== undefined && gap > opts.maxGap)) return Object.assign(out, at(i));
  return slerp(at(i), at(i + 1), (t - times[i]) / gap, out);
}

/** Step (hold) sampling for discrete tracks such as stance/lean. */
export function sampleStep<T extends ArrayLike<number>>(
  times: ArrayLike<number>,
  values: T,
  t: number,
): number | undefined {
  const n = times.length;
  if (n === 0) return undefined;
  const i = lowerIndex(times, t);
  return values[Math.max(0, i)];
}

/** Shortest signed angle difference b - a (radians) in (-π, π]. */
export function angleDelta(a: number, b: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d <= -Math.PI) d += Math.PI * 2;
  return d;
}

export function lerpAngle(a: number, b: number, t: number): number {
  return a + angleDelta(a, b) * t;
}
