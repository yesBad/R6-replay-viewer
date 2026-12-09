/**
 * Unit 98: the map worker client never leaves a load hanging. Every way the worker can fail (before its job,
 * while running, posting or receiving) ends in WorkerPrepUnavailable (the loader's main-thread fallback), and the
 * worker is terminated.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapPrepRequest } from './mapPrep';

class FakeWorker {
  static all: FakeWorker[] = [];
  static throwOnPost = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault(): void }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posted: { id: number }[] = [];
  terminated = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: { id: number }) {
    if (FakeWorker.throwOnPost) throw new DOMException('detached', 'DataCloneError');
    this.posted.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  fail(message: string) {
    this.onerror?.({ message, preventDefault() {} });
  }
}

const req: Omit<MapPrepRequest, 'id'> = {
  manifestUrl: 'r6asset://cache/mapscene/1/manifest.json',
  baseUrl: 'r6asset://cache/mapscene/1/',
  buffers: [],
  input: {
    canon: new Map(),
    blend: new Set(),
    glass: new Set(),
    chunkItemLods: false,
  } as unknown as MapPrepRequest['input'],
};

let client: typeof import('./mapPrepClient');

beforeEach(async () => {
  FakeWorker.all = [];
  FakeWorker.throwOnPost = false;
  vi.stubGlobal('Worker', FakeWorker);
  vi.resetModules();
  client = await import('./mapPrepClient');
});
afterEach(() => vi.unstubAllGlobals());

const last = () => FakeWorker.all[FakeWorker.all.length - 1];

describe('map worker client', () => {
  it('a prewarmed worker that failed to start: the job falls back at once', async () => {
    client.prewarmMapWorker();
    const w = last();
    w.fail('script error'); // before any job listens
    await expect(client.prepareInWorker(req)).rejects.toBeInstanceOf(client.WorkerPrepUnavailable);
    expect(w.terminated).toBe(true);
    expect(w.posted).toEqual([]);
  });

  it('a prewarmed worker is used by the next job', async () => {
    client.prewarmMapWorker();
    const w = last();
    const p = client.prepareInWorker(req);
    expect(FakeWorker.all).toHaveLength(1);
    expect(w.posted).toHaveLength(1);
    w.fail('later');
    await expect(p).rejects.toBeInstanceOf(client.WorkerPrepUnavailable);
    expect(w.terminated).toBe(true);
  });

  it('an error message, a result that cannot be received, a post that throws: all fall back', async () => {
    let p = client.prepareInWorker(req);
    let w = last();
    w.onmessage?.({ data: { id: w.posted[0].id, error: 'RangeError: out of memory' } });
    await expect(p).rejects.toThrow(/worker failed: RangeError/);
    await expect(p).rejects.toBeInstanceOf(client.WorkerPrepUnavailable);
    expect(w.terminated).toBe(true);

    p = client.prepareInWorker(req);
    w = last();
    w.onmessageerror?.();
    await expect(p).rejects.toBeInstanceOf(client.WorkerPrepUnavailable);
    expect(w.terminated).toBe(true);

    FakeWorker.throwOnPost = true;
    p = client.prepareInWorker(req);
    await expect(p).rejects.toBeInstanceOf(client.WorkerPrepUnavailable);
    expect(last().terminated).toBe(true);
  });

  it('an abort rejects with AbortError and terminates the worker', async () => {
    const ac = new AbortController();
    const p = client.prepareInWorker(req, { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(last().terminated).toBe(true);
  });

  it('an unused prewarmed worker is dropped after a while', async () => {
    vi.useFakeTimers();
    try {
      client.prewarmMapWorker();
      const w = last();
      vi.advanceTimersByTime(31_000);
      expect(w.terminated).toBe(true);
      client.prepareInWorker(req).catch(() => undefined);
      expect(FakeWorker.all).toHaveLength(2); // a new one for the job
    } finally {
      vi.useRealTimers();
    }
  });
});
