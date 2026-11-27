/**
 * Foundation smoke test (coordinator-owned): mock round renders in 3D in every camera mode, HUD
 * renders, audio engine schedules cues and a mock tone decodes in Chromium.
 */
import { expect, test } from '@playwright/test';
import {
  audioGraphStats,
  canvasNonBlank,
  decodeAudioInRenderer,
  engineStats,
  expectNoConsoleErrors,
  fetchInRenderer,
  launchApp,
  shot,
  waitForFeature,
} from './helpers';

test('player renders mock round (fpv, overhead, free) with HUD', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'fpv',
    seek: 60,
    paused: true,
  });
  try {
    for (const f of ['engine', 'map', 'camera', 'characters', 'hud']) await waitForFeature(app.page, f);
    await expect(app.page.getByTestId('hud-topbar')).toBeVisible();
    await app.page.waitForTimeout(500);
    expect(await canvasNonBlank(app.page)).toBe(true);
    const st = await engineStats(app.page);
    expect(st?.mapLoaded).toBe(true);
    await shot(app.page, '00-smoke', 'fpv');
    for (const mode of ['overhead', 'free', 'follow3p'] as const) {
      await app.page.getByTestId(`mode-${mode}`).click();
      await app.page.waitForTimeout(400);
      expect(await canvasNonBlank(app.page)).toBe(true);
      await shot(app.page, '00-smoke', mode);
    }
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('library lists mock matches and opens a round', async () => {
  const app = await launchApp({ mock: true, screen: 'library' });
  try {
    await waitForFeature(app.page, 'library');
    const rows = app.page.getByTestId('match-row');
    await expect(rows.first()).toBeVisible();
    expect(await rows.count()).toBeGreaterThanOrEqual(3);
    await rows.first().click();
    await app.page.getByTestId('round-button').first().click();
    await waitForFeature(app.page, 'hud');
    await shot(app.page, '00-smoke', 'library-open');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('audio: mock media decodes and cues schedule during playback', async () => {
  const app = await launchApp({ mock: true, screen: 'player', round: 'mock:1', view: 'fpv', seek: 66 });
  try {
    await waitForFeature(app.page, 'audio');
    const bytes = await fetchInRenderer(app.page, 'r6snd://media/900001.wav');
    const dec = await decodeAudioInRenderer(app.page, bytes);
    expect(dec.duration).toBeGreaterThan(0.01);
    expect(dec.rms).toBeGreaterThan(0.001);
    expect(dec.nan).toBe(false);
    await app.page.waitForTimeout(6000);
    const st = await audioGraphStats(app.page);
    expect(st?.cuesScheduled ?? 0).toBeGreaterThan(0);
    expect(st?.voicesStarted ?? 0).toBeGreaterThan(0);
    expect(st?.buffersLoaded ?? 0).toBeGreaterThan(0);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
