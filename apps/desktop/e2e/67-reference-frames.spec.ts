/**
 * Unit 67 — interiors against every registered game reference frame (real data only).
 *
 *   R6_REAL=1 R6_67_ROUND=<.rec> R6_67_CACHE=<copy of an asset cache> [R6_67_OUT=<dir>]
 *   [R6_67_FRAMES=<dir of game frames, <id>.png>] [R6_67_ONLY=<id>,<id>…]
 *   [R6_67_EXP={"<name>":{<engine.experiment opts>, "tune"?: {<engine.tune keys>}},…}]
 *   bun run --cwd apps/desktop e2e 67-reference-frames.spec.ts
 *
 * Each frame is a hub video of the game install (`videos\ui`, read-only) at a fixed time, registered to a
 * viewer pose (docs/units/67-reference-frames.md: method and reprojection error). The game frames are not
 * in the repo (never commit them): a frame missing from R6_67_FRAMES is decoded from the install's video
 * (R6_GAME_DIR) in the page and written there, full range (`hubFrame.ts`). The videos are full-range VP8; a
 * decode that takes them as limited range (as the frames of units 62–70 were) stretches the game's contrast
 * about 1.5× (docs/research/lighting.md § Contrast), so frames extracted that way must be replaced.
 *
 * Per frame the spec loads the world, sets the registered pose and the near plane (the hub cameras stand
 * behind walls or props the hub removes), waits for the eye adaptation, and saves `<id>-cur.png` (canvas
 * only). With the game frame present it writes `<id>-regions.json`: per region, log2(game / viewer) of the
 * exposed luminance (the inverse of the game's SDR chain on both displays, 640 × 360), as in
 * docs/research/lighting.md § Unit 67. Each `R6_67_EXP` entry renders the frame again on top of the shipped look
 * (`<id>-<name>.png`, its table under `variants` in the evidence), e.g. `{"bright":{"look":{"brightness":true}}}`.
 * Output: R6_67_OUT or %TEMP%\r6-e2e\67\spec\ (never commit it).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { canvasNonBlank, launchApp } from './helpers';
import { decodeHubFrame } from './hubFrame';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_67_ROUND ?? '';
const EXP = process.env.R6_67_EXP
  ? (JSON.parse(process.env.R6_67_EXP) as Record<string, Record<string, unknown>>)
  : {};

type V3 = [number, number, number];
type Box = [number, number, number, number];

interface ReferenceFrame {
  id: string;
  video: string;
  timeS: number;
  world: string;
  /** Replay-frame camera: eye, quaternion (x, y, z, w; local +X right, +Y forward, +Z up), vertical fov. */
  pose: { eye: V3; q: [number, number, number, number]; fovDeg: number };
  /** `lighting.near` (m): the hub camera stands behind geometry the hub removes. */
  near: number;
  /** Regions at 640 × 360 (x0, y0, x1, y1). */
  regions: Record<string, Box>;
}

/** The registered frames (registration and error: docs/units/62-interior-match.md, 67-reference-frames.md). */
const REFERENCE_FRAMES: ReferenceFrame[] = [
  {
    // unit 62: tile residual 12.9 px RMS at 2560 × 1440
    id: 'ch-garage',
    video: 'y10s2_hub_core_playgo.webm',
    timeS: 5,
    world: '407193663917',
    pose: { eye: [-61.1962, 77.0876, 1.5838], q: [-0.002222, 0.005162, 0.958987, -0.283394], fovDeg: 44.648 },
    near: 2,
    regions: {
      window: [200, 2, 300, 34],
      wallL: [125, 5, 190, 65],
      brickMid: [450, 50, 485, 105],
      stairWall: [580, 70, 635, 150],
      ceilR: [565, 2, 635, 35],
      tube: [330, 113, 380, 121],
      floorFront: [10, 315, 630, 355],
      floorRight: [480, 250, 630, 290],
      frame: [0, 0, 640, 360],
    },
  },
  {
    // unit 67: tile residual 9.2 px RMS (19 of 32 tiles), 9 hand points 11.8 px RMS
    id: 'kanal-control',
    video: 'y10s4_hub_core_playgo.webm',
    timeS: 10,
    world: '441408792952',
    pose: {
      eye: [-38.0214, -111.1312, 8.6815],
      q: [0.004941, -0.000329, -0.001848, 0.999986],
      fovDeg: 45.767,
    },
    near: 2,
    regions: {
      ceilLights: [70, 62, 460, 80],
      ceiling: [60, 15, 560, 55],
      screens: [55, 88, 470, 135],
      windows: [70, 150, 435, 182],
      deskFront: [250, 215, 400, 245],
      partition: [128, 190, 195, 280],
      floorMid: [350, 250, 480, 300],
      wallL: [0, 40, 40, 150],
      wallR: [590, 40, 640, 240],
      frame: [0, 0, 640, 360],
    },
  },
  {
    // unit 67: tile residual 1.3 px RMS (26 of 32 tiles), 9 hand points 10.6 px RMS; the near plane cuts
    // the bottom 10 % of the floor, which the regions leave out
    id: 'fortress-hammam',
    video: 'y11s3_hub_core_playgo.webm',
    timeS: 10,
    world: '398899676157',
    pose: {
      eye: [-89.2567, 90.2506, 24.001],
      q: [-0.000233, -0.000126, 0.913511, -0.406814],
      fovDeg: 44.968,
    },
    near: 4.2,
    regions: {
      wallL: [5, 127, 73, 183],
      wallC: [160, 113, 200, 187],
      wallR: [427, 100, 493, 187],
      ceilL: [0, 0, 167, 60],
      dome: [200, 0, 480, 67],
      fountain: [313, 140, 373, 193],
      floorL: [100, 250, 230, 320],
      floorR: [453, 253, 600, 313],
      stairs: [547, 207, 640, 280],
      frame: [0, 0, 640, 324],
    },
  },
  {
    // unit 53's `f05`: PnP on hand-picked points, eye (49.45, −8.86, 32.66), yaw 157.7° from +X (67.7° in the
    // engine's yaw, 0 = +Y), pitch −0.5°, fov 44.4°, near 4.5 m. A night exterior, the one hub frame outside
    // an interior. The viewer has a signpost at x 480 … 560 that the hub scene removes: the regions avoid it.
    id: 'calypso-court',
    video: 'y11s2_hub_core_playgo.webm',
    timeS: 5,
    world: '419965653950',
    pose: { eye: [49.45, -8.86, 32.66], q: [-0.003624, -0.00243, 0.556986, 0.830512], fovDeg: 44.4 },
    near: 4.5,
    regions: {
      facade: [100, 50, 325, 70],
      wallL: [8, 150, 38, 225],
      wallR: [565, 150, 635, 215],
      medallion: [235, 145, 295, 195],
      stairsL: [55, 212, 155, 238],
      floorL: [40, 275, 150, 338],
      floorR: [570, 290, 635, 330],
      pool: [270, 248, 430, 282],
      sky: [565, 10, 635, 60],
      frameL: [0, 0, 480, 360],
      frame: [0, 0, 640, 360],
    },
  },
];

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return await fn(...args);
    },
    { name, args },
  ) as Promise<T>;
}

/** Until `lighting.adapt` changes by < 2 % over 3+ rendered frames (after `minMs`, at most ~60 s). */
async function settle(page: Page, minMs: number): Promise<number> {
  await page.waitForTimeout(minMs);
  const read = async () => ({
    a: (await hook<{ lighting: { adapt: number } }>(page, 'engine.lighting')).lighting.adapt,
    f: (await hook<{ frames: number }>(page, 'engine')).frames,
  });
  let p = await read();
  for (let i = 0; i < 90; i++) {
    await page.waitForTimeout(700);
    const q = await read();
    if (q.f - p.f < 3) continue;
    if (Math.abs(Math.log(q.a / p.a)) < 0.02) return q.a;
    p = q;
  }
  return p.a;
}

/** Canvas pixels only: every element that neither is nor holds the engine canvas is hidden meanwhile. */
async function canvasShot(page: Page, file: string): Promise<void> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file });
  await style.evaluate((n) => (n as HTMLElement).remove());
}

interface RegionRow {
  n: number;
  /** Mean display luminance (sRGB-decoded), game and viewer. */
  dispL: { game: number; viewer: number };
  /** Mean of log2(game / viewer) of the exposed luminance (floored at 1e-4). */
  logMean: number;
}

/**
 * Region table of a game frame against a viewer render, in the page (both PNGs scaled to 640 × 360). Exposed
 * values: the inverse of the game's SDR chain, x / (0.977096 x + 1.465643) then ^(1 / 2.2), per channel
 * (docs/research/lighting.md § SDR display chain).
 */
async function regionTable(
  page: Page,
  gamePng: string,
  viewerPng: string,
  regions: Record<string, Box>,
): Promise<Record<string, RegionRow>> {
  return page.evaluate(
    async ({ game, viewer, regions }) => {
      const W = 640;
      const H = 360;
      const read = async (b64: string) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        // the frames carry gAMA / cICP chunks (bt470bg from the video): read the stored values, as the scorer does
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
          colorSpaceConversion: 'none',
        });
        const cv = new OffscreenCanvas(W, H);
        const ctx = cv.getContext('2d') as OffscreenCanvasRenderingContext2D;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bmp, 0, 0, W, H);
        return ctx.getImageData(0, 0, W, H).data;
      };
      const g = await read(game);
      const v = await read(viewer);
      const s2l = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      const inv = (c: number) => {
        const t = Math.min(0.9999, Math.max(0, c)) ** 2.2;
        return (1.465643 * t) / Math.max(1e-6, 1 - 0.977096 * t);
      };
      const lum = (r: number, gg: number, b: number) => 0.2126 * r + 0.7152 * gg + 0.0722 * b;
      const px = (d: Uint8ClampedArray, i: number) => [
        d[i * 4] / 255,
        d[i * 4 + 1] / 255,
        d[i * 4 + 2] / 255,
      ];
      const out: Record<string, { n: number; dispL: { game: number; viewer: number }; logMean: number }> = {};
      for (const [name, [x0, y0, x1, y1]] of Object.entries(regions)) {
        let n = 0;
        let gd = 0;
        let vd = 0;
        let lr = 0;
        for (let y = y0; y < y1; y++)
          for (let x = x0; x < x1; x++) {
            const i = y * W + x;
            const a = px(g, i);
            const b = px(v, i);
            gd += lum(s2l(a[0]), s2l(a[1]), s2l(a[2]));
            vd += lum(s2l(b[0]), s2l(b[1]), s2l(b[2]));
            const ga = Math.max(1e-4, lum(inv(a[0]), inv(a[1]), inv(a[2])));
            const va = Math.max(1e-4, lum(inv(b[0]), inv(b[1]), inv(b[2])));
            lr += Math.log2(ga / va);
            n++;
          }
        out[name] = { n, dispL: { game: gd / n, viewer: vd / n }, logMean: lr / n };
      }
      return out;
    },
    {
      game: fs.readFileSync(gamePng).toString('base64'),
      viewer: fs.readFileSync(viewerPng).toString('base64'),
      regions,
    },
  );
}

test('interiors against every registered game reference frame', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_67_ROUND');
  const out = process.env.R6_67_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '67', 'spec');
  const framesDir = process.env.R6_67_FRAMES ?? '';
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const shaderErrors: string[] = [];
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-67-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_67_CACHE ? { cacheDir: process.env.R6_67_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  page.on('console', (m) => {
    const t = m.text();
    fs.appendFileSync(consoleFile, `[${m.type()}] ${t}\n`);
    if (/Shader Error|could not link|link failed|VALIDATE_STATUS false/i.test(t))
      shaderErrors.push(t.slice(0, 300));
  });
  await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
  const evidence: Record<string, unknown> = {};
  try {
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false) &&
        (window.__r6test?.isReady('lighting') ?? false),
      undefined,
      { timeout: 1_500_000, polling: 1000 },
    );
    await page.waitForTimeout(3000);
    const only = (process.env.R6_67_ONLY ?? '').split(',').filter(Boolean);
    for (const f of REFERENCE_FRAMES.filter((r) => !only.length || only.includes(r.id))) {
      const t0 = Date.now();
      await hook(page, 'engine.loadWorld', f.world);
      await page.waitForFunction(() => window.__r6test?.isReady('lighting') ?? false, undefined, {
        timeout: 600_000,
      });
      const loadMs = Date.now() - t0;
      await page.waitForTimeout(8000); // textures stream in
      await page.evaluate(() => {
        const pc = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        pc.pause();
        pc.seek(5);
        pc.setCameraMode('free' as never);
      });
      await hook(page, 'engine.setCamera', f.pose);
      await page.waitForTimeout(2500);
      await hook(page, 'lighting.near', f.near);
      await hook(page, 'engine.tune', { reset: 1 });
      const adapt = await settle(page, 1200);
      const shot = path.join(out, `${f.id}-cur.png`);
      await canvasShot(page, shot);
      const lighting = await hook<{ lighting: { ev?: { metered: number; adapted: number } } }>(
        page,
        'engine.lighting',
      );
      const row: Record<string, unknown> = { loadMs, adapt, ev: lighting.lighting.ev };
      const game = framesDir ? path.join(framesDir, `${f.id}.png`) : '';
      const video = path.join(process.env.R6_GAME_DIR ?? '', 'videos', 'ui', f.video);
      if (game && !fs.existsSync(game) && process.env.R6_GAME_DIR && fs.existsSync(video)) {
        fs.mkdirSync(framesDir, { recursive: true });
        fs.writeFileSync(game, await decodeHubFrame(page, video, f.timeS));
      }
      const hasGame = !!game && fs.existsSync(game);
      if (hasGame) {
        const table = await regionTable(page, game, shot, f.regions);
        fs.writeFileSync(path.join(out, `${f.id}-regions.json`), JSON.stringify(table, null, 1));
        row.regions = Object.fromEntries(
          Object.entries(table).map(([k, r]) => [k, Number(r.logMean.toFixed(2))]),
        );
        for (const r of Object.values(table)) {
          expect(Number.isFinite(r.logMean)).toBe(true);
          expect(Math.abs(r.logMean)).toBeLessThan(6);
        }
        // the whole frame stays within the gaps measured on the full-range frames (+0.92 / +1.25 / +0.96 EV;
        // docs/research/lighting.md § Contrast, § Level)
        expect(Math.abs(table.frame.logMean)).toBeLessThan(1.5);
      }
      expect(await canvasNonBlank(page)).toBe(true);
      const variants: Record<string, unknown> = {};
      for (const [name, opts] of Object.entries(EXP)) {
        const { tune, ...exp } = opts as { tune?: Record<string, number> } & Record<string, unknown>;
        // a `reset` call takes no other options: reset first, then switch
        await hook(page, 'engine.experiment', { reset: true });
        await hook(page, 'engine.experiment', exp);
        await hook(page, 'engine.tune', { reset: 1, ...(tune ?? {}) });
        const vAdapt = await settle(page, 1200);
        const vShot = path.join(out, `${f.id}-${name}.png`);
        await canvasShot(page, vShot);
        const v: Record<string, unknown> = {
          adapt: vAdapt,
          ev: (await hook<{ lighting: { ev?: unknown } }>(page, 'engine.lighting')).lighting.ev,
        };
        if (hasGame) {
          const t = await regionTable(page, game, vShot, f.regions);
          fs.writeFileSync(path.join(out, `${f.id}-${name}-regions.json`), JSON.stringify(t, null, 1));
          v.regions = Object.fromEntries(
            Object.entries(t).map(([k, r]) => [k, Number(r.logMean.toFixed(2))]),
          );
        }
        variants[name] = v;
      }
      if (Object.keys(EXP).length) {
        await hook(page, 'engine.experiment', { reset: true });
        await hook(page, 'engine.tune', { reset: 1 });
        row.variants = variants;
      }
      evidence[f.id] = row;
    }
    fs.writeFileSync(
      path.join(out, 'evidence.json'),
      JSON.stringify({ shaderErrors, frames: evidence }, null, 1),
    );
    expect(shaderErrors).toEqual([]);
  } finally {
    await app.close();
  }
});
