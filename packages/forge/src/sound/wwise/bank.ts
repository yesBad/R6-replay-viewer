/**
 * Wwise bank container (BKHD + HIRC [+ STID, DIDX/DATA, INIT, STMG, ENVS, PLAT]) → `WwiseBank` with a
 * per-id object table; objects are parsed lazily (`getObject`) or all at once, strictly (`checkBank`).
 */
import type { WwiseBank } from '../../contracts';
import { view } from '../../core/bytes';
import { HIRC, type HircObject, HircSizeError, PARSED_TYPES, parseHircObject } from './hirc';
import { BinReader } from './reader';

/** Forge class id of a Wwise bank resource (payload: u32 class, u32 bankId, u32 0, u32 len, BKHD…). */
export const BANK_CLASS = 0x82688e42;

/** FNV-1("sfx") — the non-localised bank language. */
export const LANGUAGE_SFX = 0x17705d3e;

export interface BankChunk {
  tag: string;
  offset: number;
  size: number;
}

export interface HircIndexEntry {
  type: number;
  /** Offset of the id field (start of the declared section). */
  offset: number;
  /** Declared section size (includes the u32 id). */
  size: number;
}

/** `WwiseBank` plus header details; returned by `parseBank`. */
export interface ParsedBank extends WwiseBank {
  language: number;
  projectId: number;
  altValues: number;
  bankType: number;
  chunks: BankChunk[];
  /** Objects in file order (the `objects` map keeps the first object per id). */
  order: HircIndexEntry[];
  /** Object count per HIRC type. */
  typeCounts: Record<number, number>;
  /** Objects whose type has no body parser (skipped by size). */
  unknownCount: number;
  /** Objects sharing an id with an earlier object in this bank. */
  duplicateIds: number;
  /** STID: bank id → name. */
  bankNames?: Map<number, string>;
  /** DIDX: in-memory media id → byte range in `bytes` (inside DATA). */
  media?: Map<number, { offset: number; size: number }>;
}

function tagAt(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

/**
 * Locate the BKHD start: accepts a raw bank (`BKHD…`) or a forge bank payload
 * (`u32 class 0x82688E42, u32 bankId, u32 0, u32 blobLen, BKHD…`).
 */
export function bankBlob(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length >= 8 && tagAt(bytes, 0) === 'BKHD') return bytes;
  if (bytes.length >= 24 && tagAt(bytes, 16) === 'BKHD') {
    const len = view(bytes).getUint32(12, true);
    return bytes.subarray(16, Math.min(bytes.length, 16 + len));
  }
  return undefined;
}

/**
 * Parse a bank's chunk list and HIRC object table. Input: the bank blob starting at `BKHD` (the forge
 * resource payload sliced to `[16, 16 + u32@12)`), or the whole payload (sliced here). Returns undefined
 * when the bytes are not a bank or the container is malformed (use `parseBankOrThrow` for the reason).
 * `bank.bytes` is the blob; object bodies are parsed lazily (`getObject` / `checkBank`).
 */
export function parseBank(input: Uint8Array): ParsedBank | undefined {
  try {
    return parseBankOrThrow(input);
  } catch (e) {
    if (e instanceof RangeError) return undefined;
    throw e;
  }
}

/**
 * `parseBank` that throws a RangeError on a malformed container (chunk or HIRC overrun, bad object size,
 * truncated STID); still undefined when the bytes are not a bank at all.
 */
export function parseBankOrThrow(input: Uint8Array): ParsedBank | undefined {
  const bytes = bankBlob(input);
  if (!bytes) return undefined;
  const dv = view(bytes);
  const chunks: BankChunk[] = [];
  for (let o = 0; o + 8 <= bytes.length; ) {
    const tag = tagAt(bytes, o);
    const size = dv.getUint32(o + 4, true);
    if (o + 8 + size > bytes.length) throw new RangeError(`bank chunk ${tag} @${o} overruns (${size} B)`);
    chunks.push({ tag, offset: o + 8, size });
    o += 8 + size;
  }
  const bkhd = chunks[0];
  if (bkhd?.tag !== 'BKHD' || bkhd.size < 20) return undefined;
  const h = new BinReader(bytes, bkhd.offset, bkhd.offset + bkhd.size);
  const version = h.u32();
  const id = h.u32();
  const language = h.u32();
  const altValues = h.u32();
  const projectId = h.u32();
  const bankType = h.remaining >= 4 ? h.u32() : 0;

  const bank: ParsedBank = {
    id,
    version,
    objects: new Map(),
    events: [],
    bytes,
    language,
    projectId,
    altValues,
    bankType,
    chunks,
    order: [],
    typeCounts: {},
    unknownCount: 0,
    duplicateIds: 0,
  };

  for (const c of chunks) {
    if (c.tag === 'HIRC') {
      const r = new BinReader(bytes, c.offset, c.offset + c.size);
      const n = r.u32();
      for (let i = 0; i < n; i++) {
        const type = r.u8();
        const size = r.u32();
        const offset = r.pos;
        if (size < 4) throw new RangeError(`HIRC object ${i} @${offset} has size ${size}`);
        r.skip(size);
        const oid = dv.getUint32(offset, true);
        const e: HircIndexEntry = { type, offset, size };
        bank.order.push(e);
        bank.typeCounts[type] = (bank.typeCounts[type] ?? 0) + 1;
        if (!PARSED_TYPES.has(type)) bank.unknownCount++;
        if (bank.objects.has(oid)) bank.duplicateIds++;
        else bank.objects.set(oid, e);
        if (type === HIRC.Event) bank.events.push(oid);
      }
      if (r.pos !== c.offset + c.size)
        throw new RangeError(`HIRC: objects end at ${r.pos}, chunk ends at ${c.offset + c.size}`);
    } else if (c.tag === 'STID') {
      const r = new BinReader(bytes, c.offset, c.offset + c.size);
      r.u32(); // string type
      const n = r.u32();
      bank.bankNames = new Map();
      for (let i = 0; i < n; i++) {
        const bid = r.u32();
        const len = r.u8();
        bank.bankNames.set(bid, String.fromCharCode(...r.bytesOf(len)));
      }
      const own = bank.bankNames.get(id);
      if (own) bank.name = own;
    } else if (c.tag === 'DIDX') {
      const data = chunks.find((x) => x.tag === 'DATA');
      bank.media = new Map();
      for (let o = c.offset; o + 12 <= c.offset + c.size; o += 12) {
        const mid = dv.getUint32(o, true);
        const off = dv.getUint32(o + 4, true);
        const sz = dv.getUint32(o + 8, true);
        bank.media.set(mid, { offset: (data?.offset ?? 0) + off, size: sz });
      }
    }
  }
  return bank;
}

/** Unit 148: the bank version whose STMG layout `readGlobalSettings` reads (the game's Init bank). */
export const STMG_VERSION = 154;

/** Unit 148: one game parameter's default and ramp from the Init bank's STMG `RTPCRamping` table. */
export interface GameParamDefault {
  /** Game parameter id (FNV-1 of its lower-case name). */
  id: number;
  /** The value the parameter holds until the game sets it. */
  value: number;
  /** AkTransitionRampingType: 0 none, 1 slew rate, 2 filtering over time. */
  rampType: number;
  rampUp: number;
  rampDown: number;
  /** Built-in parameter binding (0 = none; e.g. distance, azimuth, listener cone). */
  builtIn: number;
}

/** Unit 148: the Init bank's global settings (STMG) parts the viewer reads. */
export interface GlobalSettings {
  volumeThreshold: number;
  maxVoices: number;
  stateGroups: number;
  switchGroups: number;
  /** Game parameter id → default (STMG `RTPCRamping`). */
  params: Map<number, GameParamDefault>;
}

/**
 * Unit 148: parse a bank's STMG chunk (only the Init bank has one) up to and including its game-parameter
 * table (v154 layout: u16 0, f32 volume threshold, u16 max voices, u16 max dangerous virtual voices; state groups
 * {u32 id, u32 default transition, u32 n, n × (u32 from, u32 to, s32 ms)}; switch groups {u32 id, u32 rtpc,
 * u8 rtpc type, u32 n, n × (f32 x, f32 y, u32 interp)}; params {u32 id, f32 value, u32 ramp type, f32 up,
 * f32 down, u8 built-in}). The acoustic textures after the table are not read. Undefined without an STMG
 * chunk or for another bank version (older layouts differ: game parameters then default to 0); throws a
 * RangeError on a truncated one.
 */
export function readGlobalSettings(bank: ParsedBank): GlobalSettings | undefined {
  const c = bank.chunks.find((x) => x.tag === 'STMG');
  if (!c || bank.version !== STMG_VERSION) return undefined;
  const r = new BinReader(bank.bytes, c.offset, c.offset + c.size);
  r.u16(); // v154: a u16 (0 in the game's Init bank) before the volume threshold
  const volumeThreshold = r.f32();
  const maxVoices = r.u16();
  r.u16(); // max dangerous virtual voices (bank v > 126)
  const stateGroups = r.u32();
  for (let i = 0; i < stateGroups; i++) {
    r.skip(8);
    r.skip(r.u32() * 12);
  }
  const switchGroups = r.u32();
  for (let i = 0; i < switchGroups; i++) {
    r.skip(9);
    r.skip(r.u32() * 12);
  }
  const n = r.u32();
  if (n * 21 > r.remaining) throw new RangeError(`STMG: ${n} game parameters overrun the chunk`);
  const params = new Map<number, GameParamDefault>();
  for (let i = 0; i < n; i++) {
    const p: GameParamDefault = {
      id: r.u32(),
      value: r.f32(),
      rampType: r.u32(),
      rampUp: r.f32(),
      rampDown: r.f32(),
      builtIn: r.u8(),
    };
    if (!params.has(p.id)) params.set(p.id, p);
  }
  return { volumeThreshold, maxVoices, stateGroups, switchGroups, params };
}

/** Strict parses (valid for every caller) and lenient-only parses (never handed to strict callers). */
const strictCache = new WeakMap<WwiseBank, Map<number, HircObject>>();
const lenientCache = new WeakMap<WwiseBank, Map<number, HircObject>>();

function cacheOf(caches: WeakMap<WwiseBank, Map<number, HircObject>>, bank: WwiseBank) {
  let cache = caches.get(bank);
  if (!cache) {
    cache = new Map();
    caches.set(bank, cache);
  }
  return cache;
}

/**
 * Parse (and cache) the object with this id; undefined when absent. Strict (default) throws
 * `HircSizeError` unless the body consumes exactly its declared size; lenient returns whatever parsed
 * (an `{ opaque: true }` stub when the body fails).
 */
export function getObject(bank: WwiseBank, id: number, strict = true): HircObject | undefined {
  const sc = cacheOf(strictCache, bank);
  const hit = sc.get(id) ?? (strict ? undefined : lenientCache.get(bank)?.get(id));
  if (hit) return hit;
  const e = bank.objects.get(id);
  if (!e) return undefined;
  const o = parseHircObject(bank.bytes, e.type, e.offset, e.size, strict);
  (strict ? sc : cacheOf(lenientCache, bank)).set(id, o);
  return o;
}

export interface BankCheck {
  bankId: number;
  objects: number;
  /** Per type: total / parsed exactly / skipped (no parser) / size mismatches. */
  byType: Record<number, { total: number; parsed: number; skipped: number; mismatched: number }>;
  mismatches: { type: number; id: number; declared: number; consumed: number; message: string }[];
}

/** Parse every HIRC object of a bank strictly; counts per type and lists size mismatches. */
export function checkBank(bank: ParsedBank | WwiseBank, maxReports = 20): BankCheck {
  const order =
    'order' in bank
      ? (bank as ParsedBank).order
      : [...bank.objects.values()].sort((a, b) => a.offset - b.offset);
  const res: BankCheck = { bankId: bank.id, objects: order.length, byType: {}, mismatches: [] };
  for (const e of order) {
    let t = res.byType[e.type];
    if (!t) res.byType[e.type] = t = { total: 0, parsed: 0, skipped: 0, mismatched: 0 };
    t.total++;
    if (!PARSED_TYPES.has(e.type)) {
      t.skipped++;
      continue;
    }
    try {
      parseHircObject(bank.bytes, e.type, e.offset, e.size, true);
      t.parsed++;
    } catch (err) {
      t.mismatched++;
      if (res.mismatches.length < maxReports) {
        const se = err instanceof HircSizeError ? err : undefined;
        res.mismatches.push({
          type: e.type,
          id: view(bank.bytes).getUint32(e.offset, true),
          declared: e.size,
          consumed: se?.consumed ?? -1,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return res;
}
