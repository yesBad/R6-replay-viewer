/**
 * Tiny RPC over node worker_threads (FROZEN protocol):
 *   main → worker  { id, method, args }
 *   worker → main  { id, result } | { id, error } | { id, progress }
 * Workers are created lazily and restarted after a crash.
 *
 * Every pending call is tied to the worker it was posted to. Events from a worker only touch that
 * worker's calls, and only clear `this.worker` while it is still the current one. So a late `exit`
 * (after `terminate()`, or after the `error` of a crash) never rejects calls already sent to the
 * replacement worker, nor orphans it.
 */
import type { Worker, WorkerOptions } from 'node:worker_threads';

export type WorkerFactory = (options: WorkerOptions) => Worker;

interface Pending {
  worker: Worker;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onProgress?: (p: unknown) => void;
}

export class WorkerClient {
  private worker: Worker | undefined;
  private seq = 0;
  private pending = new Map<number, Pending>();
  /** Terminations in flight (those workers are no longer `this.worker`). */
  private stopping = new Set<Promise<void>>();

  constructor(
    readonly name: string,
    private factory: WorkerFactory,
    private options: WorkerOptions = {},
  ) {}

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = this.factory(this.options);
    w.on('message', (m: { id: number; result?: unknown; error?: string; progress?: unknown }) => {
      const p = this.pending.get(m?.id);
      if (!p || p.worker !== w) return;
      if ('progress' in m) {
        p.onProgress?.(m.progress);
        return;
      }
      this.pending.delete(m.id);
      if (m.error !== undefined) p.reject(new Error(m.error));
      else p.resolve(m.result);
    });
    w.on('error', (e: Error) => this.fail(w, e));
    w.on('exit', (code: number) => this.fail(w, this.exited(code)));
    this.worker = w;
    return w;
  }

  private exited(code: number | undefined): Error {
    return new Error(`${this.name} worker exited (${code ?? 'terminated'})`);
  }

  /** Reject the calls sent to `w`; forget `w` if it is still the current worker. */
  private fail(w: Worker, e: Error): void {
    for (const [id, p] of this.pending) {
      if (p.worker !== w) continue;
      this.pending.delete(id);
      p.reject(e);
    }
    if (this.worker === w) this.worker = undefined;
  }

  call<T>(method: string, args: unknown[] = [], onProgress?: (p: unknown) => void): Promise<T> {
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const w = this.ensure(); // a throwing factory rejects the call
      this.pending.set(id, { worker: w, resolve: resolve as (v: unknown) => void, reject, onProgress });
      try {
        w.postMessage({ id, method, args });
      } catch (e) {
        // e.g. uncloneable args: the call never reached the worker
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /**
   * Stop the current worker. The next `call()` starts a new one right away; the old worker's pending
   * calls reject when it exits, at the latest when this resolves. Also waits for terminations that are
   * still in flight, so after it resolves no worker this client replaced is still running.
   */
  async terminate(): Promise<void> {
    const w = this.worker;
    this.worker = undefined;
    const others = [...this.stopping];
    let stop: Promise<void> | undefined;
    if (w) {
      stop = (async () => {
        let code: number | undefined;
        try {
          code = await w.terminate();
        } finally {
          // normally a no-op (its `exit` already did this); covers workers that never emit `exit`
          this.fail(w, this.exited(code));
        }
      })();
      const s = stop;
      this.stopping.add(s);
      const done = () => this.stopping.delete(s);
      s.then(done, done);
    }
    await Promise.allSettled(others);
    await stop; // our own worker's terminate error (if any) still reaches the caller
  }
}
