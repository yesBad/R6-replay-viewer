/**
 * `.rec` container reader (docs/research/rec-format.md §1). Pure, synchronous, no copies except
 * decompression. Use `openRec(path)` in Node or `readContainer(bytes)` anywhere.
 *
 * Unit 78 (versions and damaged files):
 *  - `readHeader` throws `UnsupportedReplayError` for a bad magic or an unknown container version (with the
 *    version and season when they can be found in the header); `inspectHeader` is the non-throwing probe the
 *    version dispatch uses.
 *  - `readContainer` refuses layouts the full parser does not decode (`legacy` / `unsupported` profiles,
 *    see formatSupport.ts) unless `anyVersion` is set, and salvages truncated files: what the file holds is
 *    kept (always the header, the frame table so far, and the frame records before the cut) and the damage
 *    is described in `RecContainer.truncated`. A complete file reads exactly as before.
 */
import type { RoundTruncation } from '@r6/shared';
import { ByteReader, hex32 } from './ByteReader';
import {
  formatSupport,
  identityFromKV,
  KNOWN_CONTAINER_VERSIONS,
  type ReplayIdentity,
  unsupportedError,
} from './formatSupport';
import { parseGameVersion, UnsupportedReplayError } from './version';
import { zstdDecompress } from './zstd';

export const REC_MAGIC = 'dissect\0';
const CHUNK_MAGIC = '200VRPMC';

/** Sanity bounds of the KV header: a count / length beyond them is garbage, not a truncated prefix. */
const MAX_KV = 4096;
const MAX_KEY_LEN = 1024;
const MAX_VALUE_LEN = 1 << 20;
/** Sanity bounds of the stream and locator tables (10–11 streams in Y11S3). */
const MAX_STREAMS = 4096;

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

/** How a truncated / unfinished file is damaged (see `RoundTruncation`). */
export type ContainerDamage = RoundTruncation & {
  section: 'frame table' | 'stream table' | 'locator table' | 'frame stream';
};

export interface RecContainer extends RecHeader {
  bytes: Uint8Array;
  unknownA: number;
  unknownB: number;
  frameTimes: Float64Array;
  streams: StreamInfo[];
  locators: Locator[];
  frameLocator: Locator;
  /** Set when the file ends early or its tables were never finalised (unit 78). */
  truncated?: ContainerDamage;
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
  /** True when the stream ends before its last record (a truncated file; the records before the cut are kept). */
  truncated?: boolean;
}

function readMagic(r: ByteReader, magic: string) {
  const got = r.str(magic.length);
  if (got !== magic)
    throw new Error(`bad magic: expected ${JSON.stringify(magic)}, got ${JSON.stringify(got)}`);
}

/** True when `bytes` starts with the `dissect\0` magic. */
export function hasRecMagic(bytes: Uint8Array): boolean {
  if (bytes.length < REC_MAGIC.length) return false;
  for (let i = 0; i < REC_MAGIC.length; i++) if (bytes[i] !== REC_MAGIC.charCodeAt(i)) return false;
  return true;
}

function badMagic(bytes: Uint8Array): UnsupportedReplayError {
  const got = String.fromCharCode(...bytes.subarray(0, REC_MAGIC.length));
  return new UnsupportedReplayError(
    `not a Siege replay: bad magic ${JSON.stringify(got)} (expected ${JSON.stringify(REC_MAGIC)})`,
  );
}

/** KV header of the known layout, from just after the container version. Throws RangeError on a short prefix. */
function readKvHeader(r: ByteReader, containerVersion: number): RecHeader {
  const ul = r.u64n();
  if (ul > MAX_KEY_LEN) throw new Error(`header corrupt: prefix string length ${ul}`);
  r.skip(ul); // "UNKNOWN"
  r.u32();
  const lastFrameIndex = r.u32();
  const nKV = r.u32();
  r.u32();
  if (nKV > MAX_KV) throw new Error(`header corrupt: ${nKV} key/value pairs`);
  const kv: [string, string][] = [];
  for (let i = 0; i < nKV; i++) {
    const kl = r.u64n();
    if (kl > MAX_KEY_LEN) throw new Error(`header corrupt: key ${i} length ${kl}`);
    const k = r.str(kl);
    const vl = r.u64n();
    if (vl > MAX_VALUE_LEN) throw new Error(`header corrupt: value of ${JSON.stringify(k)} length ${vl}`);
    const v = r.str(vl);
    kv.push([k, v]);
  }
  return { containerVersion, lastFrameIndex, kv, end: r.pos };
}

/** Find `u64 len + key` and read the u64-length-prefixed value after it (layout-independent header scan). */
function scanKv(bytes: Uint8Array, key: string, limit = 1 << 20): string | undefined {
  const n = Math.min(bytes.length, limit);
  const k0 = key.charCodeAt(0);
  outer: for (let i = REC_MAGIC.length; i + 8 + key.length + 8 <= n; i++) {
    if (bytes[i] !== key.length || bytes[i + 8] !== k0) continue;
    for (let j = 1; j < 8; j++) if (bytes[i + j] !== 0) continue outer;
    for (let j = 1; j < key.length; j++) if (bytes[i + 8 + j] !== key.charCodeAt(j)) continue outer;
    const at = i + 8 + key.length;
    const dv = new DataView(bytes.buffer, bytes.byteOffset + at, 8);
    const len = dv.getUint32(0, true);
    if (dv.getUint32(4, true) !== 0 || len > 256 || at + 8 + len > n) continue;
    let s = '';
    for (let j = 0; j < len; j++) {
      const c = bytes[at + 8 + j];
      if (c < 0x20 || c > 0x7e) continue outer;
      s += String.fromCharCode(c);
    }
    return s;
  }
  return undefined;
}

/** `version` / `code` found anywhere in the header (any layout), for errors and the legacy check. */
function scanIdentity(bytes: Uint8Array, containerVersion?: number): ReplayIdentity {
  const code = Number(scanKv(bytes, 'code'));
  return {
    version: scanKv(bytes, 'version') ?? '',
    code: Number.isFinite(code) && code > 0 ? code : undefined,
    containerVersion,
  };
}

/**
 * Read only the fixed prefix + KV header (fast; works on a truncated prefix of the file, throwing RangeError
 * when the prefix is too short). A bad magic or an unknown container version throws UnsupportedReplayError.
 */
export function readHeader(bytes: Uint8Array): RecHeader {
  if (!hasRecMagic(bytes)) {
    if (bytes.length < REC_MAGIC.length) new ByteReader(bytes).skip(REC_MAGIC.length); // RangeError: short prefix
    throw badMagic(bytes);
  }
  const r = new ByteReader(bytes, REC_MAGIC.length);
  const containerVersion = r.u32();
  if (!KNOWN_CONTAINER_VERSIONS.includes(containerVersion)) {
    const id = scanIdentity(bytes, containerVersion);
    const s = formatSupport(id);
    if (s.support === 'legacy')
      throw unsupportedError(
        { ...s, reason: `${s.reason} — container version ${containerVersion}: parse it with parseRound` },
        undefined,
      );
    throw unsupportedError({
      ...s,
      reason: `container version ${containerVersion} is not a known layout (known: ${KNOWN_CONTAINER_VERSIONS.join(', ')})${
        id.version ? `; version ${id.version}${s.season ? `, season ${s.season}` : ''}` : ''
      }${id.code !== undefined ? `, build ${id.code}` : ''}`,
    });
  }
  return readKvHeader(r, containerVersion);
}

/** What a header says about the file, without throwing (the version dispatch reads this). */
export interface HeaderProbe extends ReplayIdentity {
  /** False when the file does not start with `dissect\0`. */
  magic: boolean;
  /** The KV header when it reads with the known layout. */
  header?: RecHeader;
  /** Why the KV header did not read (bad magic, unknown container version, truncated, corrupt). */
  error?: string;
  /** True when the buffer ends inside the KV header (a short prefix or a truncated file). */
  truncated?: boolean;
}

/** Probe a header (any prefix of the file): magic, container version, version / code, and the KV header. */
export function inspectHeader(bytes: Uint8Array): HeaderProbe {
  if (!hasRecMagic(bytes))
    return {
      magic: false,
      version: '',
      truncated: bytes.length < REC_MAGIC.length,
      error:
        bytes.length < REC_MAGIC.length ? 'file is too short for a replay header' : badMagic(bytes).message,
    };
  if (bytes.length < REC_MAGIC.length + 4)
    return { magic: true, version: '', truncated: true, error: 'header truncated (no container version)' };
  const containerVersion = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    REC_MAGIC.length,
    true,
  );
  if (!KNOWN_CONTAINER_VERSIONS.includes(containerVersion))
    return {
      magic: true,
      ...scanIdentity(bytes, containerVersion),
      error: `container version ${containerVersion} is not a known layout`,
    };
  try {
    const header = readKvHeader(new ByteReader(bytes, REC_MAGIC.length + 4), containerVersion);
    return { magic: true, ...identityFromKV(header.kv, containerVersion), header };
  } catch (e) {
    return {
      magic: true,
      ...scanIdentity(bytes, containerVersion),
      truncated: e instanceof RangeError,
      error: `header ${e instanceof RangeError ? 'truncated' : 'unreadable'}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export interface ReadContainerOptions {
  /** Read any container-8 layout, even one whose profile is not `full` (tools; legacy research). */
  anyVersion?: boolean;
}

/**
 * Parse the header and the uncompressed tables (no decompression). Throws for an unreadable header and for a
 * replay whose profile is not `full` (UnsupportedReplayError; `parseRound` dispatches those). A truncated file
 * does not throw: the tables read so far are returned and `truncated` describes the cut.
 */
export function readContainer(bytes: Uint8Array, opts: ReadContainerOptions = {}): RecContainer {
  const h = readHeader(bytes);
  if (!opts.anyVersion) {
    const s = formatSupport(identityFromKV(h.kv, h.containerVersion));
    if (s.support !== 'full')
      throw unsupportedError(
        s.support === 'legacy' ? { ...s, reason: `${s.reason}: parse it with parseRound` } : s,
      );
  }
  const size = bytes.length;
  const r = new ByteReader(bytes, h.end);
  let unknownA = 0;
  let unknownB = 0;
  let frameTimes = new Float64Array(0);
  const streams: StreamInfo[] = [];
  let locators: Locator[] = [];
  let frameLocator: Locator = { streamId: -1, offset: size, size: 0 };
  let section: ContainerDamage['section'] = 'frame table';
  let truncated: ContainerDamage | undefined;
  const damage = (
    kind: 'cut' | 'unfinished',
    reason: string,
    frameData: ContainerDamage['frameData'] = 'none',
    at = r.pos,
  ) => {
    truncated = { size, at, section, frameData, reason, kind };
  };
  // reads the tables in file order; returns early (after `damage`) at the first part that is cut or invalid
  const readTables = (): void => {
    unknownA = r.u32();
    unknownB = r.u32();
    const nFrames = r.u32();
    const fit = Math.min(nFrames, Math.floor(r.remaining / 12));
    frameTimes = new Float64Array(fit);
    for (let i = 0; i < fit; i++) {
      r.u32();
      frameTimes[i] = r.f64();
    }
    if (fit < nFrames) {
      damage('cut', `file ends inside the frame table (${fit} of ${nFrames} frames)`);
      return;
    }
    section = 'stream table';
    r.skip(12);
    const nStreams = r.u32();
    if (nStreams > MAX_STREAMS) {
      damage('unfinished', `stream table is not finalised (count ${nStreams})`);
      return;
    }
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
    section = 'locator table';
    const nLoc = r.u32();
    if (nLoc > MAX_STREAMS) {
      damage(
        'unfinished',
        `locator table is not finalised (count ${nLoc}); the file holds no usable stream data`,
      );
      return;
    }
    if (nLoc * 36 > r.remaining) {
      damage('cut', `file ends inside the locator table (${nLoc} locators)`);
      return;
    }
    for (let i = 0; i < nLoc; i++) {
      const streamId = r.u32();
      const offset = r.u64n();
      const blobSize = r.u64n();
      r.u64n();
      r.u32();
      r.i32();
      locators.push({ streamId, offset, size: blobSize });
    }
    const bad = locators.findIndex((l) => l.offset < r.pos || l.offset + l.size > size);
    if (bad >= 0) {
      const l = locators[bad];
      // a locator into the tables is garbage; one past the end is a file cut inside its blobs
      if (l.offset < r.pos)
        damage(
          'unfinished',
          `locator ${bad} (stream ${l.streamId}) points into the tables (offset ${l.offset})`,
        );
      else
        damage(
          'cut',
          `locator ${bad} (stream ${l.streamId}) points past the end of the file (${l.offset}+${l.size} > ${size})`,
        );
      locators = locators.filter((x) => x.offset >= r.pos && x.offset + x.size <= size);
      return;
    }
    // frame-stream descriptor follows the last static blob
    section = 'frame stream';
    let descAt = r.pos;
    for (const l of locators) descAt = Math.max(descAt, l.offset + l.size);
    const d = new ByteReader(bytes, descAt);
    if (d.remaining < 40) {
      damage('cut', 'file ends before the frame-stream descriptor', 'none', descAt);
      return;
    }
    d.u32(); // 1
    d.u64n(); // 0
    d.u32(); // frame stream id
    d.u32(); // 1
    const fsId = d.u32();
    const fsOff = d.u64n();
    const fsSize = d.u64n();
    frameLocator = { streamId: fsId, offset: fsOff, size: fsSize };
    if (fsOff < d.pos || fsOff > size) {
      damage(
        fsOff < d.pos ? 'unfinished' : 'cut',
        `frame-stream descriptor points ${fsOff < d.pos ? 'into the tables' : 'past the end of the file'} (offset ${fsOff})`,
        'none',
        descAt,
      );
      frameLocator = { streamId: fsId, offset: size, size: 0 };
    } else if (fsOff + fsSize > size)
      damage(
        'cut',
        `file ends inside the frame stream (${size - fsOff} of ${fsSize} bytes)`,
        'partial',
        size,
      );
  };
  try {
    readTables();
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
    damage('cut', `file ends inside the ${section}`);
  }
  const c: RecContainer = { ...h, bytes, unknownA, unknownB, frameTimes, streams, locators, frameLocator };
  if (truncated) c.truncated = truncated;
  return c;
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
  return concat(parts, total);
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

/**
 * Decompress the complete chunks of a blob that may be cut short: stops at the first chunk that is not in the
 * file (or does not decompress) instead of throwing. `complete` is false when chunks were dropped.
 */
export function decompressBlobPartial(
  bytes: Uint8Array,
  offset: number,
  size: number,
): { data: Uint8Array; chunks: number; complete: boolean; reason?: string } {
  const r = new ByteReader(bytes, offset, Math.min(bytes.length, offset + size));
  const parts: Uint8Array[] = [];
  let total = 0;
  const done = (complete: boolean, reason?: string) => ({
    data: concat(parts, total),
    chunks: parts.length,
    complete,
    reason,
  });
  if (r.remaining < 4) return done(false, 'blob is empty');
  const first = r.u32();
  if (first !== 1) return done(false, `blob @${offset}: expected u32 1, got ${first}`);
  while (r.remaining >= 16) {
    const at = r.pos;
    if (r.str(CHUNK_MAGIC.length) !== CHUNK_MAGIC) return done(false, `chunk @${at}: bad magic`);
    const rawLen = r.u32();
    const zLen = r.u32();
    if (zLen > r.remaining)
      return done(false, `chunk @${at}: ${zLen} B compressed, ${r.remaining} B in the file`);
    try {
      const out = zstdDecompress(r.bytes(zLen), rawLen);
      parts.push(out);
      total += out.length;
    } catch (e) {
      return done(false, `chunk @${at}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const cut = offset + size > bytes.length;
  return done(!cut, cut ? 'blob is cut by the end of the file' : undefined);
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

/** An empty frame stream (a truncated file with no frame data). */
function emptyFrameStream(c: RecContainer): FrameStream {
  return {
    firstFrame: 0,
    lastFrame: c.lastFrameIndex,
    data: new Uint8Array(0),
    sections: [],
    truncated: true,
  };
}

/** Decompress + split the frame stream into per-channel sections (a truncated file keeps the records before the cut). */
export function readFrameStream(c: RecContainer): FrameStream {
  if (!c.truncated) {
    const data = decompressBlob(c.bytes, c.frameLocator.offset, c.frameLocator.size);
    return parseFrameStream(data);
  }
  if (c.truncated.frameData === 'none') return emptyFrameStream(c);
  const part = decompressBlobPartial(c.bytes, c.frameLocator.offset, c.frameLocator.size);
  if (part.data.length < 16) return emptyFrameStream(c);
  return { ...parseFrameStream(part.data), truncated: true };
}

export function parseFrameStream(data: Uint8Array): FrameStream {
  const r = new ByteReader(data);
  const firstFrame = r.u32();
  const lastFrame = r.u32();
  const nSections = r.u32();
  r.u32();
  const sections: Section[] = [];
  let truncated = false;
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
      if (len > r.remaining) {
        truncated = true; // the stream ends inside this record (truncated file): keep the records before it
        break;
      }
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
    if (truncated) break;
  }
  const fs: FrameStream = { firstFrame, lastFrame, data, sections };
  if (truncated) fs.truncated = true;
  return fs;
}

/** One-line description of a truncated container (diagnostics, CLI). */
export function describeDamage(d: RoundTruncation): string {
  const kept =
    d.frameData === 'none' ? 'no frame data (header-only round)' : 'frame records before the cut kept';
  const what =
    d.kind === 'unfinished' ? 'unfinished file (not finalised by the game, or corrupt; ' : 'truncated file (';
  return `${what}${d.size} B, ${d.section}): ${d.reason}; ${kept}`;
}

/** Human-readable channel id, e.g. "E3C4A520". */
export function channelName(typeId: number): string {
  return hex32(typeId);
}

/** Node helper: read a .rec file fully. */
export async function openRec(file: string, opts: ReadContainerOptions = {}): Promise<RecContainer> {
  const fs = await import('node:fs/promises');
  const buf = await fs.readFile(file);
  return readContainer(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), opts);
}

/** Node helper: read a growing prefix of a file (64 KiB first) until `done(prefix, whole)` returns a value. */
async function readPrefix<T>(
  file: string,
  done: (b: Uint8Array, whole: boolean) => T | undefined,
): Promise<T> {
  const fs = await import('node:fs/promises');
  const fh = await fs.open(file, 'r');
  try {
    for (let size = 64 * 1024; ; size *= 4) {
      const b = new Uint8Array(size);
      const { bytesRead } = await fh.read(b, 0, size, 0);
      const whole = bytesRead < size;
      const v = done(b.subarray(0, bytesRead), whole);
      if (v !== undefined) return v;
      if (whole) throw new Error(`${file}: no result from the whole file`); // unreachable: done() decides on whole
    }
  } finally {
    await fh.close();
  }
}

/** Node helper: read just the KV header (first 64 KiB, grows if needed). */
export async function openRecHeader(file: string): Promise<RecHeader> {
  return readPrefix(file, (b, whole) => {
    try {
      return readHeader(b);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      if (whole) throw new Error(`${file}: replay header is truncated (${b.length} B file; ${e.message})`);
      return undefined;
    }
  });
}

/** Node helper: probe a file's header (`inspectHeader` on a growing prefix). Never throws for file content. */
export async function openRecProbe(file: string): Promise<HeaderProbe & { size: number }> {
  const fs = await import('node:fs/promises');
  const { size } = await fs.stat(file);
  const probe = await readPrefix(file, (b, whole) => {
    const p = inspectHeader(b);
    return p.truncated && !whole ? undefined : p;
  });
  return { ...probe, size };
}

/** Season (`Y11S3`) of a version string, when it is one. */
export function seasonOf(version: string | undefined): string | undefined {
  return version ? parseGameVersion(version)?.id : undefined;
}
