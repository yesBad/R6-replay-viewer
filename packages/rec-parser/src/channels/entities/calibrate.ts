/**
 * Kill-aim validation and eye-height calibration (`cli calibrate-eye`, R6_REAL tests). OWNER: unit 03.
 *
 * For every kill we compare the killer's view forward with the vector from the killer's eye to the
 * victim (chest, or head for headshots) at the kill time, and derive the eye height / lean offset that
 * would make the view ray pass through the target.
 *
 * Kills come from unit 01's `decodeMatchEvents`. `killFeedProbe` is a CALIBRATION-ONLY fallback used
 * when that decoder yields no kills (e.g. while it is still a stub): it reads the kill-feed entity
 * (`23 <ent> 59 34 E5 8B 04 <u32 0>`, then props BA3C13D9 killer name, 700F19AC victim name,
 * 4EA45BC3 headshot; rec-format.md §4.1) by tokenizing from the marker.
 */
import {
  angleBetween,
  lowerIndex,
  type PlayerInfo,
  type PlayerTrack,
  quatForward,
  sampleVec3,
  type Vec3,
} from '@r6/shared';
import { indexOfBytes } from '../../core/ByteReader';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import { tokenize, valStr, valU8 } from '../../core/propertyTree';

export interface KillRef {
  t: number;
  killer?: number;
  victim: number;
  headshot: boolean;
}

const KILLFEED_HASH = Uint8Array.of(0x59, 0x34, 0xe5, 0x8b);
const H_KILLER = 0xba3c13d9;
const H_VICTIM = 0x700f19ac;
const H_HEADSHOT = 0x4ea45bc3;

/** Calibration-only kill-feed reader (see file header). Names are matched in memory, never printed. */
export function killFeedProbe(ps: PacketStream, players: PlayerInfo[]): KillRef[] {
  const byName = new Map(players.filter((p) => p.name).map((p) => [p.name, p.index]));
  const out: KillRef[] = [];
  const seen = new Set<string>();
  for (const p of ps.byType(CHANNEL.properties)) {
    const d = p.data;
    let from = 0;
    for (;;) {
      const at = indexOfBytes(d, KILLFEED_HASH, from);
      if (at < 0) break;
      from = at + 1;
      if (at < 9 || d[at - 9] !== 0x23 || d[at + 4] !== 4) continue;
      const kind = d[at + 5] | (d[at + 6] << 8) | (d[at + 7] << 16) | (d[at + 8] << 24);
      if (kind !== 0) continue;
      const r = tokenize(d, at - 9, Math.min(d.length, at + 600));
      let killer: string | undefined;
      let victim: string | undefined;
      let headshot = false;
      for (let k = 1; k < r.tokens.length; k++) {
        const t = r.tokens[k];
        if (t.op === 0x23) break;
        if (t.hash === H_KILLER) killer = valStr(d, t);
        else if (t.hash === H_VICTIM) victim = valStr(d, t);
        else if (t.hash === H_HEADSHOT && t.len === 1) headshot = valU8(d, t) === 1;
      }
      if (!victim) continue;
      const vi = byName.get(victim);
      if (vi === undefined) continue;
      const ki = killer ? byName.get(killer) : undefined;
      const key = `${ki}:${vi}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ t: p.t, killer: ki, victim: vi, headshot });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

// ─────────────────────────────── geometry ───────────────────────────────

/** Linear sample of the feet position (held outside the range and across gaps > 1.6 s). */
export function samplePos(tr: PlayerTrack, t: number): Vec3 | undefined {
  return sampleVec3(tr.t, tr.pos, t, [0, 0, 0], { maxGap: 1.6 }) ?? undefined;
}

export interface ViewSample {
  q: [number, number, number, number];
  stance: number;
  lean: number;
  zoom: number;
}

/** Held (step) view state at t. */
export function sampleView(tr: PlayerTrack, t: number): ViewSample | undefined {
  const v = tr.view;
  if (!v?.t.length) return undefined;
  const i = Math.max(0, lowerIndex(v.t, t));
  return {
    q: [v.q[i * 4], v.q[i * 4 + 1], v.q[i * 4 + 2], v.q[i * 4 + 3]],
    stance: v.stance[i],
    lean: v.lean[i],
    zoom: v.zoom[i],
  };
}

export interface EyeModel {
  /** Eye height above the feet per stance (0 stand, 1 crouch, 2 prone). */
  height: [number, number, number];
  /** Lateral eye offset (m) along the view's right vector for lean 1 / lean 2. */
  lean: [number, number, number];
}

export const DEFAULT_EYE: EyeModel = { height: [1.6, 1.1, 0.4], lean: [0, 0, 0] };

/**
 * Chest target as a fraction of the victim's eye height: the bind-pose chest centre (midpoint of
 * Spine2 z 1.222 and the shoulders z 1.486 = 1.354) over the Head bone (1.641), characters.md §3.
 */
export const CHEST_FRACTION = 1.354 / 1.641;
/** Head target (headshots) above the eye. */
export const HEAD_ABOVE_EYE = 0.05;

export interface KillAimSample {
  kill: KillRef;
  killerStance: number;
  killerLean: number;
  victimStance: number;
  zoom: number;
  /** Horizontal distance killer → victim (m). */
  dist: number;
  /** Angle (deg) between view forward and eye → victim chest. */
  angleChest: number;
  /** Angle (deg) to the head (headshots) or chest (others). */
  angleTarget: number;
  /** Eye height that would put the target on the view ray (vertical plane). */
  impliedHeight: number;
  /** Lateral offset (m, + = right) that would put the target on the view ray (horizontal plane). */
  impliedLateral: number;
  /** Feet z difference victim − killer. */
  dz: number;
}

const angleDeg = (a: Vec3, b: Vec3): number => (angleBetween(a, b) * 180) / Math.PI;

/**
 * Kill-aim geometry for one kill, evaluated at `kill.t - dt`. Undefined when either track is missing
 * or the players are implausibly far apart (> 80 m) / overlapping (< 0.5 m).
 */
export function killAimSample(
  killer: PlayerTrack,
  victim: PlayerTrack,
  kill: KillRef,
  eye: EyeModel = DEFAULT_EYE,
  dt = 0,
): KillAimSample | undefined {
  const t = kill.t - dt;
  const kv = sampleView(killer, t);
  const kp = samplePos(killer, t);
  const vp = samplePos(victim, t);
  if (!kv || !kp || !vp) return undefined;
  const vs = sampleView(victim, t)?.stance ?? 0;
  const ks = Math.min(2, kv.stance);
  const f = quatForward(kv.q);
  const fh = Math.hypot(f[0], f[1]) || 1;
  const fx = f[0] / fh;
  const fy = f[1] / fh;
  const rx = fy; // right = forward rotated −90° about Z
  const ry = -fx;
  const lat = eye.lean[Math.min(2, kv.lean)] ?? 0;
  const ex = kp[0] + rx * lat;
  const ey = kp[1] + ry * lat;
  const ez = kp[2] + eye.height[ks];
  const hv = eye.height[Math.min(2, vs)];
  const chestZ = vp[2] + hv * CHEST_FRACTION;
  const headZ = vp[2] + hv + HEAD_ABOVE_EYE;
  const tz = kill.headshot ? headZ : chestZ;
  const dx = vp[0] - kp[0];
  const dy = vp[1] - kp[1];
  const dist = Math.hypot(dx, dy);
  if (!(dist > 0.5 && dist < 80)) return undefined;
  const angleChest = angleDeg(f, [vp[0] - ex, vp[1] - ey, chestZ - ez]);
  const angleTarget = angleDeg(f, [vp[0] - ex, vp[1] - ey, tz - ez]);
  // vertical plane: ray from (feet + h) with view pitch hits the target height at forward distance d
  const dFwd = dx * fx + dy * fy;
  const pitch = Math.asin(Math.max(-1, Math.min(1, f[2])));
  const impliedHeight = tz - kp[2] - dFwd * Math.tan(pitch);
  const impliedLateral = dx * rx + dy * ry;
  return {
    kill,
    killerStance: ks,
    killerLean: kv.lean,
    victimStance: vs,
    zoom: kv.zoom,
    dist,
    angleChest,
    angleTarget,
    impliedHeight,
    impliedLateral,
    dz: vp[2] - kp[2],
  };
}

export function percentile(xs: number[], p: number): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return Number.NaN;
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

/** Weighted median (weights ≥ 0). */
export function weightedMedian(xs: number[], ws: number[]): number {
  const idx = xs.map((_, i) => i).filter((i) => Number.isFinite(xs[i]) && ws[i] > 0);
  if (!idx.length) return Number.NaN;
  idx.sort((a, b) => xs[a] - xs[b]);
  const total = idx.reduce((s, i) => s + ws[i], 0);
  let acc = 0;
  for (const i of idx) {
    acc += ws[i];
    if (acc >= total / 2) return xs[i];
  }
  return xs[idx[idx.length - 1]];
}

export interface EyeCalibration {
  model: EyeModel;
  /**
   * Per killer stance: kills used, how the height was obtained, the median aim error at that height
   * and the median implied eye height (diagnostic).
   */
  perStance: { n: number; source: 'anchor' | 'grid' | 'prior'; medianAngle: number; impliedMedian: number }[];
  /** Per lean state: kills used and the weighted median implied lateral offset. */
  perLean: { n: number; median: number }[];
}

/** Bind-pose Head bone height (characters.md §3): the absolute anchor for standing victims. */
export const HEAD_BONE_Z = 1.641;

/** A kill pair whose geometry can be re-evaluated under a new eye model. */
export interface KillPair {
  killer: PlayerTrack;
  victim: PlayerTrack;
  kill: KillRef;
}

export function killAimSamples(pairs: KillPair[], eye: EyeModel = DEFAULT_EYE, dt = 0): KillAimSample[] {
  const out: KillAimSample[] = [];
  for (const p of pairs) {
    const s = killAimSample(p.killer, p.victim, p.kill, eye, dt);
    if (s) out.push(s);
  }
  return out;
}

/** Search ranges (m) for the crouch / prone eye height. */
const GRID: Record<1 | 2, [number, number]> = { 1: [0.7, 1.5], 2: [0.2, 0.8] };

/**
 * Estimate eye heights per killer stance and lean offsets from kill pairs.
 *  - Standing eye height is ANCHORED to the bind-pose Head bone (1.641 m). Same-stance kills only
 *    constrain height differences, so an absolute anchor is needed; the implied standing height on the
 *    corpus agrees (diagnostic `impliedMedian`).
 *  - Crouch / prone: 1 cm grid search minimising the median aim error (head for headshots, chest
 *    otherwise) over kills by a killer in that stance, victims' target heights from the same model.
 *  - Lean: 1/d-weighted median of the implied lateral offset per lean state.
 * Kills with an aim error > 15° under the prior (spray transfer, flicks, explosives) are ignored;
 * stances with fewer than `minN` kills keep the prior.
 */
export function calibrateEye(pairs: KillPair[], prior: EyeModel = DEFAULT_EYE, minN = 5): EyeCalibration {
  const height: [number, number, number] = [HEAD_BONE_Z, prior.height[1], prior.height[2]];
  const base = killAimSamples(pairs, { height, lean: [0, 0, 0] });
  const keep = new Set(base.filter((s) => s.angleTarget < 15 && s.dist > 1).map((s) => s.kill));
  const use = pairs.filter((p) => keep.has(p.kill));
  // the killer's stance comes from its own view track only (model-independent): split once
  const stanceOf = new Map(base.map((s) => [s.kill, s.killerStance]));
  const byStance = [0, 1, 2].map((st) => use.filter((p) => stanceOf.get(p.kill) === st));
  const medianFor = (st: number, eye: EyeModel) =>
    percentile(
      killAimSamples(byStance[st], eye).map((s) => s.angleTarget),
      0.5,
    );
  const sources: EyeCalibration['perStance'][number]['source'][] = ['anchor', 'prior', 'prior'];
  for (const st of [1, 2] as const) {
    if (byStance[st].length < minN) continue;
    // crouch is solved first, so prone kills on crouching victims already use the fitted crouch height
    let best = height[st];
    let bestErr = Number.POSITIVE_INFINITY;
    const [lo, hi] = GRID[st];
    for (let h = lo; h <= hi + 1e-9; h += 0.01) {
      const trial: [number, number, number] = [...height];
      trial[st] = h;
      const err = medianFor(st, { height: trial, lean: [0, 0, 0] });
      if (err < bestErr - 1e-9) {
        bestErr = err;
        best = h;
      }
    }
    height[st] = Math.round(best * 100) / 100;
    sources[st] = 'grid';
  }
  const lateral = killAimSamples(use, { height, lean: [0, 0, 0] });
  const perLean = [0, 1, 2].map((l) => {
    const g = lateral.filter((s) => s.killerLean === l);
    return {
      n: g.length,
      median: weightedMedian(
        g.map((s) => s.impliedLateral),
        g.map((s) => 1 / s.dist),
      ),
    };
  });
  const lean = prior.lean.map((x, l) =>
    l > 0 && perLean[l].n >= minN && Number.isFinite(perLean[l].median)
      ? Math.round(perLean[l].median * 100) / 100
      : x,
  ) as [number, number, number];
  const model: EyeModel = { height, lean };
  // diagnostics under the FINAL model (stand kills on crouching victims depend on the crouch fit)
  const perStance = [0, 1, 2].map((st) => ({
    n: byStance[st].length,
    source: sources[st],
    medianAngle: medianFor(st, model),
    impliedMedian: percentile(
      base.filter((s) => keep.has(s.kill) && s.killerStance === st).map((s) => s.impliedHeight),
      0.5,
    ),
  }));
  return { model, perStance, perLean };
}

export interface AimSummary {
  n: number;
  chest: { p50: number; p75: number; p90: number };
  target: { p50: number; p75: number; p90: number };
  under10: number;
}

export function aimSummary(samples: KillAimSample[]): AimSummary {
  const c = samples.map((s) => s.angleChest);
  const t = samples.map((s) => s.angleTarget);
  return {
    n: samples.length,
    chest: { p50: percentile(c, 0.5), p75: percentile(c, 0.75), p90: percentile(c, 0.9) },
    target: { p50: percentile(t, 0.5), p75: percentile(t, 0.75), p90: percentile(t, 0.9) },
    under10: samples.length ? c.filter((x) => x < 10).length / samples.length : 0,
  };
}
