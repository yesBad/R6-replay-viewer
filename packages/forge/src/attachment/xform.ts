/** Rigid transforms (position + unit quaternion x, y, z, w) for skeleton nodes and sockets. */
import type { SkeletonNode } from '../character/records';

export type V3 = [number, number, number];
export type Q4 = [number, number, number, number];
export interface Xform {
  p: V3;
  q: Q4;
}

export const XIDENTITY: Xform = { p: [0, 0, 0], q: [0, 0, 0, 1] };

export function nodeOf(n: Pick<SkeletonNode, 'modelPos' | 'modelRot'>): Xform {
  return { p: [...n.modelPos] as V3, q: [...n.modelRot] as Q4 };
}

export function qmul(a: Q4, b: Q4): Q4 {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}

export function qrot(q: Q4, v: V3): V3 {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

/** a ∘ b (apply b, then a). */
export function xcompose(a: Xform, b: Xform): Xform {
  const r = qrot(a.q, b.p);
  return { p: [a.p[0] + r[0], a.p[1] + r[1], a.p[2] + r[2]], q: qmul(a.q, b.q) };
}

export function xinverse(a: Xform): Xform {
  const q: Q4 = [-a.q[0], -a.q[1], -a.q[2], a.q[3]];
  const p = qrot(q, a.p);
  return { p: [-p[0], -p[1], -p[2]], q };
}

export function xapply(a: Xform, v: V3): V3 {
  const r = qrot(a.q, v);
  return [a.p[0] + r[0], a.p[1] + r[1], a.p[2] + r[2]];
}

const r5 = (x: number) => Math.round(x * 1e5) / 1e5;

/** Rounded copy for manifests. */
export function xround(a: Xform): Xform {
  return { p: a.p.map(r5) as V3, q: a.q.map(r5) as Q4 };
}
