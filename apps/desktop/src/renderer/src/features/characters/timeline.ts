/**
 * Per-round event index for character animation: expanded shot times, reload spans, weapon switches,
 * DBNO / revive times and the killing blow of every victim. Built once per round; queries are binary
 * searches so they stay cheap per frame and are pure functions of replay time (deterministic when paused).
 *
 * Unit 02 conventions: a shot event with `count` > 1 has `t` = the LAST round, earlier rounds `interval`
 * seconds apart (≈ 0.08 s when absent). Reloads carry `start` (old magazine out), `t` (new magazine in)
 * and `end`; older rounds only have `t`.
 *
 * Melee (unit 39, `MeleeEvent` from units 33/35): `t` is taken as the moment of impact; the swing starts
 * MELEE_LEAD s before it and lasts MELEE_TIME s, so the strike is at full reach on the event and a hit
 * victim flinches from it. Both are pure functions of (t − event.t), so seeking lands on the exact pose.
 */
import { type KillEvent, lowerIndex, type RoundData, type U64 } from '@r6/shared';
import { bump, clamp, smoothstep } from './math3';
import type { SwitchKey } from './tpSwitch';

export const DEFAULT_SHOT_INTERVAL = 0.08;
const MAX_ROUNDS_PER_EVENT = 64;
/**
 * Unit 54: a projectile spawn is a hand throw when the thrower's replay switches to a non-weapon item at
 * most this long before it, or THROW_SWITCH_AFTER after it (−0.07…+0.03 s on 42 of the 44 uid-attributed
 * throws of the reference match; the other two were repeat throws with the gadget already held).
 * Launcher rounds fire from an item held for seconds, with no such switch.
 */
export const THROW_SWITCH_BEFORE = 0.15;
export const THROW_SWITCH_AFTER = 0.05;

export interface ReloadSpan {
  start: number;
  t: number;
  end: number;
  weapon?: U64;
  /** Unit 54: magazine swapped before it was empty (the parser's `tactical`). */
  tactical?: boolean;
}

/** A melee hit received (victim side). */
export interface MeleeHit {
  t: number;
  /** Attacker player index. */
  from: number;
}

export interface PlayerTimeline {
  /** Every fired round, ascending. */
  shots: Float64Array;
  /** Melee swing (impact) times, ascending. */
  melees: Float64Array;
  /** Outcome per swing (same order as `melees`): 1 connected, 0 missed, −1 unknown. */
  meleeHit: Int8Array;
  /** Melee hits taken, ascending by t. */
  meleeHits: MeleeHit[];
  reloads: ReloadSpan[];
  /** Unit 68: with rec-parser's slot fields (and `holsterAt` once the parser gives it). */
  switches: SwitchKey[];
  dbno: number[];
  revive: number[];
  /**
   * Unit 54: hand-throw release times, ascending: gadget `throw` events (projectile spawns) that coincide
   * with a switch to a non-weapon item (THROW_SWITCH_BEFORE / _AFTER), so launcher rounds are left out.
   */
  throws: Float64Array;
}

export interface RoundTimeline {
  players: PlayerTimeline[];
  /** Killing blow by victim index. */
  deathBy: Map<number, KillEvent>;
  kills: KillEvent[];
}

type MaybeTimed = { start?: number; end?: number; interval?: number; tactical?: boolean };
type MaybeSlotted = { slot?: unknown; fromSlot?: unknown; initial?: unknown; holsterAt?: unknown };

export function buildTimeline(round: RoundData): RoundTimeline {
  const n = round.players.length;
  const shots: number[][] = Array.from({ length: n }, () => []);
  const melees: { t: number; hit: number }[][] = Array.from({ length: n }, () => []);
  const players: PlayerTimeline[] = Array.from({ length: n }, () => ({
    shots: new Float64Array(0),
    melees: new Float64Array(0),
    meleeHit: new Int8Array(0),
    meleeHits: [],
    reloads: [],
    switches: [],
    dbno: [],
    revive: [],
    throws: new Float64Array(0),
  }));
  const throws: number[][] = Array.from({ length: n }, () => []);
  const deathBy = new Map<number, KillEvent>();
  const kills: KillEvent[] = [];
  const valid = (i: number | undefined): i is number => i !== undefined && i >= 0 && i < n;
  const weaponIds = new Set<U64>((round.weapons ?? []).map((w) => w.entityId));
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
        const span: ReloadSpan = { start, t: e.t, end, weapon: e.weaponEntity };
        if (x.tactical !== undefined) span.tactical = x.tactical;
        players[e.player].reloads.push(span);
        break;
      }
      case 'weaponSwitch':
        if (valid(e.player)) {
          // unit 68: rec-parser augments the event with the slots; `holsterAt` is an integration need
          const x = e as typeof e & MaybeSlotted;
          const k: SwitchKey = { t: e.t, to: e.to };
          if (typeof x.slot === 'number') k.slot = x.slot;
          if (typeof x.fromSlot === 'number') k.fromSlot = x.fromSlot;
          if (x.initial === true) k.initial = true;
          if (typeof x.holsterAt === 'number' && Number.isFinite(x.holsterAt)) k.holsterAt = x.holsterAt;
          players[e.player].switches.push(k);
        }
        break;
      case 'dbno':
        if (valid(e.victim)) players[e.victim].dbno.push(e.t);
        break;
      case 'gadget':
        if (e.action === 'throw' && valid(e.player)) throws[e.player].push(e.t);
        break;
      case 'revive':
        if (valid(e.player)) players[e.player].revive.push(e.t);
        break;
      case 'melee':
        if (!valid(e.player) || !Number.isFinite(e.t)) break;
        melees[e.player].push({
          t: e.t,
          hit: e.hit === true || (e.hit === undefined && valid(e.victim)) ? 1 : e.hit === false ? 0 : -1,
        });
        if (valid(e.victim) && e.victim !== e.player && e.hit !== false)
          players[e.victim].meleeHits.push({ t: e.t, from: e.player });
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
    const sw = melees[i].sort((a, b) => a.t - b.t);
    players[i].melees = Float64Array.from(sw, (m) => m.t);
    players[i].meleeHit = Int8Array.from(sw, (m) => m.hit);
    players[i].meleeHits.sort((a, b) => a.t - b.t);
    players[i].reloads.sort((a, b) => a.start - b.start);
    players[i].switches.sort((a, b) => a.t - b.t);
    const sws = players[i].switches;
    const hand = (t: number) =>
      sws.some(
        (s) => s.t >= t - THROW_SWITCH_BEFORE && s.t <= t + THROW_SWITCH_AFTER && !weaponIds.has(s.to),
      );
    players[i].throws = Float64Array.from(throws[i].filter(hand).sort((a, b) => a - b));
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

// ── melee ──

/** Swing length (s) and the lead of the impact over the swing start. */
export const MELEE_TIME = 0.62;
export const MELEE_LEAD = 0.17;
/** Impact point of a swing as a fraction of MELEE_TIME. */
export const MELEE_IMPACT = MELEE_LEAD / MELEE_TIME;

/** Swing progress u ∈ [0, 1] of the melee in progress at t (latest swing wins), or −1. */
export function meleeAt(melees: ArrayLike<number>, t: number): number {
  const i = lowerIndex(melees, t + MELEE_LEAD);
  if (i < 0) return -1;
  const start = melees[i] - MELEE_LEAD;
  const u = (t - start) / MELEE_TIME;
  return u >= 0 && u <= 1 ? u : -1;
}

/**
 * Swing curves for a progress u (−1 = none): `windup` (weapon drawn back and to the right, 0 → 1 → 0
 * before the impact) and `strike` (thrust across to the left, full at the impact, then recovered).
 */
export function meleeSwing(u: number): { windup: number; strike: number } {
  if (u < 0 || u > 1) return { windup: 0, strike: 0 };
  const k = MELEE_IMPACT;
  return {
    windup: bump(0, k * 0.55, k, u),
    strike: smoothstep(k * 0.5, k, u) * (1 - smoothstep(k + 0.12, 1, u)),
  };
}

/**
 * Game melee clip in progress at t (unit 45): the latest swing whose clip has started, with the clip
 * placed so its impact (`impact` s into the clip) falls on the swing time. Null when that clip is over.
 */
export function meleeClipAt(
  melees: ArrayLike<number>,
  t: number,
  impact: number,
  duration: number,
): { index: number; t: number } | null {
  const i = lowerIndex(melees, t + impact);
  if (i < 0) return null;
  const u = t - (melees[i] - impact);
  return u >= 0 && u <= duration ? { index: i, t: u } : null;
}

export const FLINCH_TIME = 0.45;

/** Most recent melee hit taken within FLINCH_TIME of t: hit, and the flinch envelope (0..1). */
export function flinchAt(hits: readonly MeleeHit[], t: number): { hit: MeleeHit; amount: number } | null {
  for (let i = hits.length - 1; i >= 0; i--) {
    const age = t - hits[i].t;
    if (age < 0) continue;
    if (age > FLINCH_TIME) return null;
    const tau = 0.06;
    return {
      hit: hits[i],
      amount: (age / tau) * Math.exp(1 - age / tau) * (1 - smoothstep(0.3, FLINCH_TIME, age)),
    };
  }
  return null;
}
