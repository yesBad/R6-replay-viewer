/**
 * Serial, priority-ordered job queue over an executor (the extract worker in production, a fake in tests).
 *
 *  - one job runs at a time (the extract worker holds a single `Forge`)
 *  - higher `priority` first, FIFO within a priority; `after` holds a job until its dependency settles
 *  - dedupe: submitting a (kind, key) that is already queued/running returns the existing job
 *  - cancel: queued jobs are dropped; a running job is aborted through `executor.cancel` (the worker is
 *    terminated) and the next job only starts once that has completed
 *  - progress: `onProgress` gets ExtractionProgress events (throttled per job, state changes always sent)
 *  - errors: the job ends in `error` with the message; transient failures (worker crash) are retried
 */
import type { ExtractionProgress, JobKind, JobPhase, JobRequest } from '@r6/shared';

/** Progress as posted by the worker (`JobContext.progress`). */
export interface WorkerProgress {
  phase?: string;
  done?: number;
  total?: number;
  message?: string;
}

export interface RunnableJob {
  jobId: string;
  req: JobRequest;
  /** 1-based attempt number. */
  attempt: number;
  /** Aborted when the job is cancelled — executors must not start work (or write output) after that. */
  signal: AbortSignal;
}

export interface JobExecutor {
  run(job: RunnableJob, onProgress: (p: WorkerProgress) => void): Promise<unknown>;
  /** Abort the running job. The runner waits for this before starting the next job. */
  cancel(job: RunnableJob): Promise<void>;
}

export interface JobRecord {
  jobId: string;
  kind: JobKind;
  key?: string;
  /** Game build the job reads (unit 77); undefined = the live install. */
  buildKey?: string;
  req: JobRequest;
  state: JobPhase;
  priority: number;
  /** jobId this job waits for. */
  after?: string;
  phase: string;
  done: number;
  total: number;
  message?: string;
  error?: string;
  attempts: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  result?: unknown;
}

export interface JobHandle {
  jobId: string;
  /** True when an identical queued/running job was reused. */
  deduped: boolean;
  /** Resolves with the job result; rejects with the job error or a JobCancelledError. */
  promise: Promise<unknown>;
}

export interface SubmitOptions {
  priority?: number;
  /** Do not start before this job has finished; fail if it fails. */
  after?: string;
}

export class JobCancelledError extends Error {
  constructor(jobId: string) {
    super(`job ${jobId} cancelled`);
    this.name = 'JobCancelledError';
  }
}

export interface JobRunnerOptions {
  executor: JobExecutor;
  onProgress?: (p: ExtractionProgress, job: JobRecord) => void;
  /** Called on every state transition (queued → running → done/error/cancelled). */
  onStateChange?: (job: JobRecord) => void;
  /** Worker log lines (progress messages with phase 'log'); they never touch the job's progress. */
  onLog?: (job: JobRecord, message: string) => void;
  /** Automatic retries for transient failures (default 1). */
  maxRetries?: number;
  /** Which errors are worth retrying (default: the worker died). */
  isTransient?: (e: Error) => boolean;
  retryDelayMs?: number;
  /** Minimum interval between progress events per job (default 100 ms). */
  progressIntervalMs?: number;
  /** Finished jobs kept for status/inspection (default 64). */
  historyLimit?: number;
  now?: () => number;
}

interface Internal extends JobRecord {
  promise: Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  cancelRequested: boolean;
  /** Set by `preempt`: the cancelled run goes back to the queue instead of finishing. */
  requeue?: boolean;
  controller: AbortController;
  abortRun?: (e: Error) => void;
  /** Submission order (FIFO tie-break). */
  order: number;
  lastEmit: number;
  trailing?: ReturnType<typeof setTimeout>;
}

const ACTIVE: ReadonlySet<JobPhase> = new Set(['queued', 'running']);
const TRANSIENT = /worker exited|worker crashed|terminated/i;

/**
 * Identity of a job: `kind:build:key` (unit 77). The live install (`buildKey` omitted or `live`) is `live`, so
 * the same asset of two game builds is two jobs, and the same asset of one build is one.
 */
export function dedupeKey(req: Pick<JobRequest, 'kind' | 'key' | 'buildKey'>): string {
  const build = req.buildKey && req.buildKey !== 'live' ? req.buildKey : 'live';
  return `${req.kind}:${build}:${req.key ?? ''}`;
}

function errorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // worker errors carry "message\nstack" — keep the first line for display
  return msg.split('\n')[0].trim() || 'unknown error';
}

export class JobRunner {
  private jobs = new Map<string, Internal>();
  private queue: Internal[] = [];
  private running: Internal | undefined;
  private cancelling: Promise<void> | undefined;
  private pumping = false;
  private pumpScheduled = false;
  private seq = 0;
  private idleWaiters: (() => void)[] = [];
  private readonly o: Required<Omit<JobRunnerOptions, 'onProgress' | 'onStateChange' | 'onLog'>> &
    Pick<JobRunnerOptions, 'onProgress' | 'onStateChange' | 'onLog'>;

  constructor(opts: JobRunnerOptions) {
    this.o = {
      maxRetries: 1,
      isTransient: (e) => TRANSIENT.test(e.message),
      retryDelayMs: 500,
      progressIntervalMs: 100,
      historyLimit: 64,
      now: () => Date.now(),
      ...opts,
    };
  }

  /**
   * Queue a job, or join the identical active one: a queued duplicate absorbs a higher priority / force;
   * a running duplicate is joined unless this request forces a rebuild the running job won't do.
   */
  submit(req: JobRequest, opts: SubmitOptions = {}): JobHandle {
    const priority = opts.priority ?? 0;
    const key = dedupeKey(req);
    const queued = this.queue.find((j) => dedupeKey(j) === key);
    if (queued) {
      if (priority > queued.priority) queued.priority = priority;
      if (req.force && !queued.req.force) queued.req = { ...queued.req, force: true };
      return { jobId: queued.jobId, deduped: true, promise: queued.promise };
    }
    const run = this.running;
    if (run && ACTIVE.has(run.state) && !run.cancelRequested && dedupeKey(run) === key) {
      if (!req.force || run.req.force) {
        // a joined running job keeps the higher priority (so `preempt` leaves demanded work alone)
        if (priority > run.priority) run.priority = priority;
        return { jobId: run.jobId, deduped: true, promise: run.promise };
      }
    }
    const jobId = `job-${this.o.now().toString(36)}-${(++this.seq).toString(36)}`;
    let resolve!: (v: unknown) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    promise.catch(() => undefined); // callers that don't await must not cause unhandled rejections
    const job: Internal = {
      jobId,
      kind: req.kind,
      key: req.key,
      buildKey: req.buildKey && req.buildKey !== 'live' ? req.buildKey : undefined,
      req: { ...req },
      state: 'queued',
      priority,
      after: opts.after,
      phase: 'queued',
      done: 0,
      total: 0,
      attempts: 0,
      createdAt: this.o.now(),
      promise,
      resolve,
      reject,
      cancelRequested: false,
      controller: new AbortController(),
      order: this.seq,
      lastEmit: 0,
    };
    this.jobs.set(jobId, job);
    this.queue.push(job);
    this.transition(job);
    this.schedulePump();
    return { jobId, deduped: false, promise };
  }

  /** Cancel a queued or running job. Returns false when the job is unknown or already finished. */
  cancel(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || !ACTIVE.has(job.state)) return false;
    job.controller.abort();
    if (job.state === 'queued') {
      this.queue = this.queue.filter((j) => j !== job);
      this.finish(job, 'cancelled', undefined, new JobCancelledError(jobId));
      this.schedulePump(); // dependants of this job must now fail
      return true;
    }
    if (job.cancelRequested) return true;
    job.cancelRequested = true;
    job.message = 'cancelling…';
    this.emitProgress(job, true);
    const run: RunnableJob = {
      jobId: job.jobId,
      req: job.req,
      attempt: job.attempts,
      signal: job.controller.signal,
    };
    const prev = this.cancelling ?? Promise.resolve();
    this.cancelling = prev
      .then(() => this.o.executor.cancel(run))
      .catch(() => undefined)
      .then(() => undefined);
    job.abortRun?.(new JobCancelledError(jobId));
    return true;
  }

  /**
   * Stop the running job and put it back in the queue (same job id and promise, so waiters keep waiting):
   * more urgent work queued behind it runs first. The executor run is cancelled like `cancel` (the worker
   * is terminated); the job later runs again from the start. Returns false unless `jobId` is running.
   */
  preempt(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job !== this.running || job.state !== 'running' || job.cancelRequested) return false;
    job.requeue = true;
    this.cancel(jobId);
    return true;
  }

  /**
   * Lower an active job's priority (unit 97: a job nobody waits for any more keeps running as cache warm-up, so
   * newer demand is no longer held behind it). A later submit of the same job raises it again. Returns false
   * unless the job is queued or running.
   */
  demote(jobId: string, priority: number): boolean {
    const job = this.jobs.get(jobId);
    if (!job || !ACTIVE.has(job.state)) return false;
    if (priority < job.priority) job.priority = priority;
    return true;
  }

  /** True while a cancel of the running job is settling (unit 97: not cancelled, nor logged, twice). */
  isCancelling(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    return !!job && ACTIVE.has(job.state) && job.cancelRequested;
  }

  /** Cancel every active job matching the predicate; resolves when they have all settled. */
  async cancelWhere(pred: (job: JobRecord) => boolean): Promise<void> {
    const hit = this.active().filter(pred) as Internal[];
    for (const j of hit) this.cancel(j.jobId);
    await Promise.allSettled(hit.map((j) => j.promise));
    await this.cancelling;
  }

  get(jobId: string): JobRecord | undefined {
    return this.jobs.get(jobId);
  }

  /** The queued/running job for (kind, key) of a game build (default: the live install), if any. */
  findActive(kind: JobKind, key?: string, buildKey?: string): JobRecord | undefined {
    const k = dedupeKey({ kind, key, buildKey });
    return this.active().find((j) => dedupeKey(j) === k);
  }

  /** Most recent job (any state) for (kind, key) of a game build (default: the live install). */
  latest(kind: JobKind, key?: string, buildKey?: string): JobRecord | undefined {
    const k = dedupeKey({ kind, key, buildKey });
    let best: JobRecord | undefined;
    for (const j of this.jobs.values())
      if (dedupeKey(j) === k && (!best || j.createdAt >= best.createdAt)) best = j;
    return best;
  }

  /** Queued + running jobs (running first, then in dispatch order). */
  active(): JobRecord[] {
    const out: JobRecord[] = this.running && ACTIVE.has(this.running.state) ? [this.running] : [];
    return out.concat(this.sortedQueue());
  }

  list(): JobRecord[] {
    return [...this.jobs.values()];
  }

  toProgress(job: JobRecord): ExtractionProgress {
    const p: ExtractionProgress = {
      jobId: job.jobId,
      kind: job.kind,
      key: job.key,
      state: job.state,
      phase: job.phase,
      done: job.done,
      total: job.total,
      message: job.state === 'error' ? job.error : job.message,
    };
    // live jobs keep the pre-phase-5 shape (no buildKey field at all)
    if (job.buildKey) p.buildKey = job.buildKey;
    return p;
  }

  /** Resolves when nothing is queued or running. */
  idle(): Promise<void> {
    if (!this.running && !this.pumping && this.queue.length === 0 && !this.pumpScheduled)
      return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  // ── internals ──

  private sortedQueue(): Internal[] {
    // stable: priority desc, then creation order
    return [...this.queue].sort((a, b) => b.priority - a.priority || a.order - b.order);
  }

  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    // defer so that several submits in the same tick are ordered by priority
    queueMicrotask(() => {
      this.pumpScheduled = false;
      void this.pump();
    });
  }

  private takeNext(): Internal | undefined {
    for (const job of this.sortedQueue()) {
      const dep = job.after ? this.jobs.get(job.after) : undefined;
      if (dep && ACTIVE.has(dep.state)) continue;
      this.queue = this.queue.filter((j) => j !== job);
      if (dep && dep.state !== 'done') {
        const why = dep.state === 'error' ? dep.error : dep.state;
        this.finish(job, 'error', undefined, new Error(`${dep.kind} job ${dep.state}: ${why ?? ''}`.trim()));
        return this.takeNext();
      }
      return job;
    }
    return undefined;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        if (this.cancelling) {
          const c = this.cancelling;
          await c;
          if (this.cancelling === c) this.cancelling = undefined;
          continue;
        }
        const job = this.takeNext();
        if (!job) break;
        this.running = job;
        await this.execute(job);
        this.running = undefined;
      }
    } finally {
      this.pumping = false;
      this.running = undefined;
    }
    if (this.queue.length === 0) {
      const w = this.idleWaiters;
      this.idleWaiters = [];
      for (const r of w) r();
    }
  }

  private async execute(job: Internal): Promise<void> {
    job.state = 'running';
    job.startedAt = this.o.now();
    job.phase = 'starting';
    job.message = undefined;
    this.transition(job);
    for (;;) {
      job.attempts++;
      const run: RunnableJob = {
        jobId: job.jobId,
        req: job.req,
        attempt: job.attempts,
        signal: job.controller.signal,
      };
      try {
        const result = await new Promise<unknown>((resolve, reject) => {
          job.abortRun = reject;
          if (job.cancelRequested) {
            reject(new JobCancelledError(job.jobId));
            return;
          }
          let p: Promise<unknown>;
          try {
            p = Promise.resolve(this.o.executor.run(run, (wp) => this.onWorkerProgress(job, wp)));
          } catch (e) {
            p = Promise.reject(e);
          }
          p.then(resolve, reject);
        });
        job.abortRun = undefined;
        if (job.cancelRequested && !job.requeue) throw new JobCancelledError(job.jobId);
        // a preempted run that finished anyway is simply done
        job.requeue = false;
        job.cancelRequested = false;
        this.finish(job, 'done', result);
        return;
      } catch (e) {
        job.abortRun = undefined;
        const err = e instanceof Error ? e : new Error(String(e));
        if (job.requeue) {
          this.requeue(job);
          return;
        }
        if (job.cancelRequested || err instanceof JobCancelledError) {
          this.finish(job, 'cancelled', undefined, new JobCancelledError(job.jobId));
          return;
        }
        if (job.attempts <= this.o.maxRetries && this.o.isTransient(err)) {
          job.message = `retrying after: ${errorMessage(err)}`;
          this.emitProgress(job, true);
          await new Promise((r) => setTimeout(r, this.o.retryDelayMs));
          if (job.requeue) {
            this.requeue(job);
            return;
          }
          if (job.cancelRequested) {
            this.finish(job, 'cancelled', undefined, new JobCancelledError(job.jobId));
            return;
          }
          continue;
        }
        this.finish(job, 'error', undefined, err);
        return;
      }
    }
  }

  /** Back to the queue after `preempt`: fresh abort signal and counters, same id, order and promise. */
  private requeue(job: Internal): void {
    job.requeue = false;
    job.cancelRequested = false;
    job.controller = new AbortController();
    job.state = 'queued';
    job.phase = 'queued';
    job.done = 0;
    job.total = 0;
    job.attempts = 0;
    job.startedAt = undefined;
    job.message = 'waiting for on-demand work';
    this.queue.push(job);
    this.transition(job);
  }

  private onWorkerProgress(job: Internal, p: WorkerProgress): void {
    if (job.state !== 'running' || job.cancelRequested) return;
    if (p.phase === 'log') {
      // extract.worker forwards JobContext.log as { phase: 'log', done: 0, total: 0, message }
      this.o.onLog?.(job, p.message ?? '');
      return;
    }
    if (p.phase !== undefined) job.phase = p.phase;
    if (typeof p.done === 'number') job.done = p.done;
    if (typeof p.total === 'number') job.total = p.total;
    if (p.message !== undefined) job.message = p.message;
    this.emitProgress(job, job.total > 0 && job.done >= job.total);
  }

  private finish(job: Internal, state: JobPhase, result?: unknown, err?: Error): void {
    if (job.trailing) clearTimeout(job.trailing);
    job.trailing = undefined;
    job.state = state;
    job.finishedAt = this.o.now();
    if (state === 'done') {
      job.result = result;
      job.phase = 'done';
      if (job.total > 0) job.done = job.total;
      job.error = undefined;
    } else if (state === 'error') {
      job.error = errorMessage(err);
      job.message = job.error;
    } else if (state === 'cancelled') {
      job.message = 'cancelled';
    }
    this.transition(job);
    if (state === 'done') job.resolve(result);
    else job.reject(err ?? new Error(state));
    this.trimHistory();
  }

  private transition(job: Internal): void {
    this.emitProgress(job, true);
    this.o.onStateChange?.(job);
  }

  private emitProgress(job: Internal, force: boolean): void {
    if (!this.o.onProgress) return;
    const now = this.o.now();
    const wait = this.o.progressIntervalMs - (now - job.lastEmit);
    if (!force && wait > 0) {
      job.trailing ??= setTimeout(() => {
        job.trailing = undefined;
        if (job.state === 'running') this.emitProgress(job, true);
      }, wait);
      return;
    }
    if (job.trailing) clearTimeout(job.trailing);
    job.trailing = undefined;
    job.lastEmit = now;
    this.o.onProgress(this.toProgress(job), job);
  }

  private trimHistory(): void {
    const needed = new Set(this.queue.map((j) => j.after));
    const finished = [...this.jobs.values()].filter((j) => !ACTIVE.has(j.state) && !needed.has(j.jobId));
    const extra = finished.length - this.o.historyLimit;
    if (extra <= 0) return;
    finished.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    for (const j of finished.slice(0, extra)) this.jobs.delete(j.jobId);
  }
}
