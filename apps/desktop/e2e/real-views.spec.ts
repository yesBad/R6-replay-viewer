/**
 * Real-data playback (R6_REAL=1): one corpus round with the real map, character models and game sound.
 * Builds the sound index + sound map through the job runner (temp userData), then around the first kill:
 * gunfire heard in sync (audio cues scheduled and voices started at playback time), and every camera
 * view (first person, third person, free, overhead) rendering, plus HUD and scoreboard.
 *
 *   R6_REAL=1 [R6_VIEWS_ROUND=<.rec>] bun run --cwd apps/desktop e2e real-views.spec.ts
 */
import fs from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import type { AssetStatus, CameraMode } from '@r6/shared';
import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import {
  type AudioGraphStats,
  audioGraphStats,
  canvasNonBlank,
  engineStats,
  launchApp,
  shot,
  waitForFeature,
} from './helpers';

const REAL = process.env.R6_REAL === '1';
const SLUG = 'real-views';

function roundFile(): string | undefined {
  if (process.env.R6_VIEWS_ROUND) return process.env.R6_VIEWS_ROUND;
  const c = corpus().find((m) => m.map === 'villa') ?? corpus()[0];
  return c ? (corpusRounds(c)[3] ?? corpusRounds(c)[0]) : undefined;
}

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

type Control = {
  pause(): void;
  play(): void;
  seek(t: number): void;
  follow(i: number): void;
  setCameraMode(m: CameraMode): void;
  round(): { events: { kind: string; t: number; killer?: number; victim?: number }[] } | null;
};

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

async function playbackState(page: Page) {
  return page.evaluate(
    () =>
      window.__r6test?.call('playback') as
        | { time: number; playing: boolean; cameraMode: string; scoreboardOpen: boolean }
        | undefined,
  );
}

test.describe('real round views and sound (real data)', () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL, 'set R6_REAL=1');

  test('every view renders and gunfire is heard in sync', async () => {
    const file = roundFile();
    test.skip(!file, 'corpus round missing');
    const env = testEnv();
    test.skip(!env.hasOodle, 'needs an Oodle DLL');
    const app = await launchApp({
      mock: false,
      screen: 'player',
      view: 'fpv',
      paused: true,
      env: {
        R6_OPEN_REPLAY: file as string,
        ...(env.forgeIndex && fs.existsSync(env.forgeIndex) ? { R6_FORGE_INDEX: env.forgeIndex } : {}),
      },
      timeoutMs: 180_000,
    });
    try {
      const { page } = app;
      await waitForFeature(page, 'engine', 180_000);
      await waitForFeature(page, 'camera', 180_000);

      // sound index + sound map (first run in a fresh userData): through the asset job runner
      const t0 = Date.now();
      let st = await invoke<AssetStatus>(page, 'assets:getStatus');
      if (st.sound.state !== 'done' && st.sound.state !== 'running' && st.sound.state !== 'queued')
        await invoke(page, 'assets:startJob', { kind: 'sound' });
      await expect
        .poll(async () => (await invoke<AssetStatus>(page, 'assets:getStatus')).sound.state, {
          timeout: 1_200_000,
          intervals: [3000],
        })
        .toBe('done');
      st = await invoke<AssetStatus>(page, 'assets:getStatus');
      const sm = await invoke<{
        recipes?: Record<string, unknown>;
        weapons?: Record<string, unknown>;
      } | null>(page, 'assets:getSoundMap');
      console.log(
        `[views] sound job ${((Date.now() - t0) / 1000).toFixed(0)} s: recipes ${Object.keys(sm?.recipes ?? {}).length}, weapons ${Object.keys(sm?.weapons ?? {}).length}`,
      );
      expect(Object.keys(sm?.recipes ?? {}).length).toBeGreaterThan(100);

      await expect
        .poll(async () => (await engineStats(page))?.mapLoaded, { timeout: 600_000, intervals: [2000] })
        .toBe(true);
      await expect
        .poll(
          async () =>
            ((await page.evaluate(() => window.__r6test?.call('characters'))) as { assets?: number })
              ?.assets ?? 0,
          { timeout: 300_000, intervals: [2000] },
        )
        .toBeGreaterThan(0);
      await waitForFeature(page, 'audio', 120_000);

      // 3 s before the first kill, following the killer
      const kill = await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as Control | undefined;
        const e = (c?.round()?.events ?? []).find(
          (x) => x.kind === 'kill' && x.killer !== undefined && x.killer !== x.victim,
        );
        return e ? { t: e.t, killer: e.killer as number } : null;
      });
      expect(kill).not.toBeNull();
      const k = kill as { t: number; killer: number };
      const from = Math.max(0, k.t - 3);
      await control(page, 'pause');
      await control(page, 'follow', k.killer);
      await control(page, 'setCameraMode', 'fpv');
      await control(page, 'seek', from);
      const before = (await audioGraphStats(page)) as AudioGraphStats;
      await control(page, 'play');
      await page.waitForTimeout(4500);
      await control(page, 'pause');
      const after = (await audioGraphStats(page)) as AudioGraphStats & { buffers?: { failed: number } };
      const ps = await playbackState(page);
      console.log(
        `[views] audio ${after.contextState}: cues ${before.cuesScheduled}→${after.cuesScheduled}, voices started ${before.voicesStarted}→${after.voicesStarted}, buffers ${after.buffersLoaded}, last cue t ${after.lastCueT?.toFixed(2)} (play ${from.toFixed(2)}→${ps?.time.toFixed(2)})`,
      );
      expect(after.contextState).toBe('running');
      expect(after.cuesScheduled).toBeGreaterThan(before.cuesScheduled);
      expect(after.voicesStarted).toBeGreaterThan(before.voicesStarted);
      expect(after.buffersLoaded).toBeGreaterThan(0);
      // cues follow the playback clock (scheduled within the played window)
      expect(after.lastCueT ?? -1).toBeGreaterThanOrEqual(from);
      expect(after.lastCueT ?? 1e9).toBeLessThanOrEqual((ps?.time ?? 0) + 1);

      // every view, paused at the kill
      await control(page, 'seek', k.t - 0.05);
      for (const mode of ['fpv', 'follow3p', 'free', 'overhead'] as const) {
        await control(page, 'setCameraMode', mode);
        await page.waitForTimeout(900);
        const s = await playbackState(page);
        expect(s?.cameraMode).toBe(mode);
        expect(await canvasNonBlank(page)).toBe(true);
        await shot(page, SLUG, `view-${mode}`);
      }
      await control(page, 'setCameraMode', 'fpv');
      await waitForFeature(page, 'hud', 30_000);
      // hold Tab: in-round scoreboard, all 10 players
      await page.keyboard.down('Tab');
      await expect(page.getByTestId('scoreboard')).toBeVisible();
      await expect(page.getByTestId('scoreboard-row')).toHaveCount(10);
      await page.waitForTimeout(300);
      await shot(page, SLUG, 'scoreboard');
      await page.keyboard.up('Tab');
      await expect(page.getByTestId('scoreboard')).toHaveCount(0);
    } finally {
      await app.close();
    }
  });
});
