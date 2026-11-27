/**
 * Per-player loadouts. OWNER: unit 04.
 *
 * `832DE4EE` (the channel named "loadouts" in rec-format.md) does not hold the loadout in Y11S3 (see
 * docs/units/04-devices-health.md §Unknowns). The loadout comes from the property tree (playerTree.ts):
 *   player ─39E5D1E8→ inventory ─<slot field>→ item ─16579CD1→ X ─29AA7AA5→ Y { 88BE9E0E asset id, 0CEF97B2 uid }
 * Slots: 1 drone, 2 primary, 3 secondary, 4 ability (operator unique), 5 gadget (secondary gadget),
 * 6 extra. Prep operator swaps and re-picks re-send the items; the last assignment per slot wins (an
 * emptied slot stays empty, but only the inventory that filled a slot can empty it — see finalSlots).
 * Corpus: 1685 loadouts in 171 rounds, none empty, every one with a primary and a secondary.
 * Weapon asset ids (`weaponHash`) are the same ids the weapon tracks and kill feed use (~0x516BCxxx for
 * most guns; 98.6 % of corpus loadout weapons match unit 02's weapon table by hash, slot and operator,
 * the rest are shields). Attachments come from the weapon model's entity spawn comps: the pawn's spawn
 * lists its primary (slot C2CFDC64) and secondary (70D8A5B4) weapon uids, and the weapon spawn with
 * that uid lists {uid, part-slot hash} pairs (sight, barrel, grip, under-barrel, skin, charm …; names
 * need the forge asset index). A uid shared by weapon spawns with different parts is skipped.
 */
import { weaponByHash } from '@r6/game-data';
import type { Loadout, U64 } from '@r6/shared';
import type { DecodeContext, LoadoutsResult } from '../../contracts';
import { hex32 } from '../../core/ByteReader';
import type { PacketStream } from '../../core/PacketStream';
import { TAG } from '../devices/classify';
import { allLives, type EntityScan, type SpawnInfo, scanEntities } from '../devices/entityScan';
import { type PlayerTree, playerEntityIndex, playerTree, type SlotAssignment } from './playerTree';

declare module '@r6/shared' {
  interface Loadout {
    /** Weapon parts from the weapon's entity spawn (slot 2 primary, 3 secondary). Unit 04 extension. */
    attachments?: { slot: number; part: string; uid: U64 }[];
  }
}

export const SLOT_NAMES: Record<number, string> = {
  1: 'drone',
  2: 'primary',
  3: 'secondary',
  4: 'ability',
  5: 'gadget',
  6: 'extra',
};
/** Pawn spawn comp slot → inventory slot for weapons. */
export const PAWN_WEAPON_COMPS: Record<number, number> = { [0xc2cfdc64]: 2, [0x70d8a5b4]: 3 };

/**
 * Last assignment per slot over the given player entities' inventories ("0" = empty, dropped). An empty
 * assignment clears a slot only on the inventory that filled it: a player can get a fresh, all-empty
 * inventory near the round end (corpus: one at t = 210.7 of 214.5), which must not wipe the loadout.
 */
export function finalSlots(tree: PlayerTree, playerEnts: ReadonlySet<string>): Map<number, string> {
  const all: (SlotAssignment & { inv: string })[] = [];
  for (const [inv, owner] of tree.inventoryOwner)
    if (playerEnts.has(owner)) for (const a of tree.slots.get(inv) ?? []) all.push({ ...a, inv });
  all.sort((a, b) => a.t - b.t);
  const last = new Map<number, { item: string; inv: string }>();
  for (const a of all) {
    const cur = last.get(a.slot);
    if (a.item === '0' && cur && cur.inv !== a.inv) continue;
    last.set(a.slot, { item: a.item, inv: a.inv });
  }
  const out = new Map<number, string>();
  for (const [slot, { item }] of last) if (item !== '0') out.set(slot, item);
  return out;
}

/** Item-model spawns by resource uid; uids whose spawns disagree on their parts are left out. */
function weaponSpawnsByUid(scan: EntityScan): Map<string, SpawnInfo> {
  const out = new Map<string, SpawnInfo>();
  const ambiguous = new Set<string>();
  const key = (s: SpawnInfo) => s.comps.map((c) => `${c.uid}:${c.slot}`).join(',');
  for (const life of allLives(scan)) {
    const s = life.spawn;
    if (!s || s.uid === '0' || !s.tags.includes(TAG.item)) continue;
    const prev = out.get(s.uid);
    if (prev && key(prev) !== key(s)) ambiguous.add(s.uid);
    else if (!prev) out.set(s.uid, s);
  }
  for (const u of ambiguous) out.delete(u);
  return out;
}

function attachmentsFor(
  scan: EntityScan,
  weapons: Map<string, SpawnInfo>,
  ctx: DecodeContext,
  player: number,
): Loadout['attachments'] {
  let pawn: SpawnInfo | undefined;
  for (const [ent, p] of Object.entries(ctx.pawnToPlayer)) {
    if (p !== player) continue;
    const s = scan.lives.get(ent)?.spawn;
    if (s && (!pawn || s.t >= pawn.t)) pawn = s;
  }
  if (!pawn) return undefined;
  const out: NonNullable<Loadout['attachments']> = [];
  for (const comp of pawn.comps) {
    const slot = PAWN_WEAPON_COMPS[comp.slot];
    if (slot === undefined || comp.uid === '0') continue;
    for (const part of weapons.get(comp.uid)?.comps ?? [])
      if (part.uid !== '0') out.push({ slot, part: hex32(part.slot), uid: part.uid });
  }
  return out.length ? out : undefined;
}

function itemsOf(tree: PlayerTree, ents: ReadonlySet<string>): Loadout['items'] {
  const items: Loadout['items'] = [];
  for (const [slot, item] of [...finalSlots(tree, ents)].sort((a, b) => a[0] - b[0])) {
    const node = tree.itemAssetNode.get(item);
    const asset = node ? tree.assets.get(node) : undefined;
    const entry: Loadout['items'][number] = { slot };
    if (asset?.asset && asset.asset !== '0') {
      entry.weaponHash = asset.asset;
      const name = weaponByHash(asset.asset)?.name;
      if (name) entry.name = name;
    }
    if (asset?.uid2 && asset.uid2 !== '0') entry.itemUid = asset.uid2;
    if (entry.weaponHash || entry.itemUid) items.push(entry);
  }
  return items;
}

/** Latest slot-assignment time over a player entity's inventories (picks the entity to report). */
function lastActivity(tree: PlayerTree, playerEnt: string): number {
  let t = Number.NEGATIVE_INFINITY;
  for (const [inv, owner] of tree.inventoryOwner)
    if (owner === playerEnt) for (const a of tree.slots.get(inv) ?? []) t = Math.max(t, a.t);
  return t;
}

function decode(ps: PacketStream, ctx: DecodeContext): LoadoutsResult {
  const tree = playerTree(ps);
  const entIdx = playerEntityIndex(tree, ctx.playerIndexById);
  const scan = Object.keys(ctx.pawnToPlayer).length ? scanEntities(ps) : undefined;
  const weapons = scan ? weaponSpawnsByUid(scan) : new Map<string, SpawnInfo>();
  // one group per header player (a reconnect can create a second player entity), else per entity
  const groups = new Map<string, { player?: number; ents: Set<string> }>();
  for (const playerEnt of new Set(tree.inventoryOwner.values())) {
    const player = entIdx.get(playerEnt);
    const key = player === undefined ? `e${playerEnt}` : `p${player}`;
    const g = groups.get(key);
    if (g) g.ents.add(playerEnt);
    else groups.set(key, { player, ents: new Set([playerEnt]) });
  }
  const loadouts: Loadout[] = [];
  for (const { player, ents } of groups.values()) {
    const items = itemsOf(tree, ents);
    // empty inventories of players missing from the header (left / joined mid-match)
    if (player === undefined && !items.length) continue;
    const ent = [...ents].sort((a, b) => lastActivity(tree, b) - lastActivity(tree, a))[0];
    const lo: Loadout = { entityId: ent, items };
    // header id for known players (a paired roster slot can carry another id in the tree)
    const playerId =
      (player !== undefined ? ctx.players[player]?.playerId : undefined) ?? tree.playerIdByEntity.get(ent);
    if (playerId) lo.playerId = playerId;
    if (player !== undefined) {
      lo.playerIndex = player;
      const att = scan ? attachmentsFor(scan, weapons, ctx, player) : undefined;
      if (att) lo.attachments = att;
    }
    loadouts.push(lo);
  }
  loadouts.sort((a, b) => (a.playerIndex ?? 99) - (b.playerIndex ?? 99));
  const missing = ctx.players.length - loadouts.filter((l) => l.playerIndex !== undefined).length;
  if (missing > 0) ctx.warnings.push(`loadouts: ${missing} players without an inventory`);
  return { loadouts };
}

export function decodeLoadouts(ps: PacketStream, ctx: DecodeContext): LoadoutsResult {
  try {
    return decode(ps, ctx);
  } catch (e) {
    ctx.warnings.push(`loadouts: ${e instanceof Error ? e.message : String(e)}`);
    return { loadouts: [] };
  }
}
