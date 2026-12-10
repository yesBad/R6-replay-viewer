import type { ExtractionProgress, JobRequest } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  JobCancelledError,
  type JobExecutor,
  type JobRecord,
  JobRunner,
  type JobRunnerOptions,
  type RunnableJob,
  type WorkerProgress,
} from './jobRunner';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Let queued microtasks + zero timers run. */
const flush = async (n = 5) => {
  for (let i = 0; i < n; i++) await sleep(0);
};

interface FakeRun {
  job: RunnableJob;
  onProgress: (p: WorkerProgress) => void;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/** Stand-in for the extract worker: every run waits until the test settles it. */
class FakeWorker implements JobExecutor {
  runs: FakeRun[] = [];
  cancels: string[] = [];
  cancelDelayMs = 0;
  cancelDone = 0;
  run(job: RunnableJob, onProgress: (p: WorkerProgress) => void): Promise<unknown> {
    return new Promise((resolve, reject) => this.runs.push({ job, onProgress, resolve, reject }));
  }
  async cancel(job: RunnableJob): Promise<void> {
    this.cancels.push(job.jobId);
    await sleep(this.cancelDelayMs);
    // like WorkerClient.terminate(): the pending call rejects when the worker exits
    this.runs.find((r) => r.job.jobId === job.jobId)?.reject(new Error('extract worker exited (1)'));
    this.cancelDone++;
  }
  last(): FakeRun {
    return this.runs[this.runs.length - 1];
  }
  kinds(): string[] {
    return this.runs.map((r) => `${r.job.req.kind}${r.job.req.key ? `:${r.job.req.key}` : ''}`);
  }
}

function setup(opts: Partial<JobRunnerOptions> = {}) {
  const worker = new FakeWorker();
  const events: ExtractionProgress[] = [];
  const states: string[] = [];
  const runner = new JobRunner({
    executor: worker,
    onProgress: (p) => events.push(p),
    onStateChange: (j: JobRecord) => states.push(`${j.jobId}:${j.state}`),
    retryDelayMs: 5,
    progressIntervalMs: 40,
    ...opts,
  });
  return { worker, events, states, runner };
}

const map = (key: string): JobRequest => ({ kind: 'mapScene', key });

describe('JobRunner queue', () => {
  it('runs one job at a time, highest priority first, FIFO within a priority', async () => {
    const { worker, runner } = setup();
    const a = runner.submit(map('1'));
    const b = runner.submit(map('2'));
    const c = runner.submit(map('3'), { priority: 10 });
    await flush();
    expect(worker.kinds()).toEqual(['mapScene:3']);
    expect(runner.get(c.jobId)?.state).toBe('running');
    expect(runner.get(a.jobId)?.state).toBe('queued');
    worker.last().resolve('c');
    await expect(c.promise).resolves.toBe('c');
    await flush();
    expect(worker.kinds()).toEqual(['mapScene:3', 'mapScene:1']);
    worker.last().resolve('a');
    await flush();
    expect(worker.kinds()).toEqual(['mapScene:3', 'mapScene:1', 'mapScene:2']);
    worker.last().resolve('b');
    await expect(b.promise).resolves.toBe('b');
    await runner.idle();
    expect(runner.active()).toEqual([]);
  });

  it('dedupes identical active jobs and bumps the queued priority', async () => {
    const { worker, runner } = setup();
    const first = runner.submit(map('7'));
    const other = runner.submit(map('8'));
    const again = runner.submit(map('8'), { priority: 50 });
    expect(again.jobId).toBe(other.jobId);
    expect(again.deduped).toBe(true);
    expect(again.promise).toBe(other.promise);
    expect(runner.get(other.jobId)?.priority).toBe(50);
    await flush();
    // dispatch happens on a microtask after all three submits, so the bumped job goes first
    expect(worker.kinds()).toEqual(['mapScene:8']);
    const dupWhileRunning = runner.submit(map('8'));
    expect(dupWhileRunning.jobId).toBe(other.jobId);
    worker.last().resolve(1);
    await flush();
    expect(worker.kinds()).toEqual(['mapScene:8', 'mapScene:7']);
    worker.last().resolve(2);
    await first.promise;
    // a finished job is not reused: same request → new job
    const fresh = runner.submit(map('8'));
    expect(fresh.jobId).not.toBe(other.jobId);
    expect(fresh.deduped).toBe(false);
    await flush();
    expect(worker.runs).toHaveLength(3);
    worker.last().resolve(3);
    await runner.idle();
  });

  it('demote lowers an active job (unit 97); a later duplicate submit raises it again', async () => {
    const { worker, runner } = setup();
    const run = runner.submit(map('1'), { priority: 24 });
    const queued = runner.submit(map('2'), { priority: 24 });
    await flush();
    expect(runner.demote(run.jobId, 0)).toBe(true);
    expect(runner.demote(queued.jobId, 0)).toBe(true);
    expect(runner.get(run.jobId)?.priority).toBe(0);
    // never raises
    expect(runner.demote(queued.jobId, 30)).toBe(true);
    expect(runner.get(queued.jobId)?.priority).toBe(0);
    runner.submit(map('1'), { priority: 24 });
    expect(runner.get(run.jobId)?.priority).toBe(24);
    worker.last().resolve(0);
    await run.promise;
    expect(runner.demote(run.jobId, 0)).toBe(false); // finished
    expect(runner.demote('nope', 0)).toBe(false);
    await flush();
    worker.last().resolve(0);
    await runner.idle();
  });

  it('upgrades a queued duplicate to force', async () => {
    const { worker, runner } = setup();
    runner.submit(map('1'));
    const q = runner.submit(map('2'));
    runner.submit({ ...map('2'), force: true });
    expect(runner.get(q.jobId)?.req.force).toBe(true);
    await flush();
    worker.last().resolve(0);
    await flush();
    expect(worker.last().job.req.force).toBe(true);
    worker.last().resolve(0);
    await runner.idle();
  });
});

describe('JobRunner force', () => {
  it('a forced request is not swallowed by a running non-forced duplicate', async () => {
    const { worker, runner } = setup();
    const plain = runner.submit({ kind: 'ui' });
    await flush();
    const forced = runner.submit({ kind: 'ui', force: true });
    expect(forced.jobId).not.toBe(plain.jobId);
    expect(forced.deduped).toBe(false);
    // …but a second forced request joins the queued forced one
    expect(runner.submit({ kind: 'ui', force: true }).jobId).toBe(forced.jobId);
    worker.last().resolve('plain');
    await flush();
    expect(worker.last().job.req.force).toBe(true);
    worker.last().resolve('forced');
    await expect(forced.promise).resolves.toBe('forced');
    // a running forced job absorbs later forced/plain requests
    const f2 = runner.submit({ kind: 'ui', force: true });
    await flush();
    expect(runner.submit({ kind: 'ui' }).jobId).toBe(f2.jobId);
    expect(runner.submit({ kind: 'ui', force: true }).jobId).toBe(f2.jobId);
    worker.last().resolve(0);
    await runner.idle();
  });
});

describe('JobRunner cancel', () => {
  it('aborts the job signal so executors can bail out before starting work', async () => {
    const { worker, runner } = setup();
    const h = runner.submit(map('1'));
    await flush();
    const signal = worker.last().job.signal;
    expect(signal.aborted).toBe(false);
    runner.cancel(h.jobId);
    expect(signal.aborted).toBe(true);
    await expect(h.promise).rejects.toBeInstanceOf(JobCancelledError);
  });

  it('drops a queued job without running it', async () => {
    const { worker, runner, events } = setup();
    runner.submit(map('1'));
    const q = runner.submit(map('2'));
    await flush();
    expect(runner.cancel(q.jobId)).toBe(true);
    await expect(q.promise).rejects.toBeInstanceOf(JobCancelledError);
    expect(runner.get(q.jobId)?.state).toBe('cancelled');
    expect(events.some((e) => e.jobId === q.jobId && e.state === 'cancelled')).toBe(true);
    worker.last().resolve(0);
    await runner.idle();
    expect(worker.kinds()).toEqual(['mapScene:1']);
    expect(worker.cancels).toEqual([]);
    expect(runner.cancel(q.jobId)).toBe(false); // already finished
    expect(runner.cancel('nope')).toBe(false);
  });

  it('aborts the running job through the executor and waits for it before the next job', async () => {
    const { worker, runner, events } = setup();
    worker.cancelDelayMs = 60;
    const running = runner.submit(map('1'));
    const next = runner.submit(map('2'));
    await flush();
    worker.last().onProgress({ phase: 'meshes', done: 1, total: 10 });
    expect(runner.cancel(running.jobId)).toBe(true);
    await expect(running.promise).rejects.toBeInstanceOf(JobCancelledError);
    expect(runner.get(running.jobId)?.state).toBe('cancelled');
    expect(worker.cancels).toEqual([running.jobId]);
    // the worker is still being torn down: the next job must not start yet
    await sleep(20);
    expect(worker.runs).toHaveLength(1);
    await sleep(80);
    expect(worker.cancelDone).toBe(1);
    expect(worker.kinds()).toEqual(['mapScene:1', 'mapScene:2']);
    // late progress from the dead job is ignored
    worker.runs[0].onProgress({ phase: 'late', done: 9, total: 10 });
    expect(events.filter((e) => e.jobId === running.jobId).at(-1)?.state).toBe('cancelled');
    worker.last().resolve('ok');
    await expect(next.promise).resolves.toBe('ok');
  });

  it('a cancelled job is not retried even though the worker "exited"', async () => {
    const { worker, runner } = setup({ maxRetries: 3 });
    const h = runner.submit(map('1'));
    await flush();
    runner.cancel(h.jobId);
    await expect(h.promise).rejects.toBeInstanceOf(JobCancelledError);
    await runner.idle();
    expect(worker.runs).toHaveLength(1);
    expect(runner.get(h.jobId)?.attempts).toBe(1);
  });

  it('cancelWhere cancels matching jobs and resolves when they have settled', async () => {
    const { worker, runner } = setup();
    const a = runner.submit(map('1'));
    const b = runner.submit({ kind: 'ui' });
    const c = runner.submit(map('2'));
    await flush();
    await runner.cancelWhere((j) => j.kind === 'mapScene');
    expect(runner.get(a.jobId)?.state).toBe('cancelled');
    expect(runner.get(c.jobId)?.state).toBe('cancelled');
    await flush();
    expect(runner.get(b.jobId)?.state).toBe('running');
    worker.last().resolve(0);
    await expect(b.promise).resolves.toBe(0);
  });
});

describe('JobRunner progress', () => {
  it('emits ExtractionProgress for every state change and throttles worker progress', async () => {
    // the throttle's clock is the test's: how long flush() takes depends on the OS timer resolution
    // (about 78 ms on a desktop Windows, a few ms on a CI runner)
    let t = 1000;
    const { worker, runner, events } = setup({ progressIntervalMs: 50, now: () => t });
    const h = runner.submit({ kind: 'characters', key: '11,22' });
    await flush();
    t += 100; // the 'running' event is past the interval: the first worker progress goes out at once
    for (let i = 0; i < 50; i++)
      worker.last().onProgress({ phase: 'characters', done: i, total: 100, message: 'x' });
    const during = events.filter((e) => e.state === 'running' && e.phase === 'characters').length;
    expect(during).toBeGreaterThanOrEqual(1);
    expect(during).toBeLessThan(10);
    await sleep(80); // trailing event carries the latest numbers
    const last = events.filter((e) => e.state === 'running').at(-1);
    expect(last?.done).toBe(49);
    worker.last().resolve({ ok: 1 });
    await h.promise;
    const mine = events.filter((e) => e.jobId === h.jobId);
    expect(mine[0]).toMatchObject({ state: 'queued', kind: 'characters', key: '11,22' });
    expect(mine.some((e) => e.state === 'running')).toBe(true);
    expect(mine.at(-1)).toMatchObject({ state: 'done', done: 100, total: 100 });
    expect(runner.get(h.jobId)?.result).toEqual({ ok: 1 });
  });

  it('worker log lines go to onLog and never reset progress', async () => {
    const logs: string[] = [];
    const { worker, runner, events } = setup({ onLog: (_j, m) => logs.push(m), progressIntervalMs: 0 });
    const h = runner.submit(map('3'));
    await flush();
    worker.last().onProgress({ phase: 'meshes', done: 40, total: 100 });
    worker.last().onProgress({ phase: 'log', done: 0, total: 0, message: 'missing material 0x1234' });
    expect(logs).toEqual(['missing material 0x1234']);
    expect(runner.get(h.jobId)).toMatchObject({ phase: 'meshes', done: 40, total: 100 });
    expect(events.some((e) => e.phase === 'log')).toBe(false);
    worker.last().resolve(0);
    await runner.idle();
  });

  it('a completed phase (done == total) is never throttled away', async () => {
    const { worker, runner, events } = setup({ progressIntervalMs: 10_000 });
    runner.submit({ kind: 'sound' });
    await flush();
    worker.last().onProgress({ phase: 'media', done: 0, total: 2 });
    worker.last().onProgress({ phase: 'soundmap', done: 1, total: 2 });
    worker.last().onProgress({ phase: 'done', done: 2, total: 2 });
    expect(events.some((e) => e.phase === 'done' && e.done === 2 && e.state === 'running')).toBe(true);
    worker.last().resolve(null);
    await runner.idle();
  });
});

describe('JobRunner errors and retry', () => {
  it('surfaces errors (first line of the worker message) and keeps going', async () => {
    const { worker, runner, events } = setup();
    const bad = runner.submit(map('1'));
    const good = runner.submit(map('2'));
    await flush();
    worker.last().reject(new Error('mapscene: not implemented\n    at buildMapScene (x.ts:1)'));
    await expect(bad.promise).rejects.toThrow(/not implemented/);
    const rec = runner.get(bad.jobId);
    expect(rec?.state).toBe('error');
    expect(rec?.error).toBe('mapscene: not implemented');
    expect(events.find((e) => e.jobId === bad.jobId && e.state === 'error')?.message).toBe(
      'mapscene: not implemented',
    );
    await flush();
    worker.last().resolve(2);
    await expect(good.promise).resolves.toBe(2);
  });

  it('retries transient worker crashes automatically, not deterministic errors', async () => {
    const { worker, runner } = setup({ maxRetries: 1 });
    const h = runner.submit({ kind: 'index' });
    await flush();
    worker.last().reject(new Error('extract worker exited (3221225477)'));
    await sleep(30);
    expect(worker.runs).toHaveLength(2);
    expect(worker.last().job.attempt).toBe(2);
    worker.last().resolve({ entries: 5 });
    await expect(h.promise).resolves.toEqual({ entries: 5 });
    expect(runner.get(h.jobId)?.attempts).toBe(2);

    const d = runner.submit({ kind: 'ui' });
    await flush();
    worker.last().reject(new Error('bad data'));
    await expect(d.promise).rejects.toThrow('bad data');
    await sleep(20);
    expect(worker.runs).toHaveLength(3);
  });

  it('gives up after maxRetries transient failures', async () => {
    const { worker, runner } = setup({ maxRetries: 1 });
    const h = runner.submit({ kind: 'index' });
    await flush();
    worker.last().reject(new Error('extract worker exited (1)'));
    await sleep(30);
    worker.last().reject(new Error('extract worker exited (1)'));
    await expect(h.promise).rejects.toThrow(/exited/);
    expect(worker.runs).toHaveLength(2);
  });

  it('manual retry: resubmitting a failed request runs a new job', async () => {
    const { worker, runner } = setup();
    const a = runner.submit(map('5'));
    await flush();
    worker.last().reject(new Error('nope'));
    await expect(a.promise).rejects.toThrow('nope');
    const b = runner.submit(map('5'));
    expect(b.jobId).not.toBe(a.jobId);
    await flush();
    worker.last().resolve('second');
    await expect(b.promise).resolves.toBe('second');
    expect(runner.latest('mapScene', '5')?.jobId).toBe(b.jobId);
  });

  it('a job waits for its dependency and fails when the dependency fails', async () => {
    const { worker, runner } = setup();
    const idx = runner.submit({ kind: 'index' });
    const m = runner.submit(map('1'), { after: idx.jobId, priority: 99 });
    await flush();
    // the dependant has the higher priority but must wait
    expect(worker.kinds()).toEqual(['index']);
    worker.last().reject(new Error('No Oodle DLL found'));
    await expect(m.promise).rejects.toThrow(/index job error: No Oodle DLL found/);
    expect(worker.runs).toHaveLength(1);

    const idx2 = runner.submit({ kind: 'index' });
    const m2 = runner.submit(map('1'), { after: idx2.jobId });
    await flush();
    worker.last().resolve({ entries: 1 });
    await flush();
    expect(worker.kinds()).toEqual(['index', 'index', 'mapScene:1']);
    worker.last().resolve('scene');
    await expect(m2.promise).resolves.toBe('scene');
  });

  it('synchronous executor throws become job errors', async () => {
    const runner = new JobRunner({
      executor: {
        run: () => {
          throw new Error('sync boom');
        },
        cancel: async () => undefined,
      },
      retryDelayMs: 1,
    });
    const h = runner.submit({ kind: 'ui' });
    await expect(h.promise).rejects.toThrow('sync boom');
    expect(runner.get(h.jobId)?.state).toBe('error');
  });

  it('keeps a bounded history of finished jobs', async () => {
    const runner = new JobRunner({
      executor: { run: async () => 1, cancel: async () => undefined },
      historyLimit: 3,
    });
    for (let i = 0; i < 6; i++) await runner.submit(map(String(i))).promise;
    expect(runner.list()).toHaveLength(3);
    expect(runner.list().map((j) => j.key)).toEqual(['3', '4', '5']);
  });
});
