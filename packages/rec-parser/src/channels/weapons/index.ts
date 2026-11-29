/**
 * Weapons & ammo from the property tree (rec-format.md §4, §4.2). OWNER: unit 02.
 *
 * 1. graph.ts walks the static snapshot + every property record with the cursor model and keeps the
 *    references, ammo fields, slot / held-slot ints and player / item ids.
 * 2. Every ammo object with a magazine becomes a WeaponTrack (one per weapon instance; weapons are
 *    re-created at round start, attacker spawn and operator swaps). Owner = ammo → slot → inventory →
 *    player entity (PLAYER_ID → header playerid → player index). Weapon hash = the slot's item
 *    definition uid (same value space as the kill-feed weapon hash).
 * 3. ammo.ts turns the M / L / T steps into shot events (one per record; `count` > 1 for multi-round
 *    records, with `interval` for spreading) and reload events (tactical start, shell chains merged).
 *    Only primary / secondary main pools are guns; gadget-slot pools (launchers, Maverick's torch fuel …)
 *    get a track but no shot / reload events.
 * 4. switches.ts turns the inventory held slot into weaponSwitch events (from / to = item entities;
 *    WeaponTrack.entityId for guns).
 * Times are record times (frame-table seconds, ≈1 ms precise; the 0x6C463718 ms countdown in each record
 * equals the record time to ±0.5 ms, so it adds nothing). Event times are rounded to float32 so that
 * sampling a track at an event's own `t` returns the post-event sample.
 */
import { weaponByHash } from '@r6/game-data';
import type { GameEvent, ReloadEvent, ShotEvent, U64, WeaponSwitchEvent, WeaponTrack } from '@r6/shared';
import type { DecodeContext, WeaponsResult } from '../../contracts';
import type { PacketStream } from '../../core/PacketStream';
import { deriveAmmo } from './ammo';
import {
  buildWeaponGraph,
  childAt,
  type Edge,
  idsOf,
  intsOf,
  parentAt,
  sampleAt,
  type WeaponGraph,
} from './graph';
import { SLOT_BY_HASH, WH } from './hashes';
import { deriveSwitches } from './switches';
import type { WeaponsStats } from './types';

export { type AmmoSeries, deriveAmmo, estimateCadence, type ReloadOut, type ShotOut } from './ammo';
export {
  type AmmoStep,
  buildWeaponGraph,
  emptyGraph,
  safeTokens,
  type WeaponGraph,
  walkTokens,
} from './graph';
export { SLOT_BY_HASH, SLOT_NAMES, WH } from './hashes';
export { deriveSwitches, type SlotSwitch } from './switches';
export type { WeaponsStats } from './types';

export function decodeWeapons(ps: PacketStream, ctx: DecodeContext): WeaponsResult {
  let g: WeaponGraph;
  try {
    g = buildWeaponGraph(ps);
  } catch (e) {
    ctx.warnings.push(`weapons: property tree unreadable (${e instanceof Error ? e.message : String(e)})`);
    return { weapons: [], events: [] };
  }
  return decodeWeaponGraph(g, ctx);
}

/** Slots whose ammo decrements are gunshots: primary, secondary (and unknown, to be safe). */
export function isGunSlot(slot: number | undefined): boolean {
  return slot === undefined || slot === 2 || slot === 3;
}

interface Owner {
  player?: number;
  slotEntity?: string;
  slot?: number;
  pool: 'main' | 'alt';
  weaponHash?: U64;
}

const f32 = Math.fround;

/** Latest edge with `t ≤ at` from a list (else the first one). */
function latest(es: Edge[], at: number): Edge | undefined {
  let hit: Edge | undefined;
  for (const e of es) {
    if (hit && e.t > at) break;
    hit = e;
  }
  return hit;
}

/** Decoder core on an already built graph. Does not mutate `ctx` except for `ctx.warnings`. */
export function decodeWeaponGraph(g: WeaponGraph, ctx: DecodeContext): WeaponsResult {
  const nPlayers = ctx.players.length;
  const stats: WeaponsStats = {
    weapons: 0,
    shots: 0,
    shotEvents: 0,
    multiRoundEvents: 0,
    reloads: 0,
    switches: 0,
    shotsByPlayer: new Array(nPlayers).fill(0),
    reloadsByPlayer: new Array(nPlayers).fill(0),
    shotsBySlot: {},
    gadgetRounds: 0,
    unattributedShots: 0,
    inconsistentSteps: 0,
    resupplied: 0,
    badRecords: g.badRecords,
  };

  // ── player entities: PLAYER_ID → header playerid (latest sample that maps), then other decoders' map ──
  const learned: Record<string, number> = {};
  for (const [ent, byHash] of g.ids) {
    const pid = byHash.get(WH.playerId) ?? [];
    for (let i = pid.length - 1; i >= 0; i--) {
      const idx = pid[i].v !== '0' ? ctx.playerIndexById[pid[i].v] : undefined;
      if (idx !== undefined) {
        learned[ent] = idx;
        break;
      }
    }
  }
  const playerOf = new Map<string, number>(Object.entries(learned));
  for (const [ent, idx] of Object.entries(ctx.playerEntityToPlayer))
    if (!playerOf.has(ent)) playerOf.set(ent, idx);

  const slotOfEdge = (hash: number, child: string, at: number): number | undefined =>
    SLOT_BY_HASH[hash] ??
    (child !== '0' ? sampleAt(intsOf(g, child, WH.slotIndex), at) || undefined : undefined);

  const resolveOwner = (ammo: string, at: number): Owner => {
    // an ammo object can hang off a gadget slot's main pool AND a gun slot's alt pool (under-barrel
    // launchers): the main reference decides
    const es = g.parents.get(ammo) ?? [];
    const main = es.filter((e) => e.hash === WH.ammoMain);
    const own = latest(main.length ? main : es, at);
    const o: Owner = { pool: main.length || !own || own.hash !== WH.ammoAlt ? 'main' : 'alt' };
    if (!own) return o;
    o.slotEntity = own.parent;
    const slotEdge = parentAt(g, own.parent, at);
    if (slotEdge) o.slot = slotOfEdge(slotEdge.hash, own.parent, at);
    // walk up to a player entity (normally ammo → slot → inventory → player)
    let cur = ammo;
    let up: Edge | undefined = own;
    for (let depth = 0; depth < 8 && up; depth++) {
      const idx = playerOf.get(up.parent);
      if (idx !== undefined) {
        o.player = idx;
        break;
      }
      cur = up.parent;
      up = parentAt(g, cur, at);
    }
    const holder = childAt(g, own.parent, WH.itemHolder, at);
    const def = holder ? childAt(g, holder, WH.value, at) : undefined;
    const uid = def ? sampleAt(idsOf(g, def, WH.itemUid), at) : undefined;
    if (uid && uid !== '0') o.weaponHash = uid;
    return o;
  };

  const weapons: WeaponTrack[] = [];
  const events: GameEvent[] = [];
  const gunTracks = new Set<string>();
  for (const [ammo, steps] of g.ammo) {
    if (!steps.some((s) => s.mag !== undefined)) continue; // gadget counters (no magazine)
    const d = deriveAmmo(steps);
    if (!d.t.length) continue;
    const o = resolveOwner(ammo, d.t[0]);
    const name = weaponByHash(o.weaponHash)?.name;
    const shots = d.shots.reduce((s, x) => s + x.count, 0);
    weapons.push({
      entityId: ammo,
      ownerPlayerIndex: o.player,
      weaponHash: o.weaponHash,
      name,
      slot: o.slot,
      t: Float32Array.from(d.t),
      magazine: Int16Array.from(d.magazine),
      reserve: Int16Array.from(d.reserve),
      capacity: d.capacity,
      cadence: d.cadence,
      pool: o.pool,
      slotEntity: o.slotEntity,
      shots,
    });
    stats.weapons++;
    stats.inconsistentSteps += d.inconsistent;
    stats.resupplied += d.resupplied;
    const sk = String(o.slot ?? 0);
    stats.shotsBySlot[sk] = (stats.shotsBySlot[sk] ?? 0) + shots;
    if (o.pool !== 'main' || !isGunSlot(o.slot)) {
      // gadget launchers / torch fuel / alt pools: ammo track only, no gunshot or reload events
      stats.gadgetRounds += shots;
      continue;
    }
    gunTracks.add(ammo);
    for (const s of d.shots) {
      const ev: ShotEvent = {
        kind: 'shot',
        t: f32(s.t),
        player: o.player,
        weaponEntity: ammo,
        weaponName: name,
        count: s.count,
        magazine: s.magazine,
        reserve: s.reserve,
        slot: o.slot,
        weaponHash: o.weaponHash,
      };
      if (s.interval !== undefined) ev.interval = s.interval;
      events.push(ev);
      stats.shots += s.count;
      stats.shotEvents++;
      if (s.count > 1) stats.multiRoundEvents++;
      if (o.player === undefined) stats.unattributedShots += s.count;
      else if (o.player < nPlayers) stats.shotsByPlayer[o.player] += s.count;
    }
    for (const r of d.reloads) {
      const ev: ReloadEvent = {
        kind: 'reload',
        t: f32(r.t),
        player: o.player,
        weaponEntity: ammo,
        magazine: r.magazine,
        reserve: r.reserve,
        rounds: r.rounds,
        tactical: r.tactical,
        slot: o.slot,
        weaponHash: o.weaponHash,
        weaponName: name,
      };
      if (r.start !== undefined) ev.start = f32(r.start);
      if (r.end !== undefined) ev.end = f32(r.end);
      events.push(ev);
      stats.reloads++;
      if (o.player !== undefined && o.player < nPlayers) stats.reloadsByPlayer[o.player]++;
    }
  }

  // ── weapon switches from each player's inventory held slot ──
  /** Slot object of `inv` for a slot index at `at` (null references empty a slot). */
  const slotEntityAt = (inv: string, slot: number, at: number): string | undefined => {
    const known = childAt(g, inv, (h) => SLOT_BY_HASH[h] === slot, at);
    if (known) return known;
    const byHash = new Map<number, Edge>();
    for (const e of g.children.get(inv) ?? []) {
      if (e.t > at) break;
      if (SLOT_BY_HASH[e.hash] === undefined) byHash.set(e.hash, e);
    }
    let hit: Edge | undefined;
    for (const e of byHash.values())
      if (e.child !== '0' && slotOfEdge(e.hash, e.child, at) === slot && (!hit || e.t >= hit.t)) hit = e;
    return hit?.child;
  };
  /** Item in a slot: the gun track (main ammo object) for guns, else the item instance. */
  const itemAt = (inv: string, slot: number, at: number): U64 | undefined => {
    const s = slotEntityAt(inv, slot, at);
    if (!s) return undefined;
    const main = childAt(g, s, WH.ammoMain, at);
    if (main && gunTracks.has(main)) return main;
    return childAt(g, s, WH.value, at) ?? main ?? s;
  };
  let unresolvedSwitches = 0;
  for (const [pent, player] of playerOf) {
    const invs = new Set(
      (g.children.get(pent) ?? [])
        .filter((e) => e.hash === WH.inventory && e.child !== '0')
        .map((e) => e.child),
    );
    for (const inv of invs) {
      // slot contents change when a slot is (re)linked or its ammo / item instance is re-created
      const changeTimes: number[] = [];
      for (const e of g.children.get(inv) ?? []) {
        changeTimes.push(e.t);
        if (e.child === '0') continue;
        for (const c of g.children.get(e.child) ?? [])
          if (c.hash === WH.ammoMain || c.hash === WH.value) changeTimes.push(c.t);
      }
      const resolve = (slot: number, t: number) => {
        const it = itemAt(inv, slot, t);
        if (!it) unresolvedSwitches++;
        return it;
      };
      for (const sw of deriveSwitches(intsOf(g, inv, WH.heldSlot) ?? [], resolve, changeTimes)) {
        const ev: WeaponSwitchEvent = {
          kind: 'weaponSwitch',
          t: f32(sw.t),
          player,
          to: sw.to,
          slot: sw.slot,
        };
        if (sw.from !== undefined) ev.from = sw.from;
        if (sw.fromSlot !== undefined) ev.fromSlot = sw.fromSlot;
        if (sw.initial) ev.initial = true;
        if (sw.holsterAt !== undefined) ev.holsterAt = f32(sw.holsterAt);
        events.push(ev);
        stats.switches++;
      }
    }
  }

  events.sort((a, b) => a.t - b.t);
  weapons.sort((a, b) => (a.ownerPlayerIndex ?? 99) - (b.ownerPlayerIndex ?? 99) || a.t[0] - b.t[0]);

  if (stats.unattributedShots)
    ctx.warnings.push(`weapons: ${stats.unattributedShots} shots without an owner`);
  if (stats.inconsistentSteps)
    ctx.warnings.push(`weapons: ${stats.inconsistentSteps} inconsistent ammo steps`);
  if (unresolvedSwitches)
    ctx.warnings.push(`weapons: ${unresolvedSwitches} held-slot changes to an unknown item`);
  if (g.badRecords) ctx.warnings.push(`weapons: ${g.badRecords} property records did not tokenize fully`);
  if (g.records > 0 && !weapons.length) ctx.warnings.push('weapons: no ammo objects found');
  return { weapons, events, stats, playerEntityToPlayer: learned };
}
