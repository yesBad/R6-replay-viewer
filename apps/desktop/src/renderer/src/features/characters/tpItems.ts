/**
 * Unit 61: third-person held items. The game plays a gadget's own 3P clips (its animation set's
 * substitutes for the 3P action machines' placeholders, fpanim.json `items[].clips3p`) and attaches the
 * item to the pawn's weapon attach bone: the operator entity's property 0x9E110DE3 names b_C4C3F53F
 * (under Spine2), whose child b_02325860 is the 3P weapon socket that every 3P gadget clip animates. In
 * those clips the hands stay rigid on the socket (Ash's claymore hold: right hand (0.148, −0.042, −0.001),
 * left (−0.182, −0.065, 0.008) m in the socket frame), and the gadget model's frame is the socket frame,
 * as in first person (unit 58).
 *
 *  - Hold: the GadgetAim pitch sweep (machine 0x30ACF6CC19; stand and crouched variants), sampled at the
 *    replay's view pitch with the weapon sweep's mapping (unit 54: 2.25°/tick about tick 40 of 80; frame 0
 *    is a reference pose). Upper body from the clip, re-rooted at the posed spine and turned by the aim yaw
 *    (like the melee layer); legs stay on the locomotion.
 *  - Equip from the switch, the deploy clip ending at the deploy event, the throw clip with the release
 *    `THROW_LEAD` into it (the 3P throws hold no release key), all seek-exact on the replay's events.
 *  - The drone phone: the 3P drone-use loop (0x254CCDE3, prone 0x3296094F8) on replay time. Unit 71: its
 *    model (the operator's phone object) is drawn on the socket: the loop keys both hands' 3P attach bones
 *    (b_53A4F2D1 SOCKET_ATT_LHandGun, b_3A95D1C8 SOCKET_ATT_RHandGun) onto it (fpItems.ts `SOCKET_MODELS`).
 *  - The model is drawn on the socket until the replay's release / deploy event. During a throw it is drawn
 *    only while the clip's right hand stays on the socket (the swing leaves the socket behind: the hand is
 *    0.7 m from it 0.2 s into Tubarão's ThrowHigh); a deploy carries the socket, the item, to the floor.
 */
import type { AnimClipData, Quat, TpItemRole, Vec3 } from '@r6/shared';
import {
  clipCanonDeltas,
  clipSkeleton,
  qmulInto,
  qrotInto,
  sampleClipWorld,
  samplePosInto,
  sampleRotInto,
} from './anim';
import { type FpClip, loopTime, THROW_LEAD } from './fpanim';
import type { HeldItemState } from './fpItems';
import { clamp, type Delta, deltaApply, deltaBlend, qslerp, smoothstep, vlerp } from './math3';
import type { RigInput, RigPose } from './rig';
import { B, CANON, type RigSkeleton } from './skeleton';

/** The 3P weapon socket (< b_C4C3F53F < Spine2; b_C4C3F53F is identity under Spine2 in both anim skeletons). */
export const TP_SOCKET = 0x02325860;
/** Unit 54's aim sweep mapping: socket pitch = 2.25° × (tick − 40), ticks 1..80 (frame 0: reference pose). */
export const SWEEP_DEG_PER_TICK = 2.25;
const SWEEP_MID = 40;
const SWEEP_LAST = 80;
/**
 * The clip has let go of the item when its right hand is this much farther from the socket than in the
 * base clip (m). Holds measured: Tubarão's canister sweep 0.10 m, claymore sweep 0.19 m; a throw's swing
 * reaches 0.7 m.
 */
export const HAND_GAP_MAX = 0.12;

/** Unit 61 switch (e2e A/B): false = unit 58's 3P (gadget held: empty procedural hands). */
export const tpItemFlags = { items: true };

export interface TpItemStats {
  frames: number;
  ms: number;
  drawn: number;
  roles: Record<string, number>;
}
export const tpStats: TpItemStats = { frames: 0, ms: 0, drawn: 0, roles: {} };

export type TpItemClips = Partial<Record<TpItemRole, FpClip>>;

/** One clip of the layer: base first (weight = blend from the previous ones). */
export interface TpPlay {
  role: TpItemRole;
  data: AnimClipData;
  t: number;
  w: number;
}

export interface TpPlan {
  plays: TpPlay[];
  /** Whole body from the clips (prone) instead of the re-rooted upper body. */
  body: boolean;
  /** Layer weight over the procedural pose. */
  fade: number;
}

/** Sweep time (s) of a view pitch (rad, + up) on an 80-tick aim sweep. */
export function sweepTime(pitch: number, duration: number): number {
  const deg = (pitch * 180) / Math.PI;
  const tick = clamp(SWEEP_MID + deg / SWEEP_DEG_PER_TICK, 1, SWEEP_LAST);
  return Math.min(tick / 120, duration);
}

/** Blend in / out at a clip's edges. */
function edge(u: number, d: number, inT = 0.12, outT = 0.18): number {
  if (u < 0 || u > d) return 0;
  return smoothstep(0, inT, u) * smoothstep(0, outT, d - u);
}

/**
 * Which 3P clips play for a held state at replay time `t` (null: nothing to play: the procedural pose
 * and no model). Seek-exact: every clip time is a function of `t` and the replay's events.
 */
export function tpItemPlan(s: HeldItemState, c: TpItemClips, inp: RigInput, t: number): TpPlan | null {
  const prone = inp.prone >= 0.5;
  if (s.kind === 'phone') {
    const hold = prone ? c.holdProne : c.hold;
    if (!hold) return null;
    const fade = s.unequipFor !== undefined ? smoothstep(0, 0.25, -s.unequipFor) : 1;
    return {
      plays: [
        { role: prone ? 'holdProne' : 'hold', data: hold.data, t: loopTime(t, hold.data.duration), w: 1 },
      ],
      body: prone,
      fade,
    };
  }
  if (s.kind !== 'slot') return null;
  const plays: TpPlay[] = [];
  if (prone) {
    // no prone gadget hold in the data: only a prone deploy plays (whole body)
    const d = c.deployProne;
    if (!d || s.deployFor === undefined) return null;
    const u = d.data.duration + s.deployFor;
    const w = edge(u, d.data.duration);
    if (w <= 0) return null;
    return { plays: [{ role: 'deployProne', data: d.data, t: u, w: 1 }], body: true, fade: w };
  }
  const aim = c.aim ?? c.aimCrouch;
  if (!aim) return null;
  plays.push({
    role: c.aim ? 'aim' : 'aimCrouch',
    data: aim.data,
    t: sweepTime(inp.aimPitch, aim.data.duration),
    w: 1,
  });
  const crouch = clamp(inp.crouch, 0, 1);
  if (c.aim && c.aimCrouch && crouch > 0)
    plays.push({
      role: 'aimCrouch',
      data: c.aimCrouch.data,
      t: sweepTime(inp.aimPitch, c.aimCrouch.data.duration),
      w: crouch,
    });
  let fade = 1;
  if (s.since !== undefined) {
    const e = c.equip;
    if (e && s.since <= e.data.duration) {
      const w = smoothstep(e.data.duration, e.data.duration - 0.2, s.since);
      plays.push({ role: 'equip', data: e.data, t: Math.max(0, s.since), w });
    } else if (!e) fade = smoothstep(0, 0.2, s.since);
  }
  if (s.throwFor !== undefined) {
    const th = crouch > 0.5 && c.throwLow ? c.throwLow : (c.throw ?? c.throwLow);
    if (th) {
      const u = s.throwFor + THROW_LEAD;
      const w = edge(u, th.data.duration, 0.1, 0.15);
      if (w > 0) plays.push({ role: th === c.throwLow ? 'throwLow' : 'throw', data: th.data, t: u, w });
    }
  }
  if (s.deployFor !== undefined) {
    const d = crouch > 0.5 && c.deployCrouch ? c.deployCrouch : c.deploy;
    if (d) {
      const u = d.data.duration + s.deployFor;
      const w = edge(u, d.data.duration);
      if (w > 0)
        plays.push({ role: d === c.deployCrouch ? 'deployCrouch' : 'deploy', data: d.data, t: u, w });
    }
  }
  return { plays, body: false, fade };
}

interface Sample {
  C: Delta[];
  sq: Quat;
  sp: Vec3;
  socket: boolean;
}

const socketTracks = new WeakMap<AnimClipData, { rot: number; pos: number }>();

function socketOf(clip: AnimClipData) {
  let s = socketTracks.get(clip);
  if (!s) {
    s = { rot: -1, pos: -1 };
    clip.tracks.forEach((tr, i) => {
      if (tr.bone >>> 0 !== TP_SOCKET || !s) return;
      if (tr.kind === 'rot') s.rot = i;
      else if (tr.kind === 'pos') s.pos = i;
    });
    socketTracks.set(clip, s);
  }
  return s;
}

const lq = new Float64Array(4);
const lt = new Float64Array(3);
const wq = new Float64Array(4);
const wp = new Float64Array(3);

function sample(sk: RigSkeleton, cs: NonNullable<ReturnType<typeof clipSkeleton>>, p: TpPlay): Sample {
  const world = sampleClipWorld(cs, p.data, p.t);
  const C = clipCanonDeltas(sk, cs, world);
  const tr = socketOf(p.data);
  const sp2 = cs.canonBone[B.Spine2];
  if (tr.rot < 0 || tr.pos < 0 || sp2 < 0) return { C, sq: [0, 0, 0, 1], sp: [0, 0, 0], socket: false };
  sampleRotInto(lq, 0, p.data.tracks[tr.rot], p.t);
  samplePosInto(lt, 0, p.data.tracks[tr.pos], p.t);
  // socket world = Spine2 world · b_C4C3F53F (identity) · socket local
  qmulInto(wq, 0, world.q, 4 * sp2, lq, 0);
  qrotInto(wp, 0, world.q, 4 * sp2, lt[0], lt[1], lt[2]);
  return {
    C,
    sq: [wq[0], wq[1], wq[2], wq[3]],
    sp: [world.p[3 * sp2] + wp[0], world.p[3 * sp2 + 1] + wp[1], world.p[3 * sp2 + 2] + wp[2]],
    socket: true,
  };
}

const rotZ = (yaw: number): Quat => [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)];

function qmulQ(a: Readonly<Quat>, b: Readonly<Quat>): Quat {
  const o = new Float64Array(4);
  qmulInto(o, 0, a, 0, b, 0);
  return [o[0], o[1], o[2], o[3]];
}

function qrotV(q: Readonly<Quat>, v: Readonly<Vec3>): Vec3 {
  const o = new Float64Array(3);
  qrotInto(o, 0, q, 0, v[0], v[1], v[2]);
  return [o[0], o[1], o[2]];
}

/** Upper-body bones the layer replaces (Spine and everything above, as the melee layer). */
const UPPER: readonly number[] = [
  B.Spine,
  B.Spine1,
  B.Spine2,
  B.Neck,
  B.Head,
  B.HeadTop_End,
  B.LeftShoulder,
  B.LeftArm,
  B.LeftForeArm,
  B.LeftHand,
  B.RightShoulder,
  B.RightArm,
  B.RightForeArm,
  B.RightHand,
];

export interface TpLayerResult {
  pose: RigPose;
  /** Socket transform in the body frame (null: no socket track). */
  socket: { q: Quat; p: Vec3 } | null;
  /** Right hand to socket distance in the clip pose (m). */
  gap: number;
  /** The same in the base clip alone (the hold). */
  gap0: number;
}

/**
 * Lay a plan's clips over a pose (body frame). Upper body: the clips re-rooted at the posed Spine and
 * turned by `aimYaw`; prone: the whole body. Returns null when the skeleton cannot play clips.
 */
export function tpItemLayer(
  sk: RigSkeleton,
  pose: RigPose,
  plan: TpPlan,
  aimYaw: number,
): TpLayerResult | null {
  const cs = clipSkeleton(sk);
  if (!cs || !plan.plays.length || plan.fade <= 0) return null;
  let acc = sample(sk, cs, plan.plays[0]);
  const gapOf = (s: Sample) => {
    const rh = s.C[B.RightHand].p;
    return s.socket
      ? Math.hypot(rh[0] - s.sp[0], rh[1] - s.sp[1], rh[2] - s.sp[2])
      : Number.POSITIVE_INFINITY;
  };
  const gap0 = gapOf(acc);
  for (let i = 1; i < plan.plays.length; i++) {
    const p = plan.plays[i];
    if (p.w <= 0) continue;
    const s = sample(sk, cs, p);
    const C = acc.C.map((d, c) => deltaBlend(d, s.C[c], p.w));
    acc = s.socket
      ? {
          C,
          sq: acc.socket ? qslerp(acc.sq, s.sq, p.w) : s.sq,
          sp: acc.socket ? vlerp(acc.sp, s.sp, p.w) : s.sp,
          socket: true,
        }
      : { ...acc, C };
  }
  const base = pose.deltas;
  const D = base.slice();
  let socket: TpLayerResult['socket'] = null;
  if (plan.body) {
    for (let c = 0; c < CANON.length; c++) D[c] = deltaBlend(base[c], acc.C[c], plan.fade);
    if (acc.socket) socket = { q: acc.sq, p: acc.sp };
  } else {
    const R = rotZ(clamp(aimYaw, -1.3, 1.3));
    const from = acc.C[B.Spine].p;
    const to = base[B.Spine].p;
    const move = (p: Readonly<Vec3>): Vec3 => {
      const v = qrotV(R, [p[0] - from[0], p[1] - from[1], p[2] - from[2]]);
      return [v[0] + to[0], v[1] + to[1], v[2] + to[2]];
    };
    for (const c of UPPER) {
      const d = acc.C[c];
      D[c] = deltaBlend(base[c], { q: qmulQ(R, d.q), p: move(d.p), b: d.b }, plan.fade);
    }
    if (acc.socket) socket = { q: qmulQ(R, acc.sq), p: move(acc.sp) };
  }
  const gap = gapOf(acc);
  return {
    pose: {
      deltas: D,
      weapon: socket,
      eye: deltaApply(D[B.Head], sk.eye),
      headTop: deltaApply(D[B.HeadTop_End], sk.canon[B.HeadTop_End]),
      chest: deltaApply(D[B.Spine2], sk.canon[B.Spine2]),
    },
    socket,
    gap,
    gap0,
  };
}
