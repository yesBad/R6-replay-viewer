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
 * remount of the same round (Retry) keeps the request. Finished requests are never released: their result stays
 * cached like before.
 */

export interface RoundHoldDeps {
  /** Tell main the request `handle` is no longer wanted. */
  release(handle: string): void;
  /** A pending request for `key` was released: forget its promise and its load signal. */
  dropped(key: string, promise: Promise<unknown>): void;
  graceMs?: number;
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

  constructor(private readonly d: RoundHoldDeps) {}

  /** A view shows round `key`; call the returned function when it stops (idempotent). */
  hold(key: string): () => void {
    this.holders.set(key, (this.holders.get(key) ?? 0) + 1);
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
    // a request nobody holds (yet) is checked too: the view may already be gone
    if (!this.holders.get(key)) this.schedule(key);
    return p;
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
