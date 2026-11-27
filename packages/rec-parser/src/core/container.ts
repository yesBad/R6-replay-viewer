/**
 * `.rec` container reader (docs/research/rec-format.md §1). Pure, synchronous, no copies except
 * decompression. Use `openRec(path)` in Node or `readContainer(bytes)` anywhere.
 */
import { ByteReader, hex32 } from './ByteReader';
import { zstdDecompress } from './zstd';

export const REC_MAGIC = 'dissect\0';
const CHUNK_MAGIC = '200VRPMC';

export interface StreamInfo {
  typeId: number; // h0 — stable channel id, e.g. 0xE3C4A520
  h1: number;
  h2: number;
  x: number;
  lastFrame: number;
  streamId: number;
}

export interface Locator {
  streamId: number;
  offset: number;
  size: number;
}

export interface RecHeader {
  containerVersion: number;
  lastFrameIndex: number;
  /** All KV pairs in file order (duplicates kept). */
  kv: [string, string][];
  /** Byte offset just past the KV header. */
  end: number;
}

export interface RecContainer extends RecHeader {
  bytes: Uint8Array;
  unknownA: number;
  unknownB: number;
  frameTimes: Float64Array;
  streams: StreamInfo[];
  locators: Locator[];
  frameLocator: Locator;
}

export interface Section {
  typeId: number;
  h1: number;
  h2: number;
  x: number;
  /** Records (terminator excluded): frame index + payload byte range in the frame-stream buffer. */
  frames: Uint32Array;
  offsets: Uint32Array;
  lengths: Uint32Array;
}

export interface FrameStream {
  firstFrame: number;
  lastFrame: number;
  data: Uint8Array;
  sections: Section[];
}

function readMagic(r: ByteReader, magic: string) {
  const got = r.str(magic.length);
  if (got !== magic)
    throw new Error(`bad magic: expected ${JSON.stringify(magic)}, got ${JSON.stringify(got)}`);
}

/** Read only the fixed prefix + KV header (fast; works on a truncated prefix of the file). */
export function readHeader(bytes: Uint8Array): RecHeader {
  const r = new ByteReader(bytes);
  readMagic(r, REC_MAGIC);
  const containerVersion = r.u32();
  const ul = r.u64n();
  r.skip(ul); // "UNKNOWN"
  r.u32();
  const lastFrameIndex = r.u32();
  const nKV = r.u32();
  r.u32();
  const kv: [string, string][] = [];
  for (let i = 0; i < nKV; i++) {
    const k = r.str(r.u64n());
    const v = r.str(r.u64n());
    kv.push([k, v]);
  }
  return { containerVersion, lastFrameIndex, kv, end: r.pos };
}

/** Parse the header and the uncompressed tables (no decompression). */
export function readContainer(bytes: Uint8Array): RecContainer {
  const h = readHeader(bytes);
  const r = new ByteReader(bytes, h.end);
  const unknownA = r.u32();
  const unknownB = r.u32();
  const nFrames = r.u32();
  const frameTimes = new Float64Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    r.u32();
    frameTimes[i] = r.f64();
  }
  r.skip(12);
  const nStreams = r.u32();
  const streams: StreamInfo[] = [];
  for (let i = 0; i < nStreams; i++) {
    const h1 = r.u32();
    const h2 = r.u32();
    const typeId = r.u32();
    const x = r.u32();
    const lastFrame = r.u32();
    r.u8();
    const streamId = r.u32();
    streams.push({ typeId, h1, h2, x, lastFrame, streamId });
  }
  const nLoc = r.u32();
  const locators: Locator[] = [];
  for (let i = 0; i < nLoc; i++) {
    const streamId = r.u32();
    const offset = r.u64n();
    const size = r.u64n();
    r.u64n();
    r.u32();
    r.i32();
    locators.push({ streamId, offset, size });
  }
  // frame-stream descriptor follows the last static blob
  let descAt = r.pos;
  for (const l of locators) descAt = Math.max(descAt, l.offset + l.size);
  const d = new ByteReader(bytes, descAt);
  d.u32(); // 1
  d.u64n(); // 0
  d.u32(); // frame stream id
  d.u32(); // 1
  const fsId = d.u32();
  const fsOff = d.u64n();
  const fsSize = d.u64n();
  const frameLocator: Locator = { streamId: fsId, offset: fsOff, size: fsSize };
  return { ...h, bytes, unknownA, unknownB, frameTimes, streams, locators, frameLocator };
}

/** Decompress a blob (`u32 1` + `200VRPMC` chunks) at [offset, offset+size). */
export function decompressBlob(bytes: Uint8Array, offset: number, size: number): Uint8Array {
  const r = new ByteReader(bytes, offset, Math.min(bytes.length, offset + size));
  const first = r.u32();
  if (first !== 1) throw new Error(`blob @${offset}: expected u32 1, got ${first}`);
  const parts: Uint8Array[] = [];
  let total = 0;
  while (r.remaining >= 16) {
    readMagic(r, CHUNK_MAGIC);
    const rawLen = r.u32();
    const zLen = r.u32();
    const out = zstdDecompress(r.bytes(zLen), rawLen);
    parts.push(out);
    total += out.length;
  }
  if (parts.length === 1) return parts[0];
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

export function streamTypeOf(c: RecContainer, streamId: number): number | undefined {
  return c.streams.find((s) => s.streamId === streamId)?.typeId;
}

/** Decompressed static data for a channel (u64 length prefix stripped), or undefined. */
export function staticData(c: RecContainer, typeId: number): Uint8Array | undefined {
  for (const l of c.locators) {
    if (streamTypeOf(c, l.streamId) !== typeId) continue;
    const raw = decompressBlob(c.bytes, l.offset, l.size);
    if (raw.length < 8) return raw;
    const len = new ByteReader(raw).u64n();
    return raw.subarray(8, 8 + Math.min(len, raw.length - 8));
  }
  return undefined;
}

/** Decompress + split the frame stream into per-channel sections. */
export function readFrameStream(c: RecContainer): FrameStream {
  const data = decompressBlob(c.bytes, c.frameLocator.offset, c.frameLocator.size);
  return parseFrameStream(data);
}

export function parseFrameStream(data: Uint8Array): FrameStream {
  const r = new ByteReader(data);
  const firstFrame = r.u32();
  const lastFrame = r.u32();
  const nSections = r.u32();
  r.u32();
  const sections: Section[] = [];
  for (let s = 0; s < nSections && r.remaining >= 33; s++) {
    const typeId = r.u32();
    const h1 = r.u32();
    const h2 = r.u32();
    r.u8();
    const count = r.u32();
    r.u32();
    const x = r.u32();
    r.u64n();
    // `count` = data records + 2 (observed); the section ends at the terminator record
    // { frame = lastFrame, len = 0 }. Loop on the terminator, bounded by `count`.
    const n = Math.max(0, count);
    const frames = new Uint32Array(n);
    const offsets = new Uint32Array(n);
    const lengths = new Uint32Array(n);
    let k = 0;
    for (let i = 0; i < count && r.remaining >= 12; i++) {
      const frame = r.u32();
      const len = r.u32();
      r.u32();
      if (len === 0 && frame === lastFrame) break; // terminator
      frames[k] = frame;
      offsets[k] = r.pos;
      lengths[k] = len;
      k++;
      r.skip(len);
    }
    sections.push({
      typeId,
      h1,
      h2,
      x,
      frames: frames.subarray(0, k),
      offsets: offsets.subarray(0, k),
      lengths: lengths.subarray(0, k),
    });
  }
  return { firstFrame, lastFrame, data, sections };
}

/** Human-readable channel id, e.g. "E3C4A520". */
export function channelName(typeId: number): string {
  return hex32(typeId);
}

/** Node helper: read a .rec file fully. */
export async function openRec(file: string): Promise<RecContainer> {
  const fs = await import('node:fs/promises');
  const buf = await fs.readFile(file);
  return readContainer(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
}

/** Node helper: read just the KV header (first 64 KiB, grows if needed). */
export async function openRecHeader(file: string): Promise<RecHeader> {
  const fs = await import('node:fs/promises');
  const fh = await fs.open(file, 'r');
  try {
    for (let size = 64 * 1024; ; size *= 4) {
      const b = new Uint8Array(size);
      const { bytesRead } = await fh.read(b, 0, size, 0);
      try {
        return readHeader(b.subarray(0, bytesRead));
      } catch (e) {
        if (!(e instanceof RangeError) || bytesRead < size) throw e;
      }
    }
  } finally {
    await fh.close();
  }
}
