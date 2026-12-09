import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  noteReveal,
  onWarmupLoading,
  pendingWarmups,
  registerWarmup,
  resetWarmups,
  STALL_GAP_MS,
  setWarmupLoading,
  TRACK_TIMEOUT_MS,
  trackWarmup,
  warmupState,
  warmupStats,
  warmupsByName,
} from './warmups';

afterEach(() => {
  resetWarmups();
  vi.useRealTimers();
});

/** Let `ms` pass with the loading screen polling every 100 ms (fake timers). */
function poll(ms: number): void {
  for (let left = ms; left > 0; left -= 100) {
    vi.advanceTimersByTime(Math.min(100, left));
    warmupsByName();
  }
}

describe('warm-up registry', () => {
  it('sums polled sources by name and drops a source when unregistered', () => {
    let vm = 3;
    const off = registerWarmup('viewmodels', () => vm);
    registerWarmup('decals', () => 2);
    registerWarmup('decals', () => 1);
    expect(warmupsByName()).toEqual({ viewmodels: 3, decals: 3 });
    expect(pendingWarmups()).toBe(6);
    vm = 0;
    expect(warmupsByName()).toEqual({ decals: 3 });
    off();
    vm = 5;
    expect(pendingWarmups()).toBe(3);
  });

  it('ignores broken sources (a throw or a bad number never holds the loading screen)', () => {
    registerWarmup('a', () => {
      throw new Error('boom');
    });
    registerWarmup('b', () => Number.NaN);
    registerWarmup('c', () => -4);
    registerWarmup('d', () => 2.7);
    expect(warmupsByName()).toEqual({ d: 2 });
  });

  it('counts a tracked promise until it settles, resolved or rejected', async () => {
    let resolve!: () => void;
    let reject!: (e: Error) => void;
    const a = trackWarmup('gadgets', new Promise<void>((r) => (resolve = r)));
    const b = trackWarmup('gadgets', new Promise<void>((_, j) => (reject = j))).catch(() => 'caught');
    expect(warmupsByName()).toEqual({ gadgets: 2 });
    resolve();
    await a;
    expect(pendingWarmups()).toBe(1);
    reject(new Error('lost context'));
    expect(await b).toBe('caught');
    expect(pendingWarmups()).toBe(0);
    expect(warmupStats().done).toEqual({ gadgets: 2 });
  });

  it('stops counting a promise that never settles after the timeout', () => {
    vi.useFakeTimers();
    trackWarmup('gadgets', new Promise(() => undefined));
    expect(pendingWarmups()).toBe(1);
    vi.advanceTimersByTime(TRACK_TIMEOUT_MS);
    expect(pendingWarmups()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(pendingWarmups()).toBe(0);
    expect(warmupStats().done).toEqual({ gadgets: 1 });
  });

  it('does not count a main-thread stall towards the timeouts while loading', () => {
    vi.useFakeTimers();
    setWarmupLoading(true);
    registerWarmup('decals', () => 1);
    trackWarmup('gadgets', new Promise(() => undefined));
    poll(TRACK_TIMEOUT_MS / 2);
    // one long frame (the first frames with the map's lighting): no poll for a minute
    vi.advanceTimersByTime(60_000);
    expect(warmupsByName()).toEqual({ decals: 1, gadgets: 1 });
    poll(TRACK_TIMEOUT_MS / 2 - 100);
    expect(warmupsByName()).toEqual({ decals: 1, gadgets: 1 });
    poll(300); // (the source's time starts at its first poll)
    expect(warmupsByName()).toEqual({});
    expect(warmupStats().stalled).toEqual(['decals']);
    // a gap shorter than STALL_GAP_MS is time they had
    resetWarmups();
    setWarmupLoading(true);
    trackWarmup('gadgets', new Promise(() => undefined));
    for (let t = 0; t <= TRACK_TIMEOUT_MS; t += STALL_GAP_MS - 1) {
      vi.advanceTimersByTime(STALL_GAP_MS - 1);
      warmupsByName();
    }
    expect(pendingWarmups()).toBe(0);
  });

  it('counts a source whose count does not move for the timeout as stalled, while loading only', () => {
    vi.useFakeTimers();
    let vm = 2;
    registerWarmup('viewmodels', () => vm);
    registerWarmup('decals', () => 1);
    setWarmupLoading(true);
    expect(warmupsByName()).toEqual({ viewmodels: 2, decals: 1 });
    poll(TRACK_TIMEOUT_MS / 2);
    vm = 1; // moving: its time starts again
    expect(warmupsByName()).toEqual({ viewmodels: 1, decals: 1 });
    poll(TRACK_TIMEOUT_MS / 2 + 100);
    expect(warmupsByName()).toEqual({ viewmodels: 1 });
    expect(warmupStats().stalled).toEqual(['decals']);
    // a new load gives every source its full time again
    setWarmupLoading(false);
    setWarmupLoading(true);
    expect(warmupsByName()).toEqual({ viewmodels: 1, decals: 1 });
  });

  it('tells listeners when the loading screen comes or goes, once per change', () => {
    const seen: boolean[] = [];
    const off = onWarmupLoading((on) => seen.push(on));
    onWarmupLoading(() => {
      throw new Error('a broken listener does not stop the others');
    });
    setWarmupLoading(true);
    setWarmupLoading(true);
    setWarmupLoading(false);
    off();
    setWarmupLoading(true);
    expect(seen).toEqual([true, false]);
  });

  it('keeps the loading flag and the reveal snapshot for the test hook', () => {
    setWarmupLoading(true);
    expect(warmupState.loading).toBe(true);
    registerWarmup('viewmodels', () => 1);
    noteReveal({ at: 10, pending: 1, programs: 0, lighting: true });
    const s = warmupStats();
    expect(s).toMatchObject({ loading: true, pending: 1, sources: ['viewmodels'] });
    expect(s.atReveal).toEqual({
      at: 10,
      pending: 1,
      programs: 0,
      lighting: true,
      byName: { viewmodels: 1 },
    });
    resetWarmups();
    expect(warmupStats()).toMatchObject({ loading: false, pending: 0, sources: [], atReveal: undefined });
  });
});
