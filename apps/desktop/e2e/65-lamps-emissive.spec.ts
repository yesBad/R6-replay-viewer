/**
 * Unit 65 — every lamp the game lights, emissive from the material data (real data only).
 *
 *   R6_REAL=1 R6_65_ROUND=<Clubhouse .rec> R6_65_CACHE=<copy of an asset cache> [R6_65_OUT=<dir>]
 *   bun run --cwd apps/desktop e2e 65-lamps-emissive.spec.ts
 *
 * At unit 62's registered Clubhouse garage pose (`y10s2_hub_core_playgo.webm`, 5.0 s; Clubhouse
 * 407193663917, replay t 5 s, `lighting.near` 2):
 *
 * - Lamps: the pool draws every frustum candidate (no global cap below `MAX_FRAME_LIGHTS`), the clustered
 *   lists stay within the per-cluster cap, and the stair-wall bulbs 407193719254 / 407193719260 (dropped by
 *   the old 16-light cap) are drawn.
 * - Emissive (unit 66): every map emissive has its exposure-compensated term. Materials with a scene strength
 *   (weight A0−53 × scene factor A0−45 > 0, e.g. the window card mat524) add a scene-referred term × the
 *   exposure per game HDR unit (gain.x = adapt · 2^−expoScale). `emissiveScene: 0` turns that term off.
 * - HDR shares against the `emissive: 0` and `lamps: 0` variants: the window card's emissive (both modes) and
 *   the lamps on the stair wall.
 * - Frame cost: `engine.profile` over 120 frames with and without the lamps (draws, CPU / GPU ms, pool lights).
 *
 * Writes `<out>/ch-{cur,emis0,lamps0,comp,comp0}.png` (+ `.hdr.json`), `pool.json` and `evidence.json`. Console shader /
 * link errors fail the test. Output: R6_65_OUT or %TEMP%\r6-e2e\65\shots\ (never commit it: replay renders
 * show player names).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_65_ROUND ?? '';

/** Unit 62's registration of the garage frame (PnP fit, 3 px residual). */
const POSE = {
  eye: [-61.1962, 77.0876, 1.5838],
  q: [-0.002222, 0.005162, 0.958987, -0.283394],
  fovDeg: 44.648,
};
const STAIR_SPOTS = ['407193719254', '407193719260'];
/** Region boxes in the 640 × 360 HDR read-back (unit 62's `ch-regions.json`). */
const WINDOW: Box = [200, 2, 300, 34];
const STAIR_WALL: Box = [580, 70, 635, 150];
const HDR: [number, number] = [640, 360];

type Box = [number, number, number, number];
interface Hdr {
  w: number;
  h: number;
  tag: number;
  rgb: number[];
}
interface PoolEntry {
  uid: string;
  picked: boolean;
}
interface ClusterStats {
  lights: number;
  frameDropped: number;
  clusterDropped: number;
  maxPerCluster: number;
  meanPerCluster: number;
  ms: number;
}
interface PoolStats {
  candidates: number;
  active: number;
  perCluster: number;
  clusters: ClusterStats;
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

async function canvasShot(page: Page, file: string): Promise<void> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file });
  await style.evaluate((n) => (n as HTMLElement).remove());
}

/** Mean HDR luminance (GI units) over a box. */
function boxL(h: Hdr, [x0, y0, x1, y1]: Box): number {
  let s = 0;
  let n = 0;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      const i = (y * h.w + x) * 3;
      s += 0.2126 * h.rgb[i] + 0.7152 * h.rgb[i + 1] + 0.0722 * h.rgb[i + 2];
      n++;
    }
  return s / Math.max(1, n);
}

test('lamps and emissive at the registered Clubhouse frame', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_65_ROUND (Clubhouse)');
  const out = process.env.R6_65_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '65', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const shaderErrors: string[] = [];
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-65-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_65_CACHE ? { cacheDir: process.env.R6_65_CACHE } : {}),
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
      pc.seek(5);
      pc.setCameraMode('free' as never);
    });
    await hook(page, 'engine.setCamera', POSE);
    await page.waitForTimeout(5000);
    await hook(page, 'lighting.near', 2);

    const shots: Record<string, { adapt: number; hdr: Hdr; lighting: { emissiveGain: [number, number] } }> =
      {};
    const variants = {
      cur: {},
      emis0: { emissive: 0 },
      lamps0: { lamps: 0 },
      comp: { emissiveScene: 0 },
      comp0: { emissiveScene: 0, emissive: 0 },
    };
    for (const [name, tune] of Object.entries(variants)) {
      await hook(page, 'engine.tune', { reset: 1, ...tune });
      const adapt = await settle(page, 1500);
      await canvasShot(page, path.join(out, `ch-${name}.png`));
      const hdr = await hook<Hdr>(page, 'post.hdr', { w: HDR[0], h: HDR[1] });
      fs.writeFileSync(
        path.join(out, `ch-${name}.hdr.json`),
        JSON.stringify({ ...hdr, rgb: hdr.rgb.map((v) => Number(v.toPrecision(5))) }),
      );
      shots[name] = {
        adapt,
        hdr,
        lighting: (await hook<{ lighting: { emissiveGain: [number, number] } }>(page, 'engine.lighting'))
          .lighting,
      };
    }

    // the pool and the clusters at the shipped settings
    await hook(page, 'engine.tune', { reset: 1 });
    await settle(page, 1500);
    const pool = await hook<PoolEntry[]>(page, 'lighting.pool');
    const clusters = (await hook<PoolStats>(page, 'lighting.clusters')).clusters;
    const lit = await hook<{
      lighting: {
        adapt: number;
        emissiveGain: [number, number];
        tune: { expoScale: number };
        pool: PoolStats;
      };
    }>(page, 'engine.lighting');
    fs.writeFileSync(path.join(out, 'pool.json'), JSON.stringify({ pool, clusters }, null, 1));

    // frame cost with and without the lamps
    const profile: Record<string, unknown> = {};
    for (const [name, tune] of Object.entries({ lamps: {}, lamps0: { lamps: 0 } })) {
      await hook(page, 'engine.tune', { reset: 1, ...tune });
      await page.waitForTimeout(1500);
      const p = await hook<Record<string, unknown>>(page, 'engine.profile', { frames: 120 });
      const s = await hook<{ drawCalls: number; triangles: number }>(page, 'engine');
      profile[name] = {
        drawCalls: p.drawCalls ?? s.drawCalls,
        triangles: p.triangles ?? s.triangles,
        interval: p.interval,
        cpuTotal: p.cpuTotal,
        gpuTotal: p.gpuTotal,
        lights: (await hook<PoolStats>(page, 'lighting.clusters')).clusters.lights,
      };
    }
    await hook(page, 'engine.tune', { reset: 1 });

    const L = (v: string, b: Box) => boxL(shots[v].hdr, b);
    const evidence = {
      shaderErrors,
      adapt: lit.lighting.adapt,
      emissiveGain: lit.lighting.emissiveGain,
      pool: lit.lighting.pool,
      clusters,
      stairSpots: STAIR_SPOTS.map((uid) => pool.find((p) => p.uid === uid) ?? null),
      windowEmissiveShare: 1 - L('emis0', WINDOW) / L('cur', WINDOW),
      windowEmissiveShareComp: 1 - L('comp0', WINDOW) / L('comp', WINDOW),
      compGain: shots.comp.lighting.emissiveGain,
      stairWallLampShare: 1 - L('lamps0', STAIR_WALL) / L('cur', STAIR_WALL),
      profile,
    };
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 1));

    expect(shaderErrors).toEqual([]);
    // every frustum candidate is drawn (the old pool kept 16)
    expect(lit.lighting.pool.candidates).toBeGreaterThan(16);
    expect(lit.lighting.pool.active).toBe(lit.lighting.pool.candidates);
    expect(clusters.frameDropped).toBe(0);
    expect(clusters.maxPerCluster).toBeLessThanOrEqual(lit.lighting.pool.perCluster);
    for (const s of evidence.stairSpots) expect(s?.picked).toBe(true);
    // default: the scene-referred term × the exposure per game HDR unit; emissiveScene 0: compensated only
    const gain = lit.lighting.adapt * 2 ** -lit.lighting.tune.expoScale;
    expect(Math.abs(lit.lighting.emissiveGain[0] / gain - 1)).toBeLessThan(0.05);
    expect(lit.lighting.emissiveGain[1]).toBe(1);
    expect(evidence.compGain).toEqual([0, 1]);
    // the window card (scene-referred by its data) dominates its region by default and still emits with the
    // term off; the lamps reach the stair wall (unit 65 measured about 0.95, 0.1 and 0.20)
    expect(evidence.windowEmissiveShare).toBeGreaterThan(0.8);
    expect(evidence.windowEmissiveShareComp).toBeGreaterThan(0.03);
    expect(evidence.stairWallLampShare).toBeGreaterThan(0.05);
  } finally {
    await app.close();
  }
});
