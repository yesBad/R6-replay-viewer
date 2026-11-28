/**
 * Round → effect timeline (unit 42). Built once per round; every effect is a time-stamped event, and what
 * is drawn at time t is a pure function of (t − event.t), so seeking in either direction is exact.
 *
 * Sources (all replay data, nothing invented):
 *  - device placements (unit 04 `round.devices`) with a known effect (catalog.ts): the detonation is the
 *    placement's despawn, at its resting position; burning gadgets span rest/ignition → despawn;
 *    shot-out map cameras give a destroyed-gadget spark;
 *  - `explosion` events (unit 04) not covered by a classified device → name mapping, else generic;
 *  - `detonate` (bomb) with a position;
 *  - misc `impact` decals (bullet hits: position, normal, decal type) → impact puffs;
 *  - `damage` with a shooter → blood mist at the victim's chest;
 *  - `destruction` (explosion / breach → debris burst; bullet / melee hits → dust) and `melee` hits;
 *  - `shot` events → per-player fired-round times (muzzle flashes are placed per frame).
 */
import {
  type DeviceTrack,
  type GameEvent,
  lowerIndex,
  type RoundData,
  sampleStep,
  sampleVec3,
  type Vec3,
} from '@r6/shared';
import {
  DURATION,
  type FxKind,
  fxForDevice,
  fxForName,
  PRIORITY,
  type Surface,
  surfaceOf,
  TRIGGER,
} from './catalog';

export type FxSource =
  | 'device'
  | 'explosion'
  | 'detonate'
  | 'impact'
  | 'damage'
  | 'destruction'
  | 'melee'
  | 'test';

export interface FxEvent {
  /** Index in the sorted timeline (stable per round → particle seeds). */
  id: number;
  kind: FxKind;
  /** Start (s). */
  t: number;
  /** Last visible time (s). */
  end: number;
  pos: Vec3;
  /** Surface normal (impacts) or blast direction (destruction), unit length. */
  normal?: Vec3;
  /** Emission span (s) for burning effects; 0 for bursts. */
  span: number;
  player?: number;
  surface?: Surface;
  source: FxSource;
  entityId?: string;
  /** Map entity uid of the breakable a destruction hit (= `MapBreakable.entityUid`), when resolved. */
  target?: string;
  priority: number;
}

export interface FxTimeline {
  /** Sorted by t. */
  events: FxEvent[];
  /** Longest event duration (window for activeAt). */
  maxDur: number;
  /** Fired-round times per player index (ascending). */
  shots: Float64Array[];
  counts: Partial<Record<FxKind, number>>;
}

const DEFAULT_SHOT_INTERVAL = 0.08;
const MAX_ROUNDS_PER_EVENT = 64;
/** A despawn this close to the end of the recording is round cleanup, not a detonation. */
const END_EPS = 0.05;
const THERMITE_BURN = 5.5;
const CHEST_BELOW_EYE = 0.3;
/** Misc objects at or before this time were replicated as the recording started. */
const START_STATE = 0.25;
/** Blood puffs start this far in front of the victim's chest (towards the attacker). */
const BLOOD_OUT = 0.28;
const EYE = [1.64, 1.23, 0.66];

type Draft = Omit<FxEvent, 'id' | 'end' | 'priority'>;

/** Duration of an event (span effects add their emission span). */
export function durationOf(kind: FxKind, span = 0): number {
  return DURATION[kind] + span;
}

function lastPos(d: DeviceTrack, t: number): Vec3 {
  const out: Vec3 = [0, 0, 0];
  if (!d.t.length) return out;
  return sampleVec3(d.t, d.pos, t, out) ?? out;
}

/** Time the device came to rest: the first sample after which it moves < 2 cm until its last sample. */
export function restTime(d: DeviceTrack): number {
  const n = d.t.length;
  if (n < 2) return d.spawn;
  let i = n - 1;
  while (i > 0) {
    const a = (i - 1) * 3;
    const b = i * 3;
    const m = Math.hypot(d.pos[b] - d.pos[a], d.pos[b + 1] - d.pos[a + 1], d.pos[b + 2] - d.pos[a + 2]);
    if (m > 0.02) break;
    i--;
  }
  return Math.max(d.spawn, d.t[i]);
}

/** Player chest position at t from the tracks (eye height by stance minus 0.3 m). */
export function chestAt(round: RoundData, player: number, t: number): Vec3 | null {
  const tr = round.tracks[player];
  if (!tr?.t.length) return null;
  const p: Vec3 = [0, 0, 0];
  sampleVec3(tr.t, tr.pos, t, p);
  const stance = tr.view?.t.length ? (sampleStep(tr.view.t, tr.view.stance, t) ?? 0) : 0;
  p[2] += (EYE[stance] ?? EYE[0]) - CHEST_BELOW_EYE;
  return p;
}

function harmNear(round: RoundData, t: number, pos: Vec3, radius: number): boolean {
  for (const e of round.events) {
    if (e.kind !== 'damage' && e.kind !== 'dbno' && e.kind !== 'kill') continue;
    if (e.t < t - 0.25 || e.t > t + 0.6) continue;
    const c = chestAt(round, e.victim, e.t);
    if (c && Math.hypot(c[0] - pos[0], c[1] - pos[1], c[2] - pos[2]) <= radius) return true;
  }
  return false;
}

function deviceEffects(round: RoundData, out: Draft[], handled: Set<string>): void {
  const endT = round.duration - END_EPS;
  for (const d of round.devices) {
    if (d.kind === 'camera') {
      // a map / placed camera that despawns before the round end was shot out (unit 04 `destroy`)
      if (d.despawn !== undefined && d.despawn < endT && d.spawn < 1)
        out.push({ kind: 'sparks', t: d.despawn, pos: lastPos(d, d.despawn), span: 0, source: 'device' });
      handled.add(d.entityId);
      continue;
    }
    if (d.kind !== 'projectile' && d.kind !== 'gadget') continue;
    const fx = fxForDevice(d as DeviceTrack & { assetUid?: string });
    if (fx === undefined) continue;
    handled.add(d.entityId);
    const trig = TRIGGER[fx];
    if (trig === 'none') continue;
    const player = d.ownerPlayerIndex;
    const ent = d.entityId;
    if (trig === 'span') {
      const stop = d.despawn ?? round.duration;
      const start = fx === 'thermite' ? Math.max(d.spawn + 0.6, stop - THERMITE_BURN) : restTime(d);
      if (stop - start < 0.2) continue;
      out.push({
        kind: fx,
        t: start,
        pos: lastPos(d, stop),
        span: stop - start,
        player,
        source: 'device',
        entityId: ent,
      });
      continue;
    }
    if (d.despawn === undefined || d.despawn >= endT) continue;
    const pos = lastPos(d, d.despawn);
    if (trig === 'despawnIfHarm') {
      const kind: FxKind = harmNear(round, d.despawn, pos, 6) ? fx : 'sparks';
      out.push({ kind, t: d.despawn, pos, span: 0, player, source: 'device', entityId: ent });
      continue;
    }
    const span = fx === 'fire' || fx === 'volcan' ? 9 : 0;
    out.push({ kind: fx, t: d.despawn, pos, span, player, source: 'device', entityId: ent });
  }
}

function unitVec(x: number, y: number, z: number): Vec3 | undefined {
  const l = Math.hypot(x, y, z);
  if (!(l > 1e-6) || !Number.isFinite(l)) return undefined;
  return [x / l, y / l, z / l];
}

function eventEffects(round: RoundData, out: Draft[], handled: Set<string>, shots: number[][]): void {
  const n = round.players.length;
  const valid = (i: number | undefined): i is number => i !== undefined && i >= 0 && i < n;
  for (const e of round.events as (GameEvent | { kind: string; t: number })[]) {
    switch (e.kind) {
      case 'shot': {
        const s = e as Extract<GameEvent, { kind: 'shot' }> & { interval?: number };
        if (!valid(s.player)) break;
        const count = Math.min(MAX_ROUNDS_PER_EVENT, Math.max(1, Math.round(s.count || 1)));
        const iv =
          s.interval !== undefined && s.interval > 0 && s.interval < 1 ? s.interval : DEFAULT_SHOT_INTERVAL;
        for (let k = 0; k < count; k++) shots[s.player].push(s.t - (count - 1 - k) * iv);
        break;
      }
      case 'explosion': {
        const x = e as Extract<GameEvent, { kind: 'explosion' }>;
        if (x.entityId && handled.has(x.entityId)) break;
        if (!x.pos) break;
        const kind = fxForName(x.gadget) ?? 'generic';
        if (kind === 'none') break;
        const span = kind === 'fire' || kind === 'volcan' ? 9 : 0;
        out.push({
          kind,
          t: x.t,
          pos: [...x.pos],
          span,
          player: x.player,
          source: 'explosion',
          entityId: x.entityId,
        });
        break;
      }
      case 'detonate': {
        const x = e as Extract<GameEvent, { kind: 'detonate' }>;
        if (x.pos) out.push({ kind: 'bomb', t: x.t, pos: [...x.pos], span: 0, source: 'detonate' });
        break;
      }
      case 'damage': {
        const x = e as Extract<GameEvent, { kind: 'damage' }>;
        if (x.by === undefined || !valid(x.victim)) break;
        const c = chestAt(round, x.victim, x.t);
        if (!c) break;
        // the puff sprays from the entry side (towards the attacker), outside the body mesh
        const from = valid(x.by) ? chestAt(round, x.by, x.t) : null;
        const n = from ? unitVec(from[0] - c[0], from[1] - c[1], 0) : undefined;
        const pos: Vec3 = n ? [c[0] + n[0] * BLOOD_OUT, c[1] + n[1] * BLOOD_OUT, c[2]] : c;
        out.push({ kind: 'blood', t: x.t, pos, normal: n, span: 0, player: x.victim, source: 'damage' });
        break;
      }
      case 'destruction': {
        const x = e as Extract<GameEvent, { kind: 'destruction' }>;
        if (!x.pos || x.action === 'repair') break;
        const normal = x.dir ? unitVec(-x.dir[0], -x.dir[1], -x.dir[2]) : undefined;
        const big = x.cause === 'explosion' || x.cause === 'breach';
        out.push({
          kind: big ? 'debris' : 'impactPuff',
          t: x.t,
          pos: [...x.pos],
          normal: big && x.dir ? unitVec(x.dir[0], x.dir[1], x.dir[2]) : normal,
          span: 0,
          player: x.player,
          source: 'destruction',
          target: x.target,
        });
        break;
      }
      case 'melee': {
        const x = e as Extract<GameEvent, { kind: 'melee' }>;
        if (x.pos && x.hit !== false && x.victim === undefined)
          out.push({
            kind: 'impactPuff',
            t: x.t,
            pos: [...x.pos],
            span: 0,
            player: x.player,
            source: 'melee',
          });
        break;
      }
      default:
        break;
    }
  }
}

function miscEffects(round: RoundData, out: Draft[]): void {
  for (const m of round.misc) {
    // decals present when the recording starts are state (old bullet holes), not hits
    if (m.kind !== 'impact' || !m.pos || m.t < START_STATE) continue;
    const d = m.data ?? {};
    const normal = unitVec(Number(d.nx ?? 0), Number(d.ny ?? 0), Number(d.nz ?? 0));
    out.push({
      kind: 'impactPuff',
      t: m.t,
      pos: [...m.pos],
      normal,
      span: 0,
      surface: surfaceOf(d.type),
      player: m.playerIndex,
      source: 'impact',
    });
  }
}

/** Sort drafts and assign ids / ends / priorities. */
export function finalize(drafts: Draft[]): FxEvent[] {
  const ev = drafts
    .filter((d) => Number.isFinite(d.t) && d.pos.every(Number.isFinite))
    .sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind) || a.pos[0] - b.pos[0]);
  return ev.map((d, id) => ({ ...d, id, end: d.t + durationOf(d.kind, d.span), priority: PRIORITY[d.kind] }));
}

export function buildFxTimeline(round: RoundData | null): FxTimeline {
  if (!round) return { events: [], maxDur: 0, shots: [], counts: {} };
  const drafts: Draft[] = [];
  const handled = new Set<string>();
  const shots: number[][] = round.players.map(() => []);
  deviceEffects(round, drafts, handled);
  eventEffects(round, drafts, handled, shots);
  miscEffects(round, drafts);
  return fromEvents(finalize(drafts), shots);
}

export function fromEvents(events: FxEvent[], shots: number[][] = []): FxTimeline {
  const counts: Partial<Record<FxKind, number>> = {};
  let maxDur = 0;
  for (const e of events) {
    counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    maxDur = Math.max(maxDur, e.end - e.t);
  }
  return {
    events,
    maxDur,
    shots: shots.map((s) => Float64Array.from(s.sort((a, b) => a - b))),
    counts,
  };
}

const startTimes = new WeakMap<FxEvent[], Float64Array>();

/** Events visible at t (t ≥ start and t < end), in timeline order. */
export function activeAt(tl: FxTimeline, t: number, out: FxEvent[] = []): FxEvent[] {
  out.length = 0;
  let starts = startTimes.get(tl.events);
  if (!starts) {
    starts = Float64Array.from(tl.events, (e) => e.t);
    startTimes.set(tl.events, starts);
  }
  let i = Math.max(0, lowerIndex(starts, t - tl.maxDur - 1e-9));
  for (; i < tl.events.length; i++) {
    const e = tl.events[i];
    if (e.t > t) break;
    if (t < e.end) out.push(e);
  }
  return out;
}
