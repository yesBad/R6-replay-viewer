/**
 * Locomotion and death clips for the animation library (unit 49).
 *
 * The third-person locomotion graph is the state machine 0x3962EA2216 (datapc64.forge, 253 clip refs).
 * Its blend trees reference the directional cycles as runs of `0A <uid>` 52 bytes apart without state
 * names, and the blend parameters (speed / direction thresholds) are reflection-serialised objects that
 * are not decoded. So the cycles are picked by measurement instead: every clip of the machine was sampled
 * on Thermite's skeleton and classified by the slide of its planted foot (the clips are authored in
 * place), Hips height and loop error (docs/research/animation.md "Locomotion"). The table below is the
 * result; the build checks each clip still decodes and re-measures speed, direction, foot phase and
 * ground offset on the reference rig when the source provides one.
 *
 * Crouch idle comes from machine 0x3257C56486, the prone set from 0x3B3626D781 (states "Moving",
 * tr_Back / tr_Belly), death from the death machine 0xBD168A539 (DefaultDeath).
 */
import type { AnimActionKind, AnimLocoGait, AnimLocoSet } from '@r6/shared';
import { translationOf } from '../character/math';
import { type AnimClip, CLIP_TICK_RATE } from './clip';
import { clipPose, type PoseRig } from './sheet';

export const LOCO_MACHINE = 0x3962ea2216n;
export const DEATH_MACHINE = 0xbd168a539n;

export interface LocoEntry {
  uid: bigint;
  set: AnimLocoSet;
  gait: AnimLocoGait;
  /** Nominal travel direction (deg, 0 forward, +90 right). */
  dir: number;
  /** Speed measured on Thermite (m/s), used when the build has no reference rig. */
  speed: number;
}

const L = (uid: bigint, set: AnimLocoSet, gait: AnimLocoGait, dir: number, speed: number): LocoEntry => ({
  uid,
  set,
  gait,
  dir,
  speed,
});

/** Picked locomotion clips (measured speeds in m/s and directions in the comments are Thermite's). */
export const LOCO_TABLE: readonly LocoEntry[] = [
  // standing: idle pose (rifle at the chest), walk ~1.0 m/s, run ~2.2 m/s, sprint ~3.9 m/s (forward only)
  L(0x62d431eaecn, 'stand', 'idle', 0, 0),
  L(0xbfcb16a1n, 'stand', 'walk', 0, 1.03), // 1.03 @ 1°
  L(0xbfcb16b5n, 'stand', 'walk', 90, 1.01), // 1.01 @ 89°
  L(0xbfcb1695n, 'stand', 'walk', 180, 0.97), // 0.97 @ 179°
  L(0xbfcb16b1n, 'stand', 'walk', -90, 1.06), // 1.06 @ −91°
  L(0xd8a733405n, 'stand', 'run', 0, 2.14), // 2.14 @ 0°
  L(0xd8a733346n, 'stand', 'run', 90, 2.26), // 2.26 @ 90°
  L(0xd8a733355n, 'stand', 'run', 180, 2.25), // 2.25 @ 179°
  L(0xd8a733341n, 'stand', 'run', -90, 2.32), // 2.32 @ −91°
  L(0x2d32c41ec6n, 'stand', 'sprint', 0, 3.92), // 3.92 @ 0°
  // crouched: idle squat, rifle up (machine 0x3257C56486, beside the stand idle), 8-direction walk
  // ~0.8–1.4 m/s
  L(0x29c0fcb672n, 'crouch', 'idle', 0, 0),
  L(0x29c0fcb679n, 'crouch', 'walk', 0, 1.27), // 1.27 @ 0°
  L(0x29c0fcb695n, 'crouch', 'walk', 45, 0.78), // 0.78 @ 46°
  L(0x29c0fcb6a3n, 'crouch', 'walk', 90, 1.43), // 1.43 @ 88°
  L(0x29c0fcb680n, 'crouch', 'walk', 135, 1.1), // 1.10 @ 135°
  L(0x29c0fcb68en, 'crouch', 'walk', 180, 1.42), // 1.42 @ 176°
  L(0x29c0fcb687n, 'crouch', 'walk', -135, 1.11), // 1.11 @ −135°
  L(0x29c0fcb6aan, 'crouch', 'walk', -90, 1.1), // 1.10 @ −89°
  L(0x29c0fcb69cn, 'crouch', 'walk', -45, 0.91), // 0.91 @ −42°
  // prone (machine 0x3B3626D781): idle ("Moving" state, no foot slide), 4-direction crawl ~0.35–0.55 m/s
  L(0x962d3e58n, 'prone', 'idle', 0, 0),
  L(0x2d32c5f6b1n, 'prone', 'crawl', 0, 0.53), // 0.53 @ −9°
  L(0x2d32c5f6b8n, 'prone', 'crawl', 90, 0.37), // 0.37 @ 92°
  L(0x2d32c5f6c6n, 'prone', 'crawl', 180, 0.53), // 0.53 @ 171°
  L(0x2d32c5f6bfn, 'prone', 'crawl', -90, 0.34), // 0.34 @ −92°
];

/**
 * Death machine clips: DefaultDeath (0.67 s stagger, then the game's ragdoll). The machine's Prone
 * (0x524CA2084) and Prone_Back (0x6DA5AC41A) deaths are not packed: the replay's stance does not tell belly
 * from back, and lying deaths keep the procedural limp body.
 */
export const ACTION_TABLE: readonly { uid: bigint; action: AnimActionKind; name: string }[] = [
  { uid: 0x6c3254ddn, action: 'death', name: 'DefaultDeath' },
];

export interface LocoMeasure {
  /** m/s and degrees (0 forward, +90 right) of travel, from the planted foot's slide. */
  speed: number;
  dir: number;
  /** Normalised time of the left foot's furthest lead along the travel direction. */
  lead: number;
  /** Lowest body joint (m) over the clip. */
  ground: number;
  /** Mean Hips height (m). */
  hips: number;
}

const BODY = /^(Hips|Spine|Neck|Head|Left|Right)/;

/**
 * Measure a clip on a rig: planted-foot slide (frames within 2.5 cm of the foot's lowest point), the
 * phase where the left foot leads, and the lowest body joint.
 */
export function measureLocoClip(rig: PoseRig, clip: AnimClip, nominalDir = 0): LocoMeasure {
  const lf = rig.name.indexOf('LeftFoot');
  const rf = rig.name.indexOf('RightFoot');
  const hi = rig.name.indexOf('Hips');
  let hips = 0;
  const body = rig.name.map((n) => BODY.test(n) && !n.startsWith('b_'));
  const ticks = Math.max(1, Math.round(clip.duration * CLIP_TICK_RATE));
  const N = Math.min(120, ticks);
  const P: { l: number[]; r: number[] }[] = [];
  let ground = Number.POSITIVE_INFINITY;
  for (let k = 0; k <= N; k++) {
    const w = clipPose(rig, clip, (clip.duration * k) / N).map(translationOf);
    for (let i = 0; i < w.length; i++) if (body[i]) ground = Math.min(ground, w[i][2]);
    if (hi >= 0) hips += w[hi][2] / (N + 1);
    P.push({ l: lf >= 0 ? w[lf] : [0, 0, 0], r: rf >= 0 ? w[rf] : [0, 0, 0] });
  }
  const dt = clip.duration / N;
  let vx = 0;
  let vy = 0;
  let n = 0;
  for (const key of ['l', 'r'] as const) {
    const zmin = Math.min(...P.map((p) => p[key][2]));
    for (let k = 1; k <= N; k++) {
      if (P[k][key][2] < zmin + 0.025 && P[k - 1][key][2] < zmin + 0.025) {
        vx -= (P[k][key][0] - P[k - 1][key][0]) / dt;
        vy -= (P[k][key][1] - P[k - 1][key][1]) / dt;
        n++;
      }
    }
  }
  if (n) {
    vx /= n;
    vy /= n;
  }
  const speed = Math.hypot(vx, vy);
  const dir = speed > 0.05 ? (Math.atan2(vx, vy) * 180) / Math.PI : nominalDir;
  const a = (dir * Math.PI) / 180;
  const ux = Math.sin(a);
  const uy = Math.cos(a);
  let best = Number.NEGATIVE_INFINITY;
  let lead = 0;
  for (let k = 0; k < N; k++) {
    const s = (P[k].l[0] - P[k].r[0]) * ux + (P[k].l[1] - P[k].r[1]) * uy;
    if (s > best) {
      best = s;
      lead = k / N;
    }
  }
  return { speed, dir, lead, ground: Number.isFinite(ground) ? ground : 0, hips };
}

/** Wrap degrees into (−180, 180]. */
export function wrapDeg(d: number): number {
  const w = ((((d + 180) % 360) + 360) % 360) - 180;
  return w === -180 ? 180 : w;
}
