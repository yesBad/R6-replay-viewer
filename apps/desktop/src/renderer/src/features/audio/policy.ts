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
/** Two seeks closer than this are a scrub. */
export const SCRUB_GAP_MS = 350;
/** Silence held after the last scrub seek. */
export const SCRUB_RELEASE_MS = 300;
/** Pause → suspend the AudioContext after this idle time (power saving). */
export const SUSPEND_AFTER_MS = 2000;
/** Time jump (timeline s) between pumps that is treated as a seek even without a seek event. */
export const DISCONTINUITY_S = 0.3;
/** Fade times (s). */
export const FADE_STEAL_S = 0.02;
export const FADE_SEEK_S = 0.012;
export const FADE_PAUSE_S = 0.03;
export const FADE_LOOP_STOP_S = 0.05;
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
