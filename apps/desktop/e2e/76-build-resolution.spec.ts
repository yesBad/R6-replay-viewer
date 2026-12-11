/**
 * Unit 76 (build resolution), real mode on the real replays (MatchReplay/; no game files needed):
 *   - with a fake "live" Steam install (temp dir: appmanifest_359550.acf with content manifest 4626296325385318099,
 *     the Y11S4 launch, an empty datapc64.forge) passed as R6_GAME_DIR: the install is build 10050079 (Y11S4),
 *     `library:list` has every match with season and code, a 10050079 round is served by `live`, and the Y11S3
 *     rounds (10030685, 10048442: one Steam manifest, known since) need a download (a Steam login);
 *   - with no install: every code needs a download (a Steam login);
 *   - unit 141, the older seasons of the corpus: Y10S4 (9429324) and Y11S1 (9636829) need a download (a Steam
 *     login) unless the install is their build (a fake Y10S4 install serves 9429324 by `live`); Y9S3 (8583286,
 *     8605680) is `missing: 'manifest'` everywhere, with the reason (recorded inside the 2024-03-12 … 2025-02-18
 *     gap of the Steam history).
 *
 * The newest local replays decide LIVE: the corpus had only Y11S3 (35 matches) when the spec was written; Y11S4
 * matches (10050079) were added on 2026-12-08.
 *
 *   bun run --cwd apps/desktop e2e 76-build-resolution.spec.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { InstallInfo, MatchSummary, RoundData } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { expectNoConsoleErrors, type LaunchedApp, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '76-build-resolution';
const OLD = 10030685;
/** The later Y11S3.3 code: the same Steam manifest as OLD. */
const Y11S3_LATE = 10048442;
/** The code the fake install's manifest (4626296325385318099, the Y11S4 launch) serves. */
const LIVE = 10050079;
const Y11S1 = 9636829;
const Y10S4 = 9429324;
const Y9S3 = [8583286, 8605680];
const SEASON_OF: Record<number, string> = {
  [OLD]: 'Y11S3',
  [Y11S3_LATE]: 'Y11S3',
  [LIVE]: 'Y11S4',
  [Y11S1]: 'Y11S1',
  [Y10S4]: 'Y10S4',
  8583286: 'Y9S3',
  8605680: 'Y9S3',
};
/** Content manifest of the Steam build the catalog pairs with 9429324 (unit 141). */
const Y10S4_CONTENT = '8940650768731128085';
const Y9S3_GAP = 'no public manifest known from 2024-03-12 to 2025-02-18';
const TRUNCATED = 'Match-2026-11-30_21-40-24-4668';
const replayDir = testEnv().replayDir;
const hasReplays = fs.existsSync(replayDir);

function invoke<T>(page: Page, channel: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([c, a]) =>
      (window.r6 as unknown as { invoke(c: string, ...a: unknown[]): Promise<unknown> }).invoke(
        c as string,
        ...(a as unknown[]),
      ),
    [channel, args] as const,
  ) as Promise<T>;
}

/** Round metadata only (the round's typed arrays stay in the page). */
function roundBuild(page: Page, matchId: string, roundIndex: number) {
  return page.evaluate(
    async ([m, i]) => {
      const r = (await (
        window.r6 as unknown as { invoke(c: string, ...a: unknown[]): Promise<unknown> }
      ).invoke('library:getRound', { matchId: m, roundIndex: i })) as RoundData;
      return {
        matchId: r.matchId,
        roundIndex: r.roundIndex,
        players: r.players.length,
        code: r.header.code,
        build: r.build,
        warnings: r.diagnostics.warnings.filter((w) => /frame stream/.test(w)),
      };
    },
    [matchId, roundIndex] as const,
  );
}

/** URLs answered 404. */
function track404(page: Page): string[] {
  const urls: string[] = [];
  page.on('response', (r) => {
    if (r.status() === 404) urls.push(r.url());
  });
  return urls;
}

/**
 * The fake install has no game files, so art the UI extracts from the game (`r6asset://`) answers 404 and the
 * renderer logs "Failed to load resource" for it; anything else is a real console error.
 */
function expectOnlyGameArt404s(app: LaunchedApp, notFound: string[]): void {
  console.log(`[76] 404s: ${[...new Set(notFound)].join(', ')}`);
  const other404 = notFound.filter((u) => !u.startsWith('r6asset://'));
  expect(other404, 'non-asset 404s').toEqual([]);
  app.consoleErrors.splice(
    0,
    app.consoleErrors.length,
    ...app.consoleErrors.filter((e) => !/Failed to load resource: .*404/.test(e)),
  );
  expectNoConsoleErrors(app);
}

function fakeLiveInstall(base: string, content = '4626296325385318099'): string {
  const game = path.join(base, 'steamapps', 'common', "Tom Clancy's Rainbow Six Siege");
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(game, { recursive: true });
  fs.writeFileSync(path.join(game, 'datapc64.forge'), '');
  fs.writeFileSync(
    path.join(base, 'steamapps', 'appmanifest_359550.acf'),
    `"AppState"\n{\n\t"appid"\t\t"359550"\n\t"installdir"\t\t"Tom Clancy's Rainbow Six Siege"\n\t"LastUpdated"\t\t"1764111153"\n\t"InstalledDepots"\n\t{\n\t\t"359551" { "manifest" "${content}" "size" "52963963405" }\n\t}\n}\n`,
  );
  return game;
}

/**
 * The first round of one match per older code (unit 141): Y10S4 and Y11S1 need a download (a Steam login) unless
 * `served` is their code; Y9S3 has no manifests at all.
 */
async function expectOldSeasons(page: Page, list: MatchSummary[], served?: number) {
  const out: Record<string, unknown> = {};
  for (const code of [Y11S1, Y10S4, ...Y9S3]) {
    const m = list.find((x) => x.code === code);
    if (!m) continue;
    const r = await roundBuild(page, m.matchId, 0);
    out[code] = r.build;
    expect(r.code, m.matchId).toBe(code);
    expect(r.build?.season, m.matchId).toBe(SEASON_OF[code]);
    if (code === served) expect(r.build, m.matchId).toMatchObject({ available: true, buildKey: 'live' });
    else if (Y9S3.includes(code)) {
      expect(r.build, m.matchId).toMatchObject({ available: false, missing: 'manifest' });
      expect(r.build?.reason).toContain(Y9S3_GAP);
    } else expect(r.build, m.matchId).toMatchObject({ available: false, missing: 'login' });
  }
  return out;
}

test.describe('76 build resolution (real replays)', () => {
  test.skip(!hasReplays, `no replays at ${replayDir}`);
  test.setTimeout(300_000);
  const evidence: Record<string, unknown> = {};

  test.afterAll(() => {
    const out = path.join(scratchDir('76'), 'e2e-evidence.json');
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2));
    console.log(`[76] e2e evidence: ${out}`);
  });

  test('fake live install: every match with season and code; 10050079 served by live, Y11S3 needs a download', async () => {
    const game = fakeLiveInstall(path.join(scratchDir('76'), 'fake-live'));
    const app = await launchApp({ mock: false, env: { R6_REPLAY_DIR: replayDir, R6_GAME_DIR: game } });
    try {
      const { page } = app;
      const notFound = track404(page);
      const info = await invoke<InstallInfo>(page, 'install:detect');
      expect(info).toMatchObject({ exists: true, source: 'env', code: LIVE, season: 'Y11S4' });
      expect(info.manifests?.['359551']).toBe('4626296325385318099');

      const list = await invoke<MatchSummary[]>(page, 'library:list');
      const folders = fs.readdirSync(replayDir).filter((f) => f.startsWith('Match-'));
      expect(list).toHaveLength(folders.length);
      const byCode: Record<string, number> = {};
      for (const m of list) {
        expect(m.code, m.matchId).toBeGreaterThan(0);
        expect(m.season, m.matchId).toBe(SEASON_OF[m.code as number] ?? m.season);
        expect(m.season, m.matchId).toMatch(/^Y\d+S\d+$/);
        byCode[String(m.code)] = (byCode[String(m.code)] ?? 0) + 1;
      }
      // the reference corpus: 23 + 12 Y11S3.3 matches; later matches (Y11S4 and older seasons) only add codes
      if (folders.length >= 35) expect(byCode).toMatchObject({ [OLD]: 23, [Y11S3_LATE]: 12 });
      expect(list.find((m) => m.matchId === TRUNCATED)?.rounds).toHaveLength(5);
      evidence.install = info;
      evidence.byCode = byCode;

      await waitForFeature(page, 'library').catch(() => undefined);
      await page.waitForTimeout(1500);
      await shot(page, SLUG, '01-library-fake-live');

      const old = list.find((m) => m.code === OLD) as MatchSummary;
      const late = list.find((m) => m.code === Y11S3_LATE);
      const live = list.find((m) => m.code === LIVE);
      test.skip(!live, 'needs a Y11S4 (10050079) replay in the corpus');
      if (!live) return;
      const rOld = await roundBuild(page, old.matchId, 0);
      const rLate = late ? await roundBuild(page, late.matchId, 0) : null;
      const rLive = await roundBuild(page, live.matchId, 0);
      // the Y11S3.3 manifest is known: a download (with a Steam login), not a missing manifest
      expect(rOld.build).toMatchObject({ code: OLD, available: false, missing: 'login' });
      if (rLate) expect(rLate.build).toMatchObject({ code: Y11S3_LATE, available: false, missing: 'login' });
      expect(rLive.build).toMatchObject({ code: LIVE, available: true, buildKey: 'live' });
      const rTrunc = await roundBuild(page, TRUNCATED, 4);
      expect(rTrunc.players).toBe(10);
      evidence.fakeLive = {
        old: rOld,
        late: rLate,
        live: rLive,
        truncatedR05: rTrunc,
        olderSeasons: await expectOldSeasons(page, list),
      };

      const row = page.locator(`[data-match-id="${TRUNCATED}"]`).first();
      if (await row.count()) {
        await row.click();
        await page.waitForTimeout(1000);
        await shot(page, SLUG, '02-truncated-match-detail');
      }
      expectOnlyGameArt404s(app, notFound);
    } finally {
      await app.close();
    }
  });

  test('no install: 10030685 and 10050079 need a download (a Steam login)', async () => {
    const app = await launchApp({
      mock: false,
      env: { R6_REPLAY_DIR: replayDir, R6_GAME_DIR: path.join(scratchDir('76'), 'no-such-install') },
    });
    try {
      const { page } = app;
      const notFound = track404(page);
      const info = await invoke<InstallInfo>(page, 'install:detect');
      test.skip(info.exists, 'a game install was found on this machine');
      const list = await invoke<MatchSummary[]>(page, 'library:list');
      expect(list.length).toBeGreaterThanOrEqual(35);
      const old = list.find((m) => m.code === OLD) as MatchSummary;
      const live = list.find((m) => m.code === LIVE);
      test.skip(!live, 'needs a Y11S4 (10050079) replay in the corpus');
      if (!live) return;
      const rOld = await roundBuild(page, old.matchId, 0);
      const rLive = await roundBuild(page, live.matchId, 0);
      expect(rOld.build).toMatchObject({ code: OLD, available: false, missing: 'login' });
      expect(rLive.build).toMatchObject({ code: LIVE, available: false, missing: 'login' });
      evidence.noInstall = { old: rOld, live: rLive, olderSeasons: await expectOldSeasons(page, list) };
      await page.waitForTimeout(1000);
      await shot(page, SLUG, '03-library-no-install');
      expectOnlyGameArt404s(app, notFound);
    } finally {
      await app.close();
    }
  });

  test('fake Y10S4 install: 9429324 served by live, the other seasons need a download or have no manifest', async () => {
    const game = fakeLiveInstall(path.join(scratchDir('76'), 'fake-y10s4'), Y10S4_CONTENT);
    const app = await launchApp({ mock: false, env: { R6_REPLAY_DIR: replayDir, R6_GAME_DIR: game } });
    try {
      const { page } = app;
      const notFound = track404(page);
      const info = await invoke<InstallInfo>(page, 'install:detect');
      expect(info).toMatchObject({ exists: true, source: 'env', code: Y10S4, season: 'Y10S4' });
      const list = await invoke<MatchSummary[]>(page, 'library:list');
      test.skip(!list.some((m) => m.code === Y10S4), 'needs a Y10S4 (9429324) replay in the corpus');
      const old = list.find((m) => m.code === OLD);
      test.skip(!old, 'needs a Y11S3 (10030685) replay in the corpus');
      if (!old) return;
      const rOld = await roundBuild(page, old.matchId, 0);
      expect(rOld.build).toMatchObject({ code: OLD, available: false, missing: 'login' });
      expect(rOld.build?.reason).toContain('the game install is build 9429324');
      evidence.fakeY10S4 = {
        install: info,
        old: rOld,
        olderSeasons: await expectOldSeasons(page, list, Y10S4),
      };
      await waitForFeature(page, 'library').catch(() => undefined);
      await page.waitForTimeout(1000);
      await shot(page, SLUG, '04-library-fake-y10s4');
      expectOnlyGameArt404s(app, notFound);
    } finally {
      await app.close();
    }
  });
});
