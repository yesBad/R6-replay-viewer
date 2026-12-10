import { afterEach, describe, expect, it } from 'vitest';
import {
  clearTimings,
  HISTORY_KEY,
  MAX_ENTRIES,
  readTimings,
  recordTimings,
  setTimingStorage,
  type TimingStorage,
} from './history';

function memory(): TimingStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

afterEach(() => setTimingStorage(undefined));

describe('load timing history', () => {
  it('keeps a moving average per key and saves it', () => {
    const s = memory();
    setTimingStorage(s);
    recordTimings({ 'map:load': 10_000 }, 1);
    expect(readTimings()['map:load']).toEqual({ ms: 10_000, n: 1, at: 1 });
    recordTimings({ 'map:load': 20_000 }, 2);
    // the second load weighs half (1 / n), later ones NEW_WEIGHT
    expect(readTimings()['map:load']).toMatchObject({ ms: 15_000, n: 2, at: 2 });
    recordTimings({ 'map:load': 15_000 }, 3);
    expect(readTimings()['map:load'].ms).toBe(15_000);
    // a fresh reader sees what was saved
    setTimingStorage(s);
    expect(readTimings()['map:load']).toMatchObject({ ms: 15_000, n: 3 });
    expect(JSON.parse(s.data.get(HISTORY_KEY) ?? '{}')['map:load'].n).toBe(3);
  });

  it('drops the least recently used keys past MAX_ENTRIES', () => {
    setTimingStorage(memory());
    for (let i = 0; i < MAX_ENTRIES + 10; i++) recordTimings({ [`map:load:${i}`]: i }, i);
    const keys = Object.keys(readTimings());
    expect(keys.length).toBe(MAX_ENTRIES);
    expect(keys).not.toContain('map:load:0');
    expect(keys).toContain(`map:load:${MAX_ENTRIES + 9}`);
  });

  it('survives storage that throws or holds garbage', () => {
    setTimingStorage({
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    });
    expect(readTimings()).toEqual({});
    expect(() => recordTimings({ 'round:parse': 500 })).not.toThrow();
    // this run still uses what it recorded
    expect(readTimings()['round:parse'].ms).toBe(500);
    expect(() => clearTimings()).not.toThrow();

    const s = memory();
    s.data.set(
      HISTORY_KEY,
      JSON.stringify({ ok: { ms: 5, n: 1, at: 1 }, bad: { ms: 'x' }, neg: { ms: -1, n: 1, at: 1 } }),
    );
    setTimingStorage(s);
    expect(Object.keys(readTimings())).toEqual(['ok']);
    s.data.set(HISTORY_KEY, '{not json');
    setTimingStorage(s);
    expect(readTimings()).toEqual({});
  });

  it('ignores invalid durations and works without any storage', () => {
    setTimingStorage(undefined);
    recordTimings({ a: Number.NaN, b: -5, c: 7 });
    expect(Object.keys(readTimings())).toEqual(['c']);
  });
});
