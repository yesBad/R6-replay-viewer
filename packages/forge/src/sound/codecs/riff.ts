/**
 * Tolerant RIFF/WEM reader (sound.md §1.1, §2). Wwise media are little-endian RIFF/WAVE with chunks
 * `fmt `, `hash`, optional `smpl`/`cue `/`LIST`/`akd `/`junk`, then `data`. Real files can be cut
 * short (declared sizes larger than the bytes we have), so every size is clamped to what is present
 * and `truncated` records it. Browser-safe (no Node APIs).
 */
import { view } from '../../core/bytes';

export const WAVE_FORMAT_PCM = 0x0001;
export const WAVE_FORMAT_IEEE_FLOAT = 0x0003;
export const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
export const WAVE_FORMAT_WWISE_VORBIS = 0xffff;

export interface RiffChunk {
  id: string;
  /** Offset of the chunk payload (after the 8-byte chunk header). */
  offset: number;
  /** Declared payload size. */
  size: number;
  /** Payload bytes actually present (≤ size). */
  avail: number;
}

export interface WemFmt {
  /** Raw format tag (0xFFFF Wwise Vorbis, 0xFFFE Wwise PCM, 1 PCM, 3 float). */
  tag: number;
  channels: number;
  rate: number;
  avgBytesPerSec: number;
  blockAlign: number;
  bitsPerSample: number;
  /** Declared size of the `fmt ` payload (0x42 for Wwise Vorbis, 0x18 for Wwise PCM, 0x10 for PCM). */
  size: number;
  /** cbSize (extra bytes after the 18-byte WAVEFORMATEX). */
  extraSize: number;
  /** Wwise channel config (`u32` at fmt+0x14): bits 0–7 channels, 8–11 type, 12–31 speaker mask. */
  channelConfig?: number;
  /** Standard WAVE_FORMAT_EXTENSIBLE only (cbSize ≥ 22): dwChannelMask and SubFormat tag. */
  channelMask?: number;
  subFormat?: number;
}

/** Wwise `vorb` header (inside `fmt ` for the 0x42 variant, else a separate `vorb` chunk). */
export interface WemVorb {
  /** Offset of the vorb block in the file. */
  offset: number;
  /** Declared vorb size; -1 when embedded in a 0x42 `fmt ` (equivalent to 0x2A). */
  size: number;
  sampleCount: number;
  /** vorb+0x04 (0x2A layout only): ww2ogg's "mod signal" heuristic. */
  modSignal?: number;
  /** Setup / first audio packet offsets relative to the `data` payload. */
  setupOffset: number;
  audioOffset: number;
  uid?: number;
  blocksize0Pow?: number;
  blocksize1Pow?: number;
  /** Bytes of the per-packet header: 2 (0x42/0x2A), 6 (0x32/0x34) or 8 (0x28/0x2C, header triad). */
  packetHeaderSize: 2 | 6 | 8;
}

export interface WemInfo {
  chunks: RiffChunk[];
  /** Declared RIFF size + 8. */
  riffSize: number;
  fmt?: WemFmt;
  vorb?: WemVorb;
  /** `data` payload, clamped to the bytes present. */
  data?: { offset: number; size: number; declared: number };
  /** First 4 bytes (LE) of the `hash` chunk (== Wwise cacheID for streamed sources). */
  hash32?: number;
  /** Loop from the `smpl` chunk: sample frames, end exclusive. */
  loop?: { start: number; end: number };
  /** Some declared size reaches past the end of the bytes we have. */
  truncated: boolean;
}

const ascii = (b: Uint8Array, at: number, n = 4) => String.fromCharCode(...b.subarray(at, at + n));

function isFourCC(b: Uint8Array, at: number): boolean {
  if (at + 4 > b.length) return false;
  for (let i = 0; i < 4; i++) {
    const c = b[at + i];
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

export function isRiffWave(b: Uint8Array): boolean {
  return b.length >= 12 && ascii(b, 0) === 'RIFF' && ascii(b, 8) === 'WAVE';
}

/** Parse a RIFF/WAVE (WEM) header. Returns undefined when `b` is not RIFF/WAVE. */
export function parseWem(b: Uint8Array): WemInfo | undefined {
  if (!isRiffWave(b)) return undefined;
  const dv = view(b);
  const riffSize = dv.getUint32(4, true) + 8;
  let truncated = riffSize > b.length;
  const end = Math.min(riffSize, b.length);
  const chunks: RiffChunk[] = [];
  let at = 12;
  while (at + 8 <= end && chunks.length < 64) {
    if (!isFourCC(b, at)) break;
    const id = ascii(b, at);
    const size = dv.getUint32(at + 4, true);
    const offset = at + 8;
    const avail = Math.max(0, Math.min(size, b.length - offset));
    if (avail < size) truncated = true;
    chunks.push({ id, offset, size, avail });
    if (id === 'data') break;
    let next = offset + size;
    // RIFF pads odd chunks to even sizes; Wwise does not. Accept either.
    if (size & 1 && !isFourCC(b, next) && isFourCC(b, next + 1)) next++;
    at = next;
  }
  const info: WemInfo = { chunks, riffSize, truncated };
  const find = (id: string) => chunks.find((c) => c.id === id);

  const fmt = find('fmt ');
  if (fmt && fmt.avail >= 16) {
    const o = fmt.offset;
    info.fmt = {
      tag: dv.getUint16(o, true),
      channels: dv.getUint16(o + 2, true),
      rate: dv.getUint32(o + 4, true),
      avgBytesPerSec: dv.getUint32(o + 8, true),
      blockAlign: dv.getUint16(o + 12, true),
      bitsPerSample: dv.getUint16(o + 14, true),
      size: fmt.size,
      extraSize: fmt.avail >= 18 ? dv.getUint16(o + 16, true) : 0,
    };
    const f = info.fmt;
    if (f.tag === WAVE_FORMAT_EXTENSIBLE && f.extraSize >= 22 && fmt.avail >= 40) {
      // Real WAVEFORMATEXTENSIBLE: valid bits, dwChannelMask, SubFormat GUID (first u16 = format tag).
      f.channelMask = dv.getUint32(o + 0x14, true);
      f.subFormat = dv.getUint16(o + 0x18, true);
    } else if (fmt.avail >= 0x18 && f.extraSize >= 6) {
      // Wwise: u16 at +0x12, then the AkChannelConfig u32 (0xFFFF Vorbis has extraSize 0x30, PCM 6).
      f.channelConfig = dv.getUint32(o + 0x14, true);
    }
  }

  const hash = find('hash');
  if (hash && hash.avail >= 4) info.hash32 = dv.getUint32(hash.offset, true);

  const data = find('data');
  if (data) info.data = { offset: data.offset, size: data.avail, declared: data.size };

  const smpl = find('smpl');
  if (smpl && smpl.avail >= 0x24 && info.fmt) {
    const loops = dv.getUint32(smpl.offset + 0x1c, true);
    if (loops >= 1 && smpl.avail >= 0x24 + 24) {
      const start = dv.getUint32(smpl.offset + 0x24 + 8, true);
      const endIncl = dv.getUint32(smpl.offset + 0x24 + 12, true);
      info.loop = { start, end: endIncl + 1 };
    }
  }

  if (info.fmt?.tag === WAVE_FORMAT_WWISE_VORBIS) info.vorb = parseVorb(b, info, find('vorb'));
  // A `smpl` loop end of 0 means "to the end" (ww2ogg).
  if (info.loop && info.vorb && info.loop.end <= 1) info.loop.end = info.vorb.sampleCount;
  return info;
}

function parseVorb(b: Uint8Array, info: WemInfo, chunk: RiffChunk | undefined): WemVorb | undefined {
  const fmt = info.fmt;
  const fmtChunk = info.chunks.find((c) => c.id === 'fmt ');
  if (!fmt || !fmtChunk) return undefined;
  const dv = view(b);
  let offset: number;
  let size: number;
  if (chunk) {
    offset = chunk.offset;
    size = chunk.size;
    // Every layout below reads within its declared size; require the whole chunk.
    if (chunk.avail < size || size < 0x20) return undefined;
  } else if (fmt.size === 0x42 && fmtChunk.avail >= 0x42) {
    offset = fmtChunk.offset + 0x18;
    size = -1;
  } else return undefined;
  const u32 = (rel: number) => dv.getUint32(offset + rel, true);
  const sampleCount = u32(0);
  switch (size) {
    case -1:
    case 0x2a:
      return {
        offset,
        size,
        sampleCount,
        modSignal: u32(4),
        setupOffset: u32(0x10),
        audioOffset: u32(0x14),
        uid: u32(0x24),
        blocksize0Pow: b[offset + 0x28],
        blocksize1Pow: b[offset + 0x29],
        packetHeaderSize: 2,
      };
    case 0x32:
    case 0x34:
      return {
        offset,
        size,
        sampleCount,
        setupOffset: u32(0x18),
        audioOffset: u32(0x1c),
        uid: u32(0x2c),
        blocksize0Pow: b[offset + 0x30],
        blocksize1Pow: b[offset + 0x31],
        packetHeaderSize: 6,
      };
    case 0x28:
    case 0x2c:
      return {
        offset,
        size,
        sampleCount,
        setupOffset: u32(0x18),
        audioOffset: u32(0x1c),
        packetHeaderSize: 8,
      };
    default:
      return undefined;
  }
}

/** Speaker mask from a Wwise channel config (type 1 = standard), else a default for the count. */
export function channelMaskOf(channels: number, channelConfig?: number): number {
  if (channelConfig !== undefined && ((channelConfig >>> 8) & 0xf) === 1) {
    const mask = channelConfig >>> 12;
    if (popcount(mask) === channels) return mask;
  }
  return DEFAULT_MASKS[channels] ?? 0;
}

/** Default WAVE speaker masks (FL FR FC LFE BL BR FLC FRC BC SL SR …). */
const DEFAULT_MASKS: Record<number, number> = {
  1: 0x4,
  2: 0x3,
  3: 0x7,
  4: 0x603,
  5: 0x607,
  6: 0x60f,
  7: 0x70f,
  8: 0x63f,
};

function popcount(v: number): number {
  let n = 0;
  for (let x = v >>> 0; x; x &= x - 1) n++;
  return n;
}
