/**
 * Section-aware walk over property-tree (`0BDD8FA9`) records, built on the core tokenizer
 * (`tokenize` in core/propertyTree.ts).
 *
 * Record layout (verified on all corpus rounds; the static snapshot uses the same layout):
 *   u8 0x04, then token sections { u32 n, n token bytes } … ; n = 0 is an empty section and the
 *   trailing zero padding parses as empty sections.
 * Observed sections: 0 = replicated game state (root block `09E48417`), 1 = kill feed / feedback
 * messages (block `79366538`), 3 = HUD counters (block `1A2BABC1`). `tokenizeRecord` only reads
 * section 0, so the kill feed is invisible to it.
 *
 * Current entity: `0x18` block, `0x23` entity property and `0x1b` link make an entity current (a link
 * makes its PARENT current); `0x22`, `0x26`, `0x1a` and `0x1e` apply to the current entity. (The core
 * tokenizer does not move the current entity on links, so the walker re-derives it.)
 */
import { type PropToken, TOK, tokenize, valStr, valU64 } from '../../core/propertyTree';

export interface RecordSection {
  index: number;
  /** Token bytes [start, end) inside the record. */
  start: number;
  end: number;
}

export interface WalkEntry {
  tok: PropToken;
  /** Entity the token applies to (current entity, see header). For links: the parent. */
  ent: string;
  section: number;
}

export interface WalkResult {
  entries: WalkEntry[];
  sections: RecordSection[];
  /** False when a section length overran the record or a section had an unknown opcode. */
  ok: boolean;
  issues: string[];
}

function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

/** Split a record into its non-empty token sections. */
export function recordSections(data: Uint8Array, issues?: string[]): RecordSection[] {
  const out: RecordSection[] = [];
  if (data.length < 5 || data[0] !== 0x04) {
    issues?.push(`bad record prefix ${data[0] ?? -1}`);
    return out;
  }
  let pos = 1;
  let index = 0;
  while (pos + 4 <= data.length) {
    const n = u32(data, pos);
    pos += 4;
    if (n === 0) {
      index++;
      continue;
    }
    if (pos + n > data.length) {
      issues?.push(`section ${index} length ${n} overruns record (${data.length - pos} left)`);
      break;
    }
    out.push({ index, start: pos, end: pos + n });
    pos += n;
    index++;
  }
  return out;
}

/** Tokenize every section of a record and resolve the entity each token applies to. */
export function walkRecord(data: Uint8Array): WalkResult {
  const issues: string[] = [];
  const sections = recordSections(data, issues);
  const entries: WalkEntry[] = [];
  for (const s of sections) {
    const r = tokenize(data, s.start, s.end);
    if (!r.ok)
      issues.push(
        `section ${s.index}: unknown op 0x${(r.unknownOp?.op ?? 0).toString(16)} at ${r.unknownOp?.at ?? -1}`,
      );
    let cur = '0';
    for (const tok of r.tokens) {
      // the tokenizer emits a value token before checking its length: never read past the section
      if (tok.valueAt + tok.len > s.end) {
        issues.push(`section ${s.index}: value at ${tok.valueAt} overruns the section`);
        break;
      }
      if (tok.op === TOK.block || tok.op === TOK.entProp || tok.op === TOK.link) cur = tok.ent;
      entries.push({ tok, ent: cur, section: s.index });
    }
  }
  return { entries, sections, ok: issues.length === 0, issues };
}

// ── value helpers (typed by hash, robust to the length) ──

/** Unsigned integer of a 1/2/4-byte value; 8-byte values as a Number (may lose precision). */
export function valNum(buf: Uint8Array, t: PropToken): number {
  const o = t.valueAt;
  switch (t.len) {
    case 1:
      return buf[o];
    case 2:
      return buf[o] | (buf[o + 1] << 8);
    case 4:
      return u32(buf, o);
    case 8:
      return u32(buf, o + 4) * 4294967296 + u32(buf, o);
    default:
      return Number.NaN;
  }
}

/** Signed 32-bit value (scores can go negative); other lengths as `valNum`. */
export function valInt(buf: Uint8Array, t: PropToken): number {
  return t.len === 4 ? u32(buf, t.valueAt) | 0 : valNum(buf, t);
}

/** Value bytes as UTF-8 text (any length). */
export const valText = valStr;

/** 8-byte value as a decimal u64 string; other lengths as their unsigned number. */
export function valId(buf: Uint8Array, t: PropToken): string {
  return t.len === 8 ? valU64(buf, t) : String(valNum(buf, t));
}

/** True when the value bytes look like printable text (used for 8-byte "id or string" fields). */
export function looksLikeText(buf: Uint8Array, t: PropToken): boolean {
  if (t.len === 0) return true;
  for (let i = t.valueAt; i < t.valueAt + t.len; i++) {
    const c = buf[i];
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}
