/**
 * Unit 30 (packaging): drives the PACKAGED app (release/win-unpacked) instead of out/ + node_modules
 * electron, to catch what only breaks after electron-builder (asar paths, missing externals, worker or
 * WASM loading, the r6asset:// and r6snd:// protocols from inside app.asar).
 * Skipped unless `bun run dist:dir` has produced release/win-unpacked/R6ReplayViewer.exe, and skipped
 * when that build is stale (its out/main/index.js differs from the freshly built one).
 * (helpers.ts `launchApp` cannot take an executable path, hence the small launcher below.)
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ElectronApplication, _electron as electron, expect, test } from '@playwright/test';
import { APP_DIR, audioGraphStats, canvasNonBlank, shot, waitForFeature } from './helpers';

const EXE = path.join(APP_DIR, 'release', 'win-unpacked', 'R6ReplayViewer.exe');
const OUT_MAIN = path.join(APP_DIR, 'out', 'main', 'index.js');

/** Same expected noise as helpers.ts `launchApp`. */
const IGNORED = [
  /Electron Security Warning/i,
  /DevTools/i,
  /Download the React DevTools/i,
  /GPU stall/i,
  /WebGL: INVALID_ENUM/i,
];

async function launchPackaged(env: Record<string, string>) {
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'r6-e2e-30-'));
  const full: Record<string, string> = {
    ...(process.env as Record<string, string>),
    R6_E2E: '1',
    R6_MOCK: '1',
    R6_USER_DATA_DIR: userDataDir,
    ...env,
  };
  delete full.ELECTRON_RUN_AS_NODE;
  delete full.ELECTRON_RENDERER_URL;
  const app = await electron.launch({ executablePath: EXE, args: [], env: full, timeout: 90_000 });
  const page = await app.firstWindow({ timeout: 90_000 });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !IGNORED.some((r) => r.test(m.text()))) errors.push(m.text());
  });
  await page.waitForFunction(() => !!window.__r6test, undefined, { timeout: 90_000 });
  return {
    app,
    page,
    errors,
    async close() {
      await app.close().catch(() => undefined);
      try {
        rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        /* locked files on Windows — ignore */
      }
    },
  };
}

/** sha256 of out/main/index.js as packaged in app.asar (read by the packaged main process itself). */
async function packagedMainHash(app: ElectronApplication): Promise<string> {
  const bytes = await app.evaluate(() => {
    const fs = process.getBuiltinModule('node:fs');
    const p = process.getBuiltinModule('node:path');
    return Array.from(fs.readFileSync(p.join(process.resourcesPath, 'app.asar', 'out', 'main', 'index.js')));
  });
  return createHash('sha256').update(Uint8Array.from(bytes)).digest('hex');
}

/** Skips the running test when release/ was packaged from a different out/ than the current one. */
async function skipIfStale(app: ElectronApplication): Promise<void> {
  if (!existsSync(OUT_MAIN)) return;
  const local = createHash('sha256').update(readFileSync(OUT_MAIN)).digest('hex');
  test.skip(
    (await packagedMainHash(app)) !== local,
    'release/win-unpacked is stale (out/main differs): re-run `bun run dist:dir`',
  );
}

test.describe('30-packaging: packaged app', () => {
  test.skip(!existsSync(EXE), 'no packaged build: run `bun run dist:dir` first');

  test('player renders the 3D map, HUD and plays sound from inside app.asar', async () => {
    const run = await launchPackaged({
      R6_SCREEN: 'player',
      R6_ROUND: 'mock:1',
      R6_VIEW: 'fpv',
      R6_SEEK: '60',
    });
    try {
      await skipIfStale(run.app);
      const { page } = run;
      expect(await page.evaluate(() => document.location.href)).toContain('app.asar');
      for (const f of ['engine', 'map', 'hud', 'camera', 'audio']) await waitForFeature(page, f, 90_000);
      expect(await canvasNonBlank(page)).toBe(true);
      await shot(page, '30-packaging', 'packaged-fpv');
      // Sound: synthetic mock media served over r6snd:// by the packaged main process.
      await expect
        .poll(async () => (await audioGraphStats(page))?.buffersLoaded ?? 0, { timeout: 30_000 })
        .toBeGreaterThan(0);
      expect((await audioGraphStats(page))?.contextState).toBe('running');
      expect(run.errors, run.errors.join('\n')).toEqual([]);
    } finally {
      await run.close();
    }
  });

  test('library screen loads in the packaged app', async () => {
    const run = await launchPackaged({ R6_SCREEN: 'library' });
    try {
      await skipIfStale(run.app);
      await waitForFeature(run.page, 'app', 90_000);
      await shot(run.page, '30-packaging', 'packaged-library');
      expect(run.errors, run.errors.join('\n')).toEqual([]);
    } finally {
      await run.close();
    }
  });
});
