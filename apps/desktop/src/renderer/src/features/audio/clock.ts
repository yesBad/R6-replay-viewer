/**
 * Timeline ↔ AudioContext clock mapping with drift correction (unit 29).
 *
 * ctxTime(t) = anchorCtx + (t − anchorT) / speed. Each scheduler pump observes the playback clock `t`
 * and the audio clock `ctxNow` at the same instant (performance.now() mapped through
 * `getOutputTimestamp`, so scheduled sounds are *heard* when the playhead reaches them). Small errors
 * are slewed out (SLEW per pump); errors above HARD_DRIFT_S re-anchor immediately.
 */

export const HARD_DRIFT_S = 0.04;
export const SLEW = 0.1;

export class TimelineClock {
  anchorT = 0;
  anchorCtx = 0;
  speed = 1;
  valid = false;
  /** Last observed error (ms; positive = audio clock ahead of the mapping). */
  driftMs = 0;
  reanchors = 0;

  toCtx(t: number): number {
    return this.anchorCtx + (t - this.anchorT) / this.speed;
  }

  toTimeline(ctxT: number): number {
    return this.anchorT + (ctxT - this.anchorCtx) * this.speed;
  }

  reset(t: number, ctxNow: number, speed: number): void {
    this.anchorT = t;
    this.anchorCtx = ctxNow;
    this.speed = speed > 0 ? speed : 1;
    this.valid = true;
    this.driftMs = 0;
  }

  invalidate(): void {
    this.valid = false;
  }

  /** Observe (t, ctxNow) and correct the mapping; returns the error before correction (s). */
  sync(t: number, ctxNow: number, speed: number): number {
    if (!this.valid || Math.abs(speed - this.speed) > 1e-9) {
      this.reset(t, ctxNow, speed);
      return 0;
    }
    const err = ctxNow - this.toCtx(t);
    this.driftMs = err * 1000;
    if (Math.abs(err) > HARD_DRIFT_S) {
      this.reset(t, ctxNow, speed);
      this.driftMs = err * 1000;
      this.reanchors++;
    } else {
      this.anchorCtx += err * SLEW;
    }
    return err;
  }
}
