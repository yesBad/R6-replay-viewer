/**
 * Unit 39 (characters-look): melee mid-swing on the mock round, third person and first person, and the
 * victim's flinch. The mock round has no melee events yet (unit 35 adds them to `createMockRound`), so
 * the test adds local ones through the `characters.mockMelee` hook (mock rounds only): player 0 (followed)
 * hits the nearest living opponent at t = 75 s, player 2 swings at nothing at 75.3 s.
 *
 * Seek 75.06 s: 60 ms after the impact the strike is at full reach and the victim's flinch peaks. Swings
 * are pure functions of (t − event.t), so the paused frame is exact.
 */
import { expect, type Page, test } from '@playwright/test';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

interface Stats {
  players: number;
  tiers: number[];
  visible: number;
  viewmodel: { visible: boolean; weapon: string; melee: number };
  melees: number;
  flinches: number;
}

const SLUG = '39-characters-look';

const stats = async (page: Page) => (await page.evaluate(() => window.__r6test?.call('characters'))) as Stats;

async function ready(page: Page) {
  for (const f of ['engine', 'map', 'camera', 'characters']) await waitForFeature(page, f);
  await page.waitForTimeout(700);
}

test('melee mid-swing in third person and first person, victim flinch', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 75.06,
    view: 'follow3p',
  });
  try {
    await ready(app.page);
    const events = (await app.page.evaluate(() => window.__r6test?.call('characters.mockMelee'))) as {
      t: number;
      player: number;
      victim?: number;
    }[];
    expect(events.length).toBeGreaterThan(0);
    const victim = events[0].victim;
    expect(victim).toBeDefined();
    await app.page.waitForTimeout(400);

    // third person: the followed attacker mid-swing (and the victim, when drawn, flinching)
    expect(await canvasNonBlank(app.page)).toBe(true);
    const s = await stats(app.page);
    expect(s.melees).toBeGreaterThanOrEqual(1);
    expect(s.viewmodel.visible).toBe(false);
    await shot(app.page, SLUG, '3p-melee');

    // first person: the viewmodel thrust
    await app.page.getByTestId('mode-fpv').click();
    await app.page.waitForTimeout(500);
    expect(await canvasNonBlank(app.page)).toBe(true);
    const f = await stats(app.page);
    expect(f.viewmodel.visible).toBe(true);
    expect(f.viewmodel.melee).toBeGreaterThan(0.2);
    expect(f.viewmodel.melee).toBeLessThan(0.5);
    await shot(app.page, SLUG, 'fpv-melee');

    // the victim, seen from behind in third person, snapping away from the hit
    await app.page.getByTestId(`follow-${victim}`).click();
    await app.page.getByTestId('mode-follow3p').click();
    await app.page.waitForTimeout(500);
    const v = await stats(app.page);
    expect(v.flinches).toBeGreaterThanOrEqual(1);
    await shot(app.page, SLUG, '3p-victim-flinch');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
