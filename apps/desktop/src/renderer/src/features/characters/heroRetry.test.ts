import { describe, expect, it } from 'vitest';
import { HeroRetry, RETRY_BACKOFF_MS } from './heroRetry';

describe('HeroRetry (unit 145)', () => {
  it('retries a failed operator after each backoff, a bounded number of times', () => {
    const r = new HeroRetry([100, 500]);
    expect(r.due('a', 0)).toBe(false);
    r.failed('a', 0);
    expect(r.due('a', 99)).toBe(false);
    expect(r.due('a', 100)).toBe(true);
    r.failed('a', 100);
    expect(r.due('a', 599)).toBe(false);
    expect(r.due('a', 600)).toBe(true);
    expect(r.exhausted('a')).toBe(false);
    r.failed('a', 600);
    // a permanent failure is not retried again
    expect(r.due('a', 1e9)).toBe(false);
    expect(r.exhausted('a')).toBe(true);
  });

  it('a success, an eviction or a build change starts over', () => {
    const r = new HeroRetry([100]);
    r.failed('a', 0);
    r.failed('b', 0);
    r.succeeded('a');
    expect(r.due('a', 1000)).toBe(false);
    r.failed('a', 0);
    r.forget('a');
    expect(r.due('a', 1000)).toBe(false);
    expect(r.due('b', 1000)).toBe(true);
    r.forget();
    expect(r.due('b', 1000)).toBe(false);
  });

  it("waits longer than the main process's extraction cooldown (60 s) before the first retry", () => {
    expect(RETRY_BACKOFF_MS[0]).toBeGreaterThan(60_000);
  });
});
