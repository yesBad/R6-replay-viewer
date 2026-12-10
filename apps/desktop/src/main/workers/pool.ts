/**
 * A small pool of worker threads for calls that can be cancelled (unit 97): the round parses and round cache
 * decodes of the library.
 *
 * Each call runs alone on one worker, so cancelling it (`signal`) terminates that worker at once — the CPU
 * stops and the worker's memory (a parse holds the 30–90 MB frame stream) is freed — without touching any
 * other call. The shared `parse` worker could not do that: it also runs the library's match summaries.
 *
 *  - at most `max` calls run at once (default 2: the user's round next to a background warm-up parse); more
 *    wait in FIFO order, and a waiting call that is cancelled just leaves the line
 *  - a finished worker stays warm for the next call (at most `maxIdle`, default 1) and is terminated after
 *    `idleMs` without use (default 120 s), so an idle app does not keep a parse isolate around
 *  - `warm()` starts the idle worker ahead of a likely call (the user opened a match), so the first round
 *    of a session does not pay the worker start-up
 *
 * Calls use the WorkerClient RPC (client.ts), so a worker crash rejects its call like before.
 */
import { raceAbort, throwIfAborted } from './abort';
import { WorkerClient, type WorkerFactory } from './client';

export interface WorkerPoolOptions {
  /** Calls running at once (default 2). */
  max?: number;
  /** Finished workers kept for the next call (default 1). */
  maxIdle?: number;
  /** An idle worker is terminated after this long without a call (default 120 000 ms; 0 = never). */
  idleMs?: number;
}

export interface PoolCallOptions {
  onProgress?: (p: unknown) => void;
  /** Cancels the call: it rejects with CancelledError and its worker is terminated. */
  signal?: AbortSignal;
}

interface Idle {
  client: WorkerClient;
  timer?: ReturnType<typeof setTimeout>;
}

export class WorkerPool {
  private idle: Idle[] = [];
  private busy = new Set<WorkerClient>();
  /** Slots in use (running calls). */
  private active = 0;
  /** Calls waiting for a slot; a finishing call hands its slot to the first one. */
  private queue: (() => void)[] = [];
  private warmingClient: WorkerClient | undefined;
  private seq = 0;
  private disposed = false;
  /** Counters for tests and logs. */
  readonly counts = { spawned: 0, calls: 0, aborted: 0, terminated: 0 };

  constructor(
    readonly name: string,
    private readonly factory: WorkerFactory,
    private readonly o: WorkerPoolOptions = {},
  ) {}

  private get max(): number {
    return Math.max(1, this.o.max ?? 2);
  }

  get stats(): { busy: number; idle: number; waiting: number; warming: boolean } {
    return {
      busy: this.busy.size,
      idle: this.idle.length,
      waiting: this.queue.length,
      warming: !!this.warmingClient,
    };
  }

  private spawn(): WorkerClient {
    this.counts.spawned++;
    return new WorkerClient(`${this.name}#${++this.seq}`, this.factory);
  }

  private kill(client: WorkerClient): void {
    this.counts.terminated++;
    void client.terminate().catch(() => undefined);
  }

  /** An idle worker, the one being warmed, or a new one. */
  private takeClient(): WorkerClient {
    const it = this.idle.pop();
    if (it) {
      if (it.timer) clearTimeout(it.timer);
      return it.client;
    }
    const w = this.warmingClient;
    if (w) {
      // its ping is ahead of this call on the same worker; the call just follows it
      this.warmingClient = undefined;
      return w;
    }
    return this.spawn();
  }

  private putIdle(client: WorkerClient): void {
    if (this.disposed || this.idle.length >= (this.o.maxIdle ?? 1)) {
      this.kill(client);
      return;
    }
    const it: Idle = { client };
    const ms = this.o.idleMs ?? 120_000;
    if (ms > 0) {
      it.timer = setTimeout(() => {
        const i = this.idle.indexOf(it);
        if (i < 0) return;
        this.idle.splice(i, 1);
        this.kill(client);
      }, ms);
      it.timer.unref?.();
    }
    this.idle.push(it);
  }

  /** Take a slot, waiting in line when all are in use; leaving the line on abort. */
  private async acquire(signal: AbortSignal | undefined): Promise<void> {
    if (this.active < this.max && !this.queue.length) {
      this.active++;
      return;
    }
    let wake!: () => void;
    const turn = new Promise<void>((resolve) => {
      wake = resolve;
      this.queue.push(wake);
    });
    await raceAbort(turn, signal, () => {
      const i = this.queue.indexOf(wake);
      if (i >= 0) this.queue.splice(i, 1);
      else this.release(); // woken in the same tick as the abort: give the handed-over slot back
    });
  }

  /** Hand the slot to the next waiting call, or free it. */
  private release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.active--;
  }

  async call<T>(method: string, args: unknown[] = [], opts: PoolCallOptions = {}): Promise<T> {
    const { signal, onProgress } = opts;
    if (this.disposed) throw new Error(`${this.name} pool disposed`);
    throwIfAborted(signal);
    await this.acquire(signal);
    let client: WorkerClient | undefined;
    let aborted = false;
    try {
      throwIfAborted(signal);
      if (this.disposed) throw new Error(`${this.name} pool disposed`);
      const c = this.takeClient();
      client = c;
      this.busy.add(c);
      this.counts.calls++;
      // a cancelled call's worker may still post progress until it exits: never past the cancel
      const progress = onProgress && ((p: unknown) => !aborted && onProgress(p));
      return await raceAbort(c.call<T>(method, args, progress), signal, () => {
        aborted = true;
        this.counts.aborted++;
        this.kill(c);
      });
    } finally {
      if (client) {
        this.busy.delete(client);
        if (!aborted) this.putIdle(client);
      }
      this.release();
    }
  }

  /** Start a worker ahead of a likely call (no-op when one is idle, busy or already starting). */
  warm(): void {
    if (this.disposed || this.idle.length || this.busy.size || this.warmingClient) return;
    const c = this.spawn();
    this.warmingClient = c;
    c.call('ping').then(
      () => {
        if (this.warmingClient !== c) return; // a call took it
        this.warmingClient = undefined;
        this.putIdle(c);
      },
      () => {
        if (this.warmingClient !== c) return;
        this.warmingClient = undefined;
        this.kill(c);
      },
    );
  }

  /** Terminate every worker; later calls fail. */
  async terminate(): Promise<void> {
    this.disposed = true;
    const all = [...this.idle.map((i) => i.client), ...this.busy];
    if (this.warmingClient) all.push(this.warmingClient);
    this.warmingClient = undefined;
    for (const i of this.idle) if (i.timer) clearTimeout(i.timer);
    this.idle = [];
    await Promise.allSettled(all.map((c) => c.terminate()));
  }
}
