import { describe, expect, it } from 'vitest';
import { type FrameScheduler, SeekCoalescer } from './seekCoalescer';

/** Manual frames: `frame()` runs the callbacks requested since the last one, like one rAF turn. */
function manualFrames() {
  let next = 1;
  const queue = new Map<number, () => void>();
  const frames: FrameScheduler = {
    request: (cb) => {
      const id = next++;
      queue.set(id, cb);
      return id;
    },
    cancel: (id) => {
      queue.delete(id);
    },
  };
  const frame = () => {
    const cbs = [...queue.values()];
    queue.clear();
    for (const cb of cbs) cb();
  };
  return { frames, frame, pending: () => queue.size };
}

function setup(duration = 100) {
  const f = manualFrames();
  const seeks: number[] = [];
  let now = 10;
  let scope: object = {};
  const c = new SeekCoalescer({
    seek: (t) => {
      seeks.push(t);
      now = t;
    },
    now: () => now,
    clamp: (t) => Math.max(0, Math.min(duration, t)),
    scope: () => scope,
    frames: f.frames,
  });
  return {
    c,
    f,
    seeks,
    setScope: (s: object) => {
      scope = s;
    },
  };
}

describe('SeekCoalescer', () => {
  it('seeks at once for the first request of a frame, then keeps only the latest', () => {
    const { c, f, seeks } = setup();
    c.push(20);
    expect(seeks).toEqual([20]); // no added latency
    c.push(21);
    c.push(22);
    c.push(23);
    expect(seeks).toEqual([20]);
    expect(c.pendingTime()).toBe(23);
    f.frame();
    expect(seeks).toEqual([20, 23]); // latest wins
    expect(c.pendingTime()).toBeUndefined();
    // the frame that applied the target counts as this frame's seek
    c.push(24);
    expect(seeks).toEqual([20, 23]);
    f.frame();
    expect(seeks).toEqual([20, 23, 24]);
    f.frame(); // a frame with nothing queued: the next request is immediate again
    c.push(30);
    expect(seeks).toEqual([20, 23, 24, 30]);
  });

  it('never seeks more than once between two engine ticks, and ends on the last target', () => {
    const { c, f, seeks } = setup();
    // per frame: input events, then the engine's rAF tick (reads the clock), then this coalescer's rAF
    // callback (requested later, so it runs after the engine's): its seek counts towards the next tick
    let atTick = 0;
    let last = 0;
    for (let frame = 0; frame < 60; frame++) {
      const n = (frame * 7) % 5; // 0..4 pointer moves in this frame
      for (let i = 0; i < n; i++) {
        last = frame + i / 10;
        c.push(last);
      }
      expect(seeks.length - atTick).toBeLessThanOrEqual(1); // engine tick
      atTick = seeks.length;
      f.frame();
    }
    c.flush();
    expect(seeks.at(-1)).toBe(last);
  });

  it('flush applies the final position now (pointer release)', () => {
    const { c, f, seeks } = setup();
    c.push(40);
    c.push(41.25);
    c.flush();
    expect(seeks).toEqual([40, 41.25]);
    c.flush(); // nothing queued
    expect(seeks).toEqual([40, 41.25]);
    f.frame();
    expect(seeks).toEqual([40, 41.25]);
  });

  it('accumulates relative requests on the queued target (held keys lose no step) and clamps', () => {
    const { c, f, seeks } = setup(100);
    c.pushBy(5); // 10 → 15 now
    c.pushBy(5);
    c.pushBy(5);
    c.pushBy(5);
    expect(c.pendingTime()).toBe(30);
    f.frame();
    expect(seeks).toEqual([15, 30]);
    for (let i = 0; i < 40; i++) c.pushBy(5);
    expect(c.pendingTime()).toBe(100); // clamped, so a step back moves at once
    c.pushBy(-5);
    expect(c.pendingTime()).toBe(95);
    f.frame();
    expect(seeks.at(-1)).toBe(95);
  });

  it('seekNow cancels a queued target and seeks at once', () => {
    const { c, f, seeks } = setup();
    c.push(20);
    c.push(50);
    c.seekNow(70);
    expect(seeks).toEqual([20, 70]);
    f.frame();
    expect(seeks).toEqual([20, 70]);
    c.seekNowBy(-5);
    expect(seeks).toEqual([20, 70, 65]);
  });

  it('drops a target queued for another round', () => {
    const { c, f, seeks, setScope } = setup();
    c.push(20);
    c.push(30);
    setScope({});
    f.frame();
    expect(seeks).toEqual([20]);
    c.push(40);
    c.push(45);
    setScope({});
    c.flush();
    expect(seeks).toEqual([20, 40]);
  });

  it('off: every request seeks at once (A/B baseline)', () => {
    const { c, seeks } = setup();
    c.enabled = false;
    c.push(20);
    c.push(21);
    c.push(22);
    expect(seeks).toEqual([20, 21, 22]);
    expect(c.applied).toBe(3);
  });

  it('tells its own seeks from foreign ones', () => {
    const f = manualFrames();
    const seen: boolean[] = [];
    const c: SeekCoalescer = new SeekCoalescer({
      seek: () => seen.push(c.isApplying()),
      now: () => 0,
      clamp: (t) => t,
      frames: f.frames,
    });
    c.push(1);
    expect(seen).toEqual([true]);
    expect(c.isApplying()).toBe(false);
  });
});
