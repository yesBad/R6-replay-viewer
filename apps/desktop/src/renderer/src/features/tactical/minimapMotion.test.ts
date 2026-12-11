import { describe, expect, it } from 'vitest';
import { MotionLog } from '../destruction/motion';
import { MotionTiles, PHASE_STEP, timeFraction } from './minimapMotion';

const T = 48;

describe('minimap motion phases (unit 149)', () => {
  it('nothing logged: no phase', () => {
    const m = new MotionTiles();
    expect(m.sync(null, T)).toBe(false);
    expect(m.sync(new MotionLog(), T)).toBe(false);
    expect(m.phase(0, 0, 5, true)).toBe(0);
  });

  it('a tile steps once per window that ended in it, and only the tiles a window touches', () => {
    const log = new MotionLog();
    log.set(1, { x0: 2, y0: 2, x1: 4, y1: 4, t0: 10, t1: 11 });
    // spans tiles (0,0) and (1,0)
    log.set(2, { x0: 40, y0: 1, x1: 50, y1: 3, t0: 10, t1: 12.5 });
    const m = new MotionTiles();
    expect(m.sync(log, T)).toBe(true);
    expect(m.phase(0, 0, 9, false)).toBe(0);
    expect(m.phase(0, 0, 10.5, false)).toBe(0); // flying: unchanged while playing
    expect(m.phase(0, 0, 11, false)).toBe(PHASE_STEP);
    expect(m.phase(0, 0, 13, false)).toBe(2 * PHASE_STEP);
    expect(m.phase(1, 0, 11, false)).toBe(0);
    expect(m.phase(1, 0, 13, false)).toBe(PHASE_STEP);
    expect(m.phase(0, 1, 13, false)).toBe(0);
    expect(m.phase(-1, 0, 13, false)).toBe(0);
  });

  it('paused inside a window the time is part of the phase; outside it is not', () => {
    const log = new MotionLog();
    log.set(1, { x0: 2, y0: 2, x1: 4, y1: 4, t0: 10, t1: 11 });
    const m = new MotionTiles();
    m.sync(log, T);
    const a = m.phase(0, 0, 10.2, true);
    const b = m.phase(0, 0, 10.2 + 1 / 60, true);
    expect(a).not.toBe(b);
    expect(a).toBeGreaterThan(0);
    expect(a).toBeLessThan(0.25);
    expect(m.phase(0, 0, 9, true)).toBe(0); // before the break (a seek back rewrites the state anyway)
    expect(m.phase(0, 0, 11.5, true)).toBe(PHASE_STEP);
    expect(m.phase(0, 0, 12, true)).toBe(PHASE_STEP); // settled: paused frames do not re-draw
  });

  it('re-indexes when the log changes, is replaced or the tile size changes', () => {
    const log = new MotionLog();
    log.set(1, { x0: 2, y0: 2, x1: 4, y1: 4, t0: 10, t1: 11 });
    const m = new MotionTiles();
    m.sync(log, T);
    m.sync(log, T);
    expect(m.builds).toBe(1);
    log.set(1, { x0: 60, y0: 2, x1: 62, y1: 4, t0: 10, t1: 11 });
    m.sync(log, T);
    expect(m.builds).toBe(2);
    expect(m.phase(0, 0, 12, false)).toBe(0);
    expect(m.phase(1, 0, 12, false)).toBe(PHASE_STEP);
    m.sync(log, 24);
    expect(m.phase(2, 0, 12, false)).toBe(PHASE_STEP);
    m.sync(new MotionLog(), 24);
    expect(m.phase(2, 0, 12, false)).toBe(0);
  });

  it('timeFraction: [0, 0.25), moves visibly per frame step, periodic over 64 s', () => {
    for (const t of [0, 0.5, 63.99, 120, -3]) {
      expect(timeFraction(t)).toBeGreaterThanOrEqual(0);
      expect(timeFraction(t)).toBeLessThan(0.25);
    }
    expect(timeFraction(10 + 1 / 60) - timeFraction(10)).toBeGreaterThan(5e-5);
    expect(timeFraction(70)).toBeCloseTo(timeFraction(6));
  });
});
