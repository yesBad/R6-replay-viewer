/**
 * RoundData cache encoding (codec). OWNER: unit 05.
 *
 * Portable binary format (identical bytes under Node / Electron / Bun, unlike `node:v8` serialization,
 * whose format differs between V8 and JavaScriptCore):
 *
 *   0   char[4]  "R6RD"
 *   4   u32      ROUND_CACHE_VERSION
 *   8   u32      metaLen
 *   12  u32      jsonLen
 *   16  f64      blobLen
 *   24  meta     UTF-8 JSON (RoundCacheMeta: source size / mtime, parser id …)
 *   ..  json     UTF-8 JSON of the RoundData; typed arrays are {"$ta":[kind, byteOffset, length]},
 *                non-finite numbers {"$num":"NaN"|"Infinity"|"-Infinity"}
 *   ..  pad to 8, blob  typed array bytes (little-endian, each array 8-byte aligned)
 *
 * Shared typed arrays (e.g. `bodyT === t`) are stored once and decode to one shared instance; every
 * decoded typed array owns its buffer (structured-clone friendly).
 * Bump ROUND_CACHE_VERSION whenever this layout or the meaning of RoundData fields changes.
 */
import type { RoundData } from '@r6/shared';

const MAGIC = Uint8Array.from([0x52, 0x36, 0x52, 0x44]); // "R6RD"
/** v1 = scaffold (node:v8 body); v2 = portable JSON + typed-array blob with a meta block. */
// v5: decal tangents (unit 41); v6 (unit 43): one melee event per swing (0.45 s), MeleeEvent.source, no -0;
// v7 (unit 127): PlayerTrack.rappel
export const ROUND_CACHE_VERSION = 7;
const HEADER_BYTES = 24;

export interface RoundCacheMeta {
  /** Cache format version (= ROUND_CACHE_VERSION when written). */
  version?: number;
  /** Source `.rec` path, size and mtime the round was parsed from (cache invalidation). */
  file?: string;
  srcSize?: number;
  srcMtimeMs?: number;
  /** Parser build id; a cache written by another build is stale. */
  parserId?: string;
  /** Epoch ms when written. */
  createdAt?: number;
}

type TypedArrayCtor =
  | Float32ArrayConstructor
  | Float64ArrayConstructor
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Uint8ClampedArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Int32ArrayConstructor
  | Uint32ArrayConstructor;
type TypedArray = InstanceType<TypedArrayCtor>;

const KINDS: TypedArrayCtor[] = [
  Float32Array,
  Float64Array,
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
];

function kindOf(v: ArrayBufferView): number {
  for (let i = 0; i < KINDS.length; i++) if (v instanceof KINDS[i]) return i;
  return -1;
}

const align8 = (n: number) => (n + 7) & ~7;

export class RoundCacheFormatError extends Error {
  override name = 'RoundCacheFormatError';
}

function checkPrefix(bytes: Uint8Array): { dv: DataView; metaLen: number; jsonLen: number; blobLen: number } {
  if (bytes.length < HEADER_BYTES) throw new RoundCacheFormatError('not a round cache file (too short)');
  for (let i = 0; i < 4; i++)
    if (bytes[i] !== MAGIC[i]) throw new RoundCacheFormatError('not a round cache file (bad magic)');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ver = dv.getUint32(4, true);
  if (ver !== ROUND_CACHE_VERSION)
    throw new RoundCacheFormatError(`round cache version ${ver} != ${ROUND_CACHE_VERSION}`);
  return {
    dv,
    metaLen: dv.getUint32(8, true),
    jsonLen: dv.getUint32(12, true),
    blobLen: dv.getFloat64(16, true),
  };
}

/** Bytes needed to read the meta block (header + meta). */
export function roundCacheMetaBytes(prefix: Uint8Array): number {
  const { metaLen } = checkPrefix(prefix);
  return HEADER_BYTES + metaLen;
}

/** Read the meta block only (needs at least `roundCacheMetaBytes()` bytes). Throws on bad magic / version. */
export function readRoundCacheMeta(bytes: Uint8Array): RoundCacheMeta {
  const { metaLen } = checkPrefix(bytes);
  if (bytes.length < HEADER_BYTES + metaLen) throw new RoundCacheFormatError('truncated round cache meta');
  return JSON.parse(new TextDecoder().decode(bytes.subarray(HEADER_BYTES, HEADER_BYTES + metaLen)));
}

export function encodeRound(round: RoundData, meta: RoundCacheMeta = {}): Uint8Array {
  const arrays: TypedArray[] = [];
  const index = new Map<ArrayBufferView, [number, number, number]>();
  let blobLen = 0;
  const json = JSON.stringify(round, (_k, v) => {
    if (typeof v === 'number') {
      if (Number.isFinite(v)) return v;
      return { $num: Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity' };
    }
    if (typeof v === 'bigint') return v.toString();
    if (v && typeof v === 'object' && ArrayBuffer.isView(v)) {
      const hit = index.get(v);
      if (hit) return { $ta: hit };
      const kind = kindOf(v);
      if (kind < 0) throw new TypeError(`encodeRound: unsupported ${v.constructor.name}`);
      const ta = v as TypedArray;
      const desc: [number, number, number] = [kind, blobLen, ta.length];
      index.set(v, desc);
      arrays.push(ta);
      blobLen = align8(blobLen + ta.byteLength);
      return { $ta: desc };
    }
    return v;
  });
  const enc = new TextEncoder();
  const metaBytes = enc.encode(JSON.stringify({ ...meta, version: ROUND_CACHE_VERSION }));
  const jsonBytes = enc.encode(json);
  const blobStart = align8(HEADER_BYTES + metaBytes.length + jsonBytes.length);
  const out = new Uint8Array(blobStart + blobLen);
  const dv = new DataView(out.buffer);
  out.set(MAGIC, 0);
  dv.setUint32(4, ROUND_CACHE_VERSION, true);
  dv.setUint32(8, metaBytes.length, true);
  dv.setUint32(12, jsonBytes.length, true);
  dv.setFloat64(16, blobLen, true);
  out.set(metaBytes, HEADER_BYTES);
  out.set(jsonBytes, HEADER_BYTES + metaBytes.length);
  for (const ta of arrays) {
    const [, off] = index.get(ta) as [number, number, number];
    out.set(new Uint8Array(ta.buffer, ta.byteOffset, ta.byteLength), blobStart + off);
  }
  return out;
}

export function decodeRound(bytes: Uint8Array): RoundData {
  const { metaLen, jsonLen, blobLen } = checkPrefix(bytes);
  const jsonStart = HEADER_BYTES + metaLen;
  const blobStart = align8(jsonStart + jsonLen);
  if (bytes.length < blobStart + blobLen) throw new RoundCacheFormatError('truncated round cache file');
  const text = new TextDecoder().decode(bytes.subarray(jsonStart, jsonStart + jsonLen));
  const made = new Map<string, TypedArray>();
  const round = JSON.parse(text, (_k, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    if ('$ta' in v && Array.isArray(v.$ta)) {
      const key = (v.$ta as number[]).join(':');
      const hit = made.get(key);
      if (hit) return hit;
      const [kind, off, len] = v.$ta as [number, number, number];
      const Ctor = KINDS[kind];
      if (!Ctor) throw new RoundCacheFormatError(`unknown typed array kind ${kind}`);
      const byteLen = len * Ctor.BYTES_PER_ELEMENT;
      if (off < 0 || off + byteLen > blobLen) throw new RoundCacheFormatError('typed array out of range');
      const start = blobStart + off;
      const ta = new Ctor(bytes.slice(start, start + byteLen).buffer);
      made.set(key, ta);
      return ta;
    }
    if ('$num' in v && typeof v.$num === 'string' && Object.keys(v).length === 1) return Number(v.$num);
    return v;
  }) as RoundData;
  if (round?.schema !== 1) throw new RoundCacheFormatError('round cache body is not a RoundData');
  return round;
}
