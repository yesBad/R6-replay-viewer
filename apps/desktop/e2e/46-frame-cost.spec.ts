/**
 * Unit 46 (frame cost) e2e: per-pass frame timings (`engine.profile`: CPU ms per section and GPU ms from
 * timer queries, over real rAF frames) and `engine.bench` on
 *   1. the synthetic stress scene (mock round), at the 24-engine stress poses;
 *   2. a real round (R6_REAL=1, R6_SHOTS_ROUND=<.rec>, R6_SHOTS_CACHE=<copy of an asset cache>): the
 *      replay views at R6_46_TIMES (default 30.04,60,90) and free-camera poses around the map.
 * Optional R6_46_EXP='{"name": {experiment}, …}' repeats every measurement after `engine.experiment(x)`
 * (A/B switches: post preset fields, minimap interval, env map, lighting shader config; a `caps` key sets the
 * overhead's section-cap look through `tactical.capStyle`). R6_46_CPUPROF=1 adds a
 * sampled JS CPU profile (top self / total functions) per real view.
 * R6_46_DRAWS=1 adds per-subtree draw attribution (`engine.drawStats`), R6_46_SHOTS=1 a screenshot per measurement.
 * R6_46_FRAMES (default 240) sets the profiled frames per measurement (the bench runs half as many),
 * R6_46_TIMEOUT_MIN (default 30) the real round's test timeout: both for slow, shared machines.
 * R6_46_PLAY=1 measures the real views while playing from each time (every variant from the same time).
 * R6_46_VIEWS / R6_46_TIMES pick the views and times; R6_46_TIMEOUT_MS raises the real test's limit in ms;
 * R6_46_BENCH=0 skips `engine.bench` (GPU-synced frames that take minutes on a loaded machine).
 * R6_46_SETTINGS='{"render":{"quality":"low"}}' merges into the settings the real rounds start with (unit 107:
 * one preset per run; the round loads at it).
 * Output: %TEMP%\r6-e2e\46\<R6_46_TAG|run>-{stress,real}.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { PNG } from 'pngjs';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

type Vec3 = [number, number, number];
interface Pose {
  eye: Vec3;
  target: Vec3;
  fovDeg?: number;
  orbitPeriod?: number;
}
interface Summary {
  mean: number;
  p50: number;
  max: number;
}
interface Profile {
  frames: number;
  gpuTimer: boolean;
  interval: Summary;
  cpuTotal: Summary;
  gpuTotal?: Summary;
  drawCalls: number;
  triangles: number;
  programKeysPerFrame: number;
  sections: Record<
    string,
    { frames: number; cpu: Summary; gpu?: Summary; cpuPerFrame: number; gpuPerFrame?: number }
  >;
}
interface Bench {
  msPerFrameSynced: number;
  msPerFrameCpu: number;
  fpsUncapped: number;
  drawCalls: number;
  triangles: number;
}

const OUT = scratchDir('46');
const TAG = process.env.R6_46_TAG ?? 'run';
const EXP: Record<string, Record<string, unknown>> = JSON.parse(process.env.R6_46_EXP ?? '{}');
/** R6_46_SETTINGS (JSON), merged one level deep per section into the real rounds' settings file. */
const SETTINGS_EXTRA: Record<string, Record<string, unknown>> = JSON.parse(
  process.env.R6_46_SETTINGS ?? '{}',
);
function withExtra(settings: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...settings };
  for (const [k, v] of Object.entries(SETTINGS_EXTRA))
    out[k] = { ...((out[k] as Record<string, unknown> | undefined) ?? {}), ...v };
  return out;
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

/** Compact table row: section → "cpu/gpu ms per frame". */
function compact(p: Profile): Record<string, string> {
  const o: Record<string, string> = {};
  for (const [k, s] of Object.entries(p.sections)) {
    const g = s.gpu
      ? ` gpu ${s.gpuPerFrame?.toFixed(2)} (when run ${s.gpu.mean.toFixed(2)}, max ${s.gpu.max.toFixed(2)})`
      : '';
    o[k] =
      `n=${s.frames} cpu ${s.cpuPerFrame.toFixed(2)} (when run ${s.cpu.mean.toFixed(2)}, max ${s.cpu.max.toFixed(2)})${g}`;
  }
  return o;
}

/** A positive number from the environment, else `d`. */
function envNumber(v: string | undefined, d: number): number {
  const n = Number(v);
  return v && Number.isFinite(n) && n > 0 ? n : d;
}
const FRAMES = Math.round(envNumber(process.env.R6_46_FRAMES, 240));

async function measure(page: Page, label: string, frames = FRAMES) {
  await hook(page, 'engine.resetFps');
  const tiles0 = (await hook<{ minimapTiles?: { rendered: number } }>(page, 'tactical').catch(() => null))
    ?.minimapTiles;
  const prof = await hook<Profile>(page, 'engine.profile', { frames });
  const tactical = await hook<{ minimapTiles?: { rendered: number } }>(page, 'tactical').catch(() => null);
  const tiles = tactical?.minimapTiles
    ? { ...tactical.minimapTiles, renderedDuring: tactical.minimapTiles.rendered - (tiles0?.rendered ?? 0) }
    : undefined;
  const st = (await page.evaluate(() => window.__r6test?.call('engine'))) as {
    fpsAvg: number;
    frames: number;
  };
  // R6_46_BENCH=0 skips it: GPU-synced frames in one task, minutes on a loaded machine
  const bench =
    process.env.R6_46_BENCH === '0'
      ? null
      : await hook<Bench>(page, 'engine.bench', { frames: Math.max(10, Math.round(frames / 2)) });
  // R6_46_DRAWS=1: draws / triangles / GPU ms per render target and scene subtree (EngineDrawStats.ts)
  // R6_46_DRAWS=detail: per material too (the 80 costliest keys)
  const drawsOn = process.env.R6_46_DRAWS === '1' || process.env.R6_46_DRAWS === 'detail';
  const draws = drawsOn
    ? await hook<Record<string, unknown>>(page, 'engine.drawStats', {
        frames: 30,
        detail: process.env.R6_46_DRAWS === 'detail',
      }).catch((e) => String(e))
    : undefined;
  if (draws) console.log(`[46] draws ${label}`, JSON.stringify(draws, null, 1));
  // instanced map groups by visible triangles at their current LODs
  const lodTop = drawsOn ? await hook(page, 'engine.lodTop', 12).catch((e) => String(e)) : undefined;
  if (lodTop) console.log(`[46] lodTop ${label}`, JSON.stringify(lodTop));
  const { cull, eye } = (await page.evaluate(() => window.__r6test?.call('engine'))) as {
    cull?: unknown;
    eye?: number[];
  };
  // R6_46_SHOTS=1: a screenshot per measurement (real rounds show player names: %TEMP% only, never commit)
  if (process.env.R6_46_SHOTS === '1')
    await page.screenshot({ path: path.join(OUT, `${TAG}-${label.replace(/[^\w.+-]/g, '_')}.png`) });
  // character LOD level per player (-1: hidden / capsule), characters/lod.ts
  const chars = (await page.evaluate(() => window.__r6test?.call('characters')).catch(() => null)) as {
    lods?: number[];
  } | null;
  // dynamic resolution (Target 60 fps): the render scale this measurement ran at
  const dynres = await hook(page, 'engine.dynres').catch(() => undefined);
  const row = {
    fpsAvg: Math.round(st.fpsAvg * 10) / 10,
    dynres,
    interval: prof.interval,
    cpuTotal: prof.cpuTotal,
    gpuTotal: prof.gpuTotal,
    drawCalls: prof.drawCalls,
    triangles: prof.triangles,
    programKeysPerFrame: prof.programKeysPerFrame,
    keyNames: (prof as unknown as { keyNames: string[] }).keyNames,
    drawNames: (prof as unknown as { drawNames?: string[] }).drawNames,
    programSwitchesPerFrame: (prof as unknown as { programSwitchesPerFrame?: number })
      .programSwitchesPerFrame,
    aux: (prof as unknown as { aux: unknown }).aux,
    clipWarm: (prof as unknown as { clipWarm: unknown }).clipWarm,
    uniformCache: (prof as unknown as { uniformCache?: unknown }).uniformCache,
    minimapTiles: tiles,
    charLods: chars?.lods,
    bench,
    cull,
    eye,
    draws,
    lodTop,
    sections: compact(prof),
  };
  console.log(`[46] ${label}`, JSON.stringify(row, null, 1));
  return { ...row, profile: prof };
}

/**
 * R6_46_SHOTS=1: the HUD minimap (and the whole view) as PNGs in the scratch dir. Real rounds show player
 * names: these stay in %TEMP%, never in the repo.
 */
async function shots(page: Page, label: string) {
  if (process.env.R6_46_SHOTS !== '1') return;
  const base = path.join(OUT, `${TAG}-${label.replace(/[^\w.+-]/g, '_')}`);
  const mini = page.locator('[data-testid="minimap-canvas"]').first();
  if (await mini.isVisible().catch(() => false)) await mini.screenshot({ path: `${base}-minimap.png` });
  await page.screenshot({ path: `${base}-view.png` });
}

/**
 * `prep` runs before every measurement of a view (base and each R6_46_EXP variant): with R6_46_PLAY=1 it seeks
 * back to the view's time and plays, so each variant measures the same stretch of the round in motion.
 */
async function measureAll(
  page: Page,
  label: string,
  results: Record<string, unknown>,
  prep?: () => Promise<void>,
  done?: () => Promise<void>,
) {
  await prep?.();
  results[label] = await measure(page, label);
  await done?.();
  await shots(page, label);
  for (const [name, x] of Object.entries(EXP)) {
    // a `caps` key goes to the overhead's cap look (tactical.capStyle), the rest to engine.experiment
    const { caps, ...engineX } = x as { caps?: Record<string, unknown> };
    if (caps) await hook(page, 'tactical.capStyle', { reset: true, ...caps });
    const state = await hook(page, 'engine.experiment', engineX);
    // recompiles / reallocations; R6_46_EXP_WAIT: longer, e.g. for the dynamic resolution to settle
    await page.waitForTimeout(Number(process.env.R6_46_EXP_WAIT ?? 1500));
    await prep?.();
    results[`${label}+${name}`] = { experiment: state, ...(await measure(page, `${label}+${name}`)) };
    await done?.();
    await shots(page, `${label}+${name}`);
    await hook(page, 'engine.experiment', { reset: true });
    if (caps) await hook(page, 'tactical.capStyle', { reset: true });
    await page.waitForTimeout(1500);
  }
}

test('stress scene: per-pass frame cost', async () => {
  test.setTimeout(900_000);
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
    const loaded = await hook(page, 'engine.loadStress', {});
    expect(loaded).not.toBeNull();
    results.variants = await hook(page, 'engine.variants');
    console.log('[46] variants', JSON.stringify(results.variants));
    const poses: Record<string, Pose> = {
      aerialOrbit: { eye: [-130, -110, 75], target: [0, 0, 4], fovDeg: 70, orbitPeriod: 12 },
      street: { eye: [-78, -60, 1.7], target: [10, 10, 2], fovDeg: 80 },
      inside: { eye: [3, -2, 5.2], target: [30, 18, 4.6], fovDeg: 80 },
    };
    for (const [name, p] of Object.entries(poses)) {
      await hook(page, 'engine.setCamera', p);
      await page.waitForTimeout(1500);
      await measureAll(page, name, results);
    }
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-stress.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});

interface CullCheck {
  steps: number;
  mismatches: string[];
  incremental: number;
  meanGroupsVisited: number;
  meanChunksVisited: number;
  slackSkips: number;
  groups: number;
  chunks: number;
  cells: number;
  gridMs: number;
  fullMs: number;
}

/**
 * Unit 106: the incremental culler (`cullGrid`) draws what the full pass draws, on copies of the loaded map's
 * culler over a random camera walk (`engine.cullCheck`, map/cullCompare.ts).
 */
test('stress scene: incremental culling matches the full pass', async () => {
  test.setTimeout(300_000);
  const app = await launchApp({ mock: true, screen: 'player', round: 'mock:1', view: 'free', paused: true });
  try {
    await waitForFeature(app.page, 'engine');
    await waitForFeature(app.page, 'map');
    const mock = await hook<CullCheck | null>(app.page, 'engine.cullCheck', { steps: 400, seed: 3 });
    console.log('[46] cullCheck mock map', JSON.stringify(mock));
    expect(mock, 'the mock map has a culler').not.toBeNull();
    expect(mock?.mismatches).toEqual([]);
    await hook(app.page, 'engine.loadStress', { breakables: 1 });
    const stress = await hook<CullCheck | null>(app.page, 'engine.cullCheck', { steps: 600, seed: 7 });
    console.log('[46] cullCheck stress', JSON.stringify(stress));
    if (!stress) throw new Error('engine.cullCheck: no culler on the stress scene');
    expect(stress.mismatches).toEqual([]);
    expect(stress.incremental).toBeGreaterThan(100);
    expect(stress.meanGroupsVisited).toBeLessThan(stress.groups);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

interface CpuProfileNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
  hitCount?: number;
  children?: number[];
}

/** Sampled CPU profile of the renderer over `ms`, aggregated to self / total ms per function. */
async function cpuProfile(page: Page, ms: number) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
  await cdp.send('Profiler.start');
  await page.waitForTimeout(ms);
  const { profile } = (await cdp.send('Profiler.stop')) as unknown as {
    profile: {
      nodes: CpuProfileNode[];
      startTime: number;
      endTime: number;
      samples: number[];
      timeDeltas: number[];
    };
  };
  await cdp.detach();
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const selfUs = new Map<number, number>();
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i];
    selfUs.set(id, (selfUs.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0));
  }
  const key = (n: CpuProfileNode) =>
    `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}:${n.callFrame.columnNumber + 1}`;
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  const visit = (id: number, stack: Set<string>): number => {
    const n = byId.get(id);
    if (!n) return 0;
    const k = key(n);
    let t = selfUs.get(id) ?? 0;
    self.set(k, (self.get(k) ?? 0) + t);
    const nested = stack.has(k);
    stack.add(k);
    for (const c of n.children ?? []) t += visit(c, stack);
    if (!nested) {
      stack.delete(k);
      total.set(k, (total.get(k) ?? 0) + t);
    }
    return t;
  };
  visit(profile.nodes[0].id, new Set());
  const wall = profile.endTime - profile.startTime;
  const top = (m: Map<string, number>) =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 60)
      .map(([k, v]) => `${((v / wall) * 100).toFixed(1)}% ${k}`);
  return { wallMs: wall / 1000, self: top(self), total: top(total) };
}

test('stress scene: CPU profile', async () => {
  test.setTimeout(300_000);
  test.skip(process.env.R6_46_CPUPROF !== '1', 'set R6_46_CPUPROF=1');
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
    await hook(page, 'engine.loadStress', {});
    await hook(page, 'engine.setCamera', {
      eye: [-130, -110, 75],
      target: [0, 0, 4],
      fovDeg: 70,
      orbitPeriod: 12,
    });
    await page.waitForTimeout(2000);
    for (const [name, x] of [['base', null] as const, ...Object.entries(EXP)]) {
      if (x) await hook(page, 'engine.experiment', x);
      await page.waitForTimeout(1500);
      results[name] = await cpuProfile(page, 5000);
      console.log(`[46] cpu ${name}`, JSON.stringify(results[name], null, 1));
      if (x) await hook(page, 'engine.experiment', { reset: true });
    }
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-cpuprofile.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});

const REAL = process.env.R6_REAL === '1';
const PLAY = process.env.R6_46_PLAY === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

test('real round: per-pass frame cost', async () => {
  // a loaded machine: R6_46_TIMEOUT_MS, or R6_46_TIMEOUT_MIN (default 30)
  test.setTimeout(
    Number(process.env.R6_46_TIMEOUT_MS) || envNumber(process.env.R6_46_TIMEOUT_MIN, 30) * 60_000,
  );
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-46-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  fs.writeFileSync(
    path.join(ud, 'settings.json'),
    JSON.stringify({ schemaVersion: 1, settings: withExtra(settings) }),
  );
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
    const t0 = Date.now();
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    results.mapReadyMs = Date.now() - t0;
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    // unit 106: the incremental culler against the full pass on this map (copies; the live map is untouched)
    const cull = await hook<CullCheck | null>(page, 'engine.cullCheck', { steps: 800, seed: 5 });
    results.cullCheck = cull;
    console.log('[46] cullCheck', JSON.stringify(cull));
    expect(cull, 'the map has a culler').not.toBeNull();
    expect(cull?.mismatches).toEqual([]);
    results.sceneStats = await hook(page, 'engine.sceneStats').catch(() => null);
    console.log('[46] sceneStats', JSON.stringify(results.sceneStats));
    results.phases = await page.evaluate(
      () => (window.__r6test?.call('engine.map') as { phases?: unknown } | null)?.phases,
    );
    await page.waitForTimeout(3000);
    const times = (process.env.R6_46_TIMES ?? '30.04,60,90').split(',').map(Number);
    const views = (process.env.R6_46_VIEWS ?? 'fpv,follow3p,overhead').split(',');
    for (const t of times) {
      for (const v of views) {
        await page.evaluate(
          ([tt, vv]) => {
            const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
            c.pause();
            c.seek(tt as number);
            c.follow(0);
            c.setCameraMode(vv as never);
          },
          [t, v] as const,
        );
        await page.waitForTimeout(2500);
        if (v === 'overhead') {
          // the floor and cut the overhead shows (its draw count depends on them)
          const tac = await hook<{ floor?: string; clipZ: number | null; capsShown?: number }>(
            page,
            'tactical',
          ).catch(() => null);
          results[`t${t}-overhead-floor`] = tac;
          console.log(`[46] t${t}-overhead floor`, JSON.stringify(tac && { ...tac, markers: undefined }));
        }
        // R6_46_PLAY=1: measure while playing from t (the camera moves every frame: culling, LOD, camera work)
        const prep = PLAY
          ? async () => {
              await control(page, 'pause');
              await control(page, 'seek', t);
              await control(page, 'play');
              await page.waitForTimeout(1000);
            }
          : undefined;
        const done = PLAY ? () => control(page, 'pause') : undefined;
        await measureAll(page, `t${t}-${v}`, results, prep, done);
        if (process.env.R6_46_MATRIX === '1') {
          results[`t${t}-${v}-matrix`] = await hook(page, 'engine.matrixCalls', { frames: 10 });
          console.log(`[46] matrix t${t}-${v}`, JSON.stringify(results[`t${t}-${v}-matrix`], null, 1));
        }
        if (process.env.R6_46_CPUPROF === '1') {
          // with R6_46_EXP: one profile per variant, interleaved (`<view>-cpuprofile+<variant>`)
          for (const [name, x] of [['', null] as const, ...Object.entries(EXP)]) {
            // as measureAll: a `caps` key goes to the overhead's cap look, the rest to engine.experiment
            const { caps, ...engineX } = (x ?? {}) as { caps?: Record<string, unknown> };
            if (x) await hook(page, 'engine.experiment', engineX);
            if (caps) await hook(page, 'tactical.capStyle', { reset: true, ...caps });
            if (x) await page.waitForTimeout(1500);
            await prep?.();
            const key = `t${t}-${v}-cpuprofile${name ? `+${name}` : ''}`;
            results[key] = await cpuProfile(page, 4000);
            await done?.();
            if (x) await hook(page, 'engine.experiment', { reset: true });
            if (caps) await hook(page, 'tactical.capStyle', { reset: true });
            console.log(`[46] cpu ${key}`, JSON.stringify(results[key], null, 1));
          }
        }
      }
    }
    // free-camera poses over the map bounds
    const bounds = (await page.evaluate(
      () => (window.__r6test?.call('engine.map') as { bounds?: unknown } | null)?.bounds,
    )) as { min: Vec3; max: Vec3 } | undefined;
    const st = (await page.evaluate(() => window.__r6test?.call('engine'))) as {
      map?: { coreBounds?: { min: Vec3; max: Vec3 } };
    };
    const b = bounds ?? st.map?.coreBounds;
    if (b) {
      const c: Vec3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
      const sx = (b.max[0] - b.min[0]) / 2;
      const free: Record<string, Pose> = {
        'ext-high': { eye: [c[0] - sx, c[1] - sx, c[2] + 60], target: c, fovDeg: 70 },
        'ext-ground': {
          eye: [c[0] - sx * 0.8, c[1] - sx * 0.3, c[2] + 1.7],
          target: [c[0], c[1], c[2] + 2],
          fovDeg: 80,
        },
      };
      await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.setCameraMode('free' as never);
      });
      for (const [name, p] of Object.entries(free)) {
        await hook(page, 'engine.setCamera', p);
        await page.waitForTimeout(2500);
        await measureAll(page, name, results);
      }
      await hook(page, 'engine.setCamera', null);
    }
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-real.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});

// ── hitches (frame-time spikes) on a real round ──

/** Profile node categories for spike attribution: first match from the sampled frame up the stack. */
const CATEGORY_RULES: [string, RegExp][] = [
  ['gc', /^\(garbage collector\)$/],
  [
    'shader',
    /^(compileShader|linkProgram|getProgramParameter|getShaderParameter|getProgramInfoLog|getShaderInfoLog|getActiveUniform|getUniformLocation|WebGLProgram|fetchAttributeLocations|WebGLUniforms|getProgram)$/,
  ],
  [
    'texture',
    /^(texImage2D|texSubImage2D|compressedTexImage2D|compressedTexSubImage2D|texStorage2D|texImage3D|texSubImage3D|generateMipmap|uploadTexture|uploadCubeTexture|createImageBitmap)$/,
  ],
  ['geometry', /^(bufferData|bufferSubData|createBuffer|updateBuffer)$/],
  ['readback', /^(getBufferSubData|readPixels|clientWaitSync|finish|drawImage)$/],
  ['json', /^(parse|JSON\.parse)$/],
  ['gltf', /GLTF|gltf|loadNode|loadMesh|loadSkin|loadAccessor|parseAsync/],
  [
    'react',
    /^(performWorkOnRoot|renderRootSync|renderRootConcurrent|workLoopSync|performUnitOfWork|beginWork|completeWork|commitRoot|commitRootImpl|flushPassiveEffects|flushSyncWorkAcrossRoots_impl|renderWithHooks|reconcileChildFibers|recursivelyTraversePassiveMountEffects)$/,
  ],
  ['render', /^(WebGLRenderer\.render|renderScene)$/],
];

interface ProfileNodeFull extends CpuProfileNode {
  parent?: number;
}

/**
 * Where a flow's main-thread time went, from a sampled CPU profile: ms per category (CATEGORY_RULES; `idle`
 * excluded) and the top self functions. On a GPU-bound real map the main thread rarely goes idle (it waits
 * inside GL calls), so the profile is summed over the flow, not split into tasks.
 */
function profileSummary(profile: {
  nodes: CpuProfileNode[];
  startTime: number;
  samples: number[];
  timeDeltas: number[];
}) {
  const byId = new Map<number, ProfileNodeFull>(profile.nodes.map((n) => [n.id, { ...n }]));
  for (const n of byId.values())
    for (const c of n.children ?? []) {
      const k = byId.get(c);
      if (k) k.parent = n.id;
    }
  const catOf = new Map<number, string>();
  const category = (id: number): string => {
    const hit = catOf.get(id);
    if (hit) return hit;
    let cat = 'other';
    for (let n = byId.get(id); n; n = n.parent !== undefined ? byId.get(n.parent) : undefined) {
      const name = n.callFrame.functionName;
      if (name === '(idle)' || name === '(root)') {
        cat = 'idle';
        break;
      }
      const rule = CATEGORY_RULES.find(([, re]) => re.test(name));
      if (rule) {
        cat = rule[0];
        break;
      }
    }
    catOf.set(id, cat);
    return cat;
  };
  const cats = new Map<string, number>();
  const self = new Map<string, number>();
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i];
    const w = profile.timeDeltas[i + 1] ?? 0;
    const c = category(id);
    cats.set(c, (cats.get(c) ?? 0) + w);
    const n = byId.get(id);
    const nm = n ? `${n.callFrame.functionName || '(anon)'}:${n.callFrame.lineNumber + 1}` : '?';
    self.set(nm, (self.get(nm) ?? 0) + w);
  }
  const ms = (us: number) => Math.round(us / 1000);
  return {
    cats: Object.fromEntries([...cats.entries()].sort((a, b) => b[1] - a[1]).map(([c, v]) => [c, ms(v)])),
    top: [...self.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([f, v]) => `${ms(v)} ${f}`),
  };
}

interface TraceFrame {
  at: number;
  gap: number;
  tick: number;
  sections: Record<string, number>;
  gl: Record<string, number>;
  programs: number;
  textures: number;
  geometries: number;
  uploadKB: number;
}
interface TraceResult {
  frames: number;
  gap: { p50: number; p90: number; p99: number; max: number };
  tick: { p50: number; p90: number; p99: number; max: number };
  over50: number;
  over100: number;
  over250: number;
  long: TraceFrame[];
  sections: Record<string, number>;
  gl: Record<string, number>;
}

/** Main cause of a long engine frame, from its trace record. */
function frameCause(f: TraceFrame): string {
  const gl = Object.entries(f.gl).sort((a, b) => b[1] - a[1])[0];
  if (gl && gl[1] > f.tick * 0.3 && gl[1] > 20) return `gl:${gl[0]}`;
  if (f.gap - f.tick > Math.max(30, f.tick)) return 'outside tick';
  const s = Object.entries(f.sections).sort((a, b) => b[1] - a[1])[0];
  return s ? `section:${s[0]}` : 'none';
}

/**
 * Unit 101: drag the timeline for `seconds` (a seek per frame, 10 s ↔ `end` back and forth twice), then release.
 */
async function dragTimeline(page: Page, end: number, seconds: number) {
  await page.evaluate(
    async ({ end, seconds }) => {
      const c = window.__r6test?.call('playbackControl') as {
        beginScrub(): void;
        scrubTo(t: number): void;
        endScrub(): void;
      };
      c.beginScrub();
      const t0 = performance.now();
      await new Promise<void>((res) => {
        const step = () => {
          const u = Math.min(1, (performance.now() - t0) / (seconds * 1000));
          const tri = 1 - Math.abs(((u * 4) % 2) - 1); // 0 → 1 → 0 → 1 → 0 … over the drag
          c.scrubTo(10 + (end - 10) * (u < 1 ? tri : 1));
          if (u >= 1) res();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
      c.endScrub();
    },
    { end, seconds },
  );
}

/** Share of pixels more than 8 levels apart (any channel) and the largest difference, of two same-size PNGs. */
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

/** Page-side recorders (installed once): rAF timestamps and long animation frames with script attribution. */
async function installRecorders(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __r6raf?: number[]; __r6loaf?: unknown[] };
    if (w.__r6raf) return;
    const raf: number[] = [];
    w.__r6raf = raf;
    const loop = (t: number) => {
      raf.push(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    const loaf: unknown[] = [];
    w.__r6loaf = loaf;
    try {
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) {
          const x = e as PerformanceEntry & {
            blockingDuration?: number;
            renderStart?: number;
            styleAndLayoutStart?: number;
            scripts?: {
              invoker: string;
              sourceFunctionName: string;
              sourceURL: string;
              duration: number;
              forcedStyleAndLayoutDuration: number;
            }[];
          };
          loaf.push({
            start: Math.round(x.startTime),
            ms: Math.round(x.duration),
            blocking: Math.round(x.blockingDuration ?? 0),
            render: x.renderStart ? Math.round(x.startTime + x.duration - x.renderStart) : 0,
            styleLayout: x.styleAndLayoutStart
              ? Math.round(x.startTime + x.duration - x.styleAndLayoutStart)
              : 0,
            scripts: (x.scripts ?? [])
              .filter((s) => s.duration >= 5)
              .map(
                (s) =>
                  `${Math.round(s.duration)} ${s.invoker}${s.sourceFunctionName ? ` ${s.sourceFunctionName}` : ''}`,
              ),
          });
        }
      }).observe({ type: 'long-animation-frame', buffered: false });
    } catch {
      // no LoAF in this Chromium
    }
  });
}

interface FlowResult {
  name: string;
  wallMs: number;
  frames: number;
  /** rAF gaps of the page (whole main thread: engine, React, loads, GC, presentation). */
  gap: { p50: number; p90: number; p99: number; max: number };
  over50: number;
  over100: number;
  over250: number;
  /**
   * Unit 133 (pacing): share of gaps over 1.5× the median gap, the gaps' standard deviation, the gaps in whole
   * display intervals (key: the multiple of the shortest common gap, 1 = on time) and the ten longest gaps.
   */
  pacing: {
    over1_5x: number;
    sd: number;
    vsyncs: Record<string, number>;
    longest: { at: number; ms: number }[];
  };
  /** Unit 133: the performance overlay's numbers at the end of the flow (when something measures). */
  perf?: unknown;
  /** Engine-side trace (ticks, sections, GL time), when the build has `engine.trace`. */
  tick?: TraceResult['tick'];
  sections?: Record<string, number>;
  gl?: Record<string, number>;
  longFrames?: (TraceFrame & { cause: string })[];
  /** R6_46_HPROF=raw: also the raw profile, written to this file. */
  profileFile?: string;
  /** R6_46_HPROF=1: main-thread ms by category over the flow (sampled CPU profile). */
  profile?: ReturnType<typeof profileSummary>;
  /** Programs created during the flow (per frame; ms -1 = between frames) and slow first uses. */
  compiles: { at: number; ms: number; programs: string[]; again?: number }[];
  firstUses: { at: number; ms: number; program: string; linked: boolean }[];
  loaf: unknown[];
  /** Unit 115: minimap tiles rendered during the flow, and destruction epoch bumps (each makes every tile stale). */
  tileRenders: number;
  /** Unit 133: the flow's tile renders: mean CPU ms and draws, and the last one's draws by subtree. */
  tileCost?: { renders: number; ms: number; draws: number; last: string[] };
  destructionChanges: number;
  /** Missing tiles drawn (the rest re-drew stale ones) and program-gate epoch bumps. */
  tileStats: { fresh: number; gateEpochs: number; why: Record<string, number> };
  /** R6_46_KEYS=1 (unit 114): programs new in the flow, each with the closest key its name had before. */
  keys?: { name: string; distance: number; diff: string[]; key?: string }[];
}

/** Unit 130 (`R6_46_HPROF=raw`): a flow's raw CPU profile next to the report. */
function writeProfile(flowName: string, profile: unknown): string {
  const file = path.join(OUT, `${TAG}-${flowName}.cpuprofile`);
  fs.writeFileSync(file, JSON.stringify(profile));
  return file;
}

/** Every program's name and cache key (`engine.programs`). */
const programKeys = (page: Page) =>
  hook<{ name: string; cacheKey: string }[]>(page, 'engine.programs', { max: 0 }).catch(() => []);

/**
 * Unit 114: what made a program new. Of the programs built since `before`, each one's closest earlier key of
 * the same name (fewest differing comma fields; three keys programs on a comma list of parameters), with the
 * fields that differ. `distance` -1: no earlier program of that name.
 */
function keyDiffs(before: { name: string; cacheKey: string }[], after: { name: string; cacheKey: string }[]) {
  const had = new Set(before.map((p) => p.cacheKey));
  return after
    .filter((p) => !had.has(p.cacheKey))
    .map((p) => {
      const a = p.cacheKey.split(',');
      let best = { distance: -1, diff: [] as string[] };
      for (const k of before) {
        if (k.name !== p.name) continue;
        const b = k.cacheKey.split(',');
        const diff: string[] = [];
        let d = Math.abs(a.length - b.length);
        for (let i = 0; i < Math.min(a.length, b.length); i++)
          if (a[i] !== b[i]) {
            d++;
            if (diff.length < 6) diff.push(`#${i}: ${a[i].slice(0, 80)} | ${b[i].slice(0, 80)}`);
          }
        if (a.length !== b.length) diff.push(`fields ${a.length} | ${b.length}`);
        if (best.distance < 0 || d < best.distance) best = { distance: d, diff };
      }
      // an unnamed program (shadow depth, built-in material) is told apart by its key alone: keep it whole
      return { name: p.name, ...best, ...(p.name ? {} : { key: p.cacheKey.slice(0, 1500) }) };
    });
}

/** Unit 115: minimap tiles rendered so far and the destruction epoch (0 without the hook). */
async function tileRenders(page: Page): Promise<number> {
  const t = await page
    .evaluate(
      () =>
        (
          window.__r6test?.call('tactical') as
            | {
                minimapTiles?: {
                  rendered?: number;
                  renderedNew?: number;
                  destructionEpoch?: number;
                  programGateEpoch?: number;
                  staleWhy?: Record<string, number>;
                  epochParts?: Record<string, number>;
                  cost?: TileCost;
                };
              }
            | undefined
        )?.minimapTiles,
    )
    .catch(() => undefined);
  lastDestructionEpoch = t?.destructionEpoch ?? 0;
  lastTileCost = t?.cost;
  lastTileStats = {
    fresh: t?.renderedNew ?? 0,
    gate: t?.programGateEpoch ?? 0,
    why: {
      ...t?.staleWhy,
      ...Object.fromEntries(Object.entries(t?.epochParts ?? {}).map(([k, v]) => [`epoch:${k}`, v])),
    },
  };
  return t?.rendered ?? 0;
}
let lastDestructionEpoch = 0;
/** Unit 133: tile renders' CPU ms and draws (mean, max) and the last one's draws by subtree. */
interface TileCost {
  renders: number;
  ms: number;
  maxMs: number;
  draws: number;
  maxDraws: number;
  last: string[];
}
let lastTileCost: TileCost | undefined;
let lastTileStats: { fresh: number; gate: number; why: Record<string, number> } = {
  fresh: 0,
  gate: 0,
  why: {},
};

/** Unit 133: the tile renders between two `cost` readings (means over them). */
function costSince(a: TileCost | undefined, b: TileCost | undefined): FlowResult['tileCost'] {
  if (!b) return undefined;
  const n = b.renders - (a?.renders ?? 0);
  const total = (c: TileCost | undefined, k: 'ms' | 'draws') => (c ? c[k] * c.renders : 0);
  return {
    renders: n,
    ms: n ? Math.round(((total(b, 'ms') - total(a, 'ms')) / n) * 10) / 10 : 0,
    draws: n ? Math.round((total(b, 'draws') - total(a, 'draws')) / n) : 0,
    last: b.last,
  };
}

function pctOf(v: number[], q: number) {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * q))] * 10) / 10;
}

/**
 * Unit 133: how even the frames were. The display interval is the median of the gaps below 1.25× the shortest
 * decile (on a 55 Hz display about 18.2 ms), and every gap is counted in whole intervals.
 */
function pacing(raf: number[]): FlowResult['pacing'] {
  const gaps: { at: number; ms: number }[] = [];
  for (let i = 1; i < raf.length; i++) gaps.push({ at: Math.round(raf[i]), ms: raf[i] - raf[i - 1] });
  if (!gaps.length) return { over1_5x: 0, sd: 0, vsyncs: {}, longest: [] };
  const v = gaps.map((g) => g.ms);
  const med = pctOf(v, 0.5);
  const lo = pctOf(v, 0.1);
  const short = v.filter((g) => g < lo * 1.25);
  const iv = short.length ? pctOf(short, 0.5) : med;
  const vsyncs: Record<string, number> = {};
  for (const g of v) {
    const k = String(Math.max(1, Math.round(g / iv)));
    vsyncs[k] = (vsyncs[k] ?? 0) + 1;
  }
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
  return {
    over1_5x: Math.round((v.filter((g) => g > med * 1.5).length / v.length) * 1000) / 1000,
    sd: Math.round(sd * 10) / 10,
    vsyncs,
    longest: [...gaps]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 10)
      .map((g) => ({ at: g.at, ms: Math.round(g.ms * 10) / 10 })),
  };
}

/**
 * Unit 133: a user flying the free camera, with real input (keys held, left-drag mouse look on the canvas):
 * pans, strafes, flies forward through rooms and out of the building, rises, sweeps outside and flies back.
 * `scale` stretches every segment (R6_46_FREECAM_X).
 */
async function freeCamTour(page: Page, scale = 1) {
  const box = await page.getByTestId('viewport3d').boundingBox();
  const cx = (box?.x ?? 0) + (box?.width ?? 1600) / 2;
  const cy = (box?.y ?? 0) + (box?.height ?? 900) / 2;
  // ms, keys held, mouse look in px per second (0: no drag)
  const segments: [number, string[], number, number][] = [
    [2000, [], 250, 0], // look around
    [3000, ['KeyW'], -100, 0], // walk forward
    [2000, ['KeyD'], 0, 0], // strafe
    [2000, ['KeyA'], 0, -80], // strafe back, look up
    [3000, ['ShiftLeft', 'KeyW'], 0, 0], // fly through the rooms
    [2000, ['KeyX'], 0, 120], // rise, look down
    [3000, ['ShiftLeft', 'KeyW'], 200, 0], // sweep outside
    [2500, [], -350, 0], // pan back
    [2000, ['KeyS', 'KeyZ'], 0, 0], // back and down
    [3000, ['KeyW', 'KeyD'], 150, 0], // diagonal with a turn
    [2500, ['ShiftLeft', 'KeyS'], 0, -60], // fly back in
  ];
  for (const [ms, keys, dx, dy] of segments) {
    for (const k of keys) await page.keyboard.down(k);
    const drag = dx !== 0 || dy !== 0;
    if (drag) {
      await page.mouse.move(cx, cy);
      await page.mouse.down();
    }
    const t0 = Date.now();
    const dur = ms * scale;
    for (let t = 0; t < dur; t = Date.now() - t0) {
      if (drag) await page.mouse.move(cx + (dx * t) / 1000 / scale, cy + (dy * t) / 1000 / scale);
      await page.waitForTimeout(16);
    }
    if (drag) await page.mouse.up();
    for (const k of keys) await page.keyboard.up(k);
  }
}

/** Run `fn` under the rAF / LoAF recorders, the engine trace and a sampled CPU profile. */
async function flow(
  page: Page,
  name: string,
  fn: () => Promise<void>,
  opts: { longMs?: number } = {},
): Promise<FlowResult> {
  const keys0 = process.env.R6_46_KEYS === '1' ? await programKeys(page) : null;
  const t0 = await page.evaluate(() => performance.now());
  const traced = await hook(page, 'engine.trace', { start: true, longMs: opts.longMs }).then(
    () => true,
    () => false,
  );
  const tiles0 = await tileRenders(page); // unit 115: minimap tile renders in the flow
  const destr0 = lastDestructionEpoch;
  const stats0 = lastTileStats;
  const cost0 = lastTileCost;
  const hprof = process.env.R6_46_HPROF;
  const cdp = hprof === '1' || hprof === 'raw' ? await page.context().newCDPSession(page) : null;
  if (cdp) {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
    await cdp.send('Profiler.start');
  }
  await fn();
  const prof = cdp
    ? ((await cdp.send('Profiler.stop')) as unknown as {
        profile: { nodes: CpuProfileNode[]; startTime: number; samples: number[]; timeDeltas: number[] };
      })
    : null;
  await cdp?.detach();
  const clog = await hook<{
    entries: FlowResult['compiles'];
    firstUses: FlowResult['firstUses'];
  }>(page, 'engine.compileLog', { since: t0 }).catch(() => ({ entries: [], firstUses: [] }));
  const trace = traced ? await hook<TraceResult>(page, 'engine.trace', { stop: true }) : null;
  const { raf, loaf, t1 } = await page.evaluate((a) => {
    const w = window as unknown as { __r6raf: number[]; __r6loaf: { start: number }[] };
    return {
      raf: w.__r6raf.filter((t) => t >= a),
      loaf: w.__r6loaf.filter((e) => e.start >= a),
      t1: performance.now(),
    };
  }, t0);
  const gaps: number[] = [];
  for (let i = 1; i < raf.length; i++) gaps.push(raf[i] - raf[i - 1]);
  const res: FlowResult = {
    name,
    wallMs: Math.round(t1 - t0),
    frames: raf.length,
    gap: { p50: pctOf(gaps, 0.5), p90: pctOf(gaps, 0.9), p99: pctOf(gaps, 0.99), max: pctOf(gaps, 1) },
    over50: gaps.filter((g) => g > 50).length,
    over100: gaps.filter((g) => g > 100).length,
    over250: gaps.filter((g) => g > 250).length,
    pacing: pacing(raf),
    perf: await hook(page, 'engine.perf').catch(() => undefined),
    ...(trace
      ? {
          tick: trace.tick,
          sections: trace.sections,
          gl: trace.gl,
          longFrames: trace.long.map((f) => ({ ...f, cause: frameCause(f) })),
        }
      : {}),
    ...(prof ? { profile: profileSummary(prof.profile) } : {}),
    // unit 130: the whole sampled profile, for per-task attribution (DevTools opens .cpuprofile files)
    ...(prof && hprof === 'raw' ? { profileFile: writeProfile(name, prof.profile) } : {}),
    compiles: clog.entries,
    firstUses: clog.firstUses,
    loaf,
    tileRenders: (await tileRenders(page)) - tiles0,
    tileCost: costSince(cost0, lastTileCost),
    destructionChanges: lastDestructionEpoch - destr0,
    tileStats: {
      fresh: lastTileStats.fresh - stats0.fresh,
      gateEpochs: lastTileStats.gate - stats0.gate,
      why: Object.fromEntries(
        Object.entries(lastTileStats.why).map(([k, v]) => [k, v - (stats0.why[k] ?? 0)]),
      ),
    },
    ...(keys0 ? { keys: keyDiffs(keys0, await programKeys(page)) } : {}),
  };
  if (res.keys) console.log(`[46] hitches ${name}: new program keys`, JSON.stringify(res.keys));
  console.log(
    `[46] hitches ${name}: frames ${res.frames}, gap p50 ${res.gap.p50} p90 ${res.gap.p90} p99 ${res.gap.p99} max ${res.gap.max}, >50 ${res.over50} >100 ${res.over100} >250 ${res.over250}, tick ${JSON.stringify(res.tick)}, programs ${clog.entries.reduce((a, e) => a + e.programs.length, 0)}, tiles ${res.tileRenders} ${JSON.stringify(res.tileCost ?? {})} (new ${res.tileStats.fresh}, destruction epochs ${res.destructionChanges}, gate epochs ${res.tileStats.gateEpochs}, why ${JSON.stringify(res.tileStats.why)}), slow first uses ${clog.firstUses.length}${res.profile ? `, profile ${JSON.stringify(res.profile.cats)}` : ''}`,
  );
  return res;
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

const pbState = (page: Page) =>
  page.evaluate(
    () =>
      window.__r6test?.call('playback') as {
        playing: boolean;
        ended: boolean;
        time: number;
        duration?: number;
        roundIndex?: number;
        cameraMode: string;
      },
  );

/**
 * Hitches: frame-time spikes (rAF gaps over 50 ms) while playing a real round from start to end at 1×,
 * seeking backwards and forwards, switching camera modes and the followed player, and changing rounds.
 * Each spike is attributed from the engine trace (sections, GL time in shader / texture / buffer / read-back
 * calls, programs created), the compile log (programs created, slow first uses) and, with R6_46_HPROF=1, a
 * sampled CPU profile (ms by category: gc, shader, texture, geometry, json, gltf, react, render). R6_46_PLAY_S caps the played seconds (default: the whole round),
 * R6_46_FLOWS picks flows (play,seek,camera,follow,round; also freecam). Output: <tag>-hitches.json.
 * Unit 133: `freecam` flies the free camera with real keys and mouse while the round plays from R6_46_FREECAM_T
 * (default 30 s), about 27 s (R6_46_FREECAM_X stretches it); its long frames are those over R6_46_LONG_MS
 * (default 28 ms, 1.5 display intervals at 55 Hz) and its causes count gaps over 1.5× the median. Every flow
 * reports `pacing` (share over 1.5× the median, standard deviation, gaps in display intervals, the longest).
 * Unit 101: `drag` / `dragoff` flows (any number, run in the order given, after `seek`) drag the timeline for
 * R6_46_DRAG_S seconds (default 4, a seek per frame back and forth over the round) with the drag throttle on /
 * off; R6_46_DRAGSHOT=1 adds a screenshot of the settled view after each drag and after a discrete seek to the
 * same time, with their pixel differences (%TEMP% only: real rounds show player names). R6_46_HEXP='{…}' is
 * applied with `engine.experiment` before the flows (e.g. `{"nextRoundWarm": false}` for the round flow).
 * Unit 130: R6_46_HPROF=raw also writes each flow's raw CPU profile (`<tag>-<flow>.cpuprofile`). Starting the
 * profiler stalls the first frame of a flow (490–730 ms): leave R6_46_HPROF off for timing.
 * Unit 114: R6_46_KEYS=1 adds, per flow, the programs it built with the key fields that differ from the
 * closest program of the same name built before it (`keys` in the report): why a program was new.
 */
test('real round: hitches', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-46h-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  fs.writeFileSync(
    path.join(ud, 'settings.json'),
    JSON.stringify({ schemaVersion: 1, settings: withExtra(settings) }),
  );
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
    mainLog: path.join(OUT, `${TAG}-hitches-main.log`),
  });
  const { page } = app;
  const results: Record<string, unknown> = {};
  const flows = (process.env.R6_46_FLOWS ?? 'play,seek,camera,follow,round').split(',');
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    const t0 = Date.now();
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    results.mapReadyMs = Date.now() - t0;
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    await page
      .waitForFunction(
        () => !(window.__r6test?.call('loading') as { active?: boolean } | undefined)?.active,
        undefined,
        { timeout: 300_000 },
      )
      .catch(() => undefined);
    await installRecorders(page);
    if (process.env.R6_46_HEXP) await hook(page, 'engine.experiment', JSON.parse(process.env.R6_46_HEXP));
    await control(page, 'pause');
    await page.waitForTimeout(3000);
    const st0 = await pbState(page);
    const duration = st0.duration ?? 180;
    const playS = Math.min(duration, Number(process.env.R6_46_PLAY_S ?? duration));
    const out: FlowResult[] = [];

    if (flows.includes('play')) {
      // from the start to the end at 1× in the default view (the recording player, first person)
      await control(page, 'seek', 0);
      await control(page, 'setSpeed', 1);
      await page.waitForTimeout(1500);
      out.push(
        await flow(page, 'play', async () => {
          await control(page, 'play');
          const end = Date.now() + playS * 1000 + 5000;
          while (Date.now() < end) {
            await page.waitForTimeout(1000);
            const s = await pbState(page);
            if (s.ended || s.time >= playS) break;
          }
        }),
      );
      await control(page, 'pause');
    }
    const at = (t: number) => Math.min(Math.max(0, duration - 1), t);
    if (flows.includes('seek')) {
      await control(page, 'seek', at(20));
      await control(page, 'play');
      await page.waitForTimeout(1500);
      out.push(
        await flow(page, 'seek', async () => {
          for (const t of [90, 30, 150, 10, 120, 60, 5, 100].map(at)) {
            await control(page, 'seek', t);
            await page.waitForTimeout(2000);
          }
        }),
      );
    }
    // unit 101: timeline drags, throttle on (`drag`) / off (`dragoff`), in the order given
    const shots: Record<string, string> = {};
    let dragN = 0;
    for (const f of flows) {
      if (f !== 'drag' && f !== 'dragoff') continue;
      dragN++;
      await control(page, 'pause');
      await control(page, 'seek', at(10));
      await hook(page, 'engine.experiment', { scrubThrottle: f === 'drag' });
      await page.waitForTimeout(2000);
      const dragS = Number(process.env.R6_46_DRAG_S ?? 4);
      out.push(
        await flow(page, f, async () => {
          await dragTimeline(page, Math.max(10, duration - 10), dragS);
          await page.waitForTimeout(1500);
        }),
      );
      if (process.env.R6_46_DRAGSHOT === '1') {
        await page.waitForTimeout(1500);
        shots[`${f}${dragN}`] = path.join(OUT, `${TAG}-${f}${dragN}-settled.png`);
        await page.screenshot({ path: shots[`${f}${dragN}`] });
      }
      await hook(page, 'engine.experiment', { scrubThrottle: true });
    }
    if (dragN && process.env.R6_46_DRAGSHOT === '1') {
      // the same time by a discrete seek (seek away first: the systems refold and refresh)
      const t = (await pbState(page)).time;
      await control(page, 'seek', at(10));
      await page.waitForTimeout(1500);
      await control(page, 'seek', t);
      await page.waitForTimeout(3000);
      shots.seek = path.join(OUT, `${TAG}-seek-settled.png`);
      await page.screenshot({ path: shots.seek });
      const diffs: Record<string, unknown> = {};
      for (const [k, file] of Object.entries(shots))
        if (k !== 'seek') diffs[`${k}VsSeek`] = pngDiff(file, shots.seek);
      results.dragShots = diffs;
      console.log('[46] drag settled vs seek', JSON.stringify(diffs));
    }
    if (flows.includes('camera')) {
      await control(page, 'seek', at(40));
      await control(page, 'play');
      await page.waitForTimeout(1500);
      out.push(
        await flow(page, 'camera', async () => {
          for (const m of ['follow3p', 'free', 'overhead', 'fpv', 'overhead', 'follow3p', 'free', 'fpv']) {
            await control(page, 'setCameraMode', m);
            await page.waitForTimeout(2000);
          }
        }),
      );
    }
    // unit 133: the free camera flown by a user while the round plays
    if (flows.includes('freecam')) {
      await control(page, 'seek', at(Number(process.env.R6_46_FREECAM_T ?? 30)));
      await control(page, 'follow', 0);
      await control(page, 'setCameraMode', 'free');
      await control(page, 'play');
      await page.waitForTimeout(2500);
      const scale = envNumber(process.env.R6_46_FREECAM_X, 1);
      out.push(
        await flow(page, 'freecam', () => freeCamTour(page, scale), {
          longMs: envNumber(process.env.R6_46_LONG_MS, 28),
        }),
      );
      await control(page, 'pause');
    }
    if (flows.includes('follow')) {
      await control(page, 'seek', at(45));
      await control(page, 'setCameraMode', 'fpv');
      await control(page, 'play');
      await page.waitForTimeout(1500);
      const n = await page.evaluate(
        () =>
          (
            window.__r6test?.call('playbackControl') as { round(): { players: unknown[] } } | undefined
          )?.round().players.length ?? 0,
      );
      out.push(
        await flow(page, 'follow', async () => {
          for (let i = 1; i <= n; i++) {
            await control(page, 'follow', i % n);
            await page.waitForTimeout(1500);
          }
          await control(page, 'setCameraMode', 'follow3p');
          for (let i = 1; i <= n; i++) {
            await control(page, 'follow', i % n);
            await page.waitForTimeout(1500);
          }
        }),
      );
    }
    if (flows.includes('round')) {
      const st = await pbState(page);
      const next = (st.roundIndex ?? 0) + 1;
      await control(page, 'pause');
      // unit 101: how far the next round's destruction warm-up got before the change
      results.warmBeforeRound = await page
        .evaluate(() => (window.__r6test?.call('destruction') as { warm?: unknown } | undefined)?.warm)
        .catch(() => undefined);
      console.log('[46] hitches: warm before the round change', JSON.stringify(results.warmBeforeRound));
      await page.keyboard.press('KeyU');
      const option = page.locator(`[data-testid="round-option"][data-round-index="${next}"]`);
      const has = await page
        .getByTestId('round-menu')
        .isVisible()
        .then(async (v) => v && (await option.count()) > 0)
        .catch(() => false);
      if (!has) console.log('[46] hitches: no next round in the menu, round flow skipped');
      else
        out.push(
          await flow(page, 'round', async () => {
            await option.click();
            const end = Date.now() + 600_000;
            while (Date.now() < end) {
              await page.waitForTimeout(500);
              const s = await pbState(page).catch(() => null);
              const ld = (await page.evaluate(() => window.__r6test?.call('loading')).catch(() => null)) as {
                active?: boolean;
              } | null;
              if (s?.roundIndex === next && ld && !ld.active) break;
            }
            await control(page, 'play');
            await page.waitForTimeout(5000);
          }),
        );
      // unit 111: each system's round listener (one task) and the round work it deferred
      results.roundCost = await hook(page, 'engine.roundCost').catch(() => undefined);
      console.log('[46] hitches: round listeners', JSON.stringify(results.roundCost));
    }
    results.flows = out;
    results.summary = out.map((f) => ({
      flow: f.name,
      frames: f.frames,
      gapP50: f.gap.p50,
      gapP90: f.gap.p90,
      gapMax: f.gap.max,
      over50: f.over50,
      over100: f.over100,
      over250: f.over250,
      gapP99: f.gap.p99,
      over1_5x: f.pacing.over1_5x,
      sd: f.pacing.sd,
      vsyncs: f.pacing.vsyncs,
      tickP50: f.tick?.p50,
      tickP90: f.tick?.p90,
      programs: f.compiles.reduce((a, e) => a + e.programs.length, 0),
      rebuilt: f.compiles.reduce((a, e) => a + (e.again ?? 0), 0),
      firstUses: f.firstUses.length,
      firstUseMs: f.firstUses.reduce((a, e) => a + e.ms, 0),
      tileRenders: f.tileRenders,
      destructionChanges: f.destructionChanges,
      causes: (f.longFrames ?? []).reduce<Record<string, number>>((a, x) => {
        if (x.gap > (f.name === 'freecam' ? f.gap.p50 * 1.5 : 50)) a[x.cause] = (a[x.cause] ?? 0) + 1;
        return a;
      }, {}),
    }));
    console.log('[46] hitches summary', JSON.stringify(results.summary, null, 1));
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-hitches.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});
