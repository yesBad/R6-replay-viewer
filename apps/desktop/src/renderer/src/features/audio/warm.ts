/**
 * Audio warm signal (unit 95) between the audio system and the loading screen, both ways:
 *   audio → loading   `getAudioWarm()`: is the window at the start time decoded? (the sound stage)
 *   loading → audio   `setAudioHold(on)`: the overlay holds playback for an attached round, so the
 *                     AudioContext stays running (no idle suspend) and the reveal starts in sync.
 * Plain module state: the loading session polls it (100 ms) and the audio system reads the hold per pump.
 */

export type AudioWarmState =
  /** waiting for the sound map (assets:getSoundMap) */
  | 'map'
  /** decoding the cues of the first seconds at the start time */
  | 'warming'
  /** the window is decoded (or the wait was capped) */
  | 'done'
  /** no sound for this round: no WebAudio, no sound map, no cues, or the map came too late */
  | 'off';

export interface AudioWarmSignal {
  state: AudioWarmState;
  /** The loading screen waits for this (false: background only, e.g. the sound map came late). */
  gate: boolean;
  /** The round the audio system runs (the session compares it with its own). */
  round: unknown;
  /** Playback time of the window (s). */
  t: number;
  /** Media decoded / to decode (slice tables included). */
  done: number;
  total: number;
  /** Time spent warming (ms) once done. */
  ms?: number;
  note?: string;
}

const OFF: AudioWarmSignal = { state: 'off', gate: false, round: null, t: 0, done: 0, total: 0 };

let signal: AudioWarmSignal = OFF;
let hold = false;

export function getAudioWarm(): AudioWarmSignal {
  return signal;
}

export function setAudioWarm(s: AudioWarmSignal): void {
  signal = s;
}

export function resetAudioWarm(): void {
  signal = OFF;
}

/** The loading overlay holds playback for the attached round (set by the loading session). */
export function setAudioHold(on: boolean): void {
  hold = on;
}

export function audioHold(): boolean {
  return hold;
}
