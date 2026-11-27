/**
 * Object graph of the property tree (`0BDD8FA9`) restricted to what the weapons decoder needs.
 *
 * Cursor model (verified on the Y11S3 corpus; the tokenizer's own `ent` is only right for 0x23/0x18):
 *   0x18 block  [ent]                    cursor := ent
 *   0x23 eprop  [ent][hash][value]       cursor := ent; ent.hash := value
 *   0x22 prop   [hash][value]            cursor.hash := value
 *   0x1b link   [owner][hash][child][cls] owner.hash := child; cursor := owner
 *   0x1a decl   [hash][child][cls]       cursor.hash := child  (cursor unchanged)
 *   0x1e aref   [hash][i][child][cls]    cursor.hash[i] := child (cursor unchanged)
 * Evidence: after `link slot -0x29AA7AA5-> instance`, the following 0x22 props (slot index, 0x8990C9E6,
 * 0x30EF638D) belong to the slot (they are re-sent later with an explicit 0x23 on the slot), and
 * `link inv -0x34C6389B-> 0` is followed by inventory props (0x2477AC66 / 0xEB28D56F).
 * A child of "0" is a null reference (slot emptied / not yet created).
 */
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import {
  type PropToken,
  TOK,
  type TokenizeResult,
  tokenizeRecord,
  valI32,
  valU8,
  valU64,
} from '../../core/propertyTree';
import { WH } from './hashes';

export interface Edge {
  t: number;
  parent: string;
  hash: number;
  /** "0" = null reference. */
  child: string;
  cls: number;
}

export interface Sample<V> {
  t: number;
  v: V;
}

/** Ammo-object values sent in one property record (undefined = not sent, hold the previous value). */
export interface AmmoStep {
  t: number;
  mag?: number;
  reserve?: number;
  total?: number;
  capacity?: number;
}

export interface WeaponGraph {
  /** child entity → edges that referenced it (file order). Null children are not indexed here. */
  parents: Map<string, Edge[]>;
  /** parent entity → edges (file order, including null children). */
  children: Map<string, Edge[]>;
  /** Small integer props of interest (slot index, held slot) per entity. */
  ints: Map<string, Map<number, Sample<number>[]>>;
  /** u64 props of interest (player id, item uid) per entity, as decimal strings. */
  ids: Map<string, Map<number, Sample<string>[]>>;
  /** Per entity carrying any ammo field: one step per property record that touched it. */
  ammo: Map<string, AmmoStep[]>;
  /** Property records that did not tokenize to the end. */
  badRecords: number;
  records: number;
}

const INT_PROPS = new Set<number>([WH.slotIndex, WH.heldSlot]);
const ID_PROPS = new Set<number>([WH.playerId, WH.itemUid]);
const AMMO_KEY: Record<number, keyof Omit<AmmoStep, 't'>> = {
  [WH.magazine]: 'mag',
  [WH.reserve]: 'reserve',
  [WH.total]: 'total',
  [WH.capacity]: 'capacity',
};

/** Small integer value: u8, u16 or (signed) i32 by length. */
function num(buf: Uint8Array, t: PropToken): number | undefined {
  if (t.len === 1) return valU8(buf, t);
  if (t.len === 2) return buf[t.valueAt] | (buf[t.valueAt + 1] << 8);
  if (t.len === 4) return valI32(buf, t);
  return undefined;
}

/** Ammo counts outside this range (e.g. a −1 "unlimited" sentinel) are not counts: ignored. */
const AMMO_MAX = 32767;

/**
 * Tokens safe to read. When a record does not tokenize to its end, the last value token may run past
 * the record's declared length (its value would be padding / the next packet): drop such tokens.
 */
export function safeTokens(data: Uint8Array, r: TokenizeResult): PropToken[] {
  if (r.ok) return r.tokens;
  const n = data.length >= 5 ? (data[1] | (data[2] << 8) | (data[3] << 16) | (data[4] << 24)) >>> 0 : 0;
  const limit = Math.min(data.length, 5 + n);
  return r.tokens.filter((tk) => tk.valueAt + tk.len <= limit);
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

function pushProp<V>(
  m: Map<string, Map<number, Sample<V>[]>>,
  ent: string,
  hash: number,
  s: Sample<V>,
): void {
  let byHash = m.get(ent);
  if (!byHash) {
    byHash = new Map();
    m.set(ent, byHash);
  }
  push(byHash, hash, s);
}

export function emptyGraph(): WeaponGraph {
  return {
    parents: new Map(),
    children: new Map(),
    ints: new Map(),
    ids: new Map(),
    ammo: new Map(),
    badRecords: 0,
    records: 0,
  };
}

/** Feed one tokenized record (or the static snapshot) at time `t` into the graph. */
export function walkTokens(g: WeaponGraph, buf: Uint8Array, tokens: PropToken[], t: number): void {
  let cur = '0';
  const steps = new Map<string, AmmoStep>();
  const edge = (parent: string, tk: PropToken) => {
    const e: Edge = { t, parent, hash: tk.hash, child: tk.child ?? '0', cls: tk.hash2 ?? 0 };
    push(g.children, parent, e);
    if (e.child !== '0') push(g.parents, e.child, e);
  };
  for (const tk of tokens) {
    switch (tk.op) {
      case TOK.block:
        cur = tk.ent;
        continue;
      case TOK.link:
        edge(tk.ent, tk);
        cur = tk.ent;
        continue;
      case TOK.decl:
      case TOK.arrRef:
        edge(cur, tk);
        continue;
      case TOK.entProp:
        cur = tk.ent;
        break;
      case TOK.prop:
        break;
      default:
        continue; // 0x26 array elements: not needed
    }
    // 0x22 / 0x23 value on `cur`
    const key = AMMO_KEY[tk.hash];
    if (key !== undefined) {
      const v = num(buf, tk);
      if (v === undefined || v < 0 || v > AMMO_MAX) continue;
      let s = steps.get(cur);
      if (!s) {
        s = { t };
        steps.set(cur, s);
      }
      s[key] = v;
    } else if (INT_PROPS.has(tk.hash)) {
      const v = num(buf, tk);
      if (v !== undefined) pushProp(g.ints, cur, tk.hash, { t, v });
    } else if (ID_PROPS.has(tk.hash) && tk.len === 8) {
      pushProp(g.ids, cur, tk.hash, { t, v: valU64(buf, tk) });
    }
  }
  for (const [ent, s] of steps) push(g.ammo, ent, s);
}

/** Walk the static snapshot (t = 0) and every property record of a round. */
export function buildWeaponGraph(ps: PacketStream): WeaponGraph {
  const g = emptyGraph();
  const st = ps.static(CHANNEL.properties);
  if (st) {
    const r = tokenizeRecord(st);
    if (!r.ok) g.badRecords++;
    walkTokens(g, st, safeTokens(st, r), 0);
  }
  for (const p of ps.byType(CHANNEL.properties)) {
    g.records++;
    const r = tokenizeRecord(p.data);
    if (!r.ok) g.badRecords++;
    walkTokens(g, p.data, safeTokens(p.data, r), p.t);
  }
  return g;
}

// ── lookups ──

/** Last sample with `t ≤ at`, else the first sample (values set slightly after `at`). */
export function sampleAt<V>(arr: Sample<V>[] | undefined, at: number): V | undefined {
  if (!arr?.length) return undefined;
  let v = arr[0].v;
  for (const s of arr) {
    if (s.t > at) break;
    v = s.v;
  }
  return v;
}

export function intsOf(g: WeaponGraph, ent: string, hash: number): Sample<number>[] | undefined {
  return g.ints.get(ent)?.get(hash);
}

export function idsOf(g: WeaponGraph, ent: string, hash: number): Sample<string>[] | undefined {
  return g.ids.get(ent)?.get(hash);
}

/** Latest parent edge of `child` at time `at` (falls back to the first edge). */
export function parentAt(g: WeaponGraph, child: string, at = Number.POSITIVE_INFINITY): Edge | undefined {
  const es = g.parents.get(child);
  if (!es?.length) return undefined;
  let hit = es[0];
  for (const e of es) {
    if (e.t > at) break;
    hit = e;
  }
  return hit;
}

/**
 * Child referenced by `parent.hash` at time `at`: the latest edge with `t ≤ at` when it is non-null,
 * otherwise the first non-null reference set within `grace` seconds after `at`.
 */
export function childAt(
  g: WeaponGraph,
  parent: string,
  hash: number | ((h: number) => boolean),
  at: number,
  grace = 1,
): string | undefined {
  const es = g.children.get(parent);
  if (!es) return undefined;
  const match = typeof hash === 'number' ? (h: number) => h === hash : hash;
  let last: Edge | undefined;
  for (const e of es) {
    if (!match(e.hash)) continue;
    if (e.t <= at) {
      last = e;
      continue;
    }
    if ((last && last.child !== '0') || e.t > at + grace) break;
    if (e.child !== '0') return e.child;
  }
  return last && last.child !== '0' ? last.child : undefined;
}
