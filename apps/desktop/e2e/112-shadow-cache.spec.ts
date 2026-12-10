/**
 * Unit 112 (static shadow refreshes while playing) e2e: destruction refreshes of the static sun shadow map redraw
 * only the breakables over a cached static layer (engine/shadowCache.ts, switch `shadowCache`). Checks:
 *  - a destruction change (seek past a breach) runs an overlay refresh, not a full one (no `all` cull);
 *  - the frame then matches a full refresh of the same state pixel for pixel (within a repeat's noise):
 *    shots after overlay / full / overlay / full refreshes at the same pose and time;
 *  - with the switch off every refresh is a full one.
 * Mock (always): the mock round's soft-wall breach (67 s), seen from above. Real (R6_REAL=1, R6_SHOTS_ROUND,
 * R6_SHOTS_CACHE): the overhead and the first-person view at R6_112_TIMES (default 60,120); shots stay in
 * %TEMP%\r6-e2e\112 (real rounds show player names: never commit them). R6_112_TAG names the output.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { PNG } from 'pngjs';
import { launchApp, waitForFeature } from './helpers';

const OUT = scratchDir('112');
const TAG = process.env.R6_112_TAG ?? 'run';
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

interface CacheStats {
  full: number;
  partial: number;
  plain: number;
  fullMs: number;
  partialMs: number;
  statics: number;
  groups: number;
  chunks: number;
  valid: boolean;
  renders: number;
  lastMs: number;
}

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

const frames = (page: Page, n = 4) =>
  page.evaluate(
    (k) =>
      new Promise<void>((res) => {
        let i = 0;
        const step = () => (++i >= k ? res() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    n,
  );

const ctl = (page: Page, method: string, ...args: unknown[]) =>
  page.evaluate(
    ({ method, args }) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => unknown>;
      c[method](...args);
    },
    { method, args },
  );

const stats = (page: Page) => hook<CacheStats>(page, 'lighting.shadowRefresh');

/** Share of pixels more than 8 levels apart (any channel) and the largest difference. */
function pngDiff(a: string, b: string): { over8: number; max: number } {
  const pa = PNG.sync.read(fs.readFileSync(a));
  const pb = PNG.sync.read(fs.readFileSync(b));
  let over = 0;
  let max = 0;
  for (let i = 0; i < pa.data.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(pa.data[i + k] - pb.data[i + k]));
    if (d > 8) over++;
    if (d > max) max = d;
  }
  return { over8: Math.round((over / (pa.data.length / 4)) * 1e6) / 1e6, max };
}

async function canvasShot(page: Page, name: string): Promise<string> {
  await frames(page, 8);
  const file = path.join(OUT, `${TAG}-${name}.png`);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file });
  return file;
}

/**
 * At the current pose and time: shots after an overlay refresh, a full one, an overlay and a full again.
 * Returns the overlay-vs-full differences and the repeat noise (full vs full, overlay vs overlay).
 */
async function compare(page: Page, name: string) {
  const s0 = await stats(page);
  await hook(page, 'lighting.shadowRefresh', 'destruction');
  const a = await canvasShot(page, `${name}-overlay1`);
  const s1 = await stats(page);
  await hook(page, 'lighting.shadowRefresh', 'full');
  const b = await canvasShot(page, `${name}-full1`);
  await hook(page, 'lighting.shadowRefresh', 'destruction');
  const c = await canvasShot(page, `${name}-overlay2`);
  await hook(page, 'lighting.shadowRefresh', 'full');
  const d = await canvasShot(page, `${name}-full2`);
  const s2 = await stats(page);
  return {
    name,
    overlays: s2.partial - s0.partial,
    fulls: s2.full - s0.full,
    firstWasOverlay: s1.partial === s0.partial + 1,
    overlayVsFull: [pngDiff(a, b), pngDiff(c, d)],
    noise: { full: pngDiff(b, d), overlay: pngDiff(a, c) },
    partialMs: s2.partialMs,
    fullMs: s2.fullMs,
  };
}

function expectSame(r: Awaited<ReturnType<typeof compare>>) {
  expect(r.firstWasOverlay, `${r.name}: an overlay refresh ran`).toBe(true);
  expect(r.overlays).toBe(2);
  expect(r.fulls).toBe(2);
  const noise = Math.max(r.noise.full.over8, r.noise.overlay.over8);
  for (const d of r.overlayVsFull)
    expect(d.over8, `${r.name}: overlay vs full ${JSON.stringify(r)}`).toBeLessThanOrEqual(noise + 1e-4);
}

test('shadow cache: destruction refreshes match full ones (mock)', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'free',
    paused: true,
    seek: 40,
  });
  const { page } = app;
  const evidence: Record<string, unknown> = {};
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    await expect(page.getByTestId('player-screen')).toHaveAttribute('data-ready', 'true', {
      timeout: 120_000,
    });
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.__r6test?.call('destruction') as { loaded: boolean }))?.loaded,
        {
          timeout: 30_000,
        },
      )
      .toBe(true);
    await hook(page, 'engine.setCamera', { eye: [-9, -2, 14], target: [0, 6, 0], fovDeg: 70 });
    await ctl(page, 'seek', 40);
    await frames(page, 10);
    const s0 = await stats(page);
    expect(s0.valid, JSON.stringify(s0)).toBe(true);
    expect(s0.groups + s0.chunks).toBeGreaterThan(0);
    // the breach: a destruction refresh over the static layer, no full one
    await ctl(page, 'seek', 67);
    await frames(page, 10);
    const s1 = await stats(page);
    evidence.seek = { s0, s1 };
    expect(s1.partial).toBeGreaterThan(s0.partial);
    expect(s1.full).toBe(s0.full);
    const r = await compare(page, 'mock-breach');
    evidence.compare = r;
    expectSame(r);
    // switched off: destruction refreshes are full ones
    await hook(page, 'engine.experiment', { shadowCache: false });
    const s2 = await stats(page);
    await ctl(page, 'seek', 59);
    await frames(page, 10);
    const s3 = await stats(page);
    evidence.off = { s2, s3 };
    expect(s3.partial).toBe(s2.partial);
    expect(s3.plain).toBeGreaterThan(s2.plain);
    await hook(page, 'engine.experiment', { reset: true });
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-mock.json`), JSON.stringify(evidence, null, 1));
    await app.close();
  }
});

test('shadow cache: destruction refreshes match full ones (real round)', async () => {
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  test.setTimeout(1_800_000);
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-112-'));
  fs.writeFileSync(
    path.join(ud, 'settings.json'),
    JSON.stringify({
      schemaVersion: 1,
      settings: {
        ui: { firstRunCompleted: true, showIntroVideo: false },
        assets: {
          textureTier: 2,
          autoExtract: true,
          ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
        },
      },
    }),
  );
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  const out: Record<string, unknown>[] = [];
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    const times = (process.env.R6_112_TIMES ?? '60,120').split(',').map(Number);
    for (const t of times) {
      for (const mode of ['overhead', 'fpv']) {
        await ctl(page, 'pause');
        await ctl(page, 'setCameraMode', mode);
        await ctl(page, 'seek', t);
        await frames(page, 30);
        await page.waitForTimeout(1500);
        const r = await compare(page, `real-${mode}-${t}`);
        out.push(r);
        console.log('[112]', JSON.stringify(r));
      }
    }
    for (const r of out) expectSame(r as Awaited<ReturnType<typeof compare>>);
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-real.json`), JSON.stringify(out, null, 1));
    await app.close();
  }
});
