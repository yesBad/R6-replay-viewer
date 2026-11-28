/**
 * Per-round event index for character animation: expanded shot times, reload spans, weapon switches,
 * DBNO / revive times and the killing blow of every victim. Built once per round; queries are binary
 * searches so they stay cheap per frame and are pure functions of replay time (deterministic when paused).
 *
 * Unit 02 conventions: a shot event with `count` > 1 has `t` = the LAST round, earlier rounds `interval`
 * seconds apart (≈ 0.08 s when absent). Reloads carry `start` (old magazine out), `t` (new magazine in)
 * and `end`; older rounds only have `t`.
 */
import { type KillEvent, lowerIndex, type RoundData, type U64 } from '@r6/shared';
import { bump, clamp, smoothstep } from './math3';

export const DEFAULT_SHOT_INTERVAL = 0.08;
const MAX_ROUNDS_PER_EVENT = 64;

export interface ReloadSpan {
  start: number;
  t: number;
  end: number;
  weapon?: U64;
}

export interface PlayerTimeline {
  /** Every fired round, ascending. */
  shots: Float64Array;
  reloads: ReloadSpan[];
  switches: { t: number; to: U64 }[];
  dbno: number[];
  revive: number[];
}

export interface RoundTimeline {
  players: PlayerTimeline[];
  /** Killing blow by victim index. */
  deathBy: Map<number, KillEvent>;
  kills: KillEvent[];
}

type MaybeTimed = { start?: number; end?: number; interval?: number };

export function buildTimeline(round: RoundData): RoundTimeline {
  const n = round.players.length;
  const shots: number[][] = Array.from({ length: n }, () => []);
  const players: PlayerTimeline[] = Array.from({ length: n }, () => ({
    shots: new Float64Array(0),
    reloads: [],
    switches: [],
    dbno: [],
    revive: [],
  }));
  const deathBy = new Map<number, KillEvent>();
  const kills: KillEvent[] = [];
  const valid = (i: number | undefined): i is number => i !== undefined && i >= 0 && i < n;
  for (const e of round.events) {
    switch (e.kind) {
      case 'shot': {
        if (!valid(e.player)) break;
        const count = clamp(Math.round(e.count || 1), 1, MAX_ROUNDS_PER_EVENT);
        const iv = (e as MaybeTimed).interval;
        const interval = iv !== undefined && iv > 0 && iv < 1 ? iv : DEFAULT_SHOT_INTERVAL;
        for (let k = 0; k < count; k++) shots[e.player].push(e.t - (count - 1 - k) * interval);
        break;
      }
      case 'reload': {
        if (!valid(e.player)) break;
        const x = e as typeof e & MaybeTimed;
        const start = x.start !== undefined && x.start <= e.t ? x.start : e.t - 1.6;
        const end = x.end !== undefined && x.end >= e.t ? x.end : e.t + 0.45;
        players[e.player].reloads.push({ start, t: e.t, end, weapon: e.weaponEntity });
        break;
      }
      case 'weaponSwitch':
        if (valid(e.player)) players[e.player].switches.push({ t: e.t, to: e.to });
        break;
      case 'dbno':
        if (valid(e.victim)) players[e.victim].dbno.push(e.t);
        break;
      case 'revive':
        if (valid(e.player)) players[e.player].revive.push(e.t);
        break;
      case 'kill':
        kills.push(e);
        if (valid(e.victim) && !deathBy.has(e.victim)) deathBy.set(e.victim, e);
        break;
      default:
        break;
    }
  }
  for (let i = 0; i < n; i++) {
    players[i].shots = Float64Array.from(shots[i].sort((a, b) => a - b));
    players[i].reloads.sort((a, b) => a.start - b.start);
    players[i].switches.sort((a, b) => a.t - b.t);
    players[i].dbno.sort((a, b) => a - b);
    players[i].revive.sort((a, b) => a - b);
  }
  kills.sort((a, b) => a.t - b.t);
  return { players, deathBy, kills };
}

/** Latest value ≤ t in an ascending list, or undefined. */
export function lastAtOrBefore(times: ArrayLike<number>, t: number): number | undefined {
  const i = lowerIndex(times, t);
  return i >= 0 ? times[i] : undefined;
}

/** Most recent shot at or before t: its time, age and index (stable seed for flash variation). */
export function lastShot(shots: Float64Array, t: number): { t: number; age: number; index: number } | null {
  const i = lowerIndex(shots, t);
  if (i < 0) return null;
  return { t: shots[i], age: t - shots[i], index: i };
}

/** Kick envelope of one shot: peaks ~25 ms after the shot, gone after ~0.3 s. */
export function kick(age: number): number {
  if (age < 0 || age > 0.35) return 0;
  const tau = 0.025;
  return (age / tau) * Math.exp(1 - age / tau);
}

/** Summed, saturated recoil (0..1) at t from recent shots. */
export function recoilAt(shots: Float64Array, t: number): number {
  let i = lowerIndex(shots, t);
  let sum = 0;
  while (i >= 0 && t - shots[i] <= 0.35) {
    sum += kick(t - shots[i]);
    i--;
  }
  return Math.tanh(sum * 0.9);
}

export const FLASH_TIME = 0.06;

/** Muzzle flash state at t: intensity 1 → 0 over FLASH_TIME after a shot, else null. */
export function flashAt(shots: Float64Array, t: number): { intensity: number; index: number } | null {
  const s = lastShot(shots, t);
  if (!s || s.age > FLASH_TIME) return null;
  return { intensity: 1 - s.age / FLASH_TIME, index: s.index };
}

/** Reload in progress at t: span and progress u ∈ [0, 1] over [start, end]. */
export function reloadAt(spans: readonly ReloadSpan[], t: number): { span: ReloadSpan; u: number } | null {
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i];
    if (s.start > t) continue;
    if (t <= s.end) return { span: s, u: clamp((t - s.start) / Math.max(0.05, s.end - s.start), 0, 1) };
    if (s.end < t - 10) break;
  }
  return null;
}

/** Weapon dip (0..1) for a reload progress u: down quickly, hold, back up at the end. */
export function reloadDip(u: number): number {
  return smoothstep(0, 0.14, u) * (1 - smoothstep(0.82, 1, u));
}

/** Lowered amount (0..1) around a weapon switch at ts: down before, back up after. */
export function switchLower(switches: readonly { t: number }[], t: number): number {
  let best = 0;
  for (let i = switches.length - 1; i >= 0; i--) {
    const s = switches[i].t;
    if (s > t + 0.25) continue;
    if (s < t - 0.5) break;
    best = Math.max(best, bump(s - 0.22, s, s + 0.38, t));
  }
  return best;
}

/**
 * Entity in the player's hand at t: the latest weaponSwitch.to (unit 02), else the latest right-hand held
 * entity from the IK track (unit 03), else undefined.
 */
export function heldEntityAt(
  round: RoundData,
  tl: RoundTimeline,
  player: number,
  t: number,
): U64 | undefined {
  const sw = tl.players[player]?.switches;
  if (sw?.length) {
    let found: U64 | undefined;
    for (const s of sw) {
      if (s.t > t) break;
      found = s.to;
    }
    if (found !== undefined) return found;
  }
  const held = round.tracks[player]?.ik?.held;
  if (held?.length) {
    let found: U64 | undefined;
    for (const h of held) {
      if (h.t > t) break;
      if (h.right !== undefined) found = h.right;
    }
    return found;
  }
  return undefined;
}

/** Seconds since the most recent DBNO (while still downed), or undefined. */
export function dbnoSince(pt: PlayerTimeline, t: number): number | undefined {
  const d = lastAtOrBefore(pt.dbno, t);
  if (d === undefined) return undefined;
  const r = lastAtOrBefore(pt.revive, t);
  if (r !== undefined && r >= d) return undefined;
  return t - d;
}

/** Seconds since the most recent revive, or undefined. */
export function reviveSince(pt: PlayerTimeline, t: number): number | undefined {
  const r = lastAtOrBefore(pt.revive, t);
  return r === undefined ? undefined : t - r;
}
