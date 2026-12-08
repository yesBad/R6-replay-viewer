import fs from 'node:fs';
import path from 'node:path';
import { UnsupportedReplayError } from '@r6/rec-parser';
import type { DepotDownloadRequest, ReplayBuildNeed, ReplayBuildQuery, RoundLoadProgress } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMatchFolder } from './folders';
import {
  fallbackSummary,
  formatOfVersion,
  identifySummary,
  roundErrorMessage,
  startFromMatchId,
} from './format';
import { LibraryService } from './service';
import { fakeParse, fakeSummarize, makeMatch, testDeps } from './testkit';

let root: string;
let n = 0;
const dirs = () => {
  const base = path.join(root, `c${n++}`);
  const replayDir = path.join(base, 'game', 'MatchReplay');
  fs.mkdirSync(replayDir, { recursive: true });
  return { base, replayDir, archiveDir: path.join(base, 'archive') };
};

beforeAll(() => {
  root = scratchDir(`76/library-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('replay format and identity', () => {
  it('format from the version: Siege X and later full, older unsupported until unit 79', () => {
    expect(formatOfVersion('Y11S3_Alpha04')).toEqual({ format: 'full' });
    expect(formatOfVersion('Y10S1')).toEqual({ format: 'full' });
    expect(formatOfVersion('')).toEqual({ format: 'full' });
    const old = formatOfVersion('Y8S4');
    expect(old.format).toBe('unsupported');
    expect(old.formatReason).toContain('Y8S4');
  });

  it('identifySummary adds season, code and format from the first readable round header', async () => {
    const s = await fakeSummarize()(makeMatch(root, 'Match-2026-11-21_23-12-43-1', 2), 'game');
    const reads: string[] = [];
    const id = await identifySummary({ ...s, version: 'Y11S3_Alpha04' }, async (f) => {
      reads.push(f);
      if (reads.length === 1) throw new Error('unreadable');
      return { version: 'Y11S3_Alpha04', code: 10030685 };
    });
    expect(id).toMatchObject({ season: 'Y11S3', code: 10030685, format: 'full' });
    expect(reads).toHaveLength(2);
    // A parser-provided format is kept.
    const kept = await identifySummary({ ...s, format: 'legacy', formatReason: 'r', code: 1 }, async () => {
      throw new Error('not called');
    });
    expect(kept).toMatchObject({ format: 'legacy', formatReason: 'r', code: 1 });
  });

  it('fallback summary: headers that still read are used, the rest listed from files', async () => {
    const mf = await readMatchFolder(makeMatch(root, 'Match-2026-11-30_21-40-24-4668', 3));
    if (!mf) throw new Error('no folder');
    const tpl = await fakeSummarize()(mf.folder, 'game');
    const none = await fallbackSummary(
      mf,
      'game',
      new UnsupportedReplayError('Y5S1 is not supported'),
      async () => {
        throw new Error('bad magic');
      },
    );
    expect(none).toMatchObject({
      matchId: mf.matchId,
      format: 'unsupported',
      formatReason: 'Y5S1 is not supported',
      mapName: 'Unreadable replay',
      players: [],
    });
    expect(none.rounds.map((r) => r.roundIndex)).toEqual([0, 1, 2]);
    expect(none.startTime).toBe(startFromMatchId(mf.matchId));
    expect(none.totalBytes).toBe(mf.files.reduce((s, f) => s + f.size, 0));

    const some = await fallbackSummary(mf, 'game', new Error('read past end'), async (file, i) => {
      if (i === 2) throw new Error('read past end');
      return {
        header: {
          version: 'Y11S3_Alpha04',
          code: 10048442,
          worldId: '42',
          gameModeId: '1',
          matchType: 2,
          teamNames: ['A', 'B'],
          startTime: 1000,
          endTime: 2000,
          finalScores: [i + 1, 0],
          startingScores: [0, 0],
        },
        players: [],
        summary: { ...tpl.rounds[i], file },
      } as never;
    });
    expect(some).toMatchObject({ format: 'full', season: 'Y11S3', code: 10048442, finalScore: [2, 0] });
    expect(some.formatReason).toBe('1 of 3 round(s) unreadable: read past end');
  });

  it('clear messages for truncated and unsupported rounds', () => {
    expect(roundErrorMessage(new RangeError('read past end'), 'C:\\x\\M-R05.rec')).toMatch(
      /M-R05\.rec is incomplete or damaged \(read past end\); the match's other rounds/,
    );
    expect(roundErrorMessage(new UnsupportedReplayError('Y5S1 layout'), 'a.rec')).toContain(
      'not supported: Y5S1',
    );
    expect(roundErrorMessage(new Error('boom'), 'a.rec')).toBe('boom');
  });
});

describe('library rounds carry RoundData.build', () => {
  function setup(o: { auto: boolean; need: ReplayBuildNeed; failDownload?: boolean }) {
    const c = dirs();
    makeMatch(c.replayDir, 'Match-2026-11-22_15-47-23-1', 2);
    const queries: ReplayBuildQuery[] = [];
    const downloads: DepotDownloadRequest[] = [];
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      extra: {
        readIdent: async () => ({ version: 'Y11S3_Alpha04', code: 10030685 }),
        resolveBuild: async (q) => {
          queries.push(q);
          return { ...o.need, version: q.version, code: q.code };
        },
        downloadBuild: async (req) => {
          if (o.failDownload) throw new Error('game downloads are not available yet (unit 75)');
          downloads.push(req);
          return { jobId: `job-${downloads.length}` };
        },
      },
    });
    d.settings.depot = { autoDownload: o.auto };
    return { lib: new LibraryService(d), d, queries, downloads };
  }
  const ref = { matchId: 'Match-2026-11-22_15-47-23-1', roundIndex: 1 };

  it('summaries carry season and code; a served round gets the build, no download', async () => {
    const { lib, queries, downloads } = setup({
      auto: true,
      need: { version: '', available: true, buildKey: 'live' },
    });
    const [m] = await lib.list();
    expect(m).toMatchObject({ season: 'Y11S3', code: 10030685, format: 'full' });
    const r = await lib.getRound(ref);
    expect(r.build).toMatchObject({ available: true, buildKey: 'live' });
    expect(queries[0]).toMatchObject({
      version: r.header.version,
      code: r.header.code,
      worldId: r.header.worldId,
    });
    expect(downloads).toEqual([]);
    await lib.dispose();
  });

  it('autoDownload off: only sets build', async () => {
    const { lib, downloads } = setup({
      auto: false,
      need: { version: '', available: false, missing: 'build' },
    });
    const r = await lib.getRound(ref);
    expect(r.build).toMatchObject({ available: false, missing: 'build' });
    expect(downloads).toEqual([]);
    await lib.dispose();
  });

  it('autoDownload on: queues core + map without blocking the round, reports progress', async () => {
    const { lib, d, downloads } = setup({
      auto: true,
      need: {
        version: '',
        available: false,
        missing: 'build',
        season: 'Y11S3',
        reason: 'no game install found',
      },
    });
    const r = await lib.getRound(ref);
    expect(downloads).toEqual([
      { code: r.header.code, season: 'Y11S3', scope: 'core' },
      { code: r.header.code, season: 'Y11S3', scope: 'map', worldId: r.header.worldId },
    ]);
    expect(r.build).toMatchObject({ available: false, missing: 'build', jobId: 'job-2' });
    const steps = d.events
      .filter((e) => e.event === 'library:roundProgress')
      .map((e) => e.payload as RoundLoadProgress);
    expect(steps.some((p) => p.step === 'gameFiles' && /downloading build/.test(p.message ?? ''))).toBe(true);
    expect(steps.at(-1)?.phase).toBe('transfer');
    await lib.dispose();
  });

  it('autoDownload on with only the map missing queues the map; a refused download still opens the round', async () => {
    let s = setup({ auto: true, need: { version: '', available: false, missing: 'map' } });
    await s.lib.getRound(ref);
    expect(s.downloads.map((x) => x.scope)).toEqual(['map']);
    await s.lib.dispose();

    s = setup({ auto: true, need: { version: '', available: false, missing: 'map' }, failDownload: true });
    const r = await s.lib.getRound(ref);
    expect(r.build?.reason).toContain('download not started');
    await s.lib.dispose();

    s = setup({ auto: true, need: { version: '', available: false, missing: 'login' } });
    expect((await s.lib.getRound(ref)).build?.missing).toBe('login');
    expect(s.downloads).toEqual([]);
    await s.lib.dispose();
  });

  it('a round that fails to parse fails alone; the match stays listed and its other rounds open', async () => {
    const c = dirs();
    makeMatch(c.replayDir, 'Match-2026-11-30_21-40-24-4668', 5);
    const parse = fakeParse();
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      extra: {
        parse: async (file) => {
          if (file.endsWith('-R05.rec')) throw new RangeError('read past end');
          return parse(file);
        },
      },
    });
    const lib = new LibraryService(d);
    expect((await lib.list()).map((m) => m.rounds.length)).toEqual([5]);
    const id = 'Match-2026-11-30_21-40-24-4668';
    await expect(lib.getRound({ matchId: id, roundIndex: 4 })).rejects.toThrow(
      /R05\.rec is incomplete or damaged/,
    );
    for (const i of [0, 1, 2, 3])
      expect((await lib.getRound({ matchId: id, roundIndex: i })).roundIndex).toBe(i);
    await lib.dispose();
  });
});
