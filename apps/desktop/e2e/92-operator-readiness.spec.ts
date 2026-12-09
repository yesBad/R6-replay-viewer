/**
 * Unit 92 (operator readiness): the loading screen waits for every operator model and the animation
 * library, with determinate progress, and a model that fails ends the stage failed-soft with its reason.
 *
 * Mock only (R6_MOCK). Two e2e conventions in main (`main/assets/index.ts`), like unit 32's R6_MOCK_PARSE_MS:
 *  - `R6_MOCK_CHARACTERS_MS=<ms>`: the mock `ensureCharacters` runs a mock characters job that long (job
 *    progress like a real extraction) before it writes the mock characters;
 *  - `R6_MOCK_CHARACTER_FAIL=<n>`: the first n heroes (sorted) list a body GLB whose bytes are not a GLB.
 *
 *  1. With a 6 s characters job: while it runs the overlay is up, `characters` is not ready and the stage shows
 *     "Extracting operator models d / t"; the stage progress never decreases; the overlay goes only after
 *     the characters are ready (checked every animation frame) with the animation library loaded.
 *  2. With a broken model (the mock round has one operator model, THERMITE): the round becomes ready degraded
 *     on the operators stage ("1 operator model failed: THERMITE body"), the panel says "Operators
 *     incomplete" and continues on request.
 *
 * Screenshots: e2e/artifacts/92-operator-readiness/; hook states: %TEMP%\r6-e2e\92\*.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot } from './helpers';

const SLUG = '92-operator-readiness';
const OUT = path.join(os.tmpdir(), 'r6-e2e', '92');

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
  degraded?: { stage: string; message: string };
  stages: StageState[];
  log: { t: number; overall: number; phase: string }[];
}

const loading = (page: Page) =>
  page.evaluate(() => window.__r6test?.call('loading') as LoadingHook | undefined);
const charStage = (s: LoadingHook | undefined) => s?.stages.find((x) => x.id === 'characters');

/** Every animation frame: the overlay must not be gone while the operators are not ready. */
async function watchReveal(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __r6reveal?: { early: string[]; frames: number } };
    if (w.__r6reveal) return;
    const rec = { early: [] as string[], frames: 0 };
    w.__r6reveal = rec;
    const loop = () => {
      const t = window.__r6test;
      const s = t?.call('loading') as { key: string | null; active: boolean } | undefined;
      const overlay = document.querySelector('[data-testid="loading-overlay"]');
      const gone = !!s?.key && !s.active && (!overlay || overlay.getAttribute('data-state') === 'ready');
      const load = t?.call('characters.load') as { state: string } | null | undefined;
      if (gone && (!t?.isReady('characters') || load?.state === 'loading'))
        rec.early.push(`${Math.round(performance.now())}: ${JSON.stringify(load)}`);
      rec.frames++;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}

test('the overlay stays up until every operator model and the animation library are in', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    env: { R6_MOCK_CHARACTERS_MS: '6000' },
  });
  const { page } = app;
  try {
    await watchReveal(page);
    // sample the stage until the overlay goes: determinate and never decreasing; while the extraction runs
    // the overlay is up and the operators are not ready
    const samples: {
      t: number;
      progress?: number;
      detail?: string;
      state: string;
      active?: boolean;
      ready?: boolean;
    }[] = [];
    const t0 = Date.now();
    let done: LoadingHook | undefined;
    let shotTaken = false;
    for (let i = 0; i < 900; i++) {
      const [s, ready] = await page.evaluate(
        () => [window.__r6test?.call('loading'), window.__r6test?.isReady('characters')] as const,
      );
      const st = s as LoadingHook | undefined;
      const c = charStage(st);
      if (c)
        samples.push({
          t: Date.now() - t0,
          progress: c.progress,
          detail: c.detail,
          state: c.state,
          active: st?.active,
          ready: !!ready,
        });
      if (
        !shotTaken &&
        c &&
        /^Extracting operator models \d+ \/ \d+$/.test(c.detail ?? '') &&
        (c.progress ?? 0) > 0
      ) {
        shotTaken = true;
        await shot(page, SLUG, '01-extracting');
      }
      if (st?.ready && !st.active) {
        done = st;
        break;
      }
      await page.waitForTimeout(100);
    }
    expect(done).toBeTruthy();
    const extracting = samples.filter((x) => /^Extracting operator models \d+ \/ \d+$/.test(x.detail ?? ''));
    expect(extracting.length).toBeGreaterThan(5);
    for (const x of extracting) expect(x).toMatchObject({ state: 'running', active: true, ready: false });
    expect(shotTaken).toBe(true);
    const running = samples.filter((x) => x.state === 'running');
    for (const x of running) expect(typeof x.progress).toBe('number');
    for (let i = 1; i < samples.length; i++)
      expect(samples[i].progress ?? 1).toBeGreaterThanOrEqual(samples[i - 1].progress ?? 0);

    const c = charStage(done);
    expect(c?.state).toBe('done');
    expect(c?.note).toMatch(/^\d+ operators?$/);
    expect(c?.elapsedMs ?? 0).toBeGreaterThan(5000);
    for (const s of done?.stages ?? []) if (s.id !== 'sound') expect(['done', 'skipped']).toContain(s.state);
    const load = (await page.evaluate(() => window.__r6test?.call('characters.load'))) as {
      state: string;
      anim: string;
      progress: number;
      failures: string[];
    };
    expect(load).toMatchObject({ state: 'done', anim: 'ready', progress: 1, failures: [] });
    const stats = (await page.evaluate(() => window.__r6test?.call('characters'))) as {
      animLibrary: string;
      assets: number;
      players: number;
    };
    expect(stats.animLibrary).toBe('ready');
    expect(stats.assets).toBeGreaterThan(0);
    await expect(page.getByTestId('loading-overlay')).toHaveCount(0, { timeout: 5_000 });
    await page.waitForTimeout(500);
    const reveal = (await page.evaluate(
      () => (window as unknown as { __r6reveal: { early: string[]; frames: number } }).__r6reveal,
    )) as { early: string[]; frames: number };
    expect(reveal.frames).toBeGreaterThan(10);
    expect(reveal.early).toEqual([]);
    await shot(page, SLUG, '02-ready');
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(
      path.join(OUT, 'mock-slow.json'),
      JSON.stringify({ done, samples, load, stats, reveal }, null, 2),
    );
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('a model that fails ends the operators stage failed-soft with its reason', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    env: { R6_MOCK_CHARACTER_FAIL: '1' },
  });
  const { page } = app;
  try {
    await page.waitForFunction(
      () => {
        const s = window.__r6test?.call('loading') as LoadingHook | undefined;
        return !!s?.ready && !!s.degraded;
      },
      undefined,
      { timeout: 60_000 },
    );
    const s = await loading(page);
    expect(s?.degraded?.stage).toBe('characters');
    expect(s?.degraded?.message).toBe('1 operator model failed: THERMITE body');
    expect(charStage(s)).toMatchObject({ state: 'failed', error: s?.degraded?.message });
    expect(s?.active).toBe(true);
    const overlay = page.getByTestId('loading-overlay');
    await expect(overlay).toHaveAttribute('data-state', 'degraded');
    await expect(page.getByTestId('loading-failure')).toContainText('Operators incomplete');
    await expect(page.getByTestId('loading-failure')).toContainText('1 operator model failed: THERMITE body');
    await expect(page.getByTestId('loading-continue')).toContainText('Watch anyway');
    await expect(page.getByTestId('loading-stage-characters')).toHaveAttribute('data-state', 'failed');
    await shot(page, SLUG, '03-failed-soft');
    const load = (await page.evaluate(() => window.__r6test?.call('characters.load'))) as {
      state: string;
      failures: string[];
    };
    expect(load.state).toBe('failed');
    expect(load.failures).toEqual(['THERMITE body']);
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'mock-fail.json'), JSON.stringify({ loading: s, load }, null, 2));

    await page.getByTestId('loading-continue').click();
    await expect(overlay).toHaveCount(0, { timeout: 5_000 });
    await page.waitForTimeout(400);
    await shot(page, SLUG, '04-continued');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real data ──

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_92_ROUND ?? '';

/**
 * R6_REAL=1 + R6_92_ROUND=<.rec> [+ R6_92_CACHE=<asset cache dir>, R6_92_OUT]: opens a real round and checks
 * every animation frame that the overlay never goes while an operator model or the animation library is
 * still loading. Writes the operators stage, the characters report (phases, files) and every stage's time
 * to R6_92_OUT (default %TEMP%\r6-e2e\92\real)\real.json. No screenshots (real account names).
 */
test('real round: the overlay goes only after every operator model and the animation library', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_92_ROUND');
  const out = process.env.R6_92_OUT ?? path.join(OUT, 'real');
  fs.mkdirSync(out, { recursive: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-92-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_92_CACHE ? { cacheDir: process.env.R6_92_CACHE } : {}),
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
  try {
    await watchReveal(page);
    const t0 = Date.now();
    const samples: Record<string, unknown>[] = [];
    let last: LoadingHook | undefined;
    let gone = false;
    for (let i = 0; i < 7200 && !gone; i++) {
      const [s, load, ready] = await page.evaluate(
        () =>
          [
            window.__r6test?.call('loading'),
            window.__r6test?.call('characters.load'),
            window.__r6test?.isReady('characters'),
          ] as const,
      );
      last = s as LoadingHook | undefined;
      const c = charStage(last);
      const l = load as {
        phase?: string;
        files?: unknown;
        progress?: number;
        anim?: string;
        state?: string;
      } | null;
      samples.push({
        t: Date.now() - t0,
        active: last?.active,
        overall: last?.overall,
        stage: c && { state: c.state, progress: c.progress, detail: c.detail },
        load: l && { state: l.state, phase: l.phase, files: l.files, progress: l.progress, anim: l.anim },
        ready,
      });
      gone = !!last?.ready && !last.active;
      if (!gone) await page.waitForTimeout(250);
    }
    expect(gone).toBe(true);
    await page.waitForTimeout(1000);
    const reveal = (await page.evaluate(
      () => (window as unknown as { __r6reveal: { early: string[]; frames: number } }).__r6reveal,
    )) as { early: string[]; frames: number };
    const load = (await page.evaluate(() => window.__r6test?.call('characters.load'))) as {
      state: string;
      anim: string;
      files: { done: number; total: number };
      failures: string[];
      error?: string;
    };
    const stats = (await page.evaluate(() => window.__r6test?.call('characters'))) as {
      animLibrary: string;
      assets: number;
    };
    const final = await loading(page);
    fs.writeFileSync(
      path.join(out, 'real.json'),
      JSON.stringify(
        {
          stages: final?.stages.map((s) => ({
            id: s.id,
            state: s.state,
            note: s.note,
            error: s.error,
            ms: s.elapsedMs,
          })),
          load,
          stats,
          reveal,
          samples,
        },
        null,
        2,
      ),
    );
    expect(reveal.early).toEqual([]);
    expect(load.state).not.toBe('loading');
    expect(load.files.done).toBe(load.files.total);
    // a failure must be visible (stage failed with the reason), never a silent stand-in
    const c = charStage(final);
    if (load.state === 'failed') expect(c).toMatchObject({ state: 'failed', error: load.error });
    else {
      expect(c?.state).toBe('done');
      expect(load.anim).toBe('ready');
      expect(stats.animLibrary).toBe('ready');
    }
  } finally {
    await app.close();
    try {
      fs.rmSync(ud, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {
      // Chromium may still hold a file of the profile for a moment after the app exits
    }
  }
});
