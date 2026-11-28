/**
 * Analytic two-bone IK (law of cosines) + limb frame rotations. Pure math on plain arrays.
 *
 *   root ──a── mid ──b── end      the mid joint is placed in the plane (root, target, pole), on the pole side.
 *
 * Unreachable targets are clamped: the limb straightens toward the target (too far) or folds to the
 * minimum reach |a − b| (too near). `limbRotation` turns joint positions into a bone rotation that maps
 * the bind frame (bone direction + bind pole) onto the posed frame, so limb twist stays stable.
 */
import type { Quat, Vec3 } from '@r6/shared';
import { clamp, qconj, qFromBasis, qmul, vcross, vdot, vlen, vmadd, vnorm, vscale, vsub } from './math3';

export interface TwoBoneResult {
  mid: Vec3;
  end: Vec3;
  /** Unit bend direction actually used (⊥ root→end). */
  pole: Vec3;
  /** Distance root → target before clamping. */
  reach: number;
  /** True when the target was outside [|a − b|, a + b]. */
  clamped: boolean;
}

const EPS = 1e-4;

/** Any unit vector perpendicular to `d` (deterministic). */
export function perpendicular(d: Readonly<Vec3>): Vec3 {
  const ref: Vec3 = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  return vnorm(vcross(vcross(d, ref), d), [1, 0, 0]);
}

/** Component of `v` orthogonal to unit `d`, normalised (falls back to a deterministic perpendicular). */
export function orthoNormal(v: Readonly<Vec3>, d: Readonly<Vec3>): Vec3 {
  const o = vmadd(v, d, -vdot(v, d));
  return vlen(o) > 1e-6 ? vnorm(o) : perpendicular(d);
}

export function solveTwoBone(
  root: Readonly<Vec3>,
  a: number,
  b: number,
  target: Readonly<Vec3>,
  poleHint: Readonly<Vec3>,
): TwoBoneResult {
  const d = vsub(target, root);
  const reach = vlen(d);
  const dir = reach > 1e-9 ? vscale(d, 1 / reach) : vnorm(poleHint, [0, 0, -1]);
  const lo = Math.abs(a - b) + EPS;
  const hi = Math.max(lo, a + b - EPS);
  const c = clamp(reach, lo, hi);
  const clamped = reach > a + b || reach < Math.abs(a - b);
  const pole = orthoNormal(poleHint, dir);
  const cosA = clamp((a * a + c * c - b * b) / (2 * a * c || 1e-9), -1, 1);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const mid = vmadd(vmadd(root, dir, a * cosA), pole, a * sinA);
  const end = vmadd(root, dir, c);
  return { mid, end, pole, reach, clamped };
}

/** Orthonormal frame quaternion: X = dir, Y = pole ⊥ dir, Z = X × Y. */
export function frameQuat(dir: Readonly<Vec3>, pole: Readonly<Vec3>): Quat {
  const x = vnorm(dir);
  const y = orthoNormal(pole, x);
  const z = vcross(x, y);
  return qFromBasis(x, y, z);
}

/**
 * Rotation taking a bone from its bind frame (bindDir, bindPole) to the posed frame (dir, pole).
 * Identity when posed == bind.
 */
export function limbRotation(
  bindDir: Readonly<Vec3>,
  bindPole: Readonly<Vec3>,
  dir: Readonly<Vec3>,
  pole: Readonly<Vec3>,
): Quat {
  return qmul(frameQuat(dir, pole), qconj(frameQuat(bindDir, bindPole)));
}
