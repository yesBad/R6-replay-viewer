/**
 * Drones, Black Eye, cameras, gadgets and projectiles (rec-format.md §2.3). OWNER: unit 04.
 *
 * Source: entity-channel spawn / update / despawn records (entityScan.ts), classified by spawn archetype
 * tags (classify.ts). Pooled objects sit at z = -100 until used, and an entity can be placed, parked
 * and placed again (picked-up and redeployed gadgets), so every placement becomes its own DeviceTrack
 * (same entityId, disjoint [spawn, despawn]). Owner attribution, first hit wins:
 *   1. 'tree'  property tree: player → inventory → item sub-tree … node with 0AD3AA3E = entity id
 *              (prep drones; docs/units/04-devices-health.md §Owners)
 *   2. 'uid'   the device's spawn resource uid appears in exactly one pawn's spawn comps
 *   3. 'kind'  another device of the same kind + resource uid already has a single owner
 *              (action-phase drones share the uid of their owner's prep drone)
 *   4. 'near'  nearest living player's pawn (hand height) within 2.5 m of the first placed sample
 * Events: gadget 'deploy' (placed devices) / 'throw' (projectiles, Black Eye) when a placement starts,
 * 'pickup' when a placement ends and the entity is placed again later, 'destroy' when a non-projectile
 * despawns or parks for good before the round ends (fixed map cameras included: shot out), and
 * 'explosion' when a projectile despawns after a flight of at most 8 s (frags, impacts, launcher
 * rounds …; smokes and other non-explosive projectiles are not told apart yet).
 */
import type { DeviceTrack, GameEvent, U64 } from '@r6/shared';
import type { DecodeContext, DevicesResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';
import { deathTimes } from '../health/index';
import {
  inventoryNodeOwners,
  type PlayerTree,
  playerEntityIndex,
  playerTree,
  uniqueOwners,
} from '../loadout/playerTree';
import { classifySpawn, type DeviceClass } from './classify';
import { allLives, type EntityLife, type Placement, scanEntities } from './entityScan';
import { nearestPawn, type PawnRef, pawnLives } from './pawns';

declare module '@r6/shared' {
  interface DeviceTrack {
    /** Spawn resource uid (forge uid of the archetype / skin), decimal. Unit 04 extension. */
    assetUid?: U64;
    /** How ownerPlayerIndex was attributed. Unit 04 extension. */
    ownerSource?: 'tree' | 'uid' | 'kind' | 'near';
  }
}

export const EXPLOSION_MAX_FLIGHT = 8;
export const NEAR_OWNER_M = 2.5;
/** Thrown / placed devices leave the hand, not the feet: compare against the pawn root + this height. */
export const HAND_HEIGHT_M = 1.2;
const TREE_DEPTH = 5;

/** Entity-channel id → player index through the property tree (player → inventory → … → 0AD3AA3E). */
export function treeDeviceOwners(tree: PlayerTree, entityToPlayer: Map<string, number>): Map<string, number> {
  return inventoryNodeOwners(tree, entityToPlayer, TREE_DEPTH, (node) => tree.ownerRefs.get(node) ?? []);
}

/**
 * Samples of one placement with rotations merged onto the same timeline (held values). Rotations are
 * clipped to [placement start, end].
 */
export function trackArrays(
  life: EntityLife,
  pl: Placement,
  end: number | undefined,
): { t: Float32Array; pos: Float32Array; q?: Float32Array } {
  const pt = life.t.slice(pl.first, pl.last + 1);
  const pp = life.pos.slice(pl.first * 3, pl.last * 3 + 3);
  const t0 = pt[0];
  const qIdx: number[] = [];
  for (let i = 0; i < life.qt.length; i++) {
    const qt = life.qt[i];
    if (qt >= t0 - 0.001 && (end === undefined || qt <= end)) qIdx.push(i);
  }
  if (!qIdx.length) return { t: Float32Array.from(pt), pos: Float32Array.from(pp) };
  const times: number[] = [];
  const pi: number[] = [];
  const qi: number[] = [];
  let a = 0;
  let b = 0;
  let curP = 0;
  let curQ = qIdx[0];
  while (a < pt.length || b < qIdx.length) {
    const ta = a < pt.length ? pt[a] : Number.POSITIVE_INFINITY;
    const tb = b < qIdx.length ? life.qt[qIdx[b]] : Number.POSITIVE_INFINITY;
    const t = Math.min(ta, tb);
    if (ta === t) curP = a++;
    if (tb === t) curQ = qIdx[b++];
    times.push(t);
    pi.push(curP);
    qi.push(curQ);
  }
  const n = times.length;
  const pos = new Float32Array(n * 3);
  const q = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    pos.set(pp.slice(pi[i] * 3, pi[i] * 3 + 3), i * 3);
    q.set(life.q.slice(qi[i] * 4, qi[i] * 4 + 4), i * 4);
  }
  return { t: Float32Array.from(times), pos, q };
}

interface Candidate {
  life: EntityLife;
  pl: Placement;
  /** Placement start / end (end = park or despawn, whichever comes first). */
  start: number;
  end?: number;
  /** Placed again after this placement ended. */
  again: boolean;
  cls: DeviceClass;
  uid: string;
  owner?: number;
  source?: DeviceTrack['ownerSource'];
}

function candidates(lives: EntityLife[]): Candidate[] {
  const out: Candidate[] = [];
  for (const life of lives) {
    if (!life.spawn || !life.placements.length) continue;
    const cls = classifySpawn(life.spawn);
    if (!cls) continue;
    life.placements.forEach((pl, i) => {
      const last = i === life.placements.length - 1;
      const ends = [pl.parked, last ? life.despawn : undefined].filter((x): x is number => x !== undefined);
      out.push({
        life,
        pl,
        start: life.t[pl.first],
        end: ends.length ? Math.min(...ends) : undefined,
        again: !last,
        cls,
        uid: life.spawn?.uid ?? '0',
      });
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

function attribute(
  cands: Candidate[],
  treeOwners: Map<string, number>,
  pawns: PawnRef[],
  alive: (player: number, t: number) => boolean,
): void {
  const set = (c: Candidate, owner: number | undefined, source: DeviceTrack['ownerSource']) => {
    if (owner === undefined || c.owner !== undefined) return;
    c.owner = owner;
    c.source = source;
  };
  // 1. property tree
  for (const c of cands) set(c, treeOwners.get(c.life.entityId), 'tree');
  // 2. pawn spawn comps
  const pairs: [string, number][] = [];
  for (const p of pawns)
    for (const comp of p.life.spawn?.comps ?? []) if (comp.uid !== '0') pairs.push([comp.uid, p.player]);
  const byUid = uniqueOwners(pairs);
  for (const c of cands) if (c.uid !== '0' && !c.cls.map) set(c, byUid.get(c.uid), 'uid');
  // 3. same kind + resource uid
  const kindPairs: [string, number][] = [];
  for (const c of cands)
    if (c.owner !== undefined && c.uid !== '0') kindPairs.push([`${c.cls.kind}:${c.uid}`, c.owner]);
  const byKind = uniqueOwners(kindPairs);
  for (const c of cands)
    if (c.uid !== '0' && !c.cls.map) set(c, byKind.get(`${c.cls.kind}:${c.uid}`), 'kind');
  // 4. proximity at the start of the placement (living players only)
  for (const c of cands) {
    if (c.owner !== undefined || c.cls.map || c.start < 0.5) continue;
    const at = c.life.pos.slice(c.pl.first * 3, c.pl.first * 3 + 3);
    const near = nearestPawn(pawns, c.start, at, NEAR_OWNER_M, (p) => alive(p, c.start), HAND_HEIGHT_M);
    set(c, near?.player, 'near');
  }
}

function decode(ps: PacketStream, ctx: DecodeContext): DevicesResult {
  const scan = scanEntities(ps);
  if (scan.badSpawns)
    ctx.warnings.push(`devices: ${scan.badSpawns}/${scan.spawnCount} spawn records unparsed`);
  const tree = playerTree(ps);
  const treeOwners = treeDeviceOwners(tree, playerEntityIndex(tree, ctx.playerIndexById));
  const pawns = pawnLives(scan, ctx);
  const deaths = deathTimes(ps, ctx);
  const alive = (p: number, t: number) => (deaths.get(p) ?? Number.POSITIVE_INFINITY) > t;

  const cands = candidates(allLives(scan));
  attribute(cands, treeOwners, pawns, alive);

  const roundEnd = ps.duration;
  const devices: DeviceTrack[] = [];
  const events: GameEvent[] = [];
  for (const c of cands) {
    const { life, pl, cls, start, end } = c;
    const dev: DeviceTrack = {
      entityId: life.entityId,
      kind: cls.kind,
      ...trackArrays(life, pl, end),
      spawn: start,
    };
    if (end !== undefined) dev.despawn = end;
    if (c.owner !== undefined) {
      dev.ownerPlayerIndex = c.owner;
      dev.ownerSource = c.source;
    }
    if (cls.gadget) dev.gadget = cls.gadget;
    if (c.uid !== '0') dev.assetUid = c.uid;
    devices.push(dev);

    const base: { entityId: U64; player?: number; gadget?: string } = { entityId: life.entityId };
    if (c.owner !== undefined) base.player = c.owner;
    if (cls.gadget) base.gadget = cls.gadget;
    const p = life.pos;
    const first: [number, number, number] = [p[pl.first * 3], p[pl.first * 3 + 1], p[pl.first * 3 + 2]];
    const last: [number, number, number] = [p[pl.last * 3], p[pl.last * 3 + 1], p[pl.last * 3 + 2]];
    const thrown = cls.kind === 'projectile' || cls.kind === 'blackEye';
    if (!cls.map && start >= 0.5)
      events.push({ kind: 'gadget', t: start, action: thrown ? 'throw' : 'deploy', ...base, pos: first });
    if (end === undefined || end > roundEnd - 0.5) continue;
    if (cls.kind === 'projectile') {
      const flight = end - start;
      if (flight > 0.05 && flight <= EXPLOSION_MAX_FLIGHT)
        events.push({ kind: 'explosion', t: end, ...base, pos: last });
    } else
      events.push({ kind: 'gadget', t: end, action: c.again ? 'pickup' : 'destroy', ...base, pos: last });
  }
  events.sort((a, b) => a.t - b.t);
  return { devices, events };
}

export function decodeDevices(ps: PacketStream, ctx: DecodeContext): DevicesResult {
  try {
    return decode(ps, ctx);
  } catch (e) {
    ctx.warnings.push(`devices: ${e instanceof Error ? e.message : String(e)}`);
    return { devices: [], events: [] };
  }
}
