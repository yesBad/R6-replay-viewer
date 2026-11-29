/**
 * Unit 64: third-person gun aim, lean and hold from the game's clips (fpanim.json `weapons[].clips3p`).
 *
 *  - Aim: the 3P aim machine 0x404D72D69C's "Master_PitchSweep" master sweep (the weapon set's
 *    substitute, else 0x224C47D2FF) sampled at the replay's view pitch with the machine's own mapping
 *    (`PawnRotation_Aim_pitch` [−90°, 90°] → [0, 1] of the 80-tick sweep: 2.25°/tick about tick 40). The
 *    upper body comes from the clip, re-rooted at the posed Spine and turned by the aim yaw (like the melee
 *    and item layers); the gun sits on the clip's 3P socket (b_02325860 under Spine2).
 *  - Prone: "Master_PitchSweep_prone"'s sweep, same mapping.
 *  - Lean: the same tree's right-lean sweep blended in by the replay's lean, eased with the camera's own
 *    lean keys (seek-exact); the left lean plays it mirrored ("Leaning_Mirrored") through the game's bone
 *    mirror table (`FpAnimAsset.mirror`): pairs swap, every delta reflects across the body's x = 0 plane.
 *  - ADS: the Match Replay (theater) machine 0x5EB9FAC77A's "Theater_ADS_Offset" moves only the socket
 *    (48 mm over 40 ticks in the Spine2 frame); it is sampled at the replay's ADS ramp and the hands
 *    follow the socket by two-bone IK, as the machine's hand-to-gun IK weights do.
 *  - Sprint and the lowered hold (weapon switch, device use): the aim layer fades out and the locomotion
 *    clips' own upper body and socket carry the gun (the game's sprint cycles hold it −20…−34° low).
 */
import type { AnimMirrorTable, Quat, RoundData, TpWeaponRole, Vec3 } from '@r6/shared';
import { buildEaseKeys, type EaseKeys, evalEaseKeys } from '../camera/curves';
import { leanKeys } from '../camera/sampler';
import {
  type ClipSkeleton,
  clipCanonDeltas,
  clipSkeleton,
  clipSocketLocal,
  sampleClipWorld,
  socketWorld,
} from './anim';
import { applyFlinch } from './animLoco';
import type { FpClip } from './fpanim';
import {
  clamp,
  type Delta,
  deltaApply,
  deltaBlend,
  qconj,
  qmul,
  qrot,
  qslerp,
  smoothstep,
  vadd,
  vlerp,
  vsub,
} from './math3';
import { type RigInput, type RigPose, solveArm } from './rig';
import { B, CANON, type RigSkeleton } from './skeleton';
import { sweepTime } from './tpItems';

/** Unit 64 switch (e2e A/B): false = the procedural aim, lean and hold (`dressPose`). */
export const tpAimFlags = { on: true };

export type TpAimCategory = 'stand' | 'crouch' | 'prone' | 'sprint' | 'lowered';

export interface TpAimStats {
  frames: number;
  ms: number;
  lean: number;
  mirrored: number;
  prone: number;
  ads: number;
  /** Frames with the aim layer partly faded out (sprint, lowered). */
  carry: number;
  /** [view pitch, weapon pitch] (deg), the last samples per category. */
  pitch: Record<TpAimCategory, [number, number][]>;
  /** The last aim frame per player (e2e framing and logs). */
  last: Record<string, TpAimLast>;
}

export interface TpAimLast {
  t: number;
  cat: TpAimCategory;
  /** View and weapon pitch (deg). */
  pitch: number;
  weapon: number | null;
  lean: number;
  mirrored: number;
  ads: number;
  adsShift: number;
  aim: number;
  /** Root position (world) and body yaw (rad). */
  pos: number[];
  yaw: number;
}

const PITCH_SAMPLES = 400;

const emptyPitch = (): TpAimStats['pitch'] => ({ stand: [], crouch: [], prone: [], sprint: [], lowered: [] });

export const tpAimStats: TpAimStats = {
  frames: 0,
  ms: 0,
  lean: 0,
  mirrored: 0,
  prone: 0,
  ads: 0,
  carry: 0,
  pitch: emptyPitch(),
  last: {},
};

/** `characters.tpAim(on?)`: set the switch; returns and resets the counters. */
export function tpAimHook(on?: boolean): TpAimStats & { on: boolean } {
  if (typeof on === 'boolean') tpAimFlags.on = on;
  const r = { ...tpAimStats, pitch: tpAimStats.pitch, on: tpAimFlags.on };
  tpAimStats.frames = 0;
  tpAimStats.ms = 0;
  tpAimStats.lean = 0;
  tpAimStats.mirrored = 0;
  tpAimStats.prone = 0;
  tpAimStats.ads = 0;
  tpAimStats.carry = 0;
  tpAimStats.pitch = emptyPitch();
  tpAimStats.last = {};
  return r;
}

export type TpAimClips = Partial<Record<TpWeaponRole, FpClip>>;

export interface TpAimInput {
  /** View pitch (rad, + up) and yaw relative to the body. */
  pitch: number;
  aimYaw: number;
  /** −1 full left … +1 full right (seek-exact, `leanAt`). */
  lean: number;
  /** 0..1 prone blend. */
  prone: number;
  /** 0..1 ADS ramp (the replay zoom). */
  ads: number;
  /** 0..1 weight of the aim layer over the locomotion carry (1 − sprint, 1 − lowered). */
  aim: number;
}

// ── replay lean, eased like the camera ──

const leanCache = new WeakMap<RoundData, Map<number, EaseKeys | null>>();

/**
 * Lean of a player at replay time t (−1 left … +1 right): the camera's lean keys (states shorter than
 * `leanMinHold` dropped, `leanDur` smoothstep), so the body leans with the view. Seek-exact.
 */
export function leanAt(round: RoundData, player: number, t: number): number {
  let m = leanCache.get(round);
  if (!m) {
    m = new Map();
    leanCache.set(round, m);
  }
  let k = m.get(player);
  if (k === undefined) {
    const v = round.tracks[player]?.view;
    const lk = v?.t.length && v.lean ? leanKeys(v.t, v.lean) : null;
    k = lk?.active ? buildEaseKeys(lk.initial, lk.keys) : null;
    m.set(player, k);
  }
  return k ? clamp(evalEaseKeys(k, t), -1, 1) : 0;
}

// ── mirror ──

const SWAP = (s: string) =>
  s.includes('Left') ? s.replace('Left', 'Right') : s.includes('Right') ? s.replace('Right', 'Left') : s;

const mirrorCache = new WeakMap<ClipSkeleton, { table: AnimMirrorTable | undefined; pair: Int16Array }>();

/**
 * Canonical bone → its mirror bone: the game's table by bone hash (unlisted bones mirror onto themselves);
 * canonical bones without a skeleton bone pair by name (Left ↔ Right).
 */
export function mirrorPairs(
  sk: RigSkeleton,
  cs: ClipSkeleton,
  table: AnimMirrorTable | undefined,
): Int16Array {
  const hit = mirrorCache.get(cs);
  if (hit && hit.table === table) return hit.pair;
  const partner = new Map<number, number>();
  for (const [a, b] of table?.pairs ?? []) {
    partner.set(a >>> 0, b >>> 0);
    partner.set(b >>> 0, a >>> 0);
  }
  const canonOfHash = new Map<number, number>();
  for (let c = 0; c < CANON.length; c++) {
    const i = cs.canonBone[c];
    if (i >= 0) canonOfHash.set(sk.bones[i].hash >>> 0, c);
  }
  const pair = new Int16Array(CANON.length);
  for (let c = 0; c < CANON.length; c++) {
    const i = cs.canonBone[c];
    const h = i >= 0 ? sk.bones[i].hash >>> 0 : undefined;
    const ph = h !== undefined ? partner.get(h) : undefined;
    const byHash = ph !== undefined ? canonOfHash.get(ph) : undefined;
    const byName = (CANON as readonly string[]).indexOf(SWAP(CANON[c]));
    pair[c] = byHash ?? (byName >= 0 ? byName : c);
  }
  mirrorCache.set(cs, { table, pair });
  return pair;
}

/** Reflection across the body's x = 0 plane: a rotation conjugated by diag(−1, 1, 1). */
const mq = (q: Readonly<Quat>): Quat => [q[0], -q[1], -q[2], q[3]];
const mv = (v: Readonly<Vec3>): Vec3 => [-v[0], v[1], v[2]];

// ── sampling ──

export interface Sample {
  C: Delta[];
  sq: Quat;
  sp: Vec3;
  socket: boolean;
}

const lq = new Float64Array(4);
const lp = new Float64Array(3);

function sample(sk: RigSkeleton, cs: ClipSkeleton, c: FpClip, t: number): Sample {
  const world = sampleClipWorld(cs, c.data, t);
  const C = clipCanonDeltas(sk, cs, world);
  const sp2 = cs.canonBone[B.Spine2];
  if (sp2 < 0 || !clipSocketLocal(c.data, t, lq, lp))
    return { C, sq: [0, 0, 0, 1], sp: [0, 0, 0], socket: false };
  const s = socketWorld(world.q, 4 * sp2, world.p, 3 * sp2, lq, lp);
  return { C, sq: s.q, sp: s.p, socket: true };
}

function blend(a: Sample, b: Sample, w: number): Sample {
  if (w <= 0) return a;
  if (w >= 1) return b;
  const C = a.C.map((d, c) => deltaBlend(d, b.C[c], w));
  if (!a.socket || !b.socket) return { ...(a.socket ? a : b), C };
  return { C, sq: qslerp(a.sq, b.sq, w), sp: vlerp(a.sp, b.sp, w), socket: true };
}

/** A sample mirrored through a canonical pair map (exported for the tests). */
export function mirrorSample(s: Sample, pair: Int16Array): Sample {
  const C = s.C.map((_, c) => {
    const d = s.C[pair[c]];
    return { q: mq(d.q), p: mv(d.p), b: mv(d.b) };
  });
  return { C, sq: mq(s.sq), sp: mv(s.sp), socket: s.socket };
}

/** Upper-body bones the layer replaces (Spine and everything above). */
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

const rotZ = (yaw: number): Quat => [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)];

/** Pitch (deg) of a weapon frame's barrel (+Y). */
export function barrelPitch(q: Readonly<Quat>): number {
  const f = qrot(q, [0, 1, 0]);
  return (Math.asin(clamp(f[2], -1, 1)) * 180) / Math.PI;
}

export interface TpAimResult {
  pose: RigPose;
  /** Mirrored share (left lean) and the ADS socket offset applied (m, world). */
  mirrored: number;
  adsShift: number;
}

/**
 * Lay the game's 3P aim clips over a clip-locomotion pose built with `RigInput.clipAim` (body frame). Null
 * when the skeleton cannot play clips or the weapon has no master sweep.
 */
export function tpAimLayer(
  sk: RigSkeleton,
  pose: RigPose,
  clips: TpAimClips,
  mirrorTable: AnimMirrorTable | undefined,
  a: TpAimInput,
  rig?: RigInput,
): TpAimResult | null {
  const cs = clipSkeleton(sk);
  const ready = clips.ready;
  if (!cs || !ready) return null;
  const proneW = clips.readyProne ? smoothstep(0.3, 0.7, a.prone) : 0;
  const aim = clamp(a.aim, 0, 1) * (clips.readyProne ? 1 : 1 - smoothstep(0.3, 0.7, a.prone));
  const lean = clamp(a.lean, -1, 1) * (1 - proneW);
  const lw = Math.abs(lean);
  // standing / crouched: master sweep, right-lean sweep, mirrored for the left
  let acc: Sample | null = null;
  let mirrored = 0;
  if (proneW < 1) {
    let s = sample(sk, cs, ready, sweepTime(a.pitch, ready.data.duration));
    if (lw > 0.001 && clips.leanRight) {
      const r = sample(sk, cs, clips.leanRight, sweepTime(a.pitch, clips.leanRight.data.duration));
      s = blend(s, r, lw);
      if (lean < 0) {
        mirrored = lw;
        s = blend(s, mirrorSample(s, mirrorPairs(sk, cs, mirrorTable)), lw);
      }
    }
    acc = s;
  }
  if (proneW > 0 && clips.readyProne) {
    const p = sample(sk, cs, clips.readyProne, sweepTime(a.pitch, clips.readyProne.data.duration));
    acc = acc ? blend(acc, p, proneW) : p;
  }
  if (!acc) return null;

  // re-root the clip's upper body at the posed Spine, turned by the aim yaw
  const base = pose.deltas;
  const D = base.slice();
  const yawMax = 1.3 + (0.8 - 1.3) * proneW;
  const R = rotZ(clamp(a.aimYaw, -yawMax, yawMax));
  const from = acc.C[B.Spine].p;
  const to = base[B.Spine].p;
  const move = (p: Readonly<Vec3>): Vec3 => vadd(qrot(R, vsub(p, from)), to);
  for (const c of UPPER) {
    const d = acc.C[c];
    D[c] = deltaBlend(base[c], { q: qmul(R, d.q), p: move(d.p), b: d.b }, aim);
  }
  let weapon: RigPose['weapon'] = acc.socket ? { q: qmul(R, acc.sq), p: move(acc.sp) } : null;

  // ADS: the theater offset on the socket (Spine2 frame), the hands following by IK
  let adsShift = 0;
  const off = clips.adsOffset;
  if (weapon && off && a.ads > 0.001 && aim > 0.001) {
    const q0 = new Float64Array(4);
    const p0 = new Float64Array(3);
    const q1 = new Float64Array(4);
    const p1 = new Float64Array(3);
    if (
      clipSocketLocal(off.data, 0, q0, p0) &&
      clipSocketLocal(off.data, clamp(a.ads, 0, 1) * off.data.duration, q1, p1)
    ) {
      // Spine2 world = its delta · its bind orientation
      const i2 = cs.canonBone[B.Spine2];
      const bind: Quat =
        i2 >= 0
          ? [cs.bindQ[4 * i2], cs.bindQ[4 * i2 + 1], cs.bindQ[4 * i2 + 2], cs.bindQ[4 * i2 + 3]]
          : [0, 0, 0, 1];
      const dw = qrot(qmul(D[B.Spine2].q, bind), [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]);
      const k = aim;
      const shift: Vec3 = [dw[0] * k, dw[1] * k, dw[2] * k];
      adsShift = Math.hypot(shift[0], shift[1], shift[2]);
      weapon = { q: weapon.q, p: vadd(weapon.p, shift) };
      handsFollow(sk, D, shift);
    }
  }

  // blend the socket with the locomotion's own carry
  if (aim < 1 && pose.weapon) {
    weapon = weapon
      ? { q: qslerp(pose.weapon.q, weapon.q, aim), p: vlerp(pose.weapon.p, weapon.p, aim) }
      : pose.weapon;
  }

  // melee-hit flinch on top (the weapon rides on Spine2)
  if (rig?.flinch && rig.flinch.amount > 0) {
    const s0 = D[B.Spine2];
    applyFlinch(D, rig, 1);
    const s1 = D[B.Spine2];
    if (weapon) {
      const rel = qmul(s1.q, qconj(s0.q));
      weapon = { q: qmul(rel, weapon.q), p: vadd(s1.p, qrot(rel, vsub(weapon.p, s0.p))) };
    }
  }

  return {
    pose: {
      deltas: D,
      weapon,
      eye: deltaApply(D[B.Head], sk.eye),
      headTop: deltaApply(D[B.HeadTop_End], sk.canon[B.HeadTop_End]),
      chest: deltaApply(D[B.Spine2], sk.canon[B.Spine2]),
    },
    mirrored,
    adsShift,
  };
}

/** Both hands moved by `shift` (body frame) with two-bone IK, keeping their orientation and elbow side. */
function handsFollow(sk: RigSkeleton, D: Delta[], shift: Readonly<Vec3>) {
  const C = sk.canon;
  for (const side of ['Left', 'Right'] as const) {
    const L = side === 'Left';
    const sh = L ? B.LeftShoulder : B.RightShoulder;
    const arm = L ? B.LeftArm : B.RightArm;
    const fore = L ? B.LeftForeArm : B.RightForeArm;
    const hand = L ? B.LeftHand : B.RightHand;
    const shoulder = deltaApply(D[sh], C[arm]);
    const h = D[hand];
    const target = vadd(h.p, shift);
    const elbow = D[fore].p;
    const pole = vsub(elbow, vlerp(shoulder, target, 0.5));
    solveArm(sk, D, side, shoulder, target, pole);
    D[hand] = { q: h.q, p: D[hand].p, b: h.b };
  }
}

// ── per-frame bookkeeping (index.ts) ──

/** Record one frame: the category and the weapon pitch against the view pitch. */
export function tpAimRecord(
  cat: TpAimCategory,
  viewPitch: number,
  weapon: { q: Quat } | null,
  r: TpAimResult,
  at?: { player: number; t: number; a: TpAimInput; pos: Readonly<Vec3>; yaw: number },
) {
  tpAimStats.frames++;
  if (at)
    tpAimStats.last[String(at.player)] = {
      t: at.t,
      cat,
      pitch: (viewPitch * 180) / Math.PI,
      weapon: weapon ? barrelPitch(weapon.q) : null,
      lean: at.a.lean,
      mirrored: r.mirrored,
      ads: at.a.ads,
      adsShift: r.adsShift,
      aim: at.a.aim,
      pos: [at.pos[0], at.pos[1], at.pos[2]],
      yaw: at.yaw,
    };
  if (at && Math.abs(at.a.lean) > 0.001) tpAimStats.lean++;
  if (r.mirrored > 0) tpAimStats.mirrored++;
  if (r.adsShift > 0) tpAimStats.ads++;
  if (cat === 'prone') tpAimStats.prone++;
  if (cat === 'sprint' || cat === 'lowered') tpAimStats.carry++;
  if (!weapon) return;
  const list = tpAimStats.pitch[cat];
  list.push([(viewPitch * 180) / Math.PI, barrelPitch(weapon.q)]);
  if (list.length > PITCH_SAMPLES) list.splice(0, list.length - PITCH_SAMPLES);
}

/** The pitch category of a frame. */
export function tpAimCategory(inp: RigInput, sprint: number): TpAimCategory {
  if (inp.weapon.lower >= 0.5) return 'lowered';
  if (inp.prone >= 0.5) return 'prone';
  if (sprint >= 0.5) return 'sprint';
  return inp.crouch >= 0.5 ? 'crouch' : 'stand';
}
