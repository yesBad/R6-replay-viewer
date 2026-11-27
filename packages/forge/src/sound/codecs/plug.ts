/**
 * Ubisoft gunfire source plugin media (`0x03200802`, sound.md §2.3). In-memory `PLUG` resources:
 *
 *   "PLUG" u32 size | "hash" 16 | "junk" 0 | "data" u32 len |
 *   +0x00 u32 version 0x207    +0x04 u32 dataLen     +0x08 u32 numSamples  +0x0C u32 channels
 *   +0x10 u32 rate             +0x14 u32 sampleFormat (0 = s16, 2 = s24)    +0x18 u32 2
 *   +0x1C 7 × u32 (per-channel ids / −1)            +0x38 u32 sliceCount
 *   +0x3C slices[sliceCount] { u32 start, u32 end, u32 type (1 = shot, 2 = tail) }
 *   u32 envCount, env[envCount] { u32 sample, f32 dB, f32 curve }   (Player: tail fade-out)
 *   interleaved PCM (numSamples × channels)
 *
 * Placeholders (464 in the install) carry an empty 8-bit WAV in `data`; a handful of PLUGs belong to
 * another plugin (version 0x20400, float tables) — both are reported as unsupported.
 */
import type { PlugInfo, PlugSlice } from '@r6/shared';
import { view } from '../../core/bytes';

export const PLUG_VERSION = 0x207;
const HEADER_FIXED = 0x3c;

export interface PlugEnvelopePoint {
  /** Sample frame. */
  at: number;
  db: number;
  /** Interpolation shape parameter of the segment starting here (raw f32). */
  curve: number;
}

/** PlugInfo plus the raw header fields (extra fields are optional for consumers). */
export interface PlugDetails extends PlugInfo {
  version: number;
  bitsPerSample: number;
  /** Gain envelope stored with the media (not applied to the PCM). */
  envelope: PlugEnvelopePoint[];
  /** Declared numSamples (`samples` is what is actually present). */
  declaredSamples: number;
  truncated: boolean;
}

export interface ParsedPlug {
  info: PlugDetails;
  /** Interleaved little-endian PCM (whole frames only). */
  pcm: Uint8Array;
}

export type PlugParse = ParsedPlug | { error: string; placeholder?: boolean };

export function isPlug(b: Uint8Array): boolean {
  return b.length >= 8 && b[0] === 0x50 && b[1] === 0x4c && b[2] === 0x55 && b[3] === 0x47;
}

/** Locate the `data` chunk of a PLUG container (tolerant of truncation). */
function plugData(b: Uint8Array): { offset: number; size: number; declared: number } | undefined {
  const dv = view(b);
  let at = 8;
  while (at + 8 <= b.length) {
    const id = String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
    const size = dv.getUint32(at + 4, true);
    if (id === 'data') return { offset: at + 8, size: Math.min(size, b.length - at - 8), declared: size };
    if (!/^[\x20-\x7e]{4}$/.test(id)) return undefined;
    at += 8 + size;
  }
  return undefined;
}

export function parsePlug(b: Uint8Array, mediaId: number): PlugParse {
  if (!isPlug(b)) return { error: 'not a PLUG' };
  const data = plugData(b);
  if (!data) return { error: 'PLUG without data chunk' };
  const d = b.subarray(data.offset, data.offset + data.size);
  if (d.length >= 4 && d[0] === 0x52 && d[1] === 0x49 && d[2] === 0x46 && d[3] === 0x46)
    return { error: 'placeholder PLUG (embedded empty WAV)', placeholder: true };
  if (d.length < HEADER_FIXED + 4) return { error: 'PLUG header truncated' };
  const dv = view(d);
  const u32 = (o: number) => dv.getUint32(o, true);
  const version = u32(0);
  if (version !== PLUG_VERSION) return { error: `unsupported PLUG version 0x${version.toString(16)}` };
  const declaredLen = u32(4);
  const declaredSamples = u32(8);
  const channels = u32(0x0c);
  const rate = u32(0x10);
  const sampleFormat = u32(0x14);
  const sliceCount = u32(0x38);
  if (channels < 1 || channels > 8) return { error: `bad PLUG channel count ${channels}` };
  if (rate < 8000 || rate > 192000) return { error: `bad PLUG rate ${rate}` };
  if (sliceCount > 4096) return { error: `bad PLUG slice count ${sliceCount}` };
  const slicesEnd = HEADER_FIXED + sliceCount * 12;
  if (slicesEnd + 4 > d.length) return { error: 'PLUG slice table truncated' };
  const envCount = u32(slicesEnd);
  if (envCount > 4096 || slicesEnd + 4 + envCount * 12 > d.length)
    return { error: 'PLUG envelope truncated' };
  const headerLen = slicesEnd + 4 + envCount * 12;
  // Bytes per sample: from the format code, cross-checked against the declared data length.
  let bps = sampleFormat === 2 ? 3 : sampleFormat === 0 ? 2 : 0;
  const frameBytesDeclared = declaredSamples * channels;
  if (frameBytesDeclared > 0) {
    const derived = (declaredLen - headerLen) / frameBytesDeclared;
    if (derived === 2 || derived === 3) bps = derived;
  }
  if (!bps) return { error: `unsupported PLUG sample format ${sampleFormat}` };
  const blockAlign = bps * channels;
  const availFrames = Math.floor(Math.max(0, d.length - headerLen) / blockAlign);
  const samples = Math.min(declaredSamples, availFrames);
  if (samples <= 0) return { error: 'PLUG has no PCM' };
  const slices: PlugSlice[] = [];
  for (let i = 0; i < sliceCount; i++) {
    const o = HEADER_FIXED + i * 12;
    const start = u32(o);
    const end = Math.min(u32(o + 4), samples);
    if (start >= end) continue;
    slices.push({ start, end, kind: u32(o + 8) === 2 ? 'tail' : 'shot' });
  }
  const envelope: PlugEnvelopePoint[] = [];
  for (let i = 0; i < envCount; i++) {
    const o = slicesEnd + 4 + i * 12;
    envelope.push({ at: u32(o), db: dv.getFloat32(o + 4, true), curve: dv.getFloat32(o + 8, true) });
  }
  return {
    info: {
      mediaId,
      channels,
      rate,
      samples,
      slices,
      version,
      bitsPerSample: bps * 8,
      envelope,
      declaredSamples,
      truncated: samples < declaredSamples || data.declared > data.size,
    },
    pcm: d.subarray(headerLen, headerLen + samples * blockAlign),
  };
}
