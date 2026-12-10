/**
 * Audio engine timing constants and the playback-speed policy (unit 29).
 *
 * Speed policy (documented in docs/units/29-audio-engine.md):
 *   speed < 0.25, > 4, reverse or NaN → silent (no new cues, loops stop)
 *   0.25 … 4                          → cues play; every source's playbackRate = clamp(speed, 0.8, 1.25)
 *                                       (slow motion slightly lower, fast-forward slightly tighter; never
 *                                       chipmunk). Timeline → audio time mapping is always exact.
 *   speed > 1.5                       → low-priority cues (priority < 30: footsteps, hover clicks) skipped
 *   speed > 2                         → key cues only (kills, downs, explosions, round, defuser) plus
 *                                       anything with priority ≥ 85
 *   loopStop cues are never skipped (they end loops).
 */
import type { SoundCueKind } from '@r6/shared';

/** Wall seconds of audio scheduled ahead of the playback clock. */
export const LOOKAHEAD_S = 0.2;
/** Scheduler timer period (in addition to every rendered frame). */
export const TICK_MS = 25;
/** A cue whose start is more than this many wall seconds in the past is dropped (no stale bursts). */
export const STALE_S = 0.05;
/** Timeline seconds of upcoming cues whose buffers are prefetched. */
export const PREFETCH_AHEAD_S = 8;
/** Max prefetch requests issued per scheduler pump. */
export const PREFETCH_PER_PUMP = 12;
/**
 * Two seeks closer than this are a scrub. Only a fallback for keyboard seeks: a timeline drag is told by
 * the playback store's `scrubbing` flag (unit 95).
 */
export const SCRUB_GAP_MS = 350;
/** Silence held after the last scrub seek (keyboard fallback). */
export const SCRUB_RELEASE_MS = 300;
/**
 * Warm window (unit 95): timeline seconds after the playhead whose cues are decoded while playback is
 * paused (under the loading overlay, during a drag, after a pause), plus the loops sounding at it.
 */
export const WARM_AHEAD_S = 3;
/** At most this many media per warm window (nearest first; loops at the playhead come first). */
export const WARM_MAX_MEDIA = 48;
/** A paused playhead must rest this long before its window is decoded (no work per drag step). */
export const WARM_REST_MS = 120;
/** The head of the window (s after the playhead) that must be decoded before cues resume after a seek. */
export const HOLD_HEAD_S = 0.35;
/** Never hold cues longer than this after a seek / scrub release waiting for the head to decode. */
export const RESYNC_CAP_MS = 250;
/** The loading screen waits at most this long for the warm window (then continues; decoding goes on). */
export const WARM_CAP_MS = 6000;
/** The loading screen waits at most this long for the sound map itself (a sound bank build never gates). */
export const SOUND_MAP_WAIT_MS = 4000;
/** Pause → suspend the AudioContext after this idle time (power saving). */
export const SUSPEND_AFTER_MS = 2000;
/** Time jump (timeline s) between pumps that is treated as a seek even without a seek event. */
export const DISCONTINUITY_S = 0.3;
/** Fade times (s). */
export const FADE_STEAL_S = 0.02;
export const FADE_SEEK_S = 0.012;
export const FADE_PAUSE_S = 0.03;
export const FADE_LOOP_STOP_S = 0.05;
/**
 * Unit 131 (`soundRtpc`): a loop fades in over this (a loop restored mid-file no longer starts on a click) and
 * fades out over `FADE_LOOP_END_S` at its loopStop (the game's motor winds down rather than cutting).
 */
export const FADE_LOOP_START_S = 0.1;
export const FADE_LOOP_END_S = 0.15;
/** Minimum lead before a source start (s). */
export const MIN_LEAD_S = 0.004;

export const RATE_MIN = 0.8;
export const RATE_MAX = 1.25;

export interface SpeedPolicy {
  silent: boolean;
  /** playbackRate applied to every source. */
  rate: number;
  /** Cues below this priority are skipped (key cues excepted at > 2×). */
  minPriority: number;
  keyOnly: boolean;
}

const KEY_KINDS: ReadonlySet<SoundCueKind> = new Set<SoundCueKind>([
  'kill',
  'headshot',
  'dbno',
  'explosion',
  'round',
  'defuser',
]);

export function speedPolicy(speed: number): SpeedPolicy {
  if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
    return { silent: true, rate: 1, minPriority: Number.POSITIVE_INFINITY, keyOnly: true };
  }
  const rate = Math.min(RATE_MAX, Math.max(RATE_MIN, speed));
  if (speed > 2) return { silent: false, rate, minPriority: 85, keyOnly: true };
  if (speed > 1.5) return { silent: false, rate, minPriority: 30, keyOnly: false };
  return { silent: false, rate, minPriority: 0, keyOnly: false };
}

/** Whether a cue of `kind` / `priority` plays under `policy`. */
export function cueAllowed(policy: SpeedPolicy, kind: SoundCueKind, priority: number): boolean {
  if (kind === 'loopStop') return true;
  if (policy.silent) return false;
  if (policy.keyOnly) return KEY_KINDS.has(kind) || priority >= policy.minPriority;
  return priority >= policy.minPriority;
}

/**
 * Decoded-buffer budget of the renderer cache (unit 95) from `navigator.deviceMemory` (GB, Chromium
 * reports 0.25 … 8): 192 MB at ≥ 8 GB, 96 MB at 4 GB, 48 MB below. Unknown → the 192 MB default.
 */
export function decodedBudgetBytes(deviceMemoryGb: number | undefined): number {
  const MB = 1024 * 1024;
  if (deviceMemoryGb === undefined || !Number.isFinite(deviceMemoryGb) || deviceMemoryGb <= 0)
    return 192 * MB;
  if (deviceMemoryGb >= 8) return 192 * MB;
  if (deviceMemoryGb >= 4) return 96 * MB;
  return 48 * MB;
}
