/**
 * Unit 149: where and until when broken pieces move, for the minimap tiles.
 *
 * Flying pieces are animated on the GPU from the playback time (`r6DTime`, ./shader.ts): the runtime writes a
 * piece once, at its break, and it then flies, lands and (glass, barricades) shrinks away with no further write.
 * A minimap tile drawn while pieces fly keeps them in the air (above the floor cut: not drawn at all) after they
 * land, as nothing the tile epoch tracks changes later (docs/units/101-scrub-systems.md, "Minimap tiles after a
 * discrete seek"). The runtime logs, per broken map object, the replay-frame x / y box its flying pieces sweep
 * (rest position to landing spot) and the time window they move in; the tactical system adds a per-tile phase
 * from it to the tile epoch (../tactical/minimapMotion.ts), so a tile is drawn again once the pieces in it settle.
 */
import type { PieceMotion } from './debris';

/** One broken object's moving pieces: their x / y box (replay frame) and the window they move in (playback s). */
export interface MotionWindow {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** First break of a piece. */
  t0: number;
  /** Last piece at rest (landed, or shrunk away). */
  t1: number;
}

/** Age (s after the break) at which a piece stops changing: landed, or shrunk away when it fades. */
export function pieceSettleAge(m: PieceMotion): number {
  return m.fadeAt >= 0 ? m.fadeAt + Math.max(0, m.fadeDur) : Math.max(0, m.tLand);
}

/** Accumulates the pieces of one object into a window (`add` per flying piece, then `window`). */
export class WindowBuilder {
  private w: MotionWindow | null = null;

  reset(): void {
    this.w = null;
  }

  /**
   * A piece resting at `pivot` (box half extents `half`) broken at `tBreak` with motion `m`: its rest box and its
   * landing box (it tumbles: its half diagonal around the landing point).
   */
  add(pivot: readonly number[], half: readonly number[], tBreak: number, m: PieceMotion): void {
    const r = Math.hypot(half[0], half[1], half[2]);
    const lx = pivot[0] + m.v0[0] * m.tLand;
    const ly = pivot[1] + m.v0[1] * m.tLand;
    const x0 = Math.min(pivot[0] - half[0], lx - r);
    const x1 = Math.max(pivot[0] + half[0], lx + r);
    const y0 = Math.min(pivot[1] - half[1], ly - r);
    const y1 = Math.max(pivot[1] + half[1], ly + r);
    const t1 = tBreak + pieceSettleAge(m);
    const w = this.w;
    if (!w) {
      this.w = { x0, y0, x1, y1, t0: tBreak, t1 };
      return;
    }
    w.x0 = Math.min(w.x0, x0);
    w.y0 = Math.min(w.y0, y0);
    w.x1 = Math.max(w.x1, x1);
    w.y1 = Math.max(w.y1, y1);
    w.t0 = Math.min(w.t0, tBreak);
    w.t1 = Math.max(w.t1, t1);
  }

  /** The window built so far (null: no piece added). */
  take(): MotionWindow | null {
    const w = this.w;
    this.w = null;
    return w;
  }
}

/** The motion windows of the objects as last written, by map object; `version` counts the changes. */
export class MotionLog {
  readonly windows = new Map<number, MotionWindow>();
  version = 0;

  set(o: number, w: MotionWindow | null): void {
    const have = this.windows.get(o);
    if (!w) {
      if (have) {
        this.windows.delete(o);
        this.version++;
      }
      return;
    }
    if (
      have &&
      have.x0 === w.x0 &&
      have.y0 === w.y0 &&
      have.x1 === w.x1 &&
      have.y1 === w.y1 &&
      have.t0 === w.t0 &&
      have.t1 === w.t1
    )
      return;
    this.windows.set(o, w);
    this.version++;
  }

  clear(): void {
    if (!this.windows.size) return;
    this.windows.clear();
    this.version++;
  }
}

/**
 * The log the minimap reads: the bound runtime's (destruction/index.ts sets it; null without a breakable map).
 * Switch: `motionFlags.on` (`engine.experiment({ tileMotion })`, docs/units/149-minimap-stale.md).
 */
export const destructionMotion: { log: MotionLog | null } = { log: null };
export const motionFlags = { on: true };
