/**
 * Health / DBNO. OWNER: unit 04.
 *
 * Y11S3 does not carry player health in `D354FE63` (that channel holds emitter-like records, see
 * docs/units/04-devices-health.md §Unknowns). Health lives in the property tree `0BDD8FA9`
 * (loadout/playerTree.ts): player ─C4DC5441→ health component with
 *   C9762625 hp (u32) · 72A64911 max hp (100 / 110 / 125) · A5F688E7 state · F9995E72 bleed-out progress.
 * State: 0 healthy, 1 boosted (hp > max), 2 wounded / just revived, 3 DBNO, 4 dead.
 *
 * Quirks handled here:
 *  - the static snapshot (t = 0) holds stale values for attackers (previous round or hp 0) → every
 *    player starts the round at full health;
 *  - spawn resets can pass through `hp 0, state 2` for one update (~0.1 s) before `max, state 0` →
 *    such a zero sample is dropped (a kill is `hp 0` followed by state 4 within ~0.04 s);
 *  - a max-hp change (operator swap, stale snapshot) is never damage; boost decay (1-hp ticks above
 *    max) is not damage, and a boosted drop landing exactly on max counts only with a shooter.
 * Revive: state 3 → 0/1/2 with hp > 0 within 0.5 s (state and hp may arrive in separate records) and no
 * death within 1.5 s; the reviver is the nearest living team-mate pawn within 2.5 m (undefined for
 * self-revives or when pawns are unmapped).
 * Damage / DBNO `by`: the health component holds no attacker. The enemy whose magazine (DE96CA77 on an
 * ammo node under their inventory) drops closest to the hp change, within [-0.15 s, +0.1 s], is the
 * shooter; DBNO takes the `by` of the damage that downed. Explosive / gadget damage without a magazine
 * change stays unattributed. The 86BA476F hit-indicator list (player ─3C8A7831→ component) holds one
 * node per hit with C1406A0D = hit direction in degrees (−180..180, apparently victim-relative) — not
 * used yet.
 */
import type { DamageEvent, DbnoEvent, GameEvent, HealthTrack, ReviveEvent } from '@r6/shared';
import type { DecodeContext, HealthResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';
import { positionAt, scanEntities } from '../devices/entityScan';
import { nearestPawn, type PawnRef, pawnLives } from '../devices/pawns';
import {
  type HealthChange,
  inventoryNodeOwners,
  type PlayerTree,
  playerEntityIndex,
  playerTree,
} from '../loadout/playerTree';

declare module '@r6/shared' {
  interface HealthTrack {
    /** Raw hit points per sample (boosted hp can exceed maxHp). Unit 04 extension. */
    hpRaw?: Uint16Array;
    /** Raw state per sample: 0 healthy, 1 boosted, 2 wounded / revived, 3 DBNO, 4 dead. Unit 04 extension. */
    state?: Uint8Array;
    /** Max hp at the last sample (100 / 110 / 125 by armour). Unit 04 extension. */
    maxHp?: number;
  }
}

export const HEALTH_STATE = { healthy: 0, boosted: 1, wounded: 2, dbno: 3, dead: 4 } as const;
export const REVIVE_RADIUS_M = 2.5;
const SNAPSHOT_T = 0.5;
const RESET_GLITCH_S = 0.5;
const REVIVE_CONFIRM_S = 1.5;
const REVIVE_HP_S = 0.5;
/**
 * Shooter search window around an hp drop. The shooter's magazine update arrives within ±0.05 s of the
 * hp change for 977 of 1171 damage events (57 corpus rounds); wider offsets are mostly unrelated shots.
 */
export const SHOT_BEFORE_S = 0.15;
export const SHOT_AFTER_S = 0.1;
const DBNO_BY_S = 0.5;
const AMMO_DEPTH = 4;

export interface HealthSample {
  t: number;
  hp: number;
  max: number;
  state: number;
}

/** Fold sparse component changes into full samples and clean the known artifacts. */
export function healthSamples(changes: HealthChange[]): HealthSample[] {
  const raw: HealthSample[] = [];
  let hp: number | undefined;
  let max: number | undefined;
  let state: number | undefined;
  for (const c of changes) {
    if (c.hp !== undefined) hp = c.hp;
    if (c.max !== undefined && c.max > 0) max = c.max;
    if (c.state !== undefined) state = c.state;
    if (hp === undefined || max === undefined) continue;
    let s: HealthSample = { t: c.t, hp, max, state: state ?? HEALTH_STATE.healthy };
    if (s.t < SNAPSHOT_T) s = { t: s.t, hp: max, max, state: HEALTH_STATE.healthy };
    // one-shot kills can flip the state to dead before (or without) an hp update
    else if (s.state === HEALTH_STATE.dead) s.hp = 0;
    const prev = raw[raw.length - 1];
    if (prev && prev.t === s.t) raw[raw.length - 1] = s;
    else raw.push(s);
  }
  const out: HealthSample[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i];
    const next = raw[i + 1];
    const glitch =
      s.hp === 0 &&
      s.state !== HEALTH_STATE.dbno &&
      s.state !== HEALTH_STATE.dead &&
      next !== undefined &&
      next.t - s.t <= RESET_GLITCH_S &&
      next.hp > 0 &&
      next.state <= HEALTH_STATE.boosted;
    if (glitch) continue;
    const prev = out[out.length - 1];
    if (prev && prev.hp === s.hp && prev.state === s.state && prev.max === s.max) continue;
    out.push(s);
  }
  // present in the snapshot but without a usable max yet (attackers before the prep-end reset)
  const first = out[0];
  if (first && first.t >= SNAPSHOT_T && changes.length && changes[0].t < SNAPSHOT_T) {
    if (first.hp === first.max && first.state === HEALTH_STATE.healthy) first.t = 0;
    else out.unshift({ t: 0, hp: first.max, max: first.max, state: HEALTH_STATE.healthy });
  }
  return out;
}

/** 'yes' = damage, 'no' = not damage, 'shot' = damage only if a shooter is found (boosted drop to max). */
function damageKind(prev: HealthSample, cur: HealthSample): 'yes' | 'no' | 'shot' {
  if (cur.hp >= prev.hp || cur.t < SNAPSHOT_T || cur.max !== prev.max) return 'no';
  if (prev.state === HEALTH_STATE.dead || prev.state === HEALTH_STATE.dbno) return 'no';
  if (prev.hp > prev.max && cur.hp >= cur.max) {
    if (prev.hp - cur.hp <= 1) return 'no'; // boost decay tick
    if (cur.hp === cur.max) return 'shot'; // boost ending, or a hit that lands exactly on max
  }
  return 'yes';
}

/** Magazine (DE96CA77) nodes under each player's inventory (≤ AMMO_DEPTH levels) → player index. */
export function ammoOwners(tree: PlayerTree, entIdx: Map<string, number>): Map<string, number> {
  return inventoryNodeOwners(tree, entIdx, AMMO_DEPTH, (node) => (tree.magazine.has(node) ? [node] : []));
}

/** Magazine decrements (rounds fired / charges used) per player, time-sorted. */
export function shotTimes(tree: PlayerTree, owners: Map<string, number>): { t: number; player: number }[] {
  const out: { t: number; player: number }[] = [];
  for (const [node, values] of tree.magazine) {
    const player = owners.get(node);
    if (player === undefined) continue;
    for (let i = 1; i < values.length; i++)
      if (values[i].n < values[i - 1].n && values[i].t >= SNAPSHOT_T) out.push({ t: values[i].t, player });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Enemy shot closest to t within [t - SHOT_BEFORE_S, t + SHOT_AFTER_S]; `shots` must be time-sorted. */
export function shooterFor(
  shots: { t: number; player: number }[],
  t: number,
  isEnemy: (player: number) => boolean,
): number | undefined {
  let lo = 0;
  let hi = shots.length;
  const from = t - SHOT_BEFORE_S;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (shots[mid].t < from) lo = mid + 1;
    else hi = mid;
  }
  let best: { t: number; player: number } | undefined;
  for (let i = lo; i < shots.length && shots[i].t <= t + SHOT_AFTER_S; i++) {
    const s = shots[i];
    if (isEnemy(s.player) && (!best || Math.abs(s.t - t) < Math.abs(best.t - t))) best = s;
  }
  return best?.player;
}

interface PlayerHealth {
  /** player index → the component with the most samples */
  byPlayer: Map<number, { comp: string; samples: HealthSample[] }>;
  /** components whose player entity is not in the header (left / joined mid-match) */
  orphans: number;
}

function playerHealth(tree: PlayerTree, entIdx: Map<string, number>): PlayerHealth {
  const byPlayer = new Map<number, { comp: string; samples: HealthSample[] }>();
  let orphans = 0;
  for (const [comp, owner] of tree.healthOwner) {
    const samples = healthSamples(tree.health.get(comp) ?? []);
    if (!samples.length) continue;
    const player = entIdx.get(owner);
    if (player === undefined) {
      orphans++;
      continue;
    }
    const prev = byPlayer.get(player);
    if (!prev || samples.length > prev.samples.length) byPlayer.set(player, { comp, samples });
  }
  return { byPlayer, orphans };
}

/** Death time per player index (first state-4 sample). */
export function deathTimes(ps: PacketStream, ctx: DecodeContext): Map<number, number> {
  const tree = playerTree(ps);
  const out = new Map<number, number>();
  for (const [player, { samples }] of playerHealth(tree, playerEntityIndex(tree, ctx.playerIndexById))
    .byPlayer) {
    const d = samples.find((s) => s.state === HEALTH_STATE.dead);
    if (d) out.set(player, d.t);
  }
  return out;
}

/** Revive confirmation: hp > 0 (possibly a record later) and no death shortly after. */
function isRevive(samples: HealthSample[], i: number): boolean {
  const cur = samples[i];
  let healed = false;
  for (let j = i; j < samples.length && samples[j].t - cur.t <= REVIVE_HP_S; j++) {
    if (samples[j].state > HEALTH_STATE.wounded) break;
    if (samples[j].hp > 0) {
      healed = true;
      break;
    }
  }
  if (!healed) return false;
  return !samples.some(
    (s) => s.state === HEALTH_STATE.dead && s.t >= cur.t && s.t - cur.t <= REVIVE_CONFIRM_S,
  );
}

function decode(ps: PacketStream, ctx: DecodeContext): HealthResult {
  const tree = playerTree(ps);
  if (tree.badRecords)
    ctx.warnings.push(`health: ${tree.badRecords} property records did not tokenize fully`);
  const entIdx = playerEntityIndex(tree, ctx.playerIndexById);
  for (const [ent, i] of entIdx) ctx.playerEntityToPlayer[ent] ??= i;

  const { byPlayer, orphans } = playerHealth(tree, entIdx);
  if (orphans) ctx.warnings.push(`health: ${orphans} health components without a known player`);
  const deathAt = new Map<number, number>();
  for (const [player, { samples }] of byPlayer) {
    const d = samples.find((s) => s.state === HEALTH_STATE.dead);
    if (d) deathAt.set(player, d.t);
  }
  const pawns = pawnLives(scanEntities(ps), ctx);
  const teamOf = (i: number) => ctx.players[i]?.teamIndex;
  const shots = shotTimes(tree, ammoOwners(tree, entIdx));

  const health: HealthTrack[] = [];
  const events: GameEvent[] = [];
  for (const [player, { comp, samples }] of [...byPlayer].sort((a, b) => a[0] - b[0])) {
    const n = samples.length;
    const t = new Float32Array(n);
    const hp = new Float32Array(n);
    const dbno = new Uint8Array(n);
    const hpRaw = new Uint16Array(n);
    const state = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      t[i] = s.t;
      hp[i] = Math.min(1, Math.max(0, s.hp / s.max));
      dbno[i] = s.state === HEALTH_STATE.dbno ? 1 : 0;
      hpRaw[i] = Math.min(65535, s.hp);
      state[i] = s.state;
    }
    health.push({
      entityId: comp,
      playerIndex: player,
      t,
      hp,
      dbno,
      hpRaw,
      state,
      maxHp: samples[n - 1].max,
    });

    const isEnemy = (q: number) => teamOf(q) !== undefined && teamOf(q) !== teamOf(player);
    let lastBy: { t: number; by: number } | undefined;
    for (let i = 1; i < n; i++) {
      const prev = samples[i - 1];
      const cur = samples[i];
      const dk = damageKind(prev, cur);
      if (dk !== 'no') {
        const by = shooterFor(shots, cur.t, isEnemy);
        if (dk === 'yes' || by !== undefined) {
          const ev: DamageEvent = { kind: 'damage', t: cur.t, victim: player, amount: prev.hp - cur.hp };
          if (by !== undefined) {
            ev.by = by;
            lastBy = { t: cur.t, by };
          }
          events.push(ev);
        }
      }
      if (cur.state === HEALTH_STATE.dbno && prev.state !== HEALTH_STATE.dbno) {
        const ev: DbnoEvent = { kind: 'dbno', t: cur.t, victim: player };
        const by = lastBy && cur.t - lastBy.t <= DBNO_BY_S ? lastBy.by : shooterFor(shots, cur.t, isEnemy);
        if (by !== undefined) ev.by = by;
        events.push(ev);
      }
      if (prev.state === HEALTH_STATE.dbno && cur.state <= HEALTH_STATE.wounded && isRevive(samples, i)) {
        const ev: ReviveEvent = { kind: 'revive', t: cur.t, player };
        const pos = pawnPosition(pawns, player, cur.t);
        const near = pos
          ? nearestPawn(pawns, cur.t, pos, REVIVE_RADIUS_M, (q) => {
              if (q === player || teamOf(q) !== teamOf(player)) return false;
              const d = deathAt.get(q);
              return d === undefined || d > cur.t;
            })
          : undefined;
        if (near) ev.by = near.player;
        events.push(ev);
      }
    }
  }
  events.sort((a, b) => a.t - b.t);
  return { health, events };
}

/** Position of the player's current pawn (latest pawn placed before t). */
function pawnPosition(pawns: PawnRef[], player: number, t: number): number[] | undefined {
  let best: PawnRef | undefined;
  for (const p of pawns)
    if (p.player === player && p.life.t[0] <= t && (!best || p.life.t[0] > best.life.t[0])) best = p;
  return best ? positionAt(best.life, t) : undefined;
}

export function decodeHealth(ps: PacketStream, ctx: DecodeContext): HealthResult {
  try {
    return decode(ps, ctx);
  } catch (e) {
    ctx.warnings.push(`health: ${e instanceof Error ? e.message : String(e)}`);
    return { health: [], events: [] };
  }
}
