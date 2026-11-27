/**
 * Property-tree (`0BDD8FA9`) tokenizer (rec-format.md §4). Each record (and the static snapshot) is
 *   u8 0x04, u32 n, n bytes of tokens, then zero padding.
 * Tokens (verified on Y11S3):
 *   0x18 [u64 ent][u32 hash][u32 count]                block start (count = tokens in block)
 *   0x22 [u32 hash][u8 len][len bytes]                 property on the current entity
 *   0x23 [u64 ent][u32 hash][u8 len][len bytes]        entity property (sets the current entity)
 *   0x26 [u32 hash][u32 index][u8 len][len bytes]      array element (current entity)
 *   0x1a [u32 hash][u64 ent][u32 hash2]                declares a node
 *   0x1b [u64 parent][u32 hash][u64 child][u32 hash2]  links parent → child
 *   0x1e [u32 hash][u32 index][u64 ent][u32 hash2]     array element that references an entity
 * Value bytes are typed by the property hash: len 1 = u8/bool, 4 = u32/i32/f32, 8 = u64, other =
 * UTF-8 string (strings of length 1/4/8 are ambiguous — interpret by hash).
 * Unknown opcodes stop the record (reported via `unknownOp`).
 */
import { hex32 } from './ByteReader';

export const TOK = {
  block: 0x18,
  prop: 0x22,
  entProp: 0x23,
  arr: 0x26,
  decl: 0x1a,
  link: 0x1b,
  arrRef: 0x1e,
} as const;

export interface PropToken {
  op: number;
  /** Offset of the opcode in the buffer. */
  at: number;
  hash: number;
  /** Entity (decimal string) the token applies to: explicit (0x18/0x23/0x1a/0x1b parent) or current. */
  ent: string;
  /** Value byte range [valueAt, valueAt + len) for 0x22/0x23/0x26. */
  valueAt: number;
  len: number;
  index?: number; // 0x26 / 0x1e
  child?: string; // 0x1b / 0x1e / 0x1a target entity
  hash2?: number; // 0x1a / 0x1b / 0x1e
  count?: number; // 0x18
}

export interface TokenizeResult {
  tokens: PropToken[];
  /** Bytes consumed (relative to `start`). */
  end: number;
  ok: boolean;
  unknownOp?: { op: number; at: number };
}

export interface TokenizeOptions {
  /** Current entity before the first token (defaults to "0"). */
  ent?: string;
}

function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function u64s(b: Uint8Array, o: number): string {
  const lo = u32(b, o);
  const hi = u32(b, o + 4);
  if (hi < 0x200000) return String(hi * 4294967296 + lo);
  return ((BigInt(hi) << 32n) | BigInt(lo)).toString(10);
}

/** Tokenize the token bytes in [start, end). */
export function tokenize(
  buf: Uint8Array,
  start = 0,
  end = buf.length,
  opts: TokenizeOptions = {},
): TokenizeResult {
  const tokens: PropToken[] = [];
  let ent = opts.ent ?? '0';
  let p = start;
  while (p < end) {
    const op = buf[p];
    const at = p;
    switch (op) {
      case TOK.block: {
        if (p + 17 > end) return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
        ent = u64s(buf, p + 1);
        tokens.push({ op, at, ent, hash: u32(buf, p + 9), count: u32(buf, p + 13), valueAt: p + 17, len: 0 });
        p += 17;
        break;
      }
      case TOK.prop: {
        if (p + 6 > end) return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
        const len = buf[p + 5];
        tokens.push({ op, at, ent, hash: u32(buf, p + 1), valueAt: p + 6, len });
        p += 6 + len;
        break;
      }
      case TOK.entProp: {
        if (p + 14 > end) return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
        ent = u64s(buf, p + 1);
        const len = buf[p + 13];
        tokens.push({ op, at, ent, hash: u32(buf, p + 9), valueAt: p + 14, len });
        p += 14 + len;
        break;
      }
      case TOK.arr: {
        if (p + 10 > end) return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
        const len = buf[p + 9];
        tokens.push({ op, at, ent, hash: u32(buf, p + 1), index: u32(buf, p + 5), valueAt: p + 10, len });
        p += 10 + len;
        break;
      }
      case TOK.decl: {
        if (p + 17 > end) return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
        tokens.push({
          op,
          at,
          ent,
          hash: u32(buf, p + 1),
          child: u64s(buf, p + 5),
          hash2: u32(buf, p + 13),
          valueAt: p + 17,
          len: 0,
        });
        p += 17;
        break;
      }
      case TOK.link: {
        if (p + 25 > end) return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
        const parent = u64s(buf, p + 1);
        tokens.push({
          op,
          at,
          ent: parent,
          hash: u32(buf, p + 9),
          child: u64s(buf, p + 13),
          hash2: u32(buf, p + 21),
          valueAt: p + 25,
          len: 0,
        });
        p += 25;
        break;
      }
      case TOK.arrRef: {
        if (p + 21 > end) return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
        tokens.push({
          op,
          at,
          ent,
          hash: u32(buf, p + 1),
          index: u32(buf, p + 5),
          child: u64s(buf, p + 9),
          hash2: u32(buf, p + 17),
          valueAt: p + 21,
          len: 0,
        });
        p += 21;
        break;
      }
      default:
        return { tokens, end: p - start, ok: false, unknownOp: { op, at } };
    }
  }
  return { tokens, end: p - start, ok: p === end };
}

/** Tokenize one property record / the static snapshot (`u8 4, u32 n, tokens[n], padding`). */
export function tokenizeRecord(data: Uint8Array, opts: TokenizeOptions = {}): TokenizeResult {
  if (data.length < 5 || data[0] !== 0x04)
    return { tokens: [], end: 0, ok: false, unknownOp: { op: data[0] ?? -1, at: 0 } };
  const n = u32(data, 1);
  const end = Math.min(data.length, 5 + n);
  const r = tokenize(data, 5, end, opts);
  return { ...r, end: r.end + 5 };
}

// ── value helpers ──
export function valU8(buf: Uint8Array, t: PropToken): number {
  return buf[t.valueAt];
}
export function valU32(buf: Uint8Array, t: PropToken): number {
  return u32(buf, t.valueAt);
}
export function valI32(buf: Uint8Array, t: PropToken): number {
  return u32(buf, t.valueAt) | 0;
}
const f32v = new DataView(new ArrayBuffer(4));
export function valF32(buf: Uint8Array, t: PropToken): number {
  f32v.setUint32(0, u32(buf, t.valueAt), true);
  return f32v.getFloat32(0, true);
}
export function valU64(buf: Uint8Array, t: PropToken): string {
  return u64s(buf, t.valueAt);
}
const utf8 = new TextDecoder();
export function valStr(buf: Uint8Array, t: PropToken): string {
  return utf8.decode(buf.subarray(t.valueAt, t.valueAt + t.len));
}
/** Generic decode by length (1 → u8, 4 → u32, 8 → u64 string, else string). */
export function valAuto(buf: Uint8Array, t: PropToken): number | string {
  if (t.len === 1) return valU8(buf, t);
  if (t.len === 4) return valU32(buf, t);
  if (t.len === 8) return valU64(buf, t);
  return valStr(buf, t);
}

export function describeToken(buf: Uint8Array, t: PropToken): string {
  const h = hex32(t.hash);
  switch (t.op) {
    case TOK.block:
      return `block ent=${t.ent} ${h} count=${t.count}`;
    case TOK.prop:
    case TOK.entProp:
      return `${t.op === TOK.prop ? 'prop' : 'eprop'} ent=${t.ent} ${h} = ${JSON.stringify(valAuto(buf, t))}`;
    case TOK.arr:
      return `arr ent=${t.ent} ${h}[${t.index}] = ${JSON.stringify(valAuto(buf, t))}`;
    case TOK.decl:
      return `decl ${h} ent=${t.child} ${hex32(t.hash2 ?? 0)}`;
    case TOK.link:
      return `link ${t.ent} -${h}-> ${t.child} ${hex32(t.hash2 ?? 0)}`;
    case TOK.arrRef:
      return `aref ${h}[${t.index}] -> ${t.child} ${hex32(t.hash2 ?? 0)}`;
    default:
      return `op ${t.op}`;
  }
}
