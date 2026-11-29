/**
 * Unit 53 — lighting against in-engine game frames (real data only).
 *
 *   R6_REAL=1 R6_53_ROUND=<.rec> R6_53_CACHE=<copy of an asset cache> [R6_53_OUT=<dir>]
 *   [R6_53_REFS=<refs.json>]     batch: render every reference view of the file, then exit
 *   [R6_53_WORKBENCH=1]          interactive: run command files dropped into <out>/cmd/ until `{"quit":1}`
 *   [R6_53_SIZE=1600x900]
 *   bun run --cwd apps/desktop e2e 53-lighting-reference.spec.ts
 *
 * A command / reference is
 *   { "id": "name", "world": "<worldId>" | "round", "t": 5, "view": "free", "quality": "high",
 *     "pose": { "eye": [x,y,z], "target": [x,y,z] | "q": [x,y,z,w], "fovDeg": 50 },
 *     "variants": { "<name>": { <engine.tune params> } }, "hdr": [160, 90], "waitMs": 3000,
 *     "experiment": { <engine.experiment params> }, "settle": false,
 *     "calls": [["engine.raycast", [x,y,z], [dx,dy,dz]]], "pickAt": [[u, v]], "noShots": true }
 * Per variant it saves `<id>-<variant>.png` (canvas only, HUD hidden, after the eye adaptation settled),
 * and, with `hdr`, the HDR frame (scene radiance in GI units, `post.hdr`) as `<id>-<variant>.hdr.json`,
 * plus `engine.lighting` stats in `<id>.json`. `world` (default: the previous command's) loads another world's map scene under the open round
 * (`engine.loadWorld`): maps without a replay (the game's hub videos) can be framed. The game frames and
 * the comparison live outside the app (docs/units/53-lighting-reference.md). Console shader / link errors
 * fail the test. Output: R6_53_OUT or %TEMP%\r6-e2e\53\shots\<round>\ (never commit it).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_53_ROUND ?? '';

interface Command {
  id: string;
  world?: string;
  t?: number;
  view?: string;
  quality?: string;
  pose?: { eye: number[]; target?: number[]; q?: number[]; fovDeg?: number } | null;
  variants?: Record<string, Record<string, number>>;
  hdr?: [number, number];
  waitMs?: number;
  /** false: no adaptation settle before the shots (pose searches); default true. */
  settle?: boolean;
  experiment?: Record<string, unknown>;
  bench?: number;
  /** Test hooks to call after the pose (e.g. ["engine.raycast", origin, dir]); results in `calls`. */
  calls?: [string, ...unknown[]][];
  /** Unit 60: test hooks called after each variant has settled; results in that shot's `calls`. */
  shotCalls?: [string, ...unknown[]][];
  /** Canvas-relative points (0..1) to `engine.pick` after the pose; results in `picks`. */
  pickAt?: [number, number][];
  /** Skip the screenshots (calls only). */
  noShots?: boolean;
  quit?: number;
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

/** Until `lighting.adapt` changes by < 2 % over 0.7 s (after `minMs`, at most ~20 s). */
async function settle(page: Page, minMs: number): Promise<number> {
  await page.waitForTimeout(minMs);
  // stable over rendered frames, not wall time: a loaded GPU renders ~1 fps, and an unchanged value
  // between two polls without a frame between them says nothing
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

async function run(page: Page, out: string, c: Command, state: { world: string }): Promise<unknown> {
  const res: Record<string, unknown> = { id: c.id };
  if (c.quality) res.quality = await hook(page, 'engine.setQuality', c.quality);
  const world = c.world ?? state.world;
  if (world !== state.world) {
    const t0 = Date.now();
    res.map = await hook(page, 'engine.loadWorld', world === 'round' ? null : world);
    await page.waitForFunction(() => window.__r6test?.isReady('lighting') ?? false, undefined, {
      timeout: 300_000,
    });
    res.loadMs = Date.now() - t0;
    state.world = world;
    await page.waitForTimeout(8000); // textures stream in
  }
  if (c.experiment) res.experiment = await hook(page, 'engine.experiment', c.experiment);
  await page.evaluate(
    ([tt, vv]) => {
      const pc = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
      pc.pause();
      pc.seek(tt as number);
      pc.setCameraMode(vv as never);
    },
    [c.t ?? 5, c.view ?? 'free'] as const,
  );
  if (c.pose !== undefined) res.camera = await hook(page, 'engine.setCamera', c.pose);
  await page.waitForTimeout(c.waitMs ?? 2500);
  if (c.calls) {
    const out: unknown[] = [];
    for (const [name, ...args] of c.calls) out.push(await hook(page, name, ...args));
    res.calls = out;
  }
  if (c.pickAt) {
    const box = await page.locator('[data-testid="engine-canvas"]').boundingBox();
    const picks: unknown[] = [];
    for (const [u, v] of c.pickAt)
      picks.push(box ? await hook(page, 'engine.pick', box.x + u * box.width, box.y + v * box.height) : null);
    res.picks = picks;
  }
  const variants = c.noShots ? {} : (c.variants ?? { cur: {} });
  const shots: Record<string, unknown> = {};
  for (const [name, tune] of Object.entries(variants)) {
    await hook(page, 'engine.tune', { reset: 1, ...tune });
    const adapt =
      c.settle === false
        ? (await hook<{ lighting: { adapt: number } }>(page, 'engine.lighting')).lighting.adapt
        : await settle(page, 1200);
    await canvasShot(page, path.join(out, `${c.id}-${name}.png`));
    const shot: Record<string, unknown> = { adapt, lighting: await hook(page, 'engine.lighting') };
    if (c.hdr) {
      const h = await hook<{ w: number; h: number; tag: number; rgb: number[] } | null>(page, 'post.hdr', {
        w: c.hdr[0],
        h: c.hdr[1],
      });
      if (h) {
        fs.writeFileSync(
          path.join(out, `${c.id}-${name}.hdr.json`),
          JSON.stringify({ ...h, rgb: h.rgb.map((v) => Number(v.toPrecision(5))) }),
        );
        shot.hdr = { w: h.w, h: h.h, tag: h.tag };
      }
    }
    if (c.bench) shot.bench = await hook(page, 'engine.bench', { frames: c.bench });
    if (c.shotCalls) {
      const out: unknown[] = [];
      for (const [name, ...args] of c.shotCalls) out.push(await hook(page, name, ...args));
      shot.calls = out;
    }
    shots[name] = shot;
  }
  await hook(page, 'engine.tune', { reset: 1 });
  res.shots = shots;
  fs.writeFileSync(path.join(out, `${c.id}.json`), JSON.stringify(res, null, 1));
  return res;
}

test('lighting against in-engine game frames', async () => {
  test.setTimeout(14_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_53_ROUND');
  const out =
    process.env.R6_53_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '53', 'shots', path.basename(ROUND, '.rec'));
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const shaderErrors: string[] = [];
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-53-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_53_CACHE ? { cacheDir: process.env.R6_53_CACHE } : {}),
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
  const [w, h] = (process.env.R6_53_SIZE ?? '1600x900').split('x').map(Number);
  await page.setViewportSize({ width: w, height: h }).catch(() => {});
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
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    await page.waitForTimeout(3000);
    const state = { world: 'round' };
    const results: unknown[] = [];
    if (process.env.R6_53_REFS) {
      const refs = JSON.parse(fs.readFileSync(process.env.R6_53_REFS, 'utf8')) as Command[];
      for (const c of refs) results.push(await run(page, out, c, state));
    }
    if (process.env.R6_53_WORKBENCH === '1') {
      const dir = path.join(out, 'cmd');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(out, 'workbench.ready'), String(Date.now()));
      for (let idle = 0; idle < 7200; idle++) {
        const files = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .sort();
        if (!files.length) {
          await page.waitForTimeout(1000);
          continue;
        }
        idle = 0;
        const f = path.join(dir, files[0]);
        const cmds = JSON.parse(fs.readFileSync(f, 'utf8')) as Command | Command[];
        fs.renameSync(f, `${f}.taken`);
        let quit = false;
        for (const c of Array.isArray(cmds) ? cmds : [cmds]) {
          if (c.quit) {
            quit = true;
            break;
          }
          try {
            results.push(await run(page, out, c, state));
          } catch (e) {
            fs.writeFileSync(path.join(out, `${c.id}.error.txt`), String((e as Error).stack ?? e));
          }
        }
        fs.renameSync(`${f}.taken`, `${f}.done`);
        if (quit) break;
      }
    }
    fs.writeFileSync(
      path.join(out, 'evidence.json'),
      JSON.stringify({ shaderErrors, results: results.length }, null, 1),
    );
    expect(shaderErrors).toEqual([]);
  } finally {
    await app.close();
  }
});
