/**
 * Property-tree records of replays before Y11S3 (unit 142; docs/research/rec-legacy.md §6.1). Measured on
 * the 21 local Y9S3 rounds. The game state is the same property tree the Siege X parser reads
 * (rec-format.md): `0x23 [u64 entity][u32 hash][u8 n][n]` sets a property on an entity, `0x22 [u32 hash]
 * [u8 n][n]` and `0x26 [u32 hash][u32 index][u8 n][n]` continue on that entity, and `0x1b [u64 parent]
 * [u32 hash][u64 child]` links a child entity. r6-dissect's fixed offsets from a marker miss these records
 * from Y9S3 on (the stats entity id comes before the counter, not 30 bytes after it), so this reader
 * resolves the owning entity of each value instead.
 *
 *  - Stats entity per player (`0x389B21EB` link): kills `0x9DB1D21C`, deaths `0x725D9CCD`, assists
 *    `0x9E7F734D`, score `0x804FDAEC`, all match totals.
 *  - Team entity (the player record's team reference `0x50161C95`): the team score, same hash
 *    `0x804FDAEC`. Its first value in the file is the score before the round, its last the score after.
 *  - Defuser entity per player (`0xCA8DC027` link): the defuser timer `0xD958C8A9` is one of its
 *    properties, so the timer names the player carrying the defuser.
 */

/** Property and link hashes (little-endian u32 in the file). */
export const TREE = {
  kills: 0x9db1d21c,
  deaths: 0x725d9ccd,
  assists: 0x9e7f734d,
  score: 0x804fdaec,
  teamRef: 0x50161c95,
  statsLink: 0x389b21eb,
  defuserLink: 0xca8dc027,
} as const;

export type Counter = 'kills' | 'deaths' | 'assists' | 'score';
const COUNTERS: Counter[] = ['kills', 'deaths', 'assists', 'score'];

/** How far back (bytes) the owner of a `0x22` property is looked for. */
const OWNER_WINDOW = 768;
/** Properties of one chain followed before giving up. */
const MAX_CHAIN = 96;

import { findAll } from './bytes';

const le = (x: number) => [x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff];

/** Hex of 8 bytes (an entity id as stored). */
export function entityHex(b: Uint8Array, at: number): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += b[at + i].toString(16).padStart(2, '0');
  return s;
}

/**
 * Entity that owns the property whose 4 hash bytes start at `h`. For a `0x22` property, the `0x23` token
 * that starts the chain of `0x22` / `0x26` properties it is part of: the chain is parsed forward from each
 * candidate and must land exactly on `h`. Otherwise (or when no chain fits) the `0x23` token right before
 * it. Undefined when neither fits.
 */
export function ownerOf(b: Uint8Array, h: number): string | undefined {
  const chained = h >= 1 && b[h - 1] === 0x22 ? chainOwner(b, h - 1) : undefined;
  if (chained) return chained;
  if (h >= 9 && b[h - 9] === 0x23) return entityHex(b, h - 8);
  return undefined;
}

/** The `0x23` token whose property chain reaches the `0x22` tag at `target`. */
function chainOwner(b: Uint8Array, target: number): string | undefined {
  for (let p = target - 14; p >= Math.max(0, target - OWNER_WINDOW); p--) {
    if (b[p] !== 0x23) continue;
    // 0x23 [u64 entity] [u32 hash][u8 n][n], then 0x22 / 0x26 properties up to the target
    let o = p + 13;
    o += 1 + b[o];
    for (let k = 0; k < MAX_CHAIN && o < target; k++) {
      if (b[o] === 0x22) o += 5;
      else if (b[o] === 0x26) o += 9;
      else break;
      if (o >= target) break;
      o += 1 + b[o];
    }
    if (o === target) return entityHex(b, p + 1);
  }
  return undefined;
}

export interface TreeLink {
  parent: string;
  child: string;
  /** Body offset of the `0x1b` token. */
  at: number;
}

export interface CounterValue {
  v: number;
  at: number;
}

export interface TreeResult {
  statsLinks: TreeLink[];
  defuserLinks: TreeLink[];
  /** Counter values per owning entity, in file order. */
  counters: Map<string, Record<Counter, CounterValue[]>>;
}

/** Every `0x1b [parent] [hash] [child]` link with a non-zero child, in file order. */
export function readLinks(b: Uint8Array, hash: number): TreeLink[] {
  const out: TreeLink[] = [];
  for (const i of findAll(b, le(hash))) {
    if (i < 9 || b[i - 9] !== 0x1b || i + 12 > b.length) continue;
    const child = entityHex(b, i + 4);
    if (/^0+$/.test(child)) continue;
    out.push({ parent: entityHex(b, i - 8), child, at: i - 9 });
  }
  return out;
}

/** Stats / defuser links and the counter values of every entity (see the file comment). */
export function readTree(b: Uint8Array): TreeResult {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const counters = new Map<string, Record<Counter, CounterValue[]>>();
  for (const name of COUNTERS) {
    for (const h of findAll(b, le(TREE[name]))) {
      if (h + 9 > b.length || b[h + 4] !== 4) continue;
      const ent = ownerOf(b, h);
      if (!ent) continue;
      let rec = counters.get(ent);
      if (!rec) {
        rec = { kills: [], deaths: [], assists: [], score: [] };
        counters.set(ent, rec);
      }
      rec[name].push({ v: dv.getInt32(h + 5, true), at: h });
    }
  }
  return { statsLinks: readLinks(b, TREE.statsLink), defuserLinks: readLinks(b, TREE.defuserLink), counters };
}

/**
 * Player record fields before the name property (`22 07 94 9B DC`) at `nameAt`: the player entity (from
 * the defuser link `1b [player] 27 C0 8D CA`) and the team entity (`22 95 1C 16 50 08 [team]`). Both lie in
 * the few dozen bytes before the name.
 */
export function playerRecordRefs(b: Uint8Array, nameAt: number): { entity?: string; teamEntity?: string } {
  const from = Math.max(0, nameAt - 64);
  const out: { entity?: string; teamEntity?: string } = {};
  const tr = le(TREE.teamRef);
  const dl = le(TREE.defuserLink);
  for (let i = nameAt - 14; i >= from; i--) {
    if (
      out.teamEntity === undefined &&
      b[i] === 0x22 &&
      b[i + 1] === tr[0] &&
      b[i + 2] === tr[1] &&
      b[i + 3] === tr[2] &&
      b[i + 4] === tr[3] &&
      b[i + 5] === 8
    )
      out.teamEntity = entityHex(b, i + 6);
    if (
      out.entity === undefined &&
      b[i] === 0x1b &&
      i + 13 <= nameAt &&
      b[i + 9] === dl[0] &&
      b[i + 10] === dl[1] &&
      b[i + 11] === dl[2] &&
      b[i + 12] === dl[3]
    )
      out.entity = entityHex(b, i + 1);
  }
  return out;
}
