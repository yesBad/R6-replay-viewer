/**
 * Unit 63 (fx light occlusion): the effect lights are fixed slots of the lighting hook (no three.js
 * PointLights), each stopped at the walls its nearest GI probes see (`features/fx/occlusion.ts`).
 *
 *  - mock: the slots fill and empty with a frag's flash, the flash compiles no program, the light reaches
 *    the floor (mean brightness with the lights against without), and the A/B switches answer.
 *  - real (R6_REAL=1, R6_SHOTS_ROUND = a .rec, R6_SHOTS_CACHE = your own copy of an asset cache): per lit
 *    kind (the middle event; R6_63_KINDS: only these), plus R6_63_IDS (event ids) and R6_63_AT
 *    (`kind@t1,t2,…;…`, absolute times; `*`: any lit kind; R6_63_PARTS: shots,raw,views,cost,seek by default, plus pixels; views = the
 *    screenshots, raw = ray truth and raw samples, pixels = each view's rendered pixels against the CPU
 *    mirror on its ray grid, `pixels-*.json`). Two views: `room`
 *    (the event's clear viewpoint) and `leak` (beyond the nearest wall within the light's radius, looking
 *    back at it), each in three modes interleaved, with the exposure held: `none` (no effect lights),
 *    `off` (lights unoccluded, as before unit 63) and `on`. Logged: the slot's probes, the CPU visibility on
 *    both sides of that wall, the mean brightness of each view per mode, the programs before and after the
 *    first flash (an A/B: the moment without effect lights, then with them), the frame cost and draws
 *    during and outside the flash per mode, and seek-back exactness.
 *    `cost.json` `sight` holds ray truth for each light (96 rays from it, the leak test, both views’ ray grids;
 *    surface normals from two side rays, `normalAt`) with each probe’s raw samples at those points, for
 *    tuning the term offline.
 *
 * Output (screenshots show the HUD's player names: they stay under %TEMP%): %TEMP%\r6-e2e\63\mock\*.png,
 * %TEMP%\r6-e2e\63\real\<round>\{none,off,on}\*.png, log.txt and cost.json.
 */
import fs, { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

type Vec3 = [number, number, number];

interface FxStats {
  particles: number;
  lights: number;
  checksum: string;
  sprites: { source: 'game' | 'procedural' | 'loading' };
  decoded: { on: boolean };
}

interface Slot {
  kind?: string;
  id?: number;
  pos: Vec3;
  radius: number;
  intensity: number;
  cd?: number;
  vol?: number;
  ring?: number;
  split?: number;
  spacing?: Vec3;
  probes?: { w: number; sees: number; tile: [number, number]; at?: Vec3 }[];
  vis?: number[];
  pvis?: number[][];
  raw?: number[][][];
  fraw?: ({ reach: number; bias: number; s: number[][] } | null)[];
}

interface Unit63 {
  on: boolean;
  lights: boolean;
  bias: number;
  gi: boolean;
  slots: Slot[];
  unoccluded: number;
  samplers?: { byCount: Record<number, number>; max: number; programs: number; limit: number };
}

interface RealEvent {
  id: number;
  kind: string;
  t: number;
  end: number;
  pos: Vec3;
}

/** none: no effect lights; off: unoccluded; one: the term, one-sided for every kind; on: the term. */
type Mode = 'none' | 'off' | 'one' | 'on';
const MODES: Mode[] = ['none', 'off', 'on'];

const ROOT = path.join(process.env.TEMP ?? tmpdir(), 'r6-e2e', '63');

async function snap(page: Page, file: string): Promise<void> {
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file });
}

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return (await page.evaluate(
    async ({ n, a }) => {
      const f = window.__r6test?.hooks[n] as unknown as ((...x: unknown[]) => unknown) | undefined;
      if (!f) throw new Error(`no test hook ${n}`);
      return await f(...a);
    },
    { n: name, a: args },
  )) as T;
}

const fx = (page: Page) => hook<FxStats>(page, 'fx');

async function frames(page: Page, n = 3): Promise<void> {
  await page.evaluate(
    (k) =>
      new Promise<void>((res) => {
        let i = 0;
        const step = () => (++i >= k ? res() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    n,
  );
}

async function control(page: Page, f: string, ...a: unknown[]): Promise<void> {
  await page.evaluate(
    ({ f, a }) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (...x: unknown[]) => void>;
      c[f](...a);
    },
    { f, a },
  );
}

async function seek(page: Page, t: number): Promise<FxStats> {
  await control(page, 'pause');
  await control(page, 'seek', t);
  await frames(page, 4);
  await page.waitForTimeout(120);
  return fx(page);
}

async function camera(page: Page, pose: { eye: Vec3; target: Vec3; fovDeg?: number } | null): Promise<void> {
  await hook(page, 'engine.setCamera', pose ? { fovDeg: 70, ...pose } : null);
  await frames(page, 2);
}

async function unit63(page: Page, opts: Record<string, unknown> = {}): Promise<Unit63> {
  const u = await hook<Unit63>(page, 'fx.unit63', opts);
  await frames(page, 2);
  return u;
}

const setMode = (page: Page, m: Mode) =>
  unit63(page, { lights: m !== 'none', on: m === 'on' || m === 'one', twoSided: m !== 'one' });

/**
 * Hold the exposure at its current value: the refitted law with slope 0 (`expoA` = log2 of the adapted
 * exposure) in place of the auto-exposure, until `engine.tune({ reset: 1 })`. Returns the held exposure.
 */
async function lockExposure(page: Page): Promise<number> {
  const st = await hook<{ lighting: { adapt: number } }>(page, 'engine.lighting');
  const a = st.lighting.adapt;
  await hook(page, 'engine.tune', { dataExpo: 0, expoSlope: 0, expoA: Math.log2(Math.max(1e-6, a)) });
  await frames(page, 4);
  return a;
}

/** Mean luma (0..255) of the engine canvas, or of a centred box `frac` of its size. */
async function meanLuma(page: Page, frac = 1): Promise<number> {
  const png = await page.locator('[data-testid="engine-canvas"]').screenshot();
  return page.evaluate(
    async ({ b64, frac }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = 160;
      c.height = 90;
      const g = c.getContext('2d');
      if (!g) return 0;
      const w = img.width * frac;
      const h = img.height * frac;
      g.drawImage(img, (img.width - w) / 2, (img.height - h) / 2, w, h, 0, 0, 160, 90);
      const d = g.getImageData(0, 0, 160, 90).data;
      let s = 0;
      for (let i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      return s / (d.length / 4);
    },
    { b64: png.toString('base64'), frac },
  );
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
interface ProgramInfo {
  name: string;
  cacheKey: string;
}
const programs = (page: Page) => hook<ProgramInfo[]>(page, 'engine.programs');
/** Programs in `b` not in `a`, and how many of them are lit programs of the lighting hook. */
function compiled(a: ProgramInfo[], b: ProgramInfo[]): { names: string[]; lit: number } {
  const had = new Set(a.map((p) => p.cacheKey));
  const added = b.filter((p) => !had.has(p.cacheKey));
  return { names: added.map((p) => p.name), lit: added.filter((p) => p.cacheKey.includes('r6lit')).length };
}

test('mock: effect lights in the hook slots, no compile on the flash, A/B switches', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 59,
    view: 'follow3p',
  });
  const page = app.page;
  try {
    for (const f of ['engine', 'map', 'camera', 'characters', 'fx']) await waitForFeature(page, f);
    await page.waitForTimeout(500);
    const u0 = await unit63(page, { samplers: true });
    expect(u0.on).toBe(true);
    expect(u0.lights).toBe(true);
    expect(u0.bias).toBeGreaterThan(0);
    expect(u0.samplers?.programs).toBeGreaterThan(0);
    expect(u0.samplers?.max).toBeLessThanOrEqual(u0.samplers?.limit ?? 16);
    await hook(page, 'fx.inject', [{ kind: 'frag', t: 50, pos: [-6, 0, 0.3] }]);
    await camera(page, { eye: [-4.5, -6, 1.8], target: [-6, 0, 0.2], fovDeg: 75 });
    const dark = await seek(page, 49.5);
    expect(dark.lights).toBe(0);
    expect((await unit63(page)).slots).toEqual([]);
    const before = await programs(page);
    await seek(page, 50.05);
    const flash = await unit63(page);
    const after = await programs(page);
    expect(flash.slots.length).toBeGreaterThan(0);
    expect(flash.slots[0].kind).toBe('frag');
    expect(flash.slots[0].intensity).toBeGreaterThan(0);
    // the slots are uniforms of programs compiled with the map: the flash compiles no lit program (the
    // particles' own programs compile on their first draw, as before unit 63)
    const added = compiled(before, after);
    expect(added.lit).toBe(0);
    // mock maps have no GI: no term, and the term switch changes nothing
    if (!flash.gi) expect(flash.slots[0].probes).toBeUndefined();
    const luma: Record<string, number> = {};
    for (const m of MODES) {
      await setMode(page, m);
      await seek(page, 50.05);
      luma[m] = await meanLuma(page, 0.6);
      await snap(page, path.join(ROOT, 'mock', `${m}-50.05.png`));
    }
    console.log(
      `[63] mock luma ${JSON.stringify(luma)} new programs ${JSON.stringify(added.names)} gi ${flash.gi}`,
    );
    // the effect light reaches the floor through the hook (the PointLights it replaces are gone)
    expect(luma.on).toBeGreaterThan(luma.none + 1);
    if (!flash.gi) expect(Math.abs(luma.on - luma.off)).toBeLessThan(0.5);
    await setMode(page, 'on');
    expect((await seek(page, 51.5)).lights).toBe(0);
    expect(await canvasNonBlank(page)).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real data (R6_REAL=1) ──

/** The kinds with an effect light (the breaching round keeps unit 52's estimated light). */
const KINDS = ['frag', 'nitro', 'breach', 'hardBreach', 'breachRound', 'stun', 'flashPop', 'emp'];
/** The gadgets that sit on the wall they breach (the viewer's two-sided term; `fx/index.ts` WALL_KINDS). */
const WALL_KINDS = new Set(['breach', 'hardBreach', 'breachRound', 'pellet', 'thermite']);
const ages = (kind: string) =>
  kind === 'stun' || kind === 'flashPop' ? [0.03, 0.1, 0.18] : [0.03, 0.1, 0.25];

interface Leak {
  dir: Vec3;
  wall: number;
  depth: number;
  eye: Vec3;
  target: Vec3;
  /** CPU visibility points: x y z [nx ny nz] (the wall's lit face and the floor before it; the floor beyond). */
  near: number[][];
  far: number[][];
}

type Ray = { distance: number; point: Vec3 } | null;
const add = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const norm = (v: Vec3): Vec3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * The surface normal at a ray's hit, facing back along the ray (`u`): the hook gives none, so two rays
 * parallel to it 2 cm to the side span the surface's plane (the other side when one runs off an edge);
 * the reverse ray when both fail.
 */
async function normalAt(page: Page, hit: Vec3, u: Vec3): Promise<Vec3> {
  const a = norm(cross(u, Math.abs(u[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
  const b = cross(u, a);
  const at = async (o: Vec3) => {
    const h = await hook<Ray>(page, 'engine.raycast', add(o, u, -0.1), u, 0.3);
    return h && Math.abs(h.distance - 0.1) < 0.08 ? h.point : null;
  };
  for (const sg of [1, -1]) {
    const p1 = await at(add(hit, a, 0.02 * sg));
    const p2 = await at(add(hit, b, 0.02 * sg));
    if (!p1 || !p2) continue;
    const n = norm(cross(add(p1, hit, -1), add(p2, hit, -1)));
    if (!n.every(Number.isFinite) || Math.abs(dot(n, u)) < 0.05) continue;
    return dot(n, u) > 0 ? [-n[0], -n[1], -n[2]] : n;
  }
  return [-u[0], -u[1], -u[2]];
}

/**
 * The nearest wall within the light's radius with a room beyond it: 16 horizontal rays from the light; a
 * ray's first hit is a wall when a ray from 0.35 m past it runs on for 1.5 m or more (a room) and the ray
 * back hits the wall's far face. The camera stands in that room looking back at the wall's foot.
 */
async function findLeak(page: Page, light: Vec3, radius: number): Promise<Leak | null> {
  const ray = (o: Vec3, d: Vec3, far: number) => hook<Ray>(page, 'engine.raycast', o, d, far);
  let best: (Leak & { score: number }) | null = null;
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2;
    const u: Vec3 = [Math.cos(a), Math.sin(a), 0];
    const h1 = await ray(light, u, radius * 0.85);
    if (!h1 || h1.distance < 0.4) continue;
    const o2 = add(h1.point, u, 0.35);
    const back = await ray(o2, [-u[0], -u[1], 0], 0.4);
    if (!back) continue;
    const h2 = await ray(o2, u, 6);
    const depth = h2 ? h2.distance : 6;
    if (depth < 1.5) continue;
    const score = Math.min(depth, 3) * (1 - h1.distance / radius);
    if (best && score <= best.score) continue;
    const back2 = Math.min(depth - 0.3, 2.8);
    const eye = add(add(o2, u, back2), [0, 0, 1], 1.0);
    const target = add(o2, [0, 0, 1], -0.25);
    const far = [0.3, 1, 2].filter((s) => s < depth).map((s) => add(o2, u, s));
    best = {
      score,
      dir: u,
      wall: h1.distance,
      depth,
      eye,
      target,
      near: [add(light, u, h1.distance * 0.5), add(light, u, h1.distance * 0.9)],
      far,
    };
  }
  if (!best) return null;
  const { score: _s, ...leak } = best;
  // the floor under each point (normal up): what the light lands on; the wall's lit face first
  const floor = async (p: Vec3): Promise<number[]> => {
    const h = await ray(p, [0, 0, -1], 2.5);
    return h ? [...h.point, 0, 0, 1] : [...p];
  };
  const face = add(light, leak.dir, leak.wall - 0.02);
  leak.near = [
    [...face, -leak.dir[0], -leak.dir[1], 0],
    ...(await Promise.all(leak.near.map((p) => floor(p as Vec3)))),
  ];
  leak.far = await Promise.all(leak.far.map((p) => floor(p as Vec3)));
  return leak;
}

/**
 * Surfaces the light sees and surfaces it does not, from the map's own geometry: 96 rays from the light
 * (a Fibonacci sphere) to their first hit within the radius (seen: the term should keep them lit), and on
 * through it to the next hit 0.3 m or more beyond (hidden behind that surface: the term should drop them).
 * Each point is taken 2 cm in front of its surface, with the surface's normal (`normalAt`).
 */
async function sightPoints(
  page: Page,
  light: Vec3,
  radius: number,
): Promise<{ seen: number[][]; hidden: number[][] }> {
  const ray = (o: Vec3, d: Vec3, far: number) => hook<Ray>(page, 'engine.raycast', o, d, far);
  const seen: number[][] = [];
  const hidden: number[][] = [];
  const n = 96;
  for (let i = 0; i < n; i++) {
    const z = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - z * z);
    const a = i * Math.PI * (3 - Math.sqrt(5));
    const u: Vec3 = [Math.cos(a) * r, Math.sin(a) * r, z];
    const h1 = await ray(light, u, radius * 0.9);
    if (!h1 || h1.distance < 0.3) continue;
    seen.push([...add(h1.point, u, -0.02), ...(await normalAt(page, h1.point, u))]);
    const o2 = add(h1.point, u, 0.05);
    const h2 = await ray(o2, u, radius * 0.9 - h1.distance);
    if (h2 && h2.distance >= 0.3)
      hidden.push([...add(h2.point, u, -0.02), ...(await normalAt(page, h2.point, u))]);
  }
  return { seen, hidden };
}

/**
 * What the camera sees of the light's reach: a 24 × 14 grid of rays from `eye` (fov 70°, 16:9, up = +z) to
 * their first hit within the light's radius, each classified by a ray from the light (`lit`: nothing in
 * between), with the surface's normal (`normalAt`).
 */
async function viewPoints(
  page: Page,
  pose: { eye: Vec3; target: Vec3 },
  light: Vec3,
  radius: number,
): Promise<{ pts: number[][]; lit: boolean[]; d: number[] }> {
  const ray = (o: Vec3, d: Vec3, far: number) => hook<Ray>(page, 'engine.raycast', o, d, far);
  const fw = norm([pose.target[0] - pose.eye[0], pose.target[1] - pose.eye[1], pose.target[2] - pose.eye[2]]);
  const right = norm(cross(fw, [0, 0, 1]));
  const up = cross(right, fw);
  const ty = Math.tan((35 * Math.PI) / 180);
  const tx = ty * (16 / 9);
  const out = { pts: [] as number[][], lit: [] as boolean[], d: [] as number[] };
  for (let j = 0; j < 14; j++)
    for (let i = 0; i < 24; i++) {
      const x = ((i + 0.5) / 24) * 2 - 1;
      const y = 1 - ((j + 0.5) / 14) * 2;
      const dir = norm(add(add(fw, right, x * tx), up, y * ty));
      const h = await ray(pose.eye, dir, 60);
      if (!h) continue;
      const p = add(h.point, dir, -0.02);
      const lv: Vec3 = [p[0] - light[0], p[1] - light[1], p[2] - light[2]];
      const dl = Math.hypot(lv[0], lv[1], lv[2]);
      if (dl >= radius || dl < 0.1) continue;
      const hl = await ray(light, norm(lv), dl);
      out.pts.push([...p, ...(await normalAt(page, h.point, dir))]);
      out.lit.push(!hl || hl.distance >= dl - 0.05);
      out.d.push(r2(dl));
    }
  return out;
}

/**
 * (part `pixels`) The shader against its CPU mirror: for the view's 24 × 14 grid, each point's CPU
 * visibility next to the rendered pixel's share of the light, (on − none) / (off − none) of its luma.
 * The exposure is held; the luma is display-referred, so the pixel share reads high where `off` is bright.
 */
async function pixelCheck(
  page: Page,
  pose: { eye: Vec3; target: Vec3 },
  light: Vec3,
  radius: number,
  id: number,
  t: number,
): Promise<{ i: number; j: number; d: number; cpu: number; px: number; none: number; off: number }[]> {
  const ray = (o: Vec3, d: Vec3, far: number) => hook<Ray>(page, 'engine.raycast', o, d, far);
  const fw = norm([pose.target[0] - pose.eye[0], pose.target[1] - pose.eye[1], pose.target[2] - pose.eye[2]]);
  const right = norm(cross(fw, [0, 0, 1]));
  const up = cross(right, fw);
  const ty = Math.tan((35 * Math.PI) / 180);
  const tx = ty * (16 / 9);
  const cells: { i: number; j: number; d: number; p: number[] }[] = [];
  for (let j = 0; j < 14; j++)
    for (let i = 0; i < 24; i++) {
      const x = ((i + 0.5) / 24) * 2 - 1;
      const y = 1 - ((j + 0.5) / 14) * 2;
      const dir = norm(add(add(fw, right, x * tx), up, y * ty));
      const h = await ray(pose.eye, dir, 60);
      if (!h) continue;
      const p = add(h.point, dir, -0.02);
      const dl = Math.hypot(p[0] - light[0], p[1] - light[1], p[2] - light[2]);
      if (dl >= radius || dl < 0.1) continue;
      cells.push({ i, j, d: r2(dl), p: [...p, ...(await normalAt(page, h.point, dir))] });
    }
  await camera(page, { ...pose, fovDeg: 70 });
  await setMode(page, 'on');
  await seek(page, t - 0.5);
  await frames(page, 20);
  await lockExposure(page);
  await seek(page, t);
  const cpu =
    (await unit63(page, { points: cells.map((c) => c.p) })).slots.find((x) => x.id === id)?.vis ?? [];
  const luma: Record<string, number[]> = {};
  for (const m of MODES) {
    await setMode(page, m);
    await seek(page, t);
    const png = await page.locator('[data-testid="engine-canvas"]').screenshot();
    luma[m] = await page.evaluate(
      async ({ b64, at }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const g = c.getContext('2d');
        if (!g) return [];
        g.drawImage(img, 0, 0);
        return at.map(([u, v]) => {
          const x = Math.round(u * img.width) - 2;
          const y = Math.round(v * img.height) - 2;
          const d = g.getImageData(x, y, 5, 5).data;
          let s = 0;
          for (let k = 0; k < d.length; k += 4) s += 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2];
          return s / (d.length / 4);
        });
      },
      { b64: png.toString('base64'), at: cells.map((c) => [(c.i + 0.5) / 24, (c.j + 0.5) / 14]) },
    );
  }
  await hook(page, 'engine.tune', { reset: 1 });
  await setMode(page, 'on');
  return cells.map((c, k) => ({
    i: c.i,
    j: c.j,
    d: c.d,
    cpu: r3(cpu[k] ?? -1),
    px: luma.off[k] - luma.none[k] > 6 ? r3((luma.on[k] - luma.none[k]) / (luma.off[k] - luma.none[k])) : -1,
    none: r2(luma.none[k]),
    off: r2(luma.off[k]),
  }));
}

const share = (v: number[], f: (x: number) => boolean) =>
  v.length ? r2(v.filter(f).length / v.length) : null;
const mean = (v: number[]) => (v.length ? r3(v.reduce((s, x) => s + x, 0) / v.length) : null);

async function cost(page: Page, frameCount: number) {
  await hook(page, 'engine.resetFps');
  const p = await hook<{
    cpuTotal: { mean: number };
    gpuTotal?: { mean: number };
    drawCalls: number;
    triangles: number;
  }>(page, 'engine.profile', { frames: frameCount });
  return {
    cpuMean: r2(p.cpuTotal.mean),
    gpuMean: p.gpuTotal ? r2(p.gpuTotal.mean) : undefined,
    draws: p.drawCalls,
    tris: p.triangles,
  };
}

test('real round: effect lights stop at walls, none / off / on in one session', async () => {
  const rec = process.env.R6_SHOTS_ROUND ?? '';
  const cache = process.env.R6_SHOTS_CACHE ?? '';
  test.skip(
    process.env.R6_REAL !== '1' || !rec || !cache,
    'set R6_REAL=1, R6_SHOTS_ROUND and R6_SHOTS_CACHE',
  );
  test.setTimeout(3_600_000);
  // only ever a copied cache: refuse the live dev cache
  expect(path.resolve(cache).toLowerCase()).not.toContain(path.join('@r6', 'desktop').toLowerCase());
  const lines: string[] = [];
  const log = (m: string) => {
    lines.push(m);
    console.log(`[63] ${m}`);
  };
  const name = path.basename(rec, '.rec').replace(/^Match-/, '');
  const out = path.join(ROOT, 'real', name);
  mkdirSync(out, { recursive: true });
  const ud = fs.mkdtempSync(path.join(tmpdir(), 'r6-fxocc-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: 2, autoExtract: true, cacheDir: cache },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: rec, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  try {
    const [w, h] = (process.env.R6_SHOTS_SIZE ?? '1600x900').split('x').map(Number);
    await page.setViewportSize({ width: w, height: h }).catch(() => {});
    const t0 = Date.now();
    for (let ready = false; !ready; ) {
      ready = await page
        .waitForFunction(
          () =>
            !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
            (window.__r6test?.isReady('playback') ?? false) &&
            (window.__r6test?.isReady('map') ?? false) &&
            (window.__r6test?.isReady('fx') ?? false),
          undefined,
          { timeout: 15_000, polling: 1000 },
        )
        .then(
          () => true,
          () => false,
        );
      expect(Date.now() - t0, 'round ready').toBeLessThan(900_000);
    }
    log(`ready in ${Math.round((Date.now() - t0) / 1000)} s`);
    // the game's sprites and the decoded lights (library v4, rebuilt by the main process when stale)
    const libState = () =>
      page.evaluate(() => {
        const f = window.__r6test?.hooks.fx as unknown as (() => FxStats) | undefined;
        const u = window.__r6test?.hooks['fx.unit59'] as unknown as (() => { library: number }) | undefined;
        const s = f?.();
        return {
          sprites: s?.sprites.source ?? 'none',
          decoded: s?.decoded.on ?? false,
          library: u?.().library ?? 0,
        };
      });
    for (let since = Date.now(), next = 60_000; ; ) {
      const st = await libState();
      if (st.sprites === 'game' && st.decoded && st.library >= 4) {
        log(`library ${JSON.stringify(st)} after ${Math.round((Date.now() - since) / 1000)} s`);
        break;
      }
      const waited = Date.now() - since;
      if (waited > next) {
        log(`waiting for the library ${Math.round(waited / 1000)} s: ${JSON.stringify(st)}`);
        next += 60_000;
      }
      expect(waited, `fx library ${JSON.stringify(st)}`).toBeLessThan(900_000);
      await page.waitForTimeout(1000);
    }
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => {});
    await page.waitForTimeout(3000);
    if (process.env.R6_63_BASE === '1') {
      // a build without unit 63 (out/ swapped for a base build): the particles' seek-back only
      const all = await hook<RealEvent[]>(page, 'fx.events');
      const ids = (process.env.R6_63_IDS ?? '').split(',').filter(Boolean).map(Number);
      await control(page, 'setCameraMode', 'free');
      for (const e of all.filter((x) => ids.includes(x.id))) {
        const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, 6);
        if (vp) await camera(page, { ...vp, fovDeg: 70 });
        const s0 = await seek(page, e.t + 0.1);
        for (const a of [0.004, 0.304, 1.704]) await seek(page, e.t + a);
        const s1 = await seek(page, e.t + 0.1);
        await seek(page, e.t + 25);
        await seek(page, e.t - 5);
        const s2 = await seek(page, e.t + 0.1);
        log(`base seek-back ${e.kind}#${e.id} +0.1: first ${s0.checksum}, ${s1.checksum} → ${s2.checksum}`);
      }
      return;
    }
    const u0 = await unit63(page, { samplers: true });
    log(`gi ${u0.gi}, bias ${u0.bias} m; samplers ${JSON.stringify(u0.samplers)}`);
    expect(u0.gi).toBe(true);

    const events = await hook<RealEvent[]>(page, 'fx.events');
    const picks: { e: RealEvent; ages: number[] }[] = [];
    // one event per kind (R6_63_KINDS: these kinds only, `-`: none)
    const kinds = process.env.R6_63_KINDS
      ? process.env.R6_63_KINDS.split(',').filter((k) => KINDS.includes(k))
      : KINDS;
    for (const k of kinds) {
      const of = events.filter((e) => e.kind === k);
      if (of.length) picks.push({ e: of[Math.floor(of.length / 2)], ages: ages(k) });
    }
    for (const id of (process.env.R6_63_IDS ?? '').split(',').filter(Boolean)) {
      const e = events.find((x) => x.id === Number(id));
      if (e && !picks.some((p) => p.e.id === e.id)) picks.unshift({ e, ages: ages(e.kind) });
    }
    for (const spec of (process.env.R6_63_AT ?? '').split(';').filter(Boolean)) {
      const [kind, ts] = spec.split('@');
      const times = ts.split(',').map(Number);
      const near = events.filter((x) => x.t > times[0] - 6 && x.t < times[0] + 1);
      log(
        `R6_63_AT ${spec}: events near ${near.map((x) => `${x.kind}#${x.id}@${x.t.toFixed(2)}`).join(' ')}`,
      );
      // the event of that kind (`*`: any lit kind) that went off last before the first time, within 3 s
      const e = near
        .filter(
          (x) =>
            (kind === '*' ? KINDS.includes(x.kind) : x.kind === kind) &&
            x.t <= times[0] + 0.05 &&
            x.t > times[0] - 3,
        )
        .sort((a, b) => b.t - a.t)[0];
      if (e)
        picks.unshift({
          e,
          ages: times.map((t) => r3(t - e.t)),
        });
      else log(`R6_63_AT ${spec}: no ${kind} event in the 3 s before ${times[0]}`);
    }
    log(
      `events ${events.length}; picks ${picks.map((p) => `${p.e.kind}#${p.e.id}@${p.e.t.toFixed(2)}`).join(' ')}`,
    );
    await control(page, 'setCameraMode', 'free');
    await page.waitForTimeout(500);
    const parts = new Set((process.env.R6_63_PARTS ?? 'shots,raw,views,cost,seek').split(','));

    let compiledChecked = false;
    const sightRows: Record<string, unknown>[] = [];
    const rows: Record<string, unknown>[] = [];
    for (const { e, ages: as } of parts.has('shots') ? picks : []) {
      const tag = `${e.kind}-${e.id}`;
      await setMode(page, 'on');
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, 6);
      if (vp) await camera(page, { ...vp, fovDeg: 70 });
      // the programs before and after the round's first flash in view: the moment first plays without
      // effect lights (decals or particles that appear then compile their own programs), then again with
      // them, and the light itself may compile nothing
      if (!compiledChecked && vp) {
        await setMode(page, 'none');
        await seek(page, e.t - 1);
        await frames(page, 10);
        const p0 = await programs(page);
        await seek(page, e.t + 0.05);
        await frames(page, 10);
        const pn = await programs(page);
        await setMode(page, 'on');
        await seek(page, e.t - 1);
        await frames(page, 10);
        const p1 = await programs(page);
        await seek(page, e.t + 0.05);
        const p2 = await programs(page);
        const moment = compiled(p0, pn);
        const added = compiled(p1, p2);
        log(
          `programs ${tag}: ${p1.length} before the flash, ${p2.length} at it, new ${JSON.stringify(added.names)} (${added.lit} lit); the moment without effect lights compiled ${JSON.stringify(moment.names)} (${moment.lit} lit)`,
        );
        expect(added.lit).toBe(0);
        compiledChecked = true;
      }
      await seek(page, e.t + 0.05);
      const s = (await unit63(page)).slots.find((x) => x.id === e.id);
      if (!s) {
        log(`${tag} t=${e.t.toFixed(2)}: no slot at +0.05`);
        continue;
      }
      log(
        `${tag} t=${e.t.toFixed(2)} at ${e.pos.map(r2).join(',')} light ${s.pos.map(r2).join(',')} r ${s.radius} I ${r2(s.intensity)} cd ${s.cd ?? '-'} vol ${s.vol ?? '-'} ring ${s.ring ?? '-'}${s.split ? ` split ${s.split}` : ''} spacing ${(s.spacing ?? []).map(r2).join(',') || '-'} probes (weight/sees@offset from the light) ${(s.probes ?? []).map((p) => `${r3(p.w)}/${r2(p.sees)}${p.at ? `@${p.at.map((x, k) => r2(x - s.pos[k])).join(',')}` : ''}`).join(' ') || 'none'}`,
      );
      const leak = await findLeak(page, s.pos, s.radius);
      if (leak) {
        const vis = (await unit63(page, { points: [...leak.near, ...leak.far] })).slots.find(
          (x) => x.id === e.id,
        )?.vis;
        log(
          `${tag} leak: wall ${r2(leak.wall)} m along ${leak.dir.map(r2).join(',')}, room beyond ${r2(leak.depth)} m; CPU visibility near ${(vis ?? []).slice(0, leak.near.length).map(r3).join(' ')} | beyond ${(vis ?? []).slice(leak.near.length).map(r3).join(' ')}`,
        );
      } else log(`${tag}: no wall with a room beyond within the radius`);
      const sight = await sightPoints(page, s.pos, s.radius);
      const sv =
        (await unit63(page, { points: [...sight.seen, ...sight.hidden] })).slots.find((x) => x.id === e.id)
          ?.vis ?? [];
      const vs = sv.slice(0, sight.seen.length);
      const vh = sv.slice(sight.seen.length);
      log(
        `${tag} sight: ${vs.length} seen surfaces, visibility mean ${mean(vs)}, < 0.5 on ${share(vs, (x) => x < 0.5)}; ${vh.length} hidden surfaces, mean ${mean(vh)}, > 0.5 on ${share(vh, (x) => x > 0.5)}`,
      );
      if (WALL_KINDS.has(e.kind)) {
        // the same points with the one-sided pick (the A/B of the two-sided term)
        await unit63(page, { twoSided: false });
        const v1 =
          (await unit63(page, { points: [...sight.seen, ...sight.hidden] })).slots.find((x) => x.id === e.id)
            ?.vis ?? [];
        await unit63(page, { twoSided: true });
        const s1 = v1.slice(0, sight.seen.length);
        const h1 = v1.slice(sight.seen.length);
        log(
          `${tag} sight one-sided: seen mean ${mean(s1)}, < 0.5 on ${share(s1, (x) => x < 0.5)}; hidden mean ${mean(h1)}, > 0.5 on ${share(h1, (x) => x > 0.5)}`,
        );
      }
      // (part `raw`) ray truth and the probes' raw samples, for tuning the term offline
      if (parts.has('raw')) {
        // each probe's raw sample (distance, texel mean, mean²) at several biases, for the sight points and the
        // leak test's points (the test itself is tuned offline on these)
        const lk = leak ? [...leak.near, ...leak.far] : [];
        const vRoom = vp ? await viewPoints(page, vp, s.pos, s.radius) : { pts: [], lit: [], d: [] };
        const vLeak = leak ? await viewPoints(page, leak, s.pos, s.radius) : { pts: [], lit: [], d: [] };
        // the same light rays at the round's start, every breakable intact (the GI probes' distances are the
        // intact map's): a point lit now but not then is lit through a wall destroyed since
        const intact = async (pts: number[][]) => {
          const out: boolean[] = [];
          for (const p of pts) {
            const lv: Vec3 = [p[0] - s.pos[0], p[1] - s.pos[1], p[2] - s.pos[2]];
            const dl = Math.hypot(lv[0], lv[1], lv[2]);
            const h = await hook<Ray>(
              page,
              'engine.raycast',
              s.pos,
              [lv[0] / dl, lv[1] / dl, lv[2] / dl],
              dl,
            );
            out.push(!h || h.distance >= dl - 0.05);
          }
          return out;
        };
        await seek(page, 1);
        const roomAtStart = await intact(vRoom.pts);
        const leakAtStart = await intact(vLeak.pts);
        await seek(page, e.t + 0.05);
        const opened = (now: boolean[], then: boolean[]) => now.filter((x, i) => x && !then[i]).length;
        log(
          `${tag} view points lit by rays: room ${vRoom.lit.filter(Boolean).length}/${vRoom.lit.length} (${opened(vRoom.lit, roomAtStart)} only through walls destroyed since the start), leak view ${vLeak.lit.filter(Boolean).length}/${vLeak.lit.length} (${opened(vLeak.lit, leakAtStart)})`,
        );
        const pts = [...sight.seen, ...sight.hidden, ...lk, ...vRoom.pts, ...vLeak.pts];
        const byBias: Record<string, number[][][]> = {};
        const fByBias: Record<string, ({ reach: number; bias: number; s: number[][] } | null)[]> = {};
        // the light end at two biases; the fragment's cage at four offsets (m, share towards the light)
        for (const b of [0.1, 0.2]) {
          const sl = (await unit63(page, { points: pts, perProbe: 'raw', bias: b })).slots.find(
            (x) => x.id === e.id,
          );
          byBias[b] = (sl?.raw ?? []).map((v) => v.map((x) => x.map(r3)));
        }
        for (const [cb, tw] of [
          [0.1, 0],
          [0.25, 0],
          [0.25, 0.8],
          [0.4, 0.8],
        ]) {
          const sl = (
            await unit63(page, { points: pts, perProbe: 'raw', bias: 0.1, cageBias: cb, toward: tw })
          ).slots.find((x) => x.id === e.id);
          fByBias[`${cb}|${tw}`] = (sl?.fraw ?? []).map((v) =>
            v ? { reach: r3(v.reach), bias: r3(v.bias), s: v.s.map((x) => x.map(r3)) } : null,
          );
        }
        // the surface's cosine towards the light per point (the shader drops a back-facing surface first)
        const ndl = pts.map((p) =>
          p.length >= 6
            ? r3(dot([p[3], p[4], p[5]], norm([s.pos[0] - p[0], s.pos[1] - p[1], s.pos[2] - p[2]])))
            : 1,
        );
        await unit63(page, { bias: u0.bias });
        const dist = (p: number[]) => r2(Math.hypot(p[0] - s.pos[0], p[1] - s.pos[1], p[2] - s.pos[2]));
        sightRows.push({
          tag,
          light: s.pos,
          radius: s.radius,
          w: (s.probes ?? []).map((p) => r3(p.w)),
          split: s.split ?? 0,
          spacing: s.spacing,
          seen: sight.seen.map(dist),
          hidden: sight.hidden.map(dist),
          leakNear: (leak?.near ?? []).map(dist),
          leakFar: (leak?.far ?? []).map(dist),
          viewRoom: { lit: vRoom.lit, d: vRoom.d, atStart: roomAtStart },
          viewLeak: { lit: vLeak.lit, d: vLeak.d, atStart: leakAtStart },
          raw: byBias,
          fraw: fByBias,
          ndl,
        });
      }
      const views: [string, { eye: Vec3; target: Vec3 } | null][] = [
        ['room', vp],
        ['leak', leak ? { eye: leak.eye, target: leak.target } : null],
      ];
      for (const [view, pose] of parts.has('pixels') ? views : []) {
        if (!pose) continue;
        const px = await pixelCheck(page, pose, s.pos, s.radius, e.id, e.t + as[0]);
        const sig = px.filter((x) => x.px >= 0 && x.cpu >= 0);
        const m = (f: (x: (typeof px)[number]) => number) => mean(sig.map(f));
        log(
          `${tag} ${view} pixels +${as[0]}: ${sig.length}/${px.length} with signal; CPU mean ${m((x) => x.cpu)}, pixel share mean ${m((x) => x.px)}; CPU < 0.2 but pixel > 0.5 on ${sig.filter((x) => x.cpu < 0.2 && x.px > 0.5).length}`,
        );
        fs.writeFileSync(path.join(out, `pixels-${tag}-${view}.json`), JSON.stringify(px));
      }
      for (const [view, pose] of parts.has('views') ? views : []) {
        if (!pose) continue;
        await camera(page, { ...pose, fovDeg: 70 });
        // the exposure of the moment before the flash, held for every mode and age (the auto-exposure
        // would otherwise meter each mode's own light away; the game's spring has not moved in 0.1 s)
        await setMode(page, 'on');
        await seek(page, e.t - 0.5);
        await frames(page, 20);
        const held = await lockExposure(page);
        for (const age of as) {
          const row: Partial<Record<Mode, number>> = {};
          for (const m of WALL_KINDS.has(e.kind) ? [...MODES, 'one' as const] : MODES) {
            await setMode(page, m);
            await seek(page, e.t + age);
            row[m] = r2(await meanLuma(page));
            await snap(page, path.join(out, m, `${tag}-${view}-${age.toFixed(2)}.png`));
          }
          const keeps = (v?: number) => {
            const none = row.none ?? 0;
            const off = row.off ?? 0;
            return v !== undefined && off - none > 0.5 ? r2((v - none) / (off - none)) : null;
          };
          log(
            `${tag} ${view} +${age}: luma none ${row.none} off ${row.off} on ${row.on}${keeps(row.on) !== null ? ` (on keeps ${keeps(row.on)} of the light)` : ''}${row.one !== undefined ? `; one-sided ${row.one} (keeps ${keeps(row.one)})` : ''}`,
          );
          rows.push({ tag, view, age, adapt: held, ...row });
        }
        await hook(page, 'engine.tune', { reset: 1 });
        log(`${tag} ${view}: exposure held at ${held}`);
      }
    }
    await setMode(page, 'on');

    // frame cost and draws: in the flash (+0.05) and outside it (−1 s), none / off / on interleaved 3×
    const costRows: Record<string, unknown>[] = [];
    for (const { e } of parts.has('cost')
      ? picks.filter((p) => ['frag', 'stun', 'nitro'].includes(p.e.kind)).slice(0, 3)
      : []) {
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, 6);
      await camera(page, vp ? { ...vp, fovDeg: 70 } : null);
      for (const [phase, t] of [
        ['dark', e.t - 1],
        ['flash', e.t + 0.05],
      ] as const)
        for (let rep = 0; rep < 3; rep++)
          for (const m of MODES) {
            await setMode(page, m);
            await seek(page, t);
            const c = await cost(page, 60);
            costRows.push({ event: `${e.kind}#${e.id}`, phase, mode: m, rep, ...c });
            log(`cost ${e.kind}#${e.id} ${phase} ${m} rep ${rep}: ${JSON.stringify(c)}`);
          }
    }
    fs.writeFileSync(
      path.join(out, 'cost.json'),
      JSON.stringify({ luma: rows, sight: sightRows, cost: costRows }, null, 1),
    );
    await camera(page, null);
    await setMode(page, 'on');

    // the distance atlas's direction convention: each probe's texels against rays cast from the probe itself,
    // under every signed axis permutation T (texel for direction w ↔ ray along T(w)); identity must fit best
    const convRows: Record<string, unknown>[] = [];
    for (const { e } of parts.has('convention') ? picks.slice(0, 3) : []) {
      await seek(page, e.t + 0.05);
      const sl = (await unit63(page)).slots.find((x) => x.id === e.id);
      for (const [k, pr] of (sl?.probes ?? []).entries()) {
        if (!pr.at) continue;
        const at = pr.at;
        const dirs: Vec3[] = [];
        for (let i = 0; i < 64; i++) {
          const z = 1 - (2 * (i + 0.5)) / 64;
          const r = Math.sqrt(1 - z * z);
          const a = i * Math.PI * (3 - Math.sqrt(5));
          dirs.push([Math.cos(a) * r, Math.sin(a) * r, z]);
        }
        // the texel means along each w (points 1 m out, no bias)
        const q = await unit63(page, {
          bias: 0,
          perProbe: 'raw',
          points: dirs.map((w) => [at[0] + w[0], at[1] + w[1], at[2] + w[2]]),
        });
        await unit63(page, { bias: u0.bias });
        const raw = q.slots.find((x) => x.id === e.id)?.raw ?? [];
        const means = raw.map((p) => p[k]?.[1] ?? Number.NaN);
        const perms = [
          [0, 1, 2],
          [0, 2, 1],
          [1, 0, 2],
          [1, 2, 0],
          [2, 0, 1],
          [2, 1, 0],
        ];
        const fits: { t: string; err: number }[] = [];
        const rayCache = new Map<string, number>();
        for (const pm of perms)
          for (let sg = 0; sg < 8; sg++) {
            const sign = [sg & 1 ? -1 : 1, sg & 2 ? -1 : 1, sg & 4 ? -1 : 1];
            const errs: number[] = [];
            for (let i = 0; i < dirs.length; i++) {
              const w = dirs[i];
              const u: Vec3 = [sign[0] * w[pm[0]], sign[1] * w[pm[1]], sign[2] * w[pm[2]]];
              const key = u.map((x) => x.toFixed(4)).join(',');
              let dist = rayCache.get(key);
              if (dist === undefined) {
                const h = await hook<Ray>(page, 'engine.raycast', at, u, 30);
                dist = h ? h.distance : 30;
                rayCache.set(key, dist);
              }
              if (Number.isFinite(means[i]) && means[i] > 0.05 && dist > 0.05)
                errs.push(Math.abs(Math.log(means[i] / dist)));
            }
            errs.sort((a, b) => a - b);
            fits.push({
              t: `${sign.map((x, j) => (x < 0 ? '-' : '+') + 'xyz'[pm[j]]).join('')}`,
              err: r3(errs[Math.floor(errs.length / 2)] ?? 9),
            });
          }
        fits.sort((a, b) => a.err - b.err);
        const id = fits.find((x) => x.t === '+x+y+z');
        log(
          `convention ${e.kind}#${e.id} probe ${k}: median |log(texel / ray)| identity ${id?.err}, best ${fits
            .slice(0, 4)
            .map((x) => `${x.t} ${x.err}`)
            .join(', ')}`,
        );
        convRows.push({ event: `${e.kind}#${e.id}`, probe: k, at, fits });
      }
    }
    if (convRows.length)
      fs.writeFileSync(path.join(out, 'convention.json'), JSON.stringify(convRows, null, 1));

    // seek-back exactness: the slots' probes and weights are a function of the light's position
    for (const { e } of parts.has('seek') ? picks.slice(0, 4) : []) {
      const a = 0.1;
      const s1 = await seek(page, e.t + a);
      const l1 = (await unit63(page)).slots;
      await seek(page, e.t + 25);
      await seek(page, e.t - 5);
      const s2 = await seek(page, e.t + a);
      const l2 = (await unit63(page)).slots;
      // the intensity is on the lamp scale (unit 59): × r6GiScale, the eye adaptation × the GI tune, which
      // follows the frames rendered, not the time; it is compared to 1 %, everything else exactly
      const key = (l: Slot[]) => l.map((x) => [x.id, x.pos, x.radius, x.vol, x.ring, x.split, x.probes]);
      const same = JSON.stringify(key(l1)) === JSON.stringify(key(l2));
      const ratio = l1.map((x, k) => (l2[k] ? l2[k].intensity / x.intensity : 0));
      log(
        `seek-back ${e.kind}#${e.id} +${a}: particles ${s1.checksum} → ${s2.checksum}${s1.checksum === s2.checksum ? '' : ' (DIFFER)'}, slots ${l1.length} → ${l2.length}, probes ${same ? 'same' : 'DIFFER'}, intensity × ${ratio.map((x) => x.toFixed(5)).join(' ')}`,
      );
      if (!same) log(`seek-back ${e.kind}#${e.id}: ${JSON.stringify(key(l1))} → ${JSON.stringify(key(l2))}`);
      // the effect lights and their probes (this unit) come back exactly; the particle checksum is logged
      // only: Outback R02 breaching round #827's particles differ after the round trip on the base build
      // too (phase4-wave4, docs/units/63-fx-light-occlusion.md, Known gaps)
      expect(key(l2)).toEqual(key(l1));
      for (const x of ratio) expect(Math.abs(x - 1)).toBeLessThan(0.01);
    }
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(
      path.join(out, 'log.txt'),
      `${lines.join('\n')}\n\nconsole errors:\n${app.consoleErrors.join('\n')}\n`,
    );
    await app.close();
  }
});
