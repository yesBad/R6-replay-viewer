/**
 * Unit 144 (real data; not a gate): one reference round per season opens in the real app. The rounds are the
 * `seasons` entries of docs/research/test-corpus.json with an `e2eRound` (Y9S3, Y10S4, Y11S1, Y11S3, Y11S4). Per
 * round, format-aware (the round's own `diagnostics.format`, so a newer profile turning `legacy` into `full` keeps
 * passing):
 *  - every format: the round loads without a fatal error; the map loads when its world is in the installed game,
 *    else the loading screen says why (a degraded build stage with a message); the kill feed fills at the first
 *    kill; the clock and timeline run (seek lands, playing advances time and changes the round clock); no console
 *    errors or uncaught exceptions;
 *  - full layouts: every player has a moving position in the app, and every player gets a character (an operator
 *    model, or a stand-in mannequin when the model is missing), drawn in the overhead view.
 * Skips without R6_REAL=1, the replays or an Oodle DLL. Logs counts and map names, never player names. Optional:
 * R6_SHOTS_CACHE (an asset cache copy, so maps and characters need no rebuild), R6_144_SEASONS=Y10S4,Y11S1 (subset).
 * Screenshots go to %TEMP%\r6-e2e\144 (local only: real rounds show player names).
 *
 *   R6_REAL=1 R6_SHOTS_CACHE=<asset cache copy> bun run --cwd apps/desktop e2e 144-seasons.spec.ts --retries=0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { GameEvent, RoundData } from '@r6/shared';
import { corpusRounds, type SeasonCorpusMatch, scratchDir, seasonCorpus, testEnv } from '@r6/shared/node';
import { engineStats, expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ONLY = (process.env.R6_144_SEASONS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

interface LoadingHook {
  active: boolean;
  ready: boolean;
  fatal?: { message: string };
  degraded?: { stage: string; message: string };
  stages: { id: string; state: string; error?: string }[];
}

interface PlaybackHook {
  time: number;
  playing: boolean;
  cameraMode: string;
  duration?: number;
}

interface CharactersHook {
  players: number;
  visible: number;
  assets: number;
  tiers: number[];
}

interface CharacterLoad {
  state: string;
  failures: string[];
}

type PlayerPos = { present: boolean; alive: boolean; pos: [number, number, number] };

async function control(page: Page, fn: string, ...args: unknown[]): Promise<void> {
  await page.evaluate(
    ([f, a]) => {
      const c = window.__r6test?.call('playbackControl') as
        | Record<string, (...x: unknown[]) => void>
        | undefined;
      c?.[f as string]?.(...(a as unknown[]));
    },
    [fn, args] as const,
  );
}

const hook = <T>(page: Page, name: string) =>
  page.evaluate((n) => window.__r6test?.call(n), name) as Promise<T | undefined>;

/** The round the player screen holds, without the bulky track arrays (format, players, events, phases). */
function roundInfo(page: Page) {
  return page.evaluate(() => {
    const c = window.__r6test?.call('playbackControl') as { round(): RoundData | null } | undefined;
    const r = c?.round();
    if (!r) return null;
    return {
      version: r.header.version,
      worldId: r.header.worldId,
      mapKey: r.mapKey,
      format: r.diagnostics.format ?? 'full',
      profile: r.diagnostics.profile,
      players: r.players.length,
      tracks: r.tracks.filter((t) => t.t.length > 10).length,
      duration: r.duration,
      phases: r.phases,
      kills: r.events.filter((e: GameEvent) => e.kind === 'kill').map((e) => e.t),
      buildAvailable: r.build?.available,
      buildMissing: r.build?.missing,
    };
  });
}

/** Players whose position moves more than 1 m over the round (sampled every 2 s from the app's scene). */
function movingPlayers(page: Page, duration: number) {
  return page.evaluate((dur) => {
    const c = window.__r6test?.call('playbackControl') as
      | { sceneAt(t: number): { players: PlayerPos[] } | null }
      | undefined;
    const first = new Map<number, PlayerPos['pos']>();
    const moved = new Set<number>();
    const present = new Set<number>();
    for (let t = 0; t <= dur; t += 2) {
      const s = c?.sceneAt(t);
      s?.players.forEach((p, i) => {
        if (!p.present) return;
        present.add(i);
        const f = first.get(i);
        if (!f) first.set(i, [p.pos[0], p.pos[1], p.pos[2]]);
        else if (Math.hypot(p.pos[0] - f[0], p.pos[1] - f[1], p.pos[2] - f[2]) > 1) moved.add(i);
      });
    }
    return { moved: moved.size, present: present.size };
  }, duration);
}

/** Present and alive players at time t. */
function aliveAt(page: Page, t: number) {
  return page.evaluate((tt) => {
    const c = window.__r6test?.call('playbackControl') as
      | { sceneAt(t: number): { players: PlayerPos[] } | null }
      | undefined;
    return c?.sceneAt(tt)?.players.filter((p) => p.present && p.alive).length ?? 0;
  }, t);
}

const roundClock = (page: Page) => page.getByTestId('round-clock').textContent();

function cases(): (SeasonCorpusMatch & { file?: string })[] {
  return seasonCorpus()
    .filter((c) => c.e2eRound && (!ONLY.length || ONLY.includes(c.season)))
    .map((c) => ({ ...c, file: corpusRounds(c).find((f) => f.endsWith(c.e2eRound as string)) }));
}

test.describe('cross-season rounds in the real app (unit 144)', () => {
  test.skip(!REAL, 'set R6_REAL=1');

  const list = cases();
  // without R6_REAL the list may still be built (the corpus file is in the repo); the describe skip covers it
  for (const c of list) {
    test(`${c.season} ${c.map} ${c.e2eRound?.slice(-7, -4)}`, async () => {
      test.setTimeout(2_400_000);
      test.skip(!c.file, `replay ${c.folder} missing`);
      const env = testEnv();
      test.skip(!env.hasOodle, 'needs an Oodle DLL');
      const out = scratchDir('144');
      const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-144-'));
      const settings = {
        ui: { firstRunCompleted: true, showIntroVideo: false },
        assets: {
          textureTier: 1,
          autoExtract: true,
          ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
        },
      };
      fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
      const app = await launchApp({
        mock: false,
        paused: true,
        env: {
          R6_OPEN_REPLAY: c.file as string,
          R6_USER_DATA_DIR: ud,
          ...(env.forgeIndex && fs.existsSync(env.forgeIndex) ? { R6_FORGE_INDEX: env.forgeIndex } : {}),
        },
        timeoutMs: 180_000,
        mainLog: path.join(out, `${c.season}-main.log`),
      });
      const { page } = app;
      const t0 = Date.now();
      try {
        await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
        // ── load: wait for the loading screen to finish (a degraded load continues by itself) ──
        let ld: LoadingHook | undefined;
        let degraded: LoadingHook['degraded'];
        for (let i = 0; i < 2000; i++) {
          ld = await hook<LoadingHook>(page, 'loading').catch(() => undefined);
          if (ld?.degraded) degraded = ld.degraded;
          if (ld?.fatal) break;
          if (ld?.ready && !ld.active) break;
          await page.waitForTimeout(1000);
        }
        const loadS = Math.round((Date.now() - t0) / 1000);
        expect(ld?.fatal?.message, 'fatal load error').toBeUndefined();
        expect(ld?.ready).toBe(true);
        await waitForFeature(page, 'playback', 60_000);
        const info = await roundInfo(page);
        expect(info).not.toBeNull();
        const r = info as NonNullable<typeof info>;
        expect(r.version.startsWith(c.season)).toBe(true);
        expect(r.worldId).toBe(c.worldId);
        expect(r.format).not.toBe('unsupported');
        const full = r.format === 'full';

        // ── map: loads when its world is installed, else the loading screen said why ──
        const mapLoaded = !!(await engineStats(page))?.mapLoaded;
        const stage = (id: string) => ld?.stages.find((s) => s.id === id)?.state;
        if (c.mapInInstall) {
          expect(degraded?.stage === 'build' || degraded?.stage === 'map', degraded?.message).toBe(false);
          expect(stage('map')).toBe('done');
          expect(mapLoaded).toBe(true);
        } else if (!mapLoaded) {
          expect(degraded?.message ?? '', 'a missing map is explained').not.toBe('');
        }

        // ── kill feed at the first kill ──
        await waitForFeature(page, 'hud', 60_000);
        expect(r.kills.length).toBeGreaterThan(0);
        await control(page, 'pause');
        await control(page, 'seek', r.kills[0] + 0.3);
        await expect
          .poll(async () => page.getByTestId('killfeed-row').count(), { timeout: 15_000 })
          .toBeGreaterThan(0);
        const feedRows = await page.getByTestId('killfeed-row').count();

        // ── clock / timeline: a seek lands, playing advances time and the round clock ──
        await expect(page.getByTestId('scrubber')).toBeVisible();
        const from = (r.phases.actionStart ?? 30) + 5;
        await control(page, 'seek', from);
        await expect
          .poll(async () => (await hook<PlaybackHook>(page, 'playback'))?.time ?? -1, { timeout: 10_000 })
          .toBeCloseTo(from, 0);
        const clockA = await roundClock(page);
        await control(page, 'play');
        await page.waitForTimeout(3000);
        await control(page, 'pause');
        const pb = (await hook<PlaybackHook>(page, 'playback')) as PlaybackHook;
        const clockB = await roundClock(page);
        expect(pb.time - from).toBeGreaterThan(1);
        expect(clockA).toMatch(/\d:\d\d/);
        expect(clockB).not.toBe(clockA);

        // ── full layouts: moving players and their characters ──
        let moving = { moved: 0, present: 0 };
        let chars: CharactersHook | undefined;
        let load: CharacterLoad | null | undefined;
        let alive = 0;
        if (full) {
          expect(r.tracks).toBe(r.players);
          moving = await movingPlayers(page, r.duration);
          expect(moving.moved).toBe(r.players);
          await page
            .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, {
              timeout: 600_000,
            })
            .catch(() => undefined);
          await control(page, 'setCameraMode', 'overhead');
          await control(page, 'seek', from);
          alive = await aliveAt(page, from);
          await expect
            .poll(async () => (await hook<CharactersHook>(page, 'characters'))?.visible ?? 0, {
              timeout: 30_000,
            })
            .toBeGreaterThanOrEqual(alive);
          chars = await hook<CharactersHook>(page, 'characters');
          load = await hook<CharacterLoad | null>(page, 'characters.load');
          expect(chars?.players).toBe(r.players);
          // operator models, or stand-ins for the ones that failed (listed by the load signal)
          expect((chars?.assets ?? 0) > 0 || (load?.failures.length ?? 0) > 0).toBe(true);
        }
        await page.screenshot({ path: path.join(out, `${c.season}.png`) }).catch(() => {});
        console.log(
          `[144] ${c.season} ${c.code} ${c.map} ${c.e2eRound?.slice(-7, -4)}: format ${r.format} (${r.profile ?? '-'}), ` +
            `build ${r.buildAvailable ? 'available' : `missing ${r.buildMissing ?? '?'}`}, load ${loadS} s, ` +
            `map ${mapLoaded ? 'loaded' : 'not loaded'}${degraded ? ` (degraded ${degraded.stage}: ${degraded.message})` : ''}, ` +
            `players ${r.players}, tracks ${r.tracks}, moving ${moving.moved}/${moving.present}, kills ${r.kills.length}, ` +
            `feed rows ${feedRows}, clock ${clockA}→${clockB}, time +${(pb.time - from).toFixed(1)} s, console errors ${app.consoleErrors.length}` +
            (full
              ? `, characters ${chars?.players} (visible ${chars?.visible}/${alive} alive, models ${chars?.assets}, failures ${load?.failures.length ?? 0})`
              : ''),
        );
        expectNoConsoleErrors(app);
      } finally {
        await app.close();
        try {
          fs.rmSync(ud, { recursive: true, force: true });
        } catch {
          /* files still locked on Windows (a worker exiting late): leave the temp dir */
        }
      }
    });
  }
});
