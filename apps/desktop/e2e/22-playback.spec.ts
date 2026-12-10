/**
 * Unit 22 (playback, controls & timeline): game hotkeys change playback state, control bar reflects it,
 * scrubber tooltips / seeking work and the round switcher (U) opens another round of the match.
 */
import { expect, type Page, test } from '@playwright/test';
import { engineStats, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '22-playback';

interface PlaybackTestState {
  time: number;
  playing: boolean;
  speed: number;
  followed: number;
  cameraMode: string;
  floor: string;
  zoom: number;
  hudVisible: boolean;
  controlsVisible: boolean;
  scoreboardOpen: boolean;
  roundMenuOpen: boolean;
  matchId?: string;
  roundIndex?: number;
  duration?: number;
}

const pb = (page: Page) => page.evaluate(() => window.__r6test?.call('playback') as PlaybackTestState);

test('hotkeys, control bar, scrubber and round switcher', async () => {
  const app = await launchApp({ mock: true, screen: 'player', round: 'mock:1', seek: 60, paused: true });
  const { page } = app;
  try {
    await waitForFeature(page, 'playback');
    await waitForFeature(page, 'hud');
    // the loading screen covers the player until the scene gate lets the round through (units 93 and 94)
    await expect(page.getByTestId('player-screen')).toHaveAttribute('data-ready', 'true', {
      timeout: 120_000,
    });
    await expect(page.getByTestId('controlbar')).toBeVisible();
    let s = await pb(page);
    expect(s.time).toBeCloseTo(60, 1);
    expect(s.playing).toBe(false);
    expect(s.followed).toBe(0); // recording player
    await page.waitForTimeout(500);
    await shot(page, SLUG, '01-paused-60s');

    // Space: play → time advances; Space again: pause
    await page.keyboard.press('Space');
    await page.waitForTimeout(1500);
    s = await pb(page);
    expect(s.playing).toBe(true);
    expect(s.time).toBeGreaterThan(61);
    await expect(page.getByTestId('play-toggle')).toHaveAttribute('data-playing', 'true');
    await page.keyboard.press('Space');
    s = await pb(page);
    expect(s.playing).toBe(false);
    const paused = s.time;

    // K: speed cycles 1 → 1.5 → 2
    await page.keyboard.press('KeyK');
    expect((await pb(page)).speed).toBe(1.5);
    await page.keyboard.press('KeyK');
    expect((await pb(page)).speed).toBe(2);
    await expect(page.getByTestId('speed')).toHaveText('2×');

    // L: rewind 5 s
    await page.keyboard.press('KeyL');
    expect((await pb(page)).time).toBeCloseTo(paused - 5, 1);

    // E / Q / digits: follow
    await page.keyboard.press('KeyE');
    expect((await pb(page)).followed).toBe(1);
    await page.keyboard.press('KeyQ');
    expect((await pb(page)).followed).toBe(0);
    await page.keyboard.press('Digit7');
    expect((await pb(page)).followed).toBe(6);
    await page.keyboard.press('Digit0');
    expect((await pb(page)).followed).toBe(9);
    await expect(page.getByTestId('follow-9')).toHaveAttribute('data-followed', 'true');
    await shot(page, SLUG, '02-follow-slot-0');

    // C: overhead ↔ previous mode
    await page.keyboard.press('KeyC');
    expect((await pb(page)).cameraMode).toBe('overhead');
    await page.waitForTimeout(400);
    expect((await engineStats(page))?.cameraMode).toBe('overhead');
    await shot(page, SLUG, '03-overhead');
    await page.keyboard.press('KeyC');
    expect((await pb(page)).cameraMode).toBe('fpv');

    // H: HUD hidden / shown
    await page.keyboard.press('KeyH');
    expect((await pb(page)).hudVisible).toBe(false);
    await expect(page.getByTestId('hud-topbar')).toHaveCount(0);
    await page.waitForTimeout(300); // let button transitions settle
    await shot(page, SLUG, '04-hud-hidden');
    await page.keyboard.press('KeyH');
    await expect(page.getByTestId('hud-topbar')).toBeVisible();

    // Tab (hold): scoreboard
    await page.keyboard.down('Tab');
    await expect(page.getByTestId('scoreboard')).toBeVisible();
    await shot(page, SLUG, '05-scoreboard');
    await page.keyboard.up('Tab');
    await expect(page.getByTestId('scoreboard')).toHaveCount(0);

    // scrubber: hover tooltip on the t=70 kill marker, click to seek
    const box = await page.getByTestId('scrubber').boundingBox();
    if (!box) throw new Error('scrubber not laid out');
    const dur = s.duration ?? 210;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + (box.width * 70) / dur, y);
    await expect(page.getByTestId('scrubber-tooltip')).toContainText(/kill/i);
    await shot(page, SLUG, '06-marker-tooltip');
    await page.mouse.click(box.x + box.width * 0.5, y);
    expect((await pb(page)).time).toBeCloseTo(dur / 2, 0);
    await page.mouse.move(box.x + box.width * 0.5, box.y - 200);

    // U: round switcher → open round 2 of the match
    await page.keyboard.press('KeyU');
    await expect(page.getByTestId('round-menu')).toBeVisible();
    const options = page.getByTestId('round-option');
    expect(await options.count()).toBeGreaterThanOrEqual(5);
    await expect(page.locator('[data-testid="round-option"][data-current="true"]')).toHaveCount(1);
    await shot(page, SLUG, '07-round-menu');
    const before = await pb(page);
    await page.locator('[data-testid="round-option"][data-round-index="1"]').click();
    await page.waitForFunction(
      () => (window.__r6test?.call('playback') as { roundIndex?: number } | undefined)?.roundIndex === 1,
      undefined,
      { timeout: 30_000 },
    );
    await waitForFeature(page, 'playback');
    s = await pb(page);
    expect(s.matchId).toBe(before.matchId);
    expect(s.roundMenuOpen).toBe(false);
    expect(s.time).toBeLessThan(1);
    expect(s.speed).toBe(2); // kept across the switch
    expect(s.followed).toBe(before.followed); // same player (by playerId)
    await expect(page.getByTestId('round-menu-button')).toContainText(/round 2/i);
    await page.waitForTimeout(500);
    await shot(page, SLUG, '08-round-2');

    // R: control bar hidden
    await page.keyboard.press('KeyR');
    await expect(page.getByTestId('controlbar')).toHaveCount(0);
    await page.keyboard.press('KeyR');
    await expect(page.getByTestId('controlbar')).toBeVisible();

    // layout contract with the HUD: ≤ 104 px tall, no overflow down to the 1100 px minimum window width
    for (const width of [1600, 1100]) {
      await app.app.evaluate(
        ({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]?.setSize(w, 700),
        width,
      );
      await page.waitForTimeout(400);
      const bar = await page.getByTestId('controlbar').boundingBox();
      const last = await page.getByTestId('round-menu-button').boundingBox();
      const vw = await page.evaluate(() => window.innerWidth);
      expect(bar?.height ?? 999).toBeLessThanOrEqual(104);
      expect((last?.x ?? 0) + (last?.width ?? 0)).toBeLessThanOrEqual(vw);
      await shot(page, SLUG, `09-width-${width}`);
    }

    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
