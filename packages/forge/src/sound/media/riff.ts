/**
 * WEM / PLUG header parsing (sound.md §1.1, §2): just enough to index a media blob — codec kind,
 * channels, rate, sample count, total size and the `hash` chunk's first u32 (== Wwise cacheID).
 * Browser-safe (no node imports). Decoding is unit 15's job (`wemToPlayable` / `plugToPlayable`).
 */
import type { MediaKind } from '@r6/shared';

export const FOURCC_RIFF = 0x46464952; // 'RIFF'
export const FOURCC_PLUG = 0x47554c50; // 'PLUG'
const FOURCC_WAVE = 0x45564157; // 'WAVE'
const FOURCC_FMT = 0x20746d66; // 'fmt '
const FOURCC_HASH = 0x68736168; // 'hash'
const FOURCC_DATA = 0x61746164; // 'data'

/** Wwise fmt codec tags. */
export const CODEC_VORBIS = 0xffff;
export const CODEC_PCM_EXT = 0xfffe;
export const CODEC_PCM = 0x0001;

export interface WemInfo {
  kind: MediaKind;
  /** fmt codec tag (0 for PLUG). */
  codec: number;
  channels: number;
  rate: number;
  samples?: number;
  /** First 4 bytes (LE) of the `hash` chunk payload (== HIRC cacheID for streamed sources). */
  hash32?: number;
  /** Total blob size (8 + RIFF/PLUG size field). */
  size: number;
  /** Chunk ids in order (e.g. ['fmt ', 'hash', 'data']). */
  chunks: string[];
  /** PLUG data layout (see `parsePlugData`). */
  plugVariant?: PlugVariant;
}

/**
 * PLUG `data` layouts seen in the install:
 *  - `gunfire`: u32 0x207, u32 dataLen, u32 numSamples, u32 channels, u32 rate, … u32 sliceCount @+56,
 *    slices @+60, then s16le PCM (the automatic-weapon plugin 0x03200802; 116 NPC mono + 116 Player 3-ch);
 *  - `placeholder`: an embedded empty 8-bit PCM RIFF (232);
 *  - `other`: u32 0x20400, u32 ?, u32 rate, u32 Wwise channel config, … (plugin parameter data; 51).
 */
export type PlugVariant = 'gunfire' | 'placeholder' | 'other';

export const PLUG_GUNFIRE_TAG = 0x207;

export function parsePlugData(
  dv: DataView,
  body: number,
  len: number,
): { variant: PlugVariant; channels: number; rate: number; samples?: number } {
  const u32 = (o: number) =>
    body + o + 4 <= dv.byteLength && o + 4 <= len ? dv.getUint32(body + o, true) : 0;
  const tag = u32(0);
  if (tag === PLUG_GUNFIRE_TAG)
    return { variant: 'gunfire', samples: u32(8), channels: u32(12), rate: u32(16) };
  if (tag === FOURCC_RIFF) {
    // nested RIFF/WAVE/fmt (16)/data(0)
    return { variant: 'placeholder', channels: u32(22) & 0xffff, rate: u32(24), samples: 0 };
  }
  const rate = u32(8);
  return { variant: 'other', channels: u32(12) & 0xff, rate: rate >= 8000 && rate <= 192000 ? rate : 0 };
}

/** Why a blob could not be indexed (for stats). */
export type WemReject = 'magic' | 'truncated' | 'codec';

function fourcc(v: number): string {
  return String.fromCharCode(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

function isChunkId(dv: DataView, at: number): boolean {
  if (at + 4 > dv.byteLength) return false;
  for (let i = 0; i < 4; i++) {
    const c = dv.getUint8(at + i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

/** Magic of a media blob: 'riff' | 'plug' | undefined. */
export function mediaMagic(b: Uint8Array, at = 0): 'riff' | 'plug' | undefined {
  if (at + 4 > b.length) return undefined;
  const v = (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
  return v === FOURCC_RIFF ? 'riff' : v === FOURCC_PLUG ? 'plug' : undefined;
}

/**
 * Parse a RIFF WEM or PLUG header from `b` at `at`. `b` only needs to hold the header chunks (fmt,
 * hash, … up to the `data` chunk header, plus 64 bytes of PLUG data); the total size comes from the
 * RIFF size field. Returns a reject reason when the blob is not indexable.
 */
export function parseMediaHeader(b: Uint8Array, at = 0): WemInfo | WemReject {
  const magic = mediaMagic(b, at);
  if (!magic) return 'magic';
  if (at + 12 > b.length) return 'truncated';
  const dv = new DataView(b.buffer, b.byteOffset + at, b.byteLength - at);
  const size = 8 + dv.getUint32(4, true);
  const chunks: string[] = [];
  let codec = 0;
  let channels = 0;
  let rate = 0;
  let blockAlign = 0;
  let bits = 0;
  let samples: number | undefined;
  let hash32: number | undefined;
  let plugVariant: PlugVariant | undefined;
  let fmtSeen = false;
  // RIFF has the 'WAVE' form type; PLUG goes straight into its chunks.
  let p = magic === 'riff' ? 12 : 8;
  if (magic === 'riff' && dv.getUint32(8, true) !== FOURCC_WAVE) return 'magic';
  const end = Math.min(size, dv.byteLength);
  while (p + 8 <= end) {
    if (!isChunkId(dv, p)) {
      // tolerate a RIFF pad byte after an odd-sized chunk
      if (isChunkId(dv, p + 1)) p += 1;
      else break;
    }
    const id = dv.getUint32(p, true);
    const len = dv.getUint32(p + 4, true);
    const body = p + 8;
    chunks.push(fourcc(id));
    if (id === FOURCC_FMT && body + 16 <= dv.byteLength) {
      fmtSeen = true;
      codec = dv.getUint16(body, true);
      channels = dv.getUint16(body + 2, true);
      rate = dv.getUint32(body + 4, true);
      blockAlign = dv.getUint16(body + 12, true);
      bits = dv.getUint16(body + 14, true);
      // Wwise Vorbis (fmt size 0x42): vorb sample count at fmt+0x18
      if (codec === CODEC_VORBIS && len >= 0x1c && body + 0x1c <= dv.byteLength)
        samples = dv.getUint32(body + 0x18, true);
    } else if (id === FOURCC_HASH && len >= 4 && body + 4 <= dv.byteLength) {
      hash32 = dv.getUint32(body, true);
    } else if (id === FOURCC_DATA) {
      if (magic === 'plug') {
        if (body + Math.min(len, 64) > dv.byteLength) return 'truncated';
        const p = parsePlugData(dv, body, len);
        channels = p.channels;
        rate = p.rate;
        samples = p.samples;
        plugVariant = p.variant;
      } else if (codec === CODEC_PCM || codec === CODEC_PCM_EXT) {
        const frame = blockAlign || channels * ((bits || 16) >> 3);
        if (frame > 0) samples = Math.floor(len / frame);
      }
      break; // nothing indexable after the data chunk header
    }
    p = body + len;
  }
  if (magic === 'plug') {
    return { kind: 'plug', codec: 0, channels, rate, samples, hash32, size, chunks, plugVariant };
  }
  if (!fmtSeen) return 'truncated';
  let kind: MediaKind;
  if (codec === CODEC_VORBIS) kind = 'vorbis';
  else if (codec === CODEC_PCM || codec === CODEC_PCM_EXT) kind = 'pcm';
  else return 'codec';
  return { kind, codec, channels, rate, samples, hash32, size, chunks };
}
