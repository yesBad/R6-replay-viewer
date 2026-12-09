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
 * Output: %TEMP%\r6-e2e\46\<R6_46_TAG|run>-{stress,real}.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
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

async function measure(page: Page, label: string, frames = 240) {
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
  const bench = await hook<Bench>(page, 'engine.bench', { frames: 120 });
  // R6_46_DRAWS=1: draws / triangles / GPU ms per render target and scene subtree (EngineDrawStats.ts)
  const draws =
    process.env.R6_46_DRAWS === '1'
      ? await hook<Record<string, unknown>>(page, 'engine.drawStats', { frames: 30 }).catch((e) => String(e))
      : undefined;
  if (draws) console.log(`[46] draws ${label}`, JSON.stringify(draws, null, 1));
  // instanced map groups by visible triangles at their current LODs
  const lodTop =
    process.env.R6_46_DRAWS === '1'
      ? await hook(page, 'engine.lodTop', 12).catch((e) => String(e))
      : undefined;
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
  const row = {
    fpsAvg: Math.round(st.fpsAvg * 10) / 10,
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

async function measureAll(page: Page, label: string, results: Record<string, unknown>) {
  results[label] = await measure(page, label);
  await shots(page, label);
  for (const [name, x] of Object.entries(EXP)) {
    // a `caps` key goes to the overhead's cap look (tactical.capStyle), the rest to engine.experiment
    const { caps, ...engineX } = x as { caps?: Record<string, unknown> };
    if (caps) await hook(page, 'tactical.capStyle', { reset: true, ...caps });
    const state = await hook(page, 'engine.experiment', engineX);
    await page.waitForTimeout(1500); // recompiles / reallocations
    results[`${label}+${name}`] = { experiment: state, ...(await measure(page, `${label}+${name}`)) };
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
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

test('real round: per-pass frame cost', async () => {
  test.setTimeout(1_800_000);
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
        await measureAll(page, `t${t}-${v}`, results);
        if (process.env.R6_46_MATRIX === '1') {
          results[`t${t}-${v}-matrix`] = await hook(page, 'engine.matrixCalls', { frames: 10 });
          console.log(`[46] matrix t${t}-${v}`, JSON.stringify(results[`t${t}-${v}-matrix`], null, 1));
        }
        if (process.env.R6_46_CPUPROF === '1') {
          results[`t${t}-${v}-cpuprofile`] = await cpuProfile(page, 4000);
          console.log(`[46] cpu t${t}-${v}`, JSON.stringify(results[`t${t}-${v}-cpuprofile`], null, 1));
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
