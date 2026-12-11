/** Unit 97: renderer round requests are released when no view holds their round any more. */
import { afterEach, describe, expect, it } from 'vitest';
import { RoundHolds } from './roundHolds';

const next = () => new Promise((r) => setTimeout(r, 5));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const released: string[] = [];
  const dropped: { key: string; promise: Promise<unknown> }[] = [];
  const holds = new RoundHolds({
    release: (h) => released.push(h),
    dropped: (key, promise) => dropped.push({ key, promise }),
  });
  return { holds, released, dropped };
}

const pending: Promise<unknown>[] = [];
afterEach(async () => {
  await Promise.allSettled(pending.splice(0));
});

describe('RoundHolds', () => {
  it('releases a pending request once its round has no holder', async () => {
    const { holds, released, dropped } = setup();
    const stop = holds.hold('m#0');
    const d = deferred<string>();
    let handle = '';
    let isReleased: () => boolean = () => false;
    const p = holds.load('m#0', (h, rel) => {
      handle = h;
      isReleased = rel;
      return d.promise;
    });
    pending.push(p.catch(() => undefined));
    expect(handle).toMatch(/^r/);
    await next();
    expect(released).toEqual([]);
    stop();
    stop(); // idempotent
    await next();
    expect(released).toEqual([handle]);
    expect(dropped).toEqual([{ key: 'm#0', promise: p }]);
    expect(isReleased()).toBe(true);
    expect(holds.isPending('m#0')).toBe(false);
    d.reject(new Error('Round load cancelled'));
  });

  it('a remount in the same task (StrictMode, Retry) keeps the request', async () => {
    const { holds, released } = setup();
    const stop = holds.hold('m#0');
    const d = deferred<string>();
    pending.push(holds.load('m#0', () => d.promise));
    stop();
    const stop2 = holds.hold('m#0');
    await next();
    expect(released).toEqual([]);
    d.resolve('round');
    await next();
    stop2();
    await next();
    expect(released).toEqual([]); // finished requests are never released
  });

  it('several holders: the round stays wanted until the last one goes', async () => {
    const { holds, released } = setup();
    const a = holds.hold('k');
    const b = holds.hold('k');
    const d = deferred<string>();
    pending.push(holds.load('k', () => d.promise).catch(() => undefined));
    a();
    await next();
    expect(released).toEqual([]);
    b();
    await next();
    expect(released).toHaveLength(1);
    d.resolve('late');
  });

  it('a request started for a round nobody holds is released too', async () => {
    const { holds, released } = setup();
    const d = deferred<string>();
    pending.push(holds.load('orphan', () => d.promise).catch(() => undefined));
    await next();
    expect(released).toHaveLength(1);
    d.resolve('x');
  });

  it('a round switch releases the old round only', async () => {
    const { holds, released, dropped } = setup();
    const stopA = holds.hold('A');
    const a = deferred<string>();
    let hA = '';
    pending.push(
      holds
        .load('A', (h) => {
          hA = h;
          return a.promise;
        })
        .catch(() => undefined),
    );
    // switch: A's view releases, B's holds
    stopA();
    const stopB = holds.hold('B');
    const b = deferred<string>();
    pending.push(holds.load('B', () => b.promise));
    await next();
    expect(released).toEqual([hA]);
    expect(dropped.map((x) => x.key)).toEqual(['A']);
    expect(holds.isPending('B')).toBe(true);
    b.resolve('B');
    a.reject(new Error('cancelled'));
    stopB();
  });

  describe('unit 146: finished rounds no view holds', () => {
    function setupIdle(keepIdle?: number) {
      const evicted: { key: string; promise: Promise<unknown> }[] = [];
      const holds = new RoundHolds({
        release: () => undefined,
        dropped: () => undefined,
        evicted: (key, promise) => evicted.push({ key, promise }),
        keepIdle,
      });
      return { holds, evicted };
    }

    async function open(holds: RoundHolds, key: string) {
      const stop = holds.hold(key);
      const p = holds.load(key, async () => key);
      await p;
      await next();
      return { stop, p };
    }

    it('keeps the last two and evicts older ones', async () => {
      const { holds, evicted } = setupIdle();
      const a = await open(holds, 'a');
      expect(holds.idleKeys()).toEqual([]);
      a.stop();
      const b = await open(holds, 'b');
      b.stop();
      await next();
      expect(holds.idleKeys()).toEqual(['a', 'b']);
      expect(evicted).toEqual([]);
      const c = await open(holds, 'c');
      // c is on screen: two idle rounds besides it
      expect(evicted).toEqual([]);
      c.stop();
      await next();
      expect(holds.idleKeys()).toEqual(['b', 'c']);
      expect(evicted).toEqual([{ key: 'a', promise: a.p }]);
    });

    it('a round shown again is not idle, and goes to the back when left', async () => {
      const { holds, evicted } = setupIdle();
      const a = await open(holds, 'a');
      a.stop();
      (await open(holds, 'b')).stop();
      const again = holds.hold('a');
      expect(holds.idleKeys()).toEqual(['b']);
      again();
      expect(holds.idleKeys()).toEqual(['b', 'a']);
      (await open(holds, 'c')).stop();
      await next();
      expect(evicted.map((e) => e.key)).toEqual(['b']);
    });

    it('a view moving to an idle round in the same commit keeps it (eviction waits a task)', async () => {
      const { holds, evicted } = setupIdle();
      (await open(holds, 'b')).stop();
      (await open(holds, 'c')).stop();
      const a = await open(holds, 'a');
      // React: the old round's cleanup, then the new round's hold, in one commit
      a.stop();
      const onB = holds.hold('b');
      await next();
      expect(evicted.map((e) => e.key)).toEqual([]);
      expect(holds.idleKeys()).toEqual(['c', 'a']);
      onB();
      await next();
      expect(evicted.map((e) => e.key)).toEqual(['c']);
    });

    it('a request that finishes with no holder (a warm-up fetch) is idle at once', async () => {
      const { holds, evicted } = setupIdle(1);
      await holds.load('n', async () => 'n');
      await next();
      expect(holds.idleKeys()).toEqual(['n']);
      await holds.load('m', async () => 'm');
      await next();
      expect(holds.idleKeys()).toEqual(['m']);
      expect(evicted.map((e) => e.key)).toEqual(['n']);
    });

    it('failed and released requests are never cached as finished', async () => {
      const { holds, evicted } = setupIdle(0);
      const stop = holds.hold('x');
      const p = holds.load('x', async () => {
        throw new Error('parse failed');
      });
      await p.catch(() => undefined);
      stop();
      await next();
      expect(holds.idleKeys()).toEqual([]);
      const d = deferred<string>();
      const s2 = holds.hold('y');
      const q = holds.load('y', () => d.promise);
      s2();
      await next();
      d.resolve('y');
      await q;
      await next();
      expect(holds.idleKeys()).toEqual([]);
      expect(evicted).toEqual([]);
    });
  });
});
