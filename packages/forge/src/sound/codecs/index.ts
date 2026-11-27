/**
 * Audio codecs (sound.md §2): Wwise Vorbis WEM (fmt 0x42 variant, aoTuV codebooks) → Ogg Vorbis via
 * ww2ogg-ts (BSD-3) + our sanitising/end-trim pass, Wwise PCM 0xFFFE (and plain PCM) → WAV, gunfire
 * PLUG (plugin 0x03200802) → PCM WAV + slice table. Every output decodes with Chromium's
 * `decodeAudioData`; lengths are sample-accurate. Never throws: unsupported/corrupt input → undefined
 * (use {@link convertWem} / {@link convertPlug} for the reason). Browser-safe apart from ww2ogg-ts's
 * use of `Buffer` (Node / Electron main). OWNER: unit 15.
 */
import { view } from '../../core/bytes';
import { isPlug, type PlugDetails, parsePlug } from './plug';
import {
  channelMaskOf,
  parseWem,
  WAVE_FORMAT_EXTENSIBLE,
  WAVE_FORMAT_IEEE_FLOAT,
  WAVE_FORMAT_PCM,
  WAVE_FORMAT_WWISE_VORBIS,
  type WemInfo,
} from './riff';
import { vorbisDecodedChannelMap, wwiseVorbisToOgg } from './vorbis';
import { encodeWavBytes } from './wav';

export type { PlugDetails, PlugEnvelopePoint } from './plug';
export { parsePlug } from './plug';
export type { WemInfo } from './riff';
export { parseWem } from './riff';

export interface PlayableAudio {
  mime: 'audio/ogg' | 'audio/wav';
  bytes: Uint8Array;
  channels: number;
  rate: number;
  /** Exact frame count the bytes decode to. */
  samples?: number;
  /** Source codec. */
  codec?: 'vorbis' | 'pcm' | 'plug';
  /** WAVE speaker mask of the source (Wwise channel config). */
  channelMask?: number;
  /**
   * For multichannel Ogg: decoded AudioBuffer channel index of each WAVE-order source channel
   * (`buffer.getChannelData(channelMap[k])` = speaker k of `channelMask`). Absent = identity.
   */
  channelMap?: number[];
  /** Loop region from the WEM `smpl` chunk (sample frames, end exclusive). */
  loop?: { start: number; end: number };
  /** The source was cut short; `samples` is what could be recovered. */
  truncated?: boolean;
}

export interface WemConversion {
  audio?: PlayableAudio;
  /** Why `audio` is missing. */
  error?: string;
  info?: WemInfo;
}

/** Resource kind / payload class of in-memory Wwise media (sound.md §1.2). */
export const IN_MEMORY_MEDIA_CLASS = 0x427411a3;

/**
 * Split an in-memory media resource payload (`u32 class 0x427411A3, u32 mediaId, u32 0, u32 len,
 * blob[len]`, i.e. `Resource.payload` of a class-0x427411A3 sub-file) into media id + RIFF/PLUG blob.
 */
export function parseMediaPayload(b: Uint8Array): { mediaId: number; blob: Uint8Array } | undefined {
  if (b.length < 16) return undefined;
  const dv = view(b);
  if (dv.getUint32(0, true) !== IN_MEMORY_MEDIA_CLASS) return undefined;
  return { mediaId: dv.getUint32(4, true), blob: b.subarray(16, 16 + dv.getUint32(12, true)) };
}

/** Accept the in-memory media payload wrapper as well as the bare RIFF/PLUG blob. */
export function unwrapMediaPayload(b: Uint8Array): Uint8Array {
  return parseMediaPayload(b)?.blob ?? b;
}

function pcmToPlayable(b: Uint8Array, info: WemInfo): WemConversion {
  const fmt = info.fmt;
  const data = info.data;
  if (!fmt || !data) return { error: 'missing fmt/data', info };
  const { channels, rate, bitsPerSample } = fmt;
  if (channels < 1 || channels > 32) return { error: `bad channel count ${channels}`, info };
  if (rate < 1000 || rate > 384000) return { error: `bad sample rate ${rate}`, info };
  const float =
    fmt.tag === WAVE_FORMAT_IEEE_FLOAT ||
    (fmt.tag === WAVE_FORMAT_EXTENSIBLE && fmt.subFormat === WAVE_FORMAT_IEEE_FLOAT);
  if (float ? bitsPerSample !== 32 : ![8, 16, 24, 32].includes(bitsPerSample))
    return { error: `unsupported PCM ${bitsPerSample}-bit${float ? ' float' : ''}`, info };
  const mask = fmt.channelMask ?? channelMaskOf(channels, fmt.channelConfig);
  const { bytes, frames } = encodeWavBytes(b.subarray(data.offset, data.offset + data.size), {
    channels,
    rate,
    bitsPerSample,
    float,
    channelMask: mask,
  });
  if (frames <= 0) return { error: 'empty PCM', info };
  const blockAlign = (bitsPerSample / 8) * channels;
  const audio: PlayableAudio = {
    mime: 'audio/wav',
    bytes,
    channels,
    rate,
    samples: frames,
    codec: 'pcm',
    channelMask: mask,
  };
  if (info.truncated && data.declared > frames * blockAlign) audio.truncated = true;
  const loop = loopIn(info.loop, frames);
  if (loop) audio.loop = loop;
  return { audio, info };
}

function loopIn(loop: WemInfo['loop'], frames: number): PlayableAudio['loop'] {
  if (!loop) return undefined;
  const end = loop.end <= 1 ? frames : Math.min(loop.end, frames);
  return loop.start < end ? { start: loop.start, end } : undefined;
}

function vorbisToPlayable(b: Uint8Array, info: WemInfo): WemConversion {
  const fmt = info.fmt;
  if (!fmt || !info.vorb) return { error: 'unsupported Wwise Vorbis header', info };
  let r: ReturnType<typeof wwiseVorbisToOgg>;
  try {
    r = wwiseVorbisToOgg(b, info);
  } catch (e) {
    return { error: `vorbis: ${e instanceof Error ? e.message : String(e)}`, info };
  }
  if (r.samples <= 0) return { error: 'vorbis: no samples', info };
  const audio: PlayableAudio = {
    mime: 'audio/ogg',
    bytes: r.ogg,
    channels: fmt.channels,
    rate: fmt.rate,
    samples: r.samples,
    codec: 'vorbis',
    channelMask: channelMaskOf(fmt.channels, fmt.channelConfig),
  };
  const map = vorbisDecodedChannelMap(fmt.channels);
  if (map) audio.channelMap = map;
  if (r.truncated || r.samples < info.vorb.sampleCount) audio.truncated = true;
  const loop = loopIn(info.loop, r.samples);
  if (loop) audio.loop = loop;
  return { audio, info };
}

/** WEM (RIFF) → playable audio with diagnostics. Never throws. */
export function convertWem(wem: Uint8Array): WemConversion {
  try {
    const b = unwrapMediaPayload(wem);
    if (isPlug(b)) {
      const p = convertPlug(b, 0);
      return p.error !== undefined ? { error: p.error } : { audio: p.audio };
    }
    const info = parseWem(b);
    if (!info) return { error: 'not a RIFF/WAVE file' };
    if (!info.fmt) return { error: 'missing fmt chunk', info };
    if (!info.data) return { error: 'missing data chunk', info };
    switch (info.fmt.tag) {
      case WAVE_FORMAT_WWISE_VORBIS:
        return vorbisToPlayable(b, info);
      case WAVE_FORMAT_EXTENSIBLE:
      case WAVE_FORMAT_PCM:
      case WAVE_FORMAT_IEEE_FLOAT:
        return pcmToPlayable(b, info);
      default:
        return { error: `unsupported codec 0x${info.fmt.tag.toString(16)}`, info };
    }
  } catch (e) {
    return { error: `internal: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** WEM (RIFF) → playable audio, or undefined if the codec is unsupported. */
export async function wemToPlayable(wem: Uint8Array): Promise<PlayableAudio | undefined> {
  return convertWem(wem).audio;
}

export interface PlugConversion {
  audio?: PlayableAudio;
  info?: PlugDetails;
  error?: string;
  /** An empty placeholder PLUG (no shots). */
  placeholder?: boolean;
}

/** PLUG payload → WAV + slices with diagnostics. Never throws. */
export function convertPlug(plug: Uint8Array, mediaId: number): PlugConversion {
  try {
    const p = parsePlug(unwrapMediaPayload(plug), mediaId);
    if ('error' in p) return { error: p.error, placeholder: p.placeholder };
    const { info, pcm } = p;
    const channelMask = channelMaskOf(info.channels);
    const { bytes, frames } = encodeWavBytes(pcm, {
      channels: info.channels,
      rate: info.rate,
      bitsPerSample: info.bitsPerSample,
      channelMask,
    });
    const audio: PlayableAudio = {
      mime: 'audio/wav',
      bytes,
      channels: info.channels,
      rate: info.rate,
      samples: frames,
      codec: 'plug',
      channelMask,
    };
    if (info.truncated) audio.truncated = true;
    return { audio, info };
  } catch (e) {
    return { error: `internal: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** PLUG payload → WAV + slices. */
export async function plugToPlayable(
  plug: Uint8Array,
  mediaId: number,
): Promise<{ audio: PlayableAudio; info: PlugDetails } | undefined> {
  const r = convertPlug(plug, mediaId);
  return r.audio && r.info ? { audio: r.audio, info: r.info } : undefined;
}
