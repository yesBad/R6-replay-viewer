import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchSound, MediaUnavailable } from './preview';

const res = (status: number) => new Response(status === 200 ? 'ok' : null, { status });

describe('fetchSound (r6snd:// status contract)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('retries 503 (not ready) with backoff until the media is served', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn().mockResolvedValueOnce(res(503)).mockResolvedValueOnce(res(503));
    fetch.mockResolvedValue(res(200));
    vi.stubGlobal('fetch', fetch);
    const p = fetchSound('r6snd://media/1.wav');
    await vi.advanceTimersByTimeAsync(1000);
    expect((await p).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('gives up on a 503 that never clears', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => res(503)),
    );
    const p = fetchSound('r6snd://media/2.wav');
    const done = expect(p).rejects.toThrow('HTTP 503');
    await vi.advanceTimersByTimeAsync(5000);
    await done;
  });

  it('reports 404 as unavailable media, other statuses as errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => res(404)),
    );
    await expect(fetchSound('r6snd://media/3.ogg')).rejects.toBeInstanceOf(MediaUnavailable);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => res(500)),
    );
    const e = await fetchSound('r6snd://media/4.ogg').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(MediaUnavailable);
  });
});
