/** Box / matrix helpers for the MapScene builder (replay frame, metres, Z up; column-major 4×4). */
import type { Box3 } from '@r6/shared';

export type V3 = [number, number, number];
export type Mat4 = ArrayLike<number>;

export const IDENTITY: readonly number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export function emptyBox(): Box3 {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

export function isEmptyBox(b: Box3): boolean {
  return !(b.min[0] <= b.max[0] && b.min[1] <= b.max[1] && b.min[2] <= b.max[2]);
}

export function cloneBox(b: Box3): Box3 {
  return { min: [b.min[0], b.min[1], b.min[2]], max: [b.max[0], b.max[1], b.max[2]] };
}

/** Grow `dst` to contain `src` (in place). */
export function unionInto(dst: Box3, src: Box3): Box3 {
  for (let a = 0; a < 3; a++) {
    if (src.min[a] < dst.min[a]) dst.min[a] = src.min[a];
    if (src.max[a] > dst.max[a]) dst.max[a] = src.max[a];
  }
  return dst;
}

export function addPoint(dst: Box3, x: number, y: number, z: number): void {
  if (x < dst.min[0]) dst.min[0] = x;
  if (y < dst.min[1]) dst.min[1] = y;
  if (z < dst.min[2]) dst.min[2] = z;
  if (x > dst.max[0]) dst.max[0] = x;
  if (y > dst.max[1]) dst.max[1] = y;
  if (z > dst.max[2]) dst.max[2] = z;
}

/** Empty boxes become a zero box at the origin (the manifest needs finite numbers). */
export function finiteBox(b: Box3): Box3 {
  return isEmptyBox(b) ? { min: [0, 0, 0], max: [0, 0, 0] } : cloneBox(b);
}

export function growBox(b: Box3, margin: number): Box3 {
  return {
    min: [b.min[0] - margin, b.min[1] - margin, b.min[2] - margin],
    max: [b.max[0] + margin, b.max[1] + margin, b.max[2] + margin],
  };
}

export function boxCenter(b: Box3): V3 {
  return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
}

export function boxRadius(b: Box3): number {
  return 0.5 * Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
}

/** Euclidean gap between two boxes (0 when they overlap). */
export function boxDistance(a: Box3, b: Box3): number {
  let s = 0;
  for (let k = 0; k < 3; k++) {
    const d = Math.max(0, a.min[k] - b.max[k], b.min[k] - a.max[k]);
    s += d * d;
  }
  return Math.sqrt(s);
}

export function boxContains(outer: Box3, inner: Box3, eps = 1e-3): boolean {
  for (let a = 0; a < 3; a++) {
    if (inner.min[a] < outer.min[a] - eps || inner.max[a] > outer.max[a] + eps) return false;
  }
  return true;
}

/** World AABB of a local box under an affine column-major matrix. */
export function transformBox(b: Box3, m: Mat4): Box3 {
  const c = boxCenter(b);
  const h: V3 = [(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2];
  const min: V3 = [0, 0, 0];
  const max: V3 = [0, 0, 0];
  for (let a = 0; a < 3; a++) {
    const wc = m[a] * c[0] + m[4 + a] * c[1] + m[8 + a] * c[2] + m[12 + a];
    const ext = Math.abs(m[a]) * h[0] + Math.abs(m[4 + a]) * h[1] + Math.abs(m[8 + a]) * h[2];
    min[a] = wc - ext;
    max[a] = wc + ext;
  }
  return { min, max };
}

/** Determinant of the upper-left 3×3. */
export function det3(m: Mat4): number {
  const a00 = m[0];
  const a01 = m[4];
  const a02 = m[8];
  const a10 = m[1];
  const a11 = m[5];
  const a12 = m[9];
  const a20 = m[2];
  const a21 = m[6];
  const a22 = m[10];
  return a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
}

/**
 * Valid placement matrix: 16 finite numbers, affine (last row 0 0 0 1), translation within
 * `maxCoord`, non-degenerate 3×3.
 */
export function isUsableMatrix(m: Mat4 | undefined, maxCoord: number): boolean {
  if (!m || m.length < 16) return false;
  for (let i = 0; i < 16; i++) if (!Number.isFinite(m[i])) return false;
  if (Math.abs(m[3]) > 1e-4 || Math.abs(m[7]) > 1e-4 || Math.abs(m[11]) > 1e-4) return false;
  if (Math.abs(m[15] - 1) > 1e-4) return false;
  if (Math.abs(m[12]) > maxCoord || Math.abs(m[13]) > maxCoord || Math.abs(m[14]) > maxCoord) return false;
  return Math.abs(det3(m)) > 1e-12;
}

/**
 * Row-major 3×3 normal matrix (cofactor matrix × sign(det)); apply then renormalise. Equals the
 * inverse-transpose up to a positive scale, so it is exact for normals after normalisation.
 */
export function normalMatrix(m: Mat4): Float64Array {
  const a00 = m[0];
  const a01 = m[4];
  const a02 = m[8];
  const a10 = m[1];
  const a11 = m[5];
  const a12 = m[9];
  const a20 = m[2];
  const a21 = m[6];
  const a22 = m[10];
  const c = new Float64Array(9);
  c[0] = a11 * a22 - a12 * a21;
  c[1] = -(a10 * a22 - a12 * a20);
  c[2] = a10 * a21 - a11 * a20;
  c[3] = -(a01 * a22 - a02 * a21);
  c[4] = a00 * a22 - a02 * a20;
  c[5] = -(a00 * a21 - a01 * a20);
  c[6] = a01 * a12 - a02 * a11;
  c[7] = -(a00 * a12 - a02 * a10);
  c[8] = a00 * a11 - a01 * a10;
  const det = a00 * c[0] + a01 * c[1] + a02 * c[2];
  if (det < 0) for (let i = 0; i < 9; i++) c[i] = -c[i];
  return c;
}

/** Percentile (0..1) of a numeric array (sorts a copy). */
export function percentile(values: number[], q: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))));
  return s[i];
}
