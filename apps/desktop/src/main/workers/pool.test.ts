/** Unit 97: the cancellable worker pool (fake workers, no threads). */
import { EventEmitter } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { CancelledError } from './abort';
import { WorkerPool } from './pool';
import { Transfer, transferables } from './serve';

const tick = () => new Promise((r) => setTimeout(r, 0));

interface Msg {
  id: number;
  method: string;
  args: unknown[];
}

class FakeWorker extends EventEmitter {
  posted: Msg[] = [];
  terminated = false;
  postMessage(m: Msg): void {
    this.posted.push(m);
  }
  terminate(): Promise<number> {
    this.terminated = true;
    return new Promise((resolve) =>
      setTimeout(() => {
        this.emit('exit', 1);
        resolve(1);
      }, 0),
    );
  }
  reply(m: Record<string, unknown>): void {
    this.emit('message', m);
  }
  answer(result: unknown, method?: string): void {
    const m = [...this.posted].reverse().find((x) => !method || x.method === method);
    if (m) this.reply({ id: m.id, result });
  }
}

const pools: WorkerPool[] = [];
afterEach(async () => {
  for (const p of pools.splice(0)) await p.terminate();
});

function setup(o: ConstructorParameters<typeof WorkerPool>[2] = {}) {
  const workers: FakeWorker[] = [];
  const pool = new WorkerPool(
    'rounds',
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w as unknown as Worker;
    },
    o,
  );
  pools.push(pool);
  return { pool, workers };
}

describe('WorkerPool', () => {
  it('runs each call on its own worker, at most `max` at once, the rest in FIFO order', async () => {
    const { pool, workers } = setup({ max: 2 });
    const a = pool.call('parseRound', ['a']);
    const b = pool.call('parseRound', ['b']);
    const c = pool.call('parseRound', ['c']);
    await tick();
    expect(workers).toHaveLength(2);
    expect(workers.map((w) => w.posted[0].args)).toEqual([['a'], ['b']]);
    expect(pool.stats).toMatchObject({ busy: 2, waiting: 1 });
    workers[1].answer('B');
    await expect(b).resolves.toBe('B');
    await tick();
    // c reuses b's worker (warm), no third worker
    expect(workers).toHaveLength(2);
    expect(workers[1].posted.map((m) => m.args)).toEqual([['b'], ['c']]);
    workers[1].answer('C');
    workers[0].answer('A');
    await expect(a).resolves.toBe('A');
    await expect(c).resolves.toBe('C');
    expect(pool.counts).toMatchObject({ spawned: 2, calls: 3, aborted: 0 });
    // one idle worker is kept, the other one is terminated
    expect(pool.stats).toMatchObject({ busy: 0, idle: 1 });
    expect(workers.filter((w) => w.terminated)).toHaveLength(1);
  });

  it('cancelling a running call rejects it at once and terminates only its worker', async () => {
    const { pool, workers } = setup({ max: 2 });
    const ac = new AbortController();
    const progress: unknown[] = [];
    const a = pool.call('parseRound', ['a'], { signal: ac.signal, onProgress: (p) => progress.push(p) });
    const b = pool.call('parseRound', ['b']);
    await tick();
    workers[0].reply({ id: workers[0].posted[0].id, progress: 0.3 });
    ac.abort();
    await expect(a).rejects.toBeInstanceOf(CancelledError);
    expect(workers[0].terminated).toBe(true);
    expect(workers[1].terminated).toBe(false);
    // late messages of the cancelled call are ignored
    workers[0].reply({ id: workers[0].posted[0].id, progress: 0.6 });
    expect(progress).toEqual([0.3]);
    // the next call gets a fresh worker; b is untouched
    const c = pool.call('parseRound', ['c']);
    await tick();
    expect(workers).toHaveLength(3);
    workers[2].answer('C');
    workers[1].answer('B');
    await expect(c).resolves.toBe('C');
    await expect(b).resolves.toBe('B');
    expect(pool.counts.aborted).toBe(1);
  });

  it('a waiting call that is cancelled leaves the line without a worker', async () => {
    const { pool, workers } = setup({ max: 1 });
    const a = pool.call('parseRound', ['a']);
    const ac = new AbortController();
    const b = pool.call('parseRound', ['b'], { signal: ac.signal });
    const c = pool.call('parseRound', ['c']);
    await tick();
    ac.abort();
    await expect(b).rejects.toBeInstanceOf(CancelledError);
    workers[0].answer('A');
    await expect(a).resolves.toBe('A');
    await tick();
    expect(workers).toHaveLength(1);
    expect(workers[0].posted.map((m) => m.args)).toEqual([['a'], ['c']]);
    workers[0].answer('C');
    await expect(c).resolves.toBe('C');
  });

  it('an already-aborted signal never takes a slot', async () => {
    const { pool, workers } = setup();
    const ac = new AbortController();
    ac.abort();
    await expect(pool.call('parseRound', ['a'], { signal: ac.signal })).rejects.toBeInstanceOf(
      CancelledError,
    );
    expect(workers).toHaveLength(0);
    expect(pool.stats).toMatchObject({ busy: 0, waiting: 0 });
  });

  it('a worker error rejects its call; the worker is restarted by the next call', async () => {
    const { pool, workers } = setup({ max: 1 });
    const a = pool.call('decodeRoundFile', ['x.r6rd']);
    await tick();
    workers[0].reply({ id: workers[0].posted[0].id, error: 'truncated round cache file' });
    await expect(a).rejects.toThrow(/truncated/);
    const b = pool.call('decodeRoundFile', ['y.r6rd']);
    await tick();
    workers[0].answer('ok');
    await expect(b).resolves.toBe('ok');
    expect(pool.counts.spawned).toBe(1);
  });

  it('terminates an idle worker after idleMs', async () => {
    const { pool, workers } = setup({ idleMs: 20 });
    const a = pool.call('ping');
    await tick();
    workers[0].answer('pong');
    await a;
    expect(pool.stats.idle).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(pool.stats.idle).toBe(0);
    expect(workers[0].terminated).toBe(true);
  });

  it('warm() starts a worker the next call reuses, even while its ping is in flight', async () => {
    const { pool, workers } = setup();
    pool.warm();
    pool.warm(); // no second worker
    expect(workers).toHaveLength(1);
    expect(workers[0].posted.map((m) => m.method)).toEqual(['ping']);
    const a = pool.call('parseRound', ['a']);
    await tick();
    expect(workers).toHaveLength(1);
    expect(workers[0].posted.map((m) => m.method)).toEqual(['ping', 'parseRound']);
    workers[0].answer('pong', 'ping');
    workers[0].answer('A', 'parseRound');
    await expect(a).resolves.toBe('A');
    expect(pool.stats).toMatchObject({ idle: 1, warming: false });
  });

  it('after terminate() calls fail and every worker is stopped', async () => {
    const { pool, workers } = setup();
    const a = pool.call('parseRound', ['a']);
    await tick();
    await pool.terminate();
    await expect(a).rejects.toThrow(/exited/);
    expect(workers[0].terminated).toBe(true);
    await expect(pool.call('parseRound', ['b'])).rejects.toThrow(/disposed/);
  });
});

describe('transferables', () => {
  it('lists each non-shared buffer once, through nested objects, arrays and cycles', () => {
    const a = new Float32Array(4);
    const b = new Uint8Array(a.buffer, 4, 4); // same buffer as a
    const c = new Uint16Array(8);
    const shared = new Int32Array(new SharedArrayBuffer(16));
    const empty = new Float32Array(0);
    const o: Record<string, unknown> = { t: { a, list: [b, { c }] }, shared, empty, n: 1, s: 'x' };
    o.self = o;
    const list = transferables(o);
    expect(list).toHaveLength(2);
    expect(list).toContain(a.buffer);
    expect(list).toContain(c.buffer);
  });

  it('Transfer carries a value and its list', () => {
    const v = { x: new Uint8Array(2) };
    const t = new Transfer(v, transferables(v));
    expect(t.value).toBe(v);
    expect(t.list).toEqual([v.x.buffer]);
  });
});
