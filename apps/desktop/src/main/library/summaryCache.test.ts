import fs from 'node:fs';
import path from 'node:path';
import { computeRoundStats, createMockLibrary, createMockRound } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listMatchFolders } from './folders';
import { SUMMARY_CACHE_VERSION, SummaryCache } from './summaryCache';
import { makeMatch } from './testkit';

let root: string;
beforeAll(() => {
  root = scratchDir(`18/summary-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('summary cache', () => {
  it('keys summaries by the folder .rec size+mtime signature', async () => {
    const dir = path.join(root, 'replays');
    makeMatch(dir, 'Match-2026-02-01_10-00-00-1', 2);
    makeMatch(dir, 'DissectTmp', 1); // not a Match- folder → ignored by the scan
    let [mf] = await listMatchFolders(dir);
    expect(mf.files.map((f) => f.name)).toEqual([
      'Match-2026-02-01_10-00-00-1-R01.rec',
      'Match-2026-02-01_10-00-00-1-R02.rec',
    ]);
    const file = path.join(root, 'cache', 'library-summaries.json');
    const c = new SummaryCache(file, 'b1');
    const summary = createMockLibrary()[0];
    c.setSummary(mf.folder, mf.sig, summary);
    expect(c.getSummary(mf.folder, mf.sig)).toBe(summary);
    expect(c.getSummary(mf.folder.toUpperCase(), mf.sig)).toBe(summary); // case-insensitive paths (win32)
    await c.flush();
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(j.version).toBe(SUMMARY_CACHE_VERSION);
    expect(Object.keys(j.entries)).toHaveLength(1);

    // Reload: hit while unchanged.
    expect(new SummaryCache(file, 'b1').getSummary(mf.folder, mf.sig)).toEqual(summary);
    // A new build id drops everything.
    expect(new SummaryCache(file, 'b2').size).toBe(0);

    // Size change (round appended) → different signature → miss.
    fs.appendFileSync(path.join(mf.folder, 'Match-2026-02-01_10-00-00-1-R02.rec'), 'x');
    const old = mf.sig;
    [mf] = await listMatchFolders(dir);
    expect(mf.sig).not.toBe(old);
    expect(new SummaryCache(file, 'b1').getSummary(mf.folder, mf.sig)).toBeUndefined();
    // mtime change alone also misses.
    const t = Date.now() / 1000 - 10;
    fs.utimesSync(path.join(mf.folder, 'Match-2026-02-01_10-00-00-1-R01.rec'), t, t);
    const [mf2] = await listMatchFolders(dir);
    expect(mf2.sig).not.toBe(mf.sig);
  });

  it('stores per-round stats that survive summary refreshes, keyed by file signature', async () => {
    const file = path.join(root, 'cache2', 'library-summaries.json');
    const c = new SummaryCache(file, 'b1');
    const folder = path.join(root, 'x', 'Match-A');
    const stats = computeRoundStats(createMockRound(1));
    c.setRoundStats(folder, 'Match-A-R01.rec', '10:1', stats); // unknown folder → ignored
    expect(c.getRoundStats(folder, 'Match-A-R01.rec', '10:1')).toBeUndefined();
    c.setSummary(folder, 's1', createMockLibrary()[0]);
    c.setRoundStats(folder, 'Match-A-R01.rec', '10:1', stats);
    expect(c.getRoundStats(folder, 'match-a-r01.rec', '10:1')).toEqual(stats);
    expect(c.getRoundStats(folder, 'Match-A-R01.rec', '11:1')).toBeUndefined();
    c.setSummary(folder, 's2', createMockLibrary()[1]); // new round appeared
    expect(c.getRoundStats(folder, 'Match-A-R01.rec', '10:1')).toEqual(stats);
    await c.flush();
    expect(new SummaryCache(file, 'b1').getRoundStats(folder, 'Match-A-R01.rec', '10:1')).toEqual(stats);
    c.prune(new Set());
    expect(c.size).toBe(0);
  });

  it('starts empty on a corrupt file and is memory-only without a file', () => {
    const file = path.join(root, 'corrupt.json');
    fs.writeFileSync(file, '{oops');
    expect(new SummaryCache(file, 'b').size).toBe(0);
    const mem = new SummaryCache(undefined, 'b');
    mem.setSummary('/m', 's', createMockLibrary()[0]);
    expect(mem.getSummary('/m', 's')).toBeDefined();
  });
});
