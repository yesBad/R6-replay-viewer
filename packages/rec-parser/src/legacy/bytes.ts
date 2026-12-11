/** Byte search helpers of the legacy scanner (unit 79; moved here from scan.ts by unit 142). */

export function eq(b: Uint8Array, at: number, pat: readonly number[]): boolean {
  if (at < 0 || at + pat.length > b.length) return false;
  for (let i = 0; i < pat.length; i++) if (b[at + i] !== pat[i]) return false;
  return true;
}

export type NodeBuffer = Uint8Array & { indexOf(v: Uint8Array, from?: number): number };
export const BufferCtor = (
  globalThis as { Buffer?: { from(a: ArrayBufferLike, o: number, l: number): NodeBuffer } }
).Buffer;

/** Every start offset of `pat` in `b` (exact, overlapping starts included). */
export function findAll(b: Uint8Array, pat: readonly number[]): number[] {
  const out: number[] = [];
  const needle = Uint8Array.from(pat);
  if (BufferCtor) {
    const buf = BufferCtor.from(b.buffer, b.byteOffset, b.byteLength);
    for (let i = buf.indexOf(needle, 0); i >= 0; i = buf.indexOf(needle, i + 1)) out.push(i);
    return out;
  }
  const first = pat[0];
  for (let i = b.indexOf(first); i >= 0 && i + pat.length <= b.length; i = b.indexOf(first, i + 1))
    if (eq(b, i, pat)) out.push(i);
  return out;
}
