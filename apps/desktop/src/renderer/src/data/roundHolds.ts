/**
 * Renderer side of round load cancellation (unit 97).
 *
 * Every view that shows a round holds its key (`hold(key)`, released on unmount or when the view moves to another
 * round). Every `library:getRound` the renderer sends goes through `load(key, run)`, which gives it a handle.
 * When a key has no holder left while its request is still pending — Back during the load, a round switch, the
 * player closing — the request is released: `release(handle)` (→ `library:releaseRound`, main stops the parse
 * when nothing else waits for it) and `dropped(key, promise)` (the caller forgets the cached promise and the
 * round's load signal), so opening the round again starts a fresh request with fresh progress.
 *
 * The check runs `graceMs` (default 0: the next task) after the last holder left, so a StrictMode remount or a
 * remount of the same round (Retry) keeps the request.
 *
 * Unit 146: a finished request is not released, but its result is not cached for the whole session either. The
 * last `keepIdle` (default 2) finished rounds no view holds stay (re-opening the round just closed, the next
 * round a warm-up fetched); an older one is evicted (`evicted(key)`: the caller forgets the cached promise), so
 * a session of many opens holds at most that many rounds' tracks besides the ones on screen.
 */

export interface RoundHoldDeps {
  /** Tell main the request `handle` is no longer wanted. */
  release(handle: string): void;
  /** A pending request for `key` was released: forget its promise and its load signal. */
  dropped(key: string, promise: Promise<unknown>): void;
  /** Unit 146: a finished round no view held was pushed out of the idle cache: forget its promise. */
  evicted?(key: string, promise: Promise<unknown>): void;
  graceMs?: number;
  /** Unit 146: finished rounds kept while no view holds them (most recent first; default 2). */
  keepIdle?: number;
}

interface Pending {
  handle: string;
  promise: Promise<unknown>;
  released: boolean;
}

export class RoundHolds {
  private holders = new Map<string, number>();
  private pending = new Map<string, Pending>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private seq = 0;
  /** Unit 146: fulfilled requests by key (the promise the caller caches). */
  private finished = new Map<string, Promise<unknown>>();
  /** Unit 146: finished keys no view holds, oldest first. */
  private idle = new Set<string>();
  private trimTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly d: RoundHoldDeps) {}

  /** A view shows round `key`; call the returned function when it stops (idempotent). */
  hold(key: string): () => void {
    this.holders.set(key, (this.holders.get(key) ?? 0) + 1);
    this.idle.delete(key);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.holders.get(key) ?? 1) - 1;
      if (n > 0) {
        this.holders.set(key, n);
        return;
      }
      this.holders.delete(key);
      this.schedule(key);
      if (this.finished.has(key)) this.markIdle(key);
    };
  }

  /**
   * Run a request for `key` with a fresh handle. `released()` tells the request, when it settles, whether it
   * was released meanwhile (then its outcome is nobody's: no error or done signal).
   */
  load<T>(key: string, run: (handle: string, released: () => boolean) => Promise<T>): Promise<T> {
    const handle = `r${Date.now().toString(36)}-${(++this.seq).toString(36)}`;
    const entry: Pending = { handle, promise: Promise.resolve(), released: false };
    const p = run(handle, () => entry.released).finally(() => {
      if (this.pending.get(key) === entry) this.pending.delete(key);
    });
    entry.promise = p;
    this.pending.set(key, entry);
    // unit 146: a fulfilled request joins the finished ones (idle at once when no view holds it)
    p.then(
      () => {
        if (entry.released) return;
        this.finished.set(key, p);
        this.idle.delete(key);
        if (!this.holders.get(key)) this.markIdle(key);
      },
      () => undefined,
    );
    // a request nobody holds (yet) is checked too: the view may already be gone
    if (!this.holders.get(key)) this.schedule(key);
    return p;
  }

  /** Unit 146: finished rounds no view holds, oldest first (tests). */
  idleKeys(): string[] {
    return [...this.idle];
  }

  private markIdle(key: string): void {
    this.idle.delete(key);
    this.idle.add(key);
    // after `graceMs` like a release: a view that moves to an idle round in the same commit (its old round's
    // cleanup runs first) holds the new one before anything is evicted
    if (this.trimTimer !== undefined) return;
    this.trimTimer = setTimeout(() => {
      this.trimTimer = undefined;
      this.trimIdle();
    }, this.d.graceMs ?? 0);
  }

  private trimIdle(): void {
    const keep = Math.max(0, this.d.keepIdle ?? 2);
    for (const k of this.idle) {
      if (this.idle.size <= keep) break;
      this.idle.delete(k);
      const p = this.finished.get(k);
      this.finished.delete(k);
      if (p) this.d.evicted?.(k, p);
    }
  }

  /** Whether a request for `key` is pending (not released, not settled). */
  isPending(key: string): boolean {
    return this.pending.has(key);
  }

  private schedule(key: string): void {
    if (this.timers.has(key)) return;
    const t = setTimeout(() => {
      this.timers.delete(key);
      if (this.holders.get(key)) return;
      const e = this.pending.get(key);
      if (!e) return;
      this.pending.delete(key);
      e.released = true;
      this.d.dropped(key, e.promise);
      this.d.release(e.handle);
    }, this.d.graceMs ?? 0);
    this.timers.set(key, t);
  }
}
