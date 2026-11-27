/**
 * Minimal WAV writer for PCM that Chromium's `decodeAudioData` accepts. Mono/stereo use plain
 * WAVE_FORMAT_PCM; more channels use WAVE_FORMAT_EXTENSIBLE with the speaker mask so the decoder keeps
 * the channel layout (sound.md §2.2: Wwise's 0xFFFE has no SubFormat GUID, so we always rewrite).
 */
import { WAVE_FORMAT_EXTENSIBLE, WAVE_FORMAT_IEEE_FLOAT, WAVE_FORMAT_PCM } from './riff';

/** KSDATAFORMAT_SUBTYPE_PCM / _IEEE_FLOAT tail (after the first u16 = format tag). */
const GUID_TAIL = [0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71];

export interface WavSpec {
  channels: number;
  rate: number;
  /** 8 (unsigned), 16, 24, 32 (int) or 32 float. */
  bitsPerSample: number;
  float?: boolean;
  /** WAVE speaker mask (used when channels > 2). */
  channelMask?: number;
}

/**
 * Wrap interleaved PCM bytes in a WAV container. Trailing bytes that do not form a whole frame are
 * dropped (odd sizes). Returns the file bytes and the frame count.
 */
export function encodeWavBytes(pcm: Uint8Array, spec: WavSpec): { bytes: Uint8Array; frames: number } {
  const bytesPerSample = Math.ceil(spec.bitsPerSample / 8);
  const blockAlign = bytesPerSample * spec.channels;
  const frames = blockAlign > 0 ? Math.floor(pcm.length / blockAlign) : 0;
  const dataBytes = frames * blockAlign;
  const extensible = spec.channels > 2;
  const fmtSize = extensible ? 40 : 16;
  const headerSize = 12 + 8 + fmtSize + 8;
  const pad = dataBytes & 1;
  const out = new Uint8Array(headerSize + dataBytes + pad);
  const dv = new DataView(out.buffer);
  const w = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i);
  };
  w(0, 'RIFF');
  dv.setUint32(4, out.length - 8, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, fmtSize, true);
  const tag = spec.float ? WAVE_FORMAT_IEEE_FLOAT : WAVE_FORMAT_PCM;
  dv.setUint16(20, extensible ? WAVE_FORMAT_EXTENSIBLE : tag, true);
  dv.setUint16(22, spec.channels, true);
  dv.setUint32(24, spec.rate, true);
  dv.setUint32(28, spec.rate * blockAlign, true);
  dv.setUint16(32, blockAlign, true);
  dv.setUint16(34, bytesPerSample * 8, true);
  let o = 36;
  if (extensible) {
    dv.setUint16(36, 22, true); // cbSize
    dv.setUint16(38, spec.bitsPerSample, true); // valid bits
    dv.setUint32(40, spec.channelMask ?? 0, true);
    dv.setUint16(44, tag, true);
    out.set(GUID_TAIL, 46);
    o = 60;
  }
  w(o, 'data');
  dv.setUint32(o + 4, dataBytes, true);
  out.set(pcm.subarray(0, dataBytes), o + 8);
  return { bytes: out, frames };
}

/** Read the header of a PCM WAV produced by {@link encodeWavBytes} (tests / CLI checks). */
export function readWavHeader(
  b: Uint8Array,
):
  | { tag: number; channels: number; rate: number; bits: number; dataOffset: number; frames: number }
  | undefined {
  if (b.length < 44) return undefined;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0, false) !== 0x52494646 || dv.getUint32(8, false) !== 0x57415645) return undefined;
  let at = 12;
  let fmt: { tag: number; channels: number; rate: number; bits: number; blockAlign: number } | undefined;
  while (at + 8 <= b.length) {
    const id = String.fromCharCode(...b.subarray(at, at + 4));
    const size = dv.getUint32(at + 4, true);
    if (id === 'fmt ') {
      fmt = {
        tag: dv.getUint16(at + 8, true),
        channels: dv.getUint16(at + 10, true),
        rate: dv.getUint32(at + 12, true),
        blockAlign: dv.getUint16(at + 20, true),
        bits: dv.getUint16(at + 22, true),
      };
    } else if (id === 'data' && fmt) {
      const avail = Math.min(size, b.length - at - 8);
      return {
        tag: fmt.tag,
        channels: fmt.channels,
        rate: fmt.rate,
        bits: fmt.bits,
        dataOffset: at + 8,
        frames: fmt.blockAlign ? Math.floor(avail / fmt.blockAlign) : 0,
      };
    }
    at += 8 + size + (size & 1);
  }
  return undefined;
}
