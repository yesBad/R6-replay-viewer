/**
 * Unit 25 (cameras): fpv, follow3p, free (keyboard flight), device (drone POV), DBNO and dead views on
 * the mock round. Screenshots → e2e/artifacts/25-cameras/*.png.
 */
import { expect, type Page, test } from '@playwright/test';
import {
  canvasNonBlank,
  engineStats,
  expectNoConsoleErrors,
  launchApp,
  press,
  shot,
  waitForFeature,
} from './helpers';

const SLUG = '25-cameras';

interface CameraHook {
  mode: string;
  followed: number;
  blending: boolean;
  freeSpeed: number;
  fov: number;
  view: {
    playerIndex: number;
    mode: string;
    eye: [number, number, number];
    q: [number, number, number, number];
    fovDeg: number;
    stance: number;
    zoom: number;
    viewing?: string;
    device?: string;
    deadFor?: number;
  } | null;
}

const camera = (page: Page) => page.evaluate(() => window.__r6test?.call('camera') as CameraHook);

/**
 * Seek through the playback store. A click on the timeline is no exact seek since unit 100: within a few pixels
 * of an event marker it jumps 2 s before the event (96 s is next to the 95 s DBNO marker).
 */
async function seek(page: Page, t: number) {
  await expect(page.getByTestId('scrubber')).toBeVisible();
  await page.evaluate((tt) => {
    const c = window.__r6test?.call('playbackControl') as { seek(t: number): void } | undefined;
    if (!c) throw new Error('playbackControl test hook missing');
    c.seek(tt);
  }, t);
}

const forward = (q: [number, number, number, number]): [number, number, number] => {
  const [x, y, z, w] = q;
  // q · (0, 1, 0)
  return [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)];
};

test('cameras: fpv, follow3p, free, device, DBNO and dead', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 60,
    view: 'fpv',
  });
  const { page } = app;
  try {
    for (const f of ['engine', 'map', 'camera', 'characters', 'hud']) await waitForFeature(page, f);
    // the loading screen covers the player until the scene gate lets the round through (units 93 and 94)
    await expect(page.getByTestId('player-screen')).toHaveAttribute('data-ready', 'true', {
      timeout: 120_000,
    });
    await page.waitForTimeout(800);

    // ── fpv: player 0 at t=60, standing eye height, base FOV ──
    let c = await camera(page);
    expect(c.mode).toBe('fpv');
    expect(c.view?.mode).toBe('pawn');
    expect(c.view?.playerIndex).toBe(0);
    expect(c.view?.eye[2] ?? 0).toBeCloseTo(1.64, 1);
    expect(c.fov).toBeGreaterThan(30);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'fpv');

    // ── follow3p: behind the player, looking the same way ──
    await page.getByTestId('mode-follow3p').click();
    await page.waitForTimeout(800);
    c = await camera(page);
    expect(c.mode).toBe('follow3p');
    expect(c.blending).toBe(false);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'follow3p');

    // ── free: flies with W (forward) and X (up) ──
    await page.getByTestId('mode-free').click();
    await page.waitForTimeout(600);
    const before = (await engineStats(page)) as { camera: { position: number[] } } | undefined;
    await page.keyboard.down('KeyW');
    await page.waitForTimeout(900);
    await page.keyboard.up('KeyW');
    await page.keyboard.down('KeyX');
    await page.waitForTimeout(500);
    await page.keyboard.up('KeyX');
    await page.waitForTimeout(400);
    const after = (await engineStats(page)) as { camera: { position: number[] } } | undefined;
    const p0 = before?.camera.position ?? [0, 0, 0];
    const p1 = after?.camera.position ?? [0, 0, 0];
    const moved = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
    expect(moved).toBeGreaterThan(3);
    expect(p1[1] - p0[1]).toBeGreaterThan(1); // three Y = replay Z (up)
    c = await camera(page);
    expect(c.mode).toBe('free');
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'free');

    // ── unit 147: Ctrl flies down, Alt is the 0.25× slow mode, and no application menu takes Alt ──
    const camPos = async () =>
      ((await engineStats(page)) as { camera: { position: number[] } } | undefined)?.camera.position ?? [
        0, 0, 0,
      ];
    /** Hold `keys` (in order) for `ms`, release (reverse order), settle; the camera displacement. */
    const hold = async (keys: string[], ms: number) => {
      const a = await camPos();
      for (const k of keys) await page.keyboard.down(k);
      await page.waitForTimeout(ms);
      for (const k of [...keys].reverse()) await page.keyboard.up(k);
      await page.waitForTimeout(400);
      const b = await camPos();
      return [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    };
    const menu = () =>
      app.app.evaluate(({ BrowserWindow, Menu }) => {
        const w = BrowserWindow.getAllWindows()[0];
        return { app: Menu.getApplicationMenu() !== null, bar: w?.isMenuBarVisible() ?? false };
      });
    expect(await menu()).toEqual({ app: false, bar: false });
    const down = await hold(['Control'], 600);
    console.log(`[25] Ctrl 0.6 s: dy ${down[1].toFixed(2)} m`);
    expect(down[1]).toBeLessThan(-1); // three Y = replay Z (up)
    const normal = Math.hypot(...(await hold(['KeyW'], 700)));
    const slow = Math.hypot(...(await hold(['Alt', 'KeyW'], 700)));
    console.log(
      `[25] W 0.7 s: ${normal.toFixed(2)} m; Alt+W: ${slow.toFixed(2)} m (×${(slow / normal).toFixed(2)})`,
    );
    expect(normal).toBeGreaterThan(1.5);
    expect(slow).toBeGreaterThan(0.05);
    expect(slow / normal).toBeLessThan(0.45);
    // Alt alone (press and release) must not show a menu bar or move focus away from the view
    const h0 = await page.evaluate(() => window.innerHeight);
    await page.keyboard.press('Alt');
    await page.waitForTimeout(300);
    expect(await menu()).toEqual({ app: false, bar: false });
    expect(await page.evaluate(() => window.innerHeight)).toBe(h0);
    expect((await camera(page)).mode).toBe('free');
    // nothing sticks: with every key up the camera stays put
    const idle = Math.hypot(...(await hold([], 500)));
    expect(idle).toBeLessThan(0.05);

    // ── device: player 0 flies drone 0xf00c3000 during prep (5–40 s) ──
    await page.getByTestId('mode-device').click();
    await seek(page, 20);
    await page.waitForTimeout(800);
    c = await camera(page);
    expect(c.mode).toBe('device');
    expect(c.view?.mode).toBe('device');
    expect(c.view?.device).toBe('drone');
    expect(c.view?.eye[2] ?? 9).toBeLessThan(0.4);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'device');

    // fpv shows what the player saw: the same drone feed
    await page.getByTestId('mode-fpv').click();
    await page.waitForTimeout(800);
    c = await camera(page);
    expect(c.view?.mode).toBe('device');
    await shot(page, SLUG, 'fpv-drone');

    // ── DBNO: player 2 is down 95–101 ──
    await seek(page, 96);
    await press(page, 'Digit3');
    await page.waitForTimeout(900);
    c = await camera(page);
    expect(c.followed).toBe(2);
    expect(c.view?.mode).toBe('dbno');
    expect(c.view?.eye[2] ?? 9).toBeLessThan(0.6);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'dbno');

    // ── dead: player 1 killed at 70 by player 5 → death cam facing the killer ──
    await seek(page, 72);
    await press(page, 'Digit2');
    await page.waitForTimeout(900);
    c = await camera(page);
    expect(c.followed).toBe(1);
    expect(c.view?.mode).toBe('dead');
    expect(c.view?.eye[2] ?? 9).toBeLessThan(0.6);
    // killer (player 5) stands at ≈(−10, 2) while the victim fell at ≈(−12, 4): look towards +X −Y
    const f = forward(c.view?.q ?? [0, 0, 0, 1]);
    expect(f[0]).toBeGreaterThan(0.3);
    expect(f[1]).toBeLessThan(-0.3);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'dead');

    // ADS: player 0 aims (zoom 0.9) just before the kill at 82
    await press(page, 'Digit1');
    await seek(page, 81.6);
    await page.waitForTimeout(800);
    c = await camera(page);
    expect(c.view?.zoom ?? 1).toBeLessThan(0.95);
    await shot(page, SLUG, 'fpv-ads');

    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
