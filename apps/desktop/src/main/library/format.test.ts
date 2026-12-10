import fs from 'node:fs';
import path from 'node:path';
import { formatSupport, type ReplayIdentity, UnsupportedReplayError } from '@r6/rec-parser';
import type { DepotDownloadRequest, ReplayBuildNeed, ReplayBuildQuery, RoundLoadProgress } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMatchFolder } from './folders';
import {
  fallbackSummary,
  formatOfIdent,
  identifySummary,
  readRecIdent,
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
  /**
   * Header identities across the seasons the library meets (corpus builds where known). Expected values are the
   * parser's own `formatSupport`, so the desktop follows whatever the parser decides per season (unit 138).
   */
  const IDENTS: ReplayIdentity[] = [
    { version: 'Y9S3', code: 8583286, containerVersion: 8 },
    { version: 'Y9S3', code: 8605680, containerVersion: 8 },
    { version: 'Y9S3', code: 8605680 },
    { version: 'Y10S2_1', code: 9200000, containerVersion: 8 },
    { version: 'Y10S2_1' },
    { version: 'Y10S4_01', code: 9429324, containerVersion: 8 },
    { version: 'Y11S1_Alpha03', code: 9636829, containerVersion: 8 },
    { version: 'Y11S2_1', code: 9900000, containerVersion: 8 },
    { version: 'Y11S2_Release' },
    { version: 'Y11S3_Alpha04', code: 10030685, containerVersion: 8 },
    { version: 'Y11S3_Alpha04', code: 10048442 },
    { version: 'Y11S3_Alpha05', code: 10099999, containerVersion: 8 },
    { version: 'Y11S4_Alpha05', code: 10050079, containerVersion: 8 },
    { version: 'Y12S1_Release', code: 11000000, containerVersion: 8 },
    { version: '' },
    { version: '', containerVersion: 8 },
    { version: 'Release_2027', containerVersion: 8 },
    { version: 'Y8S4', code: 7000000, containerVersion: 8 },
    { version: 'Y5S1' },
    { version: 'Y12S2', containerVersion: 9 },
    { version: 'Y11S3_Alpha04', code: 10048442, containerVersion: 7 },
  ];

  it.each(
    IDENTS.map((id) => [`${id.version || '(empty)'} ${id.code ?? '-'} cv${id.containerVersion ?? '?'}`, id]),
  )('format of %s is the parser formatSupport', (_, id) => {
    const p = formatSupport(id);
    const f = formatOfIdent(id);
    expect(f.format).toBe(p.support);
    expect(f.formatReason).toBe(p.reason);
    expect(f.season).toBe(p.season);
  });

  it('formats cover all three support levels and the old desktop disagreements', () => {
    const formats = new Set(IDENTS.map((id) => formatOfIdent(id).format));
    expect([...formats].sort()).toEqual(['full', 'legacy', 'unsupported']);
    // unknown container versions are never read as the known layout
    expect(formatOfIdent({ version: 'Y12S2', containerVersion: 9 })).toMatchObject({ format: 'unsupported' });
    expect(formatOfIdent({ version: 'Y12S2', containerVersion: 9 }).formatReason).toMatch(
      /container version 9/,
    );
    // the verified Y11S3 build is full with no reason
    expect(formatOfIdent({ version: 'Y11S3_Alpha04', code: 10048442, containerVersion: 8 })).toEqual({
      format: 'full',
      season: 'Y11S3',
    });
  });

  it('identifySummary: format, reason and season from the round header identity (container version too)', async () => {
    const s = await fakeSummarize()(makeMatch(root, 'Match-2026-11-21_23-12-43-2', 1), 'game');
    const bare = { ...s, season: undefined, code: undefined, format: undefined, formatReason: undefined };
    for (const id of IDENTS) {
      const out = await identifySummary({ ...bare, version: '' }, async () => id);
      const p = formatSupport(id);
      expect(out.format, id.version).toBe(p.support);
      expect(out.formatReason, id.version).toBe(p.reason);
      expect(out.season, id.version).toBe(p.season);
      if (id.code) expect(out.code).toBe(id.code);
    }
    // no readable round header: the summary's own version decides
    const none = await identifySummary({ ...bare, version: 'Y11S2_1' }, async () => {
      throw new Error('bad magic');
    });
    expect(none).toMatchObject({ format: formatSupport({ version: 'Y11S2_1' }).support, season: 'Y11S2' });
    // a summary with the code but no format still reads the container version
    const cv = await identifySummary({ ...bare, version: 'Y11S3_Alpha04', code: 10048442 }, async () => ({
      version: 'Y11S3_Alpha04',
      code: 10048442,
      containerVersion: 9,
    }));
    expect(cv).toMatchObject({ format: 'unsupported', code: 10048442, season: 'Y11S3' });
    // ...but not one from a round of another version (a stray file)
    const stray = await identifySummary({ ...bare, version: 'Y11S3_Alpha04', code: 10048442 }, async () => ({
      version: 'Y12S2',
      containerVersion: 9,
    }));
    expect(stray).toMatchObject({ format: 'full', code: 10048442, season: 'Y11S3' });
  });

  it('readRecIdent: a truncated known header throws (next round is tried), an unknown container still reads', async () => {
    const dir = path.join(root, 'ident');
    fs.mkdirSync(dir, { recursive: true });
    const rec = (name: string, cv: number, tail: Buffer) => {
      const f = path.join(dir, name);
      const u = Buffer.alloc(4);
      u.writeUInt32LE(cv);
      fs.writeFileSync(f, Buffer.concat([Buffer.from('dissect\0', 'latin1'), u, tail]));
      return f;
    };
    await expect(readRecIdent(rec('cut.rec', 8, Buffer.from([1, 2, 3])))).rejects.toThrow(/cut\.rec/);
    await expect(readRecIdent(path.join(dir, 'missing.rec'))).rejects.toThrow();
    fs.writeFileSync(path.join(dir, 'bad.rec'), 'not a replay at all');
    await expect(readRecIdent(path.join(dir, 'bad.rec'))).rejects.toThrow();
    const unknown = await readRecIdent(rec('cv9.rec', 9, Buffer.alloc(64)));
    expect(unknown.containerVersion).toBe(9);
    expect(formatOfIdent(unknown).format).toBe('unsupported');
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
        profile: formatSupport({ version: 'Y11S3_Alpha04', code: 10048442, containerVersion: 8 }),
      } as never;
    });
    expect(some).toMatchObject({ format: 'full', season: 'Y11S3', code: 10048442, finalScore: [2, 0] });
    expect(some.formatReason).toBe('1 of 3 round(s) unreadable: read past end');

    // rounds that read carry their profile (summarizeRound): the match format is the parser's, never full by season
    for (const id of IDENTS) {
      const p = formatSupport(id);
      const fb = await fallbackSummary(mf, 'game', new Error('boom'), async (file, i) => ({
        header: {
          version: id.version,
          code: id.code ?? 0,
          worldId: '42',
          gameModeId: '1',
          matchType: 2,
          teamNames: ['A', 'B'],
          startTime: 1000,
          endTime: 2000,
          finalScores: [0, 0],
          startingScores: [0, 0],
        } as never,
        players: [],
        summary: { ...tpl.rounds[i], file },
        profile: p,
      }));
      expect(fb.format, id.version).toBe(p.support);
      expect(fb.season, id.version).toBe(p.season);
      expect(fb.formatReason, id.version).toBe(
        p.support === 'full' ? ['boom', p.reason].filter(Boolean).join('; ') : `${p.reason}; boom`,
      );
    }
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
