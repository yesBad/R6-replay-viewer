/**
 * Shared state and helpers for the cue builder passes (unit 28).
 */
import type { Quat, Vec3 } from '../contracts/common';
import type { DeviceTrack, PlayerTrack, RoundData } from '../contracts/replay';
import type { SoundCategory, SoundCue, SoundCueKind, SoundMap } from '../contracts/sound';
import { sampleQuat, sampleVec3 } from '../math/track';
import { clamp } from '../util';
import { type CueOptions, type CueTuning, DEFAULT_CUE_TUNING } from './options';

export interface CueContext {
  round: RoundData;
  map: SoundMap;
  opts: CueOptions;
  tune: CueTuning;
  out: SoundCue[];
  /** Perspective player index (1P), if any. */
  pp?: number;
  /** Player tracks by player index. */
  tracks: (PlayerTrack | undefined)[];
  devices: Map<string, DeviceTrack>;
  /** First kill/death time per player index (Infinity while alive). */
  deathAt: number[];
}

export function createContext(round: RoundData, map: SoundMap, opts: CueOptions): CueContext {
  const tracks: (PlayerTrack | undefined)[] = [];
  for (const tr of round.tracks) tracks[tr.playerIndex] = tr;
  const deathAt = round.players.map(() => Number.POSITIVE_INFINITY);
  for (const e of round.events) {
    if ((e.kind === 'kill' || e.kind === 'death') && e.victim >= 0) {
      const prev = deathAt[e.victim] ?? Number.POSITIVE_INFINITY;
      deathAt[e.victim] = Math.min(prev, e.t);
    }
  }
  const tune: CueTuning = { ...DEFAULT_CUE_TUNING };
  for (const [k, v] of Object.entries(opts.tuning ?? {}) as [keyof CueTuning, number | undefined][])
    if (typeof v === 'number' && Number.isFinite(v)) tune[k] = v;
  return {
    round,
    map,
    opts,
    tune,
    out: [],
    pp: opts.perspectivePlayer,
    tracks,
    devices: new Map(round.devices.map((d) => [d.entityId, d])),
    deathAt,
  };
}

/** The `n`-th (cycling) existing recipe of a category, skipping ids missing from `map.recipes`. */
export function catRecipe(ctx: CueContext, cat: SoundCategory, n = 0): string | undefined {
  const list = ctx.map.categories[cat];
  if (!list?.length) return undefined;
  for (let k = 0; k < list.length; k++) {
    const id = list[(n + k) % list.length];
    if (ctx.map.recipes[id]) return id;
  }
  return undefined;
}

/** First category in `cats` with a usable recipe. */
export function firstRecipe(ctx: CueContext, cats: readonly SoundCategory[], n = 0): string | undefined {
  for (const c of cats) {
    const r = catRecipe(ctx, c, n);
    if (r) return r;
  }
  return undefined;
}

/** Priority bonus for cues caused by the perspective player. */
export function ownBoost(ctx: CueContext, player: number | undefined): number {
  return player !== undefined && player === ctx.pp ? ctx.tune.perspectiveBoost : 0;
}

/**
 * Append a cue if its recipe exists and its time is valid. `priority` defaults to the recipe priority plus
 * `boost`, clamped to 0..100.
 */
export function emit(ctx: CueContext, cue: SoundCue, boost = 0): void {
  const r = ctx.map.recipes[cue.recipe];
  if (!r || !Number.isFinite(cue.t) || cue.t < 0) return;
  if (cue.priority === undefined) cue.priority = clamp(Math.round(r.priority + boost), 0, 100);
  ctx.out.push(cue);
}

/** Player feet position at `t` (+ `dz` up), or undefined without a track. */
export function playerPos(ctx: CueContext, p: number | undefined, t: number, dz = 0): Vec3 | undefined {
  if (p === undefined) return undefined;
  const tr = ctx.tracks[p];
  if (!tr || tr.t.length === 0) return undefined;
  const v = sampleVec3(tr.t, tr.pos, t);
  if (!v) return undefined;
  v[2] += dz;
  return v;
}

/** Player body orientation at `t` (identity without samples). */
export function playerQuat(tr: PlayerTrack, t: number): Quat {
  if (tr.bodyT.length === 0 || tr.bodyQ.length < 4) return [0, 0, 0, 1];
  return sampleQuat(tr.bodyT, tr.bodyQ, t) ?? [0, 0, 0, 1];
}

export function devicePos(ctx: CueContext, id: string | undefined, t: number): Vec3 | undefined {
  if (id === undefined) return undefined;
  const d = ctx.devices.get(id);
  if (!d || d.t.length === 0) return undefined;
  return sampleVec3(d.t, d.pos, t) ?? undefined;
}

/** Tie-break rank for cues at the same time (lower first). Unknown kinds sort last. */
const KIND_RANK: Partial<Record<SoundCueKind, number>> = {
  round: 0,
  defuser: 1,
  explosion: 2,
  kill: 3,
  headshot: 4,
  dbno: 5,
  damage: 6,
  shot: 7,
  burstEnd: 8,
  reload: 9,
  gadget: 10,
  loopStop: 11,
  loopStart: 12,
  footstep: 13,
  ui: 14,
  destruction: 15,
  melee: 16,
  impact: 17,
  revive: 18,
  weaponSwitch: 19,
};

/** Cue order: time, then kind rank, then player index (none first). Used with a stable sort. */
export function compareCues(a: SoundCue, b: SoundCue): number {
  return (
    a.t - b.t ||
    (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99) ||
    (a.playerIndex ?? -1) - (b.playerIndex ?? -1)
  );
}
