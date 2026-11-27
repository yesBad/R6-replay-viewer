/**
 * Real-data library test (R6_REAL=1): the real MatchReplay folder through LibraryService with the
 * real header summariser and parser (called directly instead of via the worker). Read-only on the
 * game folder: caches and archive go to %TEMP%/r6-e2e/18. Prints counts only, never player names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseRound, summarizeMatch } from '@r6/rec-parser';
import { corpus, scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LibraryService } from './service';
import { testDeps } from './testkit';

const env = testEnv();

describe.skipIf(!env.real)('real MatchReplay library (R6_REAL=1)', () => {
  let base: string;
  let lib: LibraryService;
  let deps: ReturnType<typeof testDeps>;
  const gameSnapshot = () =>
    fs
      .readdirSync(env.replayDir)
      .sort()
      .map((m) => {
        const dir = path.join(env.replayDir, m);
        if (!fs.statSync(dir).isDirectory()) return m;
        return `${m}:${fs
          .readdirSync(dir)
          .map((f) => {
            const st = fs.statSync(path.join(dir, f));
            return `${f}:${st.size}:${st.mtimeMs}`;
          })
          .join(',')}`;
      });
  let before: string[];

  beforeAll(() => {
    base = scratchDir(`18/real-${process.pid}`);
    fs.rmSync(base, { recursive: true, force: true });
    before = gameSnapshot();
    deps = testDeps({
      replayDir: env.replayDir,
      archiveDir: path.join(base, 'archive'),
      dataCache: path.join(base, 'cache'),
      extra: {
        summarize: (folder, source) => summarizeMatch(folder, source),
        parse: (file) => parseRound(file),
        detectInstall: async () => ({
          exists: true,
          gameDir: env.gameDir,
          replayDir: env.replayDir,
          source: 'env',
        }),
      },
    });
    lib = new LibraryService(deps);
  });

  afterAll(async () => {
    await lib?.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('lists every real match with correct map names and scores', async () => {
    const t0 = performance.now();
    const list = await lib.list();
    const ms = performance.now() - t0;
    const folders = fs
      .readdirSync(env.replayDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('Match-'));
    expect(list.length).toBe(folders.length);
    expect(list.length).toBeGreaterThanOrEqual(25);
    // Newest first, all from the game dir.
    for (let i = 1; i < list.length; i++)
      expect(list[i - 1].startTime).toBeGreaterThanOrEqual(list[i].startTime);
    expect(list.every((m) => m.source === 'game' && !m.archived)).toBe(true);

    for (const c of corpus(true)) {
      const m = list.find((x) => x.matchId === c.folder);
      expect(m, c.folder).toBeDefined();
      expect(m?.mapKey).toBe(c.map);
      expect(m?.worldId).toBe(c.worldId);
      expect(m?.rounds).toHaveLength(c.rounds);
    }
    for (const m of list) {
      expect(m.mapName, m.matchId).toMatch(/^[A-Z]/); // a resolved display name, not an id
      expect(m.mapName).not.toMatch(/^\d+$/);
      expect(m.rounds.length).toBeGreaterThan(0);
      const last = m.rounds[m.rounds.length - 1];
      expect(m.finalScore).toEqual(last.scoresAfter);
      // Bomb: every finished round gives exactly one point → final score sums to the round count.
      if (m.rounds.length > 1) expect(m.finalScore[0] + m.finalScore[1]).toBe(m.rounds.length);
      for (let i = 1; i < m.rounds.length; i++) {
        const [a0, a1] = m.rounds[i - 1].scoresAfter;
        const [b0, b1] = m.rounds[i].scoresAfter;
        expect(b0 + b1).toBeGreaterThanOrEqual(a0 + a1);
      }
    }
    const maps = new Map<string, number>();
    for (const m of list) maps.set(m.mapName, (maps.get(m.mapName) ?? 0) + 1);
    console.log(
      `[18] ${list.length} real matches in ${ms.toFixed(0)} ms: ${[...maps].map(([k, v]) => `${k}×${v}`).join(', ')}`,
    );
  });

  it('second scan is served from the on-disk summary cache', async () => {
    const calls = deps.summarizeCalls.length;
    await lib.dispose();
    const d2 = testDeps({
      replayDir: env.replayDir,
      archiveDir: path.join(base, 'archive'),
      dataCache: path.join(base, 'cache'),
      extra: {
        summarize: async (f, s) => {
          deps.summarizeCalls.push(f);
          return summarizeMatch(f, s);
        },
        detectInstall: deps.detectInstall,
        parse: (file) => parseRound(file),
      },
    });
    lib = new LibraryService(d2);
    const t0 = performance.now();
    const list = await lib.list();
    expect(list.length).toBeGreaterThanOrEqual(25);
    expect(deps.summarizeCalls.length).toBe(calls); // nothing re-summarised
    console.log(`[18] cached scan ${(performance.now() - t0).toFixed(0)} ms`);
  });

  it('opens the primary corpus round by matchId and computes its stats', async () => {
    const c = corpus()[0];
    const r = await lib.getRound({ matchId: c.folder, roundIndex: 0 });
    expect(r.matchId).toBe(c.folder);
    expect(r.roundIndex).toBe(0);
    expect(r.players).toHaveLength(10);
    expect(r.mapKey).toBe(c.map);
    const again = await lib.getRound({ file: r.file });
    expect(again.players).toHaveLength(10);
  });

  it('never wrote into the game folder', () => {
    expect(gameSnapshot()).toEqual(before);
  });
});
