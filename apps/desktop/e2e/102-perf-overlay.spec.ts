/**
 * Unit 102 (performance overlay, Target 60 fps prompt) on mock data:
 *  1. the overlay is off by default; F3 shows it (fps, frame / CPU / GPU ms, draws, the Target 60 fps state,
 *     updated a few times a second) and persists `render.perfOverlay`; F3 again hides it;
 *  2. the one-time prompt: with simulated slow frames (`engine.perf({ simulate })`) and a shortened sustain time,
 *     paused playback never counts; playing does, and the banner offers Target 60 fps; Not now hides it for the
 *     session, Don't ask again persists `render.targetFpsPrompt: 'never'`;
 *  3. Enable turns Target 60 fps on (the setting and the controller) and stores the answer.
 * Screenshots: e2e/artifacts/102-perf-overlay/*.png (mock data only).
 * 4. (R6_REAL=1, R6_SHOTS_ROUND=<.rec>, R6_SHOTS_CACHE=<copy of an asset cache>) Target 60 fps off vs on on a real
 *    round, interleaved on the same played segments: see the test's comment. Output:
 *    %TEMP%\r6-e2e\102\<R6_102_TAG|run>-real.json (no screenshots: real rounds show player names).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { Settings } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { expectNoConsoleErrors, type LaunchedApp, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '102-perf-overlay';

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return (await fn(...args)) as never;
    },
    { name, args },
  ) as Promise<T>;
}

function getSettings(page: Page): Promise<Settings> {
  return page.evaluate(() => {
    const r6 = window.r6;
    if (!r6) throw new Error('no bridge');
    return r6.invoke('settings:get');
  });
}

async function playback(page: Page, action: 'play' | 'pause'): Promise<void> {
  await page.evaluate((a) => {
    const ctl = window.__r6test?.hooks.playbackControl?.() as Record<string, () => void> | undefined;
    if (!ctl) throw new Error('no playbackControl');
    ctl[a]();
  }, action);
}

async function launchPlayer(): Promise<LaunchedApp> {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'fpv',
    seek: 30,
    paused: true,
  });
  await waitForFeature(app.page, 'engine');
  await waitForFeature(app.page, 'map');
  await expect(app.page.getByTestId('player-screen')).toHaveAttribute('data-ready', 'true', {
    timeout: 60_000,
  });
  return app;
}

interface PromptHook {
  eligible: boolean;
  shown: number | null;
  state: { slowMs: number; show: boolean; fps: number };
}

/** Frames as slow as on a weak machine: 31 fps, the CPU tick 22 ms, the GPU 28 ms. */
const SLOW = { fps: 31, frames: 62, frameP50: 32, frameP99: 40, cpuP50: 22, gpuP50: 28 };
/** A short sustain time and quiet period; the test window may not hold the focus. */
const FAST_PROMPT = { sustainMs: 1500, quietMs: 300, periodMs: 250, focus: false };

test('performance overlay: F3 shows fps, frame times and draws, and persists', async () => {
  const app = await launchPlayer();
  const { page } = app;
  try {
    const overlay = page.getByTestId('perf-overlay');
    await expect(overlay).toHaveCount(0);
    expect((await getSettings(page)).render.perfOverlay).toBe(false);
    await playback(page, 'play');
    await page.keyboard.press('F3');
    await expect(overlay).toBeVisible();
    await expect.poll(async () => (await getSettings(page)).render.perfOverlay).toBe(true);
    // measured while shown: fps over the last 2 s, frame / CPU / GPU ms, draws, the Target 60 fps state
    await expect(overlay.locator('[data-line="fps"]')).toHaveText(
      /^\d+ fps · [\d.]+ ms p50 · [\d.]+ p99( · \d+ Hz)?$/,
      {
        timeout: 5_000,
      },
    );
    await expect(overlay.locator('[data-line="cpu"]')).toHaveText(/^CPU [\d.]+ ms · GPU ([\d.]+ ms|…|n\/a)$/);
    await expect(overlay.locator('[data-line="draws"]')).toHaveText(/^[\d,]+ draws · [\d.,]+ (k|M) tris$/);
    await expect(overlay.locator('[data-line="target"]')).toHaveText('3D 100 % · Target 60 off');
    const fps = Number(await overlay.getAttribute('data-fps'));
    expect(fps).toBeGreaterThan(0);
    const perf = await hook<{ frames: number; draws: number }>(page, 'engine.perf');
    // frames over the last 2 s (a loaded test machine may draw only a few)
    expect(perf.frames).toBeGreaterThan(2);
    expect(perf.draws).toBeGreaterThan(0);
    // it refreshes (4 per second) from the engine's numbers
    await hook(page, 'engine.perf', { simulate: { fps: 12.2, frameP50: 80, frameP99: 120 } });
    await expect(overlay.locator('[data-line="fps"]')).toHaveText('12 fps · 80.0 ms p50 · 120 p99', {
      timeout: 2_000,
    });
    await expect(overlay).toHaveAttribute('data-band', 'low');
    await hook(page, 'engine.perf', { simulate: null });
    // Target 60 fps on: the overlay names its state
    await hook(page, 'engine.dynres', { setting: true });
    await expect(overlay.locator('[data-line="target"]')).toHaveText(
      /^3D \d+ % · (at target|GPU-bound|CPU-bound)/,
    );
    // measured frames (the real timer path, nothing simulated) reach the controller; the test window may draw
    // about one frame a second (hidden behind other windows), so frames up to 5 s apart count here
    await hook(page, 'engine.experiment', { adaptive: { tuning: { gapMs: 5000, settleFrames: 1 } } });
    await expect
      .poll(async () => (await hook<{ samples: number }>(page, 'engine.adaptive')).samples, {
        timeout: 30_000,
      })
      .toBeGreaterThan(0);
    await hook(page, 'engine.experiment', { reset: true });
    await hook(page, 'engine.dynres', { setting: false });
    await shot(page, SLUG, 'overlay');
    await page.keyboard.press('F3');
    await expect(overlay).toHaveCount(0);
    await expect.poll(async () => (await getSettings(page)).render.perfOverlay).toBe(false);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test("Target 60 fps prompt: slow playback offers it once; Not now and Don't ask again", async () => {
  test.setTimeout(120_000);
  const app = await launchPlayer();
  const { page } = app;
  try {
    const banner = page.getByTestId('perf-prompt');
    let p = await hook<PromptHook>(page, 'perfPrompt', { tuning: FAST_PROMPT });
    expect(p.eligible).toBe(true);
    await hook(page, 'engine.perf', { simulate: SLOW });
    // paused: slow frames do not count
    await page.waitForTimeout(3_000);
    p = await hook<PromptHook>(page, 'perfPrompt');
    expect(p.state.slowMs).toBe(0);
    await expect(banner).toHaveCount(0);
    // playing: offered after the (shortened) sustain time, with the measured fps
    await playback(page, 'play');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await expect(banner).toContainText('Playback is running at 31 fps. Enable Target 60 fps?');
    await shot(page, SLUG, 'prompt');
    // Not now: gone for this session, nothing stored
    await page.getByTestId('perf-prompt-later').click();
    await expect(banner).toHaveCount(0);
    await page.waitForTimeout(3_000);
    await expect(banner).toHaveCount(0);
    expect((await getSettings(page)).render.targetFpsPrompt).toBeUndefined();
    // (a new session) offered again; Don't ask again is stored and it stays away
    await hook(page, 'perfPrompt', { reset: true });
    await hook(page, 'perfPrompt', { tuning: FAST_PROMPT });
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('perf-prompt-never').click();
    await expect(banner).toHaveCount(0);
    await expect.poll(async () => (await getSettings(page)).render.targetFpsPrompt).toBe('never');
    await expect.poll(async () => (await hook<PromptHook>(page, 'perfPrompt')).eligible).toBe(false);
    await page.waitForTimeout(3_000);
    await expect(banner).toHaveCount(0);
    expect((await getSettings(page)).render.dynamicResolution).toBe(false);
    await hook(page, 'engine.perf', { simulate: null });
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('Target 60 fps prompt: Enable turns it on', async () => {
  test.setTimeout(120_000);
  const app = await launchPlayer();
  const { page } = app;
  try {
    const banner = page.getByTestId('perf-prompt');
    await hook(page, 'perfPrompt', { tuning: FAST_PROMPT });
    await hook(page, 'engine.perf', { simulate: SLOW });
    await playback(page, 'play');
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('perf-prompt-enable').click();
    await expect(banner).toHaveCount(0);
    await expect
      .poll(async () => {
        const s = (await getSettings(page)).render;
        return [s.dynamicResolution, s.targetFpsPrompt];
      })
      .toEqual([true, 'enabled']);
    const d = await hook<{ enabled: boolean }>(page, 'engine.dynres');
    expect(d.enabled).toBe(true);
    // answered: no prompt any more, even with Target 60 fps switched off again
    await hook(page, 'engine.dynres', { setting: false });
    await expect.poll(async () => (await hook<PromptHook>(page, 'perfPrompt')).eligible).toBe(false);
    await page.waitForTimeout(2_000);
    await expect(banner).toHaveCount(0);
    await hook(page, 'engine.perf', { simulate: null });
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('Target 60 fps prompt: a display under 55 Hz is not slow playback; the refresh rate is measured (unit 150)', async () => {
  test.setTimeout(120_000);
  const app = await launchPlayer();
  const { page } = app;
  try {
    const banner = page.getByTestId('perf-prompt');
    await hook(page, 'perfPrompt', { tuning: FAST_PROMPT });
    // 52 fps with a busy engine on a 54 Hz display: the display's ceiling, never offered
    await hook(page, 'engine.perf', { simulate: { ...SLOW, fps: 52, frames: 104, displayHz: 54 } });
    await playback(page, 'play');
    await page.waitForTimeout(4_000);
    const p = await hook<PromptHook>(page, 'perfPrompt');
    expect(p.state.slowMs).toBe(0);
    await expect(banner).toHaveCount(0);
    // 31 fps on the same display is slow: offered
    await hook(page, 'engine.perf', { simulate: { ...SLOW, displayHz: 54 } });
    await expect(banner).toBeVisible({ timeout: 15_000 });
    await hook(page, 'engine.perf', { simulate: null });
    await playback(page, 'pause');
    // the controller measures the display's refresh from the first frames (a test window behind others may draw
    // about one frame a second: then there is no estimate, which is allowed)
    await page.keyboard.press('F3');
    await page.waitForTimeout(4_000);
    const a = await hook<{ displayHz: number | null; displayIv: number | null }>(page, 'engine.adaptive');
    console.log(`[150] display ${a.displayHz ?? 'unknown'} Hz (${a.displayIv ?? '-'} ms)`);
    if (a.displayHz !== null) {
      expect(a.displayHz).toBeGreaterThan(20);
      expect(a.displayHz).toBeLessThan(250);
    }
    await page.keyboard.press('F3');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real round: Target 60 fps off vs on ──

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

/** Nearest-rank percentile of sorted values. */
function pct(sorted: number[], p: number): number {
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))] ?? Number.NaN;
}

interface Played {
  intervals: number[];
  perf: { cpuP50: number; gpuP50: number | null; draws: number }[];
}

/** Plays `ms` of the round and records every rAF interval, and the engine's numbers every 2 s. */
function play(page: Page, ms: number): Promise<Played> {
  return page.evaluate(
    (ms) =>
      new Promise<Played>((resolve) => {
        const ctl = window.__r6test?.call('playbackControl') as Record<string, () => void>;
        const perfHook = window.__r6test?.hooks['engine.perf'] as () => Played['perf'][number] & {
          frames: number;
        };
        const out: Played = { intervals: [], perf: [] };
        ctl.play();
        let last = -1;
        let t0 = -1;
        let lastPerf = 0;
        const f = (now: number) => {
          if (t0 < 0) t0 = now;
          if (last >= 0) out.intervals.push(now - last);
          last = now;
          if (now - lastPerf >= 2000) {
            lastPerf = now;
            // measured only while Target 60 fps is on (or the overlay is shown): none for "off"
            const p = perfHook();
            if (p.frames > 0) out.perf.push({ cpuP50: p.cpuP50, gpuP50: p.gpuP50, draws: p.draws });
          }
          if (now - t0 < ms) requestAnimationFrame(f);
          else {
            ctl.pause();
            resolve(out);
          }
        };
        requestAnimationFrame(f);
      }),
    ms,
  );
}

/**
 * Target 60 fps (`render.dynamicResolution`) off vs on, interleaved (off, on, off, on) on the same played segments:
 * per start time (R6_102_TIMES, default 20,50,80 s) and view (R6_102_VIEWS, default fpv), seek and pause; for
 * "on", turn it on and play R6_102_SETTLE_S (15) s so the controller settles, then seek back (its steps stay); play
 * R6_102_PLAY_S (10) s and record every rAF interval. Reports fps p10 / p50 / mean, the engine's CPU / GPU ms and,
 * for "on", the engaged steps and the controller's log.
 */
test('real round: Target 60 fps off vs on', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = scratchDir('102');
  const tag = process.env.R6_102_TAG ?? 'run';
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-102-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
    // the measurement, not the prompt
    render: { targetFpsPrompt: 'never' },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  const results: Record<string, unknown> = {};
  try {
    // a window behind others draws about one frame a second (Chromium's occlusion tracking): keep it on top
    await app.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      w?.setAlwaysOnTop(true, 'screen-saver');
      w?.focus();
    });
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    await page.waitForTimeout(3000);
    const times = (process.env.R6_102_TIMES ?? '20,50,80').split(',').map(Number);
    const views = (process.env.R6_102_VIEWS ?? 'fpv').split(',');
    const playMs = Number(process.env.R6_102_PLAY_S ?? 10) * 1000;
    const settleMs = Number(process.env.R6_102_SETTLE_S ?? 15) * 1000;
    const seek = (t: number, v: string) =>
      page.evaluate(
        ([tt, vv]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(0);
          c.setCameraMode(vv as never);
        },
        [t, v] as const,
      );
    for (const t of times) {
      for (const v of views) {
        for (const [i, mode] of (['off', 'on', 'off', 'on'] as const).entries()) {
          const label = `t${t}-${v}-${mode}${i < 2 ? 1 : 2}`;
          await hook(page, 'engine.adaptive', { setting: mode === 'on', simulate: null, reset: true });
          await seek(t, v);
          await page.waitForTimeout(2000);
          if (mode === 'on') {
            await play(page, settleMs);
            await seek(t, v);
            await page.waitForTimeout(2000);
          }
          const p = await play(page, playMs);
          const sorted = [...p.intervals].sort((a, b) => a - b);
          const total = p.intervals.reduce((a, b) => a + b, 0);
          const ad = await hook<{
            enabled: boolean;
            timer: boolean;
            samples: number;
            engaged: string[];
            log: unknown[];
            scale: number;
            bound: string;
            intervalMs: number | null;
          }>(page, 'engine.adaptive');
          const eng = (await page.evaluate(() => window.__r6test?.call('engine'))) as { fpsAvg: number };
          const med = (xs: number[]) =>
            pct(
              [...xs].sort((a, b) => a - b),
              0.5,
            );
          const gpus = p.perf.map((x) => x.gpuP50).filter((x): x is number => x !== null);
          const row = {
            frames: p.intervals.length,
            fpsMean: Math.round((p.intervals.length / total) * 10000) / 10,
            fpsP10: Math.round(10000 / pct(sorted, 0.9)) / 10,
            fpsP50: Math.round(10000 / pct(sorted, 0.5)) / 10,
            frameP99: Math.round(pct(sorted, 0.99) * 10) / 10,
            cpuMs: p.perf.length ? Math.round(med(p.perf.map((x) => x.cpuP50)) * 10) / 10 : null,
            gpuMs: gpus.length ? Math.round(med(gpus) * 10) / 10 : null,
            draws: p.perf.length ? Math.round(med(p.perf.map((x) => x.draws))) : null,
            enabled: ad.enabled,
            timer: ad.timer,
            measured: ad.samples,
            engaged: ad.engaged,
            intervalMs: ad.intervalMs,
            engineFps: eng.fpsAvg,
            scale: ad.scale,
            bound: ad.bound,
            log: mode === 'on' ? ad.log : undefined,
          };
          results[label] = row;
          console.log(`[102] ${label}`, JSON.stringify({ ...row, log: undefined }));
        }
      }
    }
    await hook(page, 'engine.adaptive', { setting: false, reset: true });
  } finally {
    fs.writeFileSync(path.join(out, `${tag}-real.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});
