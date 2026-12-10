/**
 * Unit 23 (HUD & scoreboards): the mock round paused at key moments — action (50), right after the
 * headshot kill at 70 (72), post-plant defuser countdown (160) and the defuse (200). For each: HUD
 * screenshot, hold Tab for the scoreboard, H hides / restores the HUD, no console errors. Plus the
 * library match scoreboard.
 */
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '23-hud';

const CHECKS: Record<number, (page: Page) => Promise<void>> = {
  50: async (page) => {
    await expect(page.getByTestId('hud-clock')).toHaveAttribute('data-mode', 'action');
    await expect(page.getByTestId('hud-clock-text')).toHaveText('2:55');
    await expect(page.getByTestId('hud-ammo')).toHaveText(/30\s*\/\s*150/);
    await expect(page.getByTestId('hud-crosshair')).toBeVisible();
  },
  72: async (page) => {
    const rows = page.getByTestId('killfeed-row');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute('data-headshot', 'true');
    // unit 150: the weapon as an icon (mock: an original placeholder silhouette from main), its name as alt text
    const icon = rows.first().getByTestId('killfeed-weapon-icon');
    await expect(icon).toBeVisible();
    await expect(icon).toHaveAttribute('alt', /\S/);
    await expect
      .poll(() => icon.evaluate((img) => (img as HTMLImageElement).naturalWidth), { timeout: 10_000 })
      .toBe(136);
    await expect(rows.first().getByTestId('killfeed-weapon')).toHaveCount(0);
    await expect(page.locator('[data-testid="hud-slot"][data-player="1"]')).toHaveAttribute(
      'data-state',
      'dead',
    );
  },
  160: async (page) => {
    await expect(page.getByTestId('hud-clock')).toHaveAttribute('data-mode', 'defuser');
    await expect(page.getByTestId('hud-clock-text')).toHaveText('0:42');
  },
  200: async (page) => {
    await expect(page.getByTestId('hud-clock')).toHaveAttribute('data-mode', 'defusing');
    await expect(
      page.locator('[data-testid="caster-card"][data-player="7"] [data-glyph="defuser"]'),
    ).toBeVisible();
  },
};

for (const seek of [50, 72, 160, 200]) {
  test(`HUD + scoreboard at t=${seek}`, async () => {
    const app = await launchApp({
      mock: true,
      screen: 'player',
      round: 'mock:1',
      view: 'fpv',
      paused: true,
      seek,
    });
    const { page } = app;
    try {
      for (const f of ['engine', 'map', 'hud']) await waitForFeature(page, f);
      await expect(page.getByTestId('hud-topbar')).toBeVisible();
      await CHECKS[seek](page);
      await page.waitForTimeout(700); // let the 3D view settle behind the HUD
      await shot(page, SLUG, `t${seek}`);

      // hold Tab → in-round scoreboard
      await page.keyboard.down('Tab');
      await expect(page.getByTestId('scoreboard')).toBeVisible();
      await expect(page.getByTestId('scoreboard-row')).toHaveCount(10);
      await page.waitForTimeout(250);
      await shot(page, SLUG, `t${seek}-scoreboard`);
      await page.keyboard.up('Tab');
      await expect(page.getByTestId('scoreboard')).toHaveCount(0);

      // H hides the HUD, H again restores it
      await page.keyboard.press('KeyH');
      await expect(page.getByTestId('hud-topbar')).toHaveCount(0);
      await expect(page.getByTestId('hud')).toHaveAttribute('data-visible', 'false');
      if (seek === 72) await shot(page, SLUG, `t${seek}-hidden`);
      await page.keyboard.press('KeyH');
      await expect(page.getByTestId('hud-topbar')).toBeVisible();

      expectNoConsoleErrors(app);
    } finally {
      await app.close();
    }
  });
}

test('DBNO + third person + overhead layouts', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'fpv',
    paused: true,
    seek: 96,
  });
  const { page } = app;
  try {
    for (const f of ['engine', 'map', 'hud']) await waitForFeature(page, f);
    await page.keyboard.press('Digit3'); // follow player 3 (index 2), DBNO at 95–101
    await expect(page.getByTestId('hud-health')).toHaveAttribute('data-state', 'dbno');
    await expect(page.getByTestId('hud-dbno-vignette')).toBeVisible();
    await page.waitForTimeout(500);
    await shot(page, SLUG, 't96-dbno');
    await page.getByTestId('mode-overhead').click();
    await expect(page.getByTestId('hud-player')).toHaveCount(0);
    await page.waitForTimeout(400);
    await shot(page, SLUG, 't96-overhead');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('library match scoreboard', async () => {
  const app = await launchApp({ mock: true, screen: 'library' });
  const { page } = app;
  try {
    await waitForFeature(page, 'library');
    await page.getByTestId('match-row').first().click();
    const board = page.getByTestId('match-scoreboard');
    await expect(board).toBeVisible();
    await expect(board.getByTestId('match-stat-row')).toHaveCount(10);
    await board.scrollIntoViewIfNeeded();
    await shot(page, SLUG, 'library-match-scoreboard');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
