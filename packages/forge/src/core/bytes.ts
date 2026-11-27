/** Byte helpers shared by forge decoders (browser-safe). */

export function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from = 0, to = hay.length): number {
  const n = needle.length;
  if (!n) return from;
  const first = needle[0];
  const last = to - n;
  outer: for (let i = hay.indexOf(first, from); i !== -1 && i <= last; i = hay.indexOf(first, i + 1)) {
    for (let j = 1; j < n; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

export function le32(v: number): Uint8Array {
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

export function le64(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}

export function hex(v: number | bigint, width = 8): string {
  return `0x${v.toString(16).toUpperCase().padStart(width, '0')}`;
}

export function hexdump(b: Uint8Array, start = 0, len = 64): string {
  return [...b.subarray(start, start + len)].map((x) => x.toString(16).padStart(2, '0')).join(' ');
}

export function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** Parse a uid given as bigint, number, decimal or 0x-hex string. */
export function toUid(v: bigint | number | string): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  return BigInt(v.trim());
}
