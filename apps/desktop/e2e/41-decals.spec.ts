/**
 * Unit 41 (decals) mock e2e. The mock round has no decal entries (mock data is unit 35's file), so the spec
 * injects replay-shaped misc objects through the `decals` test hook onto surfaces found with map raycasts in
 * the mock building, then checks: the R6_MOCK decal library loads through r6asset:// (main process writes
 * it on ensureMapScene), decals appear at their time and go when seeking back, a decal is the front-most
 * object at its pixel (engine.pick), large decals are conformed, and the GL programs link (no console
 * errors). Screenshots: e2e/artifacts/41-decals/*.png, copies + evidence.json in %TEMP%\r6-e2e\41.
 */
import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

type Vec3 = [number, number, number];
const SLUG = '41-decals';
const OUT = scratchDir('41');
const evidence: Record<string, unknown> = {};

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return (await fn(...args)) as never;
    },
    { name, args },
  ) as Promise<T>;
}

/** Call a method of an object-returning hook (`decals`, `playbackControl`). */
async function call<T = unknown>(page: Page, name: string, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, method, args }) => {
      const o = window.__r6test?.call(name) as Record<string, (...a: unknown[]) => unknown> | undefined;
      if (!o?.[method]) throw new Error(`${name}.${method} missing`);
      return (await o[method](...args)) as never;
    },
    { name, method, args },
  ) as Promise<T>;
}

interface DecalStats {
  library: string;
  mockLibrary: boolean;
  libraryDefs: number;
  model: { decals: number; entries: number } | null;
  visible: number;
  drawn: number;
  drawnConformed: number;
  conformed: number;
  materials: number;
  texturesLoaded: number;
  texturesFailed: number;
  settled: boolean;
  unknownDefs: number;
}

const stats = (page: Page) => call<DecalStats>(page, 'decals', 'stats');

async function settle(page: Page, timeoutMs = 30_000): Promise<DecalStats> {
  const t0 = Date.now();
  let s = await stats(page);
  while (!s.settled && Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(150);
    s = await stats(page);
  }
  await page.waitForTimeout(250); // a rendered frame after the last change
  return stats(page);
}

async function seek(page: Page, t: number): Promise<DecalStats> {
  await call(page, 'playbackControl', 'seek', t);
  await page.waitForTimeout(200);
  return settle(page);
}

async function snap(page: Page, name: string): Promise<string> {
  const file = await shot(page, SLUG, name);
  copyFileSync(file, path.join(OUT, `${name}.png`));
  return file;
}

const DEF = {
  concrete: { k: 2, type: '4D7F5F4A' },
  wood: { k: 2, type: '4D7F5F52' },
  blood: { k: 3, type: 'F51CEB4C' },
  trail: { k: 6, type: '0E39E93E' },
};

function entry(kind: keyof typeof DEF, t: number, pos: Vec3, n: Vec3) {
  return {
    kind: kind === 'blood' || kind === 'trail' ? 'blood' : 'impact',
    t,
    pos,
    entityId: '123456789',
    data: { ...DEF[kind], nx: n[0], ny: n[1], nz: n[2], size: 0.05 },
  };
}

test('decals: mock library, time fold, seek back, pick, conform', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'free',
    paused: true,
    seek: 5,
  });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    await waitForFeature(page, 'decals');

    // the 1F north wall (inner face, away from the crates); the floor below
    const origin: Vec3 = [-7, 0, 1.3];
    const wall = await hook<{ point: Vec3; distance: number } | null>(
      page,
      'engine.raycast',
      origin,
      [0, 1, 0],
      40,
    );
    expect(wall, 'wall raycast').not.toBeNull();
    const floor = await hook<{ point: Vec3 } | null>(page, 'engine.raycast', [-12, 2, 1.5], [0, 0, -1], 10);
    expect(floor?.point[2]).toBeCloseTo(0, 2);
    const w = (wall as { point: Vec3 }).point;
    const wn: Vec3 = [0, -1, 0];
    evidence.surfaces = { wall: w, floor: floor?.point };

    // replay decals sit on the hit surface: snap every injected position with a ray onto the wall
    const onWall = async (x: number, z: number): Promise<Vec3> => {
      const h = await hook<{ point: Vec3 } | null>(page, 'engine.raycast', [x, w[1] - 0.5, z], [0, 1, 0], 2);
      expect(h, `wall at ${x}, ${z}`).not.toBeNull();
      return (h as { point: Vec3 }).point;
    };
    // impacts in a spray pattern (t 10..33), a blood splatter at t 40, a trail on the floor at 45, late hits at 100
    const list: ReturnType<typeof entry>[] = [];
    for (let i = 0; i < 24; i++) {
      const x = w[0] - 0.9 + (i % 8) * 0.25 + ((i * 37) % 7) * 0.012;
      const z = 0.9 + Math.floor(i / 8) * 0.3 + ((i * 13) % 5) * 0.015;
      list.push(entry(i % 3 === 2 ? 'wood' : 'concrete', 10 + i, await onWall(x, z), wn));
    }
    list.push(entry('blood', 40, await onWall(w[0] + 1.6, 1.2), wn));
    list.push(entry('trail', 45, [-12, 2, 0], [0, 0, 1]));
    for (let i = 0; i < 6; i++)
      list.push(entry('concrete', 100 + i, await onWall(w[0] - 0.4 + i * 0.15, 1.9), wn));
    expect(await call<number>(page, 'decals', 'inject', list)).toBe(list.length);

    const s = await settle(page);
    expect(s).toMatchObject({ library: 'loaded', mockLibrary: true, texturesFailed: 0, unknownDefs: 0 });
    expect(s.model?.decals).toBe(list.length);
    evidence.library = s;

    const view = {
      eye: [w[0] + 0.4, w[1] - 3.2, 1.5] as Vec3,
      target: [w[0] + 0.4, w[1], 1.2] as Vec3,
      fovDeg: 60,
    };
    await hook(page, 'engine.setCamera', view);

    const at: Record<string, DecalStats> = {};
    at.t5 = await seek(page, 5);
    expect(at.t5.visible).toBe(0);
    await snap(page, 't005-none');
    at.t21 = await seek(page, 21.5);
    expect(at.t21.visible).toBe(12);
    await snap(page, 't021-half');
    at.t60 = await seek(page, 60);
    evidence.visibleT60 = await call(page, 'decals', 'visible', 40);
    expect(at.t60).toMatchObject({ visible: 26, drawn: 26 });
    expect(at.t60.conformed).toBeGreaterThanOrEqual(2); // blood + trail follow the surface
    expect(await canvasNonBlank(page)).toBe(true);
    await snap(page, 't060-all');
    at.t120 = await seek(page, 120);
    expect(at.t120.visible).toBe(list.length);
    await snap(page, 't120-late');
    at.back = await seek(page, 21.5); // seek back: exact again
    expect(at.back.visible).toBe(12);
    evidence.timeline = at;

    // the front-most object at a hole's pixel is a decal batch
    const hole = list[9].pos;
    await hook(page, 'engine.setCamera', {
      eye: [hole[0], hole[1] - 0.35, hole[2]],
      target: hole,
      fovDeg: 50,
    });
    await page.waitForTimeout(400);
    await snap(page, 't021-closeup');
    const box = await page.locator('[data-testid="engine-canvas"]').boundingBox();
    expect(box).not.toBeNull();
    const b = box as { x: number; y: number; width: number; height: number };
    const pick = await hook<{ hit: { path: string } | null }>(
      page,
      'engine.pick',
      b.x + b.width / 2,
      b.y + b.height / 2,
    );
    evidence.pick = pick;
    expect(pick.hit?.path ?? '').toMatch(/^decals:[0-9]+ < decals < world/);

    // floor trail and blood from an angle
    await seek(page, 60);
    await hook(page, 'engine.setCamera', { eye: [-13.5, -0.5, 1.7], target: [-11.6, 2.6, 0.4], fovDeg: 75 });
    await page.waitForTimeout(400);
    await snap(page, 't060-room');

    await hook(page, 'engine.setCamera', null);
    expectNoConsoleErrors(app);
  } finally {
    writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
    await app.close();
  }
});
