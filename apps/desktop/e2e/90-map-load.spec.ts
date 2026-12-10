/**
 * Map load time and first-use compile stalls (real data; not a gate). Opens R6_SHOTS_ROUND (R6_REAL=1) the way a
 * user does (playing once the loading screen is gone) and records:
 *   - `readyMs`: loading session start → loading screen ready (the loading store's own clock), and its stages;
 *   - the map's `phases` (engine.map: ensure, manifest, fetchBuffers, meshes, textures, merge, raycast, compile…);
 *   - programs at ready and 10 s later, the programs compiled in between (names);
 *   - rAF intervals over the first 10 s after ready: max, count over 50 / 100 ms, the worst ones (time after ready);
 *   - `loadFrames`: the same over the load itself (start → ready), and each process's peak memory (`memory`);
 *   - `digest` with R6_ML_EARLY_EXP='{"mapLoad":{"digest":true}}': a hash of the built map (unit 98);
 *   - R6_ML_RELOAD=1: the same map loaded again (`engine.reloadMap`) and a seek, timed the same way;
 *   - R6_ML_MEMTRACE=1: `memTrace`, a sample every 500 ms until ready (unit 98): the renderer's working set, the
 *     main thread's JS heap and ArrayBuffer bytes, and the map stage's detail text.
 * Settings as spec 46 (R6_SHOTS_CACHE: the asset cache dir). R6_ML_EXP='{"name": {experiment}, …}' reloads the map
 * once per experiment after `engine.experiment(x)` and times it the same way. R6_ML_EARLY_EXP='{…}' applies one
 * experiment as soon as the engine exists (before the map load starts).
 * Output: %TEMP%\r6-e2e\map-load\<R6_ML_TAG|run>.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { launchApp } from './helpers';

const OUT = scratchDir('map-load');
const TAG = process.env.R6_ML_TAG ?? 'run';
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const WINDOW_MS = Number(process.env.R6_ML_WINDOW_MS ?? 10_000);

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

/** rAF timestamps (performance.now) from now on, kept in window.__r6frames. */
async function recordFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __r6frames?: number[] };
    if (w.__r6frames) return;
    const out: number[] = [];
    w.__r6frames = out;
    const tick = (t: number) => {
      out.push(t);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

interface CpuNode {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
  children?: number[];
}

/** Sampled JS profile of the renderer from now until the returned stop() (R6_ML_CPUPROF=1). */
async function startProfile(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
  await cdp.send('Profiler.start');
  return async () => {
    const { profile } = (await cdp.send('Profiler.stop')) as unknown as {
      profile: {
        nodes: CpuNode[];
        startTime: number;
        endTime: number;
        samples: number[];
        timeDeltas: number[];
      };
    };
    await cdp.detach();
    const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    const selfUs = new Map<number, number>();
    for (let i = 0; i < profile.samples.length; i++)
      selfUs.set(profile.samples[i], (selfUs.get(profile.samples[i]) ?? 0) + (profile.timeDeltas[i] ?? 0));
    const key = (n: CpuNode) =>
      `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.split('/').pop()}:${n.callFrame.lineNumber + 1}`;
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
    // who calls the slow native calls (sync GL: links, readbacks): stacks of native frames by self time
    const parent = new Map<number, number>();
    for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
    const stacks = new Map<string, number>();
    for (const [id, us] of selfUs) {
      const n = byId.get(id);
      if (!n || n.callFrame.url || us < 20_000) continue;
      const chain: string[] = [];
      for (let p: number | undefined = id; p !== undefined && chain.length < 18; p = parent.get(p)) {
        const q = byId.get(p);
        if (q) chain.push(key(q));
      }
      const k = chain.join(' < ');
      stacks.set(k, (stacks.get(k) ?? 0) + us);
    }
    const top = (m: Map<string, number>) =>
      [...m.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 70)
        .map(([k, v]) => `${(v / 1000).toFixed(0)}ms ${k}`);
    return {
      wallMs: Math.round((profile.endTime - profile.startTime) / 1000),
      self: top(self).slice(0, 40),
      total: top(total).slice(0, 40),
      stacks: top(stacks).slice(0, 30),
    };
  };
}

async function programNames(page: Page): Promise<string[]> {
  return (await hook<{ name: string; cacheKey: string }[]>(page, 'engine.programs').catch(() => [])).map(
    (p) => `${p.name}`,
  );
}

/** Frame intervals over [from, from + ms] (performance.now clock). */
async function window10(page: Page, from: number, ms: number) {
  const ts = await page.evaluate(
    ([a, b]) =>
      ((window as unknown as { __r6frames?: number[] }).__r6frames ?? []).filter((t) => t >= a && t <= b),
    [from - 1000, from + ms] as const,
  );
  const iv: { at: number; ms: number }[] = [];
  for (let i = 1; i < ts.length; i++)
    if (ts[i] >= from) iv.push({ at: Math.round(ts[i] - from), ms: ts[i] - ts[i - 1] });
  const sorted = [...iv].sort((x, y) => y.ms - x.ms);
  return {
    frames: iv.length,
    max: Math.round(sorted[0]?.ms ?? 0),
    over50: iv.filter((x) => x.ms > 50).length,
    over100: iv.filter((x) => x.ms > 100).length,
    mean: Math.round((iv.reduce((a, x) => a + x.ms, 0) / Math.max(1, iv.length)) * 10) / 10,
    worst: sorted.slice(0, 8).map((x) => `${x.ms.toFixed(0)}ms@${x.at}`),
  };
}

async function settle(page: Page, from: number, label: string, results: Record<string, unknown>) {
  const before = await programNames(page);
  const now = await page.evaluate(() => performance.now());
  await page.waitForTimeout(Math.max(0, from + WINDOW_MS - now) + 300);
  const after = await programNames(page);
  const seen = new Set(before);
  const fresh = after.filter((n) => !seen.has(n));
  const win = await window10(page, from, WINDOW_MS);
  const row = { ...win, programsAtStart: before.length, programsAfter: after.length, compiledDuring: fresh };
  results[label] = row;
  console.log(`[ml] ${label}`, JSON.stringify(row));
}

test('real round: map load and first 10 s', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-ml-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const t0 = Date.now();
  const app = await launchApp({
    mock: false,
    env: {
      R6_OPEN_REPLAY: ROUND,
      R6_USER_DATA_DIR: ud,
    },
    timeoutMs: 180_000,
  });
  const { page } = app;
  const results: Record<string, unknown> = { round: path.basename(ROUND), launchMs: Date.now() - t0 };
  try {
    await recordFrames(page);
    if (process.env.R6_ML_EARLY_EXP) {
      // before the map starts loading: as soon as the player's engine exists
      await page.waitForFunction(() => !!window.__r6test?.hooks['engine.experiment'], undefined, {
        timeout: 60_000,
        polling: 20,
      });
      results.earlyExp = await hook(page, 'engine.experiment', JSON.parse(process.env.R6_ML_EARLY_EXP));
    }
    // R6_ML_CPUPROF=1: from launch to ready; =after: the WINDOW_MS after ready
    const stopProfile = process.env.R6_ML_CPUPROF === '1' ? await startProfile(page) : null;
    // R6_ML_MEMTRACE=1 (unit 98): working set, main-thread heap and ArrayBuffer bytes, map detail; every 500 ms
    const memTrace: { t: number; tabMB: number; heapMB: number; backingMB?: number; map?: string }[] = [];
    let tracing = process.env.R6_ML_MEMTRACE === '1';
    const traceLoop = (async () => {
      if (!tracing) return;
      const cdp = await page.context().newCDPSession(page);
      while (tracing) {
        const t = Date.now() - t0;
        const tab = await app.app
          .evaluate(
            ({ app: a }) => a.getAppMetrics().find((m) => m.type === 'Tab')?.memory.workingSetSize ?? 0,
          )
          .catch(() => 0);
        const heap = (await cdp.send('Runtime.getHeapUsage').catch(() => null)) as {
          usedSize: number;
          backingStorageSize?: number;
        } | null;
        const map = await page
          .evaluate(() => {
            const l = window.__r6test?.call('loading') as {
              stages?: { id: string; detail?: string }[];
            } | null;
            return l?.stages?.find((x) => x.id === 'map')?.detail;
          })
          .catch(() => undefined);
        memTrace.push({
          t,
          tabMB: Math.round(tab / 1024),
          heapMB: Math.round((heap?.usedSize ?? 0) / 2 ** 20),
          backingMB:
            heap?.backingStorageSize !== undefined
              ? Math.round(heap.backingStorageSize / 2 ** 20)
              : undefined,
          map,
        });
        await new Promise((r) => setTimeout(r, 500));
      }
      await cdp.detach().catch(() => {});
    })();
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await page.waitForFunction(
      () => {
        const l = window.__r6test?.call('loading') as { ready?: boolean; key?: string } | null;
        return !!l?.key && !!l.ready && (window.__r6test?.isReady('map') ?? false);
      },
      undefined,
      { timeout: 900_000, polling: 100 },
    );
    const loading = (await page.evaluate(() => window.__r6test?.call('loading'))) as {
      elapsedMs: number;
      startedAt: number;
      readyAt: number;
      stages: { id: string; elapsedMs?: number; state: string }[];
    };
    results.wallSinceLaunchMs = Date.now() - t0;
    tracing = false;
    await traceLoop;
    if (memTrace.length) {
      results.memTrace = memTrace;
      const peak = memTrace.reduce((a, b) => (b.tabMB > a.tabMB ? b : a));
      const heapPeak = memTrace.reduce((a, b) => (b.heapMB > a.heapMB ? b : a));
      console.log('[ml] memtrace peak', JSON.stringify({ peak, heapPeak, samples: memTrace.length }));
    }
    if (stopProfile) {
      results.cpuprofile = await stopProfile();
      console.log('[ml] cpu', JSON.stringify(results.cpuprofile, null, 1));
    }
    results.readyMs = loading.elapsedMs;
    results.stages = Object.fromEntries(
      loading.stages.map((s) => [s.id, `${s.state} ${s.elapsedMs ?? '-'}`]),
    );
    // unit 98: frame gaps while the loading screen is up (the overlay animates only between them), and the
    // processes' peak working sets (Windows peak since launch: the load's peak)
    results.loadFrames = await window10(page, loading.startedAt, loading.readyAt - loading.startedAt);
    results.memory = await app.app.evaluate(({ app: a }) =>
      a.getAppMetrics().map((m) => ({
        type: m.type,
        peakMB: Math.round(m.memory.peakWorkingSetSize / 1024),
        workingSetMB: Math.round(m.memory.workingSetSize / 1024),
      })),
    );
    console.log('[ml] load frames', JSON.stringify(results.loadFrames), JSON.stringify(results.memory));
    const map = (await page.evaluate(() => window.__r6test?.call('engine.map'))) as {
      phases: Record<string, number>;
      loadMs: number;
      textures: unknown;
      textureBytes: number;
      materialsDeduped: number;
      digest?: unknown;
    } | null;
    results.phases = map?.phases;
    // R6_ML_EARLY_EXP='{"mapLoad":{"digest":true}}': a hash of the built map (unit 98, worker on / off)
    if (map?.digest) {
      results.digest = map.digest;
      console.log('[ml] digest', JSON.stringify(map.digest));
    }
    results.loadMs = map?.loadMs;
    results.textures = map?.textures;
    results.materials = map?.materialsDeduped;
    console.log('[ml] ready', JSON.stringify({ readyMs: results.readyMs, stages: results.stages }));
    console.log('[ml] phases', JSON.stringify(results.phases));
    const stopAfter = process.env.R6_ML_CPUPROF === 'after' ? await startProfile(page) : null;
    await settle(page, loading.readyAt, 'first10s', results);
    if (stopAfter) {
      results.cpuprofileAfter = await stopAfter();
      console.log('[ml] cpu after ready', JSON.stringify(results.cpuprofileAfter, null, 1));
    }
    results.gl = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2');
      const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
      return {
        renderer: dbg && gl ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
        parallel: !!gl?.getExtension('KHR_parallel_shader_compile'),
      };
    });
    const log = await hook<{
      created: number;
      entries: { at: number; ms: number; programs: string[] }[];
      firstUses: { at: number; ms: number; program: string; linked: boolean }[];
    }>(page, 'engine.compileLog', { since: loading.startedAt });
    results.compileLog = {
      created: log.created,
      entries: log.entries.map(
        (e) =>
          `${Math.round(e.at - loading.readyAt)} ${e.ms}ms +${e.programs.length} ${e.programs.slice(0, 6).join(' ')}`,
      ),
      firstUses: log.firstUses.map(
        (e) =>
          `${Math.round(e.at - loading.readyAt)} ${e.ms}ms ${e.linked ? 'linked' : 'LINKING'} ${e.program}`,
      ),
    };
    console.log('[ml] gl', JSON.stringify(results.gl), 'gate', JSON.stringify(results.programGate));
    console.log(
      '[ml] compileLog (t after ready, frame ms, new programs)',
      JSON.stringify(results.compileLog, null, 1),
    );

    if (process.env.R6_ML_IOPROBE === '1') {
      const baseUrl = (
        (await page.evaluate(() => window.__r6test?.call('engine.map'))) as { baseUrl?: string } | null
      )?.baseUrl;
      results.io = await page.evaluate(async (base) => {
        if (!base) return null;
        const url = `${base}manifest.json`;
        const manifest = (await (await fetch(url)).json()) as {
          buffers?: { uri: string }[];
          textures?: { uri: string }[];
        };
        const t0 = performance.now();
        let bytes = 0;
        for (const b of manifest.buffers ?? [])
          bytes += (await (await fetch(base + b.uri)).arrayBuffer()).byteLength;
        const buffersMs = performance.now() - t0;
        const list = (manifest.textures ?? []).map((t) => t.uri);
        let next = 0;
        let tbytes = 0;
        const t1 = performance.now();
        await Promise.all(
          Array.from({ length: 12 }, async () => {
            while (next < list.length) {
              const u = list[next++];
              tbytes += (await (await fetch(base + u)).arrayBuffer()).byteLength;
            }
          }),
        );
        const texMs = performance.now() - t1;
        return {
          buffers: {
            ms: Math.round(buffersMs),
            mb: Math.round(bytes / 1e6),
            mbps: Math.round(bytes / 1e3 / buffersMs),
          },
          textures: {
            n: list.length,
            ms: Math.round(texMs),
            mb: Math.round(tbytes / 1e6),
            mbps: Math.round(tbytes / 1e3 / texMs),
          },
        };
      }, baseUrl);
      console.log('[ml] io', JSON.stringify(results.io));
    }
    const reload = async (label: string) => {
      const r0 = Date.now();
      const st = await hook<{ phases: Record<string, number> } | null>(page, 'engine.reloadMap');
      const shownAt = await page.evaluate(() => performance.now());
      results[`${label}Ms`] = Date.now() - r0;
      results[`${label}Phases`] = st?.phases;
      console.log(`[ml] ${label}`, results[`${label}Ms`], JSON.stringify(st?.phases));
      await settle(page, shownAt, `${label}10s`, results);
    };
    const exps: Record<string, Record<string, unknown>> = JSON.parse(process.env.R6_ML_EXP ?? '{}');
    for (const [name, x] of Object.entries(exps)) {
      results[`exp:${name}`] = await hook(page, 'engine.experiment', x);
      await reload(`reload+${name}`);
      await hook(page, 'engine.experiment', { reset: true });
    }
    if (process.env.R6_ML_RELOAD === '1') {
      await reload('reload');
      const s0 = await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.seek(60);
        return performance.now();
      });
      await settle(page, s0, 'seek60', results);
    }
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}.json`), JSON.stringify(results, null, 1));
    console.log(`[ml] wrote ${path.join(OUT, `${TAG}.json`)}`);
    await app.close();
  }
});
