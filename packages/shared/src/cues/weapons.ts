/**
 * Weapon sound cues (unit 28): weapon resolution, shots (multi-round spread, PLUG slices + burst tails,
 * 1P / 3P / silenced recipe choice) and reloads.
 *
 * Shot timing convention (unit 02, real data): a shot event's `t` is the time of its LAST round; with
 * `count` > 1 the earlier rounds are `interval` seconds apart going backwards from `t`. Without `interval`
 * the weapon cadence is used, compressed so the spread never reaches back past the shooter's previous round.
 */
import type { U64 } from '../contracts/common';
import type { ReloadEvent, ShotEvent, WeaponTrack } from '../contracts/replay';
import type { PlugSlice, WeaponSound } from '../contracts/sound';
import { lowerIndex } from '../math/track';
import { clamp } from '../util';
import { type CueContext, catRecipe, emit, ownBoost, playerPos } from './context';
import { DEFAULT_CUE_TUNING } from './options';

/** Shot event with the optional fields written by the unit 02 decoder (read defensively). */
export type ShotEventX = ShotEvent & { interval?: number; slot?: number; weaponHash?: U64; reserve?: number };
/** Reload event with the optional unit 02 fields: `start` (old mag out, tactical only), `end` (last shell). */
export type ReloadEventX = ReloadEvent & {
  start?: number;
  end?: number;
  tactical?: boolean;
  rounds?: number;
  slot?: number;
  weaponHash?: U64;
};

export interface WeaponInfo {
  key?: string;
  name?: string;
  ws?: WeaponSound;
  auto: boolean;
}

export interface WeaponRef {
  hash?: string;
  name?: string;
  entity?: string;
  player?: number;
  slot?: number;
}

/** Decimal form of a weapon hash given as decimal or `0x` hex; undefined if not a number. */
export function normalizeHash(h: string | undefined): string | undefined {
  if (!h) return undefined;
  const s = h.trim();
  if (!/^(0x[0-9a-f]+|\d+)$/i.test(s)) return undefined;
  return BigInt(s).toString(10);
}

/** Same normalisation as the SoundMap weapon keys ("416-C CARBINE" → "416_c_carbine"). */
export function weaponKeyFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** Memoised weapon resolver: hash → SoundMap key (direct, or via `opts.weaponName`), then name, track, loadout. */
export function createWeaponResolver(ctx: CueContext): (ref: WeaponRef) => WeaponInfo {
  const { map, opts, round } = ctx;
  const byEntity = new Map<string, WeaponTrack>(round.weapons.map((w) => [w.entityId, w]));
  const cache = new Map<string, WeaponInfo>();
  const keyOfHash = (h?: string) => {
    const d = normalizeHash(h);
    return d ? map.weaponHashToKey[d] : undefined;
  };
  const nameOfHash = (h?: string) => (h && opts.weaponName ? safe(() => opts.weaponName?.(h)) : undefined);
  const keyOfName = (n?: string) => {
    if (!n) return undefined;
    const k = map.weaponNameToKey[n.toLowerCase().trim()];
    if (k) return k;
    const nk = weaponKeyFromName(n);
    return map.weapons[nk] ? nk : undefined;
  };
  return (ref) => {
    const ck = `${ref.hash ?? ''}|${ref.name ?? ''}|${ref.entity ?? ''}|${ref.player ?? ''}|${ref.slot ?? ''}`;
    const hit = cache.get(ck);
    if (hit) return hit;
    const cands: { hash?: string; name?: string }[] = [{ hash: ref.hash, name: ref.name }];
    const wt = ref.entity !== undefined ? byEntity.get(ref.entity) : undefined;
    if (wt) cands.push({ hash: wt.weaponHash, name: wt.name });
    if (ref.player !== undefined && ref.slot !== undefined) {
      const t2 = round.weapons.find((w) => w.ownerPlayerIndex === ref.player && w.slot === ref.slot);
      if (t2 && t2 !== wt) cands.push({ hash: t2.weaponHash, name: t2.name });
      const lo = round.loadouts.find((l) => l.playerIndex === ref.player);
      const item = lo?.items.find((i) => i.slot === ref.slot);
      if (item) cands.push({ hash: item.weaponHash, name: item.name });
    }
    let key: string | undefined;
    let name: string | undefined;
    for (const c of cands) {
      const hn = nameOfHash(c.hash);
      name ??= c.name ?? hn;
      key = keyOfHash(c.hash) ?? keyOfName(c.name) ?? keyOfName(hn);
      if (key) {
        name = c.name ?? hn ?? name;
        break;
      }
    }
    const ws = key ? map.weapons[key] : undefined;
    let auto = name && opts.isAuto ? safe(() => opts.isAuto?.(name as string)) : undefined;
    if (typeof auto !== 'boolean') auto = !!(ws?.npc.auto || ws?.npc.silencedAuto || ws?.player?.auto);
    const info: WeaponInfo = { key, name, ws, auto };
    cache.set(ck, info);
    return info;
  };
}

interface PlugView {
  shots: PlugSlice[];
  tails: number;
  rate: number;
  /** Median shot-slice length (s). */
  cadence: number;
}

/** PLUG slice view of a recipe. `shots` keeps every `kind:'shot'` slice so `slice` indices match the recipe. */
function plugView(
  ctx: CueContext,
  recipeId: string,
  memo: Map<string, PlugView | null>,
): PlugView | undefined {
  const hit = memo.get(recipeId);
  if (hit !== undefined) return hit ?? undefined;
  const plug = ctx.map.recipes[recipeId]?.plug;
  let view: PlugView | null = null;
  const shots = plug ? plug.slices.filter((s) => s.kind === 'shot') : [];
  if (plug && shots.length && plug.rate > 0) {
    const lens = shots
      .map((s) => (s.end - s.start) / plug.rate)
      .filter((x) => x > 0)
      .sort((a, b) => a - b);
    view = {
      shots,
      tails: plug.slices.filter((s) => s.kind === 'tail').length,
      rate: plug.rate,
      cadence: lens.length ? lens[lens.length >> 1] : 0,
    };
  }
  memo.set(recipeId, view);
  return view ?? undefined;
}

/** Gain applied to suppressed shots when the SoundMap has no silenced recipe for the weapon. */
const SILENCED_FALLBACK_DB = -9;

export interface ShotVoice {
  recipe: string;
  plug?: PlugView;
  cadence: number;
  /** Extra gain (silenced shots without a silenced recipe are attenuated). */
  gainDb?: number;
}

/** Pick the recipe for a shooter's weapon: silenced → 1P (perspective player) → 3P NPC → `shot.generic`. */
export function chooseShotVoice(
  ctx: CueContext,
  info: WeaponInfo,
  player: number | undefined,
  memo: Map<string, PlugView | null> = new Map(),
): ShotVoice | undefined {
  const { ws, auto } = info;
  const has = (id?: string) => (id && ctx.map.recipes[id] ? id : undefined);
  const pick = (a?: string, s?: string) => (auto ? (has(a) ?? has(s)) : (has(s) ?? has(a)));
  const silenced = !!safe(() => ctx.opts.isSilenced?.({ player, key: info.key, name: info.name }));
  let recipe: string | undefined;
  let silencedRecipe = false;
  if (ws) {
    if (silenced) {
      recipe = pick(ws.npc.silencedAuto, ws.npc.silencedSingle);
      silencedRecipe = !!recipe;
    }
    if (!recipe && player !== undefined && player === ctx.pp && ws.player)
      recipe = pick(ws.player.auto, ws.player.single);
    recipe ??= pick(ws.npc.auto, ws.npc.single);
  }
  recipe ??= catRecipe(ctx, 'shot.generic');
  if (!recipe) return undefined;
  const plug = plugView(ctx, recipe, memo);
  const cadence =
    ws?.cadence ||
    plug?.cadence ||
    (auto ? ctx.tune.autoCadence : ctx.tune.semiCadence) ||
    ctx.tune.autoCadence;
  const gainDb = silenced && !silencedRecipe ? SILENCED_FALLBACK_DB : undefined;
  return { recipe, plug, cadence: cadence > 0 ? cadence : DEFAULT_CUE_TUNING.autoCadence, gainDb };
}

interface ShotStream {
  player?: number;
  entity?: string;
  voice: ShotVoice;
  times: number[];
  /** Largest explicit multi-round `interval` seen (widens the burst gap for slow weapons). */
  maxInterval: number;
}

const MUZZLE_DZ = 1.5;

/**
 * Shot + burstEnd cues. Returns every shooter's round times (sorted) for reload placement.
 */
export function buildShotCues(
  ctx: CueContext,
  resolve: (ref: WeaponRef) => WeaponInfo,
): Map<number, number[]> {
  const streams = new Map<string, ShotStream>();
  const memo = new Map<string, PlugView | null>();
  for (const ev of ctx.round.events) {
    if (ev.kind !== 'shot') continue;
    const e = ev as ShotEventX;
    if (!Number.isFinite(e.t)) continue;
    const info = resolve({
      hash: e.weaponHash,
      name: e.weaponName,
      entity: e.weaponEntity,
      player: e.player,
      slot: e.slot,
    });
    const voice = chooseShotVoice(ctx, info, e.player, memo);
    if (!voice) continue;
    const sk = `${e.player ?? -1}|${e.weaponEntity ?? info.key ?? e.weaponName ?? '?'}|${voice.recipe}`;
    let s = streams.get(sk);
    if (!s) {
      s = { player: e.player, entity: e.weaponEntity, voice, times: [], maxInterval: 0 };
      streams.set(sk, s);
    }
    const count = clamp(Math.round(Number.isFinite(e.count) ? e.count : 1), 1, 100);
    const given = e.interval !== undefined && Number.isFinite(e.interval) && e.interval > 0;
    let iv = given ? (e.interval as number) : voice.cadence;
    if (given && count > 1) s.maxInterval = Math.max(s.maxInterval, iv);
    const prev = s.times.length ? s.times[s.times.length - 1] : undefined;
    if (!given && count > 1 && prev !== undefined && e.t > prev) iv = Math.min(iv, (e.t - prev) / count);
    for (let j = count - 1; j >= 0; j--) s.times.push(e.t - j * iv);
  }

  const byPlayer = new Map<number, number[]>();
  for (const s of streams.values()) {
    const { voice, player } = s;
    const times = s.times.sort((a, b) => a - b);
    if (player !== undefined) {
      const arr = byPlayer.get(player) ?? [];
      for (const t of times) arr.push(t);
      byPlayer.set(player, arr);
    }
    const plug = voice.plug;
    const { burstGapFactor: f, burstGapSlack } = ctx.tune;
    const gap = Math.max(f * voice.cadence, voice.cadence + burstGapSlack, f * s.maxInterval);
    const boost = ownBoost(ctx, player);
    let k = 0;
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      const slice = plug ? k % plug.shots.length : undefined;
      emit(
        ctx,
        {
          t,
          kind: 'shot',
          recipe: voice.recipe,
          playerIndex: player,
          followPlayer: player,
          entityId: s.entity,
          pos: playerPos(ctx, player, t, MUZZLE_DZ),
          slice,
          gainDb: voice.gainDb,
        },
        boost,
      );
      k++;
      const next = times[i + 1];
      if (next === undefined || next - t > gap) {
        if (plug && plug.tails > 0 && slice !== undefined) {
          const sl = plug.shots[slice];
          const te = t + (sl.end - sl.start) / plug.rate;
          emit(
            ctx,
            {
              t: te,
              kind: 'burstEnd',
              recipe: voice.recipe,
              playerIndex: player,
              followPlayer: player,
              entityId: s.entity,
              pos: playerPos(ctx, player, te, MUZZLE_DZ),
              slice: 0,
              gainDb: voice.gainDb,
            },
            boost,
          );
        }
        k = 0;
      }
    }
  }
  for (const arr of byPlayer.values()) arr.sort((a, b) => a - b);
  return byPlayer;
}

/**
 * Reload cues. Moments: `start` (old magazine out; tactical) → `t` (new magazine in / first shell) →
 * intermediate shells → `end` (last shell). Reload parts (WeaponSound.reload, in order) play by role:
 * out = parts[0], in / shell = parts[1], end of a magazine reload = parts[last] (≥ 3 parts); a single part
 * plays at every moment. Non-tactical magazine reloads with ≥ 2 parts get a synthesised "magazine out"
 * `magOutLead` before `t` (never before the shooter's last round + 0.2 s).
 */
export function buildReloadCues(
  ctx: CueContext,
  resolve: (ref: WeaponRef) => WeaponInfo,
  shotTimes: Map<number, number[]>,
): void {
  for (const ev of ctx.round.events) {
    if (ev.kind !== 'reload') continue;
    const e = ev as ReloadEventX;
    if (!Number.isFinite(e.t)) continue;
    const info = resolve({
      hash: e.weaponHash,
      entity: e.weaponEntity,
      player: e.player,
      slot: e.slot,
    });
    let parts = (info.ws?.reload ?? []).filter((r) => ctx.map.recipes[r]);
    if (!parts.length) {
      const g = catRecipe(ctx, 'reload.generic');
      parts = g ? [g] : [];
    }
    if (!parts.length) continue;
    const hasEnd = e.end !== undefined && Number.isFinite(e.end) && e.end > e.t + 0.02;
    const rounds =
      e.rounds !== undefined && Number.isFinite(e.rounds) ? Math.min(64, Math.round(e.rounds)) : 0;
    const shells = hasEnd && rounds > 1;
    const n = parts.length;
    const out = parts[0];
    const inn = parts[Math.min(1, n - 1)];
    const last = n >= 3 ? parts[n - 1] : inn;
    const moments: [number, string][] = [];
    if (e.start !== undefined && Number.isFinite(e.start) && e.start < e.t) moments.push([e.start, out]);
    else if (!shells && n >= 2 && e.player !== undefined) {
      const times = shotTimes.get(e.player);
      const li = times ? lowerIndex(times, e.t) : -1;
      const lastShot = li >= 0 && times ? times[li] : Number.NEGATIVE_INFINITY;
      const at = Math.max(e.t - ctx.tune.magOutLead, lastShot + 0.2);
      if (at < e.t - 0.25) moments.push([at, out]);
    }
    moments.push([e.t, inn]);
    if (hasEnd) {
      const end = e.end as number;
      for (let j = 1; j < rounds - 1; j++) moments.push([e.t + ((end - e.t) * j) / (rounds - 1), inn]);
      moments.push([end, shells ? inn : last]);
    }
    const boost = ownBoost(ctx, e.player);
    for (const [t, recipe] of moments) {
      emit(
        ctx,
        {
          t,
          kind: 'reload',
          recipe,
          playerIndex: e.player,
          followPlayer: e.player,
          entityId: e.weaponEntity,
          pos: playerPos(ctx, e.player, t, 1.2),
        },
        boost,
      );
    }
  }
}
