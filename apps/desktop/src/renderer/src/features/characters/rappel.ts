/**
 * Third-person rappel poses from the game's clips (unit 127; docs/units/127-rappel.md).
 *
 * The animation library's rappel section holds the rappel machine's navigation clips (seated and Aussie:
 * idle, up / down slow and fast, left, right, fast descent), authored in the pawn frame on the rope, which
 * the replay's body quaternion carries (./rappelState.ts). The pose is the clips' blend by the replay's
 * velocity along the wall, rotated from the pawn frame into the character's root frame (`qz(yaw)⁻¹ · bodyQ`),
 * so the body hangs, climbs, descends and turns over exactly as the replay's frame does. The cycle phases are
 * the distance travelled along the wall over the clip's stride (a pure function of replay time); the idle and
 * fast-descent clips loop on replay time. The held weapon rides the clips' own 3P socket.
 */
import type { AnimClipData, AnimRappelRole, AnimRappelStance, Quat, Vec3 } from '@r6/shared';
import {
  type AnimLibraryStore,
  bindingOf,
  type ClipSkeleton,
  type ClipWorldPose,
  clipCanonDeltas,
  clipSkeleton,
  sampleRotInto,
} from './anim';
import { type ClipSampleRef, locoSocket, sampleBlend, sizeRatio } from './animLoco';
import {
  type Delta,
  deltaApply,
  deltaRotateAbout,
  QI,
  qBetween,
  qconj,
  qmul,
  qrot,
  qslerp,
  qz,
} from './math3';
import type { RappelAt } from './rappelState';
import type { RigPose } from './rig';
import { B, CANON, CANON_PARENT, type RigSkeleton } from './skeleton';

/**
 * Nominal speed (m/s along the wall, reference rig) per cycle: one clip loop covers speed × duration. The
 * clips are authored in place, so these are judgment values from the replay's own speeds (corpus: climbing
 * peaks at 2.5–3 m/s with a shoulder at 1.5–2 m/s, sideways 1–3 m/s).
 */
const STRIDE_SPEED: Partial<Record<AnimRappelRole, number>> = {
  upSlow: 1.5,
  upFast: 2.7,
  downSlow: 1.5,
  downFast: 2.7,
  left: 2.3,
  right: 2.3,
};
/** Below this speed along the wall the base pose plays (m/s, faded in over the next 0.35). */
const IDLE_SPEED = 0.15;
/** Slow → fast cycle blend (m/s). */
const SLOW = 1.2;
const FAST = 2.2;
/** Downward speed of the fast descent (m/s): the game's `PawnRappel_FastDescent` drop. */
const DESCENT_FROM = 3.5;
const DESCENT_FULL = 5;

const smooth = (e0: number, e1: number, x: number): number => {
  const u = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return u * u * (3 - 2 * u);
};

/** Role weights of one stance for a velocity along the wall (`up` world-vertical, `side` along +X). */
export function rappelRoles(up: number, side: number): [AnimRappelRole, number][] {
  const speed = Math.hypot(up, side);
  const moving = smooth(IDLE_SPEED, IDLE_SPEED + 0.35, speed);
  const out: [AnimRappelRole, number][] = [];
  if (moving < 1) out.push(['idle', 1 - moving]);
  if (moving <= 0) return out;
  const vert = speed > 0 ? (up * up) / (speed * speed) : 0;
  const lat = 1 - vert;
  if (lat > 0.001) out.push([side >= 0 ? 'right' : 'left', moving * lat]);
  if (vert > 0.001) {
    const wv = moving * vert;
    const v = Math.abs(up);
    const fast = smooth(SLOW, FAST, v);
    if (up >= 0) {
      out.push(['upSlow', wv * (1 - fast)], ['upFast', wv * fast]);
    } else {
      const descent = smooth(DESCENT_FROM, DESCENT_FULL, v);
      out.push(
        ['downSlow', wv * (1 - fast) * (1 - descent)],
        ['downFast', wv * fast * (1 - descent)],
        ['fastDescent', wv * descent],
      );
    }
  }
  return out.filter(([, w]) => w > 0.001);
}

/** A role's clip, falling back to the stance's other speed of the same direction (Aussie: one per way). */
function roleClip(lib: Partial<Record<AnimRappelRole, number>>, role: AnimRappelRole): number | undefined {
  const own = lib[role];
  if (own !== undefined) return own;
  if (role === 'upSlow') return lib.upFast;
  if (role === 'upFast') return lib.upSlow;
  if (role === 'downSlow') return lib.downFast;
  if (role === 'downFast') return lib.downSlow;
  if (role === 'fastDescent') return lib.downFast ?? lib.downSlow;
  return undefined;
}

const frac = (x: number) => x - Math.floor(x);

/** Clip time of a role: cycles by the distance along their axis, idle / fast descent on replay time. */
export function rappelClipTime(
  role: AnimRappelRole,
  duration: number,
  along: { up: number; side: number },
  ratio: number,
  time: number,
): number {
  const sp = STRIDE_SPEED[role];
  if (sp === undefined || duration <= 0)
    return duration > 0 ? time - Math.floor(time / duration) * duration : 0;
  const stride = sp * duration * ratio;
  const d =
    role === 'upSlow' || role === 'upFast'
      ? along.up
      : role === 'downSlow' || role === 'downFast'
        ? -along.up
        : role === 'right'
          ? along.side
          : -along.side;
  return frac(d / stride) * duration;
}

/** What `rappelPose` reads besides the rope state: the root, its velocity and the replay time. */
export interface RappelPoseIn {
  r: RappelAt;
  /** Root position (world) and velocity (world, m/s). */
  pos: Readonly<Vec3>;
  vel: Readonly<Vec3>;
  time: number;
  /** Carry the clips' weapon socket (a weapon is in the hands). */
  weapon: boolean;
  /** The view's forward (world): the upper body turns the weapon towards it (`aimOnRope`). */
  aim?: Readonly<Vec3>;
}

/** Spine bones that turn the weapon towards the view, and the cumulative share each reaches. */
const AIM_CHAIN = [B.Spine, B.Spine1, B.Spine2];
const AIM_SHARE = [0.3, 0.65, 1];
/** The most the upper body turns from the clip's hold (rad, ≈ 70°). */
export const AIM_MAX = 1.22;

/** Canonical subtree (the bone and its canonical descendants) of each aim-chain bone. */
const AIM_SUBTREE: number[][] = AIM_CHAIN.map((root) => {
  const out: number[] = [];
  for (let i = 0; i < CANON.length; i++)
    for (let j = i; j >= 0; j = CANON_PARENT[j])
      if (j === root) {
        out.push(i);
        break;
      }
  return out;
});

const rotAbout = (q: Readonly<Quat>, R: Readonly<Quat>, p: Readonly<Vec3>, f: Readonly<Vec3>) => {
  const d = qrot(R, [p[0] - f[0], p[1] - f[1], p[2] - f[2]]);
  return { q: qmul(R, q), p: [d[0] + f[0], d[1] + f[1], d[2] + f[2]] as Vec3 };
};

/**
 * The clips hold the weapon where the rappel machine's base pose has it; the game turns the upper body with
 * the aim. Here the spine (Spine → Spine2, cumulative 30 / 65 / 100 %) turns the held weapon's barrel towards
 * `view` (root frame), at most `AIM_MAX`. In place on the deltas; returns the turned weapon.
 */
export function aimOnRope(
  D: Delta[],
  weapon: { q: Quat; p: Vec3 },
  view: Readonly<Vec3>,
): { q: Quat; p: Vec3 } {
  const barrel = qrot(weapon.q, [0, 1, 0]);
  let R = qBetween(barrel, view);
  const angle = 2 * Math.acos(Math.min(1, Math.abs(R[3])));
  if (angle > AIM_MAX) R = qslerp(QI, R, AIM_MAX / angle);
  let w = weapon;
  let prev: Quat = [0, 0, 0, 1];
  for (let k = 0; k < AIM_CHAIN.length; k++) {
    const Q = qslerp(QI, R, AIM_SHARE[k]);
    const inc = qmul(Q, qconj(prev));
    prev = Q;
    const pivot = D[AIM_CHAIN[k]].p;
    const f: Vec3 = [pivot[0], pivot[1], pivot[2]];
    for (const c of AIM_SUBTREE[k]) D[c] = deltaRotateAbout(D[c], inc, f);
    w = rotAbout(w.q, inc, w.p, f);
  }
  return w;
}

const sampleScratch: ClipSampleRef[] = [];

/**
 * The pawn bone `b_22E53C03` (Root → pawn → Hips on the game's full skeleton). The rappel clips turn it
 * (seated idle: ≈ 80° about +X) and pose the Hips under it; the characters' skinned skeletons start at the
 * Hips, so its rotation is applied here (`pawnTurn`), else the body hangs turned over (head down, legs in
 * the wall).
 */
export const PAWN_BONE = 0x22e53c03;
const pawnTrack = new WeakMap<AnimClipData, number>();
const pawnTmp = new Float64Array(4);

/**
 * Re-attach canonical bones that the skinned skeleton lists without a parent (Nomad's lower legs and feet in
 * the forge output): `sampleBlend` leaves their clip-local transform as if it were the root frame, which
 * upright stays near the feet but on the rope leaves the feet at the root, up the wall. Each takes its
 * canonical parent's world transform times its local one (the clips' where a clip moves it, else the bind
 * relative to that parent). Canonical order is parents first.
 */
export function adoptOrphans(cs: ClipSkeleton, samples: readonly ClipSampleRef[], w: ClipWorldPose): number {
  let n = 0;
  for (let c = 1; c < CANON.length; c++) {
    const i = cs.canonBone[c];
    if (i < 0 || cs.parent[i] >= 0) continue;
    const pc = CANON_PARENT[c];
    const j = pc >= 0 ? cs.canonBone[pc] : -1;
    if (j < 0 || j === i) continue;
    let rot = false;
    let pos = false;
    for (const s of samples) {
      const b = bindingOf(cs, s.data);
      rot ||= b.rot[i] >= 0;
      pos ||= b.pos[i] >= 0;
    }
    const pj: Quat = [cs.bindQ[4 * j], cs.bindQ[4 * j + 1], cs.bindQ[4 * j + 2], cs.bindQ[4 * j + 3]];
    const lq: Quat = rot
      ? [w.q[4 * i], w.q[4 * i + 1], w.q[4 * i + 2], w.q[4 * i + 3]]
      : qmul(qconj(pj), [cs.bindQ[4 * i], cs.bindQ[4 * i + 1], cs.bindQ[4 * i + 2], cs.bindQ[4 * i + 3]]);
    const lp: Vec3 = pos
      ? [w.p[3 * i], w.p[3 * i + 1], w.p[3 * i + 2]]
      : qrot(qconj(pj), [
          cs.bindP[3 * i] - cs.bindP[3 * j],
          cs.bindP[3 * i + 1] - cs.bindP[3 * j + 1],
          cs.bindP[3 * i + 2] - cs.bindP[3 * j + 2],
        ]);
    const wj: Quat = [w.q[4 * j], w.q[4 * j + 1], w.q[4 * j + 2], w.q[4 * j + 3]];
    const q = qmul(wj, lq);
    const d = qrot(wj, lp);
    w.q.set(q, 4 * i);
    w.p[3 * i] = w.p[3 * j] + d[0];
    w.p[3 * i + 1] = w.p[3 * j + 1] + d[1];
    w.p[3 * i + 2] = w.p[3 * j + 2] + d[2];
    n++;
  }
  return n;
}

/** Blended rotation of the pawn bone over the samples (identity when no clip turns it). */
export function pawnTurn(samples: readonly ClipSampleRef[]): Quat {
  const q: Quat = [0, 0, 0, 0];
  let w = 0;
  for (const s of samples) {
    let ti = pawnTrack.get(s.data);
    if (ti === undefined) {
      ti = s.data.tracks.findIndex((t) => t.kind === 'rot' && t.bone >>> 0 === PAWN_BONE);
      pawnTrack.set(s.data, ti);
    }
    if (ti < 0) {
      pawnTmp[0] = 0;
      pawnTmp[1] = 0;
      pawnTmp[2] = 0;
      pawnTmp[3] = 1;
    } else sampleRotInto(pawnTmp, 0, s.data.tracks[ti], s.t);
    const sg = q[0] * pawnTmp[0] + q[1] * pawnTmp[1] + q[2] * pawnTmp[2] + q[3] * pawnTmp[3] < 0 ? -s.w : s.w;
    for (let c = 0; c < 4; c++) q[c] += sg * pawnTmp[c];
    w += s.w;
  }
  const l = Math.hypot(q[0], q[1], q[2], q[3]);
  if (w <= 0 || l < 1e-9) return [0, 0, 0, 1];
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

/**
 * The hanging pose in the character's root frame (feet position, root yaw `r.yaw`), or null without rappel
 * clips for the skeleton (the caller hangs an upright stand-in instead, `standInOffset`).
 */
export function rappelPose(sk: RigSkeleton, store: AnimLibraryStore, inp: RappelPoseIn): RigPose | null {
  const lib = store.lib;
  const rl = lib?.rappel;
  const cs = clipSkeleton(sk);
  if (!lib || !rl || !cs) return null;
  const ratio = sizeRatio(sk, lib);
  const { r } = inp;
  // velocity along the wall: world-vertical, and along the pawn's +X (its right)
  const right = qrot(r.q, [1, 0, 0]);
  const up = inp.vel[2];
  const side = inp.vel[0] * right[0] + inp.vel[1] * right[1] + inp.vel[2] * right[2];
  const along = {
    up: inp.pos[2],
    side: inp.pos[0] * right[0] + inp.pos[1] * right[1] + inp.pos[2] * right[2],
  };
  const roles = rappelRoles(up, side);
  const samples = sampleScratch;
  samples.length = 0;
  const stances: [AnimRappelStance, number][] = [
    ['seated', 1 - r.aussie],
    ['aussie', r.aussie],
  ];
  for (const [stance, ws] of stances) {
    if (ws < 0.01) continue;
    for (const [role, w] of roles) {
      const ci = roleClip(rl[stance], role);
      const data: AnimClipData | undefined = ci !== undefined ? store.clip(ci) : undefined;
      if (!data || data.duration <= 0) continue;
      samples.push({
        data,
        t: rappelClipTime(role, data.duration, along, ratio, inp.time),
        w: w * ws,
        lift: 0,
      });
    }
  }
  if (!samples.length) return null;
  const world = sampleBlend(cs, samples, ratio);
  adoptOrphans(cs, samples, world);
  const D = clipCanonDeltas(sk, cs, world);
  const socket = inp.weapon ? locoSocket(cs, samples, world) : null;
  // pawn bone → pawn frame (skeletons without it), pawn frame → root frame
  const P = cs.hashIndex.has(PAWN_BONE) ? QI : pawnTurn(samples);
  const R: Quat = qmul(qmul(qconj(qz(r.yaw)), r.q), P);
  const O: Vec3 = [0, 0, 0];
  for (let c = 0; c < D.length; c++) D[c] = deltaRotateAbout(D[c], R, O);
  const C = sk.canon;
  let weapon = socket ? { q: qmul(R, socket.q), p: qrot(R, socket.p) } : null;
  if (weapon && inp.aim) weapon = aimOnRope(D, weapon, qrot(qz(-r.yaw), inp.aim));
  return {
    deltas: D,
    weapon,
    eye: deltaApply(D[B.Head], sk.eye),
    headTop: deltaApply(D[B.HeadTop_End], C[B.HeadTop_End]),
    chest: deltaApply(D[B.Spine2], C[B.Spine2]),
  };
}

/** Counters for the e2e hook (`characters.rappel`): players posed on the rope this frame, with clips. */
export const rappelStats = { posed: 0, clips: 0, standIn: 0, ropes: 0 };
