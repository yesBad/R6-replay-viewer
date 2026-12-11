/**
 * ViewSampler: what a player's eyes saw at time t, computed straight from RoundData tracks.
 *
 * Everything is a pure function of (round, player, t, options), with no per-frame filter state, so
 * paused frames, seeks and screenshots are deterministic and the smoothing adds **no lag** (the
 * replay is known in advance, so the smoothing window is centred on t).
 *
 *   feet   centripetal Catmull-Rom through the position samples + hold rule + 3 m teleport cut
 *   eye    feet + up·h(stance, DBNO) (eased) + lean offset (eased; 0.20 m sideways and 5 cm down standing,
 *          0.13 m crouched, none prone), averaged over a centred binomial window of
 *          `settings.camera.eyeSmoothingMs`
 *   q      view quaternion, slerp + hold rule; the lean roll is NOT in the replay quaternion (unit 03),
 *          so it is synthesised from the lean value (0 none, 1 left, 2 right)
 *   fov    vertical `settings.camera.fovDeg` × the ADS zoom factor (see fov.ts)
 *   dead   killcam-style hold: the eye drops to the floor and turns towards the killer
 *   dbno   eye eased down to DBNO_EYE while down, back up on revive
 *   device drone/camera POV from the DeviceSnapshot pose + possession look angles (deviceView.ts)
 */
import {
  angleDelta,
  type DeviceKind,
  type DeviceSnapshot,
  type GameEvent,
  lerpAngle,
  lowerIndex,
  type PlayerTrack,
  type Quat,
  quatFromYawPitch,
  quatMultiply,
  quatRotate,
  type RoundData,
  sampleStep,
  type U64,
  type Vec3,
  type ViewState,
  yawPitchFromQuat,
} from '@r6/shared';
import { rappelAt, rappelEye } from '../characters/rappelState';
import {
  buildEaseKeys,
  type EaseKey,
  type EaseKeys,
  easeOutCubic,
  evalEaseKeys,
  type HoldRule,
  holdFactor,
  nominalTick,
  SMOOTH_TAPS,
  SMOOTH_WEIGHTS,
  sampleQuatHold,
  sampleScalarHold,
  sampleVec3Smooth,
  smoothstep,
} from './curves';
import {
  type DeviceViewKind,
  DRONE_EYE_LEGACY,
  deviceFov,
  deviceLens,
  devicePose,
  deviceViewFlags,
} from './deviceView';
import { zoomToFov } from './fov';

/**
 * Eye height above feet by stance (0 stand, 1 crouch, 2 prone). Calibrated by unit 03 from 211 real
 * kills (median kill-aim error 2.36°); prone is low confidence (12 kills).
 */
export const EYE_HEIGHT = [1.64, 1.23, 0.66] as const;
/**
 * Eye offset at full lean per stance (stand, crouch, prone): sideways along the view's right vector and
 * downwards (m). Calibrated on the real maps (scripts/accuracy/lean-sweep.ts: 5 corpus maps, 191 kills
 * by a leaning killer): the eye → victim ray is clear of the map most often at ≈0.20 m standing and
 * ≈0.13 m crouched (0 m: 46 % → 62 % clear), while short-range kill aim stays within ≈0.3° of its best.
 * Siege has no prone lean.
 */
export const LEAN_LATERAL = [0.2, 0.13, 0] as const;
export const LEAN_DROP = [0.05, 0, 0] as const;
/** Standing full-lean sideways offset per side (m). */
export const LEAN_OFFSETS = { left: LEAN_LATERAL[0], right: LEAN_LATERAL[0] } as const;
/** Standing full-lean sideways offset magnitude (m). */
export const LEAN_OFFSET = LEAN_LATERAL[0];

/** Piecewise-linear value over the stance eye heights (prone → crouch → stand), clamped. */
function byEyeHeight(h: number, v: readonly number[]): number {
  const [hs, hc, hp] = [EYE_HEIGHT[0], EYE_HEIGHT[1], EYE_HEIGHT[2]];
  if (!(h > hp)) return v[2];
  if (h >= hs) return v[0];
  if (h >= hc) return v[1] + ((v[0] - v[1]) * (h - hc)) / (hs - hc);
  return v[2] + ((v[1] - v[2]) * (h - hp)) / (hc - hp);
}

/**
 * Signed sideways offset (m, + = right) for an eased lean amount (−1 left … +1 right) at an eye height
 * (default standing); stance transitions blend between the per-stance values.
 */
export function leanOffsetMeters(amount: number, eyeH: number = EYE_HEIGHT[0]): number {
  return amount * byEyeHeight(eyeH, CAMERA_TUNING.leanLateral);
}

/** Eye drop (m, ≥ 0) for an eased lean amount at an eye height. */
export function leanDropMeters(amount: number, eyeH: number = EYE_HEIGHT[0]): number {
  return Math.abs(amount) * byEyeHeight(eyeH, CAMERA_TUNING.leanDrop);
}

/**
 * How `view.lean` is read. 'classic' = 0 none / 1 left / 2 right (rec-format.md §2.2), verified on real
 * replays: lean is 0 in 91 % of sprinting samples (Siege cancels lean while sprinting), 1/2 dominate
 * while aiming, and the map line-of-sight sweep puts 1 on the left and 2 on the right. 'auto' (the
 * earlier hedge) only applies the classic mapping on tracks where 0 is the common value.
 */
export type LeanMode = 'auto' | 'classic' | 'off';

export function eyeHeight(stance: number): number {
  return EYE_HEIGHT[Math.max(0, Math.min(2, Math.round(stance)))] ?? EYE_HEIGHT[0];
}

/** Tunables (seconds, metres, radians). Exported so calibration (unit 03) can adjust them in one place. */
export const CAMERA_TUNING = {
  /** Hold rule threshold for positions / rotations (s); the effective value is max(this, 4 ticks). */
  holdGap: 0.25,
  /** Position steps longer than this are teleports (m). */
  cutDist: 3,
  /** Stance transition durations [from][to] (s). */
  stanceDur: [
    [0, 0.25, 0.8],
    [0.25, 0, 0.6],
    [0.8, 0.6, 0],
  ] as readonly (readonly number[])[],
  dbnoEye: 0.35,
  dbnoDur: 0.5,
  reviveDur: 0.7,
  leanDur: 0.18,
  leanMode: 'classic' as LeanMode,
  /** Full-lean sideways offset per stance (m), see LEAN_LATERAL. */
  leanLateral: [...LEAN_LATERAL] as number[],
  /** Full-lean eye drop per stance (m), see LEAN_DROP. */
  leanDrop: [...LEAN_DROP] as number[],
  /** 'auto': the classic mapping needs at least this share of lean = 0 samples. */
  leanNeutralShare: 0.5,
  /** Lean states shorter than this (s) are ignored (no flicker). */
  leanMinHold: 0.12,
  /** Roll synthesised at full lean (6.5°, + = right lean, head top towards +right). */
  leanRoll: 0.113,
  /** A quaternion roll above this means the data already carries it: no synthetic roll (1.5°). */
  leanRollMin: 0.026,
  /** Death cam: hold before auto-follow (s), fall time, final eye height, turn delay/duration, roll. */
  deathHold: 3,
  deathFall: 0.7,
  deathEye: 0.3,
  deathTurnDelay: 0.25,
  deathTurn: 0.9,
  deathRoll: 0.2,
  /** Zoom smoothing window (s). */
  zoomSmooth: 0.1,
  /** Drone camera height above the drone origin in the unit 25 model (m); unit 128 uses the lens bone. */
  droneEye: DRONE_EYE_LEGACY,
};

export interface ViewSamplerOptions {
  /** Base vertical FOV (deg), `settings.camera.fovDeg`. */
  fovDeg: number;
  /** Centred eye smoothing window (ms), `settings.camera.eyeSmoothingMs`. */
  eyeSmoothingMs: number;
}

export interface LifeState {
  alive: boolean;
  dbno: boolean;
  /** Seconds since death (when dead). */
  deadFor?: number;
}

/** ViewState plus the intermediate values controllers need. */
export interface SampledView extends ViewState {
  /** Smoothed feet position (replay frame). */
  feet: Vec3;
  /** Eased eye height above the feet. */
  eyeHeight: number;
  /** Lean offset already contained in `eye`. */
  leanOffset: Vec3;
  /** Eased lean amount −1 (left) … +1 (right). */
  leanAmount: number;
  deathT?: number;
  killer?: number;
  deadFor?: number;
  device?: { entityId: U64; kind: DeviceKind };
}

interface Span {
  start: number;
  end: number;
}

interface PlayerCache {
  track: PlayerTrack;
  posRule: HoldRule;
  rotRule: HoldRule;
  height: EaseKeys;
  lean: EaseKeys;
  dbno: Span[];
  deathT?: number;
  killer?: number;
}

/** Classic lean value → side: 1 left (−1), 2 right (+1), else none. */
const leanSide = (v: number): number => (v === 1 ? -1 : v === 2 ? 1 : 0);

/**
 * Eased lean keys from a view track: ignores states shorter than `leanMinHold` and, in 'auto' mode,
 * tracks where 0 is not the common neutral value (the lean field then does not clearly mean left/right).
 */
export function leanKeys(
  t: ArrayLike<number>,
  lean: ArrayLike<number>,
  mode: LeanMode = CAMERA_TUNING.leanMode,
): { initial: number; keys: EaseKey[]; active: boolean } {
  const n = Math.min(t.length, lean.length);
  if (!n || mode === 'off') return { initial: 0, keys: [], active: false };
  if (mode === 'auto') {
    let zeros = 0;
    for (let k = 0; k < n; k++) if (lean[k] === 0) zeros++;
    if (zeros < CAMERA_TUNING.leanNeutralShare * n) return { initial: 0, keys: [], active: false };
  }
  // runs of constant side
  const runs: { t: number; side: number }[] = [{ t: t[0], side: leanSide(lean[0]) }];
  for (let k = 1; k < n; k++) {
    const side = leanSide(lean[k]);
    if (side !== runs[runs.length - 1].side) runs.push({ t: t[k], side });
  }
  // drop blips (except the last run), merging into the run before
  const kept: { t: number; side: number }[] = [];
  for (let r = 0; r < runs.length; r++) {
    const dur = r + 1 < runs.length ? runs[r + 1].t - runs[r].t : Number.POSITIVE_INFINITY;
    if (dur < CAMERA_TUNING.leanMinHold && kept.length) continue;
    if (kept.length && kept[kept.length - 1].side === runs[r].side) continue;
    kept.push(runs[r]);
  }
  return {
    initial: kept[0]?.side ?? 0,
    keys: kept.slice(1).map((r) => ({ t: r.t, target: r.side, dur: CAMERA_TUNING.leanDur })),
    active: true,
  };
}

function mergeSpans(spans: Span[]): Span[] {
  const s = spans.filter((x) => x.end > x.start).sort((a, b) => a.start - b.start);
  const out: Span[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.start <= last.end) last.end = Math.max(last.end, x.end);
    else out.push({ ...x });
  }
  return out;
}

function listFor<K, V>(m: Map<K, V[]>, k: K): V[] {
  let l = m.get(k);
  if (!l) {
    l = [];
    m.set(k, l);
  }
  return l;
}

function inSpans(spans: Span[], t: number): Span | undefined {
  for (const s of spans) if (t >= s.start && t < s.end) return s;
  return undefined;
}

/** Horizontal right vector of a view (yaw only) and the quaternion's roll about its forward axis. */
function yawFrame(q: Readonly<Quat>): { yaw: number; pitch: number; right: Vec3; roll: number } {
  const f = quatRotate(q, [0, 1, 0]);
  const h = Math.hypot(f[0], f[1]);
  let right: Vec3;
  let yaw: number;
  if (h > 1e-3) {
    yaw = Math.atan2(-f[0], f[1]);
    right = [Math.cos(yaw), Math.sin(yaw), 0];
  } else {
    const r = quatRotate(q, [1, 0, 0]);
    const l = Math.hypot(r[0], r[1]) || 1;
    right = [r[0] / l, r[1] / l, 0];
    yaw = Math.atan2(right[1], right[0]);
  }
  const up = quatRotate(q, [0, 0, 1]);
  const roll = Math.asin(Math.max(-1, Math.min(1, up[0] * right[0] + up[1] * right[1])));
  return { yaw, pitch: Math.asin(Math.max(-1, Math.min(1, f[2]))), right, roll };
}

export class ViewSampler {
  readonly round: RoundData;
  private players = new Map<number, PlayerCache>();

  constructor(round: RoundData) {
    this.round = round;
    const deaths = new Map<number, { t: number; killer?: number }>();
    const dbno = new Map<number, Span[]>();
    const open = new Map<number, number>();
    const events: GameEvent[] = [...round.events].sort((a, b) => a.t - b.t);
    for (const e of events) {
      if (e.kind === 'kill' || e.kind === 'death') {
        if (!deaths.has(e.victim))
          deaths.set(e.victim, { t: e.t, killer: e.kind === 'kill' ? e.killer : undefined });
        const o = open.get(e.victim);
        if (o !== undefined) {
          listFor(dbno, e.victim).push({ start: o, end: e.t });
          open.delete(e.victim);
        }
      } else if (e.kind === 'dbno') {
        if (!open.has(e.victim)) open.set(e.victim, e.t);
      } else if (e.kind === 'revive') {
        const o = open.get(e.player);
        if (o !== undefined) {
          listFor(dbno, e.player).push({ start: o, end: e.t });
          open.delete(e.player);
        }
      }
    }
    for (const [p, o] of open) {
      listFor(dbno, p).push({ start: o, end: Number.POSITIVE_INFINITY });
    }
    // health-track DBNO flags (unit 04) complement the events
    for (const h of round.health ?? []) {
      if (h.playerIndex === undefined || !h.dbno?.length) continue;
      let start: number | undefined;
      const list = listFor(dbno, h.playerIndex);
      for (let k = 0; k < h.t.length; k++) {
        if (h.dbno[k] && start === undefined) start = h.t[k];
        else if (!h.dbno[k] && start !== undefined) {
          list.push({ start, end: h.t[k] });
          start = undefined;
        }
      }
      if (start !== undefined) {
        const d = deaths.get(h.playerIndex)?.t ?? Number.POSITIVE_INFINITY;
        list.push({ start, end: d });
      }
    }

    for (const tr of round.tracks) {
      if (!tr) continue;
      const idx = tr.playerIndex;
      const spans = mergeSpans(dbno.get(idx) ?? []);
      const posTick = nominalTick(tr.t);
      const view = tr.view;
      const rotTick = view?.t.length ? nominalTick(view.t) : nominalTick(tr.bodyT);
      const tune = CAMERA_TUNING;
      // stance → eye height keys (overridden while DBNO)
      const hKeys: EaseKey[] = [];
      let initialStance = 0;
      if (view?.t.length) {
        initialStance = view.stance[0] ?? 0;
        for (let s = 1; s < view.t.length; s++) {
          const a = view.stance[s - 1];
          const b = view.stance[s];
          if (a !== b && !inSpans(spans, view.t[s])) {
            const from = Math.max(0, Math.min(2, a));
            const to = Math.max(0, Math.min(2, b));
            hKeys.push({ t: view.t[s], target: eyeHeight(b), dur: tune.stanceDur[from]?.[to] ?? 0.3 });
          }
        }
      }
      const lean = view?.t.length ? leanKeys(view.t, view.lean) : { initial: 0, keys: [], active: false };
      // no lean while DBNO
      const lKeys = lean.keys.filter((k) => !inSpans(spans, k.t));
      for (const sp of spans) {
        hKeys.push({ t: sp.start, target: tune.dbnoEye, dur: tune.dbnoDur });
        if (lean.active) {
          lKeys.push({ t: sp.start, target: 0, dur: tune.leanDur });
          if (Number.isFinite(sp.end) && view?.t.length) {
            const v = sampleStep(view.t, view.lean, sp.end) ?? 0;
            lKeys.push({ t: sp.end, target: leanSide(v), dur: tune.leanDur });
          }
        }
        if (Number.isFinite(sp.end)) {
          const st = view?.t.length ? (sampleStep(view.t, view.stance, sp.end) ?? 0) : 0;
          hKeys.push({ t: sp.end, target: eyeHeight(st), dur: tune.reviveDur });
        }
      }
      const death = deaths.get(idx);
      this.players.set(idx, {
        track: tr,
        posRule: { holdGap: Math.max(tune.holdGap, 4 * posTick), tick: posTick, cutDist: tune.cutDist },
        rotRule: { holdGap: Math.max(tune.holdGap, 4 * rotTick), tick: rotTick },
        height: buildEaseKeys(eyeHeight(initialStance), hKeys),
        lean: buildEaseKeys(lean.initial, lKeys),
        dbno: spans,
        deathT: death?.t,
        killer: death?.killer,
      });
    }
  }

  has(index: number): boolean {
    return !!this.players.get(index)?.track.t.length;
  }

  /** Death time and killer of a player (from kill/death events). */
  death(index: number): { t: number; killer?: number } | undefined {
    const c = this.players.get(index);
    return c?.deathT !== undefined ? { t: c.deathT, killer: c.killer } : undefined;
  }

  /** Life state at t derived from the round's events (used when no snapshot is given). */
  lifeAt(index: number, t: number): LifeState {
    const c = this.players.get(index);
    if (!c) return { alive: true, dbno: false };
    if (c.deathT !== undefined && t >= c.deathT) return { alive: false, dbno: false, deadFor: t - c.deathT };
    return { alive: true, dbno: !!inSpans(c.dbno, t) };
  }

  /** Device the player views at t (possession 0x100), if any. */
  viewingAt(index: number, t: number): U64 | undefined {
    const v = this.players.get(index)?.track.viewing;
    return v?.find((s) => t >= s.start && (s.end === undefined || t < s.end))?.entityId;
  }

  /** Devices the player viewed up to t, most recent first (possession spans). */
  viewedBefore(index: number, t: number): U64[] {
    const v = this.players.get(index)?.track.viewing ?? [];
    return v
      .filter((s) => s.start <= t)
      .sort((a, b) => b.start - a.start)
      .map((s) => s.entityId);
  }

  /** Feet position (no window smoothing). */
  feetAt(index: number, t: number, out: Vec3 = [0, 0, 0]): Vec3 | null {
    const c = this.players.get(index);
    if (!c) return null;
    return sampleVec3Smooth(c.track.t, c.track.pos, t, c.posRule, out);
  }

  /** View quaternion (slerp + hold rule), body quaternion when there is no view track. */
  viewQAt(index: number, t: number, out: Quat = [0, 0, 0, 1]): Quat | null {
    const c = this.players.get(index);
    if (!c) return null;
    const v = c.track.view;
    if (v?.t.length) return sampleQuatHold(v.t, v.q, t, c.rotRule, out);
    if (c.track.bodyT.length) return sampleQuatHold(c.track.bodyT, c.track.bodyQ, t, c.rotRule, out);
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    return out;
  }

  /** Eased eye height above the feet at t. */
  eyeHeightAt(index: number, t: number): number {
    const c = this.players.get(index);
    return c ? evalEaseKeys(c.height, t) : EYE_HEIGHT[0];
  }

  /** Eased lean amount at t (−1..1). */
  leanAt(index: number, t: number): number {
    const c = this.players.get(index);
    return c ? evalEaseKeys(c.lean, t) : 0;
  }

  /** Unsmoothed eye at t (feet + height + lean; unit 127: the hanging body's eye on a rope). */
  rawEye(index: number, t: number, out: Vec3 = [0, 0, 0]): Vec3 | null {
    const feet = this.feetAt(index, t, out);
    if (!feet) return null;
    const rp = rappelAt(this.players.get(index)?.track, t);
    const root: Vec3 | null = rp ? [feet[0], feet[1], feet[2]] : null;
    const q = this.viewQAt(index, t) ?? [0, 0, 0, 1];
    const { right } = yawFrame(q);
    const h = this.eyeHeightAt(index, t);
    const la = this.leanAt(index, t);
    const l = leanOffsetMeters(la, h);
    feet[0] += right[0] * l;
    feet[1] += right[1] * l;
    feet[2] += h - leanDropMeters(la, h);
    if (rp && root) rappelEye(rp, root, feet);
    return feet;
  }

  /** Smoothed ADS zoom multiplier at t. */
  zoomAt(index: number, t: number): number {
    const c = this.players.get(index);
    const v = c?.track.view;
    if (!c || !v?.t.length) return 1;
    let z = 0;
    for (let k = 0; k < SMOOTH_TAPS.length; k++) {
      const s = sampleScalarHold(v.t, v.zoom, t + SMOOTH_TAPS[k] * CAMERA_TUNING.zoomSmooth, c.rotRule) ?? 1;
      z += SMOOTH_WEIGHTS[k] * (Number.isFinite(s) && s > 0 ? s : 1);
    }
    return z;
  }

  /** Possession look angles (radians) at t within the current viewing span. */
  lookAnglesAt(index: number, t: number): { yaw: number; pitch: number } | undefined {
    const c = this.players.get(index);
    const la = c?.track.lookAngles;
    if (!c || !la?.t.length) return undefined;
    // look angles only mean something while a device is being viewed
    const span = c.track.viewing?.find((s) => t >= s.start && (s.end === undefined || t < s.end));
    if (!span) return undefined;
    const from = span.start - 1e-3;
    const i = lowerIndex(la.t, t);
    if (i < 0 || la.t[i] < from) {
      // no sample yet in this span: take the first one inside it
      const j = i + 1;
      if (j >= la.t.length || la.t[j] < from || (span.end !== undefined && la.t[j] >= span.end))
        return undefined;
      return { yaw: la.yaw[j], pitch: la.pitch[j] };
    }
    // hold the last sample of this span instead of blending towards the next span's first sample
    if (i >= la.t.length - 1 || (span.end !== undefined && la.t[i + 1] >= span.end)) {
      return { yaw: la.yaw[i], pitch: la.pitch[i] };
    }
    const u = holdFactor(t, la.t[i], la.t[i + 1], c.rotRule);
    return {
      yaw: lerpAngle(la.yaw[i], la.yaw[i + 1], u),
      pitch: la.pitch[i] + (la.pitch[i + 1] - la.pitch[i]) * u,
    };
  }

  /**
   * The player's own view at t (pawn / DBNO / death cam). `life` (from the SceneSnapshot) overrides the
   * event-derived alive/DBNO state so the camera agrees with the HUD.
   */
  sample(index: number, t: number, opts: ViewSamplerOptions, life?: LifeState): SampledView | null {
    const c = this.players.get(index);
    if (!c?.track.t.length) return null;
    const st = life ?? this.lifeAt(index, t);
    if (!st.alive) {
      const deathT = st.deadFor !== undefined ? t - st.deadFor : (c.deathT ?? t);
      return this.deathCam(index, t, deathT, opts);
    }
    return this.alive(index, t, opts, st.dbno);
  }

  private alive(index: number, t: number, opts: ViewSamplerOptions, dbno: boolean): SampledView | null {
    const c = this.players.get(index);
    if (!c) return null;
    const track = c.track;
    const view = track.view;
    const w = Math.max(0, Math.min(0.5, (opts.eyeSmoothingMs || 0) / 1000));
    const feet: Vec3 = [0, 0, 0];
    const lean: Vec3 = [0, 0, 0];
    const tmp: Vec3 = [0, 0, 0];
    const tq: Quat = [0, 0, 0, 1];
    let height = 0;
    let leanAmount = 0;
    const forcedDbno = dbno && !inSpans(c.dbno, t);
    const taps = w > 0 ? SMOOTH_TAPS.length : 1;
    for (let k = 0; k < taps; k++) {
      const wt = w > 0 ? SMOOTH_WEIGHTS[k] : 1;
      let tt = w > 0 ? t + SMOOTH_TAPS[k] * w : t;
      if (c.deathT !== undefined && tt >= c.deathT) tt = Math.min(t, c.deathT - 1e-3);
      sampleVec3Smooth(track.t, track.pos, tt, c.posRule, tmp);
      feet[0] += tmp[0] * wt;
      feet[1] += tmp[1] * wt;
      feet[2] += tmp[2] * wt;
      const h = forcedDbno ? CAMERA_TUNING.dbnoEye : evalEaseKeys(c.height, tt);
      height += h * wt;
      const la = evalEaseKeys(c.lean, tt);
      leanAmount += la * wt;
      if (la !== 0) {
        const { right } = yawFrame(this.viewQAt(index, tt, tq) ?? tq);
        const m = leanOffsetMeters(la, h) * wt;
        lean[0] += right[0] * m;
        lean[1] += right[1] * m;
        lean[2] -= leanDropMeters(la, h) * wt;
      }
    }
    const eye: Vec3 = [feet[0] + lean[0], feet[1] + lean[1], feet[2] + height + lean[2]];
    // unit 127: on a rope the eye hangs with the body (feet + height would put it in the wall)
    const rp = rappelAt(track, t);
    if (rp) rappelEye(rp, feet, eye);

    let q = this.viewQAt(index, t) ?? ([0, 0, 0, 1] as Quat);
    if (Math.abs(leanAmount) > 0.01) {
      // the replay quaternion carries no lean roll (unit 03): rotate about the local forward axis,
      // + = right lean (head top towards +right). Skip if a decoder ever delivers the roll itself.
      const { roll } = yawFrame(q);
      if (Math.abs(roll) < CAMERA_TUNING.leanRollMin) {
        const r = (leanAmount * CAMERA_TUNING.leanRoll) / 2;
        q = quatMultiply(q, [0, Math.sin(r), 0, Math.cos(r)]);
      }
    }
    const zoom = this.zoomAt(index, t);
    const stance = view?.t.length ? (sampleStep(view.t, view.stance, t) ?? 0) : 0;
    const leanRaw = view?.t.length ? (sampleStep(view.t, view.lean, t) ?? 0) : 0;
    return {
      playerIndex: index,
      eye,
      q,
      fovDeg: zoomToFov(opts.fovDeg, zoom),
      mode: dbno ? 'dbno' : 'pawn',
      stance,
      lean: leanRaw,
      zoom,
      viewing: this.viewingAt(index, t),
      alive: true,
      feet,
      eyeHeight: height,
      leanOffset: lean,
      leanAmount,
      deathT: c.deathT,
      killer: c.killer,
    };
  }

  /** Killcam-style hold: frozen at the death spot, eye falls to the floor, turns to face the killer. */
  private deathCam(index: number, t: number, deathT: number, opts: ViewSamplerOptions): SampledView | null {
    const c = this.players.get(index);
    const base = this.alive(index, deathT - 1e-3, opts, !!c && !!inSpans(c.dbno, deathT - 1e-3));
    if (!base || !c) return null;
    const tune = CAMERA_TUNING;
    const d = Math.max(0, t - deathT);
    const fall = easeOutCubic(d / tune.deathFall);
    const eye: Vec3 = [
      base.eye[0],
      base.eye[1],
      base.eye[2] + (base.feet[2] + tune.deathEye - base.eye[2]) * fall,
    ];
    const yp = yawPitchFromQuat(base.q);
    let yaw = yp.yaw;
    let pitch = yp.pitch;
    const killer = c.killer;
    let tYaw = yaw;
    let tPitch = Math.min(pitch, -0.3);
    if (killer !== undefined && killer !== index && this.has(killer)) {
      const kd = this.players.get(killer)?.deathT;
      const kt = kd !== undefined ? Math.min(t, kd - 1e-3) : t;
      const k = this.rawEye(killer, kt);
      if (k) {
        const dx = k[0] - eye[0];
        const dy = k[1] - eye[1];
        const dz = k[2] - eye[2];
        if (Math.hypot(dx, dy) > 0.3) {
          tYaw = Math.atan2(-dx, dy);
          tPitch = Math.atan2(dz, Math.hypot(dx, dy));
        }
      }
    }
    const turn = smoothstep((d - tune.deathTurnDelay) / tune.deathTurn);
    yaw = lerpAngle(yaw, tYaw, turn);
    pitch = pitch + (tPitch - pitch) * turn;
    const q = quatFromYawPitch(yaw, pitch, tune.deathRoll * fall);
    return {
      ...base,
      eye,
      q,
      fovDeg: zoomToFov(opts.fovDeg, 1),
      mode: 'dead',
      zoom: 1,
      lean: 0,
      alive: false,
      viewing: this.viewingAt(index, t),
      leanOffset: [0, 0, 0],
      leanAmount: 0,
      eyeHeight: eye[2] - base.feet[2],
      deathT,
      killer,
      deadFor: d,
    };
  }

  /**
   * Device POV (drone / camera / Black Eye) for the player viewing `device` (unit 128, ./deviceView.ts):
   *  - drone: drone yaw (its quaternion) + possession look yaw (unit 152) × look pitch, eye at the drone's lens
   *    (≈ 6 cm above the floor)
   *  - map security camera: mount orientation × Rz(look yaw) × Rx(look pitch), eye in the dome below the mount
   *  - Black Eye / placed gadget camera: gravity-aligned gimbal around the device's +Z (out of the surface)
   * The eye is on the model's own lens bone once the model is loaded (unit 152; a turret's lens turns with its
   * head), else on the per-kind lens offsets.
   */
  sampleDevice(
    index: number,
    t: number,
    device: DeviceSnapshot,
    opts: ViewSamplerOptions,
    life?: LifeState,
  ): SampledView {
    const st = life ?? this.lifeAt(index, t);
    const look = this.lookAnglesAt(index, t);
    const pose = deviceViewFlags.model
      ? this.devicePoseAt(index, t, device, look)
      : this.legacyDevicePose(index, t, device, look);
    const fov = deviceViewFlags.model ? deviceFov(this.deviceViewKind(device), opts.fovDeg) : opts.fovDeg;
    const { eye, q } = pose;
    const lift = eye[2] - device.pos[2];
    const c = this.players.get(index);
    const view = c?.track.view;
    return {
      playerIndex: index,
      eye,
      q,
      fovDeg: zoomToFov(fov, 1),
      mode: 'device',
      stance: view?.t.length ? (sampleStep(view.t, view.stance, t) ?? 0) : 0,
      lean: 0,
      zoom: 1,
      viewing: device.entityId,
      alive: st.alive,
      feet: [device.pos[0], device.pos[1], device.pos[2]],
      eyeHeight: lift,
      leanOffset: [0, 0, 0],
      leanAmount: 0,
      deathT: c?.deathT,
      killer: c?.killer,
      deadFor: st.deadFor,
      device: { entityId: device.entityId, kind: device.kind },
    };
  }

  /** How a device is looked through (unit 128): map security camera, placed gadget camera, Black Eye, drone. */
  deviceViewKind(device: Pick<DeviceSnapshot, 'entityId' | 'kind'>): DeviceViewKind {
    switch (device.kind) {
      case 'drone':
        return 'drone';
      case 'blackEye':
        return 'blackEye';
      case 'camera':
        return this.mapCameras().has(device.entityId) ? 'security' : 'gadgetCamera';
      default:
        return 'other';
    }
  }

  private mapCams?: Set<U64>;
  private assetUids?: Map<U64, U64>;

  /** Drone moved further than this (m) or turned more than DRONE_PARK_TURN since a look sample: not parked. */
  static readonly DRONE_PARK_MOVE = 0.05;
  static readonly DRONE_PARK_TURN = (2 * Math.PI) / 180;

  /**
   * Unit 152: the drone has not moved or turned between the player's look sample held at t (within the viewing
   * span) and t. Look samples come only while a drone is parked, so a pan from before it drove off is stale.
   */
  parkedSinceLook(index: number, t: number, entityId: U64): boolean {
    const la = this.players.get(index)?.track.lookAngles;
    if (!la?.t.length) return false;
    const i = lowerIndex(la.t, t);
    const span = this.players
      .get(index)
      ?.track.viewing?.find((s) => t >= s.start && (s.end === undefined || t < s.end));
    // no sample of this span yet: the first one inside it is used, which is ahead of t
    if (i < 0 || !span || la.t[i] < span.start - 1e-3) return true;
    const tl = la.t[i];
    const d = (this.round.devices ?? []).find(
      (x) => x.entityId === entityId && x.spawn <= t && (x.despawn === undefined || x.despawn > t),
    );
    if (!d?.t.length) return true;
    const a = Math.max(0, lowerIndex(d.t, tl));
    const b = Math.max(0, lowerIndex(d.t, t));
    if (a === b) return true;
    const moved = Math.hypot(
      d.pos[b * 3] - d.pos[a * 3],
      d.pos[b * 3 + 1] - d.pos[a * 3 + 1],
      d.pos[b * 3 + 2] - d.pos[a * 3 + 2],
    );
    if (moved > ViewSampler.DRONE_PARK_MOVE) return false;
    if (!d.q) return true;
    const qa: Quat = [d.q[a * 4], d.q[a * 4 + 1], d.q[a * 4 + 2], d.q[a * 4 + 3]];
    const qb: Quat = [d.q[b * 4], d.q[b * 4 + 1], d.q[b * 4 + 2], d.q[b * 4 + 3]];
    const turn = Math.abs(angleDelta(yawPitchFromQuat(qa).yaw, yawPitchFromQuat(qb).yaw));
    return turn <= ViewSampler.DRONE_PARK_TURN;
  }

  /** Spawn resource uid of a device entity (the devices decoder's runtime `assetUid`), for its model's lens. */
  deviceAssetUid(entityId: U64): U64 | undefined {
    if (!this.assetUids) {
      this.assetUids = new Map();
      for (const d of this.round.devices ?? []) {
        const uid = (d as { assetUid?: U64 }).assetUid;
        if (uid && uid !== '0') this.assetUids.set(d.entityId, uid);
      }
    }
    return this.assetUids.get(entityId);
  }

  /** Entity ids of the map security cameras (the decoder's `gadget: 'security_camera'`). */
  private mapCameras(): Set<U64> {
    if (!this.mapCams) {
      this.mapCams = new Set();
      for (const d of this.round.devices ?? [])
        if (d.kind === 'camera' && d.gadget === 'security_camera') this.mapCams.add(d.entityId);
    }
    return this.mapCams;
  }

  /** Device eye and view (unit 128 model, ./deviceView.ts). */
  private devicePoseAt(
    index: number,
    t: number,
    device: DeviceSnapshot,
    look: { yaw: number; pitch: number } | undefined,
  ): { eye: Vec3; q: Quat } {
    const kind = this.deviceViewKind(device);
    const dq = device.q;
    const lens = deviceViewFlags.lens ? deviceLens(this.deviceAssetUid(device.entityId)) : undefined;
    if (kind === 'drone') {
      const own = dq ? yawPitchFromQuat(dq) : undefined;
      const fallback = this.viewQAt(index, t);
      const yaw = own?.yaw ?? look?.yaw ?? (fallback ? yawPitchFromQuat(fallback).yaw : 0);
      // unit 152: the look yaw pans the camera on the parked body (without a body heading it is the heading);
      // a pan held from before the drone moved off is dropped
      const lookYaw =
        own && look && deviceViewFlags.droneLookYaw && this.parkedSinceLook(index, t, device.entityId)
          ? look.yaw
          : 0;
      return devicePose(
        kind,
        device.pos,
        dq,
        look,
        { yaw, pitch: look?.pitch ?? own?.pitch ?? 0, lookYaw },
        lens,
      );
    }
    const pose = devicePose(kind, device.pos, dq, look, undefined, lens);
    if (kind === 'other' && !dq) pose.q = this.viewQAt(index, t) ?? pose.q;
    return pose;
  }

  /** The unit 25 device model (`engine.experiment({ deviceViews: false })`). */
  private legacyDevicePose(
    index: number,
    t: number,
    device: DeviceSnapshot,
    look: { yaw: number; pitch: number } | undefined,
  ): { eye: Vec3; q: Quat } {
    const dq = device.q;
    let q: Quat;
    let lift = 0;
    switch (device.kind) {
      case 'drone': {
        lift = DRONE_EYE_LEGACY;
        const own = dq ? yawPitchFromQuat(dq) : undefined;
        const fallback = this.viewQAt(index, t);
        const yaw = own?.yaw ?? look?.yaw ?? (fallback ? yawPitchFromQuat(fallback).yaw : 0);
        q = quatFromYawPitch(yaw, look?.pitch ?? own?.pitch ?? 0);
        break;
      }
      case 'camera': {
        const mount: Quat = dq ? [dq[0], dq[1], dq[2], dq[3]] : [0, 0, 0, 1];
        q = look ? quatMultiply(mount, quatFromYawPitch(look.yaw, look.pitch)) : mount;
        break;
      }
      case 'blackEye':
        q = dq ? [dq[0], dq[1], dq[2], dq[3]] : look ? quatFromYawPitch(look.yaw, look.pitch) : [0, 0, 0, 1];
        break;
      default:
        lift = 0.1;
        q = dq ? [dq[0], dq[1], dq[2], dq[3]] : (this.viewQAt(index, t) ?? [0, 0, 0, 1]);
    }
    return { eye: [device.pos[0], device.pos[1], device.pos[2] + lift], q };
  }
}

const samplers = new WeakMap<RoundData, ViewSampler>();

/** Cached sampler per round object. */
export function getViewSampler(round: RoundData): ViewSampler {
  let s = samplers.get(round);
  if (!s) {
    s = new ViewSampler(round);
    samplers.set(round, s);
  }
  return s;
}
