/**
 * Replay state → rig input, per player per frame. Everything that can be derived from replay time is
 * sampled directly from the round's tracks (velocity, ADS ramp, sway rates), so a paused frame renders the
 * same pose every time; only the gait phase and stance/lean smoothing integrate over replay dt (snapped on
 * seeks). Conventions (unit 03, real data):
 *   - foot IK targets are relative to the pawn root in the BODY frame (rotate by bodyQ, add the feet)
 *   - lean is the 0/1/2 enum (1 left, 2 right); the view quaternion carries no roll, so the rig rolls the
 *     spine and head itself
 *   - eye heights stand 1.64 / crouch 1.23 / prone 0.66 m (camera unit); gait cadence from median speeds
 */
import {
  angleDelta,
  lowerIndex,
  type PlayerSnapshot,
  type RoundData,
  sampleQuat,
  sampleTrack,
  sampleVec3,
  type Vec3,
  type WeaponTrack,
  yawPitchFromQuat,
} from '@r6/shared';
import { adsPolish } from './adsPolish';
import { clamp, hypot2, smoothstep, unrotateYaw } from './math3';
import { approach, gaitCycleLength, leanSide, stanceIndex } from './pose';
import { bodyYawOf } from './rappelState';
import type { RigInput, ViewmodelMotion, WeaponKind, WeaponState } from './rig';
import {
  dbnoSince,
  flinchAt,
  heldEntityAt,
  meleeAt,
  type RoundTimeline,
  recoilAt,
  reloadAt,
  reviveSince,
  switchLower,
} from './timeline';

export interface DriveState {
  crouch: number;
  prone: number;
  lean: number;
  gait: number;
  /** Unit 49: clip locomotion cycle phase (0..1) and the replay dt of the last drive (s). */
  phase: number;
  dt: number;
  init: boolean;
}

export const newDriveState = (): DriveState => ({
  crouch: 0,
  prone: 0,
  lean: 0,
  gait: 0,
  phase: 0,
  dt: 0,
  init: false,
});

export interface DriveResult {
  input: RigInput;
  /** Root yaw (body facing) and feet position (replay frame). */
  yaw: number;
  pos: Vec3;
  /** Held weapon (for model selection). */
  weapon: { kind: WeaponKind; slot?: number; itemUid?: string; entityId?: string };
  /** View-frame motion for the first-person viewmodel. */
  motion: ViewmodelMotion;
}

const ZOOM_ADS = 0.98;

export function weaponIndex(round: RoundData): Map<string, WeaponTrack> {
  const m = new Map<string, WeaponTrack>();
  for (const w of round.weapons) m.set(w.entityId, w);
  return m;
}

export function weaponKindOf(w: WeaponTrack | undefined, hasAnyWeapon: boolean): WeaponKind {
  if (!w) return hasAnyWeapon ? 'none' : 'rifle';
  if (w.slot === 3) return 'pistol';
  return 'rifle';
}

/** Unit 56: zoom at or above this is hip (sample noise); the aimed segment is the run of samples below it. */
const ZOOM_HIP = 0.995;
/** Unit 56: how far (s) the aimed segment is searched for its lowest zoom on each side of t. */
const ADS_SEGMENT_SPAN = 3;

/**
 * ADS ramp (0..1). Unit 56: the zoom itself, (1 − zoom) / (1 − aimed zoom), the aimed zoom being the lowest
 * zoom of the zoomed segment around t (0.9 for 1x sights, 0.42 for the 2.5x). The game moves the weapon and
 * the FOV with one blend, so the pose follows the replay zoom without lag. Unit 22's ramp (the fraction of
 * the last 150 ms below 0.98, kept for the A/B switch) lagged it: Ash leaving ADS at 47.75 s (Outback R02)
 * had zoom 0.981 but stayed 75 % aimed, the weapon half way and canted.
 */
export function adsAt(round: RoundData, player: number, t: number, fallbackZoom: number): number {
  const v = round.tracks[player]?.view;
  if (!v?.t.length) return fallbackZoom < ZOOM_ADS ? 1 : 0;
  if (adsPolish.adsZoom) return adsFromZoom(v.t, v.zoom, t);
  const out = [1];
  let n = 0;
  for (let k = 0; k < 4; k++) {
    sampleTrack(v.t, v.zoom, 1, t - k * 0.05, out);
    if (out[0] < ZOOM_ADS) n++;
  }
  return n / 4;
}

/** Unit 56: ADS weight from a zoom track (see `adsAt`). */
export function adsFromZoom(times: ArrayLike<number>, zoom: ArrayLike<number>, t: number): number {
  const out = [1];
  sampleTrack(times, zoom, 1, t, out);
  const z = out[0];
  if (!(z < ZOOM_HIP)) return 0;
  // lowest zoom of the zoomed segment around t (samples below ZOOM_HIP, at most ADS_SEGMENT_SPAN away)
  let aimed = z;
  const i = lowerIndex(times, t);
  for (let j = Math.max(i, 0); j >= 0 && zoom[j] < ZOOM_HIP && t - times[j] <= ADS_SEGMENT_SPAN; j--)
    aimed = Math.min(aimed, zoom[j]);
  for (let j = i + 1; j < times.length && zoom[j] < ZOOM_HIP && times[j] - t <= ADS_SEGMENT_SPAN; j++)
    aimed = Math.min(aimed, zoom[j]);
  return aimed < ZOOM_HIP ? clamp((1 - z) / (1 - aimed), 0, 1) : 0;
}

/** Scratch samples of `velocityAt` (read before it returns). */
const _va: Vec3 = [0, 0, 0];
const _vb: Vec3 = [0, 0, 0];
const GAP_1 = { maxGap: 1 } as const;

/** Planar velocity (replay frame) from the position track over the last 120 ms. */
export function velocityAt(round: RoundData, player: number, t: number): [number, number] | null {
  const tr = round.tracks[player];
  if (!tr?.t.length) return null;
  const a = _va;
  const b = _vb;
  const dt = 0.12;
  sampleVec3(tr.t, tr.pos, t - dt, a, GAP_1);
  sampleVec3(tr.t, tr.pos, t, b, GAP_1);
  const vx = (b[0] - a[0]) / dt;
  const vy = (b[1] - a[1]) / dt;
  return Number.isFinite(vx) && Number.isFinite(vy) && hypot2(vx, vy) < 15 ? [vx, vy] : [0, 0];
}

/** View yaw/pitch rates (rad/s) over the last 80 ms. */
export function viewRates(round: RoundData, player: number, t: number): { yaw: number; pitch: number } {
  const v = round.tracks[player]?.view;
  if (!v?.t.length) return { yaw: 0, pitch: 0 };
  const dt = 0.08;
  const q0 = sampleQuat(v.t, v.q, t - dt) ?? [0, 0, 0, 1];
  const q1 = sampleQuat(v.t, v.q, t) ?? [0, 0, 0, 1];
  const a = yawPitchFromQuat(q0);
  const b = yawPitchFromQuat(q1);
  return { yaw: angleDelta(a.yaw, b.yaw) / dt, pitch: (b.pitch - a.pitch) / dt };
}

/** Foot targets: the snapshot's (unit 22) or sampled from the round's IK track (unit 03). */
export function feetAt(round: RoundData, p: PlayerSnapshot, t: number): { l: Vec3; r: Vec3 } | null {
  if (p.ik) {
    // unit 120: by index, not by spread (an iterator per call outside optimised code)
    const a = p.ik.lFoot;
    const b = p.ik.rFoot;
    return { l: [a[0], a[1], a[2]], r: [b[0], b[1], b[2]] };
  }
  const ik = round.tracks[p.index]?.ik;
  if (!ik?.t.length || ik.lFoot.length < 3) return null;
  const l: Vec3 = [0, 0, 0];
  const r: Vec3 = [0, 0, 0];
  sampleVec3(ik.t, ik.lFoot, t, l, GAP_HALF);
  sampleVec3(ik.t, ik.rFoot, t, r, GAP_HALF);
  return { l, r };
}

const GAP_HALF = { maxGap: 0.5 } as const;

/** Body-frame direction the victim falls toward: away from the killer (0 = backward). */
export function fallDirection(round: RoundData, tl: RoundTimeline, victim: number, bodyYaw: number): number {
  const k = tl.deathBy.get(victim);
  const side = victim % 2 === 0 ? 1 : -1;
  if (!k || k.killer === undefined || k.killer === victim) return 0.35 * side;
  const kt = round.tracks[k.killer];
  const vt = round.tracks[victim];
  if (!kt?.t.length || !vt?.t.length) return 0.35 * side;
  const kp: Vec3 = [0, 0, 0];
  const vp: Vec3 = [0, 0, 0];
  sampleVec3(kt.t, kt.pos, k.t, kp);
  sampleVec3(vt.t, vt.pos, k.t, vp);
  const local = unrotateYaw([kp[0] - vp[0], kp[1] - vp[1], 0], bodyYaw);
  if (Math.hypot(local[0], local[1]) < 1e-3) return 0;
  // fall toward −(killer direction); toward = (sin φ, −cos φ)
  return Math.atan2(-local[0], local[1]);
}

/** Body-frame direction of an attacker at time t (0 = in front, +π/2 = to the right). */
export function attackerDirection(
  round: RoundData,
  attacker: number,
  victim: number,
  t: number,
  bodyYaw: number,
): number {
  const at = round.tracks[attacker];
  const vt = round.tracks[victim];
  if (!at?.t.length || !vt?.t.length) return 0;
  const ap: Vec3 = [0, 0, 0];
  const vp: Vec3 = [0, 0, 0];
  sampleVec3(at.t, at.pos, t, ap);
  sampleVec3(vt.t, vt.pos, t, vp);
  const local = unrotateYaw([ap[0] - vp[0], ap[1] - vp[1], 0], bodyYaw);
  if (Math.hypot(local[0], local[1]) < 1e-3) return 0;
  return Math.atan2(local[0], local[1]);
}

export interface DriveOptions {
  /** Replay dt since the previous frame (s). */
  dt: number;
  /** Jump smoothed state to its targets (seek / first frame / paused). */
  snap: boolean;
  weapons: Map<string, WeaponTrack>;
}

/** What `stepDrive` read on the way: the body yaw, stance and planar locomotion of the frame. */
export interface DriveStep {
  bodyYaw: number;
  stance: 0 | 1 | 2;
  speed: number;
  /** Body-frame unit direction of travel ([0, 1] when standing still). */
  moveDir: [number, number];
}

/**
 * The state carried between frames advanced to t: the step's dt, the gait phase and the stance / lean
 * smoothing (`drivePlayer`'s first half, which calls it). Unit 103: a player whose pose is skipped this frame
 * (off screen, or between its animation-rate frames) runs only this, so the state is where the full drive
 * would have left it when the player is posed again.
 */
export function stepDrive(
  round: RoundData,
  p: PlayerSnapshot,
  t: number,
  st: DriveState,
  o: Pick<DriveOptions, 'dt' | 'snap'>,
): DriveStep {
  const snap = o.snap || !st.init;
  const dt = snap ? 0 : clamp(o.dt, 0, 0.25);
  st.dt = dt;
  st.init = true;
  // unit 127: on the rope the body quaternion is tilted; its twist about Z is the facing (`rappel` switch)
  const bodyYaw = bodyYawOf(p.bodyQ);
  const stance = stanceIndex(p.stance);

  // locomotion
  const v = velocityAt(round, p.index, t);
  const speed = v ? hypot2(v[0], v[1]) : Math.max(0, p.speed || 0);
  const local = v ? unrotateYaw([v[0], v[1], 0], bodyYaw) : ([0, 1, 0] as Vec3);
  const ll = hypot2(local[0], local[1]);
  const moveDir: [number, number] = ll > 0.05 ? [local[0] / ll, local[1] / ll] : [0, 1];
  if (p.alive) st.gait += (2 * Math.PI * speed * dt) / gaitCycleLength(stance, speed);
  if (st.gait > 1e4) st.gait %= 2 * Math.PI;

  // stance / lean smoothing (~0.25 s)
  st.crouch = approach(st.crouch, stance >= 1 ? 1 : 0, dt, 9, snap);
  st.prone = approach(st.prone, stance === 2 ? 1 : 0, dt, 7, snap);
  st.lean = approach(st.lean, leanSide(p.lean), dt, 10, snap);
  return { bodyYaw, stance, speed, moveDir };
}

export function drivePlayer(
  round: RoundData,
  tl: RoundTimeline,
  p: PlayerSnapshot,
  t: number,
  st: DriveState,
  o: DriveOptions,
): DriveResult {
  const i = p.index;
  const pt = tl.players[i];
  const { bodyYaw, speed, moveDir } = stepDrive(round, p, t, st, o);
  const view = yawPitchFromQuat(p.viewQ);

  // DBNO in / revive out blends from event times
  let dbno = 0;
  if (p.alive && p.dbno) dbno = smoothstep(0, 0.45, pt ? (dbnoSince(pt, t) ?? 1) : 1);
  else if (p.alive && pt) {
    const rs = reviveSince(pt, t);
    if (rs !== undefined && rs < 0.6) dbno = 1 - smoothstep(0, 0.6, rs);
  } else if (!p.alive && pt) {
    // finished off while down: the corpse goes limp where it lay instead of standing up to fall
    const deathT = tl.deathBy.get(i)?.t ?? t - (p.deadFor ?? 10);
    if (dbnoSince(pt, deathT + 1e-3) !== undefined) dbno = 1;
  }

  // weapon in hand
  const held = heldEntityAt(round, tl, i, t) ?? p.weapon?.entityId;
  const own = round.weapons.some((w) => w.ownerPlayerIndex === i);
  const wt = held ? o.weapons.get(held) : undefined;
  const kind: WeaponKind = !held && !own ? 'rifle' : weaponKindOf(wt, own && held !== undefined);
  const rl = pt ? reloadAt(pt.reloads, t) : null;
  const weapon: WeaponState = {
    kind: dbno > 0.5 ? 'none' : kind,
    ads: adsAt(round, i, t, p.zoom),
    recoil: pt ? recoilAt(pt.shots, t) : 0,
    reload: rl ? rl.u : -1,
    lower: Math.max(pt ? switchLower(pt.switches, t) : 0, p.viewing ? 1 : 0),
    melee: pt && p.alive && dbno < 0.5 ? meleeAt(pt.melees, t) : -1,
  };
  const hit = pt && p.alive ? flinchAt(pt.meleeHits, t) : null;

  const input: RigInput = {
    crouch: st.crouch,
    prone: st.prone,
    dbno,
    deadFor: p.alive ? undefined : (p.deadFor ?? 10),
    fallDir: p.alive ? 0 : fallDirection(round, tl, i, bodyYaw),
    side: i % 2 === 0 ? 1 : -1,
    aimYaw: angleDelta(bodyYaw, view.yaw),
    aimPitch: view.pitch,
    lean: st.lean,
    speed,
    moveDir,
    gait: st.gait,
    feet: feetAt(round, p, t),
    weapon,
    flinch: hit
      ? { amount: hit.amount, dir: attackerDirection(round, hit.hit.from, i, hit.hit.t, bodyYaw) }
      : null,
  };

  // viewmodel: bob from the gait, sway lagging behind view turns, lean cant
  const moving = smoothstep(0.25, 0.9, speed);
  const rates = viewRates(round, i, t);
  const motion: ViewmodelMotion = {
    bobX: 0.011 * Math.sin(st.gait) * moving,
    bobZ: -0.008 * Math.abs(Math.sin(st.gait)) * moving,
    swayYaw: clamp(-0.025 * rates.yaw, -0.1, 0.1),
    swayPitch: clamp(-0.02 * rates.pitch, -0.08, 0.08),
    roll: 0.1 * st.lean,
  };

  return {
    input,
    yaw: bodyYaw,
    pos: [p.pos[0], p.pos[1], p.pos[2]],
    weapon: { kind: weapon.kind, slot: wt?.slot, itemUid: wt?.itemUid, entityId: held },
    motion,
  };
}
