/**
 * Round load progress (unit 32): the round cache reports the lookup, a disk hit and the parse steps;
 * the library service turns them into `library:roundProgress` events for the loading screen.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RoundData, RoundLoadProgress } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ParseProgressStep, RoundCache, type RoundCacheProgress } from './roundCache';
import { LibraryService, ROUND_LOAD_SHARE } from './service';
import { fakeParse, makeMatch, testDeps } from './testkit';

let root: string;
let n = 0;
beforeAll(() => {
  root = scratchDir(`32/round-progress-${process.pid}`);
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

/** A parse that reports steps and waits for `release()` before finishing. */
function gatedParse() {
  const base = fakeParse();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const parse = async (file: string, onProgress?: (p: ParseProgressStep) => void): Promise<RoundData> => {
    onProgress?.({ phase: 'read', progress: 0 });
    onProgress?.({ phase: 'container', progress: 0.2 });
    onProgress?.({ phase: 'decode', step: 'pawns', progress: 0.5 });
    await gate;
    onProgress?.({ phase: 'decode', step: 'devices', progress: 0.4 }); // out of order: never goes back
    onProgress?.({ phase: 'assemble', progress: 0.95 });
    return base(file);
  };
  return { parse, release: () => release() };
}

const monotonic = (xs: { progress: number }[]) =>
  xs.every((p, i) => i === 0 || p.progress >= xs[i - 1].progress);

describe('RoundCache progress', () => {
  it('reports parse steps, replays the latest step to a joining caller, then memory and disk hits', async () => {
    const c = dirs();
    const file = path.join(
      makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 1),
      'Match-2026-03-01_10-00-00-1-R01.rec',
    );
    const g = gatedParse();
    const rc = new RoundCache({ parse: g.parse, dir: path.join(c.dataCache, 'rounds'), buildId: 'b' });
    const a: RoundCacheProgress[] = [];
    const b: RoundCacheProgress[] = [];
    const pa = rc.get(file, { onProgress: (p) => a.push(p) });
    await new Promise((r) => setTimeout(r, 30));
    const pb = rc.get(file, { onProgress: (p) => b.push(p) });
    await new Promise((r) => setTimeout(r, 30));
    g.release();
    await Promise.all([pa, pb]);

    expect(a[0]).toEqual({ phase: 'cache', progress: 0 });
    // (the load's own 0.02 lookup step is emitted before the first caller subscribes)
    expect(a.map((p) => p.phase)).toEqual([
      'cache',
      'read',
      'read',
      'container',
      'decode',
      'decode',
      'assemble',
    ]);
    expect(a.find((p) => p.step === 'pawns')?.progress).toBeCloseTo(0.05 + 0.95 * 0.5);
    expect(monotonic(a)).toBe(true);
    expect(a.every((p) => p.phase === 'cache' || p.source === 'parse')).toBe(true);
    // the joining caller: its own lookup, the replayed latest step, then the rest of the shared load
    expect(b[0]).toEqual({ phase: 'cache', progress: 0 });
    expect(b[1]).toMatchObject({ phase: 'decode', step: 'pawns' });
    expect(b.at(-1)).toMatchObject({ phase: 'assemble' });

    const mem: RoundCacheProgress[] = [];
    expect((await rc.get(file, { onProgress: (p) => mem.push(p) })).from).toBe('memory');
    expect(mem.at(-1)).toMatchObject({ phase: 'cache', progress: 1, source: 'memory' });

    await rc.idle();
    rc.clearMemory();
    const disk: RoundCacheProgress[] = [];
    expect((await rc.get(file, { onProgress: (p) => disk.push(p) })).from).toBe('disk');
    expect(disk.map((p) => [p.phase, p.source])).toEqual([
      ['cache', undefined],
      ['cache', 'disk'],
    ]);
  });

  it('a throwing listener never breaks the load', async () => {
    const c = dirs();
    const file = path.join(
      makeMatch(c.replayDir, 'Match-2026-03-02_10-00-00-1', 1),
      'Match-2026-03-02_10-00-00-1-R01.rec',
    );
    const g = gatedParse();
    const rc = new RoundCache({ parse: g.parse, buildId: 'b' });
    g.release();
    const r = await rc.get(file, {
      onProgress: (p) => {
        if (p.phase === 'decode') throw new Error('listener');
      },
    });
    expect(r.from).toBe('parse');
  });
});

describe('LibraryService.getRound progress', () => {
  it('emits queued → cache → parse steps → transfer for one ref, monotonic', async () => {
    const c = dirs();
    makeMatch(c.replayDir, 'Match-2026-03-03_10-00-00-1', 2);
    const g = gatedParse();
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      dataCache: c.dataCache,
      extra: { parse: g.parse },
    });
    const lib = new LibraryService(d);
    const ref = { matchId: 'Match-2026-03-03_10-00-00-1', roundIndex: 1 };
    g.release();
    const round = await lib.getRound(ref);
    expect(round.roundIndex).toBe(1);
    const ev = d.events
      .filter((e) => e.event === 'library:roundProgress')
      .map((e) => e.payload as RoundLoadProgress);
    expect(ev.every((e) => e.ref === ref)).toBe(true);
    expect(ev[0]).toMatchObject({ phase: 'queued', progress: 0 });
    expect(ev.at(-1)).toMatchObject({ phase: 'transfer', progress: ROUND_LOAD_SHARE });
    expect(ev.some((e) => e.phase === 'decode' && e.step === 'pawns' && e.source === 'parse')).toBe(true);
    expect(Math.max(...ev.slice(0, -1).map((e) => e.progress))).toBeLessThanOrEqual(ROUND_LOAD_SHARE);
    expect(monotonic(ev)).toBe(true);

    // the second open is a memory hit: queued → cache → cache(memory) → transfer
    d.events.length = 0;
    await lib.getRound(ref);
    const ev2 = d.events.map((e) => e.payload as RoundLoadProgress);
    expect(ev2.map((e) => e.phase)).toEqual(['queued', 'cache', 'cache', 'transfer']);
    expect(ev2[2].source).toBe('memory');
    await lib.dispose();
  });

  it('a failed load ends with an error event carrying the first line of the message', async () => {
    const c = dirs();
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir, dataCache: c.dataCache });
    const lib = new LibraryService(d);
    const ref = { file: path.join(c.base, 'missing.rec') };
    await expect(lib.getRound(ref)).rejects.toThrow(/Replay not found/);
    const ev = d.events.map((e) => e.payload as RoundLoadProgress);
    expect(ev.at(-1)).toMatchObject({ phase: 'error' });
    expect(ev.at(-1)?.message).toMatch(/^Replay not found/);
    expect(ev.at(-1)?.message).not.toContain('\n');
    await lib.dispose();
  });

  it('mock rounds: simulated steps with mockParseMs, and mock://error fails', async () => {
    const d = testDeps({ archiveDir: path.join(root, 'mock-archive'), extra: { mockParseMs: 60 } });
    d.mock = true;
    const lib = new LibraryService(d);
    const t0 = Date.now();
    await lib.getRound({ mock: 2 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
    const ev = d.events.map((e) => e.payload as RoundLoadProgress);
    expect(ev.filter((e) => e.phase === 'decode').length).toBeGreaterThan(3);
    expect(
      ev.filter((e) => e.phase !== 'queued' && e.phase !== 'transfer').every((e) => e.source === 'mock'),
    ).toBe(true);
    expect(monotonic(ev)).toBe(true);
    d.events.length = 0;
    await expect(lib.getRound({ file: 'mock://error/R01.rec' })).rejects.toThrow(/mock parse failure/);
    expect(d.events.at(-1)?.payload).toMatchObject({
      phase: 'error',
      message: expect.stringMatching(/mock parse failure/),
    });
    await lib.dispose();
  });
});
