/**
 * Tiny RPC over node worker_threads (FROZEN protocol):
 *   main → worker  { id, method, args }
 *   worker → main  { id, result } | { id, error } | { id, progress }
 * Workers are created lazily and restarted after a crash.
 */
import type { Worker, WorkerOptions } from 'node:worker_threads';

export type WorkerFactory = (options: WorkerOptions) => Worker;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onProgress?: (p: unknown) => void;
}

export class WorkerClient {
  private worker: Worker | undefined;
  private seq = 0;
  private pending = new Map<number, Pending>();

  constructor(
    readonly name: string,
    private factory: WorkerFactory,
    private options: WorkerOptions = {},
  ) {}

  private ensure(): Worker {
    if (this.worker) return this.worker;
    const w = this.factory(this.options);
    w.on('message', (m: { id: number; result?: unknown; error?: string; progress?: unknown }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      if ('progress' in m) {
        p.onProgress?.(m.progress);
        return;
      }
      this.pending.delete(m.id);
      if (m.error !== undefined) p.reject(new Error(m.error));
      else p.resolve(m.result);
    });
    const fail = (e: Error) => {
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
      this.worker = undefined;
    };
    w.on('error', fail);
    w.on('exit', (code) => fail(new Error(`${this.name} worker exited (${code})`)));
    this.worker = w;
    return w;
  }

  call<T>(method: string, args: unknown[] = [], onProgress?: (p: unknown) => void): Promise<T> {
    const id = ++this.seq;
    const w = this.ensure();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
      w.postMessage({ id, method, args });
    });
  }

  async terminate(): Promise<void> {
    const w = this.worker;
    this.worker = undefined;
    if (w) await w.terminate();
  }
}
