/**
 * Locomotion from the game's clips (unit 49). The animation library's locomotion cycles (stand idle /
 * walk / run / sprint, crouch idle / 8-direction walk, prone idle / crawl; picked from the game's
 * locomotion graph by measured foot slide, see packages/forge/src/animation/locomotion.ts) are blended by
 * the replay's speed, move direction and stance, then the replay drives what the clips can't know:
 *
 *   - phase: the replay's foot IK targets are the game's own foot positions, so the cycle phase is read
 *     from them (left-foot-lead / right-foot-lead extremes along the travel direction), which keeps the
 *     pose a pure function of replay time; without foot data the phase integrates travelled distance
 *   - aim / lean / flinch: yaw, pitch and roll distributed over the spine chain (as the procedural rig),
 *     arms and weapon by IK in the aim frame (rig.ts `holdWeapon`)
 *   - feet: two-bone IK onto the replay foot targets on top of the clip legs (knee direction and foot
 *     orientation from the clip), Hips lowered when a target is out of reach
 *   - per-operator size: clip root height and speeds scale by bind Hips height / the reference skeleton's
 *
 * Death plays the game's DefaultDeath clip (0.67 s stagger) from the kill time, then the procedural fall
 * (rig.ts `fallPose`) takes over from the clip's last pose, as the game hands over to its ragdoll.
 * Everything else (DBNO, lying deaths, tier 1, skeletons without clip binding) stays procedural.
 */
import type { AnimClipData, AnimLibrary, AnimLocoClip, AnimLocoSet, Quat, RoundData, Vec3 } from '@r6/shared';
import { sampleQuat, sampleVec3, yawPitchFromQuat } from '@r6/shared';
import { wasmHooks, wasmKernelFlags } from '../engine/wasm/flags';
import {
  type AnimLibraryStore,
  type Binding,
  bindingOf,
  type ClipSkeleton,
  type ClipWorldPose,
  canonChain,
  clipCanonDeltas,
  clipSkeleton,
  clipSocketLocal,
  qmulInto,
  qrotInto,
  samplePosInto,
  sampleRotInto,
  socketWorld,
} from './anim';
import { actionStats, type DeathInfo, type DownState, deathClipPose, downPose } from './animActions';
import type { DriveState } from './drive';
import {
  clamp,
  type Delta,
  deltaApply,
  deltaRotateAbout,
  hypot2,
  hypot4,
  qconj,
  qmul,
  qrot,
  qypr,
  smoothstep,
  unrotateYaw,
  vadd,
  vdist,
  vlerp,
  vsub,
} from './math3';
import { isMockRound } from './mockMelee';
import {
  blendPose,
  DEFAULT_SIGHT_HEIGHT,
  fallPose,
  gripOffsets,
  holdWeapon,
  type RigInput,
  type RigPose,
  solveDbnoPose,
  solveLeg,
  solveRig,
  validFeet,
} from './rig';
import { B, CANON, CANON_PARENT, type RigSkeleton } from './skeleton';

// ── foot phase from the replay ──

/** Foot-lead extremes of a player's IK track: time and which foot leads (0 left, 1 right). */
export interface FootMarks {
  t: Float64Array;
  half: Uint8Array;
}

const MIN_SPLIT = 0.08;
const MIN_SPEED = 0.35;
const marksCache = new WeakMap<RoundData, (FootMarks | null)[]>();

/** Lead signal (left − right foot along the body-frame travel direction) extremes of a player's IK track. */
export function footMarks(round: RoundData, player: number): FootMarks | null {
  let all = marksCache.get(round);
  if (!all) {
    all = [];
    marksCache.set(round, all);
  }
  if (all[player] !== undefined) return all[player];
  const tr = round.tracks[player];
  const ik = tr?.ik;
  let res: FootMarks | null = null;
  if (tr?.t.length && ik && ik.t.length > 4 && ik.lFoot.length >= 3 * ik.t.length) {
    const n = ik.t.length;
    const s = new Float64Array(n).fill(Number.NaN);
    const a: Vec3 = [0, 0, 0];
    const b: Vec3 = [0, 0, 0];
    const q: Quat = [0, 0, 0, 1];
    for (let k = 0; k < n; k++) {
      const t = ik.t[k];
      if (!sampleVec3(tr.t, tr.pos, t - 0.06, a, { maxGap: 0.5 })) continue;
      if (!sampleVec3(tr.t, tr.pos, t + 0.06, b, { maxGap: 0.5 })) continue;
      const vx = (b[0] - a[0]) / 0.12;
      const vy = (b[1] - a[1]) / 0.12;
      const v = Math.hypot(vx, vy);
      if (!(v > MIN_SPEED && v < 12)) continue;
      const yaw = tr.bodyT.length ? yawPitchFromQuat(sampleQuat(tr.bodyT, tr.bodyQ, t, q) ?? q).yaw : 0;
      const u = unrotateYaw([vx / v, vy / v, 0], yaw);
      s[k] = (ik.lFoot[3 * k] - ik.rFoot[3 * k]) * u[0] + (ik.lFoot[3 * k + 1] - ik.rFoot[3 * k + 1]) * u[1];
    }
    const mt: number[] = [];
    const mh: number[] = [];
    for (let k = 1; k + 1 < n; k++) {
      const p = s[k - 1];
      const c = s[k];
      const x = s[k + 1];
      if (!(Number.isFinite(p) && Number.isFinite(c) && Number.isFinite(x))) continue;
      const max = c >= p && c > x && c > MIN_SPLIT;
      const min = c <= p && c < x && c < -MIN_SPLIT;
      if (!max && !min) continue;
      const half = max ? 0 : 1;
      // parabolic refinement of the extreme time
      const den = p - 2 * c + x;
      const off = Math.abs(den) > 1e-9 ? clamp((0.5 * (p - x)) / den, -0.5, 0.5) : 0;
      const dt = off >= 0 ? ik.t[k + 1] - ik.t[k] : ik.t[k] - ik.t[k - 1];
      const t = ik.t[k] + off * dt;
      if (mh.length && mh[mh.length - 1] === half) continue; // keep alternating extremes
      mt.push(t);
      mh.push(half);
    }
    if (mt.length >= 2) res = { t: Float64Array.from(mt), half: Uint8Array.from(mh) };
  }
  all[player] = res;
  return res;
}

/** Cycle phase (0..1, 0 = left foot leading) at t from the marks, undefined between strides. */
export function footPhase(m: FootMarks | null, t: number): number | undefined {
  if (!m) return undefined;
  const T = m.t;
  let lo = 0;
  let hi = T.length - 1;
  if (t < T[0] || t >= T[hi]) return undefined;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (T[mid] <= t) lo = mid;
    else hi = mid;
  }
  const span = T[lo + 1] - T[lo];
  if (m.half[lo] === m.half[lo + 1] || span < 0.1 || span > 0.9) return undefined;
  return 0.5 * m.half[lo] + (0.5 * (t - T[lo])) / span;
}

// ── clip selection ──

interface Gait {
  /** Directional clips sorted by dir (−180, 180]. */
  clips: AnimLocoClip[];
}

interface SetGroup {
  idle?: AnimLocoClip;
  gaits: Gait[];
}

export interface LocoSample {
  clip: number;
  /** Seconds into the clip. */
  t: number;
  w: number;
  lift: number;
}

const groupCache = new WeakMap<AnimLibrary, Map<AnimLocoSet, SetGroup>>();

function groups(lib: AnimLibrary): Map<AnimLocoSet, SetGroup> {
  let g = groupCache.get(lib);
  if (g) return g;
  g = new Map();
  for (const l of lib.locomotion ?? []) {
    let s = g.get(l.set);
    if (!s) {
      s = { gaits: [] };
      g.set(l.set, s);
    }
    if (l.gait === 'idle') s.idle ??= l;
    else {
      let gait = s.gaits.find((x) => x.clips[0].gait === l.gait);
      if (!gait) {
        gait = { clips: [] };
        s.gaits.push(gait);
      }
      gait.clips.push(l);
    }
  }
  for (const s of g.values()) {
    for (const gait of s.gaits) gait.clips.sort((a, b) => a.dir - b.dir);
    const mean = (x: Gait) => x.clips.reduce((a, c) => a + c.speed, 0) / x.clips.length;
    s.gaits.sort((a, b) => mean(a) - mean(b));
  }
  groupCache.set(lib, g);
  return g;
}

const wrap = (d: number) => {
  const w = ((((d + 180) % 360) + 360) % 360) - 180;
  return w === -180 ? 180 : w;
};

/** Directional weights of a gait at heading `dir` (deg); null when the gait has no clip near it. */
export function directionWeights<T extends { dir: number }>(
  clips: readonly T[],
  dir: number,
): [T, number][] | null {
  if (!clips.length) return null;
  if (clips.length === 1) return Math.abs(wrap(dir - clips[0].dir)) <= 45 ? [[clips[0], 1]] : null;
  // the neighbours around dir on the circle
  let a = clips[clips.length - 1];
  let b = clips[0];
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const n = clips[(i + 1) % clips.length];
    const span = wrap(n.dir - c.dir) || 360;
    const off = wrap(dir - c.dir);
    if (off >= 0 && off <= (span < 0 ? span + 360 : span)) {
      a = c;
      b = n;
      break;
    }
  }
  let span = wrap(b.dir - a.dir);
  if (span <= 0) span += 360;
  if (span > 180) {
    // a gap wider than a half turn (missing directions): use the nearer clip alone
    const da = Math.abs(wrap(dir - a.dir));
    const db = Math.abs(wrap(dir - b.dir));
    return [[da <= db ? a : b, 1]];
  }
  let off = wrap(dir - a.dir);
  if (off < 0) off += 360;
  const u = clamp(off / span, 0, 1);
  return u <= 0.001
    ? [[a, 1]]
    : u >= 0.999
      ? [[b, 1]]
      : [
          [a, 1 - u],
          [b, u],
        ];
}

/**
 * Clips and weights of one set at reference speed `v` (m/s on the reference skeleton) and heading `dir`:
 * idle → gaits by speed (adjacent gaits blend linearly by their speed at this heading), each gait split
 * between its two nearest directions.
 */
export function setBlend(
  lib: AnimLibrary,
  set: AnimLocoSet,
  v: number,
  dir: number,
): { clip: AnimLocoClip; w: number }[] {
  const g = groups(lib).get(set);
  if (!g) return [];
  const steps: { clips: [AnimLocoClip, number][]; speed: number }[] = [];
  if (g.idle) steps.push({ clips: [[g.idle, 1]], speed: 0 });
  for (const gait of g.gaits) {
    const dw = directionWeights(gait.clips, dir);
    if (!dw) continue;
    steps.push({ clips: dw, speed: dw.reduce((s, [c, w]) => s + c.speed * w, 0) });
  }
  if (!steps.length) return [];
  const out: { clip: AnimLocoClip; w: number }[] = [];
  const push = (i: number, w: number) => {
    if (w > 0.001) for (const [c, cw] of steps[i].clips) out.push({ clip: c, w: w * cw });
  };
  if (v <= steps[0].speed || steps.length === 1) {
    push(0, 1);
    return out;
  }
  for (let i = 0; i + 1 < steps.length; i++) {
    const a = steps[i];
    const b = steps[i + 1];
    if (v > b.speed) continue;
    // idle → first gait: the gait takes over early (it is rate-matched by the foot phase)
    const u =
      i === 0 && a.speed === 0 ? smoothstep(0.1, 0.5 * b.speed, v) : (v - a.speed) / (b.speed - a.speed);
    push(i, 1 - u);
    push(i + 1, u);
    return out;
  }
  push(steps.length - 1, 1);
  return out;
}

// ── sampling on the operator skeleton ──

interface LocoRig {
  cs: ClipSkeleton;
  /** Bones to sample (canonical bones and their ancestors), parents first. */
  need: Int16Array;
  hips: number;
  pose: ClipWorldPose;
  lq: Float64Array;
  lt: Float64Array;
  /** Unit 120: `sampleBlend`'s scratch (one clip's local rotation / translation, the clips' bindings). */
  tmp: Float64Array;
  tp: Float64Array;
  binds: Binding[];
}

const rigCache = new WeakMap<ClipSkeleton, LocoRig>();

function locoRig(cs: ClipSkeleton): LocoRig {
  let r = rigCache.get(cs);
  if (r) return r;
  r = {
    cs,
    need: canonChain(cs),
    hips: cs.canonBone[B.Hips],
    pose: { q: new Float64Array(4 * cs.n), p: new Float64Array(3 * cs.n) },
    lq: new Float64Array(4),
    lt: new Float64Array(3),
    tmp: new Float64Array(4),
    tp: new Float64Array(3),
    binds: [],
  };
  rigCache.set(cs, r);
  return r;
}

export interface ClipSampleRef {
  data: AnimClipData;
  t: number;
  w: number;
  /** Metres added to the Hips height (reference skeleton). */
  lift: number;
  /** The locomotion entry (absent for one-shot clips). */
  loco?: AnimLocoClip;
}

/**
 * Blend clips (local rotations: weighted normalised sum; translations: weighted sum) and run FK over the
 * canonical bones. The Hips position is scaled by `ratio` (operator / reference size) and lifted.
 */
export function sampleBlend(
  cs: ClipSkeleton,
  samples: readonly ClipSampleRef[],
  ratio: number,
): ClipWorldPose {
  const r = locoRig(cs);
  // unit 122: the same blend on the Rust kernel (`engine.experiment({ wasmKernels })`, bit-exact)
  if (wasmKernelFlags.pose && wasmHooks.pose?.(cs, r.need, r.hips, samples, ratio, r.pose)) return r.pose;
  const o = r.pose;
  const q = r.lq;
  const p = r.lt;
  // unit 120: scratch (the rig's), index copies instead of `subarray` views, no per-call binding list
  const tmp = r.tmp;
  const tp = r.tp;
  const binds = r.binds;
  binds.length = samples.length;
  for (let k = 0; k < samples.length; k++) binds[k] = bindingOf(cs, samples[k].data);
  const lQ = cs.localQ;
  const lT = cs.localT;
  let wsum = 0;
  let lift = 0;
  for (let k = 0; k < samples.length; k++) {
    const s = samples[k];
    wsum += s.w;
    lift += s.w * s.lift;
  }
  if (wsum > 0) lift /= wsum;
  const need = r.need;
  for (let n = 0; n < need.length; n++) {
    const i = need[n];
    q.fill(0);
    p.fill(0);
    let wq = 0;
    let wp = 0;
    for (let k = 0; k < samples.length; k++) {
      const s = samples[k];
      const b = binds[k];
      const rt = b.rot[i];
      if (rt >= 0) sampleRotInto(tmp, 0, s.data.tracks[rt], s.t);
      else {
        tmp[0] = lQ[4 * i];
        tmp[1] = lQ[4 * i + 1];
        tmp[2] = lQ[4 * i + 2];
        tmp[3] = lQ[4 * i + 3];
      }
      const sgn = q[0] * tmp[0] + q[1] * tmp[1] + q[2] * tmp[2] + q[3] * tmp[3] < 0 ? -s.w : s.w;
      for (let c = 0; c < 4; c++) q[c] += sgn * tmp[c];
      wq += s.w;
      const pt = b.pos[i];
      if (pt >= 0) samplePosInto(tp, 0, s.data.tracks[pt], s.t);
      else {
        tp[0] = lT[3 * i];
        tp[1] = lT[3 * i + 1];
        tp[2] = lT[3 * i + 2];
      }
      for (let c = 0; c < 3; c++) p[c] += s.w * tp[c];
      wp += s.w;
    }
    if (wq <= 0) {
      q[0] = lQ[4 * i];
      q[1] = lQ[4 * i + 1];
      q[2] = lQ[4 * i + 2];
      q[3] = lQ[4 * i + 3];
      p[0] = lT[3 * i];
      p[1] = lT[3 * i + 1];
      p[2] = lT[3 * i + 2];
    } else {
      const l = hypot4(q[0], q[1], q[2], q[3]) || 1;
      for (let c = 0; c < 4; c++) q[c] /= l;
      for (let c = 0; c < 3; c++) p[c] /= wp;
    }
    const par = cs.parent[i];
    if (par < 0) {
      o.q.set(q, 4 * i);
      o.p.set(p, 3 * i);
    } else {
      qmulInto(o.q, 4 * i, o.q, 4 * par, q, 0);
      qrotInto(tp, 0, o.q, 4 * par, p[0], p[1], p[2]);
      o.p[3 * i] = o.p[3 * par] + tp[0];
      o.p[3 * i + 1] = o.p[3 * par + 1] + tp[1];
      o.p[3 * i + 2] = o.p[3 * par + 2] + tp[2];
    }
    if (i === r.hips) {
      o.p[3 * i] *= ratio;
      o.p[3 * i + 1] *= ratio;
      o.p[3 * i + 2] = (o.p[3 * i + 2] + lift) * ratio;
    }
  }
  return o;
}

/** Operator size relative to the skeleton the library was measured on. */
export function sizeRatio(sk: RigSkeleton, lib: AnimLibrary): number {
  const ref = lib.reference?.hips ?? 1.01;
  const h = sk.canon[B.Hips][2];
  return h > 0.3 && ref > 0.3 ? clamp(h / ref, 0.7, 1.4) : 1;
}

// ── composition ──

/** Canonical subtree (the bone and every canonical descendant) per canonical bone. */
const SUBTREE: number[][] = CANON.map((_, c) => {
  const out: number[] = [];
  for (let i = 0; i < CANON.length; i++) {
    for (let j = i; j >= 0; j = CANON_PARENT[j]) {
      if (j === c) {
        out.push(i);
        break;
      }
    }
  }
  return out;
});

const CHAIN = [B.Spine, B.Spine1, B.Spine2, B.Neck, B.Head];
/** Cumulative share of aim yaw / pitch / lean roll reached at each chain bone (the procedural rig's split). */
const YAW = [0.15, 0.3, 0.5, 0.7, 1];
const PITCH = [0.12, 0.25, 0.45, 0.65, 1];
const ROLL = [0.3, 0.65, 1, 0.75, 0.6];
const FLINCH = [0, 0.1, 0.3, 0.3, 0.65];
const LEAN_ANGLE = 0.3;
const LEG_BONES = new Set<number>([
  B.LeftUpLeg,
  B.LeftLeg,
  B.LeftFoot,
  B.LeftToeBase,
  B.RightUpLeg,
  B.RightLeg,
  B.RightFoot,
  B.RightToeBase,
]);
/** Hips and everything above the legs. */
const UPPER = CANON.map((_, i) => i).filter((i) => !LEG_BONES.has(i));
/** UPPER plus the thighs' pivots (a body drop moves the hip joints). */
const UPPER_HIPS = [...UPPER, B.LeftUpLeg, B.RightUpLeg];

export interface LocoContext {
  store: AnimLibraryStore;
  /** Replay time (s). */
  time: number;
  /** Cycle phase from the replay feet (undefined: integrate `st.phase`). */
  phase?: number;
  st?: DriveState;
  /** Unit 51: what the death machine sees at the player's kill (dead players). */
  death?: DeathInfo | null;
  /** Unit 51: the DBNO / revive state at `time`. */
  down?: DownState | null;
}

export interface LocoInfo {
  /** Clips sampled this frame. */
  clips: number;
  /** Phase source. */
  phase: 'feet' | 'distance';
  /** Unit 64: share of the blend weight on sprint cycles (0..1). */
  sprint?: number;
}

export interface LocoInfoAction {
  /** Unit 51: the pose came from a death-machine / DBNO / revive clip; unit 127: from the rappel clips. */
  action?: 'death' | 'down' | 'rappel';
}

function rotateSubtree(D: Delta[], root: number, R: Quat, pivot: Vec3) {
  for (const c of SUBTREE[root]) D[c] = deltaRotateAbout(D[c], R, pivot);
}

function translate(D: Delta[], bones: Iterable<number>, d: Vec3) {
  for (const c of bones) D[c] = { q: D[c].q, p: vadd(D[c].p, d), b: D[c].b };
}

/** The locomotion clip samples for a rig input (empty: no locomotion in the library). */
export function locoSamples(
  lib: AnimLibrary,
  inp: LocoInput,
  ratio: number,
  phase: number,
  time: number,
  store: AnimLibraryStore,
): ClipSampleRef[] {
  const c = clamp(inp.crouch, 0, 1);
  const pr = clamp(inp.prone, 0, 1);
  const sets: [AnimLocoSet, number][] = [
    ['stand', (1 - c) * (1 - pr)],
    ['crouch', c * (1 - pr)],
    ['prone', pr],
  ];
  const v = inp.speed / ratio;
  const dir = (Math.atan2(inp.moveDir[0], inp.moveDir[1]) * 180) / Math.PI;
  const out: ClipSampleRef[] = [];
  for (const [set, ws] of sets) {
    if (ws < 0.01) continue;
    for (const { clip, w } of setBlend(lib, set, v, dir)) {
      const data = store.clip(clip.clip);
      if (!data || data.duration <= 0) continue;
      out.push({ data, t: 0, w: w * ws, lift: clip.lift, loco: clip });
    }
  }
  setPhase(out, phase, time);
  return out;
}

/** Clip times of a blend: cycles at their lead + phase, idles looping on replay time. */
export function setPhase(samples: ClipSampleRef[], phase: number, time: number): void {
  for (const s of samples) {
    const d = s.data.duration;
    s.t =
      s.loco?.gait === 'idle'
        ? time - Math.floor(time / d) * d
        : (((((s.loco?.lead ?? 0) + phase) % 1) + 1) % 1) * d;
  }
}

/** Distance per cycle (m, reference skeleton) of a blend (for the distance-integrated phase). */
function strideOf(samples: readonly ClipSampleRef[]): number {
  let s = 0;
  let w = 0;
  for (const x of samples) {
    if (!x.loco || x.loco.gait === 'idle') continue;
    s += x.w * x.loco.speed * x.data.duration;
    w += x.w;
  }
  return w > 0 ? s / w : 0;
}

/** The rig input fields the locomotion blend and its phase read. */
export type LocoInput = Pick<RigInput, 'crouch' | 'prone' | 'speed' | 'moveDir'>;

/**
 * The locomotion blend's samples with the cycle phase advanced (`ctx.st.phase`): the replay feet, else the
 * distance integrated over the blend's stride. Null (phase untouched) without locomotion clips for the skeleton.
 */
function locoStep(
  sk: RigSkeleton,
  inp: LocoInput,
  ctx: LocoContext,
): { samples: ClipSampleRef[]; ratio: number; cs: ClipSkeleton } | null {
  const lib = ctx.store.lib;
  const cs = clipSkeleton(sk);
  if (!lib?.locomotion?.length || !cs) return null;
  const ratio = sizeRatio(sk, lib);
  const st = ctx.st;
  const samples = locoSamples(lib, inp, ratio, ctx.phase ?? st?.phase ?? 0, ctx.time, ctx.store);
  if (!samples.length) return null;
  if (ctx.phase !== undefined) {
    if (st) st.phase = ctx.phase;
  } else if (st) {
    const stride = strideOf(samples) * ratio;
    if (stride > 0.05) st.phase = (((st.phase + (inp.speed * st.dt) / stride) % 1) + 1) % 1;
    setPhase(samples, st.phase, ctx.time);
  }
  return { samples, ratio, cs };
}

/**
 * Unit 103: what `animatePose` does to the carried cycle phase of a living player who is not down, without
 * sampling a clip: for a player whose pose is skipped this frame (off screen, or between its animation-rate
 * frames), so the phase is where the full pose would have left it when the player is posed again.
 */
export function advanceLocoPhase(sk: RigSkeleton, inp: LocoInput, ctx: LocoContext): void {
  if (!locoStats.enabled || !ctx.store.ready || !ctx.st) return;
  locoStep(sk, inp, ctx);
}

/**
 * Locomotion pose (body frame) for a living, non-DBNO rig input, or null when the library has no
 * locomotion or the skeleton can't play clips.
 */
export function locoPose(sk: RigSkeleton, inp: RigInput, ctx: LocoContext, info?: LocoInfo): RigPose | null {
  const step = locoStep(sk, inp, ctx);
  if (!step) return null;
  const { samples, ratio, cs } = step;
  if (info) {
    info.clips = samples.length;
    info.phase = ctx.phase === undefined ? 'distance' : 'feet';
  }
  const world = sampleBlend(cs, samples, ratio);
  const D = clipCanonDeltas(sk, cs, world);
  if (info) info.sprint = sprintShare(samples);
  return dressPose(sk, D, inp, ratio, inp.clipAim ? locoSocket(cs, samples, world) : null);
}

/** Unit 64: share of a blend's weight on sprint cycles. */
export function sprintShare(samples: readonly ClipSampleRef[]): number {
  let w = 0;
  let s = 0;
  for (const x of samples) {
    w += x.w;
    if (x.loco?.gait === 'sprint') s += x.w;
  }
  return w > 0 ? s / w : 0;
}

const lsQ = new Float64Array(4);
const lsP = new Float64Array(3);
const lsLq = new Float64Array(4);
const lsLp = new Float64Array(3);

/**
 * Unit 64: the blend's own 3P weapon socket (body frame): the clips' socket locals (weighted, sign-aligned
 * rotation sum) on the blended Spine2. Null when no clip carries the socket.
 */
export function locoSocket(
  cs: ClipSkeleton,
  samples: readonly ClipSampleRef[],
  world: ClipWorldPose,
): { q: Quat; p: Vec3 } | null {
  const sp2 = cs.canonBone[B.Spine2];
  if (sp2 < 0) return null;
  // unit 120: module scratch (socketWorld copies its result out)
  const q = lsQ.fill(0);
  const p = lsP.fill(0);
  const lq = lsLq;
  const lp = lsLp;
  let w = 0;
  for (const s of samples) {
    if (s.w <= 0 || !clipSocketLocal(s.data, s.t, lq, lp)) continue;
    const sgn = q[0] * lq[0] + q[1] * lq[1] + q[2] * lq[2] + q[3] * lq[3] < 0 ? -s.w : s.w;
    for (let c = 0; c < 4; c++) q[c] += sgn * lq[c];
    for (let c = 0; c < 3; c++) p[c] += s.w * lp[c];
    w += s.w;
  }
  if (w <= 0) return null;
  const l = hypot4(q[0], q[1], q[2], q[3]) || 1;
  for (let c = 0; c < 4; c++) q[c] /= l;
  for (let c = 0; c < 3; c++) p[c] /= w;
  return socketWorld(world.q, 4 * sp2, world.p, 3 * sp2, q, p);
}

/**
 * Aim, lean, flinch, weapon hold and foot IK on top of a clip body (canonical deltas, body frame). Unit 64:
 * with `inp.clipAim` only the foot IK runs and the weapon is `socket` (the clips' own carry), since the 3P
 * aim layer (`tpAim.ts`) lays the game's aim, lean and hold over the pose.
 */
export function dressPose(
  sk: RigSkeleton,
  D: Delta[],
  inp: RigInput,
  ratio: number,
  socket: { q: Quat; p: Vec3 } | null = null,
): RigPose {
  const C = sk.canon;
  const s = ratio;
  if (inp.clipAim) {
    const before = D[B.Spine2].p;
    if (clamp(inp.prone, 0, 1) <= 0.5) legsOnto(sk, D, inp.feet && validFeet(inp.feet) ? inp.feet : null);
    const after = D[B.Spine2].p;
    const weapon =
      socket && inp.weapon.kind !== 'none' ? { q: socket.q, p: vadd(socket.p, vsub(after, before)) } : null;
    return {
      deltas: D,
      weapon,
      eye: deltaApply(D[B.Head], sk.eye),
      headTop: deltaApply(D[B.HeadTop_End], C[B.HeadTop_End]),
      chest: deltaApply(D[B.Spine2], C[B.Spine2]),
    };
  }
  const prone = clamp(inp.prone, 0, 1);
  const lying = prone > 0.5;
  const fl = inp.flinch ? clamp(inp.flinch.amount, 0, 1) : 0;
  const flBack = fl * Math.cos(inp.flinch?.dir ?? 0);
  const flSide = fl * Math.sin(inp.flinch?.dir ?? 0);
  const lean = clamp(inp.lean, -1, 1) * (1 - prone);
  const pitch = lying ? clamp(inp.aimPitch, -0.4, 0.6) : clamp(inp.aimPitch, -1.3, 1.3);
  const yaw = lying ? clamp(inp.aimYaw, -0.8, 0.8) : clamp(inp.aimYaw, -1.3, 1.3);
  const L = lean * LEAN_ANGLE - 0.22 * flSide;

  // lean / flinch shift the upper body sideways (legs are re-solved below)
  if (!lying) translate(D, UPPER, [(0.05 * lean - 0.035 * flSide) * s, -0.035 * flBack * s, 0]);

  // spine chain: cumulative aim orientation per bone, applied as world-side increments about each pivot
  let prev: Quat = [0, 0, 0, 1];
  for (let k = 0; k < CHAIN.length; k++) {
    const Q = qypr(yaw * YAW[k], pitch * PITCH[k] + 0.35 * flBack * FLINCH[k], L * ROLL[k]);
    const R = qmul(Q, qconj(prev));
    prev = Q;
    rotateSubtree(D, CHAIN[k], R, D[CHAIN[k]].p);
  }

  // arms + weapon (the clip's clavicles; arms by IK in the aim frame)
  let weapon: RigPose['weapon'] = null;
  if (inp.weapon.kind !== 'none') {
    const sL = deltaApply(D[B.LeftShoulder], C[B.LeftArm]);
    const sR = deltaApply(D[B.RightShoulder], C[B.RightArm]);
    const pistol = inp.weapon.kind === 'pistol';
    const off = lying
      ? {
          hip: (pistol ? [0.05, 0.4, -0.05] : [0.12, 0.3, -0.04]) as Vec3,
          ads: (pistol ? [0.03, 0.42, 0.04] : [0.07, 0.28, 0.03]) as Vec3,
        }
      : gripOffsets(inp.weapon.kind, '3p', DEFAULT_SIGHT_HEIGHT);
    weapon = holdWeapon(sk, D, sL, sR, inp.weapon, {
      anchor: vlerp(sL, sR, 0.5),
      aimQ: qypr(yaw, pitch, L * 0.6),
      hip: off.hip,
      ads: off.ads,
      poleR: lying ? [0.7, 0, -1] : [0.6, -0.25, -1],
      poleL: lying ? [-0.7, 0, -1] : [-0.5, -0.1, -1],
      pouch: deltaApply(D[B.Spine1], vadd(C[B.Spine1], [-0.1 * s, 0.17 * s, 0.02 * s])),
      scale: s,
    });
  }

  // feet: the replay targets (the game's own foot positions) or the clip's, kept above the floor
  if (!lying) legsOnto(sk, D, inp.feet && validFeet(inp.feet) ? inp.feet : null);
  return {
    deltas: D,
    weapon,
    eye: deltaApply(D[B.Head], sk.eye),
    headTop: deltaApply(D[B.HeadTop_End], C[B.HeadTop_End]),
    chest: deltaApply(D[B.Spine2], C[B.Spine2]),
  };
}

/**
 * Unit 64: the melee-hit flinch of `dressPose` alone (upper body pushed and turned away from the attacker),
 * for poses whose aim comes from the 3P aim clips. In place on the canonical deltas.
 */
export function applyFlinch(D: Delta[], inp: RigInput, ratio: number): void {
  const fl = inp.flinch ? clamp(inp.flinch.amount, 0, 1) : 0;
  if (fl <= 0 || clamp(inp.prone, 0, 1) > 0.5) return;
  const flBack = fl * Math.cos(inp.flinch?.dir ?? 0);
  const flSide = fl * Math.sin(inp.flinch?.dir ?? 0);
  translate(D, UPPER, [-0.035 * flSide * ratio, -0.035 * flBack * ratio, 0]);
  let prev: Quat = [0, 0, 0, 1];
  for (let k = 0; k < CHAIN.length; k++) {
    const Q = qypr(0, 0.35 * flBack * FLINCH[k], -0.22 * flSide * ROLL[k]);
    const R = qmul(Q, qconj(prev));
    prev = Q;
    rotateSubtree(D, CHAIN[k], R, D[CHAIN[k]].p);
  }
}

/** Two-bone IK of both legs onto targets (body frame), knee bend and foot orientation from the clip. */
function legsOnto(sk: RigSkeleton, D: Delta[], feet: { l: Vec3; r: Vec3 } | null) {
  const C = sk.canon;
  const ankle = C[B.LeftFoot][2];
  const side = (L: boolean) => ({
    up: L ? B.LeftUpLeg : B.RightUpLeg,
    knee: L ? B.LeftLeg : B.RightLeg,
    foot: L ? B.LeftFoot : B.RightFoot,
  });
  const tgt = (L: boolean): Vec3 => {
    const b = side(L);
    const own = D[b.foot].p;
    const f = feet ? (L ? feet.l : feet.r) : null;
    const t: Vec3 = f ? [f[0], f[1], f[2]] : [own[0], own[1], own[2]];
    t[2] = Math.max(t[2], ankle * 0.7);
    return t;
  };
  const targets = [tgt(true), tgt(false)];
  // lower the body when a target is out of reach (stretched leg)
  let drop = 0;
  for (const L of [true, false]) {
    const b = side(L);
    const len = (vdist(C[b.up], C[b.knee]) + vdist(C[b.knee], C[b.foot])) * 0.995;
    const hip = D[b.up].p;
    const t = targets[L ? 0 : 1];
    const dxy = hypot2(t[0] - hip[0], t[1] - hip[1]);
    if (dxy < len) {
      const dz = hip[2] - t[2] - Math.sqrt(len * len - dxy * dxy);
      drop = Math.max(drop, dz);
    }
  }
  drop = Math.min(drop, 0.12 * (C[B.Hips][2] / 1.01));
  if (drop > 0) translate(D, UPPER_HIPS, [0, 0, -drop]);
  for (const L of [true, false]) {
    const b = side(L);
    const hip = D[b.up].p;
    // bend toward the clip knee (off the clip's hip–foot line), biased forward for a near-straight leg
    const k = D[b.knee].p;
    const f = D[b.foot].p;
    const pole: Vec3 = [
      k[0] - 0.5 * (hip[0] + f[0]),
      k[1] - 0.5 * (hip[1] + f[1]) + 0.08,
      k[2] - 0.5 * (hip[2] + f[2]),
    ];
    solveLeg(sk, D, L ? 'Left' : 'Right', hip, targets[L ? 0 : 1], pole, D[b.foot].q);
  }
}

// ── death ──

/** Seconds of the game's DefaultDeath clip before the procedural fall takes over. */
export function deathClip(store: AnimLibraryStore): { data: AnimClipData; duration: number } | undefined {
  const lib = store.lib;
  const a = lib?.actions?.find((x) => x.action === 'death');
  const data = a ? store.clip(a.clip) : undefined;
  return data && data.duration > 0 ? { data, duration: data.duration } : undefined;
}

/** Fall start (s into deathCurves) when the fall begins after the clip: the curves' own fall start. */
const FALL_LEAD = 0.08;

/**
 * Death of a standing / crouched player: the game's DefaultDeath clip (whole body) blended in over
 * 0.15 s from the live pose, held weapon riding the right hand; after it, the procedural fall from the
 * clip's last pose. Null when the clip or skeleton binding is missing or the player died lying down.
 */
export function deathPose(
  sk: RigSkeleton,
  inp: RigInput,
  ctx: LocoContext,
  alive: (inp: RigInput) => RigPose,
): RigPose | null {
  const deadFor = inp.deadFor;
  if (deadFor === undefined || !Number.isFinite(deadFor)) return null;
  if (Math.max(inp.prone, inp.dbno) > 0.5) return null;
  const lib = ctx.store.lib;
  const cs = clipSkeleton(sk);
  const clip = deathClip(ctx.store);
  if (!lib || !cs || !clip) return null;
  const ratio = sizeRatio(sk, lib);
  const u = Math.min(Math.max(0, deadFor), clip.duration);
  const world = sampleBlend(cs, [{ data: clip.data, t: u, w: 1, lift: 0 }], ratio);
  const D = clipCanonDeltas(sk, cs, world);
  if (deadFor >= clip.duration) return fallPose(sk, inp, D, deadFor - clip.duration + FALL_LEAD);
  const live = alive({ ...inp, deadFor: undefined, weapon: inp.weapon });
  const body: RigPose = {
    deltas: D,
    weapon: null,
    eye: deltaApply(D[B.Head], sk.eye),
    headTop: deltaApply(D[B.HeadTop_End], sk.canon[B.HeadTop_End]),
    chest: deltaApply(D[B.Spine2], sk.canon[B.Spine2]),
  };
  // the weapon stays in the right hand through the stagger
  if (live.weapon) {
    const h0 = live.deltas[B.RightHand];
    const h1 = D[B.RightHand];
    const rel = qmul(h1.q, qconj(h0.q));
    body.weapon = { q: qmul(rel, live.weapon.q), p: vadd(qrot(rel, vsub(live.weapon.p, h0.p)), h1.p) };
  }
  const w = smoothstep(0, 0.15, deadFor);
  const out = blendPose(live, body, w);
  if (!body.weapon) out.weapon = null;
  return out;
}

// ── entry point ──

/**
 * Pose of a third-person character from the game's clips (tier 2): the death machine's clip for the kill
 * (unit 51; else DefaultDeath + the procedural fall), the DBNO entry / idle / crawl and revive clips (unit
 * 51; else the procedural DBNO blended over), locomotion. Null → the caller uses the procedural rig
 * (`solveRig`).
 */
export function animatePose(
  sk: RigSkeleton,
  inp: RigInput,
  ctx: LocoContext,
  info?: LocoInfo & LocoInfoAction,
): RigPose | null {
  if (!locoStats.enabled) return null;
  if (!ctx.store.ready || !ctx.store.lib?.locomotion?.length || !clipSkeleton(sk)) return null;
  const t0 = performance.now();
  const acts = actionStats.enabled;
  const live = (a: RigInput) => locoPose(sk, a, ctx) ?? solveRig(sk, a);
  let pose: RigPose | null = null;
  if (info) info.action = undefined;
  if (inp.deadFor !== undefined) {
    // the live pose a death blends from: the DBNO clip when the player was finished while down
    const before = (a: RigInput) =>
      (acts && ctx.down ? downPose(sk, a, ctx, () => live({ ...a, dbno: 0 })) : null) ?? live(a);
    pose = acts ? deathClipPose(sk, inp, ctx, before) : null;
    if (pose && info) info.action = 'death';
    pose ??= deathPose(sk, inp, ctx, live);
  } else {
    pose = acts && ctx.down ? downPose(sk, inp, ctx, () => live({ ...inp, dbno: 0 })) : null;
    if (pose && info) info.action = 'down';
    if (!pose) {
      pose = locoPose(sk, inp, ctx, info);
      if (pose && inp.dbno > 0.001) pose = blendPose(pose, solveDbnoPose(sk, inp), clamp(inp.dbno, 0, 1));
    }
  }
  locoStats.calls++;
  locoStats.ms += performance.now() - t0;
  return pose;
}

/** A / B switch and cost counters (e2e hook `characters.animLoco`). */
export const locoStats = { enabled: true, calls: 0, ms: 0 };

/** `characters.animLoco(on?)`: set the switch (off → procedural rig everywhere); returns and resets the counters. */
export function animLocoHook(on?: boolean): { enabled: boolean; calls: number; ms: number } {
  if (typeof on === 'boolean') locoStats.enabled = on;
  const r = { ...locoStats };
  locoStats.calls = 0;
  locoStats.ms = 0;
  return r;
}

// ── library fetch for locomotion ──

/** Library fetches per real round for clip locomotion; each fetch of a missing file is one console 404. */
export const LOCO_LIBRARY_ATTEMPTS = 3;

/**
 * The library has what a real round draws with: locomotion (unit 49), the death machine (unit 51) and the
 * first-person clips (unit 54). Older libraries lack sections; the main process rebuilds them.
 */
export function locoLibraryComplete(store: AnimLibraryStore): boolean {
  return !!(store.ready && store.lib?.locomotion?.length && store.lib.deaths && store.lib.fp);
}

/**
 * Fetches the animation library for clip locomotion on a real round (unit 45 fetches it only for rounds
 * with melee events). The main process builds the library right after it ensures the round's characters,
 * so the first fetch waits until they are loaded. A missing library is a 404 that Chromium logs as a
 * console error, so the fetches are bounded per round, `retryMs` apart. A library without locomotion
 * (built before version 2; the main process rebuilds it) is re-read the same way. Mock rounds never
 * fetch here: the mock library has no locomotion.
 * Unit 92: the round load (./roundLoad.ts) normally reads the library once the main process has built it
 * (`waitFor`): no fetch while that wait runs, none after it when the main process has no library for the
 * round; this poll stays as the fallback.
 */
export class LocoLibraryPoll {
  private round: RoundData | null = null;
  private tries = 0;
  private last = Number.NEGATIVE_INFINITY;
  /** The round whose library wait (unit 92) is still running; the round it ended without the library. */
  private waiting: RoundData | null = null;
  private resume: RoundData | null = null;

  constructor(
    private readonly attempts = LOCO_LIBRARY_ATTEMPTS,
    private readonly retryMs = 20_000,
  ) {}

  /**
   * Unit 92: `round`'s library wait (resolves false without the library). No reads while it runs; after one
   * that ended without the library the bounded retries start over, the first `retryMs` later.
   */
  waitFor(round: RoundData, done: Promise<boolean>): void {
    this.waiting = round;
    const end = (ok: boolean) => {
      if (this.waiting === round) this.waiting = null;
      if (!ok) this.resume = round;
    };
    done.then(end, () => end(false));
  }

  poll(store: AnimLibraryStore, round: RoundData | null, charactersLoaded: boolean, now = Date.now()): void {
    if (round !== this.round) {
      this.round = round;
      this.tries = 0;
      this.last = Number.NEGATIVE_INFINITY;
    }
    if (!round || isMockRound(round) || !charactersLoaded || store.state === 'loading') return;
    if (round === this.waiting) return;
    if (round === this.resume) {
      this.resume = null;
      this.tries = 0;
      this.last = now;
      return;
    }
    // unit 51: a library without the death machine (version 2) is re-read too while the main process rebuilds it;
    // unit 54: likewise one without the first-person section (version 3)
    if (locoLibraryComplete(store)) return;
    if (this.tries >= this.attempts || now - this.last < this.retryMs) return;
    this.tries++;
    this.last = now;
    store.poll(now, true);
  }
}
