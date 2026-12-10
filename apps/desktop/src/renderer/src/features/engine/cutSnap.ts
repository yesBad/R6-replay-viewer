/**
 * How long the exposure adaptation snaps after a camera cut (./lighting.ts `cut`): seek, new round, camera
 * mode, followed player, a teleport. The new view must not open at the previous view's exposure, and the
 * meter reads back a few frames late, so the snap lasts until the meter has seen the new view.
 *
 * Before unit 113 that was a frame count (`CUT_SNAP_FRAMES`: the read-back lag of ~2 frames plus margin).
 * Unit 113 (`engine.experiment({ meterQuery })`, a reading every frame) counts readings instead: the snap
 * ends on the `CUT_SNAP_READINGS`-th meter reading metered after the cut, whatever the frame rate or the
 * number of reads in flight. Without a reading (low preset, overhead, post chain off) it keeps the frame count; a
 * meter that stops answering ends it after `CUT_SNAP_MAX_FRAMES`.
 */

/** Frames a cut snaps without readings (and before unit 113). */
export const CUT_SNAP_FRAMES = 6;
/** Readings metered after the cut that the snap waits for. */
export const CUT_SNAP_READINGS = 2;
/** Frames a cut snaps at most while it waits for them. */
export const CUT_SNAP_MAX_FRAMES = 30;

/** A meter reading as the snap reads it. */
export interface SnapReading {
  /** performance.now() when the frame was metered. */
  meteredAt: number;
}

export class CutSnap {
  private active = false;
  private byReadings = false;
  private frames = 0;
  private readings = 0;
  private at = 0;
  private seen: SnapReading | null = null;

  /** A camera cut at `now`; `byReadings` = unit 113's rule, else the frame count. */
  cut(byReadings: boolean, now = performance.now()): void {
    this.active = true;
    this.byReadings = byReadings;
    this.frames = 0;
    this.readings = 0;
    this.at = now;
  }

  /** Snapping (a cut is still settling). */
  get snapping(): boolean {
    return this.active;
  }

  /**
   * Call once per frame with the meter reading the adaptation uses (null without one): true when this
   * frame snaps.
   */
  step(reading: SnapReading | null): boolean {
    if (!this.active) return false;
    this.frames++;
    if (!this.byReadings) {
      if (this.frames >= CUT_SNAP_FRAMES) this.active = false;
      return true;
    }
    if (reading && reading !== this.seen && reading.meteredAt > this.at) {
      this.seen = reading;
      this.readings++;
    }
    if (
      this.readings >= CUT_SNAP_READINGS ||
      this.frames >= CUT_SNAP_MAX_FRAMES ||
      (!reading && this.frames >= CUT_SNAP_FRAMES)
    )
      this.active = false; // this frame still snaps (onto the reading that just arrived)
    return true;
  }
}
