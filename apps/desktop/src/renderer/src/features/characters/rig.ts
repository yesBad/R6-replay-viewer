/**
 * Procedural rig (T2): every pose synthesised from replay state. Since unit 49 the tier-2 body plays the
 * game's locomotion / death clips (animLoco.ts, reusing `holdWeapon`, `solveLeg`, `fallPose`,
 * `solveDbnoPose` from here); this rig remains the fallback without the animation library, the tier-1
 * static pose, DBNO and lying deaths:
 *   - legs: two-bone IK toward the replay foot targets (`PlayerSnapshot.ik`, body frame) or a procedural
 *     gait from speed / stance; knees follow a forward pole
 *   - spine / neck / head: pitch from view pitch, twist from view-vs-body yaw, lean roll from the lean enum
 *   - arms: two-bone IK onto the weapon grip / foregrip; weapon placed in the aim frame (hip ↔ ADS,
 *     recoil, reload dip with a magazine hand path, lowered on switches, melee swing)
 *   - melee: wind-up → thrust across the body (weapon + upper-body twist), victim flinch away from the hit
 *   - crouch / prone blends, DBNO crawl, death "ragdoll-ish" fall about the feet
 *
 * Output: one model-space Delta per canonical bone (see math3.ts) + the weapon transform (grip origin,
 * +Y barrel) in the BODY frame (origin = feet, +Y = body facing). Pure functions → unit-testable.
 */
import type { Quat, Vec3 } from '@r6/shared';
import { adsMotionScale, type FpKick, NO_KICK } from './fpRecoil';
import { limbRotation, solveTwoBone } from './ik';
import {
  clamp,
  type Delta,
  deltaApply,
  deltaAt,
  deltaBlend,
  deltaChild,
  deltaRotateAbout,
  lerp,
  QI,
  qaxis,
  qBetween,
  qmul,
  qrot,
  qslerp,
  qx,
  qy,
  qypr,
  qz,
  smoothstep,
  vadd,
  vcross,
  vdist,
  vlen,
  vlerp,
  vnorm,
  vsub,
} from './math3';
import { deathCurves, gaitCycleLength } from './pose';
import { B, CANON, type RigSkeleton } from './skeleton';
import { meleeSwing, reloadDip } from './timeline';

export type WeaponKind = 'rifle' | 'pistol' | 'none';

export interface WeaponState {
  kind: WeaponKind;
  /** 0 hip … 1 aiming down sights. */
  ads: number;
  /** 0..1 recoil kick. */
  recoil: number;
  /** Reload progress 0..1, or −1 when not reloading. */
  reload: number;
  /** 0..1 lowered (weapon switch, using a device). */
  lower: number;
  /** Melee swing progress 0..1 (timeline `meleeAt`), or −1 / undefined when not swinging. */
  melee?: number;
}

export const NO_WEAPON: WeaponState = { kind: 'none', ads: 0, recoil: 0, reload: -1, lower: 0 };

export interface RigInput {
  /** Crouch blend 0..1; prone 0..1 is applied over a full crouch. */
  crouch: number;
  prone: number;
  /** DBNO blend 0..1. */
  dbno: number;
  /** Seconds since death (undefined = alive). */
  deadFor?: number;
  /** Direction the body falls toward, body frame (0 = backward −Y, +π/2 = toward +X). */
  fallDir: number;
  /** ±1 per-player variation. */
  side: number;
  /** View relative to the body (rad). */
  aimYaw: number;
  aimPitch: number;
  /** −1 left … +1 right. */
  lean: number;
  /** Planar speed (m/s), unit move direction in the body frame, gait phase (rad). */
  speed: number;
  moveDir: [number, number];
  gait: number;
  /** Replay foot targets in the body frame (relative to the root, rotated by bodyQ⁻¹). */
  feet?: { l: Vec3; r: Vec3 } | null;
  weapon: WeaponState;
  /**
   * Melee hit taken: envelope 0..1 (timeline `flinchAt`) and the body-frame direction of the attacker
   * (0 = in front, +π/2 = to the right). The upper body snaps away from it.
   */
  flinch?: { amount: number; dir: number } | null;
  /**
   * Unit 64: the game's 3P aim clips lay the aim, lean and hold over the pose afterwards (`tpAim.ts`), so
   * the clip locomotion skips its procedural aim, lean and weapon IK and hands the weapon to the clips'
   * own 3P socket (the nav carry). The procedural rig ignores it.
   */
  clipAim?: boolean;
}

export interface RigPose {
  /** One delta per canonical bone (CANON order). */
  deltas: Delta[];
  /** Weapon transform (grip origin, +Y barrel, +Z up) in the body/view frame; null = no weapon in hand. */
  weapon: { q: Quat; p: Vec3 } | null;
  eye: Vec3;
  headTop: Vec3;
  chest: Vec3;
}

export function defaultRigInput(): RigInput {
  return {
    crouch: 0,
    prone: 0,
    dbno: 0,
    fallDir: 0,
    side: 1,
    aimYaw: 0,
    aimPitch: 0,
    lean: 0,
    speed: 0,
    moveDir: [0, 1],
    gait: 0,
    feet: null,
    weapon: { kind: 'rifle', ads: 0, recoil: 0, reload: -1, lower: 0 },
  };
}

const LEAN_ANGLE = 0.3;
const ELBOW_BIND_POLE: Vec3 = [0, -1, 0];
const KNEE_BIND_POLE: Vec3 = [0, 1, 0];

const bodyScale = (sk: RigSkeleton) => sk.canon[B.Hips][2] / 1.01;

// ── limbs ──

export function solveArm(
  sk: RigSkeleton,
  D: Delta[],
  side: 'Left' | 'Right',
  shoulder: Vec3,
  target: Vec3,
  pole: Vec3,
): { reached: boolean } {
  const C = sk.canon;
  const L = side === 'Left';
  const iA = L ? B.LeftArm : B.RightArm;
  const iF = L ? B.LeftForeArm : B.RightForeArm;
  const iH = L ? B.LeftHand : B.RightHand;
  const r = solveTwoBone(shoulder, vdist(C[iA], C[iF]), vdist(C[iF], C[iH]), target, pole);
  const qUp = limbRotation(vsub(C[iF], C[iA]), ELBOW_BIND_POLE, vsub(r.mid, shoulder), r.pole);
  const qLo = limbRotation(vsub(C[iH], C[iF]), ELBOW_BIND_POLE, vsub(r.end, r.mid), r.pole);
  D[iA] = deltaAt(qUp, shoulder, C[iA]);
  D[iF] = deltaAt(qLo, r.mid, C[iF]);
  D[iH] = deltaAt(qLo, r.end, C[iH]);
  return { reached: !r.clamped };
}

export function solveLeg(
  sk: RigSkeleton,
  D: Delta[],
  side: 'Left' | 'Right',
  hip: Vec3,
  target: Vec3,
  pole: Vec3,
  footQ: Quat,
): { reached: boolean } {
  const C = sk.canon;
  const L = side === 'Left';
  const iU = L ? B.LeftUpLeg : B.RightUpLeg;
  const iL = L ? B.LeftLeg : B.RightLeg;
  const iF = L ? B.LeftFoot : B.RightFoot;
  const iT = L ? B.LeftToeBase : B.RightToeBase;
  const r = solveTwoBone(hip, vdist(C[iU], C[iL]), vdist(C[iL], C[iF]), target, pole);
  const qUp = limbRotation(vsub(C[iL], C[iU]), KNEE_BIND_POLE, vsub(r.mid, hip), r.pole);
  const qLo = limbRotation(vsub(C[iF], C[iL]), KNEE_BIND_POLE, vsub(r.end, r.mid), r.pole);
  D[iU] = deltaAt(qUp, hip, C[iU]);
  D[iL] = deltaAt(qLo, r.mid, C[iL]);
  D[iF] = deltaAt(footQ, r.end, C[iF]);
  D[iT] = deltaChild(D[iF], C[iT]);
  return { reached: !r.clamped };
}

/**
 * Arms by FK from the clavicles: abduction (+ raises the arms out of the A-pose) and elbow bend;
 * `abductR` overrides the right arm (asymmetric death splay).
 */
function armsFK(sk: RigSkeleton, D: Delta[], abduct: number, bend: number, swing = 0, abductR = abduct) {
  const C = sk.canon;
  D[B.LeftArm] = deltaChild(D[B.LeftShoulder], C[B.LeftArm], qmul(qy(abduct), qx(swing)));
  D[B.LeftForeArm] = deltaChild(D[B.LeftArm], C[B.LeftForeArm], qx(bend));
  D[B.LeftHand] = deltaChild(D[B.LeftForeArm], C[B.LeftHand]);
  D[B.RightArm] = deltaChild(D[B.RightShoulder], C[B.RightArm], qmul(qy(-abductR), qx(-swing)));
  D[B.RightForeArm] = deltaChild(D[B.RightArm], C[B.RightForeArm], qx(bend));
  D[B.RightHand] = deltaChild(D[B.RightForeArm], C[B.RightHand]);
}

/** Legs by FK from the hips (lying poses): hip flexion / knee bend per side, feet pitched. */
function legsFK(
  sk: RigSkeleton,
  D: Delta[],
  l: { flex: number; knee: number; spread: number },
  r: { flex: number; knee: number; spread: number },
  footPitch: number,
) {
  const C = sk.canon;
  D[B.LeftUpLeg] = deltaChild(D[B.Hips], C[B.LeftUpLeg], qmul(qy(-l.spread), qx(l.flex)));
  D[B.LeftLeg] = deltaChild(D[B.LeftUpLeg], C[B.LeftLeg], qx(-l.knee));
  D[B.LeftFoot] = deltaChild(D[B.LeftLeg], C[B.LeftFoot], qx(footPitch));
  D[B.LeftToeBase] = deltaChild(D[B.LeftFoot], C[B.LeftToeBase]);
  D[B.RightUpLeg] = deltaChild(D[B.Hips], C[B.RightUpLeg], qmul(qy(r.spread), qx(r.flex)));
  D[B.RightLeg] = deltaChild(D[B.RightUpLeg], C[B.RightLeg], qx(-r.knee));
  D[B.RightFoot] = deltaChild(D[B.RightLeg], C[B.RightFoot], qx(footPitch));
  D[B.RightToeBase] = deltaChild(D[B.RightFoot], C[B.RightToeBase]);
}

// ── weapon handling ──

export interface HoldFrame {
  /** Anchor the offsets are relative to (shoulder centre in 3P, eye in 1P). */
  anchor: Vec3;
  /** Aim orientation (body/view frame). */
  aimQ: Quat;
  /** Grip offsets in the aim frame at the hip and when aiming down sights. */
  hip: Vec3;
  ads: Vec3;
  /** Elbow pole hints in the aim frame. */
  poleR: Vec3;
  poleL: Vec3;
  /** Magazine pouch (reload hand path), body/view frame. */
  pouch: Vec3;
  scale: number;
}

/** Default rifle sight-line height above the grip (matches the proxy rifle holo sight). */
export const DEFAULT_SIGHT_HEIGHT = 0.135;

export function gripOffsets(kind: WeaponKind, view: '3p' | '1p', sightHeight = DEFAULT_SIGHT_HEIGHT) {
  if (view === '1p') {
    return kind === 'pistol'
      ? { hip: [0.1, 0.34, -0.13] as Vec3, ads: [0, 0.33, -sightHeight] as Vec3 }
      : { hip: [0.13, 0.36, -0.15] as Vec3, ads: [0, 0.22, -sightHeight] as Vec3 };
  }
  return kind === 'pistol'
    ? { hip: [0.07, 0.36, -0.06] as Vec3, ads: [0.04, 0.42, 0.1] as Vec3 }
    : { hip: [0.13, 0.24, -0.1] as Vec3, ads: [0.08, 0.25, 0.06] as Vec3 };
}

/** Left-hand target along the reload path (u = progress 0..1). */
function reloadHand(u: number, rest: Vec3, magWell: Vec3, pouch: Vec3): Vec3 {
  if (u < 0.15) return vlerp(rest, magWell, smoothstep(0, 0.15, u));
  if (u < 0.45) return vlerp(magWell, pouch, smoothstep(0.15, 0.45, u));
  if (u < 0.75) return vlerp(pouch, magWell, smoothstep(0.45, 0.75, u));
  return vlerp(magWell, rest, smoothstep(0.75, 1, u));
}

/** Place the weapon in the aim frame and IK both arms onto it. Returns the weapon transform. */
export function holdWeapon(
  sk: RigSkeleton,
  D: Delta[],
  sL: Vec3,
  sR: Vec3,
  w: WeaponState,
  f: HoldFrame,
  kick?: Readonly<FpKick>,
): { q: Quat; p: Vec3 } {
  const pistol = w.kind === 'pistol';
  const s = f.scale;
  const sw = meleeSwing(w.melee ?? -1);
  const swing = Math.max(sw.windup, sw.strike);
  const ads = clamp(w.ads, 0, 1) * (1 - clamp(w.lower, 0, 1)) * (1 - swing);
  const dip = w.reload >= 0 ? reloadDip(w.reload) : 0;
  // unit 126: a first-person kick replaces the recoil envelope (no pitch on top of an aimed sight)
  const rec = kick ? 0 : clamp(w.recoil, 0, 1);
  const k = kick ?? NO_KICK;
  const low = clamp(w.lower, 0, 1);
  const off = vlerp(f.hip, f.ads, ads);
  // melee: drawn back and right, then thrust forward across to the left, canted onto its side
  off[0] += -0.04 * dip + 0.05 * sw.windup - 0.15 * sw.strike;
  off[1] += -0.035 * rec - k.back - 0.05 * low - 0.06 * sw.windup + 0.17 * sw.strike;
  off[2] += -0.11 * dip - 0.22 * low + 0.006 * rec - k.drop + 0.05 * sw.windup - 0.02 * sw.strike;
  const local = qmul(
    qmul(
      qz(0.04 * (1 - ads) - 0.4 * sw.windup + 0.6 * sw.strike),
      qx(0.12 * rec + k.pitch - 0.32 * dip - 0.9 * low + 0.2 * sw.windup - 0.15 * sw.strike),
    ),
    qy(0.6 * dip + k.roll - 0.85 * sw.strike),
  );
  const q = qmul(f.aimQ, local);
  const fwd = qrot(q, [0, 1, 0]);
  const L = sk.canon;
  const reachL = (vdist(L[B.LeftArm], L[B.LeftForeArm]) + vdist(L[B.LeftForeArm], L[B.LeftHand])) * 0.97;
  let p = vadd(f.anchor, qrot(f.aimQ, vscaleV(off, s)));
  const targets = (grip: Vec3) => {
    const right = vadd(grip, qrot(q, [0.01 * s, -0.07 * s, -0.035 * s]));
    const rest = pistol
      ? vadd(grip, qrot(q, [-0.035 * s, -0.03 * s, -0.045 * s]))
      : vadd(grip, qrot(q, [-0.03 * s, 0.2 * s, -0.01 * s]));
    const magWell = vadd(grip, qrot(q, pistol ? [0, -0.02 * s, -0.1 * s] : [-0.02 * s, 0.07 * s, -0.12 * s]));
    const left = w.reload >= 0 ? reloadHand(w.reload, rest, magWell, f.pouch) : rest;
    return { right, left, rest };
  };
  let t = targets(p);
  // pull the weapon back along the barrel if the support hand cannot reach the foregrip
  const excess = vdist(t.rest, sL) - reachL;
  if (excess > 0) {
    p = vadd(p, vscaleV(fwd, -Math.min(excess, 0.15)));
    t = targets(p);
  }
  solveArm(sk, D, 'Right', sR, t.right, qrot(f.aimQ, f.poleR));
  solveArm(sk, D, 'Left', sL, t.left, qrot(f.aimQ, f.poleL));
  return { q, p };
}

const vscaleV = (v: Readonly<Vec3>, k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k];

function finish(sk: RigSkeleton, D: Delta[], weapon: RigPose['weapon']): RigPose {
  const C = sk.canon;
  return {
    deltas: D,
    weapon,
    eye: deltaApply(D[B.Head], sk.eye),
    headTop: deltaApply(D[B.HeadTop_End], C[B.HeadTop_End]),
    chest: deltaApply(D[B.Spine2], C[B.Spine2]),
  };
}

// ── upright (stand ↔ crouch) ──

interface Limp {
  crumple: number;
  splay: number;
  side: number;
  /** Sideways component of the fall direction (body frame): +1 falls to the right, −1 to the left. */
  fallX: number;
}

function solveUpright(sk: RigSkeleton, inp: RigInput, limp?: Limp): RigPose {
  const C = sk.canon;
  const s = bodyScale(sk);
  const D: Delta[] = new Array(CANON.length);
  const c = clamp(inp.crouch, 0, 1);
  const moving = limp ? 0 : smoothstep(0.25, 0.9, inp.speed);
  const g = inp.gait;
  const sg = Math.sin(g);
  const cg = Math.cos(g);
  const lean = limp ? 0 : clamp(inp.lean, -1, 1);
  const [mx, my] = inp.moveDir;

  // hips
  const drop =
    lerp(0.03, 0.36, c) * s +
    moving * (0.035 + 0.02 * (0.5 + 0.5 * Math.cos(2 * g))) * s +
    (limp ? limp.crumple * 0.3 * s : 0);
  const flinchHips = !limp && inp.flinch ? clamp(inp.flinch.amount, 0, 1) : 0;
  const hipsPos: Vec3 = [
    C[B.Hips][0] +
      (0.016 * sg * moving + 0.05 * lean - 0.035 * flinchHips * Math.sin(inp.flinch?.dir ?? 0)) * s,
    C[B.Hips][1] - 0.07 * c * s - 0.035 * flinchHips * Math.cos(inp.flinch?.dir ?? 0) * s,
    C[B.Hips][2] - drop,
  ];
  const twist = -0.09 * sg * moving * my * (1 - 0.5 * c);
  D[B.Hips] = deltaAt(qmul(qz(twist), qy(-lean * 0.05)), hipsPos, C[B.Hips]);

  // spine chain (+ melee twist: wind up to the right, strike to the left; flinch away from a hit)
  const sw = meleeSwing(limp ? -1 : (inp.weapon.melee ?? -1));
  const swingYaw = -0.3 * sw.windup + 0.42 * sw.strike;
  const flBack = flinchHips * Math.cos(inp.flinch?.dir ?? 0);
  const flSide = flinchHips * Math.sin(inp.flinch?.dir ?? 0);
  const pitch = clamp(inp.aimPitch, -1.3, 1.3);
  const yaw = clamp(inp.aimYaw, -1.3, 1.3);
  const bend = 0.36 * c + 0.07 * moving * (1 - c) + (limp ? 0.45 * limp.crumple : 0) + 0.12 * sw.strike;
  const L = lean * LEAN_ANGLE - 0.22 * flSide;
  const headLimp = limp ? -0.45 * limp.crumple : 0;
  const headRoll = limp ? 0.5 * limp.side * limp.splay : 0;
  D[B.Spine] = deltaChild(
    D[B.Hips],
    C[B.Spine],
    qypr(yaw * 0.15 - twist * 0.5 + swingYaw * 0.3, -bend * 0.5 + pitch * 0.12, L * 0.3),
  );
  D[B.Spine1] = deltaChild(
    D[B.Spine],
    C[B.Spine1],
    qypr(yaw * 0.15 - twist * 0.5 + swingYaw * 0.35, -bend * 0.3 + pitch * 0.13 + 0.1 * flBack, L * 0.35),
  );
  D[B.Spine2] = deltaChild(
    D[B.Spine1],
    C[B.Spine2],
    qypr(yaw * 0.2 + swingYaw * 0.35, -bend * 0.2 + pitch * 0.2 + 0.2 * flBack, L * 0.35),
  );
  // the head keeps looking where the view points through a swing (the twist is undone at the neck)
  D[B.Neck] = deltaChild(
    D[B.Spine2],
    C[B.Neck],
    qypr(yaw * 0.2 - swingYaw * 0.5, bend * 0.5 + pitch * 0.2, -L * 0.25),
  );
  D[B.Head] = deltaChild(
    D[B.Neck],
    C[B.Head],
    qypr(
      yaw * 0.3 - swingYaw * 0.5,
      bend * 0.5 + pitch * 0.35 + headLimp + 0.35 * flBack,
      -L * 0.15 + headRoll,
    ),
  );
  D[B.HeadTop_End] = deltaChild(D[B.Head], C[B.HeadTop_End]);

  // arms + weapon
  const armed = inp.weapon.kind !== 'none' && !limp;
  D[B.LeftShoulder] = deltaChild(D[B.Spine2], C[B.LeftShoulder], armed ? qz(-0.32) : QI);
  D[B.RightShoulder] = deltaChild(D[B.Spine2], C[B.RightShoulder], armed ? qz(0.22) : QI);
  const sL = deltaApply(D[B.LeftShoulder], C[B.LeftArm]);
  const sR = deltaApply(D[B.RightShoulder], C[B.RightArm]);
  let weapon: RigPose['weapon'] = null;
  if (armed) {
    const off = gripOffsets(inp.weapon.kind, '3p');
    weapon = holdWeapon(sk, D, sL, sR, inp.weapon, {
      anchor: vlerp(sL, sR, 0.5),
      aimQ: qypr(yaw, pitch, L * 0.6),
      hip: off.hip,
      ads: off.ads,
      poleR: [0.6, -0.25, -1],
      poleL: [-0.5, -0.1, -1],
      pouch: deltaApply(D[B.Spine1], vadd(C[B.Spine1], [-0.1 * s, 0.17 * s, 0.02 * s])),
      scale: s,
    });
  } else if (limp) {
    // arms fling out on a backward/forward fall; on a sideways fall the upper arm flops along the body
    // instead (a raised arm would end up pointing at the sky once the body is on its side)
    const splayArm = (top: number) => -0.35 + limp.splay * lerp(1.35, -0.35, top);
    armsFK(
      sk,
      D,
      splayArm(Math.max(0, limp.fallX)),
      0.25 + 0.2 * limp.splay,
      0,
      splayArm(Math.max(0, -limp.fallX)),
    );
  } else {
    armsFK(sk, D, -0.55, 0.25, 0.35 * sg * moving);
  }

  // legs
  const hipL = deltaApply(D[B.Hips], C[B.LeftUpLeg]);
  const hipR = deltaApply(D[B.Hips], C[B.RightUpLeg]);
  const ankle = C[B.LeftFoot][2];
  let fl: Vec3;
  let fr: Vec3;
  let liftL = 0;
  let liftR = 0;
  const feet = !limp && inp.feet && validFeet(inp.feet) ? inp.feet : null;
  if (feet) {
    fl = [feet.l[0], feet.l[1], Math.max(feet.l[2], ankle * 0.7)];
    fr = [feet.r[0], feet.r[1], Math.max(feet.r[2], ankle * 0.7)];
    liftL = Math.max(0, feet.l[2] - ankle);
    liftR = Math.max(0, feet.r[2] - ankle);
  } else {
    // planted feet sweep ±cycle/4 per half cycle, with the same cycle length that advances the gait phase
    // (drive.ts), so feet do not skate; capped for leg reach at run speed
    const cycle = gaitCycleLength(c > 0.5 ? 1 : 0, inp.speed);
    const A = moving * Math.min(0.42 * s, cycle / 4);
    const lift = moving * (0.11 - 0.04 * c) * s;
    liftL = lift * Math.max(0, cg);
    liftR = lift * Math.max(0, -cg);
    fl = [lerp(-0.12, -0.16, c) * s + mx * A * sg, lerp(0.03, 0.24, c) * s + my * A * sg, ankle + liftL];
    fr = [lerp(0.12, 0.17, c) * s - mx * A * sg, lerp(-0.03, -0.17, c) * s - my * A * sg, ankle + liftR];
  }
  const kneeQ = qz(twist);
  solveLeg(sk, D, 'Left', hipL, fl, qrot(kneeQ, [-0.15, 1, 0.1]), qmul(qz(twist * 0.5), qx(-2 * liftL)));
  solveLeg(sk, D, 'Right', hipR, fr, qrot(kneeQ, [0.15, 1, 0.1]), qmul(qz(twist * 0.5), qx(-2 * liftR)));
  return finish(sk, D, weapon);
}

export function validFeet(f: { l: Vec3; r: Vec3 }): boolean {
  const ok = (v: Vec3) =>
    v.every(Number.isFinite) && Math.hypot(v[0], v[1]) < 1.0 && v[2] > -0.3 && v[2] < 0.9;
  return ok(f.l) && ok(f.r);
}

// ── lying poses ──

function solveProne(sk: RigSkeleton, inp: RigInput, relaxed = false): RigPose {
  const C = sk.canon;
  const s = bodyScale(sk);
  const D: Delta[] = new Array(CANON.length);
  const crawl = relaxed ? 0 : smoothstep(0.1, 0.5, inp.speed);
  const g = inp.gait;
  const sg = Math.sin(g);
  const Rb = qx(-(Math.PI / 2 - 0.12));
  D[B.Hips] = deltaAt(qmul(Rb, qy(0.06 * sg * crawl)), [0, -0.25 * s, 0.2 * s], C[B.Hips]);
  const pitch = relaxed ? -0.5 : clamp(inp.aimPitch, -0.4, 0.6);
  const yaw = relaxed ? 0.6 * inp.side : clamp(inp.aimYaw, -0.8, 0.8);
  D[B.Spine] = deltaChild(D[B.Hips], C[B.Spine], qx(relaxed ? 0 : 0.06));
  D[B.Spine1] = deltaChild(D[B.Spine], C[B.Spine1], qx(relaxed ? 0 : 0.08));
  D[B.Spine2] = deltaChild(
    D[B.Spine1],
    C[B.Spine2],
    qmul(qz(yaw * 0.3), qx((relaxed ? 0 : 0.12) + pitch * 0.2)),
  );
  D[B.Neck] = deltaChild(D[B.Spine2], C[B.Neck], qx(0.55 + pitch * 0.3));
  D[B.Head] = deltaChild(D[B.Neck], C[B.Head], qmul(qz(yaw * 0.4), qx(0.5 + pitch * 0.4)));
  D[B.HeadTop_End] = deltaChild(D[B.Head], C[B.HeadTop_End]);
  const armed = !relaxed && inp.weapon.kind !== 'none';
  D[B.LeftShoulder] = deltaChild(D[B.Spine2], C[B.LeftShoulder], armed ? qz(-0.25) : QI);
  D[B.RightShoulder] = deltaChild(D[B.Spine2], C[B.RightShoulder], armed ? qz(0.2) : QI);
  let weapon: RigPose['weapon'] = null;
  if (armed) {
    const sL = deltaApply(D[B.LeftShoulder], C[B.LeftArm]);
    const sR = deltaApply(D[B.RightShoulder], C[B.RightArm]);
    const pistol = inp.weapon.kind === 'pistol';
    weapon = holdWeapon(sk, D, sL, sR, inp.weapon, {
      anchor: vlerp(sL, sR, 0.5),
      aimQ: qypr(yaw, pitch, 0),
      hip: pistol ? [0.05, 0.4, -0.05] : [0.12, 0.3, -0.04],
      ads: pistol ? [0.03, 0.42, 0.04] : [0.07, 0.28, 0.03],
      poleR: [0.7, 0, -1],
      poleL: [-0.7, 0, -1],
      pouch: deltaApply(D[B.Spine1], vadd(C[B.Spine1], [-0.1 * s, 0.17 * s, 0.02 * s])),
      scale: s,
    });
  } else {
    armsFK(sk, D, relaxed ? 0.2 : 0.9, relaxed ? 0.3 : 0.8, 0.3 * sg * crawl);
  }
  legsFK(
    sk,
    D,
    { flex: 0.3 * Math.max(0, sg) * crawl, knee: 0.15 + 0.7 * Math.max(0, sg) * crawl, spread: 0.1 },
    { flex: 0.3 * Math.max(0, -sg) * crawl, knee: 0.15 + 0.7 * Math.max(0, -sg) * crawl, spread: 0.1 },
    relaxed ? -0.2 : -0.6,
  );
  return finish(sk, D, weapon);
}

/** Procedural DBNO pose (also blended over the clip locomotion, animLoco.ts). */
export function solveDbnoPose(sk: RigSkeleton, inp: RigInput): RigPose {
  const C = sk.canon;
  const s = bodyScale(sk);
  const D: Delta[] = new Array(CANON.length);
  const crawl = smoothstep(0.05, 0.4, inp.speed);
  const sg = Math.sin(inp.gait);
  const Rb = qmul(qy(0.35 * inp.side), qx(-(Math.PI / 2 - 0.5)));
  D[B.Hips] = deltaAt(Rb, [0, -0.3 * s, 0.2 * s], C[B.Hips]);
  const pitch = clamp(inp.aimPitch, -0.4, 0.5);
  const yaw = clamp(inp.aimYaw, -0.8, 0.8);
  D[B.Spine] = deltaChild(D[B.Hips], C[B.Spine], qx(0.05));
  D[B.Spine1] = deltaChild(D[B.Spine], C[B.Spine1], qx(0.08));
  D[B.Spine2] = deltaChild(D[B.Spine1], C[B.Spine2], qx(0.1));
  D[B.Neck] = deltaChild(D[B.Spine2], C[B.Neck], qx(0.35 + pitch * 0.3));
  D[B.Head] = deltaChild(D[B.Neck], C[B.Head], qmul(qz(yaw * 0.4), qx(0.3 + pitch * 0.3)));
  D[B.HeadTop_End] = deltaChild(D[B.Head], C[B.HeadTop_End]);
  D[B.LeftShoulder] = deltaChild(D[B.Spine2], C[B.LeftShoulder]);
  D[B.RightShoulder] = deltaChild(D[B.Spine2], C[B.RightShoulder]);
  const sL = deltaApply(D[B.LeftShoulder], C[B.LeftArm]);
  const sR = deltaApply(D[B.RightShoulder], C[B.RightArm]);
  // right hand pressed on the wound, left arm reaching forward on the floor (crawl)
  const wound = deltaApply(D[B.Spine1], vadd(C[B.Spine1], [0.05 * s, 0.17 * s, -0.02 * s]));
  solveArm(sk, D, 'Right', sR, wound, qrot(Rb, [1, -0.3, 0]));
  const reachY = (0.5 + 0.14 * sg * crawl) * s;
  solveArm(sk, D, 'Left', sL, [-0.28 * s, reachY, 0.07], [-1, 0, 0.6]);
  legsFK(
    sk,
    D,
    { flex: 0.45 + 0.25 * sg * crawl, knee: 0.9, spread: 0.12 },
    { flex: 0.1 - 0.25 * sg * crawl, knee: 0.25, spread: 0.06 },
    -0.5,
  );
  return finish(sk, D, null);
}

// ── death ──

function solveDead(sk: RigSkeleton, inp: RigInput, deadFor: number): RigPose {
  const dc = deathCurves(deadFor);
  const lying = Math.max(inp.prone, inp.dbno);
  if (lying > 0.5) {
    // already on the ground: go limp where they lie
    const relaxed = solveProne(sk, inp, true);
    return { ...relaxed, weapon: droppedWeapon(sk, inp, relaxed, dc.splay) };
  }
  const limp: Limp = { crumple: dc.crumple, splay: dc.splay, side: inp.side, fallX: Math.sin(inp.fallDir) };
  const base = solveUpright(
    sk,
    { ...inp, speed: 0, aimPitch: 0, aimYaw: 0, lean: 0, feet: null, weapon: NO_WEAPON },
    limp,
  );
  return fallPose(sk, inp, base.deltas, deadFor);
}

/**
 * The fall of a dead body about its feet toward `inp.fallDir` (deathCurves(deadFor)), applied to a base
 * body (the limp procedural body, or the last pose of the game's death clip — animLoco.ts), arms settled
 * under gravity, weapon dropped beside it.
 */
export function fallPose(sk: RigSkeleton, inp: RigInput, base: readonly Delta[], deadFor: number): RigPose {
  const s = bodyScale(sk);
  const dc = deathCurves(deadFor);
  const theta = dc.fall * (Math.PI / 2 - 0.06) - dc.bounce;
  const toward: Vec3 = [Math.sin(inp.fallDir), -Math.cos(inp.fallDir), 0];
  const axis = vnorm(vcross([0, 0, 1], toward), [1, 0, 0]);
  const R = qaxis(axis, theta);
  const F: Vec3 = [0, 0, 0.05];
  const lift = 0.11 * s * dc.fall;
  const D = base.map((d) => {
    const r = deltaRotateAbout(d, R, F);
    r.p[2] += lift;
    return r;
  });
  settleArms(D, dc.fall, toward);
  const pose = finish(sk, D, null);
  pose.weapon = droppedWeapon(sk, inp, pose, smoothstep(0.05, 0.55, deadFor));
  return pose;
}

/**
 * Gravity settle for the fallen body: any arm whose hand ends up above its shoulder swings down about the
 * shoulder until the hand rests near the floor (weight `w` follows the fall, so it happens on landing).
 */
function settleArms(D: Delta[], w: number, toward: Readonly<Vec3>): void {
  if (w <= 0) return;
  for (const side of ['Left', 'Right'] as const) {
    const arm = B[`${side}Arm`];
    const S = D[arm].p;
    const v = vsub(D[B[`${side}Hand`]].p, S);
    const len = vlen(v);
    const restZ = Math.max(0.06, S[2] - 0.9 * len) - S[2];
    if (len < 1e-6 || v[2] <= restZ + 0.02) continue;
    const flat = vnorm([v[0], v[1], 0], toward);
    const h = Math.sqrt(Math.max(0, len * len - restZ * restZ));
    const R = qslerp(QI, qBetween(v, [flat[0] * h, flat[1] * h, restZ]), w);
    for (const bone of [arm, B[`${side}ForeArm`], B[`${side}Hand`]])
      D[bone] = deltaRotateAbout(D[bone], R, S);
  }
}

/** Weapon falling from the hands to the floor beside the body (w = 0 held … 1 on the floor). */
function droppedWeapon(sk: RigSkeleton, inp: RigInput, body: RigPose, w: number): RigPose['weapon'] {
  if (inp.weapon.kind === 'none') return null;
  const hand = deltaApply(body.deltas[B.RightHand], sk.canon[B.RightHand]);
  const end = {
    p: [hand[0] + 0.12 * inp.side, hand[1] + 0.1, 0.035] as Vec3,
    q: qmul(qz(inp.fallDir + 0.7 * inp.side), qy(Math.PI / 2)),
  };
  // landed: skip the held-pose solve (bodies stay for the rest of the round)
  if (w >= 1) return end;
  const held = solveUpright(sk, { ...inp, deadFor: undefined, speed: 0, lean: 0, feet: null }).weapon;
  if (!held) return end;
  return { p: vlerp(held.p, end.p, w), q: qslerp(held.q, end.q, w) };
}

// ── public ──

export function blendPose(a: RigPose, b: RigPose, w: number): RigPose {
  if (w <= 0) return a;
  if (w >= 1) return b;
  return {
    deltas: a.deltas.map((d, i) => deltaBlend(d, b.deltas[i], w)),
    weapon:
      a.weapon && b.weapon
        ? { q: qslerp(a.weapon.q, b.weapon.q, w), p: vlerp(a.weapon.p, b.weapon.p, w) }
        : w < 0.5
          ? a.weapon
          : b.weapon,
    eye: vlerp(a.eye, b.eye, w),
    headTop: vlerp(a.headTop, b.headTop, w),
    chest: vlerp(a.chest, b.chest, w),
  };
}

/** Full procedural pose for a third-person character (body frame). */
export function solveRig(sk: RigSkeleton, inp: RigInput): RigPose {
  if (inp.deadFor !== undefined && Number.isFinite(inp.deadFor)) return solveDead(sk, inp, inp.deadFor);
  let pose = solveUpright(sk, inp);
  if (inp.prone > 0.001) pose = blendPose(pose, solveProne(sk, inp), clamp(inp.prone, 0, 1));
  if (inp.dbno > 0.001) pose = blendPose(pose, solveDbnoPose(sk, inp), clamp(inp.dbno, 0, 1));
  return pose;
}

/** T1 static pose: stance only (no gait, aim, lean or weapon motion). */
export function staticInput(inp: RigInput): RigInput {
  return {
    ...inp,
    aimYaw: 0,
    aimPitch: 0,
    lean: 0,
    speed: 0,
    gait: 0,
    feet: null,
    deadFor: inp.deadFor !== undefined ? 10 : undefined,
    weapon: { ...inp.weapon, ads: 0, recoil: 0, reload: -1, lower: 0, melee: -1 },
    flinch: null,
  };
}

// ── first-person viewmodel ──

export interface ViewmodelMotion {
  /** Bob offsets (m) in the view frame. */
  bobX: number;
  bobZ: number;
  /** Sway (rad): weapon lags behind view turns. */
  swayYaw: number;
  swayPitch: number;
  /** Lean roll applied to the viewmodel (rad). */
  roll: number;
}

/** Canonical bones drawn in first person (clavicles, arms, hands); the rest is collapsed. */
export const FP_VISIBLE: readonly number[] = [
  B.LeftShoulder,
  B.LeftArm,
  B.LeftForeArm,
  B.LeftHand,
  B.RightShoulder,
  B.RightArm,
  B.RightForeArm,
  B.RightHand,
];

/**
 * Viewmodel pose in the VIEW frame (origin = eye, +Y forward, +Z up): the upright bind skeleton is shifted
 * so its eye sits at the origin, clavicles protract, the weapon is placed at the hip/ADS offsets and the
 * arms reach it with two-bone IK.
 */
export function solveViewmodel(
  sk: RigSkeleton,
  w: WeaponState,
  m: ViewmodelMotion,
  sightHeight = DEFAULT_SIGHT_HEIGHT,
  kick?: Readonly<FpKick>,
): RigPose {
  const C = sk.canon;
  const s = bodyScale(sk);
  const shift: Vec3 = [-sk.eye[0], -sk.eye[1] + 0.05 * s, -sk.eye[2] - 0.01 * s];
  const D: Delta[] = new Array(CANON.length);
  for (let i = 0; i < CANON.length; i++) D[i] = deltaAt(QI, vadd(C[i], shift), C[i]);
  D[B.LeftShoulder] = deltaChild(D[B.Spine2], C[B.LeftShoulder], qz(-0.38));
  D[B.RightShoulder] = deltaChild(D[B.Spine2], C[B.RightShoulder], qz(0.3));
  const sL = deltaApply(D[B.LeftShoulder], C[B.LeftArm]);
  const sR = deltaApply(D[B.RightShoulder], C[B.RightArm]);
  const off = gripOffsets(w.kind, '1p', sightHeight);
  const ads = clamp(w.ads, 0, 1);
  // unit 126 (with a kick): aimed, the weapon stays on the camera (bob, sway and cant cut to ADS_MOTION_KEEP)
  const still = kick ? adsMotionScale(ads) : 1;
  const bobK = kick ? still : 1 - 0.8 * ads;
  const bob: Vec3 = [m.bobX * bobK, 0, m.bobZ * bobK];
  const weapon =
    w.kind === 'none'
      ? null
      : holdWeapon(
          sk,
          D,
          sL,
          sR,
          w,
          {
            anchor: bob,
            aimQ: qypr(m.swayYaw * still, m.swayPitch * still, m.roll * still),
            hip: off.hip,
            ads: off.ads,
            poleR: [0.8, -0.3, -1],
            poleL: [-0.7, -0.1, -1],
            pouch: [-0.16, 0.22, -0.42],
            scale: 1,
          },
          kick,
        );
  if (!weapon) armsFK(sk, D, -0.55, 0.25);
  return { deltas: D, weapon, eye: [0, 0, 0], headTop: [0, 0, 0.2], chest: vadd(C[B.Spine2], shift) };
}
