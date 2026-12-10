/**
 * Memory unit e2e: renderer RAM / VRAM per category on a real round, A/B against the previous behaviour.
 *
 * R6_REAL=1, R6_SHOTS_ROUND=<.rec>, R6_SHOTS_CACHE=<asset cache dir>. For every variant in R6_83_VARIANTS
 * (default `base,mem`: base = every memory flag off through `R6_EXPERIMENT`, mem = the defaults) the app is
 * launched on the round, and once the map and the characters are ready:
 *   - `engine.memory`: GL bytes the context allocated (textures / buffers / renderbuffers; on a machine
 *     without a GPU that is software WebGL's RAM in the GPU process), attributed per category, CPU bytes
 *     three objects still hold, renderer.info.memory and the JS heap (after a forced GC);
 *   - `app.getAppMetrics()` (working set / private bytes per process: browser = main, renderer, GPU) and
 *     the main process's `process.memoryUsage()`;
 *   - canvas screenshots of a first-person and a third-person view (twice each, for the noise floor).
 * The variants' screenshots are then diffed (mean absolute difference per channel, share of pixels off by
 * more than 8 levels). Output: %TEMP%\r6-e2e\83-memory\<R6_83_TAG|run>-*.{json,png}.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { PNG } from 'pngjs';
import { launchApp } from './helpers';

const OUT = scratchDir('83-memory');
const TAG = process.env.R6_83_TAG ?? 'run';
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const T = Number(process.env.R6_83_T ?? 60);
const OFF = {
  shareCharacterTextures: false,
  releaseCharacterImages: false,
  releaseGltfBuffers: false,
  releaseGiCpu: false,
  compressCharacterTextures: false,
  evictRoundCharacters: false,
};
const VARIANTS: Record<string, Record<string, unknown>> = {
  base: { trackGl: true, memory: OFF },
  mem: { trackGl: true },
  // opt-in: BC1 normal / ORM maps as well
  memData: { trackGl: true, memory: { compressCharacterDataMaps: true } },
  // unit 116: map chunks with their own vertex buffers and one draw each (as before the unit)
  chunkOld: { trackGl: true, mapLoad: { chunkShare: false }, chunkMultiDraw: false },
};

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

async function canvasShot(page: Page, file: string): Promise<void> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file });
  await style.evaluate((n) => (n as HTMLElement).remove());
}

function diff(a: string, b: string) {
  const pa = PNG.sync.read(fs.readFileSync(a));
  const pb = PNG.sync.read(fs.readFileSync(b));
  if (pa.width !== pb.width || pa.height !== pb.height) return { sizeMismatch: true };
  let sum = 0;
  let off8 = 0;
  let max = 0;
  const n = pa.width * pa.height;
  for (let i = 0; i < n * 4; i += 4) {
    let px = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(pa.data[i + c] - pb.data[i + c]);
      sum += d;
      if (d > px) px = d;
    }
    if (px > 8) off8++;
    if (px > max) max = px;
  }
  return {
    meanAbs: Math.round((sum / (n * 3)) * 1000) / 1000,
    off8: Math.round((off8 / n) * 1e5) / 1e5,
    max,
  };
}

/** Force a GC, then the exact V8 heap usage (performance.memory is bucketed). */
async function gcHeap(page: Page): Promise<Record<string, number> | null> {
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('HeapProfiler.collectGarbage');
    const u = (await cdp.send('Runtime.getHeapUsage')) as unknown as Record<string, number>;
    await cdp.detach();
    return u;
  } catch {
    return null; // no CDP in this context
  }
}

interface HeapNode {
  callFrame: { functionName: string; url: string; lineNumber: number };
  selfSize: number;
  children: HeapNode[];
}

/** Live bytes by allocating function (self) and by the first app frame on the stack (R6_83_HEAP=1). */
function heapTop(root: HeapNode) {
  const self = new Map<string, number>();
  const app = new Map<string, number>();
  const name = (n: HeapNode) =>
    `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber}`;
  const walk = (n: HeapNode, appFrame: string) => {
    const isApp = /assets\/index-|renderer/.test(n.callFrame.url);
    const here = isApp ? name(n) : appFrame;
    if (n.selfSize) {
      self.set(name(n), (self.get(name(n)) ?? 0) + n.selfSize);
      app.set(here, (app.get(here) ?? 0) + n.selfSize);
    }
    for (const c of n.children) walk(c, here);
  };
  walk(root, '(no app frame)');
  const top = (m: Map<string, number>) =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([k, v]) => `${(v / 1048576).toFixed(1)} MB ${k}`);
  return { self: top(self), byAppFrame: top(app) };
}

async function processMetrics(app: ElectronApplication) {
  return app.evaluate(({ app: a }) => ({
    main: process.memoryUsage(),
    processes: a.getAppMetrics().map((m) => ({
      type: m.type,
      name: m.name,
      workingSetKB: m.memory.workingSetSize,
      peakKB: m.memory.peakWorkingSetSize,
      privateKB: m.memory.privateBytes,
    })),
  }));
}

/**
 * R6_83_SETTINGS='{"<variant>":{"render":{"quality":"low"}}}' (unit 107): settings merged one level deep per
 * section into that variant's settings file (memory and load time per preset). A variant missing from
 * VARIANTS runs with `{ trackGl: true }`. R6_83_VIEWS (default `fpv,follow3p`; empty = none) picks the
 * screenshot views, so a loaded machine can measure memory without them.
 */
const VIEWS = (process.env.R6_83_VIEWS ?? 'fpv,follow3p').split(',').filter(Boolean);
const VARIANT_SETTINGS: Record<string, Record<string, Record<string, unknown>>> = JSON.parse(
  process.env.R6_83_SETTINGS ?? '{}',
);

async function runVariant(name: string, exp: Record<string, unknown>) {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-83-'));
  const settings: Record<string, Record<string, unknown>> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  for (const [k, v] of Object.entries(VARIANT_SETTINGS[name] ?? {}))
    settings[k] = { ...(settings[k] ?? {}), ...v };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: {
      R6_OPEN_REPLAY: ROUND,
      R6_USER_DATA_DIR: ud,
      R6_EXPERIMENT: JSON.stringify(exp),
    },
    timeoutMs: 180_000,
  });
  const { page } = app;
  const out: Record<string, unknown> = { variant: name, experiment: exp };
  const heap = process.env.R6_83_HEAP === '1' ? await page.context().newCDPSession(page) : null;
  await heap?.send('HeapProfiler.startSampling', { samplingInterval: 65536 });
  const shots: Record<string, string[]> = {};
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
    out.mapReadyMs = Date.now() - t0;
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    out.readyMs = Date.now() - t0;
    for (const view of VIEWS) {
      await page.evaluate(
        ([tt, vv]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(0);
          c.setCameraMode(vv as never);
        },
        [T, view] as const,
      );
      await page.waitForTimeout(8000);
      shots[view] = [];
      for (const k of [0, 1]) {
        const f = path.join(OUT, `${TAG}-${name}-${view}-${k}.png`);
        await canvasShot(page, f);
        shots[view].push(f);
        await page.waitForTimeout(2000);
      }
    }
    out.heapUsage = await gcHeap(page);
    if (process.env.R6_83_SNAPSHOT === '1') {
      // full heap snapshot (for attributing ArrayBuffer backing stores offline)
      const cdp = await page.context().newCDPSession(page);
      const file = path.join(OUT, `${TAG}-${name}.heapsnapshot`);
      const fd = fs.openSync(file, 'w');
      cdp.on('HeapProfiler.addHeapSnapshotChunk', (e) => fs.writeSync(fd, e.chunk));
      await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
      fs.closeSync(fd);
      await cdp.detach();
    }
    out.memory = await hook(page, 'engine.memory');
    if (heap) {
      const { profile } = (await heap.send('HeapProfiler.getSamplingProfile')) as unknown as {
        profile: { head: HeapNode };
      };
      out.heapTop = heapTop(profile.head);
      await heap.send('HeapProfiler.stopSampling');
    }
    out.process = await processMetrics(app.app);
    out.engine = await page.evaluate(() => window.__r6test?.call('engine'));
    out.shots = shots;
    out.phases = await page.evaluate(
      () => (window.__r6test?.call('engine.map') as { phases?: unknown } | null)?.phases,
    );
    console.log(
      `[83] ${name}`,
      JSON.stringify({ memory: out.memory, heap: out.heapUsage, process: out.process }, null, 1),
    );
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-${name}.json`), JSON.stringify(out, null, 1));
    await app.close();
  }
  return { out, shots };
}

test('real round: renderer memory per category, A/B', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const names = (process.env.R6_83_VARIANTS ?? 'base,mem').split(',');
  const res: Record<string, Awaited<ReturnType<typeof runVariant>>> = {};
  for (const n of names) res[n] = await runVariant(n, VARIANTS[n] ?? { trackGl: true });
  const diffs: Record<string, unknown> = {};
  for (const n of names)
    for (const [view, f] of Object.entries(res[n].shots)) diffs[`${n}-${view}-noise`] = diff(f[0], f[1]);
  if (names.length >= 2) {
    const [a, b] = names;
    for (const view of Object.keys(res[a].shots))
      if (res[b].shots[view])
        diffs[`${a}-vs-${b}-${view}`] = diff(res[a].shots[view][0], res[b].shots[view][0]);
  }
  console.log('[83] diffs', JSON.stringify(diffs, null, 1));
  fs.writeFileSync(path.join(OUT, `${TAG}-diffs.json`), JSON.stringify(diffs, null, 1));
  for (const n of names) expect((res[n].out.memory as { gl: unknown } | undefined)?.gl).toBeTruthy();
});
