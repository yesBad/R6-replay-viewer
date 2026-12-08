/**
 * Containers of replays before Y11S3 (unit 79; docs/research/rec-legacy.md §2).
 *
 *  - Single-stream (container v4 = Y6S1, v7 = Y8S1–Y8S3; r6-dissect "non-chunked"): the whole file is one run
 *    of zstd frames; the decompressed data starts with the `dissect\0` prefix + header and holds the stream
 *    tables and the channel blocks uncompressed.
 *  - Chunked (container v8 = Y8S4 onwards, the same container as Y11S3): the prefix + header are
 *    uncompressed, then static blobs and the frame stream as `CMPRV002` zstd chunks (rec-format.md §1).
 *
 * Ported with changes from (MIT): r6-dissect `dissect/reader.go` (testFileCompression, readChunkedData,
 * readNonChunkedData) and `dissect/header.go` (readHeaderMagic, readHeaderString), redraskal/r6-dissect @
 * commit e6c2ca8, © 2022 Benjamin Ryan; and the fork nicktstewart/r6-dissect @ commit c65ca82, `dissect/frametime.go`
 * (parseContainerPrefix), `dissect/container.go` (parseSingleStream, walkStreamBlock) and
 * `dissect/channels.go` (walkBlocks, walkChannels), © 2022 Benjamin Ryan, © 2026 Nick Stewart, whose layouts
 * credit SorrowXXX/r6-rec-reverse (MIT). Reimplemented in TypeScript.
 */
import { decompressBlob, readContainer } from '../core/container';
import { decompressFrameRun, isFrameStart, scanFrames } from './zstdFrames';

export const HUD_CHANNEL = 0x0bdd8fa9;
const DISSECT = [0x64, 0x69, 0x73, 0x73, 0x65, 0x63, 0x74]; // "dissect"
const MAX_ROWS = 1 << 20;

export class LegacyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LegacyFormatError';
  }
}

/** Seconds of each frame (the container's frame time table). */
export class FrameTimes {
  constructor(
    readonly frames: Uint32Array,
    readonly seconds: Float64Array,
  ) {}
  get duration(): number {
    return this.seconds.length ? this.seconds[this.seconds.length - 1] : 0;
  }
  /** Seconds at `tick` (interpolated between table frames, clamped outside the table). */
  at(tick: number): number {
    const f = this.frames;
    const n = f.length;
    if (!n) return 0;
    if (tick <= f[0]) return this.seconds[0];
    if (tick >= f[n - 1]) return this.seconds[n - 1];
    const direct = tick - f[0];
    if (direct < n && f[direct] === tick) return this.seconds[direct];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (f[mid] <= tick) lo = mid;
      else hi = mid;
    }
    if (f[lo] === tick) return this.seconds[lo];
    const k = (tick - f[lo]) / (f[hi] - f[lo]);
    return this.seconds[lo] + k * (this.seconds[hi] - this.seconds[lo]);
  }
}

export interface ContainerPrefix {
  version: number;
  label: string;
  firstFrame: number;
  lastFrame: number;
  kv: [string, string][];
  /** Offset just after the KV pairs. */
  kvEnd: number;
  /** Offset just after the frame time table (undefined when the table did not read). */
  end?: number;
  frameTimes?: FrameTimes;
}

function dv(b: Uint8Array) {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

function startsWithDissect(b: Uint8Array): boolean {
  return b.length >= 8 && DISSECT.every((c, i) => b[i] === c) && b[7] === 0;
}

const utf8 = new TextDecoder('utf-8');

/**
 * Strict prefix: `dissect\0` [u32 version] [u64 n][label] [u32 first][u32 last] [u64 count] count ×
 * ([u64 n][key][u64 n][value]), then the frame time table: v7/v8 `[u64 opaque][u32 n] n × ([u32 frame][f64 s])`,
 * v4 `[u64 n] n × ([f64 s][u32 frame])` (fork `frametime.go` parseContainerPrefix).
 */
export function parsePrefix(b: Uint8Array): ContainerPrefix | undefined {
  if (!startsWithDissect(b) || b.length < 12) return undefined;
  const v = dv(b);
  let p = 8;
  const need = (n: number) => n >= 0 && p + n <= b.length;
  const u64 = () => {
    const x = Number(v.getBigUint64(p, true));
    p += 8;
    return x;
  };
  const str = (): string | undefined => {
    if (!need(8)) return undefined;
    const n = u64();
    if (n > 1 << 20 || !need(n)) return undefined;
    const s = utf8.decode(b.subarray(p, p + n));
    p += n;
    return s;
  };
  const version = v.getUint32(p, true);
  p += 4;
  const label = str();
  if (label === undefined || !need(16)) return undefined;
  const firstFrame = v.getUint32(p, true);
  const lastFrame = v.getUint32(p + 4, true);
  p += 8;
  const count = u64();
  if (firstFrame > lastFrame || count > 4096) return undefined;
  const kv: [string, string][] = [];
  for (let i = 0; i < count; i++) {
    const k = str();
    const val = str();
    if (k === undefined || val === undefined) return undefined;
    kv.push([k, val]);
  }
  const out: ContainerPrefix = { version, label, firstFrame, lastFrame, kv, kvEnd: p };
  // frame time table
  let n: number;
  if (version === 4) {
    if (!need(8)) return out;
    n = u64();
  } else {
    if (!need(12)) return out;
    p += 8; // opaque (u32 A, u32 B in core/container.ts)
    n = v.getUint32(p, true);
    p += 4;
  }
  if (n === 0 || n > 4 << 20 || !need(12 * n)) return out;
  const frames = new Uint32Array(n);
  const seconds = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s: number;
    if (version === 4) {
      s = v.getFloat64(p, true);
      frames[i] = v.getUint32(p + 8, true);
    } else {
      frames[i] = v.getUint32(p, true);
      s = v.getFloat64(p + 4, true);
    }
    p += 12;
    if (!Number.isFinite(s) || (i > 0 && frames[i] <= frames[i - 1])) return out;
    seconds[i] = s;
  }
  out.end = p;
  out.frameTimes = new FrameTimes(frames, seconds);
  return out;
}

/**
 * r6-dissect's header reader (header.go readHeaderMagic + readHeaderString): skip to the end of the second
 * run of seven 0x00 bytes after "dissect", then read `[u8 len][7 × 0x00][len bytes]` key/value strings
 * until `teamscore1` (the fork also keeps the last player block). For prefixes `parsePrefix` rejects.
 */
export function readHeaderHeuristic(b: Uint8Array): { kv: [string, string][]; end: number } {
  if (b.length < 7 || !DISSECT.every((c, i) => b[i] === c)) throw new LegacyFormatError('no "dissect" magic');
  let p = 7;
  let n = 0;
  let runs = 0;
  while (runs !== 2) {
    if (p >= b.length) throw new LegacyFormatError('header prefix runs past the end');
    const c = b[p++];
    if (c === 0) {
      if (n !== 6) n++;
      else {
        n = 0;
        runs++;
      }
    } else if (n > 0) n = 0;
  }
  const kv: [string, string][] = [];
  const read = (): string => {
    if (p + 8 > b.length) throw new LegacyFormatError('header string runs past the end');
    const len = b[p];
    for (let i = 1; i < 8; i++)
      if (b[p + i] !== 0) throw new LegacyFormatError(`bad header string separator at ${p}`);
    p += 8;
    if (p + len > b.length) throw new LegacyFormatError('header string runs past the end');
    const s = utf8.decode(b.subarray(p, p + len));
    p += len;
    return s;
  };
  for (let i = 0; i < 4096; i++) {
    const k = read();
    const val = read();
    kv.push([k, val]);
    if (k === 'teamscore1') return { kv, end: p };
  }
  throw new LegacyFormatError('header has no teamscore1');
}

// ───────────────────────────── channel framing ─────────────────────────────

export interface ChannelSection {
  hash: number;
  /** Entries: tick + payload range (offsets into the bytes the section was read from). */
  ticks: number[];
  offs: number[];
  lens: number[];
}

/**
 * v8 frame stream (fork channels.go walkBlocks/walkChannels): blocks `[u32 first][u32 last][u64 count]`,
 * channels `[u32 hash][u64 key][u8 flag][u64 count]`, entries `[u32 tick][u64 len][len bytes]`. Tolerant:
 * stops at the first channel that does not fit and keeps the ones before it.
 */
export function walkBlocks(b: Uint8Array, start = 0): { sections: ChannelSection[]; complete: boolean } {
  const v = dv(b);
  const n = b.length;
  const sections: ChannelSection[] = [];
  let p = start;
  while (p < n) {
    if (p + 16 > n || v.getUint32(p + 12, true) !== 0) return { sections, complete: false };
    const count = v.getUint32(p + 8, true);
    if (count < 1 || count > 64) return { sections, complete: false };
    p += 16;
    for (let k = 0; k < count; k++) {
      if (p + 21 > n || b[p + 12] > 1 || v.getUint32(p + 17, true) !== 0)
        return { sections, complete: false };
      const cnt = v.getUint32(p + 13, true);
      const sec: ChannelSection = { hash: v.getUint32(p, true), ticks: [], offs: [], lens: [] };
      let q = p + 21;
      for (let i = 0; i < cnt; i++) {
        if (q + 12 > n) return { sections, complete: false };
        const len = v.getUint32(q + 4, true);
        if (v.getUint32(q + 8, true) !== 0 || q + 12 + len > n) return { sections, complete: false };
        sec.ticks.push(v.getUint32(q, true));
        sec.offs.push(q + 12);
        sec.lens.push(len);
        q += 12 + len;
      }
      sections.push(sec);
      p = q;
    }
  }
  return { sections, complete: true };
}

export interface SingleStream {
  sections: ChannelSection[];
  /** Opening (baseline) payloads: offsets into the data. */
  openings: { hash?: number; off: number; len: number }[];
  /** Bytes a block payload's size claimed beyond the data (0 normally). */
  clamped: number;
}

/**
 * v4 / v7 stream tables after the frame time table (fork container.go parseSingleStream):
 * `[u32 n] n×20 aux`; v7 only `[u32 n] n×24 history` + `[u32 n] n×([u32 size][u32 id][size])`;
 * `[u32 n] n×29 registry {u64 key, u32, u32 hash, u32 first, u32 last, u8, u32 id}`;
 * `[u32 n] openings ([u32 size][u32 id][size])`; `[u64 n] n×8`; `[u32 n] blocks ([u32 size][u32 id][size])`,
 * each `[u32 first][u32 last][u64 streams] × ([u32 id][u32 hash][u64 key][u8][u64 count] entries)`.
 */
export function parseSingleStream(b: Uint8Array, start: number, version: number): SingleStream {
  const v = dv(b);
  const n = b.length;
  let p = start;
  const fail = (what: string, at = p): never => {
    throw new LegacyFormatError(`single-stream tables: ${what} at ${at}`);
  };
  const u32 = () => {
    if (p + 4 > n) fail('cut');
    const x = v.getUint32(p, true);
    p += 4;
    return x;
  };
  const count = (what: string, row: number) => {
    const c = u32();
    if (c > MAX_ROWS || c * row > n - p) fail(`${what} count ${c}`);
    return c;
  };
  const sized = () => {
    const size = u32();
    const id = u32();
    const at = p;
    if (p + size > n) fail('sized payload runs past the end');
    p += size;
    return { at, size, id };
  };
  // (`p += k * count()` would add to the value of p from before count() advanced it)
  const aux = count('aux', 20);
  p += 20 * aux;
  if (version === 7) {
    const hist = count('history', 24);
    p += 24 * hist;
    const h = count('history payload', 8);
    for (let i = 0; i < h; i++) sized();
  }
  const regs = count('registry', 29);
  const hashOfId = new Map<number, number>();
  for (let i = 0; i < regs; i++) {
    const hash = v.getUint32(p + 12, true);
    const id = v.getUint32(p + 25, true);
    hashOfId.set(id, hash);
    p += 29;
  }
  const openings: SingleStream['openings'] = [];
  const nOpen = count('opening', 8);
  for (let i = 0; i < nOpen; i++) {
    const o = sized();
    openings.push({ hash: hashOfId.get(o.id), off: o.at, len: o.size });
  }
  if (p + 8 > n) fail('block table');
  const nBlocks = Number(v.getBigUint64(p, true));
  p += 8;
  if (nBlocks > MAX_ROWS || nBlocks * 8 > n - p) fail('block table');
  p += 8 * nBlocks;
  const nPayloads = count('block payload', 8);
  const sections: ChannelSection[] = [];
  let clamped = 0;
  for (let i = 0; i < nPayloads; i++) {
    // the last payload's size can overstate the data (by 128 KiB in all three Y8S1 samples): clamp it
    const size = u32();
    u32(); // id
    const blk = { at: p, size: Math.min(size, n - p) };
    if (size > n - p) clamped = size - (n - p);
    p += blk.size;
    let q = blk.at;
    const end = blk.at + blk.size;
    if (q + 16 > end) fail('block head', q);
    const streams = Number(v.getBigUint64(q + 8, true));
    q += 16;
    for (let s = 0; s < streams; s++) {
      if (q + 25 > end) fail('stream head', q);
      const sec: ChannelSection = { hash: v.getUint32(q + 4, true), ticks: [], offs: [], lens: [] };
      const cnt = Number(v.getBigUint64(q + 17, true));
      q += 25;
      for (let k = 0; k < cnt; k++) {
        if (q + 12 > end) fail('entry', q);
        const len = Number(v.getBigUint64(q + 4, true));
        if (q + 12 + len > end) fail('entry', q);
        sec.ticks.push(v.getUint32(q, true));
        sec.offs.push(q + 12);
        sec.lens.push(len);
        q += 12 + len;
      }
      sections.push(sec);
    }
    if (q !== end) fail(`${end - q} bytes after the streams of block ${i}`, q);
  }
  return { sections, openings, clamped };
}

// ───────────────────────────── the container ─────────────────────────────

/** Entry ranges of every channel, sorted by offset: maps a byte offset of the body to a tick. */
export class EntryIndex {
  readonly offs: Float64Array;
  readonly ends: Float64Array;
  readonly ticks: Float64Array;
  readonly hashes: Uint32Array;
  constructor(sections: ChannelSection[], shift = 0) {
    const all: [number, number, number, number][] = [];
    for (const s of sections)
      for (let i = 0; i < s.offs.length; i++)
        all.push([s.offs[i] + shift, s.offs[i] + shift + s.lens[i], s.ticks[i], s.hash]);
    all.sort((a, b) => a[0] - b[0]);
    this.offs = Float64Array.from(all, (x) => x[0]);
    this.ends = Float64Array.from(all, (x) => x[1]);
    this.ticks = Float64Array.from(all, (x) => x[2]);
    this.hashes = Uint32Array.from(all, (x) => x[3]);
  }
  get size(): number {
    return this.offs.length;
  }
  /** Index of the entry containing `off`, or -1. */
  find(off: number): number {
    let lo = 0;
    let hi = this.offs.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.offs[mid] <= off) {
        hit = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return hit >= 0 && off < this.ends[hit] ? hit : -1;
  }
}

export interface LegacyContainer {
  /** `stream`: whole-file zstd (v4 / v7). `chunked`: uncompressed prefix + zstd chunks (v8). */
  form: 'stream' | 'chunked';
  containerVersion: number;
  label: string;
  kv: [string, string][];
  /** Bytes scanned for markers (r6-dissect's buffer: everything decompressed). */
  body: Uint8Array;
  frameTimes?: FrameTimes;
  /** Channel entries in `body` (empty when the framing did not read). */
  entries: EntryIndex;
  /** HUD (property tree, `0BDD8FA9`) entry count, for diagnostics. */
  hudEntries: number;
  notes: string[];
  /** Set when the file is cut or a part did not decode; the body holds what did. */
  truncated?: string;
}

/** Normalise the v4 (Y6S1) metadata: the label is the season and the `version` pair holds the code. */
function v4Keys(kv: [string, string][], label: string): [string, string][] {
  if (kv.some(([k]) => k === 'code')) return kv;
  return kv.flatMap(([k, val]): [string, string][] =>
    k === 'version' && /^\d+$/.test(val)
      ? [
          ['version', label],
          ['code', val],
        ]
      : [[k, val]],
  );
}

/** Decompress (single-stream) or locate (chunked) the data and read the header. Throws when no header reads. */
export function openLegacyContainer(bytes: Uint8Array): LegacyContainer {
  const notes: string[] = [];
  if (isFrameStart(bytes, 0)) return openStream(bytes, notes);
  if (startsWithDissect(bytes)) return openChunked(bytes, notes);
  throw new LegacyFormatError('not a .rec replay: neither "dissect" magic nor a zstd stream');
}

function headerOf(
  data: Uint8Array,
  notes: string[],
): { prefix?: ContainerPrefix; kv: [string, string][]; end: number } {
  const prefix = parsePrefix(data);
  if (prefix) {
    const kv = prefix.version === 4 ? v4Keys(prefix.kv, prefix.label) : prefix.kv;
    if (!prefix.frameTimes) notes.push(`container v${prefix.version}: frame time table did not read`);
    return { prefix, kv, end: prefix.end ?? prefix.kvEnd };
  }
  const h = readHeaderHeuristic(data);
  notes.push('container prefix not recognised: header read by pattern (r6-dissect readHeaderMagic)');
  return { kv: h.kv, end: h.end };
}

function openStream(bytes: Uint8Array, notes: string[]): LegacyContainer {
  const run = decompressFrameRun(bytes);
  let truncated: string | undefined;
  if (run.stoppedAt)
    truncated = `zstd stream stopped at byte ${run.stoppedAt.offset} of ${bytes.length} (${run.stoppedAt.reason}); ${run.frames} frames decoded`;
  notes.push(`${run.frames} zstd frames${run.seekTable ? ' + frame size table' : ''}`);
  const data = run.data;
  if (!startsWithDissect(data))
    throw new LegacyFormatError(
      run.frames
        ? 'zstd stream does not hold a "dissect" replay'
        : `unreadable zstd stream (${run.stoppedAt?.reason ?? 'empty'})`,
    );
  const h = headerOf(data, notes);
  const version = h.prefix?.version ?? 0;
  let entries = new EntryIndex([]);
  let hud = 0;
  if (h.prefix?.end !== undefined && (version === 4 || version === 7)) {
    try {
      const ss = parseSingleStream(data, h.prefix.end, version);
      entries = new EntryIndex(ss.sections);
      hud = ss.sections.filter((s) => s.hash === HUD_CHANNEL).reduce((a, s) => a + s.offs.length, 0);
      notes.push(
        `single-stream v${version}: ${ss.sections.length} streams, ${ss.openings.length} openings, ${entries.size} entries${ss.clamped ? ` (last block size overstated by ${ss.clamped} B)` : ''}`,
      );
    } catch (e) {
      notes.push(
        `single-stream tables did not read (${e instanceof Error ? e.message : String(e)}): times come from the round clock`,
      );
    }
  } else if (version) notes.push(`container v${version} in a zstd stream: no stream tables read`);
  return {
    form: 'stream',
    containerVersion: version,
    label: h.prefix?.label ?? '',
    kv: h.kv,
    body: data,
    frameTimes: h.prefix?.frameTimes,
    entries,
    hudEntries: hud,
    notes,
    truncated,
  };
}

function openChunked(bytes: Uint8Array, notes: string[]): LegacyContainer {
  const h = headerOf(bytes, notes);
  const version = h.prefix?.version ?? 0;
  const base = {
    form: 'chunked' as const,
    containerVersion: version,
    label: h.prefix?.label ?? '',
    kv: h.kv,
    frameTimes: h.prefix?.frameTimes,
    notes,
  };
  try {
    const c = readContainer(bytes, { anyVersion: true });
    const statics = c.locators.map((l) => decompressBlob(bytes, l.offset, l.size));
    const frames = decompressBlob(bytes, c.frameLocator.offset, c.frameLocator.size);
    const staticLen = statics.reduce((a, s) => a + s.length, 0);
    const body = new Uint8Array(staticLen + frames.length);
    let o = 0;
    for (const s of statics) {
      body.set(s, o);
      o += s.length;
    }
    body.set(frames, o);
    const w = walkBlocks(frames);
    const entries = new EntryIndex(w.sections, staticLen);
    const hud = w.sections.filter((s) => s.hash === HUD_CHANNEL).reduce((a, s) => a + s.offs.length, 0);
    notes.push(
      `chunked v${version}: ${statics.length} static blobs, ${w.sections.length} channels, ${entries.size} entries${w.complete ? '' : ' (framing stopped early)'}`,
    );
    return { ...base, body, entries, hudEntries: hud };
  } catch (e) {
    // r6-dissect readChunkedData: every zstd frame after the header, in file order
    const s = scanFrames(bytes, h.end);
    const why = e instanceof Error ? e.message : String(e);
    notes.push(`v8 tables did not read (${why}): ${s.frames} zstd frames scanned, no channel framing`);
    return {
      ...base,
      body: s.data,
      entries: new EntryIndex([]),
      hudEntries: 0,
      truncated: `container tables unreadable (${why})`,
    };
  }
}

/** Header only (fast): decompresses just the first frames of a single-stream file. */
export function readLegacyHeaderBytes(bytes: Uint8Array): {
  form: 'stream' | 'chunked';
  containerVersion: number;
  kv: [string, string][];
} {
  if (startsWithDissect(bytes)) {
    const notes: string[] = [];
    const h = headerOf(bytes, notes);
    return { form: 'chunked', containerVersion: h.prefix?.version ?? 0, kv: h.kv };
  }
  if (!isFrameStart(bytes, 0))
    throw new LegacyFormatError('not a .rec replay: neither "dissect" magic nor a zstd stream');
  // the header fits the first frame (256 KiB) in every sample; grow when it does not
  for (let limit = 1 << 18; ; limit *= 4) {
    const run = decompressFrameRun(bytes.subarray(0, Math.min(bytes.length, limit * 4)));
    const data = run.data;
    // a first frame larger than the slice decodes nothing yet: read more
    if (!run.frames && limit * 4 < bytes.length) continue;
    if (!startsWithDissect(data)) throw new LegacyFormatError('zstd stream does not hold a "dissect" replay');
    const pre = parsePrefix(data);
    if (pre)
      return {
        form: 'stream',
        containerVersion: pre.version,
        kv: pre.version === 4 ? v4Keys(pre.kv, pre.label) : pre.kv,
      };
    try {
      return { form: 'stream', containerVersion: 0, kv: readHeaderHeuristic(data).kv };
    } catch (e) {
      if (limit * 4 >= bytes.length) throw e;
    }
  }
}
