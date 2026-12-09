/**
 * Unit 70 — interior light: the probe lookup biases and the reflection lookup (docs/units/70-interior-light.md).
 *
 * Mock (always): the two tune keys reach the lighting rig (`giBias`, `specRough`), the hooked map shaders
 * still compile and link with both settings, and the canvas renders. Mock scenes carry no GI, so the
 * pixels do not change; the real part measures that.
 *
 * Real (R6_REAL=1 + R6_70_ROUND=<.rec> [+ R6_70_CACHE=<copy of an asset cache>] [+ R6_70_FRAMES=<dir>]):
 * per registered hub frame (unit 62 / 67 poses), the shipped settings (`cur`), unit 69's ones (`legacy`:
 * `giBias: 0, specRough: 0.6`), R at every roughness (`specR`) and unit 60's exposure key (`key60`: look switch
 * `hubKey` off, docs/research/lighting.md § Level) are rendered at the frame's pose after the eye adaptation settles. With the
 * game frame present (`<id>.png` in R6_70_FRAMES; a missing one is decoded full range from the install's hub
 * video, `hubFrame.ts`) it writes `<id>-regions.json`: per region and variant, log2(game / viewer)
 * of the exposed luminance (the inverse of the game's SDR chain on both displays, 640 × 360).
 * Output: R6_70_OUT or %TEMP%\r6-e2e\70\spec\ (never commit it).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';
import { decodeHubFrame, HUB_VIDEOS } from './hubFrame';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_70_ROUND ?? '';

type V3 = [number, number, number];
type Box = [number, number, number, number];

interface Frame {
  id: string;
  world: string;
  pose: { eye: V3; q: [number, number, number, number]; fovDeg: number };
  near: number;
  regions: Record<string, Box>;
}

/** The registered hub frames (poses and regions from units 62 and 67, at 640 × 360). */
const FRAMES: Frame[] = [
  {
    id: 'ch-garage',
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
    id: 'kanal-control',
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
    id: 'fortress-hammam',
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
];

/**
 * `cur` = the shipped settings; `legacy` = unit 69's (unit 38's fixed probe bias); `specR` = the untaken option
 * of reflecting along R at every roughness, as the game does (docs/units/70-interior-light.md).
 */
const VARIANTS: Record<string, Record<string, number>> = {
  cur: {},
  legacy: { giBias: 0, specRough: 0.6 },
  specR: { giBias: 1, specRough: 1.01 },
  key60: {},
};
/** Look switches per variant (`engine.experiment({ look })`): `key60` is unit 60's exposure key (§ Level). */
const VARIANT_LOOK: Record<string, Record<string, boolean>> = { key60: { hubKey: false } };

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

interface Tune {
  giBias: number;
  specRough: number;
}
const tuneOf = async (page: Page) =>
  (await hook<{ lighting: { tune: Tune } }>(page, 'engine.lighting')).lighting.tune;

test('the probe-bias and reflection-lookup tune keys reach the rig and the shaders', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({ screen: 'player', paused: true, seek: 30, view: 'follow3p' });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map', 90_000);
    await waitForFeature(page, 'lighting', 30_000);
    await hook(page, 'engine.setQuality', 'high');
    const def = await tuneOf(page);
    expect(def.giBias).toBe(1);
    expect(def.specRough).toBe(0.6);
    for (const [name, t] of Object.entries({
      legacy: { giBias: 0, specRough: 0.6 },
      specR: { giBias: 1, specRough: 1.01 },
      cur: { reset: 1 },
    })) {
      await hook(page, 'engine.tune', t);
      await page.waitForTimeout(1500);
      const now = await tuneOf(page);
      if (name === 'legacy') expect(now).toMatchObject({ giBias: 0, specRough: 0.6 });
      else if (name === 'specR') expect(now).toMatchObject({ giBias: 1, specRough: 1.01 });
      else expect(now).toMatchObject({ giBias: def.giBias, specRough: def.specRough });
      expect(await canvasNonBlank(page)).toBe(true);
      await shot(page, '70-interior-light', `mock-${name}`);
    }
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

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

/**
 * Mean log2(game / viewer) of the exposed luminance per region, in the page (PNGs scaled to 640 × 360; the
 * inverse of x / (0.977096 x + 1.465643), ^(1 / 2.2), per channel: docs/research/lighting.md § SDR display
 * chain). Several viewer renders against one game frame.
 */
async function regionLog2(
  page: Page,
  gamePng: string,
  viewerPngs: Record<string, string>,
  regions: Record<string, Box>,
): Promise<Record<string, Record<string, number>>> {
  return page.evaluate(
    async ({ game, viewers, regions }) => {
      const W = 640;
      const H = 360;
      const read = async (b64: string) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        // video frames carry gAMA / cICP chunks: read the stored values
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
          colorSpaceConversion: 'none',
        });
        const cv = new OffscreenCanvas(W, H);
        const ctx = cv.getContext('2d') as OffscreenCanvasRenderingContext2D;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bmp, 0, 0, W, H);
        const d = ctx.getImageData(0, 0, W, H).data;
        const inv = (c: number) => {
          const t = Math.min(0.9999, Math.max(0, c / 255)) ** 2.2;
          return (1.465643 * t) / Math.max(1e-6, 1 - 0.977096 * t);
        };
        const L = new Float32Array(W * H);
        for (let i = 0; i < W * H; i++)
          L[i] = Math.log2(
            Math.max(1e-4, 0.2126 * inv(d[i * 4]) + 0.7152 * inv(d[i * 4 + 1]) + 0.0722 * inv(d[i * 4 + 2])),
          );
        return L;
      };
      const g = await read(game);
      const out: Record<string, Record<string, number>> = {};
      for (const [vn, b64] of Object.entries(viewers)) {
        const v = await read(b64);
        out[vn] = {};
        for (const [name, [x0, y0, x1, y1]] of Object.entries(regions)) {
          let s = 0;
          let n = 0;
          for (let y = y0; y < y1; y++)
            for (let x = x0; x < x1; x++) {
              s += g[y * W + x] - v[y * W + x];
              n++;
            }
          out[vn][name] = s / n;
        }
      }
      return out;
    },
    {
      game: fs.readFileSync(gamePng).toString('base64'),
      viewers: Object.fromEntries(
        Object.entries(viewerPngs).map(([k, f]) => [k, fs.readFileSync(f).toString('base64')]),
      ),
      regions,
    },
  );
}

test('registered hub frames: shipped vs legacy probe lookups', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_70_ROUND');
  const out = process.env.R6_70_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '70', 'spec');
  const framesDir = process.env.R6_70_FRAMES ?? '';
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const shaderErrors: string[] = [];
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-70-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_70_CACHE ? { cacheDir: process.env.R6_70_CACHE } : {}),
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
    for (const f of FRAMES) {
      await hook(page, 'engine.loadWorld', f.world);
      await page.waitForFunction(() => window.__r6test?.isReady('lighting') ?? false, undefined, {
        timeout: 600_000,
      });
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
      const shots: Record<string, string> = {};
      const row: Record<string, unknown> = {};
      for (const [vn, t] of Object.entries(VARIANTS)) {
        // a `reset` call takes no other options: reset first, then switch
        await hook(page, 'engine.experiment', { reset: true });
        if (VARIANT_LOOK[vn]) await hook(page, 'engine.experiment', { look: VARIANT_LOOK[vn] });
        await hook(page, 'engine.tune', { reset: 1, ...t });
        const adapt = await settle(page, 1200);
        shots[vn] = path.join(out, `${f.id}-${vn}.png`);
        await canvasShot(page, shots[vn]);
        const st = await hook<{ lighting: { ev?: { metered: number; adapted: number } } }>(
          page,
          'engine.lighting',
        );
        row[vn] = { adapt, ev: st.lighting.ev };
        expect(await canvasNonBlank(page)).toBe(true);
      }
      await hook(page, 'engine.experiment', { reset: true });
      await hook(page, 'engine.tune', { reset: 1 });
      const game = framesDir ? path.join(framesDir, `${f.id}.png`) : '';
      const hub = HUB_VIDEOS[f.id];
      const video = path.join(process.env.R6_GAME_DIR ?? '', 'videos', 'ui', hub?.video ?? '');
      if (game && hub && !fs.existsSync(game) && process.env.R6_GAME_DIR && fs.existsSync(video)) {
        fs.mkdirSync(framesDir, { recursive: true });
        fs.writeFileSync(game, await decodeHubFrame(page, video, hub.timeS));
      }
      if (game && fs.existsSync(game)) {
        const table = await regionLog2(page, game, shots, f.regions);
        fs.writeFileSync(path.join(out, `${f.id}-regions.json`), JSON.stringify(table, null, 1));
        row.regions = Object.fromEntries(
          Object.entries(table).map(([vn, r]) => [
            vn,
            Object.fromEntries(Object.entries(r).map(([k, x]) => [k, Number(x.toFixed(2))])),
          ]),
        );
        for (const r of Object.values(table))
          for (const x of Object.values(r)) expect(Number.isFinite(x)).toBe(true);
        // the whole frame stays within the gaps measured before the unit (+0.14 / +0.11 / +0.82 EV)
        expect(Math.abs(table.cur.frame)).toBeLessThan(1.5);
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
