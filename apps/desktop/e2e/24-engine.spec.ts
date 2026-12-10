/**
 * Unit 24 (engine & map rendering) e2e:
 *  1. the mock MapScene renders (BC1 + rgba8 textures, alpha mask, blend glass, instanced LOD crates)
 *     from several free-cam poses, the BC5-normal shader links on the live GL context, and map
 *     raycasts hit the floors;
 *  2. the ghost map (grid + pawn cloud) renders when there is no scene;
 *  3. WebGL context loss → restore recovers the map;
 *  4. Target 60 fps (Settings › Graphics, off by default): with a simulated slow GPU the 3D render scale steps
 *     down to 2/3 (with MSAA and SSAO off on the way) and back up, the canvas keeps its size; with a simulated
 *     slow CPU the CPU steps engage (minimap refresh, depth pre-pass, draw distance) and the scale stays 1;
 *  5. a synthetic Clubhouse-scale stress scene (~20k instances, ~11M instanced tris, 470 materials)
 *     holds ≥ 60 fps (rAF-paced) and renders a frame in < 16.7 ms with a GPU sync (bench).
 * Screenshots: e2e/artifacts/24-engine/*.png; evidence (stats JSON + copies) in %TEMP%\r6-e2e\24.
 */
import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import {
  canvasNonBlank,
  engineStats,
  expectNoConsoleErrors,
  type LaunchedApp,
  launchApp,
  shot,
  waitForFeature,
} from './helpers';

type Vec3 = [number, number, number];
interface Pose {
  eye: Vec3;
  target: Vec3;
  fovDeg?: number;
  orbitPeriod?: number;
}

interface CullStats {
  visibleInstances: number;
  visibleChunks: number;
  lodCounts: number[];
}
interface MapStats {
  instances: number;
  instancedTris: number;
  materials: number;
  textures: Record<string, number>;
  droppedSubmeshes: number;
  instancedGroups: number;
  mergedChunks: number;
}
interface Stats {
  mapLoaded: boolean;
  ghost: boolean;
  drawCalls: number;
  triangles: number;
  fps: number;
  fpsAvg: number;
  frames: number;
  frameMs: number;
  contextLost: boolean;
  contextRestores: number;
  dpr: number;
  size: { width: number; height: number };
  quality: string;
  shadows: boolean;
  raycastReady?: boolean;
  map?: MapStats;
  cull?: CullStats;
}
interface Bench {
  msPerFrameSynced: number;
  msPerFrameCpu: number;
  fpsUncapped: number;
  drawCalls: number;
  triangles: number;
}

const SLUG = '24-engine';
/** Target 60 fps' GPU steps (a loaded machine may also engage CPU steps on the real tick). */
const GPU_STEPS = /^(scale\d+|msaa|ssao|gi)$/;
const OUT = scratchDir('24');
const evidence: Record<string, unknown> = {};

/** Call a test hook with arguments (hooks are typed `() => unknown` in the frozen API). */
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

async function snap(page: Page, name: string): Promise<string> {
  const file = await shot(page, SLUG, name);
  copyFileSync(file, path.join(OUT, `${name}.png`));
  return file;
}

async function pose(page: Page, p: Pose | null, settleMs = 400): Promise<void> {
  await hook(page, 'engine.setCamera', p);
  await page.waitForTimeout(settleMs);
}

async function stats(page: Page): Promise<Stats> {
  return (await engineStats(page)) as unknown as Stats;
}

function saveEvidence() {
  writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
}

async function launchMock(): Promise<LaunchedApp> {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'free',
    paused: true,
    seek: 60,
  });
  await waitForFeature(app.page, 'engine');
  await waitForFeature(app.page, 'map');
  return app;
}

/** Mock building: x ∈ [−15, 15], y ∈ [−10, 10], floors B −3.4 / 1F 0 / 2F 3.4 / roof 6.8. */
const MOCK_POSES: Record<string, Pose> = {
  'mock-aerial-sw': { eye: [-42, -36, 24], target: [0, 0, 1] },
  'mock-fence-west': { eye: [-40, -2, 1.7], target: [-30, -7, 1.1], fovDeg: 70 },
  'mock-glass-north': { eye: [-3, 17, 5.2], target: [-3, 10, 4.9], fovDeg: 70 },
  'mock-interior-1f': { eye: [-13.5, -3, 1.6], target: [-12, 8, 0.6], fovDeg: 80 },
  'mock-crates-far': { eye: [-12, 120, 25], target: [-12, 8, 0.5], fovDeg: 40 },
  'mock-topdown': { eye: [0, -0.01, 70], target: [0, 0, 0], fovDeg: 50 },
};

test('mock MapScene: textures, alpha, glass, LOD crates, shader link and raycasts', async () => {
  const app = await launchMock();
  const { page } = app;
  try {
    await page.waitForTimeout(600);
    expect(await canvasNonBlank(page)).toBe(true);
    const st = await stats(page);
    expect(st.mapLoaded).toBe(true);
    expect(st.ghost).toBe(false);
    expect(st.drawCalls).toBeGreaterThan(0);
    expect(st.fps).toBeGreaterThan(0);
    const map = st.map as MapStats;
    expect(map.textures.failed).toBe(0);
    expect(map.droppedSubmeshes).toBe(0);
    expect(map.instancedGroups).toBeGreaterThan(0);
    expect(map.mergedChunks).toBeGreaterThan(0);
    evidence.mock = { stats: st };

    const sc = await hook<{ ok: boolean; log: string }>(page, 'engine.shaderCheck');
    expect(sc.log.trim()).toBe('');
    expect(sc.ok).toBe(true);

    // ray straight down from above the roof; then from inside the 1F room
    const roof = await hook<{ point: Vec3 } | null>(page, 'engine.raycast', [-5, -5, 30], [0, 0, -1], 100);
    expect(roof?.point[2]).toBeCloseTo(6.8, 2);
    const floor = await hook<{ point: Vec3 } | null>(page, 'engine.raycast', [-5, -5, 1.5], [0, 0, -1], 100);
    expect(floor?.point[2]).toBeCloseTo(0, 2);
    evidence.mockRaycasts = { roof, floor };

    const poses: Record<string, { drawCalls: number; triangles: number; cull?: CullStats }> = {};
    for (const [name, p] of Object.entries(MOCK_POSES)) {
      await pose(page, p);
      expect(await canvasNonBlank(page), name).toBe(true);
      await snap(page, name);
      const s = await stats(page);
      poses[name] = { drawCalls: s.drawCalls, triangles: s.triangles, cull: s.cull };
    }
    evidence.mockPoses = poses;
    // the far view picks the crates' LOD1, the near interior view LOD0
    const far = poses['mock-crates-far'].cull?.lodCounts ?? [];
    const near = poses['mock-interior-1f'].cull?.lodCounts ?? [];
    expect(near[0]).toBeGreaterThan(0);
    expect(far[1] ?? 0).toBeGreaterThan(0);

    // ghost map (what a round without an extracted MapScene shows)
    const points = await hook<number>(page, 'engine.ghost');
    expect(points).toBeGreaterThan(0);
    await pose(page, MOCK_POSES['mock-aerial-sw']);
    expect(await canvasNonBlank(page)).toBe(true);
    const gs = await stats(page);
    expect(gs.ghost).toBe(true);
    await snap(page, 'ghost-aerial');
    evidence.ghost = { points, drawCalls: gs.drawCalls };

    await pose(page, null);
    expectNoConsoleErrors(app);
  } finally {
    saveEvidence();
    await app.close();
  }
});

test('WebGL context loss → restore reloads the map', async () => {
  const app = await launchMock();
  const { page } = app;
  try {
    await pose(page, MOCK_POSES['mock-aerial-sw']);
    await page.evaluate(() => {
      const c = document.querySelector('[data-testid="engine-canvas"]') as HTMLCanvasElement;
      const gl = c.getContext('webgl2');
      const ext = gl?.getExtension('WEBGL_lose_context');
      if (!ext) throw new Error('WEBGL_lose_context unavailable');
      (window as unknown as { __r6lose: WEBGL_lose_context }).__r6lose = ext;
      ext.loseContext();
    });
    await page.waitForFunction(
      () => (window.__r6test?.call('engine') as { contextLost?: boolean })?.contextLost,
    );
    await page.waitForTimeout(300);
    await page.evaluate(() =>
      (window as unknown as { __r6lose: WEBGL_lose_context }).__r6lose.restoreContext(),
    );
    await page.waitForFunction(() => {
      const s = window.__r6test?.call('engine') as
        | { contextLost?: boolean; contextRestores?: number }
        | undefined;
      return !!s && !s.contextLost && (s.contextRestores ?? 0) > 0;
    });
    await waitForFeature(page, 'map');
    await page.waitForTimeout(800);
    const st = await stats(page);
    expect(st.mapLoaded).toBe(true);
    expect(st.drawCalls).toBeGreaterThan(0);
    expect(await canvasNonBlank(page)).toBe(true);
    await snap(page, 'context-restored');
    evidence.contextRestore = { contextRestores: st.contextRestores, drawCalls: st.drawCalls };
    expectNoConsoleErrors(app);
  } finally {
    saveEvidence();
    await app.close();
  }
});

interface DynRes {
  enabled: boolean;
  engaged: string[];
  bound: 'gpu' | 'cpu' | null;
  scale: number;
  ms: number | null;
  steps: number;
  renderSize: [number, number];
  size: [number, number];
}

test('Target 60 fps (dynamic resolution): the 3D render scale follows the GPU time, the canvas does not', async () => {
  test.setTimeout(240_000);
  const app = await launchMock();
  const { page } = app;
  try {
    await pose(page, MOCK_POSES['mock-aerial-sw']);
    // off by default: full resolution
    let d = await hook<DynRes>(page, 'engine.dynres');
    expect(d.enabled).toBe(false);
    expect(d.renderSize).toEqual(d.size);
    const canvasSize = () =>
      page.evaluate(() => {
        const c = document.querySelector('[data-testid="engine-canvas"]') as HTMLCanvasElement;
        return [c.width, c.height];
      });
    const full = await canvasSize();
    // fewer frames per decision: the test window may draw only a few frames a second (the ladder, holds and
    // gain checks are the defaults)
    await hook(page, 'engine.experiment', { adaptive: { tuning: { settleFrames: 3, minSamples: 10 } } });
    d = await hook<DynRes>(page, 'engine.dynres', { setting: true });
    expect(d.enabled).toBe(true);
    // a GPU 2.4× over budget at full resolution (scaled by the pixel count): steps down to 2/3
    await hook(page, 'engine.dynres', { simulateMs: 40 });
    await expect
      .poll(async () => (await hook<DynRes>(page, 'engine.dynres')).scale, { timeout: 60_000 })
      .toBeCloseTo(2 / 3, 2);
    d = await hook<DynRes>(page, 'engine.dynres');
    expect(d.renderSize[0]).toBe(Math.round(d.size[0] * (2 / 3)));
    expect(d.renderSize[1]).toBe(Math.round(d.size[1] * (2 / 3)));
    // the canvas (and so the HUD over it) keeps its size; the frame is upscaled into it
    expect(await canvasSize()).toEqual(full);
    expect(await canvasNonBlank(page)).toBe(true);
    // the GPU ladder interleaves the render scale with MSAA and SSAO
    expect(d.engaged).toEqual(expect.arrayContaining(['scale11', 'scale10', 'msaa', 'scale9', 'scale8']));
    const post = await hook<{ post: { msaa: number } }>(page, 'engine.lighting');
    expect(post.post.msaa).toBe(0);
    await snap(page, 'dynres-067');
    evidence.dynres = { down: d };
    // a fast GPU: back up to full resolution, one step per hold
    await hook(page, 'engine.dynres', { simulateMs: 9 });
    await expect
      .poll(async () => (await hook<DynRes>(page, 'engine.dynres')).scale, { timeout: 60_000 })
      .toBe(1);
    await expect
      .poll(
        async () => (await hook<DynRes>(page, 'engine.dynres')).engaged.filter((id) => GPU_STEPS.test(id)),
        {
          timeout: 30_000,
        },
      )
      .toEqual([]);
    expect((await hook<{ post: { msaa: number } }>(page, 'engine.lighting')).post.msaa).toBe(4);
    // a slow CPU (simulated tick 30 ms, GPU 8 ms): the CPU steps, never the render scale
    await hook(page, 'engine.adaptive', { simulate: { gpuMs: 8, cpuMs: 30 } });
    await expect
      .poll(async () => (await hook<DynRes>(page, 'engine.dynres')).engaged, { timeout: 30_000 })
      .toEqual(expect.arrayContaining(['minimap', 'prepass', 'draw300', 'draw200']));
    d = await hook<DynRes>(page, 'engine.dynres');
    expect(d.engaged.filter((id) => id.startsWith('scale'))).toEqual([]);
    expect(d.renderSize).toEqual(d.size);
    const exp = await hook<{ minimap: { interval: number }; foliagePrepass: { mode: number } }>(
      page,
      'engine.experiment',
      {},
    );
    expect(exp.minimap.interval).toBe(66);
    expect(exp.foliagePrepass.mode).toBe(0);
    evidence.dynresCpu = d;
    await hook(page, 'engine.adaptive', { simulate: null });
    // switched off: full resolution, no measuring
    d = await hook<DynRes>(page, 'engine.dynres', { setting: false, simulateMs: null });
    expect(d.enabled).toBe(false);
    expect(d.engaged).toEqual([]);
    expect(d.renderSize).toEqual(d.size);
    // what the CPU steps replaced is back
    const back = await hook<{ minimap: { interval: number }; foliagePrepass: { mode: number } }>(
      page,
      'engine.experiment',
      {},
    );
    expect(back.minimap.interval).toBe(33);
    expect(back.foliagePrepass.mode).toBe(5);
    expect(await canvasNonBlank(page)).toBe(true);
    await pose(page, null);
    expectNoConsoleErrors(app);
  } finally {
    saveEvidence();
    await app.close();
  }
});

test('stress scene (~20k instances / ~11M tris) holds 60 fps', async () => {
  test.setTimeout(300_000);
  const app = await launchMock();
  const { page } = app;
  try {
    const t0 = Date.now();
    const loaded = await hook<
      (MapStats & { built: { instances: number; triangles: number; meshes: number } }) | null
    >(page, 'engine.loadStress', {});
    const loadMs = Date.now() - t0;
    expect(loaded).not.toBeNull();
    if (!loaded) throw new Error('stress scene did not load');
    const built = loaded.built;
    expect(built.instances).toBeGreaterThanOrEqual(20_000);
    expect(built.triangles).toBeGreaterThanOrEqual(10_000_000);
    expect(loaded.instances).toBe(built.instances);
    expect(loaded.instancedTris).toBe(built.triangles);
    expect(loaded.textures.failed).toBe(0);

    const aerial: Pose = { eye: [-130, -110, 75], target: [0, 0, 4], fovDeg: 70, orbitPeriod: 12 };
    const street: Pose = { eye: [-78, -60, 1.7], target: [10, 10, 2], fovDeg: 80 };
    const inside: Pose = { eye: [3, -2, 5.2], target: [30, 18, 4.6], fovDeg: 80 };

    const measure = async (name: string, p: Pose) => {
      await pose(page, p, 1500); // let culling / BVH idle work settle
      await hook(page, 'engine.resetFps');
      await page.waitForTimeout(5000);
      const s = await stats(page);
      const bench = await hook<Bench>(page, 'engine.bench', { frames: 120 });
      await snap(page, name);
      return {
        fps: s.fps,
        fpsAvg: s.fpsAvg,
        frames: s.frames,
        drawCalls: s.drawCalls,
        triangles: s.triangles,
        frameMsCpu: s.frameMs,
        cull: s.cull,
        bench,
      };
    };

    const results = {
      aerialOrbit: await measure('stress-aerial-orbit', aerial),
      street: await measure('stress-street', street),
      inside: await measure('stress-inside', inside),
    };
    const st = await stats(page);
    evidence.stress = {
      loadMs,
      built,
      loaded,
      map: st.map,
      dpr: st.dpr,
      size: st.size,
      quality: st.quality,
      shadows: st.shadows,
      raycastReady: st.raycastReady,
      results,
    };
    saveEvidence();

    for (const [name, r] of Object.entries(results)) {
      // rAF is vsync-capped (60 Hz panels report ~59.9); bench is the uncapped CPU+GPU frame time
      expect(r.fpsAvg, `${name} fpsAvg`).toBeGreaterThanOrEqual(58);
      expect(r.bench.msPerFrameSynced, `${name} ms/frame (synced)`).toBeLessThanOrEqual(1000 / 60);
      expect(r.drawCalls, `${name} draw calls`).toBeLessThan(3000);
    }
    expect(results.aerialOrbit.triangles).toBeGreaterThan(1_000_000);
    expect(await canvasNonBlank(page)).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    saveEvidence();
    await app.close();
  }
});
