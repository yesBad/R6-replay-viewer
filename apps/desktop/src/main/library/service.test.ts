import fs from 'node:fs';
import path from 'node:path';
import { createMockLibrary, createMockMatchDetail, type MatchSummary } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RoundCache } from './roundCache';
import { LibraryService, resolveRecFile } from './service';
import { fakeParse, makeMatch, testDeps, waitFor } from './testkit';
import { LibraryWatcher, watchIgnored } from './watcher';

let root: string;
let n = 0;
function caseDirs() {
  const base = path.join(root, `c${n++}`);
  const gameDir = path.join(base, 'game');
  fs.mkdirSync(path.join(gameDir, 'MatchReplay'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'datapc64.forge'), '');
  return {
    base,
    gameDir,
    replayDir: path.join(gameDir, 'MatchReplay'),
    archiveDir: path.join(base, 'archive'),
    dataCache: path.join(base, 'cache'),
    extraDir: path.join(base, 'extra'),
  };
}

beforeAll(() => {
  root = scratchDir(`18/library-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('LibraryService scan', () => {
  it('lists game, extra and archive matches, newest first, game copy preferred', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 3);
    makeMatch(c.replayDir, 'Match-2026-03-02_10-00-00-1', 2);
    makeMatch(c.replayDir, 'DissectTmp', 1);
    fs.mkdirSync(path.join(c.replayDir, 'Match-2026-03-09_10-00-00-1')); // empty → skipped
    makeMatch(c.extraDir, 'Match-2026-02-01_10-00-00-1', 1);
    makeMatch(c.archiveDir, 'Match-2026-01-01_10-00-00-1', 4); // rolled off the game dir
    makeMatch(c.archiveDir, 'Match-2026-03-01_10-00-00-1', 3); // archived copy of a game match
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir, dataCache: c.dataCache });
    d.settings.core.replayDirs = [c.extraDir];
    const lib = new LibraryService(d);
    const list = await lib.list();
    expect(list.map((m) => [m.matchId, m.source, m.archived, m.rounds.length])).toEqual([
      ['Match-2026-03-02_10-00-00-1', 'game', false, 2],
      ['Match-2026-03-01_10-00-00-1', 'game', true, 3],
      ['Match-2026-02-01_10-00-00-1', 'extra', false, 1],
      ['Match-2026-01-01_10-00-00-1', 'archive', true, 4],
    ]);
    expect(list[1].folder).toBe(path.join(c.replayDir, 'Match-2026-03-01_10-00-00-1'));
    expect(d.events.filter((e) => e.event === 'library:scanProgress').length).toBe(5);
    await lib.dispose();
  });

  it('uses the on-disk summary cache (size+mtime) across restarts', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 2);
    makeMatch(c.replayDir, 'Match-2026-03-02_10-00-00-1', 2);
    const d1 = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir, dataCache: c.dataCache });
    const a = new LibraryService(d1);
    await a.list();
    expect(d1.summarizeCalls).toHaveLength(2);
    await a.dispose();
    expect(fs.existsSync(path.join(c.dataCache, 'library-summaries.json'))).toBe(true);

    const d2 = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir, dataCache: c.dataCache });
    const b = new LibraryService(d2);
    expect(await b.list()).toHaveLength(2);
    expect(d2.summarizeCalls).toHaveLength(0); // all from cache
    // A new round in one match invalidates only that match.
    makeMatch(c.replayDir, 'Match-2026-03-02_10-00-00-1', 3);
    await b.rescan();
    expect(d2.summarizeCalls).toEqual([path.join(c.replayDir, 'Match-2026-03-02_10-00-00-1')]);
    expect(d2.events.some((e) => e.event === 'library:changed')).toBe(true);
    await b.dispose();
  });

  it('skips unreadable matches and handles a missing replay dir', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 1);
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir });
    const summarize = d.summarize;
    d.summarize = async (f, s) => {
      if (f.endsWith('-1')) throw new Error('bad header');
      return summarize(f, s);
    };
    const lib = new LibraryService(d);
    const list = await lib.list();
    expect(list.map((m) => [m.matchId, m.format, m.formatReason, m.rounds.length])).toEqual([
      ['Match-2026-03-01_10-00-00-1', 'unsupported', 'bad header', 1],
    ]);
    expect(d.logs.join('\n')).toContain('bad header');
    await expect(lib.getRound({ matchId: 'Match-2026-03-01_10-00-00-1', roundIndex: 0 })).rejects.toThrow(
      /not supported: bad header/,
    );
    const none = new LibraryService(testDeps({ archiveDir: path.join(c.base, 'nope') }));
    expect(await none.list()).toEqual([]);
    await Promise.all([lib.dispose(), none.dispose()]);
  });

  it('addReplayDir validates, persists the dir and rescans', async () => {
    const c = caseDirs();
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir });
    const lib = new LibraryService(d);
    lib.start();
    expect(await lib.list()).toEqual([]);
    await expect(lib.addReplayDir(path.join(c.base, 'missing'))).rejects.toThrow(/Not a folder/);
    // A single match folder works as a replay dir too.
    const single = makeMatch(c.extraDir, 'Match-2026-04-01_10-00-00-1', 2);
    await lib.addReplayDir(single);
    await lib.addReplayDir(single); // no duplicate
    expect(d.settings.core.replayDirs).toEqual([single]);
    const list = await lib.list();
    expect(list.map((m) => [m.matchId, m.source])).toEqual([['Match-2026-04-01_10-00-00-1', 'extra']]);
    expect(d.events.filter((e) => e.event === 'library:changed').length).toBeGreaterThanOrEqual(1);
    await lib.dispose();
  });
});

describe('LibraryService rounds', () => {
  it('getRound by matchId+index, by file and by folder; parsed once (cached)', async () => {
    const c = caseDirs();
    const folder = makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 3);
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir, dataCache: c.dataCache });
    const lib = new LibraryService(d);
    const r = await lib.getRound({ matchId: 'Match-2026-03-01_10-00-00-1', roundIndex: 1 });
    expect(r.matchId).toBe('Match-2026-03-01_10-00-00-1');
    expect(r.roundIndex).toBe(1);
    expect(r.ref).toEqual({ matchId: 'Match-2026-03-01_10-00-00-1', roundIndex: 1 });
    const file = path.join(folder, 'Match-2026-03-01_10-00-00-1-R02.rec');
    const byFile = await lib.getRound({ file });
    expect(byFile.ref).toEqual({ file });
    expect(byFile.roundIndex).toBe(1);
    expect(d.parseCalls).toEqual([file]); // memory cache
    const byFolder = await lib.getRound({ file: folder });
    expect(byFolder.file).toBe(path.join(folder, 'Match-2026-03-01_10-00-00-1-R01.rec'));
    await expect(lib.getRound({ matchId: 'Match-nope', roundIndex: 0 })).rejects.toThrow(/Match not found/);
    await expect(lib.getRound({ matchId: 'Match-2026-03-01_10-00-00-1', roundIndex: 9 })).rejects.toThrow(
      /Round not found/,
    );
    await expect(lib.getRound({ file: path.join(c.base, 'x.rec') })).rejects.toThrow(/Replay not found/);
    // Mock refs always work.
    expect((await lib.getRound({ mock: 3 })).players).toHaveLength(10);
    expect((await lib.getRound({ file: 'mock://Match-X/R02.rec' })).roundIndex).toBe(1);
    await lib.dispose();
  });

  it('a directly opened round outside the library gets a match detail (R6_OPEN_REPLAY)', async () => {
    const c = caseDirs();
    const loose = makeMatch(path.join(c.base, 'downloads'), 'Match-2026-05-05_10-00-00-9', 2);
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir });
    const lib = new LibraryService(d);
    const file = path.join(loose, 'Match-2026-05-05_10-00-00-9-R02.rec');
    const r = await lib.getRound({ file });
    expect(r.matchId).toBe('Match-2026-05-05_10-00-00-9');
    const m = await lib.getMatch('Match-2026-05-05_10-00-00-9');
    expect(m?.rounds).toHaveLength(2);
    expect(m?.source).toBe('extra');
    expect(await lib.list()).toEqual([]); // not added to the library list
    await lib.dispose();
  });

  it('getMatch returns stats over the parsed rounds (partial until all); background warm-up fills them', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 2);
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir, dataCache: c.dataCache });
    const lib = new LibraryService(d);
    const id = 'Match-2026-03-01_10-00-00-1';
    const none = await lib.getMatch(id);
    expect(none?.stats).toBeUndefined();
    expect(none?.statsRounds).toEqual({ parsed: 0, failed: 0, total: 2 });
    await lib.getRound({ matchId: id, roundIndex: 0 });
    // partial: the first round's stats, flagged as 1 of 2
    const half = await lib.getMatch(id);
    expect(half?.stats?.rounds.map((r) => r.roundIndex)).toEqual([0]);
    expect(half?.statsRounds).toEqual({ parsed: 1, failed: 0, total: 2 });
    await lib.getRound({ matchId: id, roundIndex: 1 });
    const m = await lib.getMatch(id);
    expect(m?.statsRounds).toBeUndefined();
    expect(m?.stats?.rounds.map((r) => r.roundIndex)).toEqual([0, 1]);
    expect(m?.stats?.players).toHaveLength(10);
    expect(await lib.getMatch('Match-unknown')).toBeNull();
    await lib.dispose();

    // Persisted: a new service answers with stats without parsing.
    const d2 = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir, dataCache: c.dataCache });
    const lib2 = new LibraryService(d2);
    expect((await lib2.getMatch(id))?.stats?.rounds).toHaveLength(2);
    expect(d2.parseCalls).toEqual([]);
    await lib2.dispose();

    // Warm-up: a fresh cache parses the rounds in the background and emits library:matchUpdated.
    const c3 = caseDirs();
    makeMatch(c3.replayDir, id, 3);
    const d3 = testDeps({
      replayDir: c3.replayDir,
      archiveDir: c3.archiveDir,
      dataCache: c3.dataCache,
      extra: { warmStats: true },
    });
    const lib3 = new LibraryService(d3);
    expect((await lib3.getMatch(id))?.stats).toBeUndefined();
    type Upd = { stats?: { rounds: unknown[] }; statsRounds?: { parsed: number } };
    const updates = () =>
      d3.events.filter((e) => e.event === 'library:matchUpdated').map((e) => e.payload as Upd);
    await waitFor(() => updates().some((u) => u.stats && !u.statsRounds));
    // one update per round, the scoreboard filling in: 1 of 3, 2 of 3, then complete
    expect(updates().map((u) => u.statsRounds?.parsed ?? 'all')).toEqual([1, 2, 'all']);
    expect(updates()[0].stats?.rounds).toHaveLength(1);
    expect(d3.parseCalls).toHaveLength(3);
    const done = await lib3.getMatch(id);
    expect(done?.stats?.rounds).toHaveLength(3);
    expect(done?.statsRounds).toBeUndefined();
    await lib3.dispose();
  });

  it('a round that cannot be parsed does not hide the stats of the others', async () => {
    const c = caseDirs();
    const id = 'Match-2026-03-02_10-00-00-1';
    makeMatch(c.replayDir, id, 3);
    const calls: string[] = [];
    const ok = fakeParse(calls);
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      dataCache: c.dataCache,
      extra: {
        warmStats: true,
        parse: async (file: string) => {
          if (/-R02\.rec$/i.test(file)) throw new Error('corrupt round');
          return ok(file);
        },
      },
    });
    const lib = new LibraryService(d);
    await lib.getMatch(id);
    type Upd = {
      stats?: { rounds: { roundIndex: number }[] };
      statsRounds?: { parsed: number; failed: number };
    };
    const last = () =>
      d.events
        .filter((e) => e.event === 'library:matchUpdated')
        .map((e) => e.payload as Upd)
        .at(-1);
    await waitFor(() => (last()?.statsRounds?.parsed ?? 0) + (last()?.statsRounds?.failed ?? 0) === 3);
    expect(last()?.statsRounds).toEqual({ parsed: 2, failed: 1, total: 3 });
    expect(last()?.stats?.rounds.map((r) => r.roundIndex)).toEqual([0, 2]);
    const m = await lib.getMatch(id);
    expect(m?.statsRounds).toEqual({ parsed: 2, failed: 1, total: 3 });
    await lib.dispose();
  });

  it('round cache: memory LRU, disk layer, invalidation on file change', async () => {
    const c = caseDirs();
    const folder = makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 2);
    const file = path.join(folder, 'Match-2026-03-01_10-00-00-1-R01.rec');
    const calls: string[] = [];
    const rc = new RoundCache({
      parse: fakeParse(calls),
      dir: path.join(c.dataCache, 'rounds'),
      buildId: 'b',
    });
    const [a, b] = await Promise.all([rc.get(file), rc.get(file)]); // in-flight dedupe
    expect(calls).toHaveLength(1);
    expect(a.from).toBe('parse');
    expect(b.round.players).toHaveLength(10);
    expect((await rc.get(file)).from).toBe('memory');
    await rc.idle();
    rc.clearMemory();
    const fromDisk = await rc.get(file);
    expect(fromDisk.from).toBe('disk');
    expect(fromDisk.round.tracks[0].pos).toBeInstanceOf(Float32Array);
    expect(calls).toHaveLength(1);
    fs.appendFileSync(file, 'more');
    expect((await rc.get(file)).from).toBe('parse');
    expect(calls).toHaveLength(2);
    // A different build id never reads old disk entries.
    const other = new RoundCache({
      parse: fakeParse(calls),
      dir: path.join(c.dataCache, 'rounds'),
      buildId: 'b2',
    });
    expect((await other.get(file)).from).toBe('parse');
    await Promise.all([rc.idle(), other.idle()]);
    // Size cap evicts the oldest entries.
    const capped = new RoundCache({
      parse: fakeParse(),
      dir: path.join(c.dataCache, 'rounds'),
      buildId: 'b3',
      maxDiskBytes: 1,
    });
    await capped.get(path.join(folder, 'Match-2026-03-01_10-00-00-1-R02.rec'));
    await capped.idle();
    expect(
      fs.readdirSync(path.join(c.dataCache, 'rounds')).filter((f) => f.endsWith('.r6rd')).length,
    ).toBeLessThanOrEqual(1);
  });

  it('resolveRecFile rejects non-replays', async () => {
    const c = caseDirs();
    fs.writeFileSync(path.join(c.base, 'a.txt'), 'x');
    await expect(resolveRecFile(path.join(c.base, 'a.txt'))).rejects.toThrow(/Not a .rec/);
    fs.mkdirSync(path.join(c.base, 'empty'));
    await expect(resolveRecFile(path.join(c.base, 'empty'))).rejects.toThrow(/No .rec files/);
  });
});

describe('LibraryService archive', () => {
  it('archiveMatch copies the folder, marks it archived and keeps the game copy', async () => {
    const c = caseDirs();
    const src = makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 2);
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir });
    const lib = new LibraryService(d);
    expect((await lib.list())[0].archived).toBe(false);
    await lib.archiveMatch('Match-2026-03-01_10-00-00-1');
    const [m] = await lib.list();
    expect(m.archived).toBe(true);
    expect(m.source).toBe('game');
    expect(fs.readdirSync(path.join(c.archiveDir, 'Match-2026-03-01_10-00-00-1'))).toHaveLength(2);
    expect(fs.readdirSync(src)).toHaveLength(2);
    await expect(lib.archiveMatch('Match-none')).rejects.toThrow(/not found/);
    // The game later deletes it: still listed from the archive.
    fs.rmSync(src, { recursive: true });
    await lib.rescan();
    const [after] = await lib.list();
    expect(after).toMatchObject({ source: 'archive', archived: true });
    await lib.dispose();
  });

  it('auto-archives new game matches when enabled, never into the game dir', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 2);
    makeMatch(c.replayDir, 'Match-2026-03-02_10-00-00-1', 1);
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      settings: { archiveEnabled: true },
    });
    const lib = new LibraryService(d);
    lib.start();
    await lib.list();
    await waitFor(() => fs.existsSync(path.join(c.archiveDir, 'Match-2026-03-02_10-00-00-1')));
    await waitFor(() => !lib.state.archiving);
    await waitFor(() => d.events.some((e) => e.event === 'library:changed'));
    expect((await lib.list()).every((m) => m.archived && m.source === 'game')).toBe(true);
    await lib.dispose();

    // Unsafe archive dir inside the install → refused, nothing written.
    const c2 = caseDirs();
    makeMatch(c2.replayDir, 'Match-2026-03-01_10-00-00-1', 1);
    const bad = path.join(c2.gameDir, 'archive');
    const d2 = testDeps({ replayDir: c2.replayDir, archiveDir: bad, settings: { archiveEnabled: true } });
    const lib2 = new LibraryService(d2);
    lib2.start();
    await lib2.list();
    await waitFor(() => d2.logs.some((l) => l.includes('must not be inside')));
    expect(fs.existsSync(bad)).toBe(false);
    await lib2.dispose();
  });

  it('manual archive finishes rounds that were still being written (retry, auto-archive off)', async () => {
    const c = caseDirs();
    const id = 'Match-2026-03-01_10-00-00-1';
    const src = makeMatch(c.replayDir, id, 2);
    const fresh = path.join(src, `${id}-R02.rec`);
    const now = Date.now() / 1000;
    fs.utimesSync(fresh, now, now);
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      // R02 must still count as "being written" when archiveMatch runs, even on a loaded test machine
      extra: { manualArchiveMinAgeMs: 2500, archiveRetryMs: 50 },
    });
    const lib = new LibraryService(d);
    await lib.archiveMatch(id);
    expect(fs.readdirSync(path.join(c.archiveDir, id))).toEqual([`${id}-R01.rec`]);
    expect((await lib.list())[0].archived).toBe(false);
    await waitFor(() => fs.existsSync(path.join(c.archiveDir, id, `${id}-R02.rec`)), 10_000);
    await waitFor(() => {
      const m = d.events.filter((e) => e.event === 'library:changed').at(-1)?.payload as MatchSummary[];
      return !!m?.[0]?.archived;
    });
    await lib.dispose();
  });

  it('an extra replay dir that is also the archive dir counts as the archive', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 1);
    makeMatch(c.archiveDir, 'Match-2026-03-01_10-00-00-1', 1);
    makeMatch(c.archiveDir, 'Match-2026-01-01_10-00-00-1', 1);
    const d = testDeps({ replayDir: c.replayDir, archiveDir: c.archiveDir });
    d.settings.core.replayDirs = [c.archiveDir];
    const lib = new LibraryService(d);
    const list = await lib.list();
    expect(list.map((m) => [m.matchId, m.source, m.archived])).toEqual([
      ['Match-2026-03-01_10-00-00-1', 'game', true],
      ['Match-2026-01-01_10-00-00-1', 'archive', true],
    ]);
    await lib.dispose();
  });

  it('auto-archive needs an explicit archive dir when autoArchiveDefault is off (e2e)', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 1);
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      settings: { archiveEnabled: true },
      extra: { autoArchiveDefault: false },
    });
    const lib = new LibraryService(d);
    lib.start();
    await lib.list();
    await new Promise((r) => setTimeout(r, 200));
    expect(fs.existsSync(c.archiveDir)).toBe(false);
    await d.updateSettings({ library: { archiveDir: path.join(c.base, 'chosen') } });
    await waitFor(() => fs.existsSync(path.join(c.base, 'chosen', 'Match-2026-03-01_10-00-00-1')));
    await waitFor(() => !lib.state.archiving);
    await lib.dispose();
  });
});

describe('LibraryService watch', () => {
  it('ignores DissectTmp, temp files and non-replays', () => {
    expect(watchIgnored('C:\\G\\DissectTmp\\P1_StreamInfo.tmprec')).toBe(true);
    expect(watchIgnored('C:\\G\\MatchReplay\\DissectTmp')).toBe(true);
    expect(watchIgnored('C:\\A\\Match-X\\Match-X-R01.rec.partial')).toBe(true);
    expect(watchIgnored('C:\\A\\Match-X\\Match-X-R01.rec')).toBe(false);
    expect(watchIgnored('C:\\A\\Match-X')).toBe(false);
    expect(watchIgnored('C:\\A\\Match-X\\notes.txt', { isFile: () => true } as fs.Stats)).toBe(true);
  });

  it('emits library:changed (debounced) when a match appears or disappears', async () => {
    const c = caseDirs();
    makeMatch(c.replayDir, 'Match-2026-03-01_10-00-00-1', 1);
    const d = testDeps({
      replayDir: c.replayDir,
      archiveDir: c.archiveDir,
      settings: { watch: true },
      extra: { watch: true, debounceMs: 150 },
    });
    const lib = new LibraryService(d);
    lib.start();
    await lib.list();
    await waitFor(() => lib.state.watching.length > 0);
    await lib.watcherReady();
    const changed = () => d.events.filter((e) => e.event === 'library:changed');
    // The game's recording scratch dir is ignored.
    makeMatch(c.replayDir, 'DissectTmp', 1);
    makeMatch(c.replayDir, 'Match-2026-03-05_10-00-00-1', 2);
    await waitFor(() => changed().length >= 1, 20_000);
    const last = changed().at(-1)?.payload as MatchSummary[];
    expect(last.map((m) => m.matchId)).toEqual([
      'Match-2026-03-05_10-00-00-1',
      'Match-2026-03-01_10-00-00-1',
    ]);
    fs.rmSync(path.join(c.replayDir, 'Match-2026-03-01_10-00-00-1'), { recursive: true });
    await waitFor(() => ((changed().at(-1)?.payload ?? []) as MatchSummary[]).length === 1, 20_000);
    await lib.dispose();
    expect(lib.state.watching).toEqual([]);
  }, 60_000);

  it('a closed watcher ignores later setDirs calls (no leaked chokidar instance)', async () => {
    const c = caseDirs();
    const w = new LibraryWatcher(() => undefined);
    const a = w.setDirs([c.replayDir]);
    const b = w.setDirs([c.replayDir, c.base]); // concurrent: serialised, last one wins
    await Promise.all([a, b]);
    expect(w.watching).toHaveLength(2);
    await w.close();
    await w.setDirs([c.replayDir]);
    expect(w.watching).toEqual([]);
  });
});

describe('LibraryService mock mode (unchanged)', () => {
  it('serves the shared mock library, details and rounds', async () => {
    const d = testDeps({ archiveDir: path.join(root, 'mock-archive') });
    d.mock = true;
    const lib = new LibraryService(d);
    lib.start();
    const list = await lib.list();
    expect(list).toEqual(createMockLibrary());
    const id = list[0].matchId;
    expect(await lib.getMatch(id)).toEqual(createMockMatchDetail(id));
    expect(await lib.getMatch('nope')).toBeNull();
    const r = await lib.getRound({ matchId: id, roundIndex: 2 });
    expect([r.matchId, r.roundIndex]).toEqual([id, 2]);
    expect((await lib.getRound({ file: list[0].rounds[0].file })).roundIndex).toBe(0);
    expect((await lib.getRound({ file: 'C:/any.rec' })).players).toHaveLength(10);
    await lib.archiveMatch(id);
    expect((await lib.list()).find((m) => m.matchId === id)?.archived).toBe(true);
    expect(d.parseCalls).toEqual([]);
    expect(d.summarizeCalls).toEqual([]);
    expect(fs.existsSync(path.join(root, 'mock-archive'))).toBe(false);
    await lib.dispose();
  });
});
