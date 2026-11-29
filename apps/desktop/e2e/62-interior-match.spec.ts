/**
 * Unit 62 — interiors against registered in-engine game frames (real data only).
 *
 *   R6_REAL=1 R6_62_ROUND=<.rec> R6_62_CACHE=<copy of an asset cache> [R6_62_OUT=<dir>]
 *   [R6_62_REFS=<refs.json>]     batch: run every command of the file, then exit
 *   [R6_62_WORKBENCH=1]          interactive: run command files dropped into <out>/cmd/ until `{"quit":1}`
 *   [R6_62_SIZE=1600x900]
 *   bun run --cwd apps/desktop e2e 62-interior-match.spec.ts
 *
 * The unit-53 workbench (`53-lighting-reference.spec.ts`: world, time, pose, tune variants, HDR read-back,
 * test-hook calls) plus what a pose registration needs:
 *
 * - `rays: [w, h]`: casts a w × h grid of rays through the pixel centres of the command's pose (replay
 *   frame; `pose.q` or `pose.target`, `pose.fovDeg`, the canvas aspect) with `engine.raycast` inside the
 *   page, and writes `<id>.rays.json` (`pts`: x, y, z per cell, NaN on a miss). Picked pixels of the render
 *   then have their 3D point, which is what a PnP fit against a game frame needs.
 * - `rayAt: [[u, v], …]`: the same for single canvas points (0..1), in `<id>.json` (`rayHits`).
 *
 * Per variant it saves `<id>-<variant>.png` (canvas only, HUD hidden, after the eye adaptation settled),
 * with `hdr` the HDR frame (scene radiance in GI units, `post.hdr`) as `<id>-<variant>.hdr.json`, and the
 * `engine.lighting` stats in `<id>.json`. Console shader / link errors fail the test. Output: R6_62_OUT or
 * %TEMP%\r6-e2e\62\shots\<round>\ (never commit it: replay renders show player names).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_62_ROUND ?? '';

type V3 = [number, number, number];

interface Pose {
  eye: V3;
  target?: V3;
  /** Replay-frame camera quaternion (x, y, z, w): local +X right, +Y forward, +Z up. */
  q?: [number, number, number, number];
  fovDeg?: number;
}

interface Command {
  id: string;
  world?: string;
  t?: number;
  view?: string;
  quality?: string;
  pose?: Pose | null;
  variants?: Record<string, Record<string, number>>;
  hdr?: [number, number];
  waitMs?: number;
  /** false: no adaptation settle before the shots (pose searches); default true. */
  settle?: boolean;
  experiment?: Record<string, unknown>;
  /** Test hooks to call after the pose (e.g. ["lighting.near", 4.5]); results in `calls`. */
  calls?: [string, ...unknown[]][];
  /** Test hooks called after each variant has settled; results in that shot's `calls`. */
  shotCalls?: [string, ...unknown[]][];
  rays?: [number, number];
  rayAt?: [number, number][];
  /** `engine.pick` at canvas points (0..1): the front mesh, its material and path, in `<id>.json` (`picks`). */
  pickAt?: [number, number][];
  /**
   * Rays start on the plane this far in front of the eye (m): a game camera placed behind a wall, drawn
   * with `lighting.near` at the same distance, sees past it.
   */
  rayNear?: number;
  /** Skip the screenshots (calls and rays only). */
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

/** Camera basis (right, forward, up) in the replay frame, as the engine builds it (`lookQuat`: no roll). */
function poseBasis(p: Pose): [V3, V3, V3] {
  if (p.q) {
    const [x, y, z, w] = p.q;
    // columns of the rotation matrix = images of local +X (right), +Y (forward), +Z (up)
    const r: V3 = [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)];
    const f: V3 = [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)];
    const u: V3 = [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)];
    return [r, f, u];
  }
  const t = p.target ?? [p.eye[0], p.eye[1] + 1, p.eye[2]];
  const d: V3 = [t[0] - p.eye[0], t[1] - p.eye[1], t[2] - p.eye[2]];
  const l = Math.hypot(...d) || 1;
  const f: V3 = [d[0] / l, d[1] / l, d[2] / l];
  const h = Math.hypot(f[0], f[1]) || 1;
  const r: V3 = [f[1] / h, -f[0] / h, 0];
  const u: V3 = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  return [r, f, u];
}

/** Ray hits through canvas points (u, v in 0..1, v down) of `pose`; NaN triple on a miss. */
async function castRays(page: Page, pose: Pose, aspect: number, uv: number[], near = 0): Promise<number[]> {
  const [r, f, u] = poseBasis(pose);
  const ty = Math.tan((((pose.fovDeg ?? 50) as number) * Math.PI) / 360);
  return page.evaluate(
    async ({ eye, r, f, u, ty, tx, uv, near }) => {
      const cast = window.__r6test?.hooks['engine.raycast'] as
        | ((o: number[], d: number[], far: number) => { point: number[] } | null)
        | undefined;
      if (!cast) throw new Error('hook engine.raycast missing');
      const out: number[] = [];
      for (let i = 0; i < uv.length; i += 2) {
        const x = (uv[i] * 2 - 1) * tx;
        const y = (1 - uv[i + 1] * 2) * ty;
        const d = [0, 1, 2].map((k) => f[k] + x * r[k] + y * u[k]);
        const l = Math.hypot(d[0], d[1], d[2]);
        // d · f = 1: the near plane is `near` along d
        const o = [0, 1, 2].map((k) => eye[k] + d[k] * near);
        const h = cast(
          o,
          d.map((v) => v / l),
          300,
        );
        if (h) out.push(h.point[0], h.point[1], h.point[2]);
        else out.push(Number.NaN, Number.NaN, Number.NaN);
      }
      return out;
    },
    { eye: pose.eye, r, f, u, ty, tx: ty * aspect, uv, near },
  );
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

/** Without a settle: wait for `n` rendered frames (the tune applies on the next one), then read the adaptation. */
async function frames(page: Page, n: number): Promise<number> {
  const f0 = (await hook<{ frames: number }>(page, 'engine')).frames;
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(250);
    if ((await hook<{ frames: number }>(page, 'engine')).frames - f0 >= n) break;
  }
  return (await hook<{ lighting: { adapt: number } }>(page, 'engine.lighting')).lighting.adapt;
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
      timeout: 600_000,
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
  const box = await page.locator('[data-testid="engine-canvas"]').boundingBox();
  const aspect = box ? box.width / box.height : 16 / 9;
  if (c.pose && c.rays) {
    const [w, h] = c.rays;
    const uv: number[] = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) uv.push((x + 0.5) / w, (y + 0.5) / h);
    const t0 = Date.now();
    const pts = await castRays(page, c.pose, aspect, uv, c.rayNear);
    fs.writeFileSync(
      path.join(out, `${c.id}.rays.json`),
      JSON.stringify({ w, h, aspect, pose: c.pose, pts: pts.map((v) => Number(v.toFixed(4))) }),
    );
    res.raysMs = Date.now() - t0;
  }
  if (c.pickAt) {
    const box = await page.locator('[data-testid="engine-canvas"]').boundingBox();
    const picks: unknown[] = [];
    if (box)
      for (const [u, v] of c.pickAt)
        picks.push({
          uv: [u, v],
          hit: await hook(page, 'engine.pick', box.x + u * box.width, box.y + v * box.height),
        });
    res.picks = picks;
  }
  if (c.pose && c.rayAt) res.rayHits = await castRays(page, c.pose, aspect, c.rayAt.flat(), c.rayNear);
  const variants = c.noShots ? {} : (c.variants ?? { cur: {} });
  const shots: Record<string, unknown> = {};
  for (const [name, tune] of Object.entries(variants)) {
    await hook(page, 'engine.tune', { reset: 1, ...tune });
    const adapt = c.settle === false ? await frames(page, 3) : await settle(page, 1200);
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

test('interiors against registered game frames', async () => {
  test.setTimeout(14_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_62_ROUND');
  const out =
    process.env.R6_62_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '62', 'shots', path.basename(ROUND, '.rec'));
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const shaderErrors: string[] = [];
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-62-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_62_CACHE ? { cacheDir: process.env.R6_62_CACHE } : {}),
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
  const [w, h] = (process.env.R6_62_SIZE ?? '1600x900').split('x').map(Number);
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
    if (process.env.R6_62_REFS) {
      const refs = JSON.parse(fs.readFileSync(process.env.R6_62_REFS, 'utf8')) as Command[];
      for (const c of refs) results.push(await run(page, out, c, state));
    }
    if (process.env.R6_62_WORKBENCH === '1') {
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
