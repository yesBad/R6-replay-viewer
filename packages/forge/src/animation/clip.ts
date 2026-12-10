/**
 * Animation clip (forge kind 0x47B2697D) decoder — byte layout in docs/research/animation.md.
 *
 * A clip is a list of tracks, one per (bone or curve id, channel). Keys are NOT compressed: values are
 * raw little-endian f32 quaternions (x, y, z, w) / vec3 / scalars, u8 phase markers or u64 event words.
 * Key times are integer ticks at 120 Hz, stored per track (absolute u8 or u16 ticks, not deltas) or taken
 * from a time set shared by several tracks. A track can store fewer values than keys (V < K) with a u8
 * key → value map (held poses), or a single value (constant track).
 *
 * Rotations are parent-relative local rotations in the skeleton's local frames (the same frames as the
 * skeleton resources 0x8A6E72CB / `buildRig` node `q`); translations are parent-relative (Hips root
 * motion and prop / IK helper bones). Bone ids are CRC32 hashes of the bone names (see boneNames.ts);
 * curve ids are 0xFFFFFFxx.
 */

export const KIND_ANIM_CLIP = 0x47b2697d;
/** Track list marker and per-track entry tag. */
export const CLIP_TRACK_LIST = 0x4cae02cb;
export const CLIP_TRACK_ENTRY = 0x6fc3b59d;
/**
 * Unit 123: the Y11S4 (10050079) clip layout. Its track list has its own marker and entry tag (re-hashed
 * class ids the dialect table can't pair, since every clip changed length), 17-byte entries (a channel byte
 * after the bone id), and every block is preceded by its u32 track index (the count is written twice).
 */
export const CLIP_TRACK_LIST_Y11S4 = 0xae8e6eba;
export const CLIP_TRACK_ENTRY_Y11S4 = 0x7a685ef7;
/** Key ticks per second. */
export const CLIP_TICK_RATE = 120;
/** Curve ids (track "bone" ids ≥ 0xFFFFFF00). */
export const CURVE_PHASE = 0xffffffd0;

export type TrackKind = 'rot' | 'pos' | 'scalar' | 'u8' | 'u64';

/** Element byte size per block code (code % 3 = time mode: 0 own u8 ticks, 1 own u16 ticks, 2 shared set). */
const ELEM: Record<number, number> = {
  0: 16,
  1: 16,
  2: 16,
  3: 12,
  4: 12,
  5: 12,
  6: 4,
  7: 4,
  8: 4,
  15: 1,
  16: 1,
  17: 1,
  36: 8,
  37: 8,
  38: 8,
};

export function trackKindOf(code: number): TrackKind | undefined {
  if (code < 3) return 'rot';
  if (code < 6) return 'pos';
  if (code < 9) return 'scalar';
  if (code >= 15 && code <= 17) return 'u8';
  if (code >= 36 && code <= 38) return 'u64';
  return undefined;
}

/** Floats per value for a track kind (u64 = two u32 words stored as numbers). */
export function trackWidth(kind: TrackKind): number {
  return kind === 'rot' ? 4 : kind === 'pos' ? 3 : kind === 'u64' ? 2 : 1;
}

export interface ClipTrack {
  /** Bone hash (CRC32 of the name) or curve id (0xFFFFFFxx). */
  bone: number;
  /** Block code byte (channel + time mode). */
  code: number;
  kind: TrackKind;
  /** Key times in ticks (120 Hz), ascending, first = 0. */
  ticks: Uint16Array;
  /** `ticks.length × trackWidth(kind)` values, already expanded through the key → value map. */
  values: Float64Array;
  /** Distinct stored values (V). */
  stored: number;
}

export interface ClipHeader {
  duration: number;
  /** +0x08: clip hash. */
  hash: number;
  /** +0x0C: second f32 (1.0 in 22,262 of 22,692 clips, 0.95 in the rest; playback rate?). */
  rate: number;
  /** +0x14: 0 = one shared time set, 1 = masked shared time sets. */
  setMode: number;
  /** +0x15: u16 words in the shared time-set region at +0x19. */
  setWords: number;
}

export interface AnimClip extends ClipHeader {
  /** Track-list hash (marker +4). */
  trackHash: number;
  tracks: ClipTrack[];
  /**
   * Offsets (for docs / tests): track list marker, end of the track entries, first block (Y11S4: its track
   * index); `y11s4` marks the Y11S4 layout (unit 123).
   */
  layout: { trackList: number; listEnd: number; blocks: number; sets: number; y11s4?: boolean };
}

interface Block {
  code: number;
  at: number;
  size: number;
  K: number;
  V: number;
  ticks?: Uint16Array;
  map?: Uint8Array;
  data: number;
  end: number;
}

function readBlock(p: Uint8Array, d: DataView, o: number): Block | undefined {
  if (o + 13 > p.length) return undefined;
  const code = p[o];
  const el = ELEM[code];
  const size = d.getUint32(o + 1, true);
  const K = d.getUint32(o + 5, true);
  const V = d.getUint32(o + 9, true);
  if (el === undefined || K === 0 || K > 0xffff || V === 0 || V > K) return undefined;
  let q = o + 13;
  const mode = code % 3;
  let ticks: Uint16Array | undefined;
  if (mode === 0) {
    if (q + K - 1 > p.length) return undefined;
    ticks = new Uint16Array(K);
    for (let i = 1; i < K; i++) ticks[i] = p[q + i - 1];
    q += K - 1;
  } else if (mode === 1) {
    if (q + 2 * (K - 1) > p.length) return undefined;
    ticks = new Uint16Array(K);
    for (let i = 1; i < K; i++) ticks[i] = d.getUint16(q + 2 * (i - 1), true);
    q += 2 * (K - 1);
  }
  let map: Uint8Array | undefined;
  if (V > 1 && V < K) {
    if (q + K > p.length) return undefined;
    map = p.subarray(q, q + K);
    q += K;
  }
  const data = q;
  q += V * el;
  if (q > p.length) return undefined;
  return { code, at: o, size, K, V, ticks, map, data, end: q };
}

export function readClipHeader(p: Uint8Array): ClipHeader | undefined {
  if (p.length < 0x19) return undefined;
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  if (d.getUint32(0, true) !== KIND_ANIM_CLIP) return undefined;
  return {
    duration: d.getFloat32(4, true),
    hash: d.getUint32(8, true),
    rate: d.getFloat32(12, true),
    setMode: p[0x14],
    setWords: d.getUint32(0x15, true),
  };
}

/** Decode a clip payload (the sub-file payload, starting with the kind magic). */
export function parseClip(p: Uint8Array): AnimClip | undefined {
  const h = readClipHeader(p);
  if (!h) return undefined;
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const setsEnd = 0x19 + 2 * h.setWords;
  if (setsEnd > p.length) return undefined;

  // track list: marker, hash, count T, 8 bytes, then T × { entry tag, bone id, 8 bytes } (Y11S3), or
  // T × { entry tag, bone id, u8 channel, 8 bytes } under the Y11S4 marker
  let tl = -1;
  let T = 0;
  let y11s4 = false;
  for (let s = setsEnd; s + 20 <= p.length; s++) {
    const m = d.getUint32(s, true);
    const v2 = m === CLIP_TRACK_LIST_Y11S4;
    if (m !== CLIP_TRACK_LIST && !v2) continue;
    const t = d.getUint32(s + 8, true);
    const stride = v2 ? 17 : 16;
    const tag = v2 ? CLIP_TRACK_ENTRY_Y11S4 : CLIP_TRACK_ENTRY;
    if (t > 0 && (s + 20 + stride * t > p.length || d.getUint32(s + 20, true) !== tag)) continue;
    tl = s;
    T = t;
    y11s4 = v2;
    break;
  }
  if (tl < 0) return undefined;
  const stride = y11s4 ? 17 : 16;
  const bones: number[] = [];
  let q = tl + 20;
  for (let i = 0; i < T; i++) {
    bones.push(d.getUint32(q + 4, true));
    q += stride;
  }
  const listEnd = q;

  // blocks: a u32 track count (= T) then T blocks that end exactly at the end of the payload. Usually
  // 35 bytes after the list; some clips carry extra data in between, so search for the chain. Y11S4:
  // u32 T twice, then T × { u32 track index, block }.
  let start = -1;
  let blocks: Block[] = [];
  for (let s = listEnd; s + 4 <= p.length; s++) {
    if (d.getUint32(s, true) !== T) continue;
    if (y11s4 && (s + 8 > p.length || d.getUint32(s + 4, true) !== T)) continue;
    const first = s + (y11s4 ? 8 : 4);
    let b = first;
    const bl: Block[] = [];
    for (let i = 0; i < T; i++) {
      if (y11s4) {
        if (b + 4 > p.length || d.getUint32(b, true) !== i) break;
        b += 4;
      }
      const blk = readBlock(p, d, b);
      if (!blk) break;
      bl.push(blk);
      b = blk.end;
    }
    if (bl.length === T && b === p.length) {
      start = first;
      blocks = bl;
      break;
    }
  }
  if (start < 0) return undefined;

  // shared time sets (+0x19): mode 0 = one set { u16 n, u16 × (n−1) ticks };
  // mode 1 = sets { mask (ceil((last shared track + 1) / 16) × 2 bytes), u16 n, u16 × (n−1) } to the end
  let lastShared = -1;
  blocks.forEach((b, i) => {
    if (b.code % 3 === 2) lastShared = i;
  });
  const sets: { mask?: Uint8Array; ticks: Uint16Array }[] = [];
  if (h.setWords > 0) {
    let o = 0x19;
    const readTicks = (at: number) => {
      const n = d.getUint16(at, true);
      const t = new Uint16Array(Math.max(1, n));
      for (let i = 1; i < n; i++) t[i] = d.getUint16(at + 2 * i, true);
      return { t, n };
    };
    if (h.setMode === 0) sets.push({ ticks: readTicks(o).t });
    else {
      const mb = Math.ceil((lastShared + 1) / 16) * 2;
      while (o < setsEnd) {
        if (o + mb + 2 > setsEnd) return undefined;
        const mask = p.subarray(o, o + mb);
        o += mb;
        const { t, n } = readTicks(o);
        if (o + 2 * n > setsEnd) return undefined;
        o += 2 * n;
        sets.push({ mask, ticks: t });
      }
      if (o !== setsEnd) return undefined;
    }
  }

  const tracks: ClipTrack[] = [];
  for (let i = 0; i < T; i++) {
    const blk = blocks[i];
    const kind = trackKindOf(blk.code) as TrackKind;
    let ticks = blk.ticks;
    if (blk.code % 3 === 2) {
      const set = h.setMode === 0 ? sets[0] : sets.find((s) => s.mask && (s.mask[i >> 3] >> (i & 7)) & 1);
      ticks = set?.ticks;
      if (!ticks && blk.K === 1) ticks = new Uint16Array(1);
    }
    if (!ticks || ticks.length !== blk.K) return undefined;
    const w = trackWidth(kind);
    const stored = new Float64Array(blk.V * w);
    for (let v = 0; v < blk.V; v++) {
      if (kind === 'u8') stored[v] = p[blk.data + v];
      else if (kind === 'u64') {
        stored[2 * v] = d.getUint32(blk.data + 8 * v, true);
        stored[2 * v + 1] = d.getUint32(blk.data + 8 * v + 4, true);
      } else for (let k = 0; k < w; k++) stored[v * w + k] = d.getFloat32(blk.data + 4 * (v * w + k), true);
    }
    const values = new Float64Array(blk.K * w);
    for (let k = 0; k < blk.K; k++) {
      const src = blk.V === 1 ? 0 : blk.map ? blk.map[k] : k;
      if (src >= blk.V) return undefined;
      for (let c = 0; c < w; c++) values[k * w + c] = stored[src * w + c];
    }
    tracks.push({ bone: bones[i], code: blk.code, kind, ticks, values, stored: blk.V });
  }
  return {
    ...h,
    trackHash: d.getUint32(tl + 4, true),
    tracks,
    layout: { trackList: tl, listEnd, blocks: start, sets: sets.length, ...(y11s4 ? { y11s4 } : {}) },
  };
}

/** Ticks where the phase marker track (curve 0xFFFFFFD0, u8) changes value, with the new value. */
export function clipPhases(c: AnimClip): { tick: number; value: number }[] {
  const t = c.tracks.find((x) => x.bone === CURVE_PHASE && x.kind === 'u8');
  if (!t) return [];
  const out: { tick: number; value: number }[] = [];
  for (let k = 0; k < t.ticks.length; k++) out.push({ tick: t.ticks[k], value: t.values[k] });
  return out;
}

/** Gameplay event track (u64 keys: event id, 0 = none). Unit 54: reloads key 54525971 when the ammo refills. */
export const CURVE_EVENTS = 0xffffffa0;

/** Unit 54: non-zero keys of a clip's event tracks (curve 0xFFFFFFA0), in tick order. */
export function clipEvents(c: AnimClip): { tick: number; id: number }[] {
  const out: { tick: number; id: number }[] = [];
  for (const t of c.tracks) {
    if (t.bone >>> 0 !== CURVE_EVENTS || t.kind !== 'u64') continue;
    for (let k = 0; k < t.ticks.length; k++) {
      const id = t.values[2 * k];
      if (id) out.push({ tick: t.ticks[k], id });
    }
  }
  return out.sort((a, b) => a.tick - b.tick || a.id - b.id);
}

/** Last key tick over all tracks. */
export function clipLastTick(c: AnimClip): number {
  let m = 0;
  for (const t of c.tracks) m = Math.max(m, t.ticks[t.ticks.length - 1] ?? 0);
  return m;
}
