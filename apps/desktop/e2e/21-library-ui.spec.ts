/**
 * Unit 21 (library UI): mock library → filter → select a match → keyboard nav → open round 2 → player HUD.
 * Real (R6_REAL=1): every replay world id's map art resolves across all of that map's world ids.
 */
import { expect, test } from '@playwright/test';
import { mapByKey, mapByWorldId } from '@r6/game-data';
import type { AssetManifest, MatchSummary } from '@r6/shared';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '21-library-ui';
const REAL = process.env.R6_REAL === '1';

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

test.describe('real data', () => {
  test.skip(!REAL, 'set R6_REAL=1');

  test("real: library map art resolves across all of a map's world ids", async () => {
    test.setTimeout(600_000);
    const app = await launchApp({ mock: false, screen: 'library', timeoutMs: 120_000 });
    const { page } = app;
    try {
      await waitForFeature(page, 'library', 120_000);
      const list = (await page.evaluate(() => window.r6?.invoke('library:list'))) as MatchSummary[];
      // builds the UI assets on a fresh cache (read-only on the game install)
      const manifest = (await page.evaluate(() =>
        window.r6?.invoke('assets:getManifest'),
      )) as AssetManifest | null;
      test.skip(!manifest, 'UI assets unavailable');
      const art = manifest?.mapArt ?? {};

      // one representative match per replay world id
      const byWorld = new Map<string, MatchSummary>();
      for (const m of list) if (!byWorld.has(m.worldId)) byWorld.set(m.worldId, m);
      const rows = page.getByTestId('match-row');
      const report: string[] = [];
      let alternates = 0;
      for (const [worldId, m] of byWorld) {
        const ids = [
          worldId,
          ...(mapByWorldId(worldId)?.worldIds ?? []),
          ...(mapByKey(m.mapKey)?.worldIds ?? []),
        ];
        const want = ids.find((id) => art[id]);
        await page.getByTestId('filter-map').selectOption(m.mapKey || m.worldId);
        await expect(rows.first()).toBeVisible();
        const row = page.locator(`[data-testid="match-row"][data-match-id="${m.matchId}"]`);
        if (!(await row.count())) {
          report.push(`${m.mapName} ${worldId}: row not rendered, skipped`);
          continue;
        }
        const el = row.getByTestId('map-art');
        await expect(el).toHaveAttribute('data-art', want ? 'image' : 'glyph', { timeout: 30_000 });
        if (want) await expect(el).toHaveAttribute('data-art-world', want);
        if (want && want !== worldId && ++alternates === 1) {
          await row.click();
          await page.waitForTimeout(500);
          await shot(page, SLUG, 'real-alternate-art');
        }
        const how = want ? (want === worldId ? 'art' : `art via ${want}`) : 'glyph';
        report.push(`${m.mapName} ${worldId}: ${how}`);
      }
      console.log(
        `[21] real map art (${list.length} matches, ${alternates} via alternate id):\n  ${report.join('\n  ')}`,
      );
      await page.getByTestId('filter-map').selectOption('');
      await page.waitForTimeout(500);
      await shot(page, SLUG, 'real-library');
      expectNoConsoleErrors(app);
    } finally {
      await app.close();
    }
  });
});
