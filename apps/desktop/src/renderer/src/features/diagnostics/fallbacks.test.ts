import { afterEach, describe, expect, it, vi } from 'vitest';
import { fallbacks, muteFallbacks, recordFallback } from './fallbacks';

afterEach(() => {
  muteFallbacks(false);
  fallbacks.clear();
  vi.restoreAllMocks();
});

describe('renderer fallback registry (unit 124)', () => {
  it('logs a new entry once and counts repeats', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    recordFallback('sound', 'sound map', 'no game sound', new Error('no bank\n  at x'));
    recordFallback('sound', 'sound map', 'no game sound', 'later reason');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[fallback] sound: sound map → no game sound (no bank)');
    expect(fallbacks.list()).toMatchObject([{ count: 2, reason: 'no bank' }]);
  });

  it('a mock launch mutes recording and drops what came before', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    recordFallback('weapons', 'rifle (third person)', 'proxy gun');
    muteFallbacks(true);
    expect(fallbacks.size).toBe(0);
    recordFallback('weapons', 'rifle (third person)', 'proxy gun');
    expect(fallbacks.size).toBe(0);
    muteFallbacks(false);
    recordFallback('weapons', 'rifle (third person)', 'proxy gun');
    expect(fallbacks.size).toBe(1);
  });
});
