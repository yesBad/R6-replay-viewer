import type { DepotJob } from '@r6/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DepotJobError, DepotQueue, type DepotTask } from '.';

afterEach(() => {
  vi.useRealTimers();
});

describe('DepotQueue', () => {
  it('runs one job at a time in order', async () => {
    const order: string[] = [];
    let running = 0;
    const q = new DepotQueue({
      run: async (t) => {
        running++;
        expect(running).toBe(1);
        order.push(t.req.code ? String(t.req.code) : '?');
        await new Promise((r) => setTimeout(r, 5));
        running--;
      },
    });
    const ids = [1, 2, 3].map((c) =>
      q.submit({ code: c, scope: 'core' }, { buildKey: String(c), dedupe: String(c) }),
    );
    const jobs = await Promise.all(ids.map((i) => q.waitFor(i.jobId)));
    expect(jobs.map((j) => j.state)).toEqual(['done', 'done', 'done']);
    expect(order).toEqual(['1', '2', '3']);
  });

  it('throttles progress to one event per interval, state changes at once', async () => {
    vi.useFakeTimers();
    let now = 0;
    const events: DepotJob[] = [];
    let task!: DepotTask;
    let release!: () => void;
    const q = new DepotQueue({
      now: () => now,
      progressIntervalMs: 250,
      onProgress: (j) => events.push(j),
      run: (t) => {
        task = t;
        return new Promise<void>((r) => {
          release = r;
        });
      },
    });
    const { jobId } = q.submit({ code: 1, scope: 'core' }, { buildKey: '1', dedupe: '1' });
    await vi.advanceTimersByTimeAsync(0);
    task.update({ state: 'downloading' });
    const before = events.length;
    for (let i = 1; i <= 100; i++) {
      now += 10; // 1 s of updates every 10 ms
      task.update({ bytesDone: i });
    }
    const during = events.length - before;
    expect(during).toBeLessThanOrEqual(5);
    await vi.advanceTimersByTimeAsync(300);
    expect(events.at(-1)?.bytesDone).toBe(100); // trailing update
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect((await q.waitFor(jobId)).state).toBe('done');
    expect(events.at(-1)?.state).toBe('done');
  });

  it('cancels queued and running jobs; errors carry `missing` and are redacted', async () => {
    const q = new DepotQueue({
      redact: (s) => s.replace('alice', '<user>'),
      run: async (t) => {
        if (t.req.code === 9) throw new DepotJobError('login for alice failed', 'login');
        await new Promise<void>((_, rej) =>
          t.signal.addEventListener('abort', () => rej(new Error('killed'))),
        );
      },
    });
    const a = q.submit({ code: 1, scope: 'core' }, { buildKey: '1', dedupe: '1' });
    const b = q.submit({ code: 2, scope: 'core' }, { buildKey: '2', dedupe: '2' });
    const c = q.submit({ code: 9, scope: 'core' }, { buildKey: '9', dedupe: '9' });
    expect(q.cancel(b.jobId)).toBe(true);
    expect((await q.waitFor(b.jobId)).state).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 5));
    expect(q.cancel(a.jobId)).toBe(true);
    expect((await q.waitFor(a.jobId)).state).toBe('cancelled');
    const err = await q.waitFor(c.jobId);
    expect(err).toMatchObject({ state: 'error', missing: 'login', error: 'login for <user> failed' });
    expect(q.cancel(c.jobId)).toBe(false);
    expect(q.hasActive()).toBe(false);
    await expect(q.waitFor('nope')).rejects.toThrow(/unknown/);
  });
});
