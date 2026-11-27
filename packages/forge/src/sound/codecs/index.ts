/**
 * Audio codecs (sound.md): Wwise Vorbis WEM (fmt 0x42 variant, aoTuV codebooks) → Ogg Vorbis
 * (ww2ogg-ts, BSD-3, or our own port), PCM 0xFFFE → WAV, PLUG (0x03200802) → PCM WAV + slice table.
 * Output must decode with Chromium `decodeAudioData`. OWNER: unit 15.
 * SCAFFOLD STUB.
 */
import type { PlugInfo } from '@r6/shared';

export interface PlayableAudio {
  mime: 'audio/ogg' | 'audio/wav';
  bytes: Uint8Array;
  channels: number;
  rate: number;
  samples?: number;
}

/** WEM (RIFF) → playable audio, or undefined if the codec is unsupported. */
export async function wemToPlayable(_wem: Uint8Array): Promise<PlayableAudio | undefined> {
  return undefined;
}

/** PLUG payload → WAV + slices. */
export async function plugToPlayable(
  _plug: Uint8Array,
  _mediaId: number,
): Promise<{ audio: PlayableAudio; info: PlugInfo } | undefined> {
  return undefined;
}
