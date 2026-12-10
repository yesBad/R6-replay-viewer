/**
 * Unit 20 (design system, shell, settings, first-run) on mock data:
 *  - settings: change team colours + FOV + a HUD toggle, verify persistence via settings:get and the
 *    team CSS variables; screenshot every section.
 *  - first-run: steps, extraction (progress events injected from main), finish → library.
 *  - shell: in-game nav, static background, nav transitions; hub video from the real install when
 *    present (read-only, via r6asset://game/videos).
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { type ElectronApplication, expect, type Page, test } from '@playwright/test';
import type { ExtractionProgress, Settings } from '@r6/shared';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '20-design-system';
const GAME_DIR =
  process.env.R6_GAME_DIR ??
  "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Tom Clancy's Rainbow Six Siege";

function getSettings(page: Page): Promise<Settings> {
  return page.evaluate(() => {
    const r6 = window.r6;
    if (!r6) throw new Error('no bridge');
    return r6.invoke('settings:get');
  });
}

/**
 * Screenshot after settling CSS transitions. The e2e window only produces frames when captured, so a
 * transition started by the last click would otherwise be caught at its first frame (old colours).
 */
async function snap(page: Page, name: string): Promise<string> {
  await page.screenshot({ animations: 'disabled' });
  return shot(page, SLUG, name);
}

async function sendProgress(app: ElectronApplication, p: ExtractionProgress): Promise<void> {
  await app.evaluate(({ BrowserWindow }, payload) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send('assets:progress', payload);
  }, p);
}

test('settings: team colours, FOV and HUD toggles persist; every section renders', async () => {
  const app = await launchApp({ mock: true, screen: 'settings' });
  const { page } = app;
  try {
    await waitForFeature(page, 'settings');
    await expect(page.getByTestId('settings')).toHaveAttribute('data-ready', 'true');
    await expect(page.getByTestId('nav-settings')).toHaveAttribute('aria-selected', 'true');
    // Game section: add-folder button; archiving shows off until an archive folder is chosen.
    await expect(page.getByTestId('add-replay-dir')).toBeVisible();
    const lib = (await getSettings(page)).library;
    expect(lib.archiveEnabled).toBe(false); // opt-in: off by default
    await expect(page.getByTestId('setting-archive')).toHaveAttribute(
      'aria-checked',
      String(lib.archiveEnabled && !!lib.archiveDir),
    );
    await page.waitForTimeout(400);
    await snap(page, 'settings-game');

    // Team colours: preset, then a per-team swatch.
    await page.getByTestId('settings-tab-teams').click();
    await page.getByTestId('team-preset-default').click();
    await page.getByTestId('team-1-swatch-purple').click();
    await expect.poll(async () => (await getSettings(page)).ui.teamColors).toEqual(['#2499FF', '#9D5CF6']);
    await expect
      .poll(() =>
        page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--team-b').trim()),
      )
      .toBe('#9D5CF6');
    await page.getByTestId('row-team-presets').hover();
    await snap(page, 'settings-teams');

    // Camera FOV with the keyboard (5 × →) — debounced commit + flush on keyup.
    await page.getByTestId('settings-tab-camera').click();
    const fov = page.getByTestId('setting-camera-fov');
    const before = (await getSettings(page)).camera.fovDeg;
    await fov.focus();
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await getSettings(page)).camera.fovDeg).toBe(before + 5);
    await page.getByTestId('row-camera-fov').hover();
    await snap(page, 'settings-camera');

    // HUD toggle.
    await page.getByTestId('settings-tab-hud').click();
    await page.getByTestId('setting-hud-killFeed').click();
    await expect.poll(async () => (await getSettings(page)).hud.elements.killFeed).toBe(false);
    await snap(page, 'settings-hud');

    for (const id of ['assets', 'audio', 'graphics', 'playback', 'storage']) {
      await page.getByTestId(`settings-tab-${id}`).click();
      await expect(page.getByTestId(`settings-section-${id}`)).toBeVisible();
      await page.waitForTimeout(250);
      await snap(page, `settings-${id}`);
    }
    // Graphics › Target 60 fps (dynamic resolution): off by default (full resolution), persists when on
    await page.getByTestId('settings-tab-graphics').click();
    const dynres = page.getByTestId('setting-render-dynres');
    await expect(dynres).toHaveAttribute('aria-checked', 'false');
    expect((await getSettings(page)).render.dynamicResolution).toBe(false);
    await dynres.click();
    await expect.poll(async () => (await getSettings(page)).render.dynamicResolution).toBe(true);
    await expect(dynres).toHaveAttribute('aria-checked', 'true');
    // Graphics › Performance overlay (unit 102): off by default, persists when on
    const overlay = page.getByTestId('setting-render-perf-overlay');
    await expect(overlay).toHaveAttribute('aria-checked', 'false');
    await overlay.click();
    await expect.poll(async () => (await getSettings(page)).render.perfOverlay).toBe(true);
    await expect(overlay).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('settings-tab-storage').click();
    await page.getByTestId('clear-mapscene').click();
    await expect(page.getByTestId('clear-confirm')).toBeVisible();
    await page.waitForTimeout(300);
    await snap(page, 'settings-clear-modal');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('clear-confirm')).toBeHidden();

    // Persisted across navigation.
    await page.getByTestId('nav-library').click();
    await waitForFeature(page, 'library');
    const s = await getSettings(page);
    expect(s.ui.teamColors[1]).toBe('#9D5CF6');
    expect(s.camera.fovDeg).toBe(before + 5);
    expect(s.render.dynamicResolution).toBe(true);
    expect(s.render.perfOverlay).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('graphics chosen for this PC (unit 107): the note, an own pick, restore defaults', async () => {
  // a medium PC (forced: the detection only runs under e2e with R6_HW_TIER)
  const app = await launchApp({ mock: true, screen: 'settings', env: { R6_HW_TIER: 'medium' } });
  const { page } = app;
  try {
    await waitForFeature(page, 'settings');
    await page.getByTestId('settings-tab-graphics').click();
    const note = page.getByTestId('setting-auto-quality');
    await expect(note).toHaveAttribute('data-kind', 'chosen');
    await expect(note).toContainText('Chosen for this PC: Medium');
    let s = await getSettings(page);
    expect(s.render.quality).toBe('medium');
    expect(s.render.autoQuality?.tier).toBe('medium');
    expect(s.render.qualityChosen).toBeUndefined();
    await snap(page, 'settings-graphics-auto');

    // an own pick is remembered: the detection never changes it again; the note becomes a recommendation
    await page.getByTestId('setting-render-quality-high').click();
    await expect.poll(async () => (await getSettings(page)).render.quality).toBe('high');
    s = await getSettings(page);
    expect(s.render.qualityChosen).toBe(true);
    await expect(note).toHaveAttribute('data-kind', 'recommended');
    await expect(note).toContainText('Recommended for this PC: Medium');

    // Reduced texture memory persists
    const reduced = page.getByTestId('setting-render-reduced-textures');
    await expect(reduced).toHaveAttribute('aria-checked', 'false');
    await reduced.click();
    await expect.poll(async () => (await getSettings(page)).render.reducedTextures).toBe(true);

    // persisted across navigation
    await page.getByTestId('nav-library').click();
    await waitForFeature(page, 'library');
    s = await getSettings(page);
    expect(s.render).toMatchObject({ quality: 'high', qualityChosen: true, reducedTextures: true });

    // Restore defaults on Graphics: the detection chooses again
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-tab-graphics').click();
    await page.getByTestId('settings-reset').click();
    await page.getByTestId('reset-confirm-ok').click();
    await expect.poll(async () => (await getSettings(page)).render.quality).toBe('medium');
    s = await getSettings(page);
    expect(s.render.qualityChosen).toBeUndefined();
    // this GPU has enough memory for medium: full textures
    expect(s.render.reducedTextures ?? false).toBe(false);
    await expect(page.getByTestId('setting-auto-quality')).toHaveAttribute('data-kind', 'chosen');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('first run: install → oodle → extract (progress) → ready → library', async () => {
  const app = await launchApp({ mock: true, screen: 'firstRun' });
  const { page } = app;
  try {
    await waitForFeature(page, 'firstRun');
    await expect(page.getByTestId('first-run')).toHaveAttribute('data-ready', 'true');
    await expect(page.getByTestId('install-result')).toBeVisible();
    await page.waitForTimeout(400);
    await snap(page, 'firstrun-install');

    await page.getByTestId('firstrun-next').click();
    await expect(page.getByTestId('firstrun-oodle')).toBeVisible();
    await expect(page.getByTestId('firstrun-oodle-candidates')).not.toContainText('Searching');
    await snap(page, 'firstrun-oodle');

    await page.getByTestId('firstrun-next').click();
    await expect(page.getByTestId('firstrun-jobs')).toBeVisible();
    await page.getByTestId('firstrun-extract').click();
    // The scaffold asset service rejects jobs; a real one completes them. Either way the pipeline settles:
    // the index ends done|error and ui + sound only start once the index is done (else they stay idle).
    await expect(page.getByTestId('job-index')).toHaveAttribute('data-state', /done|error/, {
      timeout: 60_000,
    });
    // settled: "Start extraction" again after a failure, or disabled "Extracted" once everything is done
    await expect(page.getByTestId('firstrun-extract')).not.toContainText('Extracting', { timeout: 60_000 });
    const indexState = await page.getByTestId('job-index').getAttribute('data-state');
    for (const k of ['ui', 'sound'])
      await expect(page.getByTestId(`job-${k}`)).toHaveAttribute(
        'data-state',
        indexState === 'done' ? /done|error/ : /idle|done/,
        { timeout: 60_000 },
      );
    await snap(page, 'firstrun-extract-settled');

    // Drive the progress UI with assets:progress events from main.
    await sendProgress(app.app, {
      jobId: 'e2e-index',
      kind: 'index',
      state: 'running',
      phase: 'forges',
      done: 120,
      total: 314,
    });
    await sendProgress(app.app, {
      jobId: 'e2e-ui',
      kind: 'ui',
      state: 'running',
      phase: 'operators',
      done: 37,
      total: 80,
      message: 'Operator icons',
    });
    await sendProgress(app.app, {
      jobId: 'e2e-sound',
      kind: 'sound',
      state: 'queued',
      phase: 'queued',
      done: 0,
      total: 0,
    });
    await expect(page.getByTestId('job-index')).toHaveAttribute('data-state', 'running');
    await expect(page.getByTestId('job-ui')).toContainText('37 / 80');
    await page.waitForTimeout(300);
    await snap(page, 'firstrun-extract-progress');
    for (const kind of ['index', 'ui', 'sound'] as const)
      await sendProgress(app.app, {
        jobId: `e2e-${kind}`,
        kind,
        state: 'done',
        phase: 'done',
        done: 1,
        total: 1,
      });
    for (const k of ['index', 'ui', 'sound'])
      await expect(page.getByTestId(`job-${k}`)).toHaveAttribute('data-state', 'done');
    await snap(page, 'firstrun-extract-done');

    await page.getByTestId('firstrun-next').click();
    await expect(page.getByTestId('firstrun-summary')).toBeVisible();
    await page.waitForTimeout(300);
    await snap(page, 'firstrun-ready');
    await page.getByTestId('firstrun-finish').click();
    await waitForFeature(page, 'library');
    await expect(page.getByTestId('nav-library')).toHaveAttribute('aria-selected', 'true');
    expect((await getSettings(page)).ui.firstRunCompleted).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('shell: in-game nav, background and transitions on the library', async () => {
  const app = await launchApp({ mock: true, screen: 'library' });
  const { page } = app;
  try {
    await waitForFeature(page, 'library');
    await expect(page.getByTestId('app-nav')).toBeVisible();
    await expect(page.getByTestId('nav-library')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('shell-bg')).toHaveAttribute('data-video', 'off');
    await expect(page.getByTestId('nav-status')).toContainText('Mock data');
    await page.waitForTimeout(400);
    await snap(page, 'library-shell');

    await page.getByTestId('nav-settings').click();
    await waitForFeature(page, 'settings');
    await page.getByTestId('nav-soundlab').click();
    await expect(page.getByTestId('nav-soundlab')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('nav-library').click();
    await waitForFeature(page, 'library');

    // Hub video straight from the install (read-only) when the game is present on this machine.
    if (existsSync(path.join(GAME_DIR, 'videos', 'ui'))) {
      await page.evaluate(
        (dir) => window.r6?.invoke('settings:update', { core: { gameDir: dir } }),
        GAME_DIR,
      );
      await expect(page.getByTestId('shell-bg')).toHaveAttribute('data-video', 'playing', {
        timeout: 30_000,
      });
      const src = await page.getByTestId('hub-video').evaluate((v) => (v as HTMLVideoElement).currentSrc);
      expect(src).toMatch(/^r6asset:\/\/game\/videos\/ui\/y\d+s\d_hub_core_playgo\.webm$/);
      await page.waitForTimeout(1800);
      await snap(page, 'library-hub-video');
      await page.getByTestId('nav-settings').click();
      await waitForFeature(page, 'settings');
      await page.waitForTimeout(600);
      await snap(page, 'settings-hub-video');
    }
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
