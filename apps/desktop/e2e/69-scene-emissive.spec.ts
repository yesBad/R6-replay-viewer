/**
 * Unit 69 — scene-referred emissive from the GI bake.
 *
 *   bun run --cwd apps/desktop e2e 69-scene-emissive.spec.ts                     (mock check)
 *   R6_REAL=1 R6_69_ROUND=<Outback R02 .rec> R6_69_CACHE=<copy of an asset cache> [R6_69_OUT=<dir>]
 *
 * Mock: the emissive exposure uniform is unit 66's (gain.x = adapt · 2^−expoScale, gain.y = 1) and
 * `emissiveScene: 0` turns the scene-referred term off; no console errors.
 *
 * Real (Outback R02, fpv, t 132 s, paused): the vending machine (material 418305024722, weight 1, scene
 * factor 0.1) carries `emissiveSceneBaked` from the MapScene build. Variants `cur` and `es0`
 * (`emissiveScene: 0`) are saved with their HDR read-back; the panel is where the scene term dominates
 * (HDR cur > 3 × es0). Its display luminance, saturation and clipped share go to `evidence.json`.
 * Bounds are judgement calls around the measured states (docs/units/69-scene-emissive.md): unit 66 drew this
 * panel clipped white (display L 0.90, 84 % clipped, saturation 0.14); unit 69 draws it at L 0.60, 0.1 %
 * clipped, saturation 0.37; compensated only (es0) it is L 0.09.
 *
 * Output: R6_69_OUT or %TEMP%\r6-e2e\69\shots\ (never commit it: replay renders show player names).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_69_ROUND ?? '';
const CACHE = process.env.R6_69_CACHE ?? '';
const OUTBACK = '441825219764';
const VENDING = '418305024722';
const HDR: [number, number] = [640, 360];

interface Hdr {
  w: number;
  h: number;
  rgb: number[];
}
interface Lit {
  lighting: { adapt: number; emissiveGain: [number, number]; tune: { expoScale: number } };
}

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
    a: (await hook<Lit>(page, 'engine.lighting')).lighting.adapt,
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

async function canvasShot(page: Page, file: string): Promise<void> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file });
  await style.evaluate((n) => (n as HTMLElement).remove());
}

const lumOf = (rgb: number[], i: number) => 0.2126 * rgb[i] + 0.7152 * rgb[i + 1] + 0.0722 * rgb[i + 2];
const lin = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/** Display stats of a canvas PNG over an HDR-resolution mask (nearest HDR pixel per PNG pixel). */
function panelStats(png: PNG, mask: Uint8Array, w: number, h: number) {
  let n = 0;
  let L = 0;
  let sat = 0;
  let clip = 0;
  let all = 0;
  for (let y = 0; y < png.height; y++)
    for (let x = 0; x < png.width; x++) {
      const i = (y * png.width + x) * 4;
      const r = png.data[i];
      const g = png.data[i + 1];
      const b = png.data[i + 2];
      const l = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      all += l;
      const mx = Math.floor((x / png.width) * w);
      const my = Math.floor((y / png.height) * h);
      if (!mask[my * w + mx]) continue;
      n++;
      L += l;
      const hi = Math.max(r, g, b);
      const lo = Math.min(r, g, b);
      sat += hi > 0 ? (hi - lo) / hi : 0;
      if (hi >= 250) clip++;
    }
  return {
    pixels: n,
    share: n / (png.width * png.height),
    meanL: n ? L / n : 0,
    saturation: n ? sat / n : 0,
    clipped: n ? clip / n : 0,
    frameMeanL: all / (png.width * png.height),
  };
}

test('scene emissive: exposure uniform and the scene-term switch (mock)', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 30,
    view: 'fpv',
  });
  try {
    for (const f of ['engine', 'map']) await waitForFeature(app.page, f);
    await app.page.waitForTimeout(1500);
    const on = (await hook<Lit>(app.page, 'engine.lighting')).lighting;
    expect(on.emissiveGain[1]).toBe(1);
    expect(Math.abs(on.emissiveGain[0] / (on.adapt * 2 ** -on.tune.expoScale) - 1)).toBeLessThan(0.05);
    await hook(app.page, 'engine.tune', { reset: 1, emissiveScene: 0 });
    await app.page.waitForTimeout(500);
    expect((await hook<Lit>(app.page, 'engine.lighting')).lighting.emissiveGain).toEqual([0, 1]);
    await hook(app.page, 'engine.tune', { reset: 1 });
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('scene emissive: the Outback vending machine from the GI bake (real data)', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1, R6_69_ROUND (Outback R02) and R6_69_CACHE');
  const out = process.env.R6_69_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '69', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const shaderErrors: string[] = [];
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-69-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: 2, autoExtract: true, ...(CACHE ? { cacheDir: CACHE } : {}) },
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
    await page.waitForTimeout(15_000); // textures stream in
    await page.evaluate(() => {
      const pc = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
      pc.pause();
      pc.seek(132);
      pc.setCameraMode('fpv' as never);
    });
    await page.waitForTimeout(2500);

    const shots: Record<string, { hdr: Hdr; png: PNG; adapt: number; gain: [number, number] }> = {};
    for (const [name, tune] of Object.entries({ cur: {}, es0: { emissiveScene: 0 } })) {
      await hook(page, 'engine.tune', { reset: 1, ...tune });
      const adapt = await settle(page, 1500);
      const file = path.join(out, `ob-fpv-132-${name}.png`);
      await canvasShot(page, file);
      const hdr = await hook<Hdr>(page, 'post.hdr', { w: HDR[0], h: HDR[1] });
      fs.writeFileSync(
        path.join(out, `ob-fpv-132-${name}.hdr.json`),
        JSON.stringify({ ...hdr, rgb: hdr.rgb.map((v) => Number(v.toPrecision(5))) }),
      );
      const gain = (await hook<Lit>(page, 'engine.lighting')).lighting.emissiveGain;
      shots[name] = { hdr, png: PNG.sync.read(fs.readFileSync(file)), adapt, gain };
    }
    await hook(page, 'engine.tune', { reset: 1 });

    // the panel: where the scene-referred term dominates the HDR frame
    const { w, h } = shots.cur.hdr;
    const mask = new Uint8Array(w * h);
    let maskN = 0;
    let hdrCur = 0;
    let hdrEs0 = 0;
    for (let p = 0; p < w * h; p++) {
      const a = lumOf(shots.cur.hdr.rgb, p * 3);
      const b = lumOf(shots.es0.hdr.rgb, p * 3);
      if (a > 3 * b && a > 1e-4) {
        mask[p] = 1;
        maskN++;
        hdrCur += a;
        hdrEs0 += b;
      }
    }
    const manifestFile = CACHE ? path.join(CACHE, 'mapscene', OUTBACK, 'manifest.json') : '';
    const manifest =
      manifestFile && fs.existsSync(manifestFile)
        ? (JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as {
            materials: { uid?: string; emissiveSceneStrength?: number; emissiveSceneBaked?: number }[];
          })
        : undefined;
    const vending = manifest?.materials.find((m) => m.uid === VENDING);
    const evidence = {
      shaderErrors,
      vending: vending
        ? {
            emissiveSceneStrength: vending.emissiveSceneStrength,
            emissiveSceneBaked: vending.emissiveSceneBaked,
          }
        : null,
      adapt: shots.cur.adapt,
      gain: shots.cur.gain,
      mask: { pixels: maskN, share: maskN / (w * h) },
      panelHdr: { cur: maskN ? hdrCur / maskN : 0, es0: maskN ? hdrEs0 / maskN : 0 },
      cur: panelStats(shots.cur.png, mask, w, h),
      es0: panelStats(shots.es0.png, mask, w, h),
    };
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 1));

    expect(shaderErrors).toEqual([]);
    // the build measured the vending machine in the bake (unit 69: 0.0234 GI units per unit colour × texture)
    expect(vending?.emissiveSceneBaked).toBeGreaterThan(0.005);
    expect(vending?.emissiveSceneBaked).toBeLessThan(0.1);
    // the panel is in view and still glows through its scene term …
    expect(evidence.mask.share).toBeGreaterThan(0.002);
    expect(evidence.cur.meanL).toBeGreaterThan(1.5 * evidence.es0.meanL);
    // … without clipping to white: its artwork keeps colour (unit 66: 84 % clipped, saturation 0.14)
    expect(evidence.cur.clipped).toBeLessThan(0.5);
    expect(evidence.cur.saturation).toBeGreaterThan(0.15);
  } finally {
    await app.close();
  }
});
