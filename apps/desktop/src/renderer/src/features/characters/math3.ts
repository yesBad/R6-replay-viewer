/**
 * Small allocation-light vector / quaternion helpers for the procedural rig (plain arrays, no three.js, so
 * the solver is unit-testable in node). Frame: the character MODEL frame — metres, Z up, +Y forward,
 * +X right, origin = feet centre on the ground (same axes as the replay frame).
 */
import { clamp, type Quat, quatFromYawPitch, quatMultiply, quatRotate, slerp, type Vec3 } from '@r6/shared';

export { clamp };
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/**
 * Unit 120: `Math.hypot` of four numbers without its per-call array. V8's builtin (src/builtins/math.tq)
 * allocates a FixedDoubleArray for its arguments on every call, which made it one of the posing path's
 * allocators. This is the same algorithm in the same order (normalise by the largest magnitude, Kahan sum
 * of the squares, √sum · max; ±∞ wins over NaN), so the result is bit-identical (math3.test.ts compares).
 */
export function hypot4(a: number, b: number, c: number, d: number): number {
  const xa = Math.abs(a);
  const xb = Math.abs(b);
  const xc = Math.abs(c);
  const xd = Math.abs(d);
  let max = 0;
  if (xa > max) max = xa;
  if (xb > max) max = xb;
  if (xc > max) max = xc;
  if (xd > max) max = xd;
  if (max === Number.POSITIVE_INFINITY) return max;
  if (Number.isNaN(xa + xb + xc + xd)) return Number.NaN; // no ±∞ here: NaN only from a NaN
  if (max === 0) return 0;
  let sum = 0;
  let comp = 0;
  let n = xa / max;
  let summand = n * n - comp;
  let pre = sum + summand;
  comp = pre - sum - summand;
  sum = pre;
  n = xb / max;
  summand = n * n - comp;
  pre = sum + summand;
  comp = pre - sum - summand;
  sum = pre;
  n = xc / max;
  summand = n * n - comp;
  pre = sum + summand;
  comp = pre - sum - summand;
  sum = pre;
  n = xd / max;
  summand = n * n - comp;
  pre = sum + summand;
  sum = pre;
  return Math.sqrt(sum) * max;
}

/** `Math.hypot(a, b)`, bit-identical, without the builtin's per-call array (see `hypot4`). */
export function hypot2(a: number, b: number): number {
  const xa = Math.abs(a);
  const xb = Math.abs(b);
  let max = 0;
  if (xa > max) max = xa;
  if (xb > max) max = xb;
  if (max === Number.POSITIVE_INFINITY) return max;
  if (Number.isNaN(xa + xb)) return Number.NaN;
  if (max === 0) return 0;
  let n = xa / max;
  const s0 = n * n;
  // first step: sum 0, compensation 0 → sum = n², compensation = (n² − 0) − n² = 0
  n = xb / max;
  const sum = s0 + n * n;
  return Math.sqrt(sum) * max;
}

/** `Math.hypot(a, b, c)`, bit-identical, without the builtin's per-call array (see `hypot4`). */
export function hypot3(a: number, b: number, c: number): number {
  const xa = Math.abs(a);
  const xb = Math.abs(b);
  const xc = Math.abs(c);
  let max = 0;
  if (xa > max) max = xa;
  if (xb > max) max = xb;
  if (xc > max) max = xc;
  if (max === Number.POSITIVE_INFINITY) return max;
  if (Number.isNaN(xa + xb + xc)) return Number.NaN;
  if (max === 0) return 0;
  let sum = 0;
  let comp = 0;
  let n = xa / max;
  let summand = n * n - comp;
  let pre = sum + summand;
  comp = pre - sum - summand;
  sum = pre;
  n = xb / max;
  summand = n * n - comp;
  pre = sum + summand;
  comp = pre - sum - summand;
  sum = pre;
  n = xc / max;
  summand = n * n - comp;
  pre = sum + summand;
  sum = pre;
  return Math.sqrt(sum) * max;
}

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0 || 1e-9), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Bump 0 → 1 → 0 over [a, b] (rise until `peak`, fall after). */
export function bump(a: number, peak: number, b: number, x: number): number {
  if (x <= a || x >= b) return 0;
  return x < peak ? smoothstep(a, peak, x) : 1 - smoothstep(peak, b, x);
}

export const vadd = (a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const vsub = (a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const vscale = (a: Readonly<Vec3>, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
/** a + b·k */
export const vmadd = (a: Readonly<Vec3>, b: Readonly<Vec3>, k: number): Vec3 => [
  a[0] + b[0] * k,
  a[1] + b[1] * k,
  a[2] + b[2] * k,
];
export const vdot = (a: Readonly<Vec3>, b: Readonly<Vec3>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vcross = (a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const vlen = (a: Readonly<Vec3>): number => Math.hypot(a[0], a[1], a[2]);
export const vdist = (a: Readonly<Vec3>, b: Readonly<Vec3>): number =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const vlerp = (a: Readonly<Vec3>, b: Readonly<Vec3>, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** Unit vector (or `fallback` for a ~zero vector). */
export function vnorm(a: Readonly<Vec3>, fallback: Readonly<Vec3> = [0, 1, 0]): Vec3 {
  const l = vlen(a);
  return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : [fallback[0], fallback[1], fallback[2]];
}

export const QI: Readonly<Quat> = [0, 0, 0, 1];
export const qx = (a: number): Quat => [Math.sin(a / 2), 0, 0, Math.cos(a / 2)];
export const qy = (a: number): Quat => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
export const qz = (a: number): Quat => [0, 0, Math.sin(a / 2), Math.cos(a / 2)];
export const qmul = (a: Readonly<Quat>, b: Readonly<Quat>): Quat => quatMultiply(a, b, [0, 0, 0, 1]);
export const qrot = (q: Readonly<Quat>, v: Readonly<Vec3>): Vec3 => quatRotate(q, v, [0, 0, 0]);
export const qconj = (q: Readonly<Quat>): Quat => [-q[0], -q[1], -q[2], q[3]];
export const qslerp = (a: Readonly<Quat>, b: Readonly<Quat>, t: number): Quat => slerp(a, b, t, [0, 0, 0, 1]);

/** Rotation of `angle` radians about unit `axis`. */
export function qaxis(axis: Readonly<Vec3>, angle: number): Quat {
  const s = Math.sin(angle / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(angle / 2)];
}

/** Shortest rotation taking direction `a` onto direction `b`. */
export function qBetween(a: Readonly<Vec3>, b: Readonly<Vec3>): Quat {
  const an = vnorm(a);
  const bn = vnorm(b);
  const d = vdot(an, bn);
  if (d > 1 - 1e-9) return [0, 0, 0, 1];
  if (d < -1 + 1e-9) {
    // opposite: half turn about any axis perpendicular to a
    const axis = vnorm(Math.abs(an[0]) < 0.9 ? vcross(an, [1, 0, 0]) : vcross(an, [0, 1, 0]));
    return [axis[0], axis[1], axis[2], 0];
  }
  const c = vcross(an, bn);
  const l = Math.hypot(c[0], c[1], c[2], 1 + d);
  return [c[0] / l, c[1] / l, c[2] / l, (1 + d) / l];
}

/** Yaw (about Z) · pitch (about X) · roll (about Y): the shared `quatFromYawPitch` convention. */
export const qypr = (yaw: number, pitch: number, roll: number): Quat => quatFromYawPitch(yaw, pitch, roll);

/** Quaternion of the rotation matrix whose COLUMNS are the orthonormal axes x, y, z. */
export function qFromBasis(x: Readonly<Vec3>, y: Readonly<Vec3>, z: Readonly<Vec3>): Quat {
  const m00 = x[0];
  const m10 = x[1];
  const m20 = x[2];
  const m01 = y[0];
  const m11 = y[1];
  const m21 = y[2];
  const m02 = z[0];
  const m12 = z[1];
  const m22 = z[2];
  const tr = m00 + m11 + m22;
  let q: Quat;
  if (tr > 0) {
    const s = 0.5 / Math.sqrt(tr + 1);
    q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

/** Rotate a model-frame vector by −yaw (replay/world → body-local axes). */
export function unrotateYaw(v: Readonly<Vec3>, yaw: number): Vec3 {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return [c * v[0] + s * v[1], -s * v[0] + c * v[1], v[2]];
}

/** Rotate by +yaw about Z (body-local → world axes). */
export function rotateYaw(v: Readonly<Vec3>, yaw: number): Vec3 {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return [c * v[0] - s * v[1], s * v[0] + c * v[1], v[2]];
}

// ── bone deltas ──

/**
 * Model-space bone delta: maps a bind-pose point x of the bone to its posed position
 * `q·(x − b) + p` (b = bind pivot, p = posed pivot). Skinning matrix = delta (for glTF: delta · bindWorld).
 */
export interface Delta {
  q: Quat;
  p: Vec3;
  b: Vec3;
}

export const deltaIdentity = (bind: Readonly<Vec3>): Delta => ({
  q: [0, 0, 0, 1],
  p: [bind[0], bind[1], bind[2]],
  b: [bind[0], bind[1], bind[2]],
});

export function deltaApply(d: Readonly<Delta>, x: Readonly<Vec3>): Vec3 {
  return vadd(qrot(d.q, vsub(x, d.b)), d.p);
}

/** Absolute delta: bone rotated by q with its pivot `bind` moved to `posed`. */
export const deltaAt = (q: Readonly<Quat>, posed: Readonly<Vec3>, bind: Readonly<Vec3>): Delta => ({
  q: [q[0], q[1], q[2], q[3]],
  p: [posed[0], posed[1], posed[2]],
  b: [bind[0], bind[1], bind[2]],
});

/** FK child: local rotation (bind axes) at the child's bind pivot, composed after the parent delta. */
export function deltaChild(parent: Readonly<Delta>, bind: Readonly<Vec3>, local: Readonly<Quat> = QI): Delta {
  return { q: qmul(parent.q, local), p: deltaApply(parent, bind), b: [bind[0], bind[1], bind[2]] };
}

/** Apply a rigid rotation R about pivot F after the delta (world-side). */
export function deltaRotateAbout(d: Readonly<Delta>, r: Readonly<Quat>, f: Readonly<Vec3>): Delta {
  return { q: qmul(r, d.q), p: vadd(qrot(r, vsub(d.p, f)), f), b: [d.b[0], d.b[1], d.b[2]] };
}

const q4 = (q: Readonly<Quat>): Quat => [q[0], q[1], q[2], q[3]];
const v3 = (v: Readonly<Vec3>): Vec3 => [v[0], v[1], v[2]];

// unit 120: copies by index, not by spread (a spread allocates an iterator per call outside optimised code)
export function deltaBlend(a: Readonly<Delta>, b: Readonly<Delta>, w: number): Delta {
  if (w <= 0) return { q: q4(a.q), p: v3(a.p), b: v3(a.b) };
  if (w >= 1) return { q: q4(b.q), p: v3(b.p), b: v3(b.b) };
  return { q: qslerp(a.q, b.q, w), p: vlerp(a.p, b.p, w), b: v3(a.b) };
}

/** Column-major 4×4 (three.js `Matrix4.elements` order) of a delta, written into `out`. */
export function deltaMatrix(d: Readonly<Delta>, out: number[] | Float32Array = new Array(16)): typeof out {
  const q = d.q;
  const x = q[0];
  const y = q[1];
  const z = q[2];
  const w = q[3];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;
  const r00 = 1 - (yy + zz);
  const r10 = xy + wz;
  const r20 = xz - wy;
  const r01 = xy - wz;
  const r11 = 1 - (xx + zz);
  const r21 = yz + wx;
  const r02 = xz + wy;
  const r12 = yz - wx;
  const r22 = 1 - (xx + yy);
  const bx = d.b[0];
  const by = d.b[1];
  const bz = d.b[2];
  out[0] = r00;
  out[1] = r10;
  out[2] = r20;
  out[3] = 0;
  out[4] = r01;
  out[5] = r11;
  out[6] = r21;
  out[7] = 0;
  out[8] = r02;
  out[9] = r12;
  out[10] = r22;
  out[11] = 0;
  out[12] = d.p[0] - (r00 * bx + r01 * by + r02 * bz);
  out[13] = d.p[1] - (r10 * bx + r11 * by + r12 * bz);
  out[14] = d.p[2] - (r20 * bx + r21 * by + r22 * bz);
  out[15] = 1;
  return out;
}
