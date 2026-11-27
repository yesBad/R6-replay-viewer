import { describe, expect, it } from 'vitest';
import { HARD_DRIFT_S, TimelineClock } from './clock';

describe('TimelineClock', () => {
  it('maps timeline to context time at the playback speed', () => {
    const c = new TimelineClock();
    c.reset(60, 2, 2);
    expect(c.toCtx(61)).toBeCloseTo(2.5);
    expect(c.toTimeline(3)).toBeCloseTo(62);
  });

  it('slews small drift out over successive pumps', () => {
    const c = new TimelineClock();
    c.sync(10, 1, 1); // first observation anchors
    // the audio clock runs 0.5 % fast: after 1 s wall it is 5 ms ahead
    let err = 0;
    for (let i = 1; i <= 60; i++) {
      const t = 10 + i / 60;
      const ctxNow = 1 + (i / 60) * 1.005;
      err = c.sync(t, ctxNow, 1);
    }
    expect(Math.abs(err)).toBeLessThan(0.002); // tracked to within 2 ms
    expect(c.reanchors).toBe(0);
    // the mapping now follows the audio clock
    expect(c.toCtx(11)).toBeCloseTo(1 + 1.005, 2);
  });

  it('re-anchors on hard drift and on speed changes', () => {
    const c = new TimelineClock();
    c.sync(10, 1, 1);
    c.sync(10.1, 1.1 + HARD_DRIFT_S * 2, 1);
    expect(c.reanchors).toBe(1);
    expect(c.toCtx(10.1)).toBeCloseTo(1.1 + HARD_DRIFT_S * 2);
    c.sync(10.2, 1.3, 2);
    expect(c.speed).toBe(2);
    expect(c.toCtx(10.4)).toBeCloseTo(1.4);
  });

  it('invalidate forces a fresh anchor', () => {
    const c = new TimelineClock();
    c.reset(5, 1, 1);
    c.invalidate();
    expect(c.sync(50, 9, 1)).toBe(0);
    expect(c.toCtx(50)).toBe(9);
  });
});
