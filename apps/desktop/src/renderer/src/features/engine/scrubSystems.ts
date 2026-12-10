/**
 * Engine systems during a timeline drag (unit 101, docs/units/101-scrub-systems.md).
 *
 * A drag (`playback.beginScrub` → `scrubTo`… → `endScrub`, the store's `scrubbing` flag) seeks many times a
 * second. Seeks used to count as camera cuts and full refreshes each time: the static sun shadow map was
 * redrawn on every frame with a destruction change, the folded destruction state was uploaded in one frame
 * however far the jump, the exposure snapped on every move and the minimap tiles re-rendered on every change.
 * While a drag is in progress (and `engine.experiment({ scrubThrottle })` is on) those systems refresh at most
 * once per `SCRUB_REFRESH_S`, and once more, exactly, when the drag ends. Discrete seeks are unchanged.
 *
 * Switches (`engine.experiment`): `scrubThrottle` (the drag behaviour above), `nextRoundWarm` (the next
 * round's destruction variants compiled during the current round, destruction/nextRoundWarm.ts).
 */
import { usePlayback } from '../playback/store';

/** Wall-clock seconds between refreshes of the throttled systems while a drag is in progress. */
export const SCRUB_REFRESH_S = 1;
/** Main-thread budget per frame for destruction uploads while a drag is in progress (ms). */
export const SCRUB_UPLOAD_MS = 4;
/**
 * Wall ms between minimap renders while a drag is in progress (15 Hz otherwise): the followed player jumps
 * with the playhead, so each render may also draw new tiles (two at most), and every tile draws the map.
 */
export const SCRUB_MINIMAP_MS = 200;

const DEFAULTS = { throttle: true, nextRoundWarm: true };
export const scrubFlags = { ...DEFAULTS };

/** `engine.experiment` switches of this unit (Engine.ts `experiment`). */
export function applyScrubExperiment(o: Record<string, unknown>): void {
  if (o.reset) Object.assign(scrubFlags, DEFAULTS);
  if (typeof o.scrubThrottle === 'boolean') scrubFlags.throttle = o.scrubThrottle;
  if (typeof o.nextRoundWarm === 'boolean') scrubFlags.nextRoundWarm = o.nextRoundWarm;
}

export function scrubExperimentState(): { scrubThrottle: boolean; nextRoundWarm: boolean } {
  return { scrubThrottle: scrubFlags.throttle, nextRoundWarm: scrubFlags.nextRoundWarm };
}

/** A timeline drag is in progress and the drag throttle is on. */
export function dragging(): boolean {
  return scrubFlags.throttle && usePlayback.getState().scrubbing;
}

/**
 * When to refresh something that follows a changing state (the static shadow map): `mark()` on a change,
 * `frame()` once per frame says whether to refresh now.
 *  - not dragging: at once after a discrete seek or while paused, else at most once per `interval` (playing);
 *  - dragging: at most once per `interval`;
 *  - the first frame after a drag that changed or refreshed anything: at once, even when nothing changed
 *    since the last refresh (a refresh during the drag saw the scene at that frame's playhead: debris in
 *    flight there, for one).
 */
export class RefreshSchedule {
  private due = false;
  private last = Number.NEGATIVE_INFINITY;
  private wasDragging = false;
  /** Something was marked or refreshed during the current drag. */
  private touched = false;
  /** Refreshes run (stats). */
  count = 0;

  constructor(private readonly interval = SCRUB_REFRESH_S) {}

  get pending(): boolean {
    return this.due;
  }

  mark(): void {
    this.due = true;
  }

  /** `now` in seconds (wall clock). */
  frame(now: number, o: { seeked: boolean; playing: boolean; dragging: boolean }): boolean {
    const ended = this.wasDragging && !o.dragging;
    this.wasDragging = o.dragging;
    if (o.dragging && this.due) this.touched = true;
    if (ended && this.touched) this.due = true;
    if (!o.dragging) this.touched = false;
    if (!this.due) return false;
    const go = o.dragging
      ? now - this.last >= this.interval
      : ended || o.seeked || !o.playing || now - this.last >= this.interval;
    if (go) {
      this.due = false;
      this.last = now;
      this.count++;
    }
    return go;
  }

  reset(): void {
    this.due = false;
    this.last = Number.NEGATIVE_INFINITY;
    this.wasDragging = false;
    this.touched = false;
  }
}

/**
 * An integer epoch seen through a drag (the scene epoch the minimap tiles key on): outside a drag it is the
 * live value; during one it moves at most once per `interval`, and it catches up the first time it is read
 * after the drag. Values read during a drag are marked (`+ DRAG_MARK`, never an integer), so whatever was
 * keyed on one is stale once the drag is over: a tile drawn mid-drag may show what the epoch does not
 * track (debris in flight at the playhead of that frame), and it is drawn again after the drag.
 */
export class HeldValue {
  private held = Number.NaN;
  private at = Number.NEGATIVE_INFINITY;

  constructor(private readonly interval = SCRUB_REFRESH_S) {}

  /** `now` in seconds (wall clock). */
  get(live: number, now: number, dragging: boolean): number {
    if (live !== this.held && (!dragging || Number.isNaN(this.held) || now - this.at >= this.interval)) {
      this.held = live;
      this.at = now;
    }
    return dragging ? this.held + DRAG_MARK : this.held;
  }
}

/** Added to a held value read during a drag (see `HeldValue`). */
export const DRAG_MARK = 0.5;

/**
 * Something requested on a seek (a camera cut) that a drag defers to its end: `seek()` says whether to act
 * now; `frame()` once per frame says whether a deferred request is due (the drag ended).
 */
export class DragDeferred {
  private held = false;

  seek(dragging: boolean): boolean {
    if (!dragging) return true;
    this.held = true;
    return false;
  }

  frame(dragging: boolean): boolean {
    if (!this.held || dragging) return false;
    this.held = false;
    return true;
  }

  get pending(): boolean {
    return this.held;
  }
}
