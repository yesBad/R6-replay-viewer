/**
 * r6snd:// URLs (served by main, unit 14): Wwise Vorbis → `.ogg`, PCM and PLUG PCM → `.wav`,
 * PLUG slice tables → `plug/<id>.json`.
 */
import type { MediaKind } from '@r6/shared';

export function mediaUrl(id: number, kind: MediaKind): string {
  return kind === 'vorbis' ? `r6snd://media/${id}.ogg` : `r6snd://media/${id}.wav`;
}

export function plugUrl(id: number): string {
  return `r6snd://plug/${id}.json`;
}
