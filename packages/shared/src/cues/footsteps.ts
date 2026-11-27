/**
 * Footstep cues (unit 28).
 *
 * Primary source: foot IK targets (rec-format.md §2.1, local to the pawn root; planted foot z ≈ 0.10, swing
 * peaks ≈ 0.20–0.24). A plant is the local minimum (or start of the floor plateau) of foot z after the
 * foot rose by ≥ `footLift` — a hysteresis detector, robust to plateaus and sensor noise.
 * Fallback (no IK, and IK gaps > 1 s): integration of the travelled distance with a speed- and
 * stance-dependent step length. Categories: prone (stance 2 or DBNO) / crouch / run / walk.
 */
import type { Vec3 } from '../contracts/common';
import type { PlayerTrack } from '../contracts/replay';
import type { SoundCategory } from '../contracts/sound';
import { quatRotate } from '../math/quat';
import { lowerIndex, sampleStep, sampleTrack, sampleVec3 } from '../math/track';
import { type CueContext, emit, firstRecipe, ownBoost, playerQuat } from './context';

export interface FootPlant {
  /** Plant time (s), refined between samples. */
  t: number;
  /** Sample index of the plant (foot position lookup). */
  i: number;
  /** 0 = left, 1 = right. */
  foot: 0 | 1;
}

export interface FootPlantOptions {
  /** Minimum swing height above the planted level (m). Default 0.04. */
  lift?: number;
  /** Minimum time between two plants of the same foot (s). Default 0.18. */
  minInterval?: number;
}

/**
 * Detect foot plants on a foot IK track (`xyz` stride 3, local z at +2).
 * Ground state tracks the lowest z; z > low + lift → swing; during the swing, once z has dropped ≥ lift
 * below the swing peak and stops descending (next z ≥ z − 2 mm) → plant.
 */
export function detectFootPlants(
  times: ArrayLike<number>,
  xyz: ArrayLike<number>,
  foot: 0 | 1 = 0,
  opts: FootPlantOptions = {},
): FootPlant[] {
  const lift = opts.lift ?? 0.04;
  const minIv = opts.minInterval ?? 0.18;
  const n = Math.min(times.length, Math.floor(xyz.length / 3));
  const out: FootPlant[] = [];
  let air = false;
  let low = Number.POSITIVE_INFINITY;
  let peak = Number.NEGATIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  let prevI = -1;
  for (let i = 0; i < n; i++) {
    const z = xyz[i * 3 + 2];
    if (!Number.isFinite(z) || Math.abs(z) > 3) continue;
    if (!air) {
      if (z < low) low = z;
      else if (z > low + lift) {
        air = true;
        peak = z;
      }
    } else if (z > peak) peak = z;
    else if (peak - z >= lift && i + 1 < n) {
      // the track end is not a plant: require a following sample that stops descending
      const zn = xyz[(i + 1) * 3 + 2];
      if (!(zn < z - 0.002)) {
        let t = times[i];
        if (prevI >= 0) {
          const zp = xyz[prevI * 3 + 2];
          const zc = z + 0.01;
          if (zp > zc) t = times[prevI] + ((times[i] - times[prevI]) * (zp - zc)) / (zp - z);
        }
        if (t - last >= minIv) {
          out.push({ t, i, foot });
          last = t;
        }
        air = false;
        low = z;
        peak = Number.NEGATIVE_INFINITY;
      }
    }
    prevI = i;
  }
  return out;
}

/** Step length (m) by speed and stance for the speed-integration fallback (≈ 1.05 m at 3 m/s standing). */
export function stepLength(speed: number, stance: number): number {
  if (stance >= 2) return 0.55;
  if (stance === 1) return Math.max(0.5, Math.min(0.9, 0.45 + 0.15 * speed));
  return Math.max(0.7, Math.min(1.4, 0.6 + 0.15 * speed));
}

interface Step {
  t: number;
  foot: 0 | 1;
  /** Foot position in the pawn-local frame, when known (IK). */
  local?: Vec3;
}

interface PlayerMotion {
  /** Pawn speed (m/s, clamped) for gating and walk/run classification. */
  speedAt(t: number): number;
  stanceAt(t: number): number;
}

/** Window of the position-derived speed (robust to repeated / held position samples). */
const SPEED_WINDOW = 0.12;
/** A horizontal jump larger than this between two samples is a teleport / spawn snap, not walking. */
const TELEPORT = 3;

function motionOf(tr: PlayerTrack, maxSpeed: number): PlayerMotion {
  const view = tr.view;
  const stanceAt = (t: number) => (view?.stance.length ? (sampleStep(view.t, view.stance, t) ?? 0) : 0);
  const clampV = (v: number) => (v > 0 ? Math.min(v, maxSpeed) : 0);
  const tmp = [0];
  if (view?.speed.length && view.t.length) {
    return { speedAt: (t) => clampV(sampleTrack(view.t, view.speed, 1, t, tmp)?.[0] ?? 0), stanceAt };
  }
  // windowed backward difference of the horizontal position: sp[i] = |p[i] − p[j]| / (t[i] − t[j]) with
  // j the latest sample ≥ SPEED_WINDOW before i (or i − 1 across longer gaps)
  const { t, pos } = tr;
  const n = t.length;
  const sp = new Float32Array(n);
  let j = 0;
  for (let i = 1; i < n; i++) {
    while (j + 1 < i && t[i] - t[j + 1] >= SPEED_WINDOW) j++;
    const k = t[i] - t[j] >= SPEED_WINDOW ? j : i - 1;
    const dt = t[i] - t[k];
    if (!(dt > 0)) {
      sp[i] = sp[i - 1];
      continue;
    }
    const d = Math.hypot(pos[i * 3] - pos[k * 3], pos[i * 3 + 1] - pos[k * 3 + 1]);
    sp[i] = d > TELEPORT ? sp[i - 1] : d / dt;
  }
  return { speedAt: (x) => clampV(sampleTrack(t, sp, 1, x, tmp, { maxGap: 0.3 })?.[0] ?? 0), stanceAt };
}

/**
 * Steps from the travelled distance: horizontal position deltas are integrated and a step is emitted every
 * `stepLength(speed, stance)` metres. Held samples (Δ = 0 then 2Δ) integrate correctly; the accumulator only
 * resets to half a step after ≥ 0.3 s below `minSpeed`.
 */
function distanceSteps(
  tr: PlayerTrack,
  motion: PlayerMotion,
  alive: (t: number) => boolean,
  minSpeed: number,
): Step[] {
  const { t, pos } = tr;
  const out: Step[] = [];
  let acc = 0;
  let still = 0;
  let foot: 0 | 1 = 0;
  for (let i = 1; i < t.length; i++) {
    const t0 = t[i - 1];
    const t1 = t[i];
    const dt = t1 - t0;
    if (!(dt > 0)) continue;
    // no per-interval speed clamp: held samples legitimately give 2Δ in one interval
    let d = Math.hypot(pos[i * 3] - pos[i * 3 - 3], pos[i * 3 + 1] - pos[i * 3 - 2]);
    if (d > TELEPORT) d = 0;
    if (d <= 0 || d / dt < minSpeed || !alive(t1)) {
      still += dt;
      if (still >= 0.3) acc = Math.min(acc, 0.5 * stepLength(minSpeed, motion.stanceAt(t1)));
      continue;
    }
    still = 0;
    // after a long hold the movement happened at the end of the interval
    const ta = dt > 0.25 ? t1 - 0.1 : t0;
    acc += d;
    const len = stepLength(motion.speedAt(t1), motion.stanceAt(t1));
    while (acc >= len) {
      acc -= len;
      out.push({ t: ta + (t1 - ta) * (1 - acc / d), foot });
      foot = foot === 0 ? 1 : 0;
    }
  }
  return out;
}

/** IK plants, plus distance steps where the IK has no plant within ±`gap` s (partial IK coverage). */
function mergeSteps(plants: Step[], est: Step[], gap: number): Step[] {
  if (!plants.length) return est;
  const pt = plants.map((p) => p.t);
  const out = [...plants];
  for (const s of est) {
    const i = lowerIndex(pt, s.t);
    const near = (i >= 0 && s.t - pt[i] <= gap) || (i + 1 < pt.length && pt[i + 1] - s.t <= gap);
    if (!near) out.push(s);
  }
  return out.sort((a, b) => a.t - b.t || a.foot - b.foot);
}

const CAT_CHAIN: Record<string, SoundCategory[]> = {
  prone: ['footstep.prone', 'footstep.crouch', 'footstep.walk'],
  crouch: ['footstep.crouch', 'footstep.walk'],
  run: ['footstep.run', 'footstep.walk'],
  walk: ['footstep.walk', 'footstep.run'],
};
const REF_SPEED: Record<string, number> = { prone: 1.2, crouch: 1.7, run: 4.5, walk: 3 };
/** Distance steps fill IK gaps where no plant is within this many seconds. */
const IK_FILL_GAP = 1;

/** DBNO intervals per player (dbno → revive / death). */
function dbnoIntervals(ctx: CueContext): [number, number][][] {
  const out: [number, number][][] = ctx.round.players.map(() => []);
  const ev = ctx.round.events;
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i];
    if (e.kind !== 'dbno' || !out[e.victim]) continue;
    let end = ctx.deathAt[e.victim] ?? Number.POSITIVE_INFINITY;
    for (let j = i + 1; j < ev.length; j++) {
      const r = ev[j];
      if (r.kind === 'revive' && r.player === e.victim && r.t >= e.t) {
        end = Math.min(end, r.t);
        break;
      }
    }
    out[e.victim].push([e.t, end]);
  }
  return out;
}

/** Landings: the root falls faster than `fallSpeed` and then stops after dropping ≥ `minDrop`. */
function landings(tr: PlayerTrack, fallSpeed: number, minDrop: number): number[] {
  const { t, pos } = tr;
  const out: number[] = [];
  let falling = false;
  let topZ = 0;
  let k = 0; // previous distinct sample (repeated / held positions are skipped)
  for (let i = 1; i < t.length; i++) {
    const held =
      pos[i * 3] === pos[k * 3] && pos[i * 3 + 1] === pos[k * 3 + 1] && pos[i * 3 + 2] === pos[k * 3 + 2];
    const dt = t[i] - t[k];
    if (!(dt > 0) || (held && dt < 0.25)) continue;
    const z0 = pos[k * 3 + 2];
    const z1 = pos[i * 3 + 2];
    const vz = (z1 - z0) / dt;
    if (vz < -fallSpeed && dt < 0.5) {
      if (!falling) topZ = z0;
      falling = true;
    } else if (falling && vz > -0.5) {
      falling = false;
      if (topZ - z0 >= minDrop) out.push(t[k]);
    }
    k = i;
  }
  return out;
}

/** Footstep (+ landing) cues for every player track. */
export function buildFootstepCues(ctx: CueContext): void {
  const { tune } = ctx;
  const dbno = dbnoIntervals(ctx);
  for (const tr of ctx.round.tracks) {
    const p = tr.playerIndex;
    if (tr.t.length < 2) continue;
    const motion = motionOf(tr, tune.maxSpeed);
    const death = ctx.deathAt[p] ?? Number.POSITIVE_INFINITY;
    const spans = tr.presence;
    const present = (t: number) =>
      !spans.length || spans.some((s) => t >= s.start && (s.end === undefined || t < s.end));
    const alive = (t: number) => t < death && present(t);
    const gate = (t: number) => alive(t) && motion.speedAt(t) >= tune.footstepMinSpeed;

    const est = distanceSteps(tr, motion, alive, tune.footstepMinSpeed);
    let steps: Step[] = est;
    const ik = tr.ik;
    if (ik && ik.t.length > 8) {
      const plants: Step[] = [];
      for (const [foot, xyz] of [
        [0, ik.lFoot],
        [1, ik.rFoot],
      ] as const) {
        for (const pl of detectFootPlants(ik.t, xyz, foot, {
          lift: tune.footLift,
          minInterval: tune.footMinInterval,
        })) {
          if (!gate(pl.t)) continue;
          plants.push({ t: pl.t, foot, local: [xyz[pl.i * 3], xyz[pl.i * 3 + 1], xyz[pl.i * 3 + 2]] });
        }
      }
      steps = mergeSteps(plants, est, IK_FILL_GAP);
    }

    const boost = ownBoost(ctx, p);
    const dIv = dbno[p] ?? [];
    let n = 0;
    let lastT = Number.NEGATIVE_INFINITY;
    for (const s of steps) {
      if (s.t - lastT < tune.stepMinGap) continue;
      lastT = s.t;
      const v = motion.speedAt(s.t);
      const down = dIv.some(([a, b]) => s.t >= a && s.t < b);
      const st = down ? 2 : motion.stanceAt(s.t);
      const cls = st >= 2 ? 'prone' : st === 1 ? 'crouch' : v >= tune.runSpeed ? 'run' : 'walk';
      const recipe = firstRecipe(ctx, CAT_CHAIN[cls], n++);
      if (!recipe) continue;
      const root = sampleVec3(tr.t, tr.pos, s.t);
      if (!root) continue;
      const local: Vec3 = s.local ?? [s.foot === 0 ? -0.12 : 0.12, 0, 0.1];
      const off = quatRotate(playerQuat(tr, s.t), local);
      const gainDb = Math.max(-6, Math.min(3, 10 * Math.log10(Math.max(0.2, v) / REF_SPEED[cls])));
      emit(
        ctx,
        {
          t: s.t,
          kind: 'footstep',
          recipe,
          playerIndex: p,
          pos: [root[0] + off[0], root[1] + off[1], root[2] + off[2]],
          gainDb: Math.round(gainDb * 10) / 10,
        },
        boost,
      );
    }

    const land = firstRecipe(ctx, ['footstep.land', 'footstep.run', 'footstep.walk']);
    if (land) {
      for (const t of landings(tr, tune.landFallSpeed, tune.landMinDrop)) {
        if (!alive(t)) continue;
        const root = sampleVec3(tr.t, tr.pos, t);
        if (root) emit(ctx, { t, kind: 'footstep', recipe: land, playerIndex: p, pos: root }, boost);
      }
    }
  }
}
