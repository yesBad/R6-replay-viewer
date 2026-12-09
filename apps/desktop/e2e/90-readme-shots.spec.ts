/**
 * README screenshots (`bun run readme:shots`, see docs/RELEASING.md). Launches the real app on a real round
 * with real game assets, turns on Settings › Hide player names (replays carry real account names) and turns
 * off the x-ray outlines, aim indicators and name tags (the game's own look, no players seen through walls),
 * and saves the README images:
 *
 *   docs/images/fpv.jpg         first person, just before a kill
 *   docs/images/follow.jpg      third-person follow during the action phase
 *   docs/images/overhead.jpg    overhead (tactical) view, same moment
 *   docs/images/scoreboard.jpg  the Tab scoreboard
 *   docs/images/library.jpg     the replay library with the match selected
 *   docs/images/shots.json      { version, date, round: "<season> · <map>" }
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache dir> (R6_GAME_DIR, R6_OODLE_DLL: game files)
 *   [R6_README_OUT=<dir>]   default docs/images
 *   [R6_README_FPV=<t>@<player index>] [R6_README_FOLLOW=…] [R6_README_OVERHEAD=<t>]   override the picks
 *   [R6_README_SCAN=<dir>]  also save one follow candidate per kill there, to choose R6_README_FOLLOW by eye
 *
 * JPEG at 1600×900 CSS px. Every image must be checked by eye before committing (no names, no paths).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { mapName } from '@r6/game-data';
import { APP_DIR, launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const OUT = process.env.R6_README_OUT ?? path.resolve(APP_DIR, '..', '..', 'docs', 'images');
const SIZE = { width: 1600, height: 900 };
const QUALITY = 80;

interface Kill {
  t: number;
  killer?: number;
  victim: number;
}
interface RoundFacts {
  version: string;
  worldId: string;
  actionStart: number;
  end: number;
  kills: Kill[];
  teams: number[];
}

type Control = Record<string, (...a: unknown[]) => unknown>;

async function control(page: Page, fn: string, ...args: unknown[]): Promise<void> {
  await page.evaluate(
    ([f, a]) => {
      const c = window.__r6test?.call('playbackControl') as Control | undefined;
      if (!c) throw new Error('playbackControl hook missing');
      c[f as string](...(a as unknown[]));
    },
    [fn, args] as const,
  );
}

/** Put the player at `t` (paused) on `view` following `player`, and give the renderer time to settle. */
async function pose(page: Page, t: number, view: string, player: number): Promise<void> {
  await control(page, 'pause');
  await control(page, 'seek', t);
  await control(page, 'follow', player);
  await control(page, 'setCameraMode', view);
  await page.waitForTimeout(6000);
}

/** Real account names (from main, before the renderer relabels them); filled once the match is known. */
const realNames: string[] = [];

async function collectRealNames(page: Page, matchId: string): Promise<void> {
  const names = await page.evaluate(async (id) => {
    const r6 = (window as unknown as { r6: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }).r6;
    const m = (await r6.invoke('library:getMatch', id)) as {
      players: { name: string }[];
      recordingPlayer?: { name: string };
      stats?: { players: { name: string }[] };
    } | null;
    if (!m) return [];
    return [...m.players, ...(m.stats?.players ?? []), ...(m.recordingPlayer ? [m.recordingPlayer] : [])].map(
      (p) => p.name,
    );
  }, matchId);
  // short names would match ordinary words; real account names are at least 3 characters
  realNames.push(...new Set(names.filter((n) => n && n.length >= 3 && !/^(Blue|Orange) \d+$/.test(n))));
}

async function save(page: Page, name: string): Promise<void> {
  if (realNames.length) {
    const text = (await page.evaluate(() => document.body.innerText)).toLowerCase();
    const leaked = realNames.filter((n) => text.includes(n.toLowerCase()));
    expect(leaked.length, `${name}: real player names on screen (Hide player names leaked)`).toBe(0);
  }
  const file = path.join(OUT, name);
  await page.screenshot({ path: file, type: 'jpeg', quality: QUALITY, scale: 'css', timeout: 180_000 });
  console.log(`[90] ${name}: ${Math.round(fs.statSync(file).size / 1024)} KB`);
}

/**
 * Picks chosen by eye for the reference round (docs/RELEASING.md), where the automatic pick lands behind cover
 * now that the shots have no x-ray outlines. Keyed by the round file name; env overrides still win.
 */
const PICKS: Record<string, Record<string, string>> = {
  'Match-2026-11-25_20-06-26-22976-R04.rec': { R6_README_FOLLOW: '226.9@7' },
};

function override(name: string): { t: number; player?: number } | undefined {
  const v = process.env[name] ?? PICKS[path.basename(ROUND)]?.[name];
  if (!v) return undefined;
  const [t, p] = v.split('@');
  return { t: Number(t), player: p === undefined ? undefined : Number(p) };
}

test('README screenshots', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  fs.mkdirSync(OUT, { recursive: true });

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-readme-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
    // the game's look: no x-ray outlines through walls ("wallhack"), aim cones or floating name tags
    render: { outlines: false },
    hud: { elements: { nameTags: false, aimIndicators: false } },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: {
      R6_OPEN_REPLAY: ROUND,
      R6_USER_DATA_DIR: ud,
      // the library shot lists the match folder the round is in
      R6_REPLAY_DIR: process.env.R6_REPLAY_DIR ?? path.dirname(path.dirname(ROUND)),
    },
    timeoutMs: 180_000,
  });
  const { page } = app;
  try {
    await page.setViewportSize(SIZE).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 1000 },
    );
    const chars = await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .then(
        () => true,
        () => false,
      );
    expect(chars, 'characters loaded (no mannequins in README shots)').toBe(true);
    // the setting must be live before anything is captured
    expect(
      await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as { round(): { players: { name: string }[] } };
        return c.round().players.every((p) => /^(Blue|Orange) \d+$/.test(p.name));
      }),
      'player names hidden',
    ).toBe(true);
    // every later shot is checked against the real names of this match (screen text, any view)
    await collectRealNames(page, path.basename(path.dirname(ROUND)));
    console.log(`[90] checking shots against ${realNames.length} real names`);
    expect(
      realNames.length,
      'real names of the match (from main) to check the shots against',
    ).toBeGreaterThan(0);

    const facts = await page.evaluate((): RoundFacts => {
      const c = window.__r6test?.call('playbackControl') as {
        round(): {
          header: { version: string; worldId: string };
          phases: { actionStart?: number; prepStart: number; end: number };
          events: { kind: string; t: number; killer?: number; victim?: number; teamkill?: boolean }[];
          players: { teamIndex: number }[];
        };
      };
      const r = c.round();
      return {
        version: r.header.version,
        worldId: r.header.worldId,
        actionStart: r.phases.actionStart ?? r.phases.prepStart,
        end: r.phases.end,
        kills: r.events
          .filter((e) => e.kind === 'kill' && !e.teamkill && e.killer !== undefined)
          .map((e) => ({ t: e.t, killer: e.killer, victim: e.victim ?? -1 })),
        teams: r.players.map((p) => p.teamIndex),
      };
    });
    console.log(`[90] ${facts.version}, ${facts.kills.length} kills, action at ${facts.actionStart}`);
    // first person: the killer of the second kill (mid-round, enemies in view), a moment before the shot
    const k = facts.kills[Math.min(1, facts.kills.length - 1)];
    const fpv = override('R6_README_FPV') ?? {
      t: k ? k.t - 0.25 : facts.actionStart + 30,
      player: k?.killer,
    };
    await pose(page, fpv.t, 'fpv', fpv.player ?? 0);
    await save(page, 'fpv.jpg');

    // third person: another player a few seconds before the third kill
    const k3 = facts.kills[Math.min(2, facts.kills.length - 1)];
    const follow = override('R6_README_FOLLOW') ?? {
      t: k3 ? k3.t - 2 : facts.actionStart + 45,
      player: k3?.killer,
    };
    // R6_README_SCAN=<dir>: save a follow candidate per kill (killer, 2 s before) to pick R6_README_FOLLOW by eye;
    // without x-ray the followed player can sit behind cover
    const scan = process.env.R6_README_SCAN;
    if (scan) {
      fs.mkdirSync(scan, { recursive: true });
      for (const [i, kk] of facts.kills.entries()) {
        if (kk.killer === undefined) continue;
        await pose(page, kk.t - 2, 'follow3p', kk.killer);
        const f = path.join(scan, `follow-${i}-${(kk.t - 2).toFixed(1)}@${kk.killer}.jpg`);
        await page.screenshot({ path: f, type: 'jpeg', quality: 80, scale: 'css' });
        console.log(`[90] scan ${f}`);
      }
    }
    await pose(page, follow.t, 'follow3p', follow.player ?? 1);
    await save(page, 'follow.jpg');

    // overhead: the same moment, several players and their name tags close together
    const over = override('R6_README_OVERHEAD') ?? { t: follow.t };
    await pose(page, over.t, 'overhead', over.player ?? follow.player ?? 0);
    await save(page, 'overhead.jpg');

    await pose(page, fpv.t + 2, 'fpv', fpv.player ?? 0);
    await control(page, 'setScoreboard', true);
    await page.waitForFunction(() => window.__r6test?.isReady('scoreboard') ?? false, undefined, {
      timeout: 60_000,
    });
    await page.waitForTimeout(1500);
    await save(page, 'scoreboard.jpg');
    await control(page, 'setScoreboard', false);

    // library: back out of the player and select this match
    await page.keyboard.press('Escape');
    console.log('[90] waiting for the library');
    await page
      .waitForFunction(() => window.__r6test?.isReady('library') ?? false, undefined, {
        timeout: 600_000,
        polling: 1000,
      })
      .catch(async (e) => {
        const dbg = path.join(os.tmpdir(), 'r6-e2e', '90-library-debug.png');
        fs.mkdirSync(path.dirname(dbg), { recursive: true });
        await page.screenshot({ path: dbg }).catch(() => {});
        throw new Error(`library not ready (screen: ${dbg}): ${e}`);
      });
    const matchId = path.basename(path.dirname(ROUND));
    // the list is virtualised: select the round's match when its row is rendered, else keep the default
    const row = page.locator(`[data-testid="match-row"][data-match-id="${matchId}"]`);
    if (await row.count()) await row.click();
    console.log(`[90] library: ${(await row.count()) ? 'this match' : 'default selection'}`);
    await page.locator('[data-testid="match-detail"]').waitFor({ timeout: 300_000 });
    // the match scoreboard fills in as the rounds are read in the background: wait until every round is in
    console.log('[90] waiting for the match stats');
    await page
      .waitForFunction(
        () =>
          !!document.querySelector(
            '[data-testid="match-detail"] [data-testid="match-scoreboard"]:not([data-empty])',
          ) && !document.querySelector('[data-testid="stats-pending"], [data-testid="stats-loading"]'),
        undefined,
        { timeout: 600_000, polling: 1000 },
      )
      .catch(async (e) => {
        const dbg = path.join(os.tmpdir(), 'r6-e2e', '90-library-stats-debug.png');
        fs.mkdirSync(path.dirname(dbg), { recursive: true });
        await page.screenshot({ path: dbg }).catch(() => {});
        throw new Error(`match stats not complete (screen: ${dbg}): ${e}`);
      });
    await page.waitForTimeout(1500);
    // the default selection may be another match: check its names too
    const shownId = await page.locator('[data-testid="match-detail"]').getAttribute('data-match-id');
    if (shownId && shownId !== matchId) await collectRealNames(page, shownId);
    await save(page, 'library.jpg');

    const season = /^Y\d+S\d+/.exec(facts.version)?.[0] ?? facts.version;
    const version = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version as string;
    const meta = { version, date: new Date().toISOString(), round: `${season} · ${mapName(facts.worldId)}` };
    fs.writeFileSync(path.join(OUT, 'shots.json'), `${JSON.stringify(meta, null, 2)}\n`);
    console.log(`[90] ${JSON.stringify(meta)}`);
  } finally {
    await app.close();
    try {
      fs.rmSync(ud, { recursive: true, force: true });
    } catch {
      /* files still locked by the closing app (Windows): leave the temp folder */
    }
  }
});
