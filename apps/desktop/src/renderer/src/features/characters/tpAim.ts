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
 *
 * Unit 68:
 *  - Mirror: the left side's weight is damped, not tied to the lean: target 1 while the eased lean is
 *    below 0, followed with the time constant `PawnWeapon_MirrorDampTime` (0.15 s, the variable's default
 *    in 0x404D72D69C's table; the first-order law is a judgement). Seek-exact (`mirrorAt`).
 *  - Holster / draw (tpSwitch.ts): the holster / draw machine's clips over the aim on weapon switches.
 *  - Shield: the aim tree's one-handed sweep (the set's substitute) replaces the master sweep; no lean
 *    sweep and no mirror (the tree has one one-handed node, the master and lean sweeps two each).
 */
import type { AnimMirrorTable, Quat, RoundData, TpWeaponRole, Vec3 } from '@r6/shared';
import { quatMultiply, quatRotate } from '@r6/shared';
import { buildEaseKeys, type EaseKeys, evalEaseKeys } from '../camera/curves';
import { leanKeys } from '../camera/sampler';
import {
  type ClipSkeleton,
  canonChain,
  clipCanonDeltas,
  clipSkeleton,
  clipSocketLocal,
  sampleClipWorld,
  socketWorld,
  worldScratch,
} from './anim';
import { applyFlinch } from './animLoco';
import type { FpClip } from './fpanim';
import {
  clamp,
  type Delta,
  deltaApply,
  deltaBlend,
  hypot3,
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
  /** Unit 68: frames with a holster / draw clip, with the one-handed (shield) sweep. */
  holster: number;
  draw: number;
  shield: number;
  /** [view pitch, weapon pitch] (deg), the last samples per category. */
  pitch: Record<TpAimCategory, [number, number][]>;
  /** Unit 68: [view pitch, weapon pitch] (deg) of aimed frames (stand / crouch / prone) per weapon. */
  byWeapon: Record<string, [number, number][]>;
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
  /** Unit 68: the holster / draw layer (switch time, top clip, its progress and weight) and the shield. */
  sw: TpAimResult['sw'];
  shield: boolean;
}

const PITCH_SAMPLES = 400;
/** Unit 120: `tpAimStats.last` keys of the replay's player indices (not a new string per frame). */
const PLAYER_KEYS = Array.from({ length: 16 }, (_, i) => String(i));

const emptyPitch = (): TpAimStats['pitch'] => ({ stand: [], crouch: [], prone: [], sprint: [], lowered: [] });

export const tpAimStats: TpAimStats = {
  frames: 0,
  ms: 0,
  lean: 0,
  mirrored: 0,
  prone: 0,
  ads: 0,
  carry: 0,
  holster: 0,
  draw: 0,
  shield: 0,
  pitch: emptyPitch(),
  byWeapon: {},
  last: {},
};

/** `characters.tpAim(on?)`: set the switch; returns and resets the counters. */
export function tpAimHook(on?: boolean): TpAimStats & { on: boolean } {
  if (typeof on === 'boolean') tpAimFlags.on = on;
  const r = { ...tpAimStats, pitch: tpAimStats.pitch, byWeapon: tpAimStats.byWeapon, on: tpAimFlags.on };
  tpAimStats.frames = 0;
  tpAimStats.ms = 0;
  tpAimStats.lean = 0;
  tpAimStats.mirrored = 0;
  tpAimStats.prone = 0;
  tpAimStats.ads = 0;
  tpAimStats.carry = 0;
  tpAimStats.holster = 0;
  tpAimStats.draw = 0;
  tpAimStats.shield = 0;
  tpAimStats.pitch = emptyPitch();
  tpAimStats.byWeapon = {};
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
  /** Unit 68: 0..1 damped mirror weight (`mirrorAt`); undefined: the lean's own share on the left. */
  mirror?: number;
  /** Unit 68: the one-handed (shield) sweep instead of the master sweep. */
  shield?: boolean;
  /** Unit 68: holster / draw clips (seconds into each), the first over the aim, each next over the last. */
  switch?: TpSwitchLayer[];
}

export interface TpSwitchLayer {
  clip: FpClip;
  /** Seconds into the clip. */
  u: number;
  w: number;
  role: 'holster' | 'draw';
  /** The switch event time. */
  at: number;
}

// ── replay lean, eased like the camera ──

const leanCache = new WeakMap<RoundData, Map<number, EaseKeys | null>>();

/**
 * Lean of a player at replay time t (−1 left … +1 right): the camera's lean keys (states shorter than
 * `leanMinHold` dropped, `leanDur` smoothstep), so the body leans with the view. Seek-exact.
 */
export function leanAt(round: RoundData, player: number, t: number): number {
  const k = leanEase(round, player);
  return k ? clamp(evalEaseKeys(k, t), -1, 1) : 0;
}

function leanEase(round: RoundData, player: number): EaseKeys | null {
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
  return k;
}

// ── unit 68: damped mirror ──

/** `PawnWeapon_MirrorDampTime`'s default in the 3P aim machine 0x404D72D69C's variable table (s). */
export const MIRROR_DAMP = 0.15;

/**
 * Mirror weight below which the mirror is skipped (and not counted): the damped weight decays toward 0 and
 * never reaches it, so this is where it stops costing (judgement: 0.1 % of the reflected pose).
 */
export const MIRROR_MIN = 0.001;

/** Steps of the mirror target (1 while the eased lean is below 0) and the damped weight at each step. */
export interface MirrorSteps {
  t: Float64Array;
  target: Uint8Array;
  /** Damped weight when the step starts. */
  m: Float64Array;
  initial: number;
}

/** Inverse of smoothstep x²(3 − 2x) on [0, 1]. */
const invSmooth = (y: number) => 0.5 - Math.sin(Math.asin(clamp(1 - 2 * y, -1, 1)) / 3);

/** The mirror steps of a lean ease: where the eased lean crosses 0 (exported for the tests). */
export function mirrorSteps(k: EaseKeys, tau = MIRROR_DAMP): MirrorSteps {
  const st: number[] = [];
  const tg: number[] = [];
  const initial = k.initial < 0 ? 1 : 0;
  let cur = initial;
  const n = k.t.length;
  for (let i = 0; i < n; i++) {
    const s = k.start[i];
    const g = k.target[i];
    const end = i + 1 < n ? k.t[i + 1] : Number.POSITIVE_INFINITY;
    let u: number | undefined;
    if (s < 0 && g >= 0) u = invSmooth(-s / (g - s));
    else if (s >= 0 && g < 0) u = invSmooth(s / (s - g));
    if (u === undefined) continue;
    const d = k.dur[i];
    const tc = k.t[i] + (d > 0 ? u * d : 0);
    const next = g < 0 ? 1 : 0;
    if (tc < end && next !== cur) {
      st.push(tc);
      tg.push(next);
      cur = next;
    }
  }
  const m = new Float64Array(st.length);
  let w = initial;
  for (let i = 0; i < st.length; i++) {
    if (i > 0) w = tg[i - 1] + (w - tg[i - 1]) * Math.exp(-(st[i] - st[i - 1]) / tau);
    m[i] = w;
  }
  return { t: Float64Array.from(st), target: Uint8Array.from(tg), m, initial };
}

/** The damped mirror weight at t (first-order follow of the steps; seek-exact). */
export function evalMirror(s: MirrorSteps, t: number, tau = MIRROR_DAMP): number {
  let lo = 0;
  let hi = s.t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (s.t[mid] <= t) lo = mid + 1;
    else hi = mid;
  }
  const i = lo - 1;
  if (i < 0) return s.initial;
  const g = s.target[i];
  return g + (s.m[i] - g) * Math.exp(-(t - s.t[i]) / tau);
}

const mirrorStepCache = new WeakMap<RoundData, Map<number, MirrorSteps | null>>();

/** Unit 68: the damped left-side (mirror) weight of a player at t (0..1). Seek-exact. */
export function mirrorAt(round: RoundData, player: number, t: number): number {
  let m = mirrorStepCache.get(round);
  if (!m) {
    m = new Map();
    mirrorStepCache.set(round, m);
  }
  let s = m.get(player);
  if (s === undefined) {
    const k = leanEase(round, player);
    s = k ? mirrorSteps(k) : null;
    m.set(player, s);
  }
  return s ? clamp(evalMirror(s, t), 0, 1) : 0;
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
/** Unit 120: the ADS offset's socket samples (read within `tpAimLayer`). */
const adsQ0 = new Float64Array(4);
const adsP0 = new Float64Array(3);
const adsQ1 = new Float64Array(4);
const adsP1 = new Float64Array(3);

function sample(sk: RigSkeleton, cs: ClipSkeleton, c: FpClip, t: number): Sample {
  // unit 120: only the canonical bones and their ancestors (all this reads, Spine2 included), into a reused pose:
  // the deltas and the socket are copied out of it before the next sample
  const world = sampleClipWorld(cs, c.data, t, worldScratch(cs), canonChain(cs));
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

/** Unit 120: `layUpper`'s scratch (`deltaBlend` copies what it keeps, never its inputs). */
const luDelta: Delta = { q: [0, 0, 0, 1], p: [0, 0, 0], b: [0, 0, 0] };
const luSub: Vec3 = [0, 0, 0];
const luRot: Vec3 = [0, 0, 0];

/**
 * D[c] = blend(base[c], the sample's bone turned by R and re-rooted from its Spine onto `to`, w) for the upper
 * body: what `deltaBlend(base[c], { q: qmul(R, d.q), p: vadd(qrot(R, vsub(d.p, from)), to), b: d.b }, w)` gives,
 * the same operations in the same order, without the intermediate arrays and objects per bone.
 */
export function layUpper(
  D: Delta[],
  base: readonly Delta[],
  s: Sample,
  R: Readonly<Quat>,
  to: Readonly<Vec3>,
  w: number,
) {
  const from = s.C[B.Spine].p;
  const t = luDelta;
  for (const c of UPPER) {
    const d = s.C[c];
    quatMultiply(R, d.q, t.q);
    luSub[0] = d.p[0] - from[0];
    luSub[1] = d.p[1] - from[1];
    luSub[2] = d.p[2] - from[2];
    quatRotate(R, luSub, luRot);
    t.p[0] = luRot[0] + to[0];
    t.p[1] = luRot[1] + to[1];
    t.p[2] = luRot[2] + to[2];
    t.b = d.b;
    D[c] = deltaBlend(base[c], t, w);
  }
}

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
  /** Unit 68: the holster / draw layer applied (switch time, top clip, its progress, weight). */
  sw: { at: number; role: 'holster' | 'draw'; u: number; w: number } | null;
  /** Unit 68: the one-handed (shield) sweep played. */
  shield: boolean;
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
  const shield = !!a.shield && !!clips.oneHand;
  const ready = shield ? clips.oneHand : clips.ready;
  if (!cs || !ready) return null;
  const proneW = clips.readyProne ? smoothstep(0.3, 0.7, a.prone) : 0;
  const aim = clamp(a.aim, 0, 1) * (clips.readyProne ? 1 : 1 - smoothstep(0.3, 0.7, a.prone));
  const lean = shield ? 0 : clamp(a.lean, -1, 1) * (1 - proneW);
  const lw = Math.abs(lean);
  // standing / crouched: master (or one-handed) sweep and the right-lean sweep
  let acc: Sample | null = null;
  if (proneW < 1) {
    let s = sample(sk, cs, ready, sweepTime(a.pitch, ready.data.duration));
    if (lw > 0.001 && clips.leanRight) {
      const r = sample(sk, cs, clips.leanRight, sweepTime(a.pitch, clips.leanRight.data.duration));
      s = blend(s, r, lw);
    }
    acc = s;
  }
  if (proneW > 0 && clips.readyProne) {
    const p = sample(sk, cs, clips.readyProne, sweepTime(a.pitch, clips.readyProne.data.duration));
    acc = acc ? blend(acc, p, proneW) : p;
  }
  if (!acc) return null;
  // the left side: the whole hold mirrored by the damped weight (the trees' mirrored twins)
  const mirrored = shield ? 0 : clamp(a.mirror ?? (lean < 0 ? lw : 0), 0, 1);
  const pairs = mirrored > MIRROR_MIN ? mirrorPairs(sk, cs, mirrorTable) : null;
  const mirror = (s: Sample) => (pairs ? blend(s, mirrorSample(s, pairs), mirrored) : s);
  acc = mirror(acc);

  // re-root the clip's upper body at the posed Spine, turned by the aim yaw
  const base = pose.deltas;
  const D = base.slice();
  const yawMax = 1.3 + (0.8 - 1.3) * proneW;
  const R = rotZ(clamp(a.aimYaw, -yawMax, yawMax));
  const to = base[B.Spine].p;
  const mover = (s: Sample) => {
    const from = s.C[B.Spine].p;
    return (p: Readonly<Vec3>): Vec3 => vadd(qrot(R, vsub(p, from)), to);
  };
  const move = mover(acc);
  layUpper(D, base, acc, R, to, aim);
  let weapon: RigPose['weapon'] = acc.socket ? { q: qmul(R, acc.sq), p: move(acc.sp) } : null;

  // ADS: the theater offset on the socket (Spine2 frame), the hands following by IK
  let adsShift = 0;
  const off = clips.adsOffset;
  if (weapon && off && a.ads > 0.001 && aim > 0.001) {
    const q0 = adsQ0;
    const p0 = adsP0;
    const q1 = adsQ1;
    const p1 = adsP1;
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
      adsShift = hypot3(shift[0], shift[1], shift[2]);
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

  // unit 68: holster / draw on top, by its own weight (also over the sprint carry): the first layer's
  // weight over the aimed / carried pose, each next layer over the last
  let sw: TpAimResult['sw'] = null;
  const layers = a.switch?.filter((l) => l.w > 0.001) ?? [];
  if (layers.length) {
    const at = (l: TpSwitchLayer) => sample(sk, cs, l.clip, clamp(l.u, 0, l.clip.data.duration));
    let S = at(layers[0]);
    for (const l of layers.slice(1)) S = blend(S, at(l), l.w);
    S = mirror(S);
    const w = clamp(layers[0].w, 0, 1);
    const mv = mover(S);
    layUpper(D, D, S, R, to, w);
    if (S.socket) {
      const sq = qmul(R, S.sq);
      const sp = mv(S.sp);
      weapon = weapon ? { q: qslerp(weapon.q, sq, w), p: vlerp(weapon.p, sp, w) } : { q: sq, p: sp };
    }
    const top = layers[layers.length - 1];
    sw = { at: top.at, role: top.role, u: top.u, w };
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
    sw,
    shield,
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
  at?: { player: number; t: number; a: TpAimInput; pos: Readonly<Vec3>; yaw: number; weapon?: string },
) {
  tpAimStats.frames++;
  if (at) {
    // unit 120: the player's entry is updated in place (the hook hands out a copy and starts a new record)
    const key = PLAYER_KEYS[at.player] ?? String(at.player);
    const e = tpAimStats.last[key];
    const pitch = (viewPitch * 180) / Math.PI;
    const wp = weapon ? barrelPitch(weapon.q) : null;
    if (!e)
      tpAimStats.last[key] = {
        t: at.t,
        cat,
        pitch,
        weapon: wp,
        lean: at.a.lean,
        mirrored: r.mirrored,
        ads: at.a.ads,
        adsShift: r.adsShift,
        aim: at.a.aim,
        pos: [at.pos[0], at.pos[1], at.pos[2]],
        yaw: at.yaw,
        sw: r.sw,
        shield: r.shield,
      };
    else {
      e.t = at.t;
      e.cat = cat;
      e.pitch = pitch;
      e.weapon = wp;
      e.lean = at.a.lean;
      e.mirrored = r.mirrored;
      e.ads = at.a.ads;
      e.adsShift = r.adsShift;
      e.aim = at.a.aim;
      e.pos[0] = at.pos[0];
      e.pos[1] = at.pos[1];
      e.pos[2] = at.pos[2];
      e.yaw = at.yaw;
      e.sw = r.sw;
      e.shield = r.shield;
    }
  }
  if (at && Math.abs(at.a.lean) > 0.001) tpAimStats.lean++;
  if (r.mirrored > MIRROR_MIN) tpAimStats.mirrored++;
  if (r.adsShift > 0) tpAimStats.ads++;
  if (cat === 'prone') tpAimStats.prone++;
  if (cat === 'sprint' || cat === 'lowered') tpAimStats.carry++;
  if (r.sw?.role === 'holster') tpAimStats.holster++;
  if (r.sw?.role === 'draw') tpAimStats.draw++;
  if (r.shield) tpAimStats.shield++;
  if (!weapon) return;
  const sample: [number, number] = [(viewPitch * 180) / Math.PI, barrelPitch(weapon.q)];
  const list = tpAimStats.pitch[cat];
  list.push(sample);
  if (list.length > PITCH_SAMPLES) list.splice(0, list.length - PITCH_SAMPLES);
  // unit 68: aimed frames (no holster / draw) per weapon
  if (at?.weapon && !r.sw && (cat === 'stand' || cat === 'crouch' || cat === 'prone')) {
    const key = `${at.weapon}${r.shield ? ' +shield' : ''} ${cat}`;
    let w = tpAimStats.byWeapon[key];
    if (!w) {
      w = [];
      tpAimStats.byWeapon[key] = w;
    }
    w.push(sample);
    if (w.length > PITCH_SAMPLES) w.splice(0, w.length - PITCH_SAMPLES);
  }
}

/** The pitch category of a frame. */
export function tpAimCategory(inp: RigInput, sprint: number): TpAimCategory {
  if (inp.weapon.lower >= 0.5) return 'lowered';
  if (inp.prone >= 0.5) return 'prone';
  if (sprint >= 0.5) return 'sprint';
  return inp.crouch >= 0.5 ? 'crouch' : 'stand';
}
