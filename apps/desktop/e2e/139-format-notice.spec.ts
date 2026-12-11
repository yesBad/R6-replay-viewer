/**
 * Unit 139 (format notice): the mock library with one legacy (Y9S3) and one unverified (Y11S2) match. The
 * library rows carry the season and a format badge, the match detail says what will be missing, and the
 * player shows a non-blocking notice for a round without position tracks while the kill feed and timeline keep
 * working.
 *
 * The mock main process lists only full matches: this spec wraps its `library:list` / `library:getMatch` /
 * `library:getRound` handlers (Electron's `ipcMain._invokeHandlers`) to add the format fields, and to strip the
 * legacy match's rounds to what the legacy parser returns (no tracks, weapons, devices, health).
 */
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '139-format-notice';
const LEGACY = 'Match-2026-01-03_21-10-00-0000'; // villa, newest: first row
const UNVERIFIED = 'Match-2026-01-02_18-30-00-0000'; // clubhouse

const pb = (page: Page) =>
  page.evaluate(
    () => window.__r6test?.call('playback') as { time: number; playing: boolean; hudVisible: boolean },
  );

test('legacy and unverified matches: badges, detail notice and the player notice', async () => {
  const app = await launchApp({ mock: true, screen: 'library' });
  const { page } = app;
  try {
    await waitForFeature(page, 'library');
    await app.app.evaluate(
      ({ ipcMain }, ids) => {
        type Fn = (e: unknown, ...a: unknown[]) => unknown;
        const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Fn> })._invokeHandlers;
        const fields: Record<string, Record<string, string>> = {
          [ids.legacy]: {
            season: 'Y9S3',
            version: 'Y9S3_E2E',
            format: 'legacy',
            formatReason:
              'Y9S3_E2E (build 1) predates the Y11S3 layout; read by the legacy parser (header, players, kill feed, outcome)',
          },
          [ids.unverified]: {
            season: 'Y11S2',
            format: 'full',
            formatReason: 'build 2 was not verified; decoded with the Y11S3 profile',
          },
        };
        const wrap = (channel: string, f: (out: unknown, args: unknown[]) => unknown) => {
          const orig = handlers.get(channel);
          if (!orig) throw new Error(`no handler for ${channel}`);
          ipcMain.removeHandler(channel);
          ipcMain.handle(channel, async (e, ...args) => f(await orig(e, ...args), args));
        };
        type M = { matchId: string };
        wrap('library:list', (list) => (list as M[]).map((m) => ({ ...m, ...fields[m.matchId] })));
        wrap('library:getMatch', (m) => (m ? { ...(m as M), ...fields[(m as M).matchId] } : m));
        wrap('library:getRound', (r) => {
          const round = r as M & { diagnostics: Record<string, unknown>; header: Record<string, unknown> };
          if (round.matchId !== ids.legacy) return round;
          const f = fields[ids.legacy];
          return {
            ...round,
            header: { ...round.header, version: f.version },
            tracks: [],
            weapons: [],
            devices: [],
            health: [],
            diagnostics: { ...round.diagnostics, format: 'legacy', formatReason: f.formatReason },
          };
        });
      },
      { legacy: LEGACY, unverified: UNVERIFIED },
    );
    await page.reload();
    await page.waitForFunction(() => !!window.__r6test);
    await waitForFeature(page, 'library');

    // library rows: season chips on every row, a format badge on the legacy and unverified matches only
    const rows = page.getByTestId('match-row');
    await expect(rows).toHaveCount(3);
    const legacyRow = page.locator(`[data-testid="match-row"][data-match-id="${LEGACY}"]`);
    const unverifiedRow = page.locator(`[data-testid="match-row"][data-match-id="${UNVERIFIED}"]`);
    await expect(legacyRow.getByTestId('badge-season')).toHaveText('Y9S3');
    await expect(legacyRow.getByTestId('badge-format-legacy')).toHaveText('Partial');
    await expect(unverifiedRow.getByTestId('badge-season')).toHaveText('Y11S2');
    await expect(unverifiedRow.getByTestId('badge-format-unverified')).toHaveText('Unverified');
    await expect(rows.nth(2).getByTestId('badge-season')).toHaveText('Y11S3');
    await expect(rows.nth(2).locator('[data-testid^="badge-format-"]')).toHaveCount(0);

    // legacy match detail
    await legacyRow.click();
    const detail = page.locator('[data-testid="match-detail"][data-ready="true"]');
    await expect(detail).toHaveAttribute('data-match-id', LEGACY);
    await expect(detail.getByTestId('fact-season')).toHaveText('Y9S3');
    const notice = detail.getByTestId('format-notice');
    await expect(notice).toHaveAttribute('data-level', 'legacy');
    await expect(notice).toContainText('player positions, weapons, devices, health, destruction');
    await page.waitForTimeout(300);
    await shot(page, SLUG, '01-legacy-detail');

    // unverified match detail
    await unverifiedRow.click();
    await expect(detail).toHaveAttribute('data-match-id', UNVERIFIED);
    await expect(detail.getByTestId('format-notice')).toHaveAttribute('data-level', 'unverified');
    await page.waitForTimeout(300);
    await shot(page, SLUG, '02-unverified-detail');

    // legacy round in the player: the notice, the kill feed and the timeline
    await legacyRow.click();
    await expect(detail).toHaveAttribute('data-match-id', LEGACY);
    await detail.getByTestId('round-button').first().click();
    await waitForFeature(page, 'playback');
    await expect(page.getByTestId('player-screen')).toHaveAttribute('data-ready', 'true', {
      timeout: 120_000,
    });
    const roundNotice = page.getByTestId('round-notice');
    await expect(roundNotice).toBeVisible();
    await expect(roundNotice).toHaveAttribute('data-level', 'legacy');
    await expect(roundNotice).toContainText(
      'kill feed, timeline markers, scoreboard and round clock still work',
    );
    await expect(page.getByTestId('controlbar')).toBeVisible();
    // the timeline still seeks and the kill feed still fills (mock kills at 70 s and 82 s)
    await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as { seek(t: number): void; pause(): void };
      c.pause();
      c.seek(84);
    });
    await expect.poll(async () => (await pb(page)).time).toBeGreaterThan(83);
    await expect(page.getByTestId('killfeed-row').first()).toBeVisible();
    await page.waitForTimeout(500);
    await shot(page, SLUG, '03-legacy-player');
    // non-blocking: the play hotkey still works with the notice up
    await page.keyboard.press('Space');
    await expect.poll(async () => (await pb(page)).playing).toBe(true);
    await page.keyboard.press('Space');
    // H hides it with the HUD; Hide dismisses it for the round
    await page.keyboard.press('KeyH');
    await expect(roundNotice).toHaveCount(0);
    await page.keyboard.press('KeyH');
    await expect(roundNotice).toBeVisible();
    await page.getByTestId('round-notice-hide').click();
    await expect(roundNotice).toHaveCount(0);

    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
