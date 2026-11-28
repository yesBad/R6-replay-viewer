/**
 * Unit 18 (install, library, archive & settings — main process).
 *   mock: the library lists the mock matches, opens a match and a round; mock IPC stays in memory.
 *   real (R6_REAL=1): the real install is detected (Steam, version, DefaultFOV imported into the
 *   settings) and the library lists every real match of <game>/MatchReplay. Read-only on the game.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { InstallInfo, MatchSummary, Settings } from '@r6/shared';
import { corpus, primaryRound } from '@r6/shared/node';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '18-library-main';
const REAL = process.env.R6_REAL === '1';

test('mock: library lists ≥ 3 matches and opens a round', async () => {
  const app = await launchApp({ mock: true, screen: 'library' });
  try {
    await waitForFeature(app.page, 'library');
    const rows = app.page.getByTestId('match-row');
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThanOrEqual(3);
    await shot(app.page, SLUG, 'mock-library');

    // Mock main process: no install detection, in-memory settings with change events.
    const info = (await app.page.evaluate(() => window.r6?.invoke('install:detect'))) as InstallInfo;
    expect(info.exists).toBe(false);
    const s = (await app.page.evaluate(() =>
      window.r6?.invoke('settings:update', { camera: { fovDeg: 75 } }),
    )) as Settings;
    expect(s.camera.fovDeg).toBe(75);
    const list = (await app.page.evaluate(() => window.r6?.invoke('library:list'))) as MatchSummary[];
    expect(list.every((m) => m.source === 'mock')).toBe(true);

    await rows.first().click();
    await expect(app.page.getByTestId('match-detail')).toBeVisible();
    await shot(app.page, SLUG, 'mock-detail');
    await app.page.getByTestId('round-button').first().click();
    await waitForFeature(app.page, 'hud');
    await shot(app.page, SLUG, 'mock-round');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test.describe('real data', () => {
  test.skip(!REAL, 'set R6_REAL=1');

  test('real: detects the install and lists the real matches', async () => {
    const app = await launchApp({ mock: false, screen: 'library', timeoutMs: 120_000 });
    try {
      await waitForFeature(app.page, 'library', 120_000);
      const rows = app.page.getByTestId('match-row');
      await expect(rows.first()).toBeVisible();
      const list = (await app.page.evaluate(() => window.r6?.invoke('library:list'))) as MatchSummary[];
      expect(list.length).toBeGreaterThanOrEqual(25);
      // the list is virtualized (unit 21): every match is listed, only the visible rows are in the DOM
      await expect(app.page.getByTestId('library')).toHaveAttribute('data-count', String(list.length));
      expect(await rows.count()).toBeLessThanOrEqual(list.length);
      expect(list.every((m) => m.source === 'game' && m.mapName && !/^\d+$/.test(m.mapName))).toBe(true);
      for (const m of list)
        if (m.rounds.length > 1) expect(m.finalScore[0] + m.finalScore[1]).toBe(m.rounds.length);

      const info = (await app.page.evaluate(() => window.r6?.invoke('install:detect'))) as InstallInfo;
      expect(info).toMatchObject({ exists: true, source: 'steam' });
      expect(info.replayDir).toBeTruthy();
      expect(info.replayCount).toBe(list.length);
      expect(info.version).toMatch(/^Y\d+S\d/);
      // First run (fresh userData): DefaultFOV imported from GameSettings.ini.
      const s = (await app.page.evaluate(() => window.r6?.invoke('settings:get'))) as Settings;
      if (info.defaultFov !== undefined) expect(s.camera.fovDeg).toBe(info.defaultFov);
      // e2e runs never auto-archive into the throwaway userData.
      expect(list.some((m) => m.archived)).toBe(false);
      // Archiving is opt-in: off on a fresh install, in memory and in the stored settings.json.
      expect(s.library.archiveEnabled).toBe(false);
      const stored = path.join(app.userDataDir, 'settings.json');
      const storedLibrary = () => {
        try {
          return existsSync(stored) ? JSON.parse(readFileSync(stored, 'utf8')).settings.library : null;
        } catch {
          return null; // mid atomic replace / locked: retry
        }
      };
      await expect.poll(storedLibrary).toMatchObject({ archiveEnabled: false });
      console.log(
        `[18] real: ${list.length} matches, ${info.source} ${info.version} build ${info.buildId}, fov ${s.camera.fovDeg}`,
      );
      await shot(app.page, SLUG, 'real-library');

      await rows.first().click();
      await expect(app.page.getByTestId('match-detail')).toBeVisible();
      await expect(app.page.getByTestId('round-button').first()).toBeVisible();
      await shot(app.page, SLUG, 'real-detail');
      expectNoConsoleErrors(app);
    } finally {
      await app.close();
    }
  });

  test('real: R6_OPEN_REPLAY round parses in the worker and resolves its match', async () => {
    const file = primaryRound();
    test.skip(!file, 'corpus round missing');
    const app = await launchApp({ mock: false, env: { R6_OPEN_REPLAY: file as string }, timeoutMs: 120_000 });
    try {
      const launch = await app.page.evaluate(() => window.r6?.invoke('app:getLaunchOptions'));
      expect(launch?.round).toEqual({ file });
      const r = await app.page.evaluate(async (f) => {
        const round = await window.r6?.invoke('library:getRound', { file: f });
        if (!round) return undefined;
        const match = await window.r6?.invoke('library:getMatch', round.matchId);
        return {
          matchId: round.matchId,
          roundIndex: round.roundIndex,
          players: round.players.length,
          mapKey: round.mapKey,
          rounds: match?.rounds.length,
        };
      }, file as string);
      const c = corpus()[0];
      expect(r).toEqual({ matchId: c.folder, roundIndex: 0, players: 10, mapKey: c.map, rounds: c.rounds });
      console.log(`[18] R6_OPEN_REPLAY → ${r?.matchId} R${(r?.roundIndex ?? 0) + 1}, ${r?.rounds} rounds`);
    } finally {
      await app.close();
    }
  });
});
