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
});
