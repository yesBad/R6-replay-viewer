/**
 * Rappel state at replay time (unit 127): the `rappel` switch and the pure functions of (track, t) that the
 * characters and the first-person camera share. No three.js and no clip data here (./rappel.ts poses).
 *
 * On the rope the replay's body quaternion is the game's pawn frame: +Y along the wall (up when seated, down
 * for the Aussie / head-down stance), +Z out of the wall (docs/research/rec-format.md §2.6). Everything below
 * reads that frame:
 *   - weight: how far the body is tilted (0 upright … 1 on the rope), so the 0.15 s attach / detach turns
 *     blend the upright pose into the hanging one;
 *   - Aussie share: the frame's forward z (+1 seated, −1 Aussie), so a stance change blends the base poses
 *     while the frame turns over;
 *   - root yaw: the body quaternion's twist about world Z, the facing the upright pose keeps, so the
 *     hanging pose is `qz(yaw)⁻¹ · bodyQ` in the root frame.
 */
import {
  type PlayerTrack,
  type Quat,
  quatRotate,
  type RappelSpan,
  sampleQuat,
  sampleVec3,
  type Vec3,
  yawPitchFromQuat,
} from '@r6/shared';

/** The switch's default (`engine.experiment({ rappel })`). */
export const RAPPEL_DEFAULTS = Object.freeze({ on: true });
export const rappelFlags: { on: boolean } = { ...RAPPEL_DEFAULTS };

export function setRappelFlags(o: Record<string, unknown>): void {
  if (typeof o.rappel === 'boolean') rappelFlags.on = o.rappel;
}

export function resetRappelFlags(): void {
  rappelFlags.on = RAPPEL_DEFAULTS.on;
}

/** The switch as `engine.experiment` reports it. */
export function rappelFlagState(): Record<string, unknown> {
  return { rappel: rappelFlags.on };
}

/** Seconds around a decoded span in which the body tilt is read as rappel (the attach / detach turns). */
const SPAN_MARGIN = 0.5;

/** The decoded rappel span at (or just around) t. */
export function rappelSpanAt(track: PlayerTrack | undefined, t: number): RappelSpan | undefined {
  const spans = track?.rappel;
  if (!spans?.length) return undefined;
  for (const s of spans)
    if (t >= s.start - SPAN_MARGIN && (s.end === undefined || t <= s.end + SPAN_MARGIN)) return s;
  return undefined;
}

/** z of the body's up (+Z) vector: 1 upright, ≈ 0 on the rope. */
export const upZ = (q: Readonly<Quat>): number => 1 - 2 * (q[0] * q[0] + q[1] * q[1]);
/** z of the body's forward (+Y) vector: +1 seated, −1 Aussie on the rope. */
export const fwdZ = (q: Readonly<Quat>): number => 2 * (q[1] * q[2] + q[3] * q[0]);

const smooth = (e0: number, e1: number, x: number): number => {
  const u = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return u * u * (3 - 2 * u);
};

/** On-the-rope weight from the body tilt: 0 upright (up.z ≥ 0.92) … 1 hanging (up.z ≤ 0.35). */
export function tiltWeight(q: Readonly<Quat>): number {
  return 1 - smooth(0.35, 0.92, upZ(q));
}

/** Aussie share of the pose (0 seated … 1 Aussie) from the frame's forward z. */
export function aussieShare(q: Readonly<Quat>): number {
  return 1 - smooth(-0.6, 0.6, fwdZ(q));
}

/** The body quaternion's twist about world Z (radians, −π…π): the yaw of an upright body, any tilt. */
export function uprightYaw(q: Readonly<Quat>): number {
  if (Math.hypot(q[2], q[3]) < 1e-4) return yawPitchFromQuat(q).yaw;
  let a = 2 * Math.atan2(q[2], q[3]);
  if (a > Math.PI) a -= 2 * Math.PI;
  else if (a <= -Math.PI) a += 2 * Math.PI;
  return a;
}

/**
 * The root yaw of a body: with the switch on and the body tilted, its twist (`uprightYaw`); else its
 * forward's yaw, as before unit 127 (identical for an upright body).
 */
export function bodyYawOf(q: Readonly<Quat>): number {
  if (rappelFlags.on && upZ(q) < 0.999) return uprightYaw(q);
  return yawPitchFromQuat(q).yaw;
}

/** What the characters and the camera read of the rope at t. */
export interface RappelAt {
  span: RappelSpan;
  /** Body quaternion (the pawn frame on the rope). */
  q: Quat;
  /** 0 upright … 1 hanging. */
  w: number;
  /** 0 seated … 1 Aussie. */
  aussie: number;
  /** Root yaw (`uprightYaw`). */
  yaw: number;
}

/**
 * The rope state of a player at t, or null when the switch is off, the track has no span near t or the body
 * is upright. `bodyQ`: the sampled body quaternion when the caller has it (the snapshot's), else sampled here.
 */
export function rappelAt(track: PlayerTrack | undefined, t: number, bodyQ?: Readonly<Quat>): RappelAt | null {
  if (!rappelFlags.on) return null;
  const span = rappelSpanAt(track, t);
  if (!span || !track) return null;
  let q: Quat;
  if (bodyQ) q = [bodyQ[0], bodyQ[1], bodyQ[2], bodyQ[3]];
  else {
    const s = sampleQuat(track.bodyT, track.bodyQ, t);
    if (!s) return null;
    q = s;
  }
  const w = tiltWeight(q);
  if (w <= 0) return null;
  return { span, q, w, aussie: aussieShare(q), yaw: uprightYaw(q) };
}

/** World velocity on the rope (m/s): central difference of the position track over ±0.1 s. */
export function ropeVelocity(track: PlayerTrack, t: number, out: Vec3 = [0, 0, 0]): Vec3 {
  const a = sampleVec3(track.t, track.pos, t - 0.1);
  const b = sampleVec3(track.t, track.pos, t + 0.1);
  if (!a || !b) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    return out;
  }
  out[0] = (b[0] - a[0]) / 0.2;
  out[1] = (b[1] - a[1]) / 0.2;
  out[2] = (b[2] - a[2]) / 0.2;
  return out;
}

/**
 * Hips of the rappel base poses in the pawn frame (m; the reference rig, `RappelSeated_BasePose` /
 * `RappelAussie_Idle`): the rope's lower end, and the point an upright stand-in (capsule, tier 1) hangs from.
 */
const HIPS_SEATED: Vec3 = [-0.1, -0.51, 0.85];
const HIPS_AUSSIE: Vec3 = [-0.06, -0.56, 0.73];
/** Eye in the pawn frame: the base poses' Head + 9 cm along the neck, + 8 cm towards the wall when seated. */
const EYE_SEATED: Vec3 = [-0.05, 0.14, 0.91];
const EYE_AUSSIE: Vec3 = [-0.01, -0.03, 1.12];
/** Hips height of an upright stand-in (m). */
export const UPRIGHT_HIPS = 0.95;

function pawnPoint(r: RappelAt, a: Vec3, b: Vec3, out: Vec3): Vec3 {
  const s = r.aussie;
  const l: Vec3 = [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s, a[2] + (b[2] - a[2]) * s];
  return quatRotate(r.q, l, out);
}

/** The Hips on the rope, relative to the root (world axes). */
export function ropeHips(r: RappelAt, out: Vec3 = [0, 0, 0]): Vec3 {
  return pawnPoint(r, HIPS_SEATED, HIPS_AUSSIE, out);
}

/** The eye on the rope, relative to the root (world axes). */
export function ropeEye(r: RappelAt, out: Vec3 = [0, 0, 0]): Vec3 {
  return pawnPoint(r, EYE_SEATED, EYE_AUSSIE, out);
}

/**
 * Root offset (world, scaled by the weight) that hangs an upright stand-in (capsule, the tier-1 rig, a
 * skeleton without clips) by its Hips where the hanging body has them, instead of standing in the wall.
 */
export function standInOffset(r: RappelAt, out: Vec3 = [0, 0, 0]): Vec3 {
  ropeHips(r, out);
  out[0] *= r.w;
  out[1] *= r.w;
  out[2] = (out[2] - UPRIGHT_HIPS) * r.w;
  return out;
}

/**
 * First person on the rope: the eye moved (by the weight) from `feet + height` to the hanging body's eye.
 * In place on `eye`; `feet` is the root the eye was built on.
 */
export function rappelEye(r: RappelAt, feet: Readonly<Vec3>, eye: Vec3): Vec3 {
  const e = ropeEye(r);
  for (let k = 0; k < 3; k++) eye[k] += (feet[k] + e[k] - eye[k]) * r.w;
  return eye;
}

/** The rope's hook (top end) at t: its last placed position, or null when the span has none. */
export function hookAt(span: RappelSpan, t: number, out: Vec3 = [0, 0, 0]): Vec3 | null {
  const h = span.hook;
  if (!h?.t.length) return null;
  return sampleVec3(h.t, h.pos, t, out);
}
