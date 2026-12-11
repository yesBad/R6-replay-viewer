/**
 * Game animation clips on the operator rig (unit 45). The animation library (`anims/library.json` +
 * `clips.bin` in the asset cache, built from the game's animation graphs by the main process; format in
 * @r6/shared contracts/animation.ts) holds the game's melee clips per move × posture × outcome.
 *
 * A clip is sampled on the character's own skeleton by forward kinematics: every bone starts from its
 * bind-local transform (from the manifest inverse binds) and takes the clip's local rotation /
 * translation where the clip has a track. The model-space result becomes the 23 canonical deltas the
 * SkinnedRig consumes (fingers and twist bones keep following their canonical driver).
 *
 * Melee (`meleeLayer`): standing / crouched swings replace the upper body (Spine and up, re-rooted on the
 * procedural spine and turned to the aim yaw) over the procedural legs, so replay foot IK keeps working;
 * prone swings replace the whole body. The clip's impact phase (phase marker 2) is aligned with the
 * replay melee event time, so the pose is a pure function of replay time (seek-exact). The held weapon
 * stays rigidly attached to the right hand through the swing.
 */
import type { Quat, Vec3 } from '@r6/shared';
import {
  type AnimClipData,
  type AnimClipInfo,
  type AnimLibrary,
  type AnimMeleeKind,
  type AnimMeleeOutcome,
  type AnimPosture,
  type AnimTrackData,
  buildAnimLibraryUrl,
  decodeAnimClip,
} from '@r6/shared';
import { recordFallback } from '../diagnostics/fallbacks';
import { recordAnimLibraryGaps } from './animGaps';
import { clamp, type Delta, deltaApply, deltaBlend, deltaChild, hypot4, smoothstep } from './math3';
import type { RigPose } from './rig';
import { B, CANON, CANON_PARENT, type RigSkeleton } from './skeleton';

// ── library ──

export type FetchBytes = (url: string) => Promise<ArrayBuffer | null>;

const defaultFetch: FetchBytes = async (url) => {
  try {
    const r = await fetch(url);
    return r.ok ? await r.arrayBuffer() : null;
  } catch {
    return null;
  }
};

export function parseAnimLibrary(json: unknown): AnimLibrary | null {
  const l = json as Partial<AnimLibrary> | null;
  if (
    l?.format !== 'r6-anims' ||
    !Array.isArray(l.clips) ||
    !Array.isArray(l.melee) ||
    typeof l.bin !== 'string'
  )
    return null;
  return l as AnimLibrary;
}

export interface MeleeClip {
  index: number;
  info: AnimClipInfo;
  data: AnimClipData;
  posture: AnimPosture;
  /** Seconds from the clip start to the impact (aligned with the replay melee event time). */
  impact: number;
}

export type AnimLibraryState = 'idle' | 'loading' | 'ready' | 'missing';

/**
 * The cached animation library (loaded once; a missing library is retried every `retryMs`). Unit 145: it reads the
 * library of one game build at a time (`use(buildKey)`, undefined = the live install's); `lib` stays the one read
 * last (`libBuild`) until a library of the new build replaces it.
 */
export class AnimLibraryStore {
  lib: AnimLibrary | null = null;
  state: AnimLibraryState = 'idle';
  /** Unit 145: the game build the next read is for (undefined = the live install). */
  build: string | undefined = undefined;
  /** Unit 145: the game build `lib` was read from. */
  libBuild: string | undefined = undefined;
  private bin: Uint8Array | null = null;
  private readonly clips = new Map<number, AnimClipData | null>();
  private inflight: Promise<boolean> | null = null;
  private lastTry = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly fetchBytes: FetchBytes = defaultFetch,
    private readonly retryMs = 20_000,
  ) {}

  /** Use an in-memory library (tests, mock). */
  static from(lib: AnimLibrary, bin: Uint8Array): AnimLibraryStore {
    const s = new AnimLibraryStore(async () => null);
    s.lib = lib;
    s.bin = bin;
    s.state = 'ready';
    return s;
  }

  get ready(): boolean {
    return this.state === 'ready';
  }

  /** Unit 145: read game build `buildKey`'s library from now on (a ready library stays until `refresh()`). */
  use(buildKey: string | undefined): void {
    this.build = buildKey;
  }

  /** Unit 145: the library in use was read from game build `buildKey` (undefined = the live install). */
  serves(buildKey: string | undefined): boolean {
    return this.ready && this.libBuild === buildKey;
  }

  /**
   * Start loading (or retry a missing library after `retryMs`); never throws. `force` (unit 49) skips the
   * retry wait and re-reads a ready library too, which stays in use unless a valid one replaces it.
   */
  poll(now = Date.now(), force = false): void {
    if (this.inflight || (this.state === 'ready' && !force)) return;
    if (!force && this.state === 'missing' && now - this.lastTry < this.retryMs) return;
    this.lastTry = now;
    const keep = this.state === 'ready';
    if (!keep) this.state = 'loading';
    this.inflight = this.load(keep).finally(() => {
      this.inflight = null;
    });
  }

  /**
   * Unit 92: read the library now, after a read in flight (which may predate the main process's build) has
   * finished; a ready library is re-read and stays in use if the read fails. Resolves `ready`.
   */
  async refresh(): Promise<boolean> {
    if (this.inflight) await this.inflight;
    this.poll(Date.now(), true);
    if (this.inflight) await this.inflight;
    return this.ready;
  }

  /** Load the manifest and clip file; resolves true when ready. `keep`: a failure keeps the current library. */
  async load(keep = false): Promise<boolean> {
    const build = this.build;
    try {
      const m = await this.fetchBytes(buildAnimLibraryUrl(build));
      const lib = m ? parseAnimLibrary(JSON.parse(new TextDecoder().decode(m))) : null;
      const bin = lib ? await this.fetchBytes(buildAnimLibraryUrl(build, lib.bin)) : null;
      if (!lib || !bin) {
        if (!keep) this.state = 'missing';
        return false;
      }
      this.lib = lib;
      this.libBuild = build;
      this.bin = new Uint8Array(bin);
      this.clips.clear();
      this.state = 'ready';
      recordAnimLibraryGaps(lib); // unit 124: empty sections play procedurally
      return true;
    } catch (e) {
      console.warn('[characters] animation library unreadable', e);
      if (!keep) recordFallback('animation', 'library', 'procedural motion', e);
      if (!keep) this.state = 'missing';
      return false;
    }
  }

  /** Decoded clip by library index (cached; undefined when out of range or corrupt). */
  clip(index: number): AnimClipData | undefined {
    const lib = this.lib;
    const bin = this.bin;
    if (!lib || !bin) return undefined;
    let c = this.clips.get(index);
    if (c === undefined) {
      const info = lib.clips[index];
      c =
        info && info.offset >= 0 && info.offset + info.length <= bin.length
          ? (decodeAnimClip(bin.subarray(info.offset, info.offset + info.length)) ?? null)
          : null;
      this.clips.set(index, c);
    }
    return c ?? undefined;
  }

  /**
   * Melee clip for a move, posture and outcome. Falls back to the other outcome, then to the knife, then
   * (crouch / unknown) to standing.
   */
  melee(kind: AnimMeleeKind, posture: AnimPosture, outcome: AnimMeleeOutcome): MeleeClip | undefined {
    const lib = this.lib;
    if (!lib) return undefined;
    const other: AnimMeleeOutcome = outcome === 'hit' ? 'miss' : 'hit';
    const tries: [AnimMeleeKind, AnimPosture, AnimMeleeOutcome][] = [
      [kind, posture, outcome],
      [kind, posture, other],
      ['knife', posture, outcome],
      ['knife', posture, other],
    ];
    for (const [k, p, o] of tries) {
      const e = lib.melee.find((m) => m.kind === k && m.posture === p && m.outcome === o);
      if (!e) continue;
      const info = lib.clips[e.clip];
      const data = this.clip(e.clip);
      if (!info || !data) continue;
      const impact = info.phases[1] ?? Math.min(0.25, data.duration / 3);
      return { index: e.clip, info, data, posture: p, impact };
    }
    return undefined;
  }
}

/** The app-wide library (served from the asset cache by r6asset://). */
export const animLibrary = new AnimLibraryStore();

// ── skeleton binding ──

export interface Binding {
  rot: Int16Array;
  pos: Int16Array;
}

/** Bind data of a RigSkeleton for clip FK (model frame). */
export interface ClipSkeleton {
  n: number;
  parent: Int16Array;
  /** World bind orientation / position per bone. */
  bindQ: Float64Array;
  bindP: Float64Array;
  /** Bind-local transform per bone (relative to the parent bone). */
  localQ: Float64Array;
  localT: Float64Array;
  /** CANON index → bone index (−1: not in the skeleton). */
  canonBone: Int16Array;
  hashIndex: Map<number, number>;
  bindings: Map<AnimClipData, Binding>;
}

const skCache = new WeakMap<RigSkeleton, ClipSkeleton | null>();

export function qmulInto(
  o: Float64Array,
  oi: number,
  a: ArrayLike<number>,
  ai: number,
  b: ArrayLike<number>,
  bi: number,
) {
  const ax = a[ai];
  const ay = a[ai + 1];
  const az = a[ai + 2];
  const aw = a[ai + 3];
  const bx = b[bi];
  const by = b[bi + 1];
  const bz = b[bi + 2];
  const bw = b[bi + 3];
  o[oi] = aw * bx + ax * bw + ay * bz - az * by;
  o[oi + 1] = aw * by - ax * bz + ay * bw + az * bx;
  o[oi + 2] = aw * bz + ax * by - ay * bx + az * bw;
  o[oi + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

/** o[oi..] = rotate(q[qi..], v) */
export function qrotInto(
  o: Float64Array,
  oi: number,
  q: ArrayLike<number>,
  qi: number,
  vx: number,
  vy: number,
  vz: number,
) {
  const x = q[qi];
  const y = q[qi + 1];
  const z = q[qi + 2];
  const w = q[qi + 3];
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  o[oi] = vx + w * tx + (y * tz - z * ty);
  o[oi + 1] = vy + w * ty + (z * tx - x * tz);
  o[oi + 2] = vz + w * tz + (x * ty - y * tx);
}

/** Clip binding data of a skeleton (null: no asset skeleton / insane bind heights → procedural only). */
export function clipSkeleton(sk: RigSkeleton): ClipSkeleton | null {
  let cs = skCache.get(sk);
  if (cs !== undefined) return cs;
  cs = null;
  const n = sk.bones.length;
  if (n && sk.fromAsset) {
    const parent = new Int16Array(n);
    const bindQ = new Float64Array(4 * n);
    const bindP = new Float64Array(3 * n);
    const localQ = new Float64Array(4 * n);
    const localT = new Float64Array(3 * n);
    const hashIndex = new Map<number, number>();
    const tmp = new Float64Array(4);
    for (let i = 0; i < n; i++) {
      const b = sk.bones[i];
      const p = b.parent >= 0 && b.parent < i ? b.parent : -1;
      parent[i] = p;
      bindQ.set(b.bindQ, 4 * i);
      bindP.set(b.bind, 3 * i);
      if (!hashIndex.has(b.hash >>> 0)) hashIndex.set(b.hash >>> 0, i);
      if (p < 0) {
        localQ.set(b.bindQ, 4 * i);
        localT.set(b.bind, 3 * i);
      } else {
        const pc = [-bindQ[4 * p], -bindQ[4 * p + 1], -bindQ[4 * p + 2], bindQ[4 * p + 3]];
        qmulInto(localQ, 4 * i, pc, 0, bindQ, 4 * i);
        qrotInto(
          tmp,
          0,
          pc,
          0,
          bindP[3 * i] - bindP[3 * p],
          bindP[3 * i + 1] - bindP[3 * p + 1],
          bindP[3 * i + 2] - bindP[3 * p + 2],
        );
        localT[3 * i] = tmp[0];
        localT[3 * i + 1] = tmp[1];
        localT[3 * i + 2] = tmp[2];
      }
    }
    const canonBone = new Int16Array(CANON.length).fill(-1);
    sk.bones.forEach((b, i) => {
      if (b.canon >= 0 && canonBone[b.canon] < 0) canonBone[b.canon] = i;
    });
    if (canonBone[B.Hips] >= 0 && canonBone[B.Spine] >= 0 && canonBone[B.RightHand] >= 0)
      cs = { n, parent, bindQ, bindP, localQ, localT, canonBone, hashIndex, bindings: new Map() };
  }
  skCache.set(sk, cs);
  return cs;
}

export function bindingOf(cs: ClipSkeleton, clip: AnimClipData): Binding {
  let b = cs.bindings.get(clip);
  if (!b) {
    b = { rot: new Int16Array(cs.n).fill(-1), pos: new Int16Array(cs.n).fill(-1) };
    clip.tracks.forEach((t, ti) => {
      const i = cs.hashIndex.get(t.bone >>> 0);
      if (i === undefined) return;
      if (t.kind === 'rot') b!.rot[i] = ti;
      else if (t.kind === 'pos') b!.pos[i] = ti;
    });
    cs.bindings.set(clip, b);
  }
  return b;
}

// ── sampling ──

/** `locate`'s result: key interval [i, j] and blend u (read right after the call). */
let li = 0;
let lj = 0;
let lu = 0;

/**
 * Key interval [i, j] and blend u of time `t` in a track, into `li` / `lj` / `lu` (unit 120: a returned tuple
 * and its destructuring allocated per sampled track, the posing path's largest allocation).
 */
function locate(times: Float32Array, t: number): void {
  const n = times.length;
  if (n === 1 || t <= times[0]) {
    li = 0;
    lj = 0;
    lu = 0;
    return;
  }
  if (t >= times[n - 1]) {
    li = n - 1;
    lj = n - 1;
    lu = 0;
    return;
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const a = times[lo];
  const b = times[hi];
  li = lo;
  lj = hi;
  lu = b > a ? (t - a) / (b - a) : 0;
}

export function sampleRotInto(o: Float64Array, oi: number, tr: AnimTrackData, t: number) {
  locate(tr.times, t);
  const i = li;
  const j = lj;
  const u = lu;
  const v = tr.values;
  let bx = v[4 * j];
  let by = v[4 * j + 1];
  let bz = v[4 * j + 2];
  let bw = v[4 * j + 3];
  const ax = v[4 * i];
  const ay = v[4 * i + 1];
  const az = v[4 * i + 2];
  const aw = v[4 * i + 3];
  if (ax * bx + ay * by + az * bz + aw * bw < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  const x = ax + (bx - ax) * u;
  const y = ay + (by - ay) * u;
  const z = az + (bz - az) * u;
  const w = aw + (bw - aw) * u;
  const l = hypot4(x, y, z, w) || 1;
  o[oi] = x / l;
  o[oi + 1] = y / l;
  o[oi + 2] = z / l;
  o[oi + 3] = w / l;
}

export function samplePosInto(o: Float64Array, oi: number, tr: AnimTrackData, t: number) {
  locate(tr.times, t);
  const i = li;
  const j = lj;
  const u = lu;
  const v = tr.values;
  for (let c = 0; c < 3; c++) o[oi + c] = v[3 * i + c] + (v[3 * j + c] - v[3 * i + c]) * u;
}

/** Scalar curve track index per clip and curve id (−1: none). */
const curveTracks = new WeakMap<AnimClipData, Map<number, number>>();

/** Scalar curve value at t (undefined without the curve). */
export function sampleCurve(clip: AnimClipData, id: number, t: number): number | undefined {
  let byId = curveTracks.get(clip);
  if (!byId) {
    byId = new Map();
    curveTracks.set(clip, byId);
  }
  let k = byId.get(id >>> 0);
  if (k === undefined) {
    k = clip.tracks.findIndex((x) => x.kind === 'scalar' && x.bone >>> 0 === id >>> 0);
    byId.set(id >>> 0, k);
  }
  if (k < 0) return undefined;
  const tr = clip.tracks[k];
  locate(tr.times, t);
  return tr.values[li] + (tr.values[lj] - tr.values[li]) * lu;
}

export interface ClipWorldPose {
  q: Float64Array;
  p: Float64Array;
}

/** Scratch of `sampleClipWorld` (unit 120; not re-entrant, nothing in it calls back). */
const swLq = new Float64Array(4);
const swLt = new Float64Array(3);
const swTmp = new Float64Array(3);

/**
 * Model-space pose of every skeleton bone at `t` seconds into the clip. Unit 120: `only` (bone indices, parents
 * first, every bone's parent included: `canonChain`) samples just those bones; the others in `out` keep what
 * they held.
 */
export function sampleClipWorld(
  cs: ClipSkeleton,
  clip: AnimClipData,
  t: number,
  out?: ClipWorldPose,
  only?: Int16Array,
): ClipWorldPose {
  const o = out ?? { q: new Float64Array(4 * cs.n), p: new Float64Array(3 * cs.n) };
  const b = bindingOf(cs, clip);
  const lq = swLq;
  const lt = swLt;
  const tmp = swTmp;
  const lQ = cs.localQ;
  const lT = cs.localT;
  const count = only ? only.length : cs.n;
  for (let k = 0; k < count; k++) {
    const i = only ? only[k] : k;
    const rt = b.rot[i];
    const pt = b.pos[i];
    if (rt >= 0) sampleRotInto(lq, 0, clip.tracks[rt], t);
    else {
      lq[0] = lQ[4 * i];
      lq[1] = lQ[4 * i + 1];
      lq[2] = lQ[4 * i + 2];
      lq[3] = lQ[4 * i + 3];
    }
    if (pt >= 0) samplePosInto(lt, 0, clip.tracks[pt], t);
    else {
      lt[0] = lT[3 * i];
      lt[1] = lT[3 * i + 1];
      lt[2] = lT[3 * i + 2];
    }
    const p = cs.parent[i];
    if (p < 0) {
      o.q[4 * i] = lq[0];
      o.q[4 * i + 1] = lq[1];
      o.q[4 * i + 2] = lq[2];
      o.q[4 * i + 3] = lq[3];
      o.p[3 * i] = lt[0];
      o.p[3 * i + 1] = lt[1];
      o.p[3 * i + 2] = lt[2];
    } else {
      qmulInto(o.q, 4 * i, o.q, 4 * p, lq, 0);
      qrotInto(tmp, 0, o.q, 4 * p, lt[0], lt[1], lt[2]);
      o.p[3 * i] = o.p[3 * p] + tmp[0];
      o.p[3 * i + 1] = o.p[3 * p + 1] + tmp[1];
      o.p[3 * i + 2] = o.p[3 * p + 2] + tmp[2];
    }
  }
  return o;
}

const ccDq = new Float64Array(4);
const ccBq = new Float64Array(4);

/**
 * Unit 120: the bones `clipCanonDeltas` reads (the canonical bones) and their ancestors, parents first: the
 * `only` set of `sampleClipWorld` for a caller that reads nothing else of the pose.
 */
export function canonChain(cs: ClipSkeleton): Int16Array {
  let need = chainCache.get(cs);
  if (need) return need;
  const mark = new Uint8Array(cs.n);
  for (const b of cs.canonBone) for (let i = b; i >= 0 && !mark[i]; i = cs.parent[i]) mark[i] = 1;
  const list: number[] = [];
  for (let i = 0; i < cs.n; i++) if (mark[i]) list.push(i);
  need = Int16Array.from(list);
  chainCache.set(cs, need);
  return need;
}

const chainCache = new WeakMap<ClipSkeleton, Int16Array>();
const worldCache = new WeakMap<ClipSkeleton, ClipWorldPose>();

/**
 * Unit 120: a reusable world pose for `sampleClipWorld` per skeleton, for callers that read it right away and
 * keep nothing of it (the 3P aim and melee layers). Valid until the next such call on the same skeleton.
 */
export function worldScratch(cs: ClipSkeleton): ClipWorldPose {
  let w = worldCache.get(cs);
  if (!w) {
    w = { q: new Float64Array(4 * cs.n), p: new Float64Array(3 * cs.n) };
    worldCache.set(cs, w);
  }
  return w;
}

/** Canonical deltas (CANON order) of a clip pose: q = posed · bind⁻¹ about the bone's bind pivot. */
export function clipCanonDeltas(sk: RigSkeleton, cs: ClipSkeleton, w: ClipWorldPose): Delta[] {
  const D: Delta[] = new Array(CANON.length);
  // unit 120: scratch for the product (the deltas themselves are the caller's: poses keep them)
  const dq = ccDq;
  const bq = ccBq;
  for (let c = 0; c < CANON.length; c++) {
    const i = cs.canonBone[c];
    if (i < 0) {
      const p = CANON_PARENT[c];
      const k = sk.canon[c];
      D[c] = p >= 0 ? deltaChild(D[p], k) : { q: [0, 0, 0, 1], p: [k[0], k[1], k[2]], b: [k[0], k[1], k[2]] };
      continue;
    }
    bq[0] = -cs.bindQ[4 * i];
    bq[1] = -cs.bindQ[4 * i + 1];
    bq[2] = -cs.bindQ[4 * i + 2];
    bq[3] = cs.bindQ[4 * i + 3];
    qmulInto(dq, 0, w.q, 4 * i, bq, 0);
    D[c] = {
      q: [dq[0], dq[1], dq[2], dq[3]],
      p: [w.p[3 * i], w.p[3 * i + 1], w.p[3 * i + 2]],
      b: [cs.bindP[3 * i], cs.bindP[3 * i + 1], cs.bindP[3 * i + 2]],
    };
  }
  return D;
}

// ── melee layer ──

/** Game curve that fades a melee clip in and out (1 = not playing). */
export const CURVE_FADE = 0xffffff0c;
const BLEND_IN = 0.1;
const BLEND_OUT = 0.15;

/** Canonical bones a standing / crouched swing replaces (Spine and everything above). */
export const UPPER_BODY: readonly number[] = [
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

/** Clip weight at t: the game's fade curve when present, with a short blend in / out from the rig. */
export function clipWeight(clip: AnimClipData, t: number): number {
  if (t < 0 || t > clip.duration) return 0;
  const edge = smoothstep(0, BLEND_IN, t) * smoothstep(0, BLEND_OUT, clip.duration - t);
  const fade = sampleCurve(clip, CURVE_FADE, t);
  return clamp(Math.min(edge, fade === undefined ? 1 : 1 - fade), 0, 1);
}

export interface MeleePlay {
  clip: MeleeClip;
  /** Seconds into the clip. */
  t: number;
}

const rotZ = (yaw: number): Quat => [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)];

// unit 120: scratch of the two helpers below and of `socketWorld` (results are copied out)
const mqO = new Float64Array(4);
const mqV = new Float64Array(3);
const swQ = new Float64Array(4);
const swP = new Float64Array(3);

function qmulQ(a: Readonly<Quat>, b: Readonly<Quat>): Quat {
  const o = mqO;
  qmulInto(o, 0, a, 0, b, 0);
  return [o[0], o[1], o[2], o[3]];
}

function qrotV(q: Readonly<Quat>, v: Readonly<Vec3>): Vec3 {
  const o = mqV;
  qrotInto(o, 0, q, 0, v[0], v[1], v[2]);
  return [o[0], o[1], o[2]];
}

const conj = (q: Readonly<Quat>): Quat => [-q[0], -q[1], -q[2], q[3]];

/**
 * Lay a melee clip over a procedural pose (body frame). Standing / crouched: upper body from the clip,
 * re-rooted at the posed spine and turned by `aimYaw`; prone: the whole body. The weapon follows the
 * right hand. Returns `pose` unchanged when the skeleton cannot play clips or the weight is 0.
 */
export function meleeLayer(sk: RigSkeleton, pose: RigPose, play: MeleePlay, aimYaw: number): RigPose {
  const cs = clipSkeleton(sk);
  const w = clipWeight(play.clip.data, play.t);
  if (!cs || w <= 0) return pose;
  const world = sampleClipWorld(cs, play.clip.data, play.t, worldScratch(cs), canonChain(cs));
  const C = clipCanonDeltas(sk, cs, world);
  const base = pose.deltas;
  const D = base.slice();
  if (play.clip.posture === 'stand') {
    const R = rotZ(clamp(aimYaw, -1.3, 1.3));
    const from = C[B.Spine].p;
    const to = base[B.Spine].p;
    for (const c of UPPER_BODY) {
      const d = C[c];
      const r: Delta = { q: qmulQ(R, d.q), p: vaddV(qrotV(R, vsubV(d.p, from)), to), b: d.b };
      D[c] = deltaBlend(base[c], r, w);
    }
  } else for (let c = 0; c < CANON.length; c++) D[c] = deltaBlend(base[c], C[c], w);

  let weapon = pose.weapon;
  if (weapon) {
    const h0 = base[B.RightHand];
    const h1 = D[B.RightHand];
    const rel = qmulQ(h1.q, conj(h0.q));
    weapon = { q: qmulQ(rel, weapon.q), p: vaddV(qrotV(rel, vsubV(weapon.p, h0.p)), h1.p) };
  }
  return {
    deltas: D,
    weapon,
    eye: deltaApply(D[B.Head], sk.eye),
    headTop: deltaApply(D[B.HeadTop_End], sk.canon[B.HeadTop_End]),
    chest: deltaApply(D[B.Spine2], sk.canon[B.Spine2]),
  };
}

const vaddV = (a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const vsubV = (a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** Posture of the melee clip for a rig input (crouch plays the standing swing over crouched legs). */
export function meleePosture(prone: number): AnimPosture {
  return prone > 0.5 ? 'prone' : 'stand';
}

// ── 3P weapon socket (unit 64) ──

/** The 3P weapon socket bone (< b_C4C3F53F, identity under Spine2 in both anim skeletons). */
export const TP_SOCKET_BONE = 0x02325860;

const socketTracks = new WeakMap<AnimClipData, { rot: number; pos: number }>();

/**
 * A clip's 3P socket transform relative to Spine2 at `t` into `q` / `p` (false: the clip has no socket
 * rotation and position track).
 */
export function clipSocketLocal(clip: AnimClipData, t: number, q: Float64Array, p: Float64Array): boolean {
  let s = socketTracks.get(clip);
  if (!s) {
    const found = { rot: -1, pos: -1 };
    clip.tracks.forEach((tr, i) => {
      if (tr.bone >>> 0 !== TP_SOCKET_BONE) return;
      if (tr.kind === 'rot') found.rot = i;
      else if (tr.kind === 'pos') found.pos = i;
    });
    s = found;
    socketTracks.set(clip, s);
  }
  if (s.rot < 0 || s.pos < 0) return false;
  sampleRotInto(q, 0, clip.tracks[s.rot], t);
  samplePosInto(p, 0, clip.tracks[s.pos], t);
  return true;
}

/** World (clip model frame) socket of a Spine2 world transform and a socket local; returns q / p. */
export function socketWorld(
  sq: ArrayLike<number>,
  si: number,
  sp: ArrayLike<number>,
  pi: number,
  lq: ArrayLike<number>,
  lp: ArrayLike<number>,
): { q: Quat; p: Vec3 } {
  const wq = swQ;
  const wp = swP;
  qmulInto(wq, 0, sq, si, lq, 0);
  qrotInto(wp, 0, sq, si, lp[0], lp[1], lp[2]);
  return { q: [wq[0], wq[1], wq[2], wq[3]], p: [sp[pi] + wp[0], sp[pi + 1] + wp[1], sp[pi + 2] + wp[2]] };
}
