import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  afterNextFrame,
  beginRoundCost,
  labelListener,
  recordRoundListener,
  roundCostReport,
  roundPart,
  roundWork,
  withListenerLabel,
} from './EngineRoundCost';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('round change cost (unit 111)', () => {
  it('labels listeners by the system whose init registered them and sums the fan-out', () => {
    const a = () => undefined;
    const b = () => undefined;
    withListenerLabel('characters', () => labelListener(a));
    labelListener(b);
    beginRoundCost();
    recordRoundListener(a, 12.345);
    recordRoundListener(b, 1);
    roundPart('characters:views', 10);
    roundWork('characters:views(models)', 40);
    const r = roundCostReport();
    expect(r.listeners).toEqual([
      { id: 'characters', ms: 12.35 },
      { id: 'engine', ms: 1 },
    ]);
    expect(r.totalMs).toBeCloseTo(13.35, 2);
    expect(r.parts).toEqual([{ id: 'characters:views', ms: 10 }]);
    expect(r.after.map((e) => e.id)).toEqual(['characters:views(models)']);
    beginRoundCost();
    expect(roundCostReport()).toMatchObject({ listeners: [], totalMs: 0, parts: [], after: [] });
  });

  it('afterNextFrame runs once, after a frame and a task, or after the fallback without frames', () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const fn = vi.fn();
    afterNextFrame(fn, 250);
    vi.advanceTimersByTime(10);
    expect(fn).not.toHaveBeenCalled();
    for (const f of frames.splice(0)) f(0);
    expect(fn).not.toHaveBeenCalled(); // its own task, not inside the frame callback
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(fn).toHaveBeenCalledTimes(1);
    // no frame comes: the fallback runs it
    const g = vi.fn();
    afterNextFrame(g, 250);
    vi.advanceTimersByTime(250);
    expect(g).toHaveBeenCalledTimes(1);
  });
});
