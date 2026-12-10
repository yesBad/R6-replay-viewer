/**
 * Integration of unit 97 (abandoned round loads are released) with unit 101 (the next round's destruction
 * warm-up prefetches it): a prefetch is wanted until it arrives or its caller aborts, so main is told to stop
 * the parse only once nothing holds the request.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Channels sent, in order, with the round index for round calls. */
const calls: string[] = [];
/** Pending `library:getRound` replies by round index. */
const replies = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
vi.mock('../bridge', () => ({
  invoke: vi.fn((channel: string, arg?: { roundIndex?: number }) => {
    calls.push(arg?.roundIndex === undefined ? channel : `${channel}:${arg.roundIndex}`);
    if (channel === 'library:getRound')
      return new Promise((resolve, reject) => replies.set(arg?.roundIndex ?? -1, { resolve, reject }));
    return Promise.resolve(undefined);
  }),
}));
vi.mock('./events', () => ({ subscribe: () => () => {} }));

const { prefetchRound } = await import('./index');

/** Unit 97 checks unheld requests on the next task. */
const nextTask = () => new Promise((r) => setTimeout(r, 30));
const released = () => calls.filter((c) => c === 'library:releaseRound');
const loads = (round: number) => calls.filter((c) => c === `library:getRound:${round}`);

describe('round prefetch', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('keeps its request while pending (not released as abandoned)', async () => {
    void prefetchRound({ matchId: 'm', roundIndex: 4 }).catch(() => undefined);
    await nextTask();
    expect(loads(4)).toHaveLength(1);
    expect(released()).toHaveLength(0);
  });

  it('releases the request once every prefetch sharing it has aborted', async () => {
    const a = new AbortController();
    const b = new AbortController();
    const pa = prefetchRound({ matchId: 'm', roundIndex: 5 }, a.signal);
    const pb = prefetchRound({ matchId: 'm', roundIndex: 5 }, b.signal);
    pa.catch(() => undefined);
    expect(pb).toBe(pa); // one request, shared through the cache
    expect(loads(5)).toHaveLength(1);
    a.abort();
    await nextTask();
    expect(released()).toHaveLength(0); // the second prefetch still holds it
    b.abort();
    await nextTask();
    expect(released()).toHaveLength(1);
    // the released request is forgotten: the next prefetch starts a fresh one
    void prefetchRound({ matchId: 'm', roundIndex: 5 }).catch(() => undefined);
    expect(loads(5)).toHaveLength(2);
  });

  it('drops its hold once the request settles', async () => {
    const first = prefetchRound({ matchId: 'm', roundIndex: 6 });
    first.catch(() => undefined);
    replies.get(6)?.reject(new Error('parse failed'));
    await nextTask();
    expect(released()).toHaveLength(0); // settled: nothing to release
    // a later request for the key is released when its own prefetch aborts (no leftover holder)
    const c = new AbortController();
    void prefetchRound({ matchId: 'm', roundIndex: 6 }, c.signal).catch(() => undefined);
    expect(loads(6)).toHaveLength(2);
    c.abort();
    await nextTask();
    expect(released()).toHaveLength(1);
  });

  it('an aborted signal starts nothing', async () => {
    const c = new AbortController();
    c.abort();
    await expect(prefetchRound({ matchId: 'm', roundIndex: 7 }, c.signal)).rejects.toThrow('aborted');
    expect(loads(7)).toHaveLength(0);
  });
});
