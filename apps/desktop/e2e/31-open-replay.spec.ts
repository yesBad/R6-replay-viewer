/**
 * Open a `.rec` from the OS (double-click / "Open with" / file association).
 *   (a) first launch with the replay in argv (`electron <app> <file>`, like `R6ReplayViewer.exe <file>`)
 *       opens the player on it;
 *   (b) already running: the `second-instance` event (what a second launch triggers through the single-
 *       instance lock; R6_E2E turns the lock off, so the test emits it) switches to the new round, with
 *       or without additionalData, and also updates the launch options (the renderer's pull path);
 *   (c) R6_REAL=1: both with a real corpus round, with screenshots;
 *   (d) no console errors throughout.
 * (helpers.ts `launchApp` only passes [APP_DIR], hence the small argv launcher below.)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ElectronApplication, _electron as electron, expect, type Page, test } from '@playwright/test';
import type { LaunchOptions } from '@r6/shared';
import { primaryRound } from '@r6/shared/node';
import { APP_DIR, expectNoConsoleErrors, type LaunchedApp, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '31-open-replay';
const REAL = process.env.R6_REAL === '1';

const MOCK_A = 'mock://Match-2026-01-02_18-30-00-0000/R02.rec';
const MOCK_B = 'mock://Match-2026-01-03_21-10-00-0000/R03.rec';
const MOCK_C = 'mock://Match-2026-01-01_12-00-00-0000/R01.rec';

/** Same expected noise as helpers.ts `launchApp`. */
const IGNORED = [
  /Electron Security Warning/i,
  /DevTools/i,
  /Download the React DevTools/i,
  /GPU stall/i,
  /WebGL: INVALID_ENUM/i,
];

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32')
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

function electronExecutable(): string | undefined {
  const override = process.env.ELECTRON_OVERRIDE_DIST_PATH;
  if (override) return path.join(override, process.platform === 'win32' ? 'electron.exe' : 'electron');
  return undefined; // Playwright resolves the `electron` package itself
}

/** `electron <APP_DIR> ...files` with the same env as helpers.ts `launchApp`. */
async function launchWithArgs(files: string[], opts: { mock?: boolean; timeoutMs?: number } = {}) {
  const timeout = opts.timeoutMs ?? 90_000;
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'r6-e2e-31-'));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    R6_E2E: '1',
    R6_USER_DATA_DIR: userDataDir,
    ...(opts.mock !== false ? { R6_MOCK: '1' } : {}),
  };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'R6_OPEN_REPLAY', 'R6_ROUND', 'R6_SCREEN']) delete env[k];
  const app = await electron.launch({
    executablePath: electronExecutable(),
    args: [APP_DIR, ...files],
    env,
    timeout,
  });
  const page = await app.firstWindow({ timeout });
  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !IGNORED.some((r) => r.test(m.text()))) consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  await page.waitForFunction(() => !!window.__r6test, undefined, { timeout });
  return {
    app,
    page,
    consoleErrors,
    userDataDir,
    async close() {
      // as helpers.ts: a busy parse worker can keep the main process alive past close(), which makes
      // Playwright's worker teardown time out — wait briefly for exit, then kill the process tree
      const proc = app.process();
      const closed = await Promise.race([
        app.close().then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((r) => setTimeout(() => r(false), 15_000)),
      ]);
      if (!closed || proc.exitCode === null) {
        const exited = await new Promise<boolean>((res) => {
          if (proc.exitCode !== null) return res(true);
          const timer = setTimeout(() => res(false), closed ? 5_000 : 0);
          proc.once('exit', () => {
            clearTimeout(timer);
            res(true);
          });
        });
        if (!exited) killTree(proc.pid);
      }
      try {
        rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        /* locked files on Windows — ignore */
      }
    },
  } satisfies LaunchedApp;
}

/** What a second `R6ReplayViewer.exe <file>` delivers to the running instance. */
async function emitSecondInstance(
  app: ElectronApplication,
  file: string | null,
  withData = true,
): Promise<void> {
  await app.evaluate(
    ({ app }, { file, withData }) => {
      const argv = [process.execPath, ...(process.defaultApp ? ['.'] : []), '--some-chromium-switch'];
      if (file) argv.push(file);
      app.emit(
        'second-instance',
        {},
        argv,
        process.cwd(),
        withData ? { argv, cwd: process.cwd() } : undefined,
      );
    },
    { file, withData },
  );
}

/** The round the player has loaded (file + ref), or null. */
async function loadedRound(page: Page): Promise<{ file: string; ref: unknown } | null> {
  return page.evaluate(() => {
    const ctl = window.__r6test?.call('playbackControl') as
      | { round(): { file: string; ref: unknown } | null }
      | undefined;
    const r = ctl?.round();
    return r ? { file: r.file, ref: r.ref } : null;
  });
}

async function launchOptions(page: Page): Promise<LaunchOptions> {
  return (await page.evaluate(() => window.r6?.invoke('app:getLaunchOptions'))) as LaunchOptions;
}

const norm = (p: string) => path.resolve(p).toLowerCase();

/** The player is up on the given mock round file (mock rounds report their mock:// file verbatim). */
async function expectPlayerOn(page: Page, mockFile: string, timeoutMs: number): Promise<void> {
  await expect(page.getByTestId('player-screen')).toBeVisible({ timeout: timeoutMs });
  await expect
    .poll(async () => (await loadedRound(page))?.file ?? null, { timeout: timeoutMs })
    .toBe(mockFile);
  await waitForFeature(page, 'hud', timeoutMs);
  await waitForFeature(page, 'engine', timeoutMs);
}

test.describe('mock', () => {
  test('(a) first launch with a mock round in argv opens the player on it', async () => {
    const run = await launchWithArgs([MOCK_A]);
    try {
      await expectPlayerOn(run.page, MOCK_A, 60_000);
      expect((await launchOptions(run.page)).round).toEqual({ file: MOCK_A });
      await shot(run.page, SLUG, 'mock-argv');
      expectNoConsoleErrors(run);
    } finally {
      await run.close();
    }
  });

  test('(a) a .rec path with spaces in argv is resolved and opened', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r6-e2e-31 replays '));
    const match = path.join(dir, 'My Replays', 'Match-2026-01-04_10-00-00-0000');
    mkdirSync(match, { recursive: true });
    const file = path.join(match, 'R01.rec');
    writeFileSync(file, ''); // mock mode serves a mock round for any file; the path is what is checked
    const run = await launchWithArgs([file]);
    try {
      await expect(run.page.getByTestId('player-screen')).toBeVisible({ timeout: 60_000 });
      await waitForFeature(run.page, 'hud');
      await waitForFeature(run.page, 'engine');
      expect((await launchOptions(run.page)).round).toEqual({ file });
      expectNoConsoleErrors(run);
    } finally {
      await run.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('(b) already running: second-instance opens the round and switches rounds', async () => {
    const run = await launchApp({ mock: true, screen: 'library' });
    try {
      await waitForFeature(run.page, 'library');
      await emitSecondInstance(run.app, MOCK_B);
      await expectPlayerOn(run.page, MOCK_B, 60_000);
      // pull path: a renderer that loads its launch options now (e.g. still loading) gets the same round
      expect((await launchOptions(run.page)).round).toEqual({ file: MOCK_B });
      await shot(run.page, SLUG, 'mock-second-instance');

      // no additionalData (older/foreign launcher): falls back to the event's argv + cwd
      await emitSecondInstance(run.app, MOCK_C, false);
      await expect.poll(async () => (await loadedRound(run.page))?.file, { timeout: 30_000 }).toBe(MOCK_C);
      await waitForFeature(run.page, 'hud');

      // a plain second launch (no file) only focuses the window
      await emitSecondInstance(run.app, null);
      await run.page.waitForTimeout(500);
      expect((await loadedRound(run.page))?.file).toBe(MOCK_C);
      expectNoConsoleErrors(run);
    } finally {
      await run.close();
    }
  });
});

test.describe('real data', () => {
  test.skip(!REAL, 'set R6_REAL=1');
  const file = primaryRound();

  test('(c) real: launch with a corpus .rec in argv', async () => {
    test.skip(!file || !existsSync(file), 'no corpus round');
    const rec = file as string;
    const run = await launchWithArgs([rec], { mock: false, timeoutMs: 120_000 });
    try {
      await expect(run.page.getByTestId('player-screen')).toBeVisible({ timeout: 120_000 });
      await waitForFeature(run.page, 'hud', 180_000);
      await waitForFeature(run.page, 'engine', 180_000);
      const r = await loadedRound(run.page);
      expect(r && norm(r.file)).toBe(norm(rec));
      await run.page.waitForTimeout(1500);
      await shot(run.page, SLUG, 'real-argv');
      expectNoConsoleErrors(run);
    } finally {
      await run.close();
    }
  });

  test('(c) real: second-instance opens a corpus .rec in the running app', async () => {
    test.skip(!file || !existsSync(file), 'no corpus round');
    const rec = file as string;
    const run = await launchApp({ mock: false, screen: 'library', timeoutMs: 120_000 });
    try {
      await waitForFeature(run.page, 'library', 120_000);
      await emitSecondInstance(run.app, rec);
      await expect(run.page.getByTestId('player-screen')).toBeVisible({ timeout: 60_000 });
      await expect
        .poll(
          async () => {
            const r = await loadedRound(run.page);
            return r ? norm(r.file) : null;
          },
          { timeout: 180_000 },
        )
        .toBe(norm(rec));
      await waitForFeature(run.page, 'hud', 180_000);
      await waitForFeature(run.page, 'engine', 180_000);
      await run.page.waitForTimeout(1500);
      await shot(run.page, SLUG, 'real-second-instance');
      expectNoConsoleErrors(run);
    } finally {
      await run.close();
    }
  });
});
