/** Unit 97: who waits for which on-demand asset job. */
import { describe, expect, it } from 'vitest';
import { DemandTracker } from './demand';

describe('DemandTracker', () => {
  it('a job is abandoned once every token holding it was released', () => {
    const t = new DemandTracker();
    t.hold('j1', 'A');
    t.hold('j1', 'B');
    t.hold('j2', 'A');
    expect(t.release('A')).toEqual(['j2']);
    expect(t.abandoned('j1')).toBe(false);
    expect(t.abandoned('j2')).toBe(true);
    expect(t.release('B')).toEqual(['j1']);
    expect(t.abandoned('j1')).toBe(true);
  });

  it('an untagged holder pins a job; never-held jobs are not abandoned', () => {
    const t = new DemandTracker();
    t.hold('j1', 'A');
    t.hold('j1', undefined);
    expect(t.release('A')).toEqual([]);
    expect(t.abandoned('j1')).toBe(false);
    expect(t.abandoned('unknown')).toBe(false);
  });

  it('a released token holds as released (abandoned unless someone else holds); another token re-wants a job', () => {
    const t = new DemandTracker();
    t.hold('j1', 'A');
    t.release('A');
    expect(t.isReleased('A')).toBe(true);
    // a request that was on its way when its session closed: its job counts as abandoned at once
    t.hold('j2', 'A');
    expect(t.abandoned('j2')).toBe(true);
    expect(t.size.tokens).toBe(0);
    // … unless a live session or an untagged request waits for it too
    t.hold('j3', 'C');
    t.hold('j3', 'A');
    expect(t.abandoned('j3')).toBe(false);
    t.hold('j4', undefined);
    t.hold('j4', 'A');
    expect(t.abandoned('j4')).toBe(false);
    t.hold('j1', 'B');
    expect(t.abandoned('j1')).toBe(false);
    expect(t.isReleased(undefined)).toBe(false);
  });

  it('forget drops a finished job everywhere; the released list is capped', () => {
    const t = new DemandTracker(2);
    t.hold('j1', 'A');
    t.hold('j1', 'B');
    t.forget('j1');
    expect(t.size).toEqual({ jobs: 0, tokens: 0 }); // tokens left without jobs are dropped too
    expect(t.release('A')).toEqual([]);
    t.release('B');
    t.release('C');
    expect(t.isReleased('A')).toBe(false); // evicted
    expect(t.isReleased('C')).toBe(true);
    expect(t.size).toEqual({ jobs: 0, tokens: 0 });
  });

  it('releaseAll releases every live session (renderer reload)', () => {
    const t = new DemandTracker();
    t.hold('j1', 'A');
    t.hold('j2', 'B');
    t.hold('j2', 'A');
    t.hold('j3', undefined);
    expect(t.releaseAll().sort()).toEqual(['j1', 'j2']);
    expect(t.isReleased('A') && t.isReleased('B')).toBe(true);
    expect(t.abandoned('j3')).toBe(false);
    expect(t.size.tokens).toBe(0);
  });
});
