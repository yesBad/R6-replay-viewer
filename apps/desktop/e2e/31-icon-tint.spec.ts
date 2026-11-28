/**
 * Tintable extracted icons (R6_REAL=1): the ui extraction job runs into a fresh userData, then the
 * library round strip and the in-round scoreboard history draw the game's round-outcome art as a
 * `currentColor` CSS mask. Won and lost rounds share the art and differ only by tint (winner colour);
 * each icon must show the art's shape, not a solid square (which would mean the mask failed to load).
 *
 *   R6_REAL=1 bun run --cwd apps/desktop e2e 31-icon-tint
 */
import fs from 'node:fs';
import { expect, type Locator, type Page, test } from '@playwright/test';
import type { AssetManifest, AssetStatus } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '31-icon-tint';

function invoke<T>(page: Page, channel: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([c, a]) =>
      (window.r6 as unknown as { invoke(c: string, ...a: unknown[]): Promise<unknown> }).invoke(
        c as string,
        ...(a as unknown[]),
      ),
    [channel, args] as const,
  ) as Promise<T>;
}

interface Painted {
  /** Computed background colour (the tint). */
  color: string;
  maskImage: string;
  /** Share of pixels (0..1) that differ clearly from the corner (background) pixel. */
  inked: number;
}

/** Computed tint and mask of an icon, plus how much of its box the art actually covers on screen. */
async function painted(page: Page, icon: Locator): Promise<Painted> {
  const css = await icon.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      color: s.backgroundColor,
      maskImage: s.maskImage || s.getPropertyValue('-webkit-mask-image'),
    };
  });
  const png = (await icon.screenshot()).toString('base64');
  const inked = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const cv = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = cv.getContext('2d') as OffscreenCanvasRenderingContext2D;
    ctx.drawImage(bmp, 0, 0);
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
    const [r0, g0, b0] = [d[0], d[1], d[2]];
    let n = 0;
    for (let i = 0; i < d.length; i += 4)
      if (Math.abs(d[i] - r0) + Math.abs(d[i + 1] - g0) + Math.abs(d[i + 2] - b0) > 60) n++;
    return n / (d.length / 4);
  }, png);
  return { ...css, inked };
}

test.describe('tinted round-outcome icons (real data)', () => {
  test.setTimeout(900_000);
  test.skip(process.env.R6_REAL !== '1', 'set R6_REAL=1');

  test('round strip and scoreboard tint the shared win/loss art', async () => {
    const env = testEnv();
    test.skip(!env.hasGame || !env.hasReplays || !env.hasOodle, 'needs the game, replays and Oodle');
    const app = await launchApp({
      mock: false,
      screen: 'library',
      env: env.forgeIndex && fs.existsSync(env.forgeIndex) ? { R6_FORGE_INDEX: env.forgeIndex } : {},
      timeoutMs: 180_000,
    });
    try {
      const { page } = app;
      await waitForFeature(page, 'library', 180_000);

      // ui extraction (icons) through the job runner
      const st = await invoke<AssetStatus>(page, 'assets:getStatus');
      if (st.ui.state !== 'done' && st.ui.state !== 'running' && st.ui.state !== 'queued')
        await invoke(page, 'assets:startJob', { kind: 'ui' });
      await expect
        .poll(async () => (await invoke<AssetStatus>(page, 'assets:getStatus')).ui.state, {
          timeout: 600_000,
          intervals: [2000],
        })
        .toBe('done');
      const manifest = await invoke<AssetManifest | null>(page, 'assets:getManifest');
      expect(manifest?.icons['roundWin.elimination']?.url).toMatch(/^r6asset:/);

      // a match with both won and lost rounds
      const rows = page.getByTestId('match-row');
      await expect(rows.first()).toBeVisible({ timeout: 120_000 });
      const detail = page.locator('[data-testid="match-detail"][data-ready="true"]');
      let found = false;
      for (let i = 0; i < Math.min(await rows.count(), 8) && !found; i++) {
        const matchId = (await rows.nth(i).getAttribute('data-match-id')) as string;
        await rows.nth(i).click();
        // wait for this match's detail (not the previous one still on screen)
        await expect(detail).toHaveAttribute('data-match-id', matchId, { timeout: 60_000 });
        const strip = detail.getByTestId('round-strip');
        await expect(strip.getByTestId('round-button').first()).toBeVisible({ timeout: 60_000 });
        found =
          (await strip.locator('[data-won="true"] [data-icon^="roundWin"]').count()) > 0 &&
          (await strip.locator('[data-won="false"] [data-icon^="roundLoss"]').count()) > 0;
      }
      expect(found, 'a match with won and lost rounds').toBe(true);
      const strip = detail.getByTestId('round-strip');
      await strip.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await page.waitForTimeout(400);
      await shot(page, SLUG, 'round-strip');

      const winTile = strip.locator('[data-testid="round-button"][data-won="true"]').filter({
        has: page.locator('[data-icon^="roundWin"]'),
      });
      const lossTile = strip.locator('[data-testid="round-button"][data-won="false"]').filter({
        has: page.locator('[data-icon^="roundLoss"]'),
      });
      const win = await painted(page, winTile.first().locator('[data-icon^="roundWin"]'));
      const loss = await painted(page, lossTile.first().locator('[data-icon^="roundLoss"]'));
      const barColor = (tile: Locator) =>
        tile.evaluate(
          (el) => getComputedStyle(el.querySelector('[data-testid="round-reason"]') as Element).color,
        );
      console.log(`[icon-tint] win ${JSON.stringify(win)} loss ${JSON.stringify(loss)}`);
      for (const p of [win, loss]) {
        expect(p.maskImage).toMatch(/url\("?r6asset:/);
        // art, not a filled box: some but not all of the icon box is inked
        expect(p.inked).toBeGreaterThan(0.05);
        expect(p.inked).toBeLessThan(0.85);
      }
      expect(win.color).toBe(await barColor(winTile.first()));
      expect(loss.color).toBe(await barColor(lossTile.first()));
      expect(win.color).not.toBe(loss.color);
      await expect(page.locator('img[data-icon^="round"]')).toHaveCount(0);

      // open a later round → in-round scoreboard history pips use the same art, white on the winner
      const tiles = strip.getByTestId('round-button');
      await tiles.nth(Math.min(3, (await tiles.count()) - 1)).click();
      await waitForFeature(page, 'hud', 300_000);
      await page.keyboard.down('Tab');
      await expect(page.getByTestId('scoreboard')).toBeVisible();
      const pipIcon = page.locator('[data-testid="history-pip"] [data-icon^="roundWin"]');
      await expect(pipIcon.first()).toBeVisible({ timeout: 60_000 });
      const pip = await painted(page, pipIcon.first());
      console.log(`[icon-tint] pip ${JSON.stringify(pip)}`);
      expect(pip.color).toBe('rgb(255, 255, 255)');
      expect(pip.inked).toBeGreaterThan(0.05);
      expect(pip.inked).toBeLessThan(0.85);
      await shot(page, SLUG, 'scoreboard');
      await page.keyboard.up('Tab');

      expectNoConsoleErrors(app);
    } finally {
      await app.close();
    }
  });
});
