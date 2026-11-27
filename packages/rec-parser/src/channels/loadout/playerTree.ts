/**
 * One pass over the property tree `0BDD8FA9` (static snapshot + frame records) that indexes the
 * per-player sub-trees units 04's decoders need (docs/units/04-devices-health.md):
 *
 *   player ent ─C845D4EE─ playerid (u64)
 *     ├─C4DC5441→ health component: C9762625 hp · 72A64911 max hp · A5F688E7 state · F9995E72 bleed ·
 *     │                              38DF5F91 downed flag · FB9DBF08 hp/max ratio
 *     └─39E5D1E8→ inventory (class 7BB59F57)
 *           └─<slot field>→ item  (slot fields: BCACE5ED drone, 2BA12793 primary, 83409903 secondary,
 *                                 C7A0D64C ability, F7B590D8 gadget, 34C6389B 6th)
 *                 ├─16579CD1 (decl)→ X ─29AA7AA5→ Y: 88BE9E0E asset id (u64), 0CEF97B2 2nd uid, 2477AC66 slot
 *                 └─29AA7AA5→ Z … arrays (D261B018[]) → controller nodes with 0AD3AA3E = entity-channel id
 *
 * Tokens carry an explicit entity only for 0x18 / 0x23 / 0x1b (parent); 0x22 properties, 0x1a
 * declarations and 0x1e array references belong to the most recent explicit entity ("context", which
 * after a 0x1b link is the link's owner, not the entity `tokenizeRecord` reports). Tracked here.
 * Slot fields appear either as a 0x1b link (`inventory -slot-> item`) or as a 0x1a decl in the
 * inventory's context. Hash facts for health/loadout slots: prestonwillis10/r6-dissect (MIT, © 2022
 * Benjamin Ryan) — facts only, reimplemented and re-verified on Y11S3.
 */
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import { type PropToken, TOK, tokenizeRecord, valF32, valU32, valU64 } from '../../core/propertyTree';

export const PT = {
  playerId: 0xc845d4ee,
  healthLink: 0xc4dc5441,
  hp: 0xc9762625,
  maxHp: 0x72a64911,
  state: 0xa5f688e7,
  bleed: 0xf9995e72,
  downed: 0x38df5f91,
  hpRatio: 0xfb9dbf08,
  inventoryLink: 0x39e5d1e8,
  itemHolder: 0x16579cd1,
  itemNode: 0x29aa7aa5,
  assetId: 0x88be9e0e,
  assetUid2: 0x0cef97b2,
  owner: 0x0ad3aa3e,
  /** Weapon / gadget magazine count (u32) on the item's ammo node (unit 02 fact). */
  magazine: 0xde96ca77,
} as const;

/** Inventory slot fields → slot number (1 drone, 2 primary, 3 secondary, 4 ability, 5 gadget, 6 ?). */
export const SLOT_FIELDS: Record<number, number> = {
  [0xbcace5ed]: 1,
  [0x2ba12793]: 2,
  [0x83409903]: 3,
  [0xc7a0d64c]: 4,
  [0xf7b590d8]: 5,
  [0x34c6389b]: 6,
};

/** One health-component change set (fields present in this record only). */
export interface HealthChange {
  t: number;
  hp?: number;
  max?: number;
  state?: number;
  bleed?: number;
  downed?: number;
}

export interface SlotAssignment {
  t: number;
  slot: number;
  /** Item entity; "0" = slot emptied. */
  item: string;
}

export interface PlayerTree {
  /** property-tree player entity → header playerid */
  playerIdByEntity: Map<string, string>;
  /** health component → player entity */
  healthOwner: Map<string, string>;
  /** entity → health-field changes in time order (t = 0 = static snapshot); look up by healthOwner keys */
  health: Map<string, HealthChange[]>;
  /** inventory → player entity */
  inventoryOwner: Map<string, string>;
  /** parent → slot assignments in time order; look up by inventoryOwner keys */
  slots: Map<string, SlotAssignment[]>;
  /** item → asset node Y (via 16579CD1 → 29AA7AA5) */
  itemAssetNode: Map<string, string>;
  /** asset node Y → { asset id, second uid } */
  assets: Map<string, { asset?: string; uid2?: string }>;
  /** parent → children (0x1b links, 0x1a decls and 0x1e array refs in context) */
  children: Map<string, Set<string>>;
  /** node → entity-channel ids it references through 0AD3AA3E */
  ownerRefs: Map<string, Set<string>>;
  /** ammo node → magazine values in time order (DE96CA77) */
  magazine: Map<string, { t: number; n: number }[]>;
  /** Records that failed to tokenize completely. */
  badRecords: number;
}

const cache = new WeakMap<PacketStream, PlayerTree>();

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}
function addTo<K, V>(m: Map<K, Set<V>>, k: K, v: V): void {
  const s = m.get(k);
  if (s) s.add(v);
  else m.set(k, new Set([v]));
}

/** Build the index from raw property records (exported for synthetic tests). */
export function indexPropertyRecords(records: { t: number; data: Uint8Array }[]): PlayerTree {
  const tree: PlayerTree = {
    playerIdByEntity: new Map(),
    healthOwner: new Map(),
    health: new Map(),
    inventoryOwner: new Map(),
    slots: new Map(),
    itemAssetNode: new Map(),
    assets: new Map(),
    children: new Map(),
    ownerRefs: new Map(),
    magazine: new Map(),
    badRecords: 0,
  };
  const holderOf = new Map<string, string>(); // item → X
  const nodeOf = new Map<string, string>(); // X → Y
  for (const rec of records) {
    const tr = tokenizeRecord(rec.data);
    if (!tr.ok) tree.badRecords++;
    const buf = rec.data;
    let ctx = '0';
    // Pending health change per entity within this record. Recorded for any entity carrying the health
    // hashes, whatever the token order; consumers filter by `healthOwner`.
    const pending = new Map<string, HealthChange>();
    const hc = (ent: string): HealthChange => {
      let c = pending.get(ent);
      if (!c) {
        c = { t: rec.t };
        pending.set(ent, c);
      }
      return c;
    };
    for (const t of tr.tokens) {
      if (t.op === TOK.block || t.op === TOK.entProp || t.op === TOK.link) ctx = t.ent;
      switch (t.op) {
        case TOK.link:
          linkToken(tree, t, rec.t, nodeOf);
          break;
        case TOK.decl:
        case TOK.arrRef:
          declToken(tree, t, ctx, rec.t, holderOf, nodeOf);
          break;
        case TOK.prop:
          propToken(tree, buf, t, ctx, rec.t, hc);
          break;
        case TOK.entProp:
          propToken(tree, buf, t, t.ent, rec.t, hc);
          break;
      }
    }
    for (const [ent, c] of pending) push(tree.health, ent, c);
  }
  for (const [item, x] of holderOf) {
    const y = nodeOf.get(x);
    if (y) tree.itemAssetNode.set(item, y);
  }
  return tree;
}

function linkToken(tree: PlayerTree, t: PropToken, time: number, nodeOf: Map<string, string>): void {
  const child = t.child ?? '0';
  if (t.hash === PT.healthLink && child !== '0') tree.healthOwner.set(child, t.ent);
  else if (t.hash === PT.inventoryLink && child !== '0') tree.inventoryOwner.set(child, t.ent);
  // slot fields are recorded on any parent (filtered by `inventoryOwner` at use), so token order
  // between the inventory link and its slots does not matter
  else if (SLOT_FIELDS[t.hash] !== undefined)
    push(tree.slots, t.ent, { t: time, slot: SLOT_FIELDS[t.hash], item: child });
  else if (t.hash === PT.itemNode && child !== '0') nodeOf.set(t.ent, child);
  if (child !== '0') addTo(tree.children, t.ent, child);
}

function declToken(
  tree: PlayerTree,
  t: PropToken,
  ctx: string,
  time: number,
  holderOf: Map<string, string>,
  nodeOf: Map<string, string>,
): void {
  const child = t.child ?? '0';
  if (t.op === TOK.decl) {
    if (SLOT_FIELDS[t.hash] !== undefined && ctx !== '0')
      push(tree.slots, ctx, { t: time, slot: SLOT_FIELDS[t.hash], item: child });
    else if (t.hash === PT.itemHolder && child !== '0') holderOf.set(ctx, child);
    else if (t.hash === PT.itemNode && child !== '0') nodeOf.set(ctx, child);
  }
  if (child !== '0' && ctx !== '0') addTo(tree.children, ctx, child);
}

/** `ent` = the entity the property belongs to (explicit for 0x23, the context entity for 0x22). */
function propToken(
  tree: PlayerTree,
  buf: Uint8Array,
  t: PropToken,
  ent: string,
  time: number,
  hc: (ent: string) => HealthChange,
): void {
  switch (t.hash) {
    case PT.playerId:
      if (t.len === 8) tree.playerIdByEntity.set(ent, valU64(buf, t));
      return;
    case PT.assetId:
    case PT.assetUid2: {
      if (t.len !== 8) return;
      let a = tree.assets.get(ent);
      if (!a) {
        a = {};
        tree.assets.set(ent, a);
      }
      if (t.hash === PT.assetId) a.asset = valU64(buf, t);
      else a.uid2 = valU64(buf, t);
      return;
    }
    case PT.owner:
      if (t.len === 8) addTo(tree.ownerRefs, ent, valU64(buf, t));
      return;
    case PT.magazine:
      if (t.len === 4) push(tree.magazine, ent, { t: time, n: valU32(buf, t) });
      return;
    case PT.hp:
    case PT.maxHp:
    case PT.state:
    case PT.bleed: {
      if (t.len !== 4) return;
      const c = hc(ent);
      if (t.hash === PT.hp) c.hp = valU32(buf, t);
      else if (t.hash === PT.maxHp) c.max = valU32(buf, t);
      else if (t.hash === PT.state) c.state = valU32(buf, t);
      else c.bleed = valF32(buf, t);
      return;
    }
    case PT.downed: {
      if (t.len !== 1) return;
      hc(ent).downed = buf[t.valueAt];
      return;
    }
  }
}

/** Property records of a round (static snapshot at t = 0 first). */
export function propertyRecords(ps: PacketStream): { t: number; data: Uint8Array }[] {
  const out: { t: number; data: Uint8Array }[] = [];
  const st = ps.static(CHANNEL.properties);
  if (st) out.push({ t: 0, data: st });
  for (const p of ps.byType(CHANNEL.properties)) out.push({ t: p.t, data: p.data });
  return out;
}

/** Cached per PacketStream. */
export function playerTree(ps: PacketStream): PlayerTree {
  let tree = cache.get(ps);
  if (!tree) {
    tree = indexPropertyRecords(propertyRecords(ps));
    cache.set(ps, tree);
  }
  return tree;
}

/**
 * property-tree player entity → player index (via header playerid). When exactly one header player is
 * missing from the tree and exactly one tree playerid is missing from the header, they are paired: the
 * tree can carry a different id for a roster slot (corpus: 1 of 171 rounds, same side, unrelated id).
 */
export function playerEntityIndex(
  tree: PlayerTree,
  playerIndexById: Record<string, number>,
): Map<string, number> {
  const out = new Map<string, number>();
  const unknownIds = new Set<string>();
  for (const [ent, pid] of tree.playerIdByEntity) {
    const i = playerIndexById[pid];
    if (i !== undefined) out.set(ent, i);
    else unknownIds.add(pid);
  }
  const mapped = new Set(out.values());
  const missing = Object.values(playerIndexById).filter((i) => !mapped.has(i));
  if (missing.length === 1 && unknownIds.size === 1) {
    const [pid] = unknownIds;
    for (const [ent, id] of tree.playerIdByEntity) if (id === pid) out.set(ent, missing[0]);
  }
  return out;
}

/** Keys claimed by exactly one player (keys claimed by several players are dropped). */
export function uniqueOwners(pairs: Iterable<[string, number]>): Map<string, number> {
  const out = new Map<string, number>();
  const bad = new Set<string>();
  for (const [k, p] of pairs) {
    const prev = out.get(k);
    if (prev === undefined) out.set(k, p);
    else if (prev !== p) bad.add(k);
  }
  for (const k of bad) out.delete(k);
  return out;
}

/**
 * Walk each known player's inventory sub-tree (children up to `depth` levels below the inventory) and
 * collect the keys `pick` returns per node; keys reached from several players are dropped.
 */
export function inventoryNodeOwners(
  tree: PlayerTree,
  entityToPlayer: Map<string, number>,
  depth: number,
  pick: (node: string) => Iterable<string>,
): Map<string, number> {
  const pairs: [string, number][] = [];
  for (const [inv, playerEnt] of tree.inventoryOwner) {
    const player = entityToPlayer.get(playerEnt);
    if (player === undefined) continue;
    const seen = new Set<string>([inv, playerEnt]);
    let frontier = [...(tree.children.get(inv) ?? [])];
    for (let d = 0; d < depth && frontier.length; d++) {
      const next: string[] = [];
      for (const node of frontier) {
        if (seen.has(node)) continue;
        seen.add(node);
        for (const key of pick(node)) pairs.push([key, player]);
        for (const c of tree.children.get(node) ?? []) if (!seen.has(c)) next.push(c);
      }
      frontier = next;
    }
  }
  return uniqueOwners(pairs);
}
