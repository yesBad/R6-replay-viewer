/**
 * Pose check for decoded clips: sample a clip on a rig (forward kinematics over the rig's bind-local
 * transforms, rotations / translations replaced by the clip's keys) and draw line-skeleton contact sheets
 * (front, side and top views per sampled time). A plausible human pose is the acceptance test of the
 * decoder (docs/research/animation.md).
 */

import { compose, type Mat4, multiply, type Q4, translationOf, type V3 } from '../character/math';
import { encodePng } from '../core/png';
import { type AnimClip, CLIP_TICK_RATE, type ClipTrack } from './clip';

export interface PoseRig {
  hash: number[];
  name: string[];
  /** Parent index (parents precede children), −1 = root. */
  parent: number[];
  t: V3[];
  q: Q4[];
}

export function poseRigFromNodes(
  nodes: readonly { hash: number; name: string; parent: number; t: V3; q: Q4 }[],
): PoseRig {
  return {
    hash: nodes.map((n) => n.hash >>> 0),
    name: nodes.map((n) => n.name),
    parent: nodes.map((n) => n.parent),
    t: nodes.map((n) => [...n.t] as V3),
    q: nodes.map((n) => [...n.q] as Q4),
  };
}

/** Key interval and blend of `tick` in a track. */
function locate(t: ClipTrack, tick: number): [number, number, number] {
  const n = t.ticks.length;
  if (n === 1 || tick <= t.ticks[0]) return [0, 0, 0];
  if (tick >= t.ticks[n - 1]) return [n - 1, n - 1, 0];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t.ticks[mid] <= tick) lo = mid;
    else hi = mid;
  }
  const a = t.ticks[lo];
  const b = t.ticks[hi];
  return [lo, hi, b > a ? (tick - a) / (b - a) : 0];
}

function sampleRot(t: ClipTrack, tick: number): Q4 {
  const [i, j, u] = locate(t, tick);
  const v = t.values;
  const a: Q4 = [v[4 * i], v[4 * i + 1], v[4 * i + 2], v[4 * i + 3]];
  if (i === j || u === 0) return a;
  let b: Q4 = [v[4 * j], v[4 * j + 1], v[4 * j + 2], v[4 * j + 3]];
  if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0) b = [-b[0], -b[1], -b[2], -b[3]];
  const q: Q4 = [
    a[0] + (b[0] - a[0]) * u,
    a[1] + (b[1] - a[1]) * u,
    a[2] + (b[2] - a[2]) * u,
    a[3] + (b[3] - a[3]) * u,
  ];
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

function samplePos(t: ClipTrack, tick: number): V3 {
  const [i, j, u] = locate(t, tick);
  const v = t.values;
  return [0, 1, 2].map((c) => v[3 * i + c] + (v[3 * j + c] - v[3 * i + c]) * u) as V3;
}

/** World matrices of every rig node at `time` seconds into the clip. */
export function clipPose(rig: PoseRig, clip: AnimClip, time: number): Mat4[] {
  const tick = time * CLIP_TICK_RATE;
  const rot = new Map<number, ClipTrack>();
  const pos = new Map<number, ClipTrack>();
  for (const t of clip.tracks) {
    if (t.kind === 'rot') rot.set(t.bone >>> 0, t);
    else if (t.kind === 'pos') pos.set(t.bone >>> 0, t);
  }
  const world: Mat4[] = [];
  for (let i = 0; i < rig.hash.length; i++) {
    const rt = rot.get(rig.hash[i]);
    const pt = pos.get(rig.hash[i]);
    const local = compose(pt ? samplePos(pt, tick) : rig.t[i], rt ? sampleRot(rt, tick) : rig.q[i]);
    const p = rig.parent[i];
    world.push(p >= 0 ? multiply(world[p], local) : local);
  }
  return world;
}

class Canvas {
  readonly rgba: Uint8Array;
  constructor(
    readonly w: number,
    readonly h: number,
  ) {
    this.rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) this.rgba.set([245, 245, 240, 255], i * 4);
  }
  dot(x: number, y: number, c: readonly number[], r: number) {
    for (let a = -r; a <= r; a++)
      for (let b = -r; b <= r; b++) {
        const px = Math.round(x + a);
        const py = Math.round(y + b);
        if (px >= 0 && py >= 0 && px < this.w && py < this.h)
          this.rgba.set([c[0], c[1], c[2], 255], (py * this.w + px) * 4);
      }
  }
  line(x0: number, y0: number, x1: number, y1: number, c: readonly number[], r = 1) {
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    for (let i = 0; i <= n; i++) this.dot(x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n, c, r);
  }
}

const LEFT = [200, 40, 40];
const RIGHT = [40, 80, 200];
const MID = [30, 30, 30];

/**
 * PNG contact sheet: `frames` evenly spaced times; rows = front (X right, Z up), side (+Y forward to the
 * right) and top (+Y up). Left bones red, right blue. Helper bones (`b_…` names) are skipped.
 */
export function renderPoseSheet(rig: PoseRig, clip: AnimClip, frames = 6): Uint8Array {
  const cell = 160;
  const cv = new Canvas(frames * cell, 3 * 230);
  const keep = rig.name.map((n) => !n.startsWith('b_'));
  for (let f = 0; f < frames; f++) {
    const time = frames > 1 ? (clip.duration * f) / (frames - 1) : 0;
    const P = clipPose(rig, clip, time).map(translationOf);
    const ox = cell / 2 + f * cell;
    const views: [number, number, number, (p: V3) => [number, number]][] = [
      [215, 100, 0, (p) => [ox + p[0] * 100, 215 - p[2] * 100]],
      [445, 100, 1, (p) => [ox + p[1] * 100, 445 - p[2] * 100]],
      [575, 60, 2, (p) => [ox + p[0] * 60, 575 - p[1] * 60]],
    ];
    for (const [oy, scale, , proj] of views) {
      cv.line(ox - 1.2 * scale, oy, ox + 1.2 * scale, oy, [160, 160, 160], 0);
      for (let i = 0; i < P.length; i++) {
        const p = rig.parent[i];
        if (p < 0 || !keep[i]) continue;
        const a = proj(P[p]);
        const b = proj(P[i]);
        const c = rig.name[i].startsWith('Left') ? LEFT : rig.name[i].startsWith('Right') ? RIGHT : MID;
        cv.line(a[0], a[1], b[0], b[1], c, 1);
      }
    }
  }
  return encodePng(cv.rgba, cv.w, cv.h);
}
