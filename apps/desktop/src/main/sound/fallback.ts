/**
 * Minimal PCM fallbacks for the r6snd:// handler, used only when unit 15's `wemToPlayable` /
 * `plugToPlayable` return undefined (or throw) for PCM sources: Wwise PCM WEM (fmt 0xFFFE without a
 * SubFormat GUID, s16le) and gunfire PLUG (sound.md §2.2–2.3) → a canonical 16-bit WAV that Chromium's
 * decodeAudioData accepts. Vorbis is never handled here.
 */
import type { PlugInfo, PlugSlice } from '@r6/shared';

const RIFF = 0x46464952;
const PLUG = 0x47554c50;
const FMT = 0x20746d66;
const DATA = 0x61746164;
const PLUG_GUNFIRE = 0x207;
/** KSDATAFORMAT_SUBTYPE_PCM {00000001-0000-0010-8000-00AA00389B71}. */
const PCM_GUID = [
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
];

export interface WavResult {
  bytes: Uint8Array;
  channels: number;
  rate: number;
  samples: number;
}

/** 16-bit PCM WAV around interleaved s16le `pcm` (EXTENSIBLE for > 2 channels). */
export function wavFromS16(
  pcm: Uint8Array,
  channels: number,
  rate: number,
  channelMask?: number,
): Uint8Array {
  const ext = channels > 2;
  const fmtLen = ext ? 40 : 16;
  const head = 12 + 8 + fmtLen + 8;
  const out = new Uint8Array(head + pcm.length + (pcm.length & 1));
  const dv = new DataView(out.buffer);
  const tag = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
  };
  tag(0, 'RIFF');
  dv.setUint32(4, out.length - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  dv.setUint32(16, fmtLen, true);
  dv.setUint16(20, ext ? 0xfffe : 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * channels * 2, true);
  dv.setUint16(32, channels * 2, true);
  dv.setUint16(34, 16, true);
  if (ext) {
    dv.setUint16(36, 22, true);
    dv.setUint16(38, 16, true);
    dv.setUint32(40, (channelMask ?? 2 ** channels - 1) >>> 0, true);
    out.set(PCM_GUID, 44);
  }
  tag(head - 8, 'data');
  dv.setUint32(head - 4, pcm.length, true);
  out.set(pcm, head);
  return out;
}

interface Chunk {
  id: number;
  body: number;
  len: number;
}

function isChunkId(b: Uint8Array, at: number): boolean {
  if (at + 4 > b.length) return false;
  for (let i = 0; i < 4; i++) if (b[at + i] < 0x20 || b[at + i] > 0x7e) return false;
  return true;
}

function chunks(b: Uint8Array, start: number): Chunk[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: Chunk[] = [];
  let p = start;
  while (p + 8 <= b.length) {
    // tolerate a RIFF pad byte after an odd-sized chunk (same rule as the indexer's riff.ts)
    if (!isChunkId(b, p) && isChunkId(b, p + 1)) p += 1;
    if (p + 8 > b.length) break;
    const id = dv.getUint32(p, true);
    const len = dv.getUint32(p + 4, true);
    out.push({ id, body: p + 8, len });
    if (id === DATA) break;
    p += 8 + len;
  }
  return out;
}

/** Wwise channel config (u32 at fmt+0x14 of the 0xFFFE header) → WAVE channel mask. */
function maskFromConfig(cfg: number, channels: number): number | undefined {
  if ((cfg & 0xff) !== channels) return undefined;
  const mask = cfg >>> 12;
  return mask ? mask : undefined;
}

/** Wwise PCM WEM → WAV, or undefined when it is not 16-bit PCM. */
export function pcmWemToWav(wem: Uint8Array): WavResult | undefined {
  if (wem.length < 12) return undefined;
  const dv = new DataView(wem.buffer, wem.byteOffset, wem.byteLength);
  if (dv.getUint32(0, true) !== RIFF) return undefined;
  const cs = chunks(wem, 12);
  const fmt = cs.find((c) => c.id === FMT);
  const data = cs.find((c) => c.id === DATA);
  if (!fmt || !data || fmt.len < 16) return undefined;
  const codec = dv.getUint16(fmt.body, true);
  const channels = dv.getUint16(fmt.body + 2, true);
  const rate = dv.getUint32(fmt.body + 4, true);
  const bits = dv.getUint16(fmt.body + 14, true);
  if ((codec !== 1 && codec !== 0xfffe) || bits !== 16 || channels < 1 || channels > 8 || !rate)
    return undefined;
  const frame = channels * 2;
  const len = Math.min(data.len, wem.length - data.body);
  const usable = len - (len % frame);
  if (usable <= 0) return undefined;
  const cfg = fmt.len >= 24 ? dv.getUint32(fmt.body + 20, true) : 0;
  const bytes = wavFromS16(
    wem.subarray(data.body, data.body + usable),
    channels,
    rate,
    maskFromConfig(cfg, channels),
  );
  return { bytes, channels, rate, samples: usable / frame };
}

/** Gunfire PLUG → WAV + slice table, or undefined for placeholder / non-PCM PLUG variants. */
export function plugToWav(plug: Uint8Array, mediaId: number): { wav: WavResult; info: PlugInfo } | undefined {
  if (plug.length < 16) return undefined;
  const dv = new DataView(plug.buffer, plug.byteOffset, plug.byteLength);
  if (dv.getUint32(0, true) !== PLUG) return undefined;
  const data = chunks(plug, 8).find((c) => c.id === DATA);
  if (!data || data.len < 64 || data.body + data.len > plug.length) return undefined;
  const u32 = (o: number) => dv.getUint32(data.body + o, true);
  if (u32(0) !== PLUG_GUNFIRE) return undefined;
  const samples = u32(8);
  const channels = u32(12);
  const rate = u32(16);
  const pcmBytes = samples * channels * 2;
  if (!samples || channels < 1 || channels > 8 || !rate || pcmBytes > data.len) return undefined;
  const sliceCount = u32(56);
  const slices: PlugSlice[] = [];
  for (let i = 0; i < sliceCount && 60 + i * 12 + 12 <= data.len - pcmBytes; i++) {
    const start = u32(60 + i * 12);
    const end = u32(64 + i * 12);
    const type = u32(68 + i * 12);
    if (end > start && end <= samples) slices.push({ start, end, kind: type === 2 ? 'tail' : 'shot' });
  }
  const pcmAt = data.body + data.len - pcmBytes;
  const bytes = wavFromS16(plug.subarray(pcmAt, pcmAt + pcmBytes), channels, rate);
  return {
    wav: { bytes, channels, rate, samples },
    info: { mediaId, channels, rate, samples, slices },
  };
}
