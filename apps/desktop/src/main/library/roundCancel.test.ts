/**
 * Unit 97: cancelling round loads. The round cache counts the callers of an in-flight load and aborts it when
 * the last one leaves; the service cancels a request by handle (`releaseRound`), without an error event, and
 * confirms it with `library:roundCancelled` after its last progress event.
 */
import fs from 'node:fs';
import path from 'node:path';
import { decodeRound } from '@r6/rec-parser';
import type { RoundData, RoundLoadProgress } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CancelledError } from '../workers/abort';
import { type ParseProgressStep, RoundCache } from './roundCache';
import { LibraryService, ROUND_CANCELLED } from './service';
import { fakeParse, makeMatch, testDeps, waitFor } from './testkit';

let root: string;
let n = 0;
beforeAll(() => {
  root = scratchDir(`97/round-cancel-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function dirs() {
  const base = path.join(root, `c${n++}`);
  const replayDir = path.join(base, 'game', 'MatchReplay');
  fs.mkdirSync(replayDir, { recursive: true });
  fs.writeFileSync(path.join(base, 'game', 'datapc64.forge'), '');
  return { base, replayDir, archiveDir: path.join(base, 'archive'), dataCache: path.join(base, 'cache') };
}

function recFile(replayDir: string, match = 'Match-2026-03-01_10-00-00-1', rounds = 2, i = 1): string {
  return path.join(makeMatch(replayDir, match, rounds), `${match}-R${String(i).padStart(2, '0')}.rec`);
}

/**
 * A parse that reports a step, then waits until `finish()` — or rejects when its signal fires, like the worker
 * pool terminating the worker. Records every call's signal.
 */
function abortableParse() {
  const base = fakeParse();
  const calls: { file: string; signal?: AbortSignal }[] = [];
  let finish: () => void = () => undefined;
  let gate = new Promise<void>((r) => {
    finish = r;
  });
  const parse = async (
    file: string,
    onProgress?: (p: ParseProgressStep) => void,
    signal?: AbortSignal,
  ): Promise<RoundData> => {
    calls.push({ file, signal });
    onProgress?.({ phase: 'decode', step: 'pawns', progress: 0.4 });
    await new Promise<void>((resolve, reject) => {
      gate.then(resolve);
      signal?.addEventListener('abort', () => reject(new CancelledError('worker terminated')), {
        once: true,
      });
    });
    return base(file);
  };
  return {
    parse,
    calls,
    finish: () => {
      finish();
      gate = new Promise<void>((r) => {
        finish = r;
      });
    },
  };
}

describe('RoundCache cancellation', () => {
  it('the last caller leaving aborts the parse; the next get starts a new one', async () => {
    const c = dirs();
    const file = recFile(c.replayDir);
    const p = abortableParse();
    const rc = new RoundCache({ parse: p.parse, dir: path.join(c.dataCache, 'rounds'), buildId: 'b' });
    const ac = new AbortController();
    const first = rc.get(file, { signal: ac.signal });
    await waitFor(() => p.calls.length === 1);
    expect(rc.loading).toBe(1);
    ac.abort();
    await expect(first).rejects.toBeInstanceOf(CancelledError);
    expect(p.calls[0].signal?.aborted).toBe(true);
    expect(rc.loading).toBe(0);
    // a fresh load, with its own signal
    const again = rc.get(file);
    await waitFor(() => p.calls.length === 2);
    expect(p.calls[1].signal?.aborted).toBe(false);
    p.finish();
    expect((await again).from).toBe('parse');
    await rc.idle();
    // the cancelled parse never wrote a cache file; the finished one did
    expect(fs.readdirSync(path.join(c.dataCache, 'rounds')).filter((f) => f.endsWith('.r6rd'))).toHaveLength(
      1,
    );
  });

  it('a caller leaving while another still waits keeps the load', async () => {
    const c = dirs();
    const file = recFile(c.replayDir);
    const p = abortableParse();
    const rc = new RoundCache({ parse: p.parse, buildId: 'b' });
    const ac = new AbortController();
    const leaving = rc.get(file, { signal: ac.signal });
    const staying = rc.get(file, { signal: new AbortController().signal });
    await waitFor(() => p.calls.length === 1);
    ac.abort();
    await expect(leaving).rejects.toBeInstanceOf(CancelledError);
    expect(p.calls[0].signal?.aborted).toBe(false);
    p.finish();
    expect((await staying).round.roundIndex).toBe(0);
    expect(p.calls).toHaveLength(1);
  });

  it('a caller without a signal (prefetch, stats warm-up) keeps the load for good', async () => {
    const c = dirs();
    const file = recFile(c.replayDir);
    const p = abortableParse();
    const rc = new RoundCache({ parse: p.parse, buildId: 'b' });
    const warm = rc.get(file, { keep: false });
    const ac = new AbortController();
    const user = rc.get(file, { signal: ac.signal });
    await waitFor(() => p.calls.length === 1);
    ac.abort();
    await expect(user).rejects.toBeInstanceOf(CancelledError);
    expect(p.calls[0].signal?.aborted).toBe(false);
    p.finish();
    await expect(warm).resolves.toMatchObject({ from: 'parse' });
  });

  it('decodes disk hits with `decode` (off-thread in the app); falls back to a parse on a bad file', async () => {
    const c = dirs();
    const file = recFile(c.replayDir);
    const dir = path.join(c.dataCache, 'rounds');
    const parse = fakeParse();
    await new RoundCache({ parse, dir, buildId: 'b' }).get(file).then(() => undefined);
    // wait for the background write
    await waitFor(() => fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.endsWith('.r6rd')));
    const decoded: string[] = [];
    const parses: string[] = [];
    const rc = new RoundCache({
      parse: fakeParse(parses),
      decode: async (f) => {
        decoded.push(f);
        return decodeRound(new Uint8Array(fs.readFileSync(f)));
      },
      dir,
      buildId: 'b',
    });
    const hit = await rc.get(file);
    expect(hit.from).toBe('disk');
    expect(decoded).toHaveLength(1);
    expect(decoded[0].endsWith('.r6rd')).toBe(true);
    expect(parses).toHaveLength(0);
    // a decoder failure (stale / corrupt file) parses instead
    const bad = new RoundCache({
      parse: fakeParse(parses),
      decode: async () => {
        throw new Error('truncated round cache file');
      },
      dir,
      buildId: 'b',
    });
    expect((await bad.get(file)).from).toBe('parse');
    expect(parses).toHaveLength(1);
    // no cache file: decode is not even called
    const none: string[] = [];
    const miss = new RoundCache({
      parse: fakeParse(),
      decode: async (f) => {
        none.push(f);
        throw new Error('unreachable');
      },
      dir: path.join(c.dataCache, 'other'),
      buildId: 'b',
    });
    expect((await miss.get(file)).from).toBe('parse');
    expect(none).toEqual([]);
  });

  it('cancelling during a disk decode does not fall back to a parse', async () => {
    const c = dirs();
    const file = recFile(c.replayDir);
    const dir = path.join(c.dataCache, 'rounds');
    // a first load writes the cache file this cache will find
    const rc0 = new RoundCache({ parse: fakeParse(), dir, buildId: 'b' });
    await rc0.get(file);
    await rc0.idle();
    expect(fs.readdirSync(dir).some((f) => f.endsWith('.r6rd'))).toBe(true);
    const parses: string[] = [];
    let decodeSignal: AbortSignal | undefined;
    const rc = new RoundCache({
      parse: fakeParse(parses),
      decode: (_f, signal) => {
        decodeSignal = signal;
        return new Promise<RoundData>((_res, rej) =>
          signal?.addEventListener('abort', () => rej(new CancelledError('worker terminated'))),
        );
      },
      dir,
      buildId: 'b',
    });
    const ac = new AbortController();
    const p = rc.get(file, { signal: ac.signal });
    await waitFor(() => !!decodeSignal);
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(CancelledError);
    await new Promise((r) => setTimeout(r, 20));
    expect(decodeSignal?.aborted).toBe(true);
    expect(parses).toEqual([]);
  });
});

describe('LibraryService.releaseRound', () => {
  it('cancels a request: rejects at once, no error event, roundCancelled after its last progress', async () => {
    const c = dirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 2);
    const p = abortableParse();
    const d = testDeps({ ...c, extra: { parse: p.parse } });
    const svc = new LibraryService(d);
    const ref = { matchId: 'Match-2026-03-01_10-00-00-1', roundIndex: 0 };
    const req = svc.getRound(ref, { handle: 'h1' });
    await waitFor(() => p.calls.length === 1);
    expect(svc.pendingRequests).toBe(1);
    svc.releaseRound('h1');
    await expect(req).rejects.toThrow(ROUND_CANCELLED);
    expect(p.calls[0].signal?.aborted).toBe(true);
    expect(svc.pendingRequests).toBe(0);
    const evs = d.events.filter(
      (e) => e.event === 'library:roundProgress' || e.event === 'library:roundCancelled',
    );
    expect(evs.at(-1)).toEqual({ event: 'library:roundCancelled', payload: { ref, handle: 'h1' } });
    const phases = evs
      .filter((e) => e.event === 'library:roundProgress')
      .map((e) => (e.payload as RoundLoadProgress).phase);
    expect(phases).not.toContain('error');
    expect(phases).toContain('decode');
    // unknown / finished handles: nothing happens
    const before = d.events.length;
    svc.releaseRound('h1');
    svc.releaseRound('nope');
    expect(d.events.length).toBe(before);
    // opening it again parses afresh and loads fully
    const again = svc.getRound(ref, { handle: 'h2' });
    await waitFor(() => p.calls.length === 2);
    p.finish();
    expect((await again).roundIndex).toBe(0);
    await svc.dispose();
  });

  it('the launch prefetch (no handle) keeps the parse when the player releases its request', async () => {
    const c = dirs();
    const file = recFile(c.replayDir);
    const p = abortableParse();
    const d = testDeps({ ...c, extra: { parse: p.parse } });
    const svc = new LibraryService(d);
    const prefetch = svc.getRound({ file });
    const player = svc.getRound({ file }, { handle: 'p1' });
    await waitFor(() => p.calls.length === 1);
    svc.releaseRound('p1');
    await expect(player).rejects.toThrow(ROUND_CANCELLED);
    expect(p.calls[0].signal?.aborted).toBe(false);
    p.finish();
    await expect(prefetch).resolves.toMatchObject({ roundIndex: 0 });
    expect(p.calls).toHaveLength(1);
    await svc.dispose();
  });

  it('a released round of another match does not delay the next one', async () => {
    const c = dirs();
    const a = recFile(c.replayDir, 'Match-2026-03-01_10-00-00-1', 1);
    const b = recFile(c.replayDir, 'Match-2026-03-02_10-00-00-1', 1);
    const p = abortableParse();
    const d = testDeps({ ...c, extra: { parse: p.parse } });
    const svc = new LibraryService(d);
    const first = svc.getRound({ file: a }, { handle: 'a' });
    await waitFor(() => p.calls.length === 1);
    svc.releaseRound('a');
    await expect(first).rejects.toThrow(ROUND_CANCELLED);
    const second = svc.getRound({ file: b }, { handle: 'b' });
    await waitFor(() => p.calls.length === 2);
    expect(p.calls[1].file).toBe(b);
    p.finish();
    await expect(second).resolves.toMatchObject({ ref: { file: b } });
    await svc.dispose();
  });

  it('mock rounds (R6_MOCK_PARSE_MS) cancel between their simulated steps', async () => {
    const c = dirs();
    const d = testDeps({ ...c, extra: { mock: true, mockParseMs: 2000 } });
    const svc = new LibraryService(d);
    const t0 = Date.now();
    const req = svc.getRound({ mock: 3 }, { handle: 'm' });
    await new Promise((r) => setTimeout(r, 300));
    svc.releaseRound('m');
    await expect(req).rejects.toThrow(ROUND_CANCELLED);
    expect(Date.now() - t0).toBeLessThan(1500);
    const progress = d.events.filter((e) => e.event === 'library:roundProgress');
    const count = progress.length;
    await new Promise((r) => setTimeout(r, 400));
    // nothing after the cancel
    expect(d.events.filter((e) => e.event === 'library:roundProgress')).toHaveLength(count);
    expect(d.events.at(-1)?.event).toBe('library:roundCancelled');
  });
});
