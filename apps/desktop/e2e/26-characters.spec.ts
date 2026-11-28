/**
 * Unit 26 (characters): third-person posed characters on the mock map, overhead, and the first-person
 * viewmodel with a muzzle flash at a shot time.
 *
 * Mock timeline used: t = 66 s attackers on the move, Valkyrie (5) leaning; player 0 (followed) fires a
 * 6-round burst at 81.60–82.00 s while aiming down sights and kills player 6 at 82 s (kill line, death fall;
 * shot again following the victim once the body has landed).
 */
import { expect, test } from '@playwright/test';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

interface Stats {
  players: number;
  tiers: number[];
  visible: number;
  poses: string[];
  viewmodel: { visible: boolean; flash: number; weapon: string };
  flashes: number;
  aimRays: number;
  killLines: number;
  devices: number;
  nameTags: number;
}

const SLUG = '26-characters';

async function stats(page: import('@playwright/test').Page): Promise<Stats> {
  return (await page.evaluate(() => window.__r6test?.call('characters'))) as Stats;
}

async function ready(page: import('@playwright/test').Page) {
  for (const f of ['engine', 'map', 'camera', 'characters']) await waitForFeature(page, f);
  await page.waitForTimeout(700);
}

test('third-person characters posed on the mock map (follow3p, overhead, fpv hip)', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 66,
    view: 'follow3p',
  });
  try {
    await ready(app.page);
    expect(await canvasNonBlank(app.page)).toBe(true);
    const s = await stats(app.page);
    expect(s.players).toBe(10);
    expect(s.tiers.every((t) => t === 2)).toBe(true);
    expect(s.visible).toBeGreaterThanOrEqual(8);
    expect(s.aimRays).toBeGreaterThan(0);
    expect(s.nameTags).toBeGreaterThan(0);
    expect(s.viewmodel.visible).toBe(false);
    await shot(app.page, SLUG, '3p');

    await app.page.getByTestId('mode-overhead').click();
    await app.page.waitForTimeout(500);
    expect(await canvasNonBlank(app.page)).toBe(true);
    await shot(app.page, SLUG, 'overhead');

    await app.page.getByTestId('mode-fpv').click();
    await app.page.waitForTimeout(500);
    expect(await canvasNonBlank(app.page)).toBe(true);
    const f = await stats(app.page);
    expect(f.viewmodel.visible).toBe(true);
    // the followed player's own body is hidden in first person
    expect(f.visible).toBe(s.visible - 1);
    await shot(app.page, SLUG, 'fpv-hip');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('first-person viewmodel fires with a muzzle flash; 3P shot, kill line and death fall', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 81.63,
    view: 'fpv',
  });
  try {
    await ready(app.page);
    expect(await canvasNonBlank(app.page)).toBe(true);
    const s = await stats(app.page);
    expect(s.viewmodel.visible).toBe(true);
    expect(s.viewmodel.weapon).toBe('rifle');
    expect(s.viewmodel.flash).toBeGreaterThan(0);
    await shot(app.page, SLUG, 'fpv-shot');

    await app.page.getByTestId('mode-follow3p').click();
    await app.page.waitForTimeout(500);
    const t = await stats(app.page);
    expect(t.viewmodel.visible).toBe(false);
    expect(t.flashes).toBeGreaterThan(0);
    await shot(app.page, SLUG, '3p-shot');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
  const app2 = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 83.1,
    view: 'follow3p',
  });
  try {
    await ready(app2.page);
    const s = await stats(app2.page);
    expect(s.killLines).toBeGreaterThan(0);
    expect(s.poses[6]).toBe('dead');
    await shot(app2.page, SLUG, '3p-kill');
    // follow the victim: the body lies where it fell (bodies persist after death)
    await app2.page.getByTestId('follow-6').click(); // MockGolf (the HUD also titles slots by name)
    await app2.page.waitForTimeout(500);
    expect(await canvasNonBlank(app2.page)).toBe(true);
    await shot(app2.page, SLUG, '3p-victim');
    expectNoConsoleErrors(app2);
  } finally {
    await app2.close();
  }
});
