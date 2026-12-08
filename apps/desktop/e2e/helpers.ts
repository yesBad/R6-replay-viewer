/**
 * E2E helpers (FROZEN API). Every app unit's spec uses these:
 *   const app = await launchApp({ mock: true, screen: 'player', round: 'mock:1', view: 'fpv', seek: 60, paused: true });
 *   await waitForFeature(app.page, 'engine');
 *   await shot(app.page, '25-cameras', 'fpv');            → e2e/artifacts/25-cameras/fpv.png
 *   expect(await canvasNonBlank(app.page)).toBe(true);
 *   expectNoConsoleErrors(app);
 *   await app.close();
 * Real data: launchApp({ env: { R6_OPEN_REPLAY: '<.rec>' } }) (coordinator, post-merge).
 */
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ElectronApplication, _electron as electron, expect, type Page } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(here, '..');
export const ARTIFACTS = path.join(here, 'artifacts');

export interface LaunchOptions {
  mock?: boolean;
  screen?: 'library' | 'player' | 'settings' | 'firstRun' | 'soundlab';
  /** 'mock:<seed>' or a .rec path. */
  round?: string;
  view?: 'fpv' | 'device' | 'free' | 'follow3p' | 'overhead';
  seek?: number;
  paused?: boolean;
  swgl?: boolean;
  env?: Record<string, string>;
  timeoutMs?: number;
  /**
   * File that receives the main process's stdout + stderr (asset service, job and worker logs), appended.
   * Default: `R6_E2E_MAIN_LOG` when set.
   */
  mainLog?: string;
}

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  consoleErrors: string[];
  userDataDir: string;
  close(): Promise<void>;
}

function electronExecutable(): string {
  const override = process.env.ELECTRON_OVERRIDE_DIST_PATH;
  if (override) return path.join(override, process.platform === 'win32' ? 'electron.exe' : 'electron');
  // walk up to the hoisted node_modules
  let dir = APP_DIR;
  for (let i = 0; i < 5; i++) {
    const p = path.join(
      dir,
      'node_modules',
      'electron',
      'dist',
      process.platform === 'win32' ? 'electron.exe' : 'electron',
    );
    if (existsSync(p)) return p;
    dir = path.dirname(dir);
  }
  throw new Error(
    'electron binary not found (run `node scripts/postinstall.mjs` or set ELECTRON_OVERRIDE_DIST_PATH)',
  );
}

/** Console messages that are expected noise (devtools, GPU info). */
const IGNORED = [
  /Electron Security Warning/i,
  /DevTools/i,
  /Download the React DevTools/i,
  /GPU stall/i,
  /WebGL: INVALID_ENUM/i,
];

export async function launchApp(opts: LaunchOptions = {}): Promise<LaunchedApp> {
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'r6-e2e-'));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    R6_E2E: '1',
    R6_USER_DATA_DIR: userDataDir,
    ...(opts.mock !== false ? { R6_MOCK: '1' } : {}),
    ...(opts.screen ? { R6_SCREEN: opts.screen } : {}),
    ...(opts.round ? { R6_ROUND: opts.round } : {}),
    ...(opts.view ? { R6_VIEW: opts.view } : {}),
    ...(opts.seek !== undefined ? { R6_SEEK: String(opts.seek) } : {}),
    ...(opts.paused ? { R6_PAUSED: '1' } : {}),
    ...(opts.swgl ? { R6_SWGL: '1' } : {}),
    ...(opts.env ?? {}),
  };
  if (opts.screen === 'player' && !opts.round && !env.R6_OPEN_REPLAY) env.R6_ROUND = 'mock:1';
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: electronExecutable(),
    args: [APP_DIR],
    env,
    timeout: opts.timeoutMs ?? 90_000,
  });
  const mainLog = opts.mainLog ?? process.env.R6_E2E_MAIN_LOG;
  if (mainLog) {
    mkdirSync(path.dirname(mainLog), { recursive: true });
    const out = createWriteStream(mainLog, { flags: 'a' });
    out.on('error', () => {}); // a log file problem must not fail the test
    out.write(`--- ${new Date().toISOString()} launch ${opts.round ?? env.R6_OPEN_REPLAY ?? ''}
`);
    const proc = app.process();
    proc.stdout?.on('data', (d: Buffer) => out.write(d));
    proc.stderr?.on('data', (d: Buffer) => out.write(d));
    proc.once('exit', () => out.end());
  }
  const page = await app.firstWindow({ timeout: opts.timeoutMs ?? 90_000 });
  const consoleErrors: string[] = [];
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    if (!IGNORED.some((r) => r.test(t))) consoleErrors.push(t);
  });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  await page.waitForFunction(() => !!window.__r6test, undefined, { timeout: opts.timeoutMs ?? 90_000 });
  return {
    app,
    page,
    consoleErrors,
    userDataDir,
    async close() {
      // the process handle is unavailable once close() has disposed the connection: take it first
      const proc = app.process();
      // a busy worker can keep the main process alive: give it 15 s, then kill the process tree
      const closed = await Promise.race([
        app.close().then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((res) => setTimeout(() => res(false), 15_000)),
      ]);
      // the main process can outlive close() (a worker stuck in a native call blocks teardown), which
      // makes Playwright's worker teardown time out: wait briefly for exit, then kill the whole tree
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
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        /* locked files on Windows — ignore */
      }
    },
  };
}

/** Kill a process and all its children (Windows: taskkill /T; elsewhere SIGKILL). */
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

/** Wait until `__r6test.isReady(feature)` (features: app, engine, map, camera, characters, tactical, audio, hud, library…). */
export async function waitForFeature(page: Page, feature: string, timeoutMs = 60_000): Promise<void> {
  await page.waitForFunction((f) => window.__r6test?.isReady(f) ?? false, feature, { timeout: timeoutMs });
}

export function expectNoConsoleErrors(app: LaunchedApp): void {
  expect(app.consoleErrors, `console errors:\n${app.consoleErrors.join('\n')}`).toEqual([]);
}

/** Screenshot into e2e/artifacts/<unitSlug>/<name>.png; returns the path. */
export async function shot(page: Page, unitSlug: string, name: string): Promise<string> {
  const dir = path.join(ARTIFACTS, unitSlug);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.png`);
  await page.screenshot({ path: file });
  return file;
}

/** True when the engine canvas has meaningful variation (not a flat clear colour). */
export async function canvasNonBlank(
  page: Page,
  selector = '[data-testid="engine-canvas"]',
): Promise<boolean> {
  const el = page.locator(selector);
  await el.waitFor({ state: 'visible' });
  const png = await el.screenshot();
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 36;
    const g = c.getContext('2d');
    if (!g) return false;
    g.drawImage(img, 0, 0, 64, 36);
    const d = g.getImageData(0, 0, 64, 36).data;
    const seen = new Set<number>();
    for (let i = 0; i < d.length; i += 4)
      seen.add(((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4));
    return seen.size > 8;
  }, png.toString('base64'));
}

export interface DecodedAudio {
  duration: number;
  channels: number;
  rms: number;
  nan: boolean;
  sampleRate: number;
}

/** Decode audio bytes with the renderer's WebAudio (proves Chromium can play the format). */
export async function decodeAudioInRenderer(page: Page, bytes: Uint8Array | Buffer): Promise<DecodedAudio> {
  return page.evaluate((arr) => {
    const api = window.__r6test;
    if (!api) throw new Error('__r6test missing');
    return api.decodeAudio(arr);
  }, Array.from(bytes));
}

/** Fetch a URL (r6snd://, r6asset://) from the renderer and return its bytes. */
export async function fetchInRenderer(page: Page, url: string): Promise<Uint8Array> {
  const arr = await page.evaluate(async (u) => {
    const r = await fetch(u);
    if (!r.ok) throw new Error(`${u}: ${r.status}`);
    return Array.from(new Uint8Array(await r.arrayBuffer()));
  }, url);
  return Uint8Array.from(arr);
}

export interface AudioGraphStats {
  contextState: string;
  voicesActive: number;
  voicesStarted: number;
  buffersLoaded: number;
  cuesScheduled: number;
  lastCueT?: number;
  masterGain: number;
}

export async function audioGraphStats(page: Page): Promise<AudioGraphStats | undefined> {
  return page.evaluate(() => window.__r6test?.call('audio') as AudioGraphStats | undefined);
}

export async function engineStats(page: Page): Promise<Record<string, unknown> | undefined> {
  return page.evaluate(() => window.__r6test?.call('engine') as Record<string, unknown> | undefined);
}

/** Press a key on the app window (KeyboardEvent.code-based hotkeys). */
export async function press(page: Page, key: string): Promise<void> {
  await page.keyboard.press(key);
}
