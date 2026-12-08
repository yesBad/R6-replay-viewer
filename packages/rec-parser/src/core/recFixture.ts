/**
 * Synthetic `.rec` files for tests (unit 78). OWNER: unit 78.
 *
 * Builds the container layout of docs/research/rec-format.md §1 around caller-supplied frame records: the
 * magic, container version and KV header, the frame table, stream infos, locators with one static blob, the
 * frame-stream descriptor and the frame blob. zstd frames are written with raw (stored) blocks, so no
 * compressor is needed and every zstd backend reads them.
 */

const enc = new TextEncoder();

class Writer {
  private parts: number[] = [];
  get length() {
    return this.parts.length;
  }
  u8(v: number) {
    this.parts.push(v & 0xff);
    return this;
  }
  u32(v: number) {
    for (let i = 0; i < 4; i++) this.parts.push((v >>> (8 * i)) & 0xff);
    return this;
  }
  i32(v: number) {
    return this.u32(v >>> 0);
  }
  u64(v: number) {
    this.u32(v % 0x100000000);
    return this.u32(Math.floor(v / 0x100000000));
  }
  f64(v: number) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, true);
    return this.bytes(b);
  }
  bytes(b: ArrayLike<number>) {
    for (let i = 0; i < b.length; i++) this.parts.push(b[i]);
    return this;
  }
  str(s: string) {
    const b = enc.encode(s);
    this.u64(b.length);
    return this.bytes(b);
  }
  out() {
    return Uint8Array.from(this.parts);
  }
}

/** One zstd frame holding `data` in raw blocks (single segment, 4-byte content size). */
export function rawZstdFrame(data: Uint8Array): Uint8Array {
  const w = new Writer().bytes([0x28, 0xb5, 0x2f, 0xfd]).u8(0xa0).u32(data.length);
  const MAX = 128 * 1024;
  let o = 0;
  do {
    const n = Math.min(MAX, data.length - o);
    const last = o + n >= data.length ? 1 : 0;
    const h = (n << 3) | last; // block type 0 = raw
    w.u8(h)
      .u8(h >>> 8)
      .u8(h >>> 16);
    w.bytes(data.subarray(o, o + n));
    o += n;
  } while (o < data.length);
  return w.out();
}

/** A blob: `u32 1` + one `200VRPMC` chunk per `chunkSize` bytes of `data`. */
export function blob(data: Uint8Array, chunkSize = 1 << 19): Uint8Array {
  const w = new Writer().u32(1);
  for (let o = 0; o === 0 || o < data.length; o += chunkSize) {
    const part = data.subarray(o, Math.min(data.length, o + chunkSize));
    const z = rawZstdFrame(part);
    w.bytes(enc.encode('200VRPMC')).u32(part.length).u32(z.length).bytes(z);
  }
  return w.out();
}

export interface FixtureRecord {
  typeId: number;
  frame: number;
  payload: Uint8Array;
}

export interface RecFixtureOptions {
  magic?: string;
  containerVersion?: number;
  version?: string;
  code?: number;
  /** Frames in the frame table (0.1 s apart); default 50. */
  frames?: number;
  /** Frame-stream records (grouped into one section per type id, in first-seen order). */
  records?: FixtureRecord[];
  /** Bytes of decompressed frame stream per chunk (several chunks let a cut keep the first ones). */
  chunkSize?: number;
  /** Extra KV pairs. */
  kv?: [string, string][];
}

const STATIC_STREAM = 5;
const FRAME_STREAM = 7;
const STATIC_TYPE = 0x0bdd8fa9;
const FRAME_TYPE = 0xe3c4a520;

function frameStreamBytes(records: FixtureRecord[], lastFrame: number): Uint8Array {
  const types = [...new Set(records.map((r) => r.typeId))];
  const w = new Writer().u32(0).u32(lastFrame).u32(types.length).u32(0);
  for (const t of types) {
    const rs = records.filter((r) => r.typeId === t);
    w.u32(t)
      .u32(0)
      .u32(0)
      .u8(0)
      .u32(rs.length + 2)
      .u32(0)
      .u32(0)
      .u64(0);
    for (const r of rs) w.u32(r.frame).u32(r.payload.length).u32(0).bytes(r.payload);
    w.u32(lastFrame).u32(0).u32(0); // terminator
  }
  return w.out();
}

/** Build a synthetic `.rec`. Returns the bytes and the offsets of its parts (to cut it in tests). */
export function buildRec(opts: RecFixtureOptions = {}): {
  bytes: Uint8Array;
  offsets: { kvEnd: number; frameTable: number; streams: number; locators: number; frameBlob: number };
} {
  const nFrames = opts.frames ?? 50;
  const lastFrame = nFrames - 1;
  const kv: [string, string][] = [
    ['playerid', '1001'],
    ['playername', 'Alpha'],
    ['team', '0'],
    ['playerid', '1002'],
    ['playername', 'Bravo'],
    ['team', '1'],
    ['version', opts.version ?? 'Y11S3_Alpha04'],
    ['code', String(opts.code ?? 10048442)],
    ['worldid', '123456789'],
    ['roundnumber', '0'],
    ['starttime', '1796067702894'],
    ['endtime', String(1796067702894 + lastFrame * 100)],
    ['recordingplayerid', '1001'],
    ['teamscore0', '1'],
    ['teamscore1', '0'],
    ...(opts.kv ?? []),
  ];
  const w = new Writer();
  w.bytes(enc.encode(opts.magic ?? 'dissect\0'));
  w.u32(opts.containerVersion ?? 8);
  w.str('UNKNOWN');
  w.u32(0).u32(lastFrame).u32(kv.length).u32(0);
  for (const [k, v] of kv) w.str(k).str(v);
  const kvEnd = w.length;
  w.u32(6115112).u32(7647473).u32(nFrames);
  const frameTable = w.length;
  for (let i = 0; i < nFrames; i++) w.u32(i).f64(i * 0.1);
  w.bytes(new Uint8Array(12));
  const streams = w.length;
  w.u32(2);
  for (const [typeId, id] of [
    [STATIC_TYPE, STATIC_STREAM],
    [FRAME_TYPE, FRAME_STREAM],
  ])
    w.u32(0).u32(0).u32(typeId).u32(0).u32(lastFrame).u8(0).u32(id);
  const locators = w.length;
  const staticPayload = new Writer().u64(4).bytes([1, 2, 3, 4]).out();
  const staticBlob = blob(staticPayload);
  const staticAt = w.length + 4 + 36;
  w.u32(1);
  w.u32(STATIC_STREAM).u64(staticAt).u64(staticBlob.length).u64(staticBlob.length).u32(0).i32(-1);
  w.bytes(staticBlob);
  const frameData = blob(frameStreamBytes(opts.records ?? [], lastFrame), opts.chunkSize);
  const frameBlob = w.length + 20 + 36;
  w.u32(1).u64(0).u32(FRAME_STREAM).u32(1);
  w.u32(FRAME_STREAM).u64(frameBlob).u64(frameData.length).u64(frameData.length).u32(0).u32(0);
  w.bytes(frameData);
  return { bytes: w.out(), offsets: { kvEnd, frameTable, streams, locators, frameBlob } };
}

/** `n` records of channel `typeId`, one per frame, each a 16-byte payload tagged with its index. */
export function fixtureRecords(n: number, typeId = FRAME_TYPE): FixtureRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    typeId,
    frame: i,
    payload: Uint8Array.from({ length: 16 }, (_, j) => (i + j) & 0xff),
  }));
}
