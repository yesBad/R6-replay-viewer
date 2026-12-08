/**
 * The download queue (unit 75): one DepotDownloader job at a time, separate from the asset job runner.
 *
 *  - FIFO, concurrency 1; submitting a request whose dedupe key (build + scope) is already queued or running
 *    returns that job instead of a second one
 *  - cancel: a queued job is dropped; a running job's AbortSignal fires (the runner kills the tool) and the job
 *    ends `cancelled` once its run returns
 *  - progress: `onProgress(job)` at most every `progressIntervalMs` (250 ms) per job, with a trailing update;
 *    state changes are sent at once and also fire `onChange` (the service re-emits `depot:status`)
 *  - errors: the job ends `error` with the message (and `missing` when the error names what is missing)
 */
import type {
  DepotDownloadRequest,
  DepotJob,
  DepotJobState,
  GameBuildKey,
  ReplayBuildNeed,
} from '@r6/shared';

export type DepotMissing = NonNullable<ReplayBuildNeed['missing']>;

/** A job failure that names what is missing (`login`, `manifest`, `tool`, …). */
export class DepotJobError extends Error {
  constructor(
    message: string,
    readonly missing?: DepotMissing,
  ) {
    super(message);
    this.name = 'DepotJobError';
  }
}

export class DepotCancelledError extends Error {
  constructor(jobId: string) {
    super(`job ${jobId} cancelled`);
    this.name = 'DepotCancelledError';
  }
}

export interface DepotTask {
  readonly jobId: string;
  readonly req: DepotDownloadRequest;
  readonly signal: AbortSignal;
  /** Current job record (read-only snapshot). */
  job(): DepotJob;
  /** Update fields; state changes (and `force`) are emitted at once, the rest throttled. */
  update(patch: Partial<Omit<DepotJob, 'jobId' | 'updatedAt'>>, force?: boolean): void;
  /** Throws DepotCancelledError when the job was cancelled. */
  checkCancelled(): void;
}

export interface DepotQueueOptions {
  run(task: DepotTask): Promise<void>;
  onProgress?(job: DepotJob): void;
  /** Any state change (queued, running phases, end) or job list change. */
  onChange?(): void;
  /** Redacts messages before they reach a job record (the Steam username). */
  redact?(text: string): string;
  progressIntervalMs?: number;
  /** Finished jobs kept in `jobs()` (default 20). */
  historyLimit?: number;
  now?(): number;
}

interface Entry {
  job: DepotJob;
  req: DepotDownloadRequest;
  dedupe: string;
  controller: AbortController;
  done: Promise<DepotJob>;
  resolve(j: DepotJob): void;
  lastEmit: number;
  trailing?: ReturnType<typeof setTimeout>;
  order: number;
}

const ENDED: ReadonlySet<DepotJobState> = new Set(['done', 'error', 'cancelled']);

export function isJobEnded(state: DepotJobState): boolean {
  return ENDED.has(state);
}

export class DepotQueue {
  private entries = new Map<string, Entry>();
  private pending: Entry[] = [];
  private running: Entry | undefined;
  private pumping = false;
  private seq = 0;
  private readonly interval: number;
  private readonly history: number;

  constructor(private readonly o: DepotQueueOptions) {
    this.interval = o.progressIntervalMs ?? 250;
    this.history = o.historyLimit ?? 20;
  }

  submit(
    req: DepotDownloadRequest,
    info: { buildKey: GameBuildKey; dedupe: string; season?: string },
  ): { jobId: string; deduped: boolean } {
    for (const e of [this.running, ...this.pending])
      if (e && !isJobEnded(e.job.state) && !e.controller.signal.aborted && e.dedupe === info.dedupe) {
        // a forced re-check joins a queued job (it absorbs `force`) but not one that is already running
        if (!req.force || e.req.force || e !== this.running) {
          if (req.force && !e.req.force) e.req = { ...e.req, force: true };
          return { jobId: e.job.jobId, deduped: true };
        }
      }
    const now = this.now();
    const jobId = `depot-${now.toString(36)}-${(++this.seq).toString(36)}`;
    let resolve!: (j: DepotJob) => void;
    const done = new Promise<DepotJob>((r) => {
      resolve = r;
    });
    const entry: Entry = {
      job: {
        jobId,
        buildKey: info.buildKey,
        season: info.season ?? req.season,
        scope: req.scope,
        worldId: req.worldId,
        state: 'queued',
        bytesDone: 0,
        bytesTotal: 0,
        filesDone: 0,
        filesTotal: 0,
        updatedAt: now,
      },
      req: { ...req },
      dedupe: info.dedupe,
      controller: new AbortController(),
      done,
      resolve,
      lastEmit: 0,
      order: this.seq,
    };
    this.entries.set(jobId, entry);
    this.pending.push(entry);
    this.emit(entry, true);
    this.o.onChange?.();
    queueMicrotask(() => void this.pump());
    return { jobId, deduped: false };
  }

  /** Cancel a queued or running job; false when unknown or already ended. */
  cancel(jobId: string): boolean {
    const e = this.entries.get(jobId);
    if (!e || isJobEnded(e.job.state)) return false;
    if (e.controller.signal.aborted) return true;
    e.controller.abort(new DepotCancelledError(jobId));
    if (e !== this.running) {
      this.pending = this.pending.filter((p) => p !== e);
      this.finish(e, 'cancelled');
    } else {
      e.job.message = 'cancelling…';
      this.emit(e, true);
    }
    return true;
  }

  /** Cancel every active job of a build and wait until they have ended. */
  async cancelBuild(buildKey: GameBuildKey): Promise<void> {
    const hit = [...this.entries.values()].filter(
      (e) => e.job.buildKey === buildKey && !isJobEnded(e.job.state),
    );
    for (const e of hit) this.cancel(e.job.jobId);
    await Promise.all(hit.map((e) => e.done));
  }

  waitFor(jobId: string): Promise<DepotJob> {
    const e = this.entries.get(jobId);
    if (!e) return Promise.reject(new Error(`unknown depot job ${jobId}`));
    return e.done;
  }

  get(jobId: string): DepotJob | undefined {
    const e = this.entries.get(jobId);
    return e ? { ...e.job } : undefined;
  }

  /** Running job first, then queued (FIFO), then the most recent finished ones. */
  jobs(): DepotJob[] {
    const active = [this.running, ...this.pending].filter((e): e is Entry => !!e && !isJobEnded(e.job.state));
    const ended = [...this.entries.values()]
      .filter((e) => isJobEnded(e.job.state))
      .sort((a, b) => b.job.updatedAt - a.job.updatedAt || b.order - a.order);
    return [...active, ...ended].map((e) => ({ ...e.job }));
  }

  hasActive(): boolean {
    return (!!this.running && !isJobEnded(this.running.job.state)) || this.pending.length > 0;
  }

  // ── internals ──

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (let next = this.pending.shift(); next; next = this.pending.shift()) {
        this.running = next;
        await this.execute(next);
        this.running = undefined;
      }
    } finally {
      this.pumping = false;
      this.running = undefined;
    }
  }

  private async execute(e: Entry): Promise<void> {
    const signal = e.controller.signal;
    const task: DepotTask = {
      jobId: e.job.jobId,
      req: e.req,
      signal,
      job: () => ({ ...e.job }),
      update: (patch, force) => {
        if (isJobEnded(e.job.state) || signal.aborted) return;
        const stateChanged = patch.state !== undefined && patch.state !== e.job.state;
        if (patch.message !== undefined) patch = { ...patch, message: this.redact(patch.message) };
        Object.assign(e.job, patch);
        this.emit(e, stateChanged || !!force);
        if (stateChanged) this.o.onChange?.();
      },
      checkCancelled: () => {
        if (signal.aborted) throw new DepotCancelledError(e.job.jobId);
      },
    };
    e.job.startedAt = this.now();
    try {
      task.checkCancelled();
      await this.o.run(task);
      if (signal.aborted) throw new DepotCancelledError(e.job.jobId);
      this.finish(e, 'done');
    } catch (err) {
      if (signal.aborted || err instanceof DepotCancelledError) this.finish(e, 'cancelled');
      else {
        const msg = err instanceof Error ? err.message : String(err);
        const missing = err instanceof DepotJobError ? err.missing : undefined;
        this.finish(e, 'error', msg.split('\n')[0].trim() || 'download failed', missing);
      }
    }
  }

  private finish(e: Entry, state: DepotJobState, error?: string, missing?: DepotMissing): void {
    if (e.trailing) clearTimeout(e.trailing);
    e.trailing = undefined;
    e.job.state = state;
    if (state === 'error') {
      e.job.error = this.redact(error ?? 'download failed');
      e.job.message = e.job.error;
      if (missing) e.job.missing = missing;
    } else if (state === 'cancelled') e.job.message = 'cancelled';
    else if (state === 'done') {
      e.job.error = undefined;
      if (e.job.filesTotal > 0) e.job.filesDone = e.job.filesTotal;
      if (e.job.bytesTotal > 0) e.job.bytesDone = e.job.bytesTotal;
    }
    this.emit(e, true);
    e.resolve({ ...e.job });
    this.trim();
    this.o.onChange?.();
  }

  private emit(e: Entry, force: boolean): void {
    const now = this.now();
    e.job.updatedAt = now;
    if (!this.o.onProgress) return;
    const wait = this.interval - (now - e.lastEmit);
    if (!force && wait > 0) {
      e.trailing ??= setTimeout(() => {
        e.trailing = undefined;
        if (!isJobEnded(e.job.state)) this.emit(e, true);
      }, wait);
      return;
    }
    if (e.trailing) clearTimeout(e.trailing);
    e.trailing = undefined;
    e.lastEmit = now;
    this.o.onProgress({ ...e.job });
  }

  private trim(): void {
    const ended = [...this.entries.values()]
      .filter((e) => isJobEnded(e.job.state))
      .sort((a, b) => a.job.updatedAt - b.job.updatedAt || a.order - b.order);
    for (const e of ended.slice(0, Math.max(0, ended.length - this.history)))
      this.entries.delete(e.job.jobId);
  }

  private redact(s: string): string {
    return this.o.redact ? this.o.redact(s) : s;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }
}
