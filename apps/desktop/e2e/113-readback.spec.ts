/**
 * Unit 113 (read-backs that never wait):
 *  1. mock stress scene: the exposure meter read through occlusion queries (`meterQuery`) gives the reading the
 *     fence + `getBufferSubData` read gives (within the queries' 1/512 step), a reading per frame instead of one
 *     per ~2–3, and no long read: the fence read's `getBufferSubData` is timed against the queries' poll;
 *  2. (R6_REAL=1, R6_SHOTS_ROUND=<.rec>, R6_SHOTS_CACHE=<copy of an asset cache>) a real round: the same meter
 *     check, the sun-bounce relight with the mean albedo taken on the GPU (`bounceGpuAlbedo`) against the
 *     read-back (relit probe tiles), and a Target 60 fps `shadow` step (`shadowMax` 2048) that no longer relights.
 * Output: %TEMP%\r6-e2e\113\<R6_113_TAG|run>-{mock,real}.json (numbers only: real rounds show player names).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const OUT = scratchDir('113');
const TAG = process.env.R6_113_TAG ?? 'run';
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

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

async function control(page: Page, fn: string, ...args: unknown[]) {
  await page.evaluate(
    ([f, a]) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (...x: unknown[]) => void>;
      c[f as string](...(a as unknown[]));
    },
    [fn, args] as const,
  );
}

type Counters = Record<string, number>;
interface LightingHook {
  post: { meterLog2?: number; readback?: Counters; queryReadback?: Counters };
  lighting: { metered?: boolean; bounce?: { run?: number; gpuAlbedo?: boolean; ms: number } | null };
}

/** Counter differences over a window (maxima as they stand). */
function diff(a: Counters | undefined, b: Counters | undefined): Counters {
  const d: Counters = {};
  for (const k of Object.keys(b ?? {}))
    d[k] = Math.round(((b?.[k] ?? 0) - (/Max/.test(k) ? 0 : (a?.[k] ?? 0))) * 100) / 100;
  return d;
}

/** The meter read each way for `ms`, twice (fence, queries, queries, fence): readings, timings, meterLog2. */
async function meterAB(page: Page, ms: number) {
  const rows: Record<string, unknown>[] = [];
  for (const q of [false, true, true, false]) {
    await hook(page, 'engine.experiment', { meterQuery: q });
    await page.waitForTimeout(800);
    const a = await hook<LightingHook>(page, 'engine.lighting');
    await page.waitForTimeout(ms);
    const b = await hook<LightingHook>(page, 'engine.lighting');
    const fence = diff(a.post.readback, b.post.readback);
    const query = diff(a.post.queryReadback, b.post.queryReadback);
    const row = {
      meterQuery: q,
      meterLog2: b.post.meterLog2,
      metered: b.lighting.metered,
      readingsPerS: Math.round(((q ? query.read : fence.read) / ms) * 1e4) / 10,
      fence,
      query,
      fenceMsPerRead: fence.read ? Math.round((fence.readMs / fence.read) * 1000) / 1000 : null,
      queryMsPerRead: query.read
        ? Math.round(((query.issueMs + query.pollMs) / query.read) * 1000) / 1000
        : null,
    };
    console.log('[113] meter', JSON.stringify(row));
    rows.push(row);
  }
  return rows;
}

function checkMeter(rows: Record<string, unknown>[]) {
  const l2 = (q: boolean) => rows.filter((r) => r.meterQuery === q).map((r) => r.meterLog2 as number);
  for (const v of [...l2(false), ...l2(true)]) expect(Number.isFinite(v)).toBe(true);
  // a paused frame: both reads meter the same image (the queries quantise to 1/512)
  expect(Math.abs(l2(true)[0] - l2(false)[0])).toBeLessThanOrEqual(0.01);
  for (const r of rows.filter((x) => x.meterQuery)) {
    const q = r.query as Counters;
    expect(q.failed).toBe(0);
    expect(q.read).toBeGreaterThan(0);
  }
}

test('stress scene: the meter reads through queries', async () => {
  test.setTimeout(600_000);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'free',
    paused: true,
    seek: 60,
  });
  const { page } = app;
  const results: Record<string, unknown> = {};
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    expect(await hook(page, 'engine.loadStress', {})).not.toBeNull();
    await hook(page, 'engine.setCamera', { eye: [-78, -60, 1.7], target: [10, 10, 2], fovDeg: 80 });
    await page.waitForTimeout(2000);
    results.meter = await meterAB(page, 4000);
    checkMeter(results.meter as Record<string, unknown>[]);
    // the query read meters every frame: more readings than the fence read's one in flight
    const rows = results.meter as { meterQuery: boolean; readingsPerS: number }[];
    const rate = (q: boolean) =>
      rows.filter((r) => r.meterQuery === q).reduce((a, r) => a + r.readingsPerS, 0);
    expect(rate(true)).toBeGreaterThan(rate(false));
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-mock.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});

/** Relit probe tiles compared between the two relights: (volume, i, j, k), a spread over the first volumes. */
const PROBES: [number, number, number, number][] = [];
for (let v = 0; v < 6; v++)
  for (const [i, j, k] of [
    [0, 0, 0],
    [2, 1, 1],
    [4, 3, 1],
    [6, 2, 2],
    [3, 6, 0],
    [8, 8, 3],
  ])
    PROBES.push([v, i, j, k]);

test('real round: meter queries, sun-bounce albedo on the GPU, shadow size step', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-113-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
    mainLog: path.join(OUT, `${TAG}-real-main.log`),
  });
  const { page } = app;
  const results: Record<string, unknown> = {};
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    await control(page, 'pause');
    await control(page, 'seek', 30);
    await page.waitForTimeout(4000);

    // 1. the meter, both ways, on a paused frame
    results.meter = await meterAB(page, 3000);
    checkMeter(results.meter as Record<string, unknown>[]);

    // 2. the relight with the mean albedo read back, then taken on the GPU
    const run = async () => (await hook<LightingHook>(page, 'engine.lighting')).lighting.bounce?.run ?? 0;
    const relight = async () => {
      const r0 = await run();
      await hook(page, 'engine.tune', {}); // refits the sun shadow: relights in the next shadow-map frame
      const t0 = Date.now();
      while ((await run()) <= r0 && Date.now() - t0 < 30_000) await page.waitForTimeout(250);
      return run();
    };
    const tiles: Record<string, (number[] | null)[]> = {};
    const runs: Record<string, number> = {};
    for (const gpu of [false, true]) {
      await hook(page, 'engine.experiment', { bounceGpuAlbedo: gpu });
      runs[String(gpu)] = await relight();
      const t: (number[] | null)[] = [];
      for (const [v, i, j, k] of PROBES)
        t.push(await hook<number[] | null>(page, 'lighting.bounceProbe', v, i, j, k));
      tiles[String(gpu)] = t;
    }
    let maxAbs = 0;
    let maxVal = 0;
    let compared = 0;
    for (let p = 0; p < PROBES.length; p++) {
      const a = tiles.false[p];
      const b = tiles.true[p];
      if (!a || !b) continue;
      for (let n = 0; n < a.length; n++) {
        maxAbs = Math.max(maxAbs, Math.abs(a[n] - b[n]));
        maxVal = Math.max(maxVal, Math.abs(a[n]));
        compared++;
      }
    }
    const bounce = (await hook<LightingHook>(page, 'engine.lighting')).lighting.bounce;
    results.bounce = { runs, compared, maxAbs, maxVal, rel: maxVal ? maxAbs / maxVal : null, last: bounce };
    console.log('[113] bounce', JSON.stringify(results.bounce));
    expect(runs.true).toBeGreaterThan(runs.false);
    expect(bounce?.gpuAlbedo).toBe(true);
    expect(compared).toBeGreaterThan(0);
    // R11G11B10F tiles: the same up to the format's rounding (~1/64 relative)
    expect(maxAbs).toBeLessThanOrEqual(maxVal / 32 + 1e-6);

    // 3. a Target 60 fps `shadow` step (GPU pressure simulated; shadowMax 2048 on High's 4096 map, not in the
    // default ladder): the shadow map shrinks, no relight
    const r0 = await run();
    await hook(page, 'engine.experiment', { adaptive: { ladder: ['shadow'] } });
    await hook(page, 'engine.adaptive', { setting: true, simulate: { gpuMs: 40 }, reset: true });
    await control(page, 'play');
    let engaged: string[] = [];
    const t0 = Date.now();
    while (!engaged.includes('shadow') && Date.now() - t0 < 30_000) {
      await page.waitForTimeout(500);
      engaged = (await hook<{ engaged: string[] }>(page, 'engine.adaptive')).engaged;
    }
    await page.waitForTimeout(3000); // the shadow-map frames after the step
    await control(page, 'pause');
    const r1 = await run();
    await hook(page, 'engine.adaptive', { setting: false, simulate: null, reset: true });
    results.shadowStep = { engaged, runBefore: r0, runAfter: r1 };
    console.log('[113] shadow step', JSON.stringify(results.shadowStep));
    expect(engaged).toContain('shadow');
    expect(r1).toBe(r0);
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-real.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});
