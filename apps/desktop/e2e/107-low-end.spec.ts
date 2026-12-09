/**
 * Unit 107 (low-end devices) e2e, mock data:
 *   1. a forced low hardware tier (R6_HW_TIER=low) puts the Low preset in place before the round loads: the
 *      post chain stays on without MSAA, SSAO or bloom and with the edge-smoothing pass, a small sun shadow
 *      map, 400 m draw distance, reduced texture memory; the 3D view renders and the round plays;
 *   2. Target 60 fps still works on Low (it needs the post chain): a simulated slow GPU steps the 3D render
 *      scale down, and the edge pass gives way to the upscale;
 *   3. the first run's Ready step names the preset chosen for this PC.
 * Screenshots: e2e/artifacts/107-low-end/*.png.
 */
import { expect, type Page, test } from '@playwright/test';
import type { Settings } from '@r6/shared';
import {
  canvasNonBlank,
  engineStats,
  expectNoConsoleErrors,
  launchApp,
  shot,
  waitForFeature,
} from './helpers';

function getSettings(page: Page): Promise<Settings> {
  return page.evaluate(() => {
    const r6 = window.r6;
    if (!r6) throw new Error('no bridge');
    return r6.invoke('settings:get');
  });
}

interface PostStats {
  enabled: boolean;
  msaa: number;
  ssao: number;
  bloom: boolean;
  fxaa: boolean;
  renderScale: number;
}

/** Call a renderer test hook (throws when it is missing). */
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

const post = async (page: Page) => (await engineStats(page))?.post as PostStats;
const playbackTime = async (page: Page) => (await hook<{ time: number }>(page, 'playback')).time;

test('forced low tier: the Low preset is applied before the load, the view renders and plays', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'fpv',
    seek: 30,
    env: { R6_HW_TIER: 'low' },
  });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    // the loading screen is gone (shaders compiled, operators placed)
    await page.waitForFunction(
      () => !!document.querySelector('[data-testid="player-screen"][data-ready="true"]'),
      undefined,
      { timeout: 120_000 },
    );
    const s = await getSettings(page);
    expect(s.render.quality).toBe('low');
    expect(s.render.maxDrawDistance).toBe(400);
    expect(s.render.reducedTextures).toBe(true);
    expect(s.render.qualityChosen).toBeUndefined();
    expect(s.render.autoQuality).toMatchObject({
      tier: 'low',
      reasons: ['set by R6_HW_TIER'],
      applied: { quality: 'low', maxDrawDistance: 400, reducedTextures: true },
    });
    const st = (await engineStats(page)) as Record<string, unknown>;
    expect(st.quality).toBe('low');
    expect(st.shadows).toBe(true);
    expect(st.post).toMatchObject({
      enabled: true,
      msaa: 0,
      ssao: 0,
      bloom: false,
      fxaa: true,
      renderScale: 1,
    });
    // the map loaded once, at the low preset with the top mip skipped (no reload after a late quality change)
    const map = (await hook(page, 'engine.map')) as { attaches?: number; quality?: string } | null;
    expect(map?.quality).toBe('512|2|0.6|1');
    expect(map?.attaches).toBe(1);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, '107-low-end', 'low-fpv');

    // it plays
    const t0 = await playbackTime(page);
    await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as { play(): void } | undefined;
      if (!c) throw new Error('no playbackControl');
      c.play();
    });
    await expect.poll(() => playbackTime(page), { timeout: 15_000 }).toBeGreaterThan(t0 + 0.5);
    const fps = ((await engineStats(page)) as { fps: number }).fps;
    expect(fps).toBeGreaterThan(0);
    await shot(page, '107-low-end', 'low-playing');

    // Target 60 fps on Low (it needs the post chain, which Low used to switch off): a simulated slow GPU
    // steps the scale down, the edge pass makes way for the upscale, and comes back at full scale
    const dynres = (o?: Record<string, unknown>) =>
      hook<{ enabled: boolean; scale: number }>(page, 'engine.dynres', o);
    expect((await dynres({ setting: true })).enabled).toBe(true);
    await dynres({ simulateMs: 40 });
    await expect.poll(async () => (await post(page)).renderScale, { timeout: 20_000 }).toBeLessThan(1);
    expect((await post(page)).fxaa).toBe(false);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, '107-low-end', 'low-dynres');
    await dynres({ setting: false, simulateMs: null });
    await expect.poll(async () => (await post(page)).renderScale, { timeout: 20_000 }).toBe(1);
    expect((await post(page)).fxaa).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('the first run names the graphics preset chosen for this PC', async () => {
  const app = await launchApp({ mock: true, screen: 'firstRun', env: { R6_HW_TIER: 'medium' } });
  const { page } = app;
  try {
    await waitForFeature(page, 'firstRun');
    for (let i = 0; i < 3; i++) await page.getByTestId('firstrun-next').click();
    await expect(page.getByTestId('firstrun-body-ready')).toBeVisible();
    const note = page.getByTestId('firstrun-graphics');
    await expect(note).toBeVisible();
    await expect(note).toContainText('Medium');
    await expect(note).toContainText('Settings › Graphics');
    await shot(page, '107-low-end', 'firstrun-ready');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
