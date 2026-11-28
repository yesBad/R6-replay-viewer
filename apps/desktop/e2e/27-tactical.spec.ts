/**
 * Unit 27 (tactical): overhead on both mock floors (auto 1F, `]` → 2F), zoomed, back to auto, then fpv
 * with the render-target minimap.
 */
import { expect, type Page, test } from '@playwright/test';
import {
  ARTIFACTS,
  canvasNonBlank,
  engineStats,
  expectNoConsoleErrors,
  launchApp,
  press,
  shot,
  waitForFeature,
} from './helpers';

interface TacticalStats {
  active: boolean;
  floor?: string;
  selection: string;
  clipZ: number | null;
  halfHeight: number;
  centre: [number, number];
  follow: boolean;
  capTwins: number;
  minimapFrames: number;
  markers?: {
    players: { index: number; visible: boolean; dim: number }[];
    deaths: unknown[];
    devices: number;
    defuser: boolean;
  };
}

async function tactical(page: Page): Promise<TacticalStats> {
  return (await page.evaluate(() => window.__r6test?.call('tactical'))) as TacticalStats;
}

test('tactical overhead floors, zoom and fpv minimap', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 60,
    view: 'overhead',
  });
  const { page } = app;
  try {
    for (const f of ['engine', 'map', 'tactical']) await waitForFeature(page, f);
    const overlay = page.getByTestId('tactical-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay).toHaveAttribute('data-floor', '1F');
    await expect(page.getByTestId('tactical-floor-1F')).toHaveAttribute('data-active', 'true');
    await page.waitForTimeout(600);
    let st = await tactical(page);
    expect(st.active).toBe(true);
    // one twin per opaque map drawable (unit 24's batching merges the mock map into ~9 meshes)
    expect(st.capTwins).toBeGreaterThan(5);
    // section cut 1.6 m above the 1F walking surface (z 0, estimated from player tracks)
    expect(st.clipZ).toBeCloseTo(1.6, 2);
    // followed player 0 is on 1F at (-5, 0); 2F defenders are dimmed
    expect(Math.hypot(st.centre[0] + 5, st.centre[1])).toBeLessThan(0.5);
    const dims = st.markers?.players ?? [];
    expect(dims.find((p) => p.index === 0)?.dim).toBe(1);
    expect(dims.find((p) => p.index === 8)?.dim).toBeLessThan(1);
    expect((await engineStats(page))?.cameraMode).toBe('overhead');
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, '27-tactical', 'overhead-1F');

    await press(page, 'BracketRight');
    await expect(overlay).toHaveAttribute('data-floor', '2F');
    await expect(overlay).toHaveAttribute('data-selection', '2F');
    await page.waitForTimeout(400);
    st = await tactical(page);
    expect(st.clipZ).toBeCloseTo(5.0, 2);
    expect(st.markers?.players.find((p) => p.index === 8)?.dim).toBe(1);
    expect(st.markers?.players.find((p) => p.index === 0)?.dim).toBeLessThan(1);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, '27-tactical', 'overhead-2F');

    const before = st.halfHeight;
    for (let i = 0; i < 3; i++) await press(page, 'PageUp');
    await page.waitForTimeout(900);
    st = await tactical(page);
    expect(st.halfHeight).toBeLessThan(before * 0.6);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, '27-tactical', 'overhead-2F-zoomed');

    // drag pans away from the player, double-click recentres
    const box = await page.getByTestId('engine-canvas').boundingBox();
    if (!box) throw new Error('no canvas');
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 160, cy + 60, { steps: 6 });
    await page.mouse.up();
    st = await tactical(page);
    expect(st.follow).toBe(false);
    await expect(page.getByTestId('tactical-recentre')).toBeVisible();
    await page.getByTestId('tactical-recentre').click();
    await page.waitForTimeout(700);
    st = await tactical(page);
    expect(st.follow).toBe(true);

    await press(page, 'Backslash');
    await expect(overlay).toHaveAttribute('data-selection', 'auto');
    await expect(overlay).toHaveAttribute('data-floor', '1F');

    // back to first person: overlay hides, the HUD minimap renders the 3D map
    await press(page, 'KeyC');
    await expect(overlay).toBeHidden();
    const minimap = page.locator('[data-testid="minimap"][data-ready="true"]');
    await expect(minimap).toBeVisible();
    await expect(minimap).toHaveAttribute('data-mode', 'render');
    await expect(page.getByTestId('minimap-floor')).toHaveText('1F');
    await page.waitForTimeout(500);
    st = await tactical(page);
    expect(st.active).toBe(false);
    expect(st.minimapFrames).toBeGreaterThan(3);
    expect(await canvasNonBlank(page)).toBe(true);
    expect(await canvasNonBlank(page, '[data-testid="minimap-canvas"]')).toBe(true);
    await shot(page, '27-tactical', 'fpv-minimap');
    await page.getByTestId('minimap').screenshot({ path: `${ARTIFACTS}/27-tactical/minimap-crop.png` });

    // post-plant (t ≈ 162 s): followed player on 2F next to the planted defuser, four deaths
    await press(page, 'KeyC');
    await expect(overlay).toBeVisible();
    const scrub = page.getByTestId('scrubber');
    const sb = await scrub.boundingBox();
    if (!sb) throw new Error('no scrubber');
    await scrub.click({ position: { x: (sb.width * 162) / 210, y: sb.height / 2 } });
    await expect(overlay).toHaveAttribute('data-floor', '2F');
    await page.waitForTimeout(700);
    st = await tactical(page);
    expect(st.markers?.defuser).toBe(true);
    expect(st.markers?.deaths.length).toBe(4);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, '27-tactical', 'overhead-postplant');
    await press(page, 'KeyC');
    await expect(page.getByTestId('minimap-floor')).toHaveText('2F');
    await page.waitForTimeout(400);
    await page.getByTestId('minimap').screenshot({ path: `${ARTIFACTS}/27-tactical/minimap-postplant.png` });
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
