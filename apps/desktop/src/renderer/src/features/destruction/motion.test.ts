import { describe, expect, it } from 'vitest';
import type { PieceMotion } from './debris';
import { MotionLog, pieceSettleAge, WindowBuilder } from './motion';

const motion = (o: Partial<PieceMotion> = {}): PieceMotion => ({
  v0: [1, 0, 0],
  axis: [0, 0, 1],
  omega: 1,
  tLand: 0.5,
  fadeAt: -1,
  fadeDur: 0,
  ...o,
});

describe('piece motion windows (unit 149)', () => {
  it('a piece settles when it lands, or when it has shrunk away', () => {
    expect(pieceSettleAge(motion())).toBe(0.5);
    expect(pieceSettleAge(motion({ fadeAt: 1.1, fadeDur: 0.8 }))).toBeCloseTo(1.9);
    expect(pieceSettleAge(motion({ tLand: 0 }))).toBe(0);
  });

  it('spans each piece from its rest box to its landing box, from the first break to the last settle', () => {
    const b = new WindowBuilder();
    expect(b.take()).toBeNull();
    // rests at (0, 0) ±0.1, flies 0.5 s at 1 m/s in +x: lands at (0.5, 0)
    b.add([0, 0, 1], [0.1, 0.1, 0.2], 10, motion());
    // another flies -y for 1 s at 2 m/s from (3, 1), broken later
    b.add([3, 1, 1], [0.1, 0.1, 0.1], 11, motion({ v0: [0, -2, 0], tLand: 1 }));
    const w = b.take();
    expect(w).not.toBeNull();
    // tumbling: the half diagonal around each landing point
    const r2 = Math.hypot(0.1, 0.1, 0.1);
    expect(w?.x0).toBeCloseTo(-0.1);
    expect(w?.x1).toBeCloseTo(3 + r2);
    expect(w?.y0).toBeCloseTo(-1 - r2);
    expect(w?.y1).toBeCloseTo(1.1);
    expect(w?.t0).toBe(10);
    expect(w?.t1).toBe(12);
    expect(b.take()).toBeNull(); // taken
  });

  it('the log counts changes only (same window again: no change)', () => {
    const log = new MotionLog();
    const w = { x0: 0, y0: 0, x1: 1, y1: 1, t0: 1, t1: 2 };
    log.set(3, w);
    expect(log.version).toBe(1);
    log.set(3, { ...w });
    expect(log.version).toBe(1);
    log.set(3, { ...w, t1: 3 });
    expect(log.version).toBe(2);
    log.set(4, null); // not there
    expect(log.version).toBe(2);
    log.set(3, null);
    expect(log.version).toBe(3);
    expect(log.windows.size).toBe(0);
    log.clear();
    expect(log.version).toBe(3);
  });
});
