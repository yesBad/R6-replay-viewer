/**
 * Unit 32 (loading screen) e2e.
 *
 * Mock (always): the loading overlay from the moment the round opens until it is ready, with real
 * progress (R6_MOCK_PARSE_MS makes the mock round load take 4 s, reported step by step like the parse
 * worker), playback held until ready, a same-map round switch through the U menu, and a failing replay
 * (`mock://error/…`) that stays on the loading screen with a way back. No MaxListenersExceededWarning.
 *
 * Real (R6_REAL=1 + R6_LOAD_ROUND=<.rec> + R6_LOAD_CACHE=<asset cache dir>): opens a real round and saves
 * `load-NN.png` plus the `loading` hook state every second until the overlay is gone, into
 * R6_LOAD_OUT (default %TEMP%\r6-e2e\32\real); asserts the overall progress never decreases.
 * R6_LOAD_SWITCH=1 then switches to the next round through the U menu (`switch-NN.png`, switch.json).
 * Unit 96: R6_LOAD_USER_DATA=<dir> reuses a user-data dir (its load-time history feeds the time left on the
 * next run); states.json then also holds `maxStillMs` (longest time without a visible change, outside
 * indeterminate stages) and `eta` (time left shown vs the actual time left, per sample).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '32-loading';

interface StageState {
  id: string;
  state: string;
  progress?: number;
  detail?: string;
  note?: string;
  error?: string;
  elapsedMs?: number;
}
interface LoadingHook {
  key: string | null;
  active: boolean;
  ready: boolean;
  overall: number;
  phaseText: string;
  etaSeconds?: number;
  fatal?: { stage: string; message: string };
  elapsedMs: number;
  /** performance.now() of the session start / ready. */
  startedAt?: number;
  readyAt?: number;
  stages: StageState[];
  log: { t: number; overall: number; phase: string }[];
}

/** Record frames longer than 150 ms (main-thread stalls) as [start, length] on the performance.now() clock. */
async function recordLongFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __r6gaps?: number[][] };
    if (w.__r6gaps) return;
    const gaps: number[][] = [];
    w.__r6gaps = gaps;
    let last = performance.now();
    const loop = (t: number) => {
      if (t - last > 150) gaps.push([Math.round(last), Math.round(t - last)]);
      last = t;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}
/** Long frames relative to a session start: [ms after start, length]. */
const longFrames = (page: Page, since: number | undefined) =>
  page.evaluate(
    (s) =>
      ((window as unknown as { __r6gaps?: number[][] }).__r6gaps ?? [])
        .filter(([t]) => t >= s)
        .map(([t, d]) => [t - s, d]),
    since ?? 0,
  );

const loading = (page: Page) =>
  page.evaluate(() => window.__r6test?.call('loading') as LoadingHook | undefined);
const pb = (page: Page) =>
  page.evaluate(
    () => window.__r6test?.call('playback') as { playing: boolean; roundIndex?: number } | undefined,
  );

function expectMonotonic(log: { overall: number }[]): void {
  for (let i = 1; i < log.length; i++) expect(log[i].overall).toBeGreaterThanOrEqual(log[i - 1].overall);
}

/**
 * Unit 96: the longest time (ms, by `elapsedMs`) the screen showed no change in %, phase line, stage % or
 * time left, not counting time while a stage without measurable progress runs (its spinner and clock move).
 */
function maxStill(states: LoadingHook[]): number {
  const seen = (s: LoadingHook) =>
    JSON.stringify([
      Math.floor(s.overall * 100),
      s.phaseText,
      s.etaSeconds,
      s.stages.map((x) => [x.state, x.progress === undefined ? '-' : Math.floor(x.progress * 100), x.detail]),
    ]);
  const indeterminate = (s: LoadingHook) =>
    s.stages.some((x) => x.state === 'running' && x.progress === undefined && x.id !== 'sound');
  let max = 0;
  let since = states[0]?.elapsedMs ?? 0;
  for (let i = 1; i < states.length; i++) {
    if (seen(states[i]) !== seen(states[i - 1]) || indeterminate(states[i])) since = states[i].elapsedMs;
    else max = Math.max(max, states[i].elapsedMs - since);
  }
  return max;
}

/** Unit 96: time left shown vs the actual time left (s), per sample that showed one. */
/**
 * A screenshot, or none when the renderer is blocked past the timeout (a long synchronous shader link under
 * machine load; the long frames record it): the run goes on instead of failing on the evidence step.
 */
async function tryShot(page: Page, file: string, skipped: string[]): Promise<void> {
  await page.screenshot({ path: file, timeout: 10_000 }).catch(() => skipped.push(path.basename(file)));
}

const etaTrace = (states: LoadingHook[], readyMs: number) =>
  states
    .filter((s) => s.etaSeconds !== undefined && !s.ready)
    .map((s) => ({
      t: Math.round(s.elapsedMs / 100) / 10,
      shown: s.etaSeconds,
      actual: Math.round((readyMs - s.elapsedMs) / 100) / 10,
    }));

test('loading overlay: progress, ready, playback hold and round switch', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    env: { R6_MOCK_PARSE_MS: '4000' },
  });
  const { page } = app;
  const warnings: string[] = [];
  page.on('console', (m) => {
    if (/MaxListenersExceeded/i.test(m.text())) warnings.push(m.text());
  });
  try {
    await expect(page.getByTestId('loading-overlay')).toBeVisible({ timeout: 30_000 });
    // mid-load: the round is being "parsed" (mock steps), the rest waits
    await page.waitForFunction(
      () => {
        const s = window.__r6test?.call('loading') as LoadingHook | undefined;
        const r = s?.stages.find((x) => x.id === 'round');
        return !!r && r.state === 'running' && (r.progress ?? 0) > 0.25;
      },
      undefined,
      { timeout: 30_000 },
    );
    const mid = await loading(page);
    expect(mid?.active).toBe(true);
    expect(mid?.stages.find((s) => s.id === 'round')?.detail).toMatch(/^Decoding /);
    expect(mid?.stages.find((s) => s.id === 'map')?.state).toBe('pending');
    await expect(page.getByTestId('loading-stage-round')).toHaveAttribute('data-state', 'running');
    await shot(page, SLUG, '01-mid-load');

    // ready: overlay gone, every gate stage finished, playback started (held until now)
    await page.waitForFunction(
      () => {
        const s = window.__r6test?.call('loading') as LoadingHook | undefined;
        return !!s?.ready && !s.active;
      },
      undefined,
      { timeout: 60_000 },
    );
    const done = await loading(page);
    expect(done?.overall).toBe(1);
    for (const s of done?.stages ?? []) if (s.id !== 'sound') expect(['done', 'skipped']).toContain(s.state);
    expect(done?.stages.find((s) => s.id === 'round')?.note).toBe('Mock round');
    expectMonotonic(done?.log ?? []);
    expect(done?.elapsedMs ?? 0).toBeGreaterThan(3500);
    await waitForFeature(page, 'playback');
    await waitForFeature(page, 'map');
    await expect(page.getByTestId('loading-overlay')).toHaveCount(0, { timeout: 5_000 });
    await page.waitForFunction(
      () => (window.__r6test?.call('playback') as { playing: boolean } | undefined)?.playing === true,
      undefined,
      {
        timeout: 10_000,
      },
    );
    await page.waitForTimeout(600);
    await shot(page, SLUG, '02-ready');
    fs.mkdirSync(path.join(os.tmpdir(), 'r6-e2e', '32'), { recursive: true });
    fs.writeFileSync(
      path.join(os.tmpdir(), 'r6-e2e', '32', 'mock-first-open.json'),
      JSON.stringify(done, null, 2),
    );

    // U menu → round 2 of the same match (same map): the overlay comes back with parse progress
    await page.keyboard.press('KeyU');
    await expect(page.getByTestId('round-menu')).toBeVisible();
    await page.locator('[data-testid="round-option"][data-round-index="1"]').click();
    await expect(page.getByTestId('loading-overlay')).toBeVisible({ timeout: 5_000 });
    await page.waitForFunction(
      () => {
        const s = window.__r6test?.call('loading') as LoadingHook | undefined;
        const r = s?.stages.find((x) => x.id === 'round');
        return !!s?.key?.endsWith('#1') && !!r && (r.progress ?? 0) > 0.2;
      },
      undefined,
      { timeout: 30_000 },
    );
    await shot(page, SLUG, '03-switch-mid-load');
    await page.waitForFunction(
      () => {
        const s = window.__r6test?.call('loading') as LoadingHook | undefined;
        return !!s?.key?.endsWith('#1') && s.ready && !s.active;
      },
      undefined,
      { timeout: 60_000 },
    );
    const sw = await loading(page);
    fs.writeFileSync(path.join(os.tmpdir(), 'r6-e2e', '32', 'mock-switch.json'), JSON.stringify(sw, null, 2));
    expect(sw?.stages.find((s) => s.id === 'build')?.note).toBe('Already loaded');
    expect(sw?.stages.find((s) => s.id === 'map')?.note).toBe('Already loaded');
    // ready soon after the round arrived (no reload of a same-map scene; the scene gate waits >= 500 ms
    // of smooth frames)
    const round = sw?.stages.find((s) => s.id === 'round');
    expect((sw?.elapsedMs ?? 0) - (round?.elapsedMs ?? 0)).toBeLessThan(3000);
    expect(sw?.stages.find((s) => s.id === 'scene')?.state).toBe('done');
    expectMonotonic(sw?.log ?? []);
    expect((await pb(page))?.roundIndex).toBe(1);
    await expect(page.getByTestId('loading-overlay')).toHaveCount(0, { timeout: 5_000 });
    await page.waitForTimeout(400);
    await shot(page, SLUG, '04-switch-ready');

    expect(warnings).toEqual([]);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('a replay that cannot be read stays on the loading screen with a way back', async () => {
  const app = await launchApp({
    mock: true,
    env: { R6_OPEN_REPLAY: 'mock://error/R01.rec', R6_MOCK_PARSE_MS: '1200' },
  });
  const { page } = app;
  try {
    await expect(page.getByTestId('loading-failure')).toBeVisible({ timeout: 30_000 });
    const s = await loading(page);
    expect(s?.fatal?.message).toMatch(/mock parse failure/);
    expect(s?.active).toBe(true);
    await expect(page.getByTestId('loading-overlay')).toHaveAttribute('data-state', 'fatal');
    await expect(page.getByTestId('loading-retry')).toBeVisible();
    await shot(page, SLUG, '05-parse-error');
    await page.getByTestId('loading-fail-back').click();
    await expect(page.getByTestId('player-screen')).toHaveCount(0, { timeout: 10_000 });
    await waitForFeature(page, 'library');
    await shot(page, SLUG, '06-back-to-library');
  } finally {
    await app.close();
  }
});

// ── real data ──

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_LOAD_ROUND ?? '';

test('real round: load shots with monotonic progress', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_LOAD_ROUND');
  const out = process.env.R6_LOAD_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '32', 'real');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const reuse = process.env.R6_LOAD_USER_DATA;
  if (reuse) fs.mkdirSync(reuse, { recursive: true });
  const ud = reuse ?? fs.mkdtempSync(path.join(os.tmpdir(), 'r6-load-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_LOAD_CACHE ? { cacheDir: process.env.R6_LOAD_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  const consoleLog: string[] = [];
  page.on('console', (m) => consoleLog.push(`[${m.type()}] ${m.text()}`));
  await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
  const states: (LoadingHook & { shot: string; wall: number })[] = [];
  const skippedShots: string[] = [];
  await recordLongFrames(page).catch(() => undefined);
  const t0 = Date.now();
  try {
    let gone = false;
    for (let i = 0; i < 900 && !gone; i++) {
      const s = await loading(page).catch(() => undefined);
      const name = `load-${String(i).padStart(2, '0')}.png`;
      await tryShot(page, path.join(out, name), skippedShots);
      if (s) states.push({ ...s, log: [], shot: name, wall: Date.now() - t0 });
      gone = !!s?.ready && !s.active && (await page.getByTestId('loading-overlay').count()) === 0;
      if (!gone) await page.waitForTimeout(1000);
    }
    expect(gone).toBe(true);
    await page.waitForTimeout(2500);
    await tryShot(page, path.join(out, 'ready.png'), skippedShots);
    const final = await loading(page);
    const engineMap = await page.evaluate(() => window.__r6test?.call('engine.map'));
    const frames = await longFrames(page, final?.startedAt);
    const own = states.filter((s) => s.key === final?.key);
    const readyMs = (final?.readyAt ?? 0) - (final?.startedAt ?? 0);
    const stillMs = maxStill(own);
    fs.writeFileSync(
      path.join(out, 'states.json'),
      JSON.stringify(
        {
          states,
          final,
          engineMap,
          longFrames: frames,
          maxStillMs: stillMs,
          eta: etaTrace(own, readyMs),
          skippedShots,
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(path.join(out, 'console.txt'), consoleLog.join('\n'));
    expectMonotonic(final?.log ?? []);
    expectMonotonic(states);
    expect(final?.stages.find((s) => s.id === 'map')?.state).toBe('done');
    expect(consoleLog.filter((l) => /MaxListenersExceeded/.test(l))).toEqual([]);

    // R6_LOAD_SWITCH=1: the next round of the same match through the U menu (same map: no map reload)
    if (process.env.R6_LOAD_SWITCH === '1') {
      const next = ((await pb(page))?.roundIndex ?? 0) + 1;
      await page.keyboard.press('KeyU');
      await expect(page.getByTestId('round-menu')).toBeVisible();
      // R6_LOAD_PROFILE=1: a CPU profile of the renderer from the click until ready (switch.cpuprofile)
      const cdp = process.env.R6_LOAD_PROFILE === '1' ? await page.context().newCDPSession(page) : undefined;
      if (cdp) {
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
        await cdp.send('Profiler.start');
      }
      await page.locator(`[data-testid="round-option"][data-round-index="${next}"]`).click();
      const sw: (LoadingHook & { shot: string; wall: number })[] = [];
      const t1 = Date.now();
      let ready = false;
      for (let i = 0; i < 600 && !ready; i++) {
        const s = await loading(page).catch(() => undefined);
        const name = `switch-${String(i).padStart(2, '0')}.png`;
        if (i < 40) await tryShot(page, path.join(out, name), skippedShots);
        if (s) sw.push({ ...s, log: [], shot: name, wall: Date.now() - t1 });
        ready = !!s && s.key !== final?.key && s.ready && !s.active;
        if (!ready) await page.waitForTimeout(250);
      }
      expect(ready).toBe(true);
      await page.waitForTimeout(1500);
      await tryShot(page, path.join(out, 'switch-ready.png'), skippedShots);
      const swFinal = await loading(page);
      if (cdp) {
        const { profile } = await cdp.send('Profiler.stop');
        fs.writeFileSync(path.join(out, 'switch.cpuprofile'), JSON.stringify(profile));
      }
      const swOwn = sw.filter((s) => s.key === swFinal?.key);
      fs.writeFileSync(
        path.join(out, 'switch.json'),
        JSON.stringify(
          {
            states: sw,
            final: swFinal,
            longFrames: await longFrames(page, swFinal?.startedAt),
            maxStillMs: maxStill(swOwn),
            eta: etaTrace(swOwn, (swFinal?.readyAt ?? 0) - (swFinal?.startedAt ?? 0)),
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(path.join(out, 'console.txt'), consoleLog.join('\n'));
      expectMonotonic(swFinal?.log ?? []);
      expect(swFinal?.stages.find((s) => s.id === 'map')?.note).toBe('Already loaded');
      expect((await pb(page))?.roundIndex).toBe(next);
    }
  } finally {
    await app.close();
  }
});
