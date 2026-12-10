/**
 * Unit 145: bounded retries of operator models that failed (pure, no three.js).
 *
 * Before this unit an operator whose models failed (the main process could not extract it, its manifest or one
 * of its GLB files did not load) kept its stand-in, or its failed parts, for as long as the build stayed the same.
 * Now a round that opens after a backoff loads it again: after the first failure RETRY_BACKOFF_MS[0], after the
 * second RETRY_BACKOFF_MS[1], and after RETRY_BACKOFF_MS.length retries no more (a permanent failure is not
 * hammered). The first backoff is longer than the main process's own extraction cooldown (60 s,
 * `failureCooldownMs`), so a retried extraction really runs again. A success forgets the hero's failures; a build
 * change or the hero's eviction starts it over.
 */

export const RETRY_BACKOFF_MS: readonly number[] = [90_000, 300_000];

interface Failure {
  /** Failed loads so far. */
  count: number;
  /** When the last one ended. */
  at: number;
}

export class HeroRetry {
  private readonly failures = new Map<string, Failure>();

  constructor(private readonly backoffMs: readonly number[] = RETRY_BACKOFF_MS) {}

  /** A load of `hero` ended with failures (the whole operator, or some of its files). */
  failed(hero: string, now: number): void {
    const f = this.failures.get(hero);
    this.failures.set(hero, { count: (f?.count ?? 0) + 1, at: now });
  }

  /** A load of `hero` ended without failures. */
  succeeded(hero: string): void {
    this.failures.delete(hero);
  }

  /** `hero` failed before and its next retry is due: its backoff passed and retries are left. */
  due(hero: string, now: number): boolean {
    const f = this.failures.get(hero);
    if (!f) return false;
    const wait = this.backoffMs[f.count - 1];
    return wait !== undefined && now - f.at >= wait;
  }

  /** `hero` failed as often as it may: no retry is left. */
  exhausted(hero: string): boolean {
    const f = this.failures.get(hero);
    return !!f && f.count > this.backoffMs.length;
  }

  /** Forget `hero` (evicted), or every hero (the build changed). */
  forget(hero?: string): void {
    if (hero === undefined) this.failures.clear();
    else this.failures.delete(hero);
  }
}
