/**
 * Unit 21 (library UI): mock library → filter → select a match → keyboard nav → open round 2 → player HUD.
 */
import { expect, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '21-library-ui';

test('library: filter, select a match and open round 2 in the player', async () => {
  const app = await launchApp({ mock: true, screen: 'library' });
  const { page } = app;
  try {
    await waitForFeature(page, 'library');
    const rows = page.getByTestId('match-row');
    await expect(rows).toHaveCount(3);
    await expect(page.getByTestId('date-header')).toHaveCount(3);
    await expect(page.getByTestId('match-detail')).toBeVisible();
    await expect(rows.first()).toHaveAttribute('data-selected', 'true');
    await page.waitForTimeout(300);
    await shot(page, SLUG, 'overview');

    // keyboard: ↓ selects the next match, Home goes back to the top
    await rows.first().focus();
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toHaveAttribute('data-selected', 'true');
    await page.keyboard.press('Home');
    await expect(rows.first()).toHaveAttribute('data-selected', 'true');

    // filter by result, then by map
    await page.getByTestId('filter-result-loss').click();
    await expect(rows).toHaveCount(1);
    await page.getByTestId('filter-result-all').click();
    await expect(rows).toHaveCount(3);
    await page.getByTestId('filter-map').selectOption('clubhouse');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Clubhouse');

    // select it → detail
    await rows.first().click();
    const detail = page.locator('[data-testid="match-detail"][data-ready="true"]');
    await expect(detail).toHaveAttribute('data-match-id', /^Match-2026-01-02/);
    await expect(page.getByTestId('detail-map')).toHaveText('Clubhouse');
    await expect(detail.getByTestId('round-button')).toHaveCount(6);
    await expect(detail.getByTestId('match-scoreboard')).toBeVisible();
    await detail.getByTestId('round-button').nth(1).hover();
    await shot(page, SLUG, 'filtered-detail');

    // open round 2 → player
    await detail.getByTestId('round-button').nth(1).click();
    await waitForFeature(page, 'hud');
    await expect(page.getByTestId('library')).toHaveCount(0);
    await page.waitForTimeout(500);
    await shot(page, SLUG, 'player-round2');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('library: rescan keeps the list and the detail scrolls', async () => {
  const app = await launchApp({ mock: true, screen: 'library' });
  const { page } = app;
  try {
    await waitForFeature(page, 'library');
    await page.getByTestId('rescan-button').click();
    await expect(page.getByTestId('rescan-button')).toBeEnabled();
    await expect(page.getByTestId('match-row')).toHaveCount(3);
    await expect(page.getByTestId('rescan-error')).toHaveCount(0);
    await page.getByTestId('sort').selectOption('map');
    await expect(page.getByTestId('date-header')).toHaveCount(0);
    await page.getByTestId('match-row').nth(1).click();
    await expect(page.getByTestId('detail-map')).toHaveText('Mock House');
    await page.getByTestId('match-scoreboard').scrollIntoViewIfNeeded();
    await shot(page, SLUG, 'scoreboard');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
