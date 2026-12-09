/**
 * Integration of unit 97 (abandoned round loads are released) with unit 101 (the next round's destruction
 * warm-up prefetches it): a prefetch is wanted until it arrives, so main must not be told to stop its parse.
 */
import { describe, expect, it, vi } from 'vitest';

const calls: string[] = [];
vi.mock('../bridge', () => ({
  invoke: vi.fn((channel: string) => {
    calls.push(channel);
    // the round parse never answers in this test: the request stays pending
    if (channel === 'library:getRound') return new Promise(() => {});
    return Promise.resolve(undefined);
  }),
}));
vi.mock('./events', () => ({ subscribe: () => () => {} }));

const { prefetchRound } = await import('./index');

describe('round prefetch', () => {
  it('keeps its request while pending (not released as abandoned)', async () => {
    void prefetchRound({ matchId: 'm', roundIndex: 4 }).catch(() => undefined);
    // unit 97 checks unheld requests on the next task
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toContain('library:getRound');
    expect(calls).not.toContain('library:releaseRound');
  });
});
