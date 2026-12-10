import type { AnimLibrary } from '@r6/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fallbacks } from '../diagnostics/fallbacks';
import { animLibraryGaps, recordAnimLibraryGaps } from './animGaps';

function lib(over: Partial<AnimLibrary> = {}): AnimLibrary {
  return {
    format: 'r6-anims',
    version: 6,
    builtAt: '2026-01-01T00:00:00.000Z',
    bin: 'anims.bin',
    clips: [],
    melee: [],
    ...over,
  } as AnimLibrary;
}

afterEach(() => {
  fallbacks.clear();
  vi.restoreAllMocks();
});

describe('animLibraryGaps (unit 124)', () => {
  it('names every empty section with the builder warning', () => {
    const gaps = animLibraryGaps(
      lib({
        warnings: ['melee: state machine not found (0x1234)', 'reads: 3 assets failed to read (oodle)'],
      }),
    );
    expect(gaps.map((g) => g.item)).toEqual([
      'melee',
      'locomotion',
      'DBNO and revive',
      'deaths',
      'first-person clips',
      'library reads',
    ]);
    expect(gaps[0]).toEqual({
      item: 'melee',
      fallback: 'procedural swing',
      reason: 'melee: state machine not found (0x1234)',
    });
    expect(gaps[1]?.reason).toBe('no locomotion section in the library');
    expect(gaps[5]?.reason).toBe('reads: 3 assets failed to read (oodle)');
  });

  it('a complete library has no gaps', () => {
    const one = [{}] as never[];
    const full = lib({
      melee: one,
      locomotion: one,
      actions: one,
      deaths: one,
      fp: { clips: { idle: {} }, melee: one } as unknown as AnimLibrary['fp'],
    });
    expect(animLibraryGaps(full)).toEqual([]);
    const noFpMelee = { ...full, fp: { clips: { idle: {} }, melee: [] } as unknown as AnimLibrary['fp'] };
    expect(animLibraryGaps(noFpMelee).map((g) => g.item)).toEqual(['first-person melee']);
  });

  it('records game libraries once per item and leaves the mock alone', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    recordAnimLibraryGaps(lib({ mock: true }));
    expect(fallbacks.size).toBe(0);
    recordAnimLibraryGaps(lib());
    recordAnimLibraryGaps(lib());
    expect(fallbacks.size).toBe(5);
    expect(fallbacks.list().every((e) => e.area === 'animation' && e.count === 2)).toBe(true);
    expect(console.warn).toHaveBeenCalledTimes(5);
  });
});
