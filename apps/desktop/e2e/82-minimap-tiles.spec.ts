/**
 * Minimap tile cache (tactical/minimapTiles.ts): the same paused frame drawn from the cached static tiles and
 * by the old full scene render must look the same (the tiles leave out characters and devices, which the
 * markers show), and a tile refresh must cost a fraction of a scene render.
 *
 * Mock map by default. Real data: R6_REAL=1 R6_SHOTS_ROUND=<.rec> (and the usual R6_GAME_DIR / R6_OODLE_DLL).
 * Unit 115: the rescale check (`rescaleCheck`); `R6_82_STOPS` sets its `tileRescale` stops (default: shipped).
 * Unit 149: pieces landing after a seek (`seekCheck`, `tileMotion` off / on), the split rescale (`splitCheck`,
 * `tileSplit` off / on at `R6_82_SPLIT_STOPS`, default 8) and tile renders per second while playing with the unit's
 * switches off / on (`regionsCheck`).
 * Output: %TEMP%\r6-e2e\82\<mock|real>.json and minimap PNGs in e2e/artifacts/82-minimap-tiles/.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { ARTIFACTS, expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const OUT = path.join(os.tmpdir(), 'r6-e2e', '82');
const REAL = process.env.R6_REAL === '1' && !!process.env.R6_SHOTS_ROUND;

async function hook<T>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return (await fn(...args)) as never;
    },
    { name, args },
  ) as Promise<T>;
}

/** Minimap canvas pixels (RGBA) and size. */
async function minimapPixels(page: Page): Promise<{ w: number; data: number[] }> {
  return page.evaluate(() => {
    const c = document.querySelector('[data-testid="minimap-canvas"]') as HTMLCanvasElement | null;
    if (!c) return { w: 0, data: [] };
    const g = c.getContext('2d');
    if (!g) return { w: 0, data: [] };
    return { w: c.width, data: Array.from(g.getImageData(0, 0, c.width, c.height).data) };
  });
}

/** Mean absolute difference (0–255) and the share of pixels differing by more than 32 in any channel. */
function diff(a: number[], b: number[]): { mean: number; bad: number } {
  let sum = 0;
  let bad = 0;
  const n = Math.min(a.length, b.length) / 4;
  for (let i = 0; i < n; i++) {
    let worst = 0;
    for (let k = 0; k < 3; k++) {
      const d = Math.abs(a[i * 4 + k] - b[i * 4 + k]);
      sum += d;
      worst = Math.max(worst, d);
    }
    if (worst > 32) bad++;
  }
  return { mean: sum / (n * 3), bad: bad / n };
}

interface Section {
  frames: number;
  cpu: { mean: number; p50: number; max: number };
  cpuPerFrame: number;
  gpuPerFrame?: number;
}

async function profileMinimap(page: Page, frames: number) {
  const p = await hook<{
    sections?: Record<string, Section>;
    cpuTotal?: { mean: number };
    interval?: { mean: number };
    aux?: { draws: number };
  }>(page, 'engine.profile', { frames });
  return { profile: p, minimap: p?.sections?.minimap };
}

async function savePng(page: Page, name: string): Promise<void> {
  fs.mkdirSync(path.join(ARTIFACTS, '82-minimap-tiles'), { recursive: true });
  await page
    .getByTestId('minimap')
    .screenshot({ path: path.join(ARTIFACTS, '82-minimap-tiles', `${name}.png`) })
    .catch(() => {});
}

const adaptOf = async (page: Page) =>
  (await hook<{ lighting?: { adapt?: number } }>(page, 'engine.lighting')).lighting?.adapt ?? Number.NaN;
const tilesRendered = async (page: Page) =>
  (await hook<{ minimapTiles?: { rendered: number } }>(page, 'tactical')).minimapTiles?.rendered ?? 0;

/**
 * Unit 115: tiles drawn in first person, then the free camera somewhere else (another adaptation) with the
 * rescale on: the minimap from the kept tiles (`rescaled`: none drawn again) against the same minimap after every
 * tile is drawn again at the new adaptation (an experiment call bumps the tile epoch).
 */
async function rescaleCheck(
  page: Page,
  o: { tileRescale?: number | boolean; tileSplit?: boolean; tag?: string } = {},
) {
  // R6_82_STOPS: the stops a tile is rescaled before it is drawn again (default: the shipped `RESCALE_STOPS`)
  const tileRescale = o.tileRescale ?? (process.env.R6_82_STOPS ? Number(process.env.R6_82_STOPS) : true);
  const tag = o.tag ?? 'rescale';
  // start from first person (an earlier check may have left the free camera, at its adaptation, in place)
  await controlOf(page)('setCameraMode', 'fpv');
  await hook(page, 'engine.experiment', {
    tileRescale,
    tilePace: true,
    ...(o.tileSplit === undefined ? {} : { tileSplit: o.tileSplit }),
  });
  await page.waitForTimeout(REAL ? 8000 : 3000); // the tiles re-render (epoch bump), one per 200 ms
  const a0 = await adaptOf(page);
  const map = (await page.evaluate(() => window.__r6test?.call('engine.map'))) as {
    bounds?: { min: number[]; max: number[] };
  } | null;
  const b = map?.bounds ?? { min: [-30, -30, 0], max: [30, 30, 10] };
  const c = [0, 1, 2].map((i) => (b.min[i] + b.max[i]) / 2);
  await page.evaluate(() => {
    const x = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
    x.setCameraMode('free' as never);
  });
  // high above the map, looking down at it: the open-air level
  await hook(page, 'engine.setCamera', {
    eye: [c[0] - 40, c[1] - 40, b.max[2] + 40],
    target: c,
    fovDeg: 70,
  });
  const r0 = await tilesRendered(page);
  await page.waitForTimeout(REAL ? 5000 : 3000);
  const a1 = await adaptOf(page);
  const kept = await minimapPixels(page);
  const r1 = await tilesRendered(page);
  await savePng(page, `${REAL ? 'real' : 'mock'}-${tag === 'rescale' ? 'rescaled' : `${tag}-kept`}`);
  // the same view with every tile drawn again at this adaptation
  await hook(page, 'engine.experiment', { tileRescale });
  await page.waitForTimeout(REAL ? 8000 : 3000);
  const fresh = await minimapPixels(page);
  const r2 = await tilesRendered(page);
  await savePng(page, `${REAL ? 'real' : 'mock'}-${tag}-redrawn`);
  await hook(page, 'engine.experiment', { reset: true });
  const stops = Math.log2(a1 / a0);
  const out = {
    adapt: [a0, a1],
    stops,
    rescaled: Number.isFinite(stops) && Math.abs(stops) > 0.05 && r1 === r0 && r2 > r1,
    rendered: { whileRescaled: r1 - r0, redrawn: r2 - r1 },
    diff: diff(kept.data, fresh.data),
  };
  console.log(`[82] ${tag} ${JSON.stringify(out)}`);
  return out;
}

type Control = (f: string, ...a: unknown[]) => Promise<void>;
const controlOf =
  (page: Page): Control =>
  (f, ...a) =>
    page.evaluate(
      ([f, a]) => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...x: unknown[]) => void>;
        c[f as string](...(a as unknown[]));
      },
      [f, a] as const,
    );

/** Wait until no tile is drawn for 800 ms (stale tiles go one per 200 ms); returns the renders meanwhile. */
async function settleTiles(page: Page): Promise<number> {
  const r0 = await tilesRendered(page);
  let n = -1;
  for (let i = 0; i < 60; i++) {
    const r = await tilesRendered(page);
    if (r === n) break;
    n = r;
    await page.waitForTimeout(800);
  }
  return n - r0;
}

interface MotionInfo {
  minimapTiles?: {
    centre: [number, number] | null;
    motion: { t0: number; t1: number; cx: number; cy: number }[];
    rendered: number;
    staleWhy?: { tile: number };
  };
}

/**
 * Unit 149: a seek to just after a break (pieces in the air), the followed player near it, then play until the
 * pieces have landed, pause: the minimap from the kept tiles against the same paused minimap with every tile drawn
 * again. With `tileMotion` off a tile drawn while the pieces flew keeps them in the air (above the floor cut: not
 * drawn), as nothing the tile epoch tracks changes when they land.
 */
async function seekCheck(page: Page, tileMotion: boolean) {
  const control = controlOf(page);
  await hook(page, 'engine.experiment', { tileMotion });
  await control('pause');
  await control('setCameraMode', 'fpv');
  // every break of the round so far: seek near the end and read the motion windows
  await control('seek', REAL ? 400 : 170);
  await page.waitForTimeout(REAL ? 4000 : 1500);
  const all = (await hook<MotionInfo>(page, 'tactical')).minimapTiles?.motion ?? [];
  const wins = all.filter((w) => w.t1 - w.t0 >= 0.3).sort((a, b) => b.t1 - b.t0 - (a.t1 - a.t0));
  let pick: { w: (typeof wins)[number]; player: number } | null = null;
  for (const w of wins.slice(0, 6)) {
    await control('seek', w.t0 + 0.05);
    await page.waitForTimeout(REAL ? 1500 : 600);
    for (let i = 0; i < 10 && !pick; i++) {
      await control('follow', i);
      await page.waitForTimeout(400);
      const c = (await hook<MotionInfo>(page, 'tactical')).minimapTiles?.centre;
      if (c && Math.hypot(c[0] - w.cx, c[1] - w.cy) < 14) pick = { w, player: i };
    }
    if (pick) break;
  }
  if (!pick) {
    const out = { tileMotion, skipped: true, windows: all.length };
    console.log(`[82] seek ${JSON.stringify(out)}`);
    return out;
  }
  const { w } = pick;
  await settleTiles(page);
  const t0 = await hook<MotionInfo>(page, 'tactical');
  await control('play');
  await page.waitForTimeout((w.t1 - w.t0 + 0.6) * 1000);
  await control('pause');
  const during = await settleTiles(page);
  const t1 = await hook<MotionInfo>(page, 'tactical');
  const kept = await minimapPixels(page);
  await savePng(page, `${REAL ? 'real' : 'mock'}-seek-${tileMotion ? 'on' : 'off'}`);
  await hook(page, 'engine.experiment', { tileMotion }); // bumps the tile epoch: every tile drawn again
  await settleTiles(page);
  const fresh = await minimapPixels(page);
  await savePng(page, `${REAL ? 'real' : 'mock'}-seek-${tileMotion ? 'on' : 'off'}-redrawn`);
  await hook(page, 'engine.experiment', { reset: true });
  const out = {
    tileMotion,
    window: { t0: w.t0, t1: w.t1 },
    player: pick.player,
    rendered: (t1.minimapTiles?.rendered ?? 0) - (t0.minimapTiles?.rendered ?? 0),
    tileStale: (t1.minimapTiles?.staleWhy?.tile ?? 0) - (t0.minimapTiles?.staleWhy?.tile ?? 0),
    settleRenders: during,
    diff: diff(kept.data, fresh.data),
  };
  console.log(`[82] seek ${JSON.stringify(out)}`);
  return out;
}

/**
 * Unit 115: play a while in first person (destruction changes re-draw only the tiles they touch, `tileRegions`),
 * pause, and compare the minimap with the same paused minimap after every tile is drawn again.
 */
async function regionsCheck(page: Page, switches: Record<string, unknown> = {}, tag = 'regions') {
  const control = controlOf(page);
  await hook(page, 'engine.experiment', switches);
  await control('setCameraMode', 'fpv');
  await control('follow', 0);
  await control('seek', 40);
  await page.waitForTimeout(REAL ? 8000 : 3000); // the seek re-draws every tile
  const t0 = await hook<{ minimapTiles?: { rendered: number; staleWhy?: { tile: number } } }>(
    page,
    'tactical',
  );
  await control('play');
  await page.waitForTimeout(15_000);
  const tp = await hook<{ minimapTiles?: { rendered: number } }>(page, 'tactical');
  await control('pause');
  await page.waitForTimeout(REAL ? 6000 : 3000); // stale tiles in view re-drawn, one per 200 ms
  const t1 = await hook<{ minimapTiles?: { rendered: number; staleWhy?: { tile: number } } }>(
    page,
    'tactical',
  );
  const kept = await minimapPixels(page);
  await savePng(page, `${REAL ? 'real' : 'mock'}-${tag}`);
  await hook(page, 'engine.experiment', { tileRegions: true }); // bumps the tile epoch: every tile drawn again
  await page.waitForTimeout(REAL ? 8000 : 3000);
  const fresh = await minimapPixels(page);
  await savePng(page, `${REAL ? 'real' : 'mock'}-${tag}-redrawn`);
  await hook(page, 'engine.experiment', { reset: true });
  const out = {
    switches,
    // unit 149: tile renders per second over the 15 s of play
    perSecond: ((tp.minimapTiles?.rendered ?? 0) - (t0.minimapTiles?.rendered ?? 0)) / 15,
    rendered: (t1.minimapTiles?.rendered ?? 0) - (t0.minimapTiles?.rendered ?? 0),
    tileStale: (t1.minimapTiles?.staleWhy?.tile ?? 0) - (t0.minimapTiles?.staleWhy?.tile ?? 0),
    diff: diff(kept.data, fresh.data),
  };
  console.log(`[82] ${tag} ${JSON.stringify(out)}`);
  return out;
}

test('minimap tiles look like the scene render and cost less', async () => {
  test.setTimeout(REAL ? 1_800_000 : 180_000);
  fs.mkdirSync(OUT, { recursive: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-82-'));
  if (REAL)
    fs.writeFileSync(
      path.join(ud, 'settings.json'),
      JSON.stringify({
        schemaVersion: 1,
        settings: {
          ui: { firstRunCompleted: true, showIntroVideo: false },
          assets: {
            autoExtract: true,
            ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
          },
        },
      }),
    );
  const app = await launchApp(
    REAL
      ? {
          mock: false,
          paused: true,
          env: { R6_OPEN_REPLAY: String(process.env.R6_SHOTS_ROUND), R6_USER_DATA_DIR: ud },
          timeoutMs: 180_000,
        }
      : { mock: true, screen: 'player', round: 'mock:1', paused: true, seek: 60, view: 'fpv' },
  );
  const { page } = app;
  const result: Record<string, unknown> = { real: REAL };
  try {
    if (REAL) {
      await page.waitForFunction(
        () =>
          !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
          (window.__r6test?.isReady('map') ?? false),
        undefined,
        { timeout: 1_200_000, polling: 500 },
      );
      await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.pause();
        c.seek(60);
        c.follow(0);
        c.setCameraMode('fpv' as never);
      });
    }
    for (const f of ['engine', 'map', 'tactical']) await waitForFeature(page, f, REAL ? 600_000 : 60_000);
    await expect(page.locator('[data-testid="minimap"][data-ready="true"]')).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(REAL ? 6000 : 2000); // tiles fill (two per refresh)

    // tiles (default)
    const tilesOn = await profileMinimap(page, 60);
    const statsOn = await hook<{ minimapTiles?: { cached: number; rendered: number } }>(page, 'tactical');
    const a = await minimapPixels(page);
    await savePng(page, `${REAL ? 'real' : 'mock'}-tiles`);

    // the old path: the whole scene every refresh
    await hook(page, 'engine.experiment', { minimapTiles: false, minimap: 33 });
    await page.waitForTimeout(REAL ? 3000 : 1000);
    const tilesOff = await profileMinimap(page, 60);
    const b = await minimapPixels(page);
    await savePng(page, `${REAL ? 'real' : 'mock'}-scene`);
    await hook(page, 'engine.experiment', { reset: true });

    // unit 115 (`tileRescale`): tiles drawn at one adaptation and rescaled to another look like tiles drawn at
    // the other one. The free camera moves the main view's adaptation; the minimap stays on the followed player.
    const rescale = await rescaleCheck(page);
    result.rescale = rescale;
    // unit 149: the split rescale against the plain one, over the same flight (rescaled up to SPLIT_STOPS)
    const splitStops = Number(process.env.R6_82_SPLIT_STOPS ?? 8);
    result.splitOff = await rescaleCheck(page, {
      tileRescale: splitStops,
      tileSplit: false,
      tag: 'split-off',
    });
    result.splitOn = await rescaleCheck(page, { tileRescale: splitStops, tileSplit: true, tag: 'split-on' });
    // unit 149: pieces landing after a seek
    result.seekOff = await seekCheck(page, false);
    result.seekOn = await seekCheck(page, true);
    // unit 149: tile renders per second while playing, the unit's switches off / on (on: the defaults)
    result.regionsOff = await regionsCheck(
      page,
      { tileMotion: false, tileBounds: false, tileSplit: false },
      'regions-off',
    );
    const regions = await regionsCheck(page);
    result.regions = regions;

    const d = diff(a.data, b.data);
    Object.assign(result, {
      size: a.w,
      diff: d,
      tiles: statsOn.minimapTiles,
      minimapOn: tilesOn.minimap,
      minimapOff: tilesOff.minimap,
      frameOn: tilesOn.profile,
      frameOff: tilesOff.profile,
    });
    console.log(
      `[82] diff mean ${d.mean.toFixed(2)} bad ${(d.bad * 100).toFixed(2)}% · minimap cpu/frame on ${tilesOn.minimap?.cpuPerFrame} ms (per render ${tilesOn.minimap?.cpu.mean}) off ${tilesOff.minimap?.cpuPerFrame} ms (per render ${tilesOff.minimap?.cpu.mean}) · frame cpu on ${tilesOn.profile?.cpuTotal?.mean} off ${tilesOff.profile?.cpuTotal?.mean} · tiles ${JSON.stringify(statsOn.minimapTiles)}`,
    );
    expect(a.w).toBeGreaterThan(16);
    expect(statsOn.minimapTiles?.cached ?? 0).toBeGreaterThan(0);
    // same picture: effect lights on the floor are baked at the tile's render time, so small brightness
    // differences remain where they light the map (mock: 7.5 % of pixels by more than 32, mean 3.4)
    expect(d.mean).toBeLessThan(6);
    expect(d.bad).toBeLessThan(0.12);
    // unit 115: `tileRescale` is off by default, the rescale check only reports. The per-tile destruction epochs
    // (`tileRegions`, on) must leave the minimap as a full re-draw draws it.
    expect(regions.diff.mean).toBeLessThan(2);
    expect(regions.diff.bad).toBeLessThan(0.02);
    if (!REAL) expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(OUT, `${REAL ? 'real' : 'mock'}.json`), JSON.stringify(result, null, 1));
    await app.close();
  }
});
