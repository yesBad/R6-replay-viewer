import { describe, expect, it } from 'vitest';
import { BufferCache, bufferBytes, defaultRetryDelayMs, MediaFetchError } from './bufferCache';

interface Buf {
  length: number;
  numberOfChannels: number;
  url: string;
}

const MB = 1024 * 1024;
/** A buffer of exactly `mb` MiB (mono Float32). */
const buf = (url: string, mb = 1): Buf => ({ url, length: (mb * MB) / 4, numberOfChannels: 1 });

function deferredLoader() {
  const pending = new Map<string, { resolve: (b: Buf) => void; reject: (e: unknown) => void }>();
  const order: string[] = [];
  const load = (url: string) =>
    new Promise<Buf>((resolve, reject) => {
      order.push(url);
      pending.set(url, { resolve, reject });
    });
  const finish = async (url: string, mb = 1) => {
    pending.get(url)?.resolve(buf(url, mb));
    pending.delete(url);
    await flush();
  };
  const fail = async (url: string, err: unknown) => {
    pending.get(url)?.reject(err);
    pending.delete(url);
    await flush();
  };
  return { load, finish, fail, pending, order };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('BufferCache', () => {
  it('evicts least-recently-used buffers beyond the byte budget', async () => {
    const cache = new BufferCache<Buf>({ load: async (u) => buf(u, 1), budgetBytes: 3 * MB });
    for (const u of ['a', 'b', 'c']) await cache.request(u);
    expect(cache.stats().bytes).toBe(3 * MB);
    cache.get('a'); // a becomes most recent → b is the LRU
    await cache.request('d');
    expect(cache.has('b')).toBe(false);
    expect(cache.has('a')).toBe(true);
    expect(cache.has('c')).toBe(true);
    expect(cache.has('d')).toBe(true);
    const s = cache.stats();
    expect(s.evicted).toBe(1);
    expect(s.bytes).toBeLessThanOrEqual(3 * MB);
  });

  it('never evicts pinned buffers and catches up when they are unpinned', async () => {
    const cache = new BufferCache<Buf>({ load: async (u) => buf(u, 1), budgetBytes: 2 * MB });
    await cache.request('a');
    await cache.request('b');
    cache.pin('a');
    cache.pin('b');
    await cache.request('c');
    // a and b are pinned and c was just loaded (about to play): over budget for now
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(true);
    expect(cache.has('c')).toBe(true);
    expect(cache.stats().bytes).toBe(3 * MB);
    cache.pin('c');
    cache.unpin('a');
    expect(cache.has('a')).toBe(false);
    expect(cache.stats().bytes).toBe(2 * MB);
    cache.unpin('b');
    await cache.request('d');
    expect(cache.has('b')).toBe(false); // LRU unpinned goes first
    expect(cache.has('c')).toBe(true);
  });

  it('limits concurrent loads and serves urgent requests before prefetches', async () => {
    const l = deferredLoader();
    const cache = new BufferCache<Buf>({ load: l.load, maxConcurrent: 2 });
    cache.prefetch('p1');
    cache.prefetch('p2');
    cache.prefetch('p3');
    const u = cache.request('u1', 'urgent');
    expect(cache.stats().inFlight).toBe(2);
    expect(l.order).toEqual(['p1', 'p2']);
    await l.finish('p1');
    expect(l.order).toEqual(['p1', 'p2', 'u1']); // urgent jumps the prefetch queue
    await l.finish('u1');
    expect((await u)?.url).toBe('u1');
    expect(l.order[3]).toBe('p3');
  });

  it('promotes a queued prefetch when a voice needs it', async () => {
    const l = deferredLoader();
    const cache = new BufferCache<Buf>({ load: l.load, maxConcurrent: 1 });
    cache.prefetch('busy');
    cache.prefetch('x');
    cache.prefetch('y');
    const p = cache.request('y', 'urgent');
    await l.finish('busy');
    expect(l.order).toEqual(['busy', 'y']);
    await l.finish('y');
    expect((await p)?.url).toBe('y');
  });

  it('joins concurrent requests for the same URL', async () => {
    let calls = 0;
    const cache = new BufferCache<Buf>({
      load: async (u) => {
        calls++;
        return buf(u);
      },
    });
    const [a, b] = await Promise.all([cache.request('m'), cache.request('m')]);
    expect(a).toBe(b);
    expect(calls).toBe(1);
    expect(cache.stats().hits + cache.stats().misses).toBeGreaterThanOrEqual(1);
  });

  it('bounds the prefetch queue by refusing the newest request (soonest-needed stay queued)', async () => {
    const l = deferredLoader();
    const cache = new BufferCache<Buf>({ load: l.load, maxConcurrent: 1, maxQueuedPrefetch: 2 });
    expect(['a', 'b', 'c', 'd'].map((u) => cache.prefetch(u))).toEqual([
      'queued',
      'queued',
      'queued',
      'full',
    ]);
    expect(cache.prefetch('b')).toBe('present');
    const s = cache.stats();
    expect(s.queued).toBe(2);
    expect(s.droppedPrefetch).toBe(1);
    await l.finish('a');
    expect(l.order).toEqual(['a', 'b']);
    expect(cache.prefetch('d')).toBe('queued'); // room again
  });

  it('counts derived bytes (downmixes) against the budget', async () => {
    const cache = new BufferCache<Buf>({ load: async (u) => buf(u, 1), budgetBytes: 3 * MB });
    await cache.request('a');
    await cache.request('b');
    cache.grow('b', 1.5 * MB);
    expect(cache.has('a')).toBe(false); // 3.5 MB > 3 MB → LRU 'a' evicted, 'b' kept
    expect(cache.stats().bytes).toBe(2.5 * MB);
  });

  it('remembers 404s and backs off 503s', async () => {
    let now = 0;
    const calls: string[] = [];
    let status503 = true;
    const warned: string[] = [];
    const cache = new BufferCache<Buf>({
      now: () => now,
      onError: (u) => warned.push(u),
      load: async (u) => {
        calls.push(u);
        if (u === 'missing') throw new MediaFetchError(u, 404);
        if (u === 'busy' && status503) throw new MediaFetchError(u, 503);
        return buf(u);
      },
    });
    expect(await cache.request('missing')).toBeNull();
    expect(cache.isBlocked('missing')).toBe(true);
    now += 3_600_000;
    expect(await cache.request('missing')).toBeNull();
    expect(calls.filter((c) => c === 'missing')).toHaveLength(1);

    expect(await cache.request('busy')).toBeNull();
    expect(cache.isBlocked('busy')).toBe(true);
    now += 500;
    expect(await cache.request('busy')).toBeNull(); // still inside the 1 s backoff, no fetch
    expect(calls.filter((c) => c === 'busy')).toHaveLength(1);
    now += 600;
    expect(await cache.request('busy')).toBeNull(); // 2nd attempt fails → 2 s backoff
    expect(calls.filter((c) => c === 'busy')).toHaveLength(2);
    status503 = false;
    now += 2100;
    expect((await cache.request('busy'))?.url).toBe('busy');
    expect(warned).toEqual(['missing', 'busy']); // once per URL
  });

  it('retry policy defaults', () => {
    expect(defaultRetryDelayMs(new MediaFetchError('u', 404), 1)).toBe(Number.POSITIVE_INFINITY);
    expect(defaultRetryDelayMs(new MediaFetchError('u', 503), 1)).toBe(1000);
    expect(defaultRetryDelayMs(new MediaFetchError('u', 503), 3)).toBe(4000);
    expect(defaultRetryDelayMs(new MediaFetchError('u', 503), 10)).toBe(30_000);
    expect(defaultRetryDelayMs(new Error('decode'), 1)).toBe(30_000);
    expect(bufferBytes({ length: 48000, numberOfChannels: 2 })).toBe(384000);
  });
});

describe('BufferCache.cancelQueued (unit 95)', () => {
  it('withdraws queued loads only (in flight and ready ones stay), resolving their waiters with null', async () => {
    const l = deferredLoader();
    const c = new BufferCache<Buf>({ load: l.load, maxConcurrent: 1 });
    const a = c.request('a', 'urgent');
    const b = c.request('b', 'urgent');
    const p = c.request('p', 'prefetch');
    expect(l.order).toEqual(['a']);
    expect(c.cancelQueued('a')).toBe(false); // in flight
    expect(c.cancelQueued('b')).toBe(true);
    expect(c.cancelQueued('p')).toBe(true);
    expect(c.cancelQueued('nope')).toBe(false);
    expect(await b).toBeNull();
    expect(await p).toBeNull();
    await l.finish('a');
    expect(await a).not.toBeNull();
    expect(c.cancelQueued('a')).toBe(false); // ready
    expect(l.order).toEqual(['a']); // the withdrawn loads never started
    expect(c.stats()).toMatchObject({ entries: 1, queued: 0 });
    // a withdrawn URL can be requested again
    void c.request('b');
    expect(l.order).toEqual(['a', 'b']);
  });

  it('keeps the retry backoff of a withdrawn retry', async () => {
    let now = 0;
    const l = deferredLoader();
    const c = new BufferCache<Buf>({ load: l.load, maxConcurrent: 1, now: () => now });
    const first = c.request('busy');
    await l.fail('busy', new MediaFetchError('busy', 503)); // attempt 1 → 1 s
    expect(await first).toBeNull();
    now += 1100;
    const hold = c.request('x'); // occupies the only slot
    void c.request('busy'); // the retry queues behind it
    expect(c.cancelQueued('busy')).toBe(true);
    await l.finish('x');
    await hold;
    // still a retry: the next failure backs off 2 s (attempt 2), not 1 s again
    const again = c.request('busy');
    await l.fail('busy', new MediaFetchError('busy', 503));
    expect(await again).toBeNull();
    now += 1500;
    expect(c.isBlocked('busy')).toBe(true);
    now += 600;
    expect(c.isBlocked('busy')).toBe(false);
  });
});
