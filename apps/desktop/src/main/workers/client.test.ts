import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { type JobEnv, workerExecutor } from '../assets/executors';
import { JobCancelledError, JobRunner, type RunnableJob } from '../assets/jobRunner';
import { WorkerClient } from './client';

const tick = () => new Promise((r) => setTimeout(r, 0));

interface Msg {
  id: number;
  method: string;
  args: unknown[];
}

/** Stand-in for a worker_threads Worker: records posts; `terminate()` emits `exit` on a later tick. */
class FakeWorker extends EventEmitter {
  posted: Msg[] = [];
  terminated = false;
  /** Set false to model a worker that never emits `exit` on terminate. */
  emitsExit = true;
  postMessage(m: Msg): void {
    this.posted.push(m);
  }
  terminate(): Promise<number> {
    this.terminated = true;
    return new Promise((resolve) =>
      setTimeout(() => {
        if (this.emitsExit) this.emit('exit', 1);
        resolve(1);
      }, 0),
    );
  }
  reply(m: Record<string, unknown>): void {
    this.emit('message', m);
  }
  last(): Msg {
    return this.posted[this.posted.length - 1];
  }
}

function setup() {
  const workers: FakeWorker[] = [];
  const client = new WorkerClient('test', () => {
    const w = new FakeWorker();
    workers.push(w);
    return w as unknown as Worker;
  });
  return { client, workers };
}

describe('WorkerClient', () => {
  it('routes results, errors and progress by id', async () => {
    const { client, workers } = setup();
    const progress: unknown[] = [];
    const a = client.call('a', [1], (p) => progress.push(p));
    const b = client.call('b');
    expect(workers).toHaveLength(1);
    const [w] = workers;
    expect(w.posted.map((m) => m.method)).toEqual(['a', 'b']);
    expect(w.posted[0].args).toEqual([1]);
    w.reply({ id: w.posted[0].id, progress: { done: 1 } });
    w.reply({ id: w.posted[1].id, error: 'nope' });
    w.reply({ id: w.posted[0].id, progress: { done: 2 } });
    w.reply({ id: w.posted[0].id, result: 42 });
    await expect(a).resolves.toBe(42);
    await expect(b).rejects.toThrow('nope');
    expect(progress).toEqual([{ done: 1 }, { done: 2 }]);
    // unknown / already-settled ids are ignored
    w.reply({ id: w.posted[0].id, result: 43 });
    w.reply({ id: 999, result: 0 });
  });

  it('terminate then call before exit: old call rejects, new call resolves, no third worker', async () => {
    const { client, workers } = setup();
    const old = client.call('run');
    const stopping = client.terminate();
    const fresh = client.call('run');
    expect(workers).toHaveLength(2);
    const [a, b] = workers;
    expect(a.terminated).toBe(true);
    expect(b.posted).toHaveLength(1);
    await stopping; // A's exit has fired by now
    await expect(old).rejects.toThrow(/test worker exited \(1\)/);
    b.reply({ id: b.last().id, result: 'ok' });
    await expect(fresh).resolves.toBe('ok');
    // B is still the current worker
    const again = client.call('run');
    expect(workers).toHaveLength(2);
    b.reply({ id: b.last().id, result: 'again' });
    await expect(again).resolves.toBe('again');
  });

  it('crash (error then exit) with a call in between: the new call survives', async () => {
    const { client, workers } = setup();
    const old = client.call('run');
    const [a] = workers;
    a.emit('error', new Error('test worker crashed'));
    await expect(old).rejects.toThrow('test worker crashed');
    const fresh = client.call('run');
    expect(workers).toHaveLength(2);
    const b = workers[1];
    a.emit('exit', 1);
    await tick();
    b.reply({ id: b.last().id, result: 'ok' });
    await expect(fresh).resolves.toBe('ok');
    client.call('run').catch(() => undefined);
    expect(workers).toHaveLength(2); // B was not orphaned by A's exit
    await client.terminate();
  });

  it('ignores late messages from a replaced worker', async () => {
    const { client, workers } = setup();
    const old = client.call('run');
    const stopping = client.terminate();
    const progress: unknown[] = [];
    const fresh = client.call('run', [], (p) => progress.push(p));
    const [a, b] = workers;
    // A answers with B's id (ids are client-wide, but this call was never sent to A)
    a.reply({ id: b.last().id, progress: 'from A' });
    a.reply({ id: b.last().id, result: 'from A' });
    b.reply({ id: b.last().id, progress: 'from B' });
    b.reply({ id: b.last().id, result: 'from B' });
    await expect(fresh).resolves.toBe('from B');
    expect(progress).toEqual(['from B']);
    await expect(old).rejects.toThrow(/exited/);
    await stopping;
  });

  it('a result from the terminated worker before its exit still settles its own call', async () => {
    const { client, workers } = setup();
    const old = client.call('run');
    const stopping = client.terminate();
    const [a] = workers;
    a.reply({ id: a.last().id, result: 'done anyway' });
    await expect(old).resolves.toBe('done anyway');
    await stopping;
  });

  it('rejects the old calls when terminate resolves even if the worker never emits exit', async () => {
    const { client, workers } = setup();
    const old = client.call('run');
    workers[0].emitsExit = false;
    await client.terminate();
    await expect(old).rejects.toThrow(/test worker exited \(1\)/);
  });

  it('rejects (instead of hanging) when postMessage throws', async () => {
    const { client, workers } = setup();
    const p = client.call('run');
    workers[0].postMessage = () => {
      throw new Error('could not be cloned');
    };
    await expect(client.call('run')).rejects.toThrow('could not be cloned');
    workers[0].reply({ id: workers[0].posted[0].id, result: 1 });
    await expect(p).resolves.toBe(1);
  });

  it('a second terminate() waits for the one still in flight', async () => {
    const { client, workers } = setup();
    const old = client.call('run');
    let firstDone = false;
    const first = client.terminate().then(() => {
      firstDone = true;
    });
    await client.terminate(); // nothing current to stop, but A is still exiting
    expect(firstDone).toBe(true);
    expect(workers).toHaveLength(1);
    await expect(old).rejects.toThrow(/exited/);
    await first;
  });

  it('a throwing factory rejects the call instead of throwing', async () => {
    const client = new WorkerClient('broken', () => {
      throw new Error('no worker script');
    });
    const p = client.call('run');
    expect(p).toBeInstanceOf(Promise);
    await expect(p).rejects.toThrow('no worker script');
  });

  it('starts a new worker lazily after an unexpected exit', async () => {
    const { client, workers } = setup();
    const old = client.call('run');
    workers[0].emit('exit', 3);
    await expect(old).rejects.toThrow('test worker exited (3)');
    const fresh = client.call('run');
    expect(workers).toHaveLength(2);
    workers[1].reply({ id: workers[1].last().id, result: 'ok' });
    await expect(fresh).resolves.toBe('ok');
  });
});

describe('WorkerClient with a real worker', () => {
  const code = `
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', ({ id, method, args }) => {
      if (method === 'echo') {
        parentPort.postMessage({ id, progress: 'half' });
        parentPort.postMessage({ id, result: args[0] });
      } // 'hang' never answers
    });
  `;

  it('terminate during a call, then an immediate call on a fresh worker', async () => {
    let created = 0;
    const client = new WorkerClient('real', (options) => {
      created++;
      return new Worker(code, { ...options, eval: true });
    });
    const progress: unknown[] = [];
    await expect(client.call('echo', ['first'], (p) => progress.push(p))).resolves.toBe('first');
    expect(progress).toEqual(['half']);
    const hung = client.call('hang');
    const stopping = client.terminate();
    const next = client.call('echo', ['second']);
    await stopping;
    await expect(hung).rejects.toThrow(/real worker exited/);
    await expect(next).resolves.toBe('second');
    await expect(client.call('echo', ['third'])).resolves.toBe('third');
    expect(created).toBe(2);
    await client.terminate();
  });
});

describe('WorkerClient under the asset JobRunner (unit 19 cancel path)', () => {
  // 'runJob' like extract.worker: progress then a result, except key 'hang' which never finishes
  const code = `
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', ({ id, method, args }) => {
      if (method !== 'runJob' || args[0].key === 'hang') return;
      parentPort.postMessage({ id, progress: { phase: 'work', done: 1, total: 1 } });
      parentPort.postMessage({ id, result: { key: args[0].key } });
    });
  `;
  const env: JobEnv = { gameDir: 'g', indexPath: 'i', cacheDir: 'c', textureTier: 0 };

  function setupReal() {
    let created = 0;
    const client = new WorkerClient('extract', (options) => {
      created++;
      return new Worker(code, { ...options, eval: true });
    });
    const ex = workerExecutor(client);
    return { client, ex, created: () => created };
  }

  it('cancel then an immediate next job: no retry, one replacement worker', async () => {
    const { client, ex, created } = setupReal();
    const messages: string[] = [];
    const runner = new JobRunner({
      executor: { run: (j, p) => ex.run(j, env, p), cancel: (j) => ex.cancel(j) },
      onProgress: (p) => p.message && messages.push(p.message),
    });
    const a = runner.submit({ kind: 'mapScene', key: 'hang' });
    await vi.waitFor(() => expect(runner.get(a.jobId)?.state).toBe('running'));
    runner.cancel(a.jobId);
    const b = runner.submit({ kind: 'mapScene', key: 'next' });
    await expect(a.promise).rejects.toBeInstanceOf(JobCancelledError);
    await expect(b.promise).resolves.toEqual({ key: 'next' });
    expect(runner.get(b.jobId)?.attempts).toBe(1);
    expect(messages.filter((m) => m.startsWith('retrying'))).toEqual([]);
    expect(created()).toBe(2);
    await client.terminate();
  });

  it('a run started without waiting for cancel() is not killed by the old worker exit', async () => {
    const { client, ex, created } = setupReal();
    const job = (key: string): RunnableJob => ({
      jobId: key,
      req: { kind: 'mapScene', key },
      attempt: 1,
      signal: new AbortController().signal,
    });
    const hung = ex.run(job('hang'), env, () => undefined);
    await tick();
    const cancelling = ex.cancel(job('hang'));
    const next = ex.run(job('next'), env, () => undefined);
    await cancelling;
    await expect(hung).rejects.toThrow(/extract worker exited/);
    await expect(next).resolves.toEqual({ key: 'next' });
    expect(created()).toBe(2);
    await client.terminate();
  });
});
