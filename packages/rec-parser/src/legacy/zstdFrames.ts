/**
 * zstd frame boundaries without decompressing (RFC 8878 §3.1.1): the frame header gives its own size and
 * every block header its block size, so a run of frames can be split exactly. Used for the single-stream
 * replays (container v4 / v7), which are one run of ~256 KiB frames, so that a cut file keeps every frame
 * before the cut.
 */
import { zstdDecompress } from '../core/zstd';

export const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE = 0x184d2a50;

/** End offset of the zstd (or skippable) frame starting at `p`, or -1 when it is not one / is cut. */
export function zstdFrameEnd(b: Uint8Array, p: number): number {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (p + 4 > b.length) return -1;
  const magic = dv.getUint32(p, true);
  if ((magic & SKIPPABLE_MASK) >>> 0 === SKIPPABLE) {
    if (p + 8 > b.length) return -1;
    const end = p + 8 + dv.getUint32(p + 4, true);
    return end <= b.length ? end : -1;
  }
  if (magic !== ZSTD_MAGIC || p + 5 > b.length) return -1;
  const fhd = b[p + 4];
  const fcsFlag = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dictFlag = fhd & 3;
  let q = p + 5 + (single ? 0 : 1) + [0, 1, 2, 4][dictFlag] + [single ? 1 : 0, 2, 4, 8][fcsFlag];
  for (;;) {
    if (q + 3 > b.length) return -1;
    const bh = b[q] | (b[q + 1] << 8) | (b[q + 2] << 16);
    const last = bh & 1;
    const type = (bh >> 1) & 3;
    const size = bh >>> 3;
    if (type === 3) return -1; // reserved
    q += 3 + (type === 1 ? 1 : size); // RLE blocks store one byte
    if (q > b.length) return -1;
    if (last) break;
  }
  q += checksum ? 4 : 0;
  return q <= b.length ? q : -1;
}

export interface FrameRun {
  data: Uint8Array;
  /** Frames decoded / found. */
  frames: number;
  /** Set when the run stopped early: a cut frame, a corrupt frame or bytes that are not a frame. */
  stoppedAt?: { offset: number; reason: string };
  /** The run ended with the frame size table (see `isSeekTable`). */
  seekTable?: boolean;
}

/** Decompress consecutive zstd frames from `start`; stops (keeping what decoded) at the first bad frame. */
export function decompressFrameRun(b: Uint8Array, start = 0): FrameRun {
  const parts: Uint8Array[] = [];
  let total = 0;
  let p = start;
  let frames = 0;
  let stoppedAt: FrameRun['stoppedAt'];
  let seekTable = false;
  const sizes: [number, number][] = [];
  while (p < b.length) {
    const end = zstdFrameEnd(b, p);
    if (end < 0 && isSeekTable(b, p, sizes)) {
      seekTable = true;
      break;
    }
    if (end < 0) {
      stoppedAt = {
        offset: p,
        reason: p + 4 <= b.length && isFrameStart(b, p) ? 'frame cut short' : 'not a zstd frame',
      };
      break;
    }
    const isSkippable =
      (new DataView(b.buffer, b.byteOffset + p, 4).getUint32(0, true) & SKIPPABLE_MASK) >>> 0 === SKIPPABLE;
    if (!isSkippable) {
      let out: Uint8Array;
      try {
        out = zstdDecompress(b.subarray(p, end));
      } catch (e) {
        stoppedAt = { offset: p, reason: `corrupt frame: ${e instanceof Error ? e.message : String(e)}` };
        break;
      }
      parts.push(out);
      sizes.push([end - p, out.length]);
      total += out.length;
      frames++;
    }
    p = end;
  }
  const data = parts.length === 1 ? parts[0] : new Uint8Array(total);
  if (parts.length !== 1) {
    let o = 0;
    for (const part of parts) {
      data.set(part, o);
      o += part.length;
    }
  }
  return { data, frames, stoppedAt, seekTable };
}

/**
 * The trailer of single-stream files (seen on every Y8S1 / Y8S2 sample): `[u32 n]` n × `[u32 compressed]
 * [u32 raw]` (one row per frame), `[u64 compressed total]` (= the trailer's offset), `[u64 magic]`. True when
 * the bytes at `at` are that table for the frames already read.
 */
export function isSeekTable(b: Uint8Array, at: number, sizes: [number, number][]): boolean {
  if (at + 20 > b.length) return false;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = v.getUint32(at, true);
  if (n !== sizes.length || at + 4 + 8 * n + 16 !== b.length) return false;
  if (Number(v.getBigUint64(at + 4 + 8 * n, true)) !== at) return false;
  for (let i = 0; i < n; i++)
    if (
      v.getUint32(at + 4 + 8 * i, true) !== sizes[i][0] ||
      v.getUint32(at + 8 + 8 * i, true) !== sizes[i][1]
    )
      return false;
  return true;
}

export function isFrameStart(b: Uint8Array, p: number): boolean {
  return b[p] === 0x28 && b[p + 1] === 0xb5 && b[p + 2] === 0x2f && b[p + 3] === 0xfd;
}

/**
 * Every zstd frame after `from`, found by scanning for the magic (r6-dissect `readChunkedData`) and
 * decompressed. Used only when the v8 tables do not read; frames that fail are skipped.
 */
export function scanFrames(
  b: Uint8Array,
  from: number,
): { data: Uint8Array; frames: number; failed: number } {
  const parts: Uint8Array[] = [];
  let total = 0;
  let frames = 0;
  let failed = 0;
  for (let p = from; p + 4 <= b.length; p++) {
    if (!isFrameStart(b, p)) continue;
    const end = zstdFrameEnd(b, p);
    if (end < 0) {
      failed++;
      continue;
    }
    try {
      const out = zstdDecompress(b.subarray(p, end));
      parts.push(out);
      total += out.length;
      frames++;
      p = end - 1;
    } catch {
      failed++;
    }
  }
  const data = new Uint8Array(total);
  let o = 0;
  for (const part of parts) {
    data.set(part, o);
    o += part.length;
  }
  return { data, frames, failed };
}
