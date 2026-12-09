/**
 * Timeline transport actions shared by the hotkeys and the control bar buttons (unit 100): relative
 * seeks, frame steps, event jumps. A key press seeks at once; its auto-repeat goes through the
 * coalescer (./seekCoalescer.ts), so a held key never seeks more than once per frame and no step is lost
 * (relative steps add to the queued target).
 */
import { FRAME_STEP_S, playback, playbackClock, usePlayback } from '../playback/store';
import { adjacentEventTime, buildMarkers, markerJumpTime, type TimelineMarker } from './markers';
import { uiSeek } from './seekCoalescer';

/** Seek by dt seconds; `repeat` (key auto-repeat) is coalesced to one seek per frame. */
export function seekRelative(dt: number, repeat = false): void {
  if (!usePlayback.getState().round) return;
  if (repeat) uiSeek.pushBy(dt);
  else uiSeek.seekNowBy(dt);
}

/** One frame (FRAME_STEP_S) back (−1) or forward (+1); pauses first. */
export function frameStep(dir: number, repeat = false): void {
  const s = usePlayback.getState();
  if (!s.round) return;
  if (s.playing) playback.pause();
  seekRelative((dir < 0 ? -1 : 1) * FRAME_STEP_S, repeat);
}

/**
 * Jump to the previous (−1) or next (+1) timeline event, MARKER_LEAD_S before it. Previous with no event
 * before goes to the start of the round; next with none after stays.
 */
export function jumpToEvent(dir: number, repeat = false): void {
  const round = usePlayback.getState().round;
  if (!round) return;
  const from = uiSeek.pendingTime() ?? playbackClock.getTime();
  const t = adjacentEventTime(buildMarkers(round), from, dir) ?? (dir < 0 ? 0 : undefined);
  if (t === undefined || t === from) return;
  if (repeat) uiSeek.push(t);
  else uiSeek.seekNow(t);
}

/** Marker click: jump MARKER_LEAD_S before the event. */
export function jumpToMarker(m: TimelineMarker): void {
  uiSeek.seekNow(markerJumpTime(m));
}
