/**
 * Unit 149: the per-tile phase of the broken pieces' motion, for the minimap tile epoch (./minimapTiles.ts).
 *
 * Pieces fly, land and shrink away on the GPU from the playback time with no write after their break
 * (../destruction/motion.ts), so a tile drawn while they move is not drawn again when they settle. The phase of a
 * tile at playback time `t` is how many of the motion windows touching it have ended (`t1 <= t`): it changes once
 * per broken object, when its last piece is at rest, and the tile is drawn again then. While paused (or stepping)
 * inside a window, the time itself is part of the phase too, so a paused minimap shows the pieces where they are
 * now (a tile drawn while playing is drawn again once when playback stops mid-flight). During a timeline drag the
 * time is left out (the drag's held epoch draws every tile again after it).
 */
import type { MotionLog, MotionWindow } from '../destruction/motion';

/** Weight of one ended window in the tile epoch (keeps it apart from the region counts, `× 3`). */
export const PHASE_STEP = 1009;

interface TileWindows {
  /** End times, sorted. */
  ends: Float64Array;
  /** The windows touching the tile (for the paused in-window check). */
  list: MotionWindow[];
}

export class MotionTiles {
  private tiles = new Map<string, TileWindows>();
  private log: MotionLog | null = null;
  private version = -1;
  private tileM = 0;
  /** Index rebuilds (e2e / profiling). */
  builds = 0;

  /** Re-index when the log, its contents or the tile size changed. True when there is anything to phase. */
  sync(log: MotionLog | null, tileM: number): boolean {
    if (log !== this.log || (log && log.version !== this.version) || tileM !== this.tileM) {
      this.log = log;
      this.version = log?.version ?? -1;
      this.tileM = tileM;
      this.build();
    }
    return this.tiles.size > 0;
  }

  private build(): void {
    this.tiles.clear();
    const log = this.log;
    if (!log) return;
    this.builds++;
    const lists = new Map<string, MotionWindow[]>();
    const m = this.tileM;
    for (const w of log.windows.values()) {
      const x0 = Math.floor(w.x0 / m);
      const x1 = Math.floor(w.x1 / m);
      const y0 = Math.floor(w.y0 / m);
      const y1 = Math.floor(w.y1 / m);
      for (let ix = x0; ix <= x1; ix++)
        for (let iy = y0; iy <= y1; iy++) {
          const k = `${ix},${iy}`;
          const l = lists.get(k);
          if (l) l.push(w);
          else lists.set(k, [w]);
        }
    }
    for (const [k, list] of lists) {
      const ends = Float64Array.from(list, (w) => w.t1).sort();
      this.tiles.set(k, { ends, list });
    }
  }

  /**
   * The phase of tile (ix, iy) at playback time `t`: `PHASE_STEP` × the windows ended, plus (`exact`) a fraction
   * that follows `t` while a window is still open.
   */
  phase(ix: number, iy: number, t: number, exact: boolean): number {
    const tw = this.tiles.get(`${ix},${iy}`);
    if (!tw) return 0;
    const ends = tw.ends;
    // windows ended: the first end after t
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    let p = lo * PHASE_STEP;
    if (exact && lo < ends.length && tw.list.some((w) => w.t0 <= t && t < w.t1)) p += timeFraction(t);
    return p;
  }
}

/**
 * A fraction in [0, 0.25) that follows playback time `t` (periodic over 64 s, longer than any window; a frame step
 * of 1/60 s moves it by 6.5e-5, well above the rounding of an epoch near 1e11).
 */
export function timeFraction(t: number): number {
  const r = ((t % 64) + 64) % 64;
  return r / 256;
}
