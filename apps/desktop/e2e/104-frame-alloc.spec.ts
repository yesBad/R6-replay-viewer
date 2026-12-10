/**
 * Unit 104 (per-frame allocations) e2e, real round only: R6_REAL=1, R6_SHOTS_ROUND=<.rec>,
 * R6_SHOTS_CACHE=<asset cache dir>.
 *
 * Plays the same replay windows at 1× under each variant of R6_104_EXP (`{"name": {experiment}, …}`, default
 * `{"base": {}}`: the defaults), interleaved per window (A B, then B A), and records per variant:
 *  - allocation rate (MB/s of play and KB per drawn frame) and the top allocating functions, from a sampled heap
 *    profile that keeps objects collected by minor and major GCs (`HeapProfiler.startSampling`); R6_104_HEAP=0
 *    skips it;
 *  - GC count and main-thread pause per minute, from a trace of the renderer main thread (`v8` category:
 *    MinorGC / MajorGC and V8.GC* events);
 *  - rAF gaps over 20 ms (dropped frames at 60 Hz) and the engine tick p50 / p90 (`engine.trace`).
 * R6_104_WINDOWS (default `30,60,90`: start times, s), R6_104_SECONDS (default 10 per window),
 * R6_104_VIEWS (default `fpv,follow3p`), R6_104_WARM (default 120: drawn frames of unmeasured warm-up per view),
 * R6_104_RAW=1 (the raw heap profile per window). Output:
 * %TEMP%\r6-e2e\104\<R6_104_TAG|run>-alloc.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type CDPSession, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { launchApp } from './helpers';

const OUT = scratchDir('104');
const WARM_FRAMES = Number(process.env.R6_104_WARM ?? 120);
const TAG = process.env.R6_104_TAG ?? 'run';
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const EXP: Record<string, Record<string, unknown>> = JSON.parse(process.env.R6_104_EXP ?? '{"base":{}}');
const WINDOWS = (process.env.R6_104_WINDOWS ?? '30,60,90').split(',').map(Number);
const SECONDS = Number(process.env.R6_104_SECONDS ?? 10);
const VIEWS = (process.env.R6_104_VIEWS ?? 'fpv,follow3p').split(',');
const HEAP = process.env.R6_104_HEAP !== '0';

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

async function control(page: Page, fn: string, ...args: unknown[]) {
  await page.evaluate(
    ([f, a]) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (...x: unknown[]) => void>;
      c[f as string](...(a as unknown[]));
    },
    [fn, args] as const,
  );
}

interface HeapNode {
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
  selfSize: number;
  id: number;
  children: HeapNode[];
}

interface TraceEvent {
  name: string;
  cat: string;
  ph: string;
  pid: number;
  tid: number;
  ts: number;
  dur?: number;
  args?: { name?: string };
}

interface Window {
  variant: string;
  view: string;
  start: number;
  wallS: number;
  allocMB?: number;
  top?: Record<string, number>;
  gc: Record<string, { n: number; ms: number }>;
  rafFrames: number;
  over20: number;
  over33: number;
  over50: number;
  tickP50?: number;
  tickP90?: number;
  sections?: Record<string, number>;
}

const short = (url: string) => url.replace(/^.*\/(renderer|assets)\//, '').replace(/\?.*$/, '');

/**
 * Self bytes per function (name + script + line) over the sampled heap profile. A builtin (no script: `hypot`,
 * `replace`, an iterator's `next`) is charged to its nearest scripted caller as `builtin ← caller`.
 */
function heapSummary(head: HeapNode) {
  const by = new Map<string, number>();
  let total = 0;
  const walk = (n: HeapNode, caller: string) => {
    total += n.selfSize;
    const f = n.callFrame;
    const here = f.url ? `${f.functionName || '(anon)'} ${short(f.url)}:${f.lineNumber + 1}` : '';
    if (n.selfSize > 0) {
      const key = here || `${f.functionName || '(builtin)'} ← ${caller || '(root)'}`;
      by.set(key, (by.get(key) ?? 0) + n.selfSize);
    }
    for (const c of n.children) walk(c, here || caller);
  };
  walk(head, '');
  return { total, by };
}

/** GC events on the renderer's main thread: count and summed duration (ms) per event name. */
function gcSummary(events: TraceEvent[]) {
  const main = new Set<string>();
  for (const e of events)
    if (e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain')
      main.add(`${e.pid}:${e.tid}`);
  const out: Record<string, { n: number; ms: number }> = {};
  for (const e of events) {
    if (e.ph !== 'X' || !main.has(`${e.pid}:${e.tid}`)) continue;
    if (!/^(MinorGC|MajorGC|V8\.GC)/.test(e.name)) continue;
    const s = out[e.name] ?? { n: 0, ms: 0 };
    s.n++;
    s.ms += (e.dur ?? 0) / 1000;
    out[e.name] = s;
  }
  for (const s of Object.values(out)) s.ms = Math.round(s.ms * 10) / 10;
  return out;
}

async function startTrace(cdp: CDPSession): Promise<() => Promise<TraceEvent[]>> {
  const events: TraceEvent[] = [];
  const onData = (d: { value: unknown[] }) => {
    for (const e of d.value) events.push(e as TraceEvent);
  };
  cdp.on('Tracing.dataCollected', onData);
  await cdp.send('Tracing.start', {
    traceConfig: { includedCategories: ['v8', '__metadata'], recordMode: 'recordContinuously' },
    transferMode: 'ReportEvents',
  });
  return async () => {
    const done = new Promise<void>((resolve) => cdp.once('Tracing.tracingComplete', () => resolve()));
    await cdp.send('Tracing.end');
    await done;
    cdp.off('Tracing.dataCollected', onData);
    return events;
  };
}

/** Play the first window in `view` until WARM_FRAMES frames are drawn (at most 60 s), unmeasured. */
async function warm(page: Page, view: string): Promise<void> {
  await control(page, 'setCameraMode', view);
  await control(page, 'seek', WINDOWS[0]);
  await control(page, 'play');
  await page.evaluate(
    (n) =>
      new Promise<void>((done) => {
        let k = 0;
        const t0 = performance.now();
        const loop = () => {
          if (++k >= n || performance.now() - t0 > 60_000) done();
          else requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
      }),
    WARM_FRAMES,
  );
  await control(page, 'pause');
}

async function measureWindow(
  page: Page,
  cdp: CDPSession,
  variant: string,
  view: string,
  start: number,
  totals: Map<string, Map<string, number>>,
): Promise<Window> {
  await hook(page, 'engine.experiment', { reset: true });
  const exp = EXP[variant];
  if (Object.keys(exp).length) await hook(page, 'engine.experiment', exp);
  await control(page, 'setCameraMode', view);
  await control(page, 'seek', Math.max(0, start - 1.5));
  await control(page, 'play');
  await page.waitForTimeout(1500);
  // a full GC first, so every window starts from the same heap
  await cdp.send('HeapProfiler.collectGarbage');
  const stopTrace = await startTrace(cdp);
  if (HEAP)
    await cdp.send('HeapProfiler.startSampling', {
      samplingInterval: 8192,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    } as never);
  await hook(page, 'engine.trace', { start: true, longMs: 20 });
  const t0 = await page.evaluate(() => {
    const w = window as unknown as { __r104?: number[] };
    const raf: number[] = [];
    w.__r104 = raf;
    const loop = (t: number) => {
      if (w.__r104 !== raf) return;
      raf.push(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return performance.now();
  });
  await page.waitForTimeout(SECONDS * 1000);
  const { raf, t1 } = await page.evaluate(() => {
    const w = window as unknown as { __r104?: number[] };
    const r = w.__r104 ?? [];
    w.__r104 = undefined;
    return { raf: r, t1: performance.now() };
  });
  const trace = await hook<{
    tick: { p50: number; p90: number };
    sections: Record<string, number>;
  } | null>(page, 'engine.trace', { stop: true });
  const heap = HEAP
    ? ((await cdp.send('HeapProfiler.stopSampling')) as unknown as { profile: { head: HeapNode } })
    : null;
  const events = await stopTrace();
  await control(page, 'pause');
  const wallS = (t1 - t0) / 1000;
  const gaps: number[] = [];
  for (let i = 1; i < raf.length; i++) gaps.push(raf[i] - raf[i - 1]);
  const res: Window = {
    variant,
    view,
    start,
    wallS: Math.round(wallS * 10) / 10,
    gc: gcSummary(events),
    rafFrames: raf.length,
    over20: gaps.filter((g) => g > 20).length,
    over33: gaps.filter((g) => g > 33.4).length,
    over50: gaps.filter((g) => g > 50).length,
    tickP50: trace?.tick.p50,
    tickP90: trace?.tick.p90,
    sections: trace?.sections,
  };
  if (heap) {
    // R6_104_RAW=1: the raw sampled heap profile per window (for a look at whole call stacks)
    if (process.env.R6_104_RAW === '1')
      fs.writeFileSync(
        path.join(OUT, `${TAG}-${variant}-${view}-${start}.heapprofile`),
        JSON.stringify(heap.profile),
      );
    const { total, by } = heapSummary(heap.profile.head);
    res.allocMB = Math.round((total / 1e6) * 100) / 100;
    const acc = totals.get(variant) ?? new Map<string, number>();
    for (const [k, v] of by) acc.set(k, (acc.get(k) ?? 0) + v);
    totals.set(variant, acc);
    res.top = Object.fromEntries(
      [...by.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([k, v]) => [k, Math.round(v / 1e3)]),
    );
  }
  console.log(
    `[104] ${variant} ${view} @${start}: ${res.allocMB ?? '-'} MB in ${res.wallS} s, gc ${JSON.stringify(res.gc)}, >20 ms ${res.over20}/${res.rafFrames}, tick p50 ${res.tickP50} p90 ${res.tickP90}`,
  );
  return res;
}

test('real round: allocations and GC while playing', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-104-'));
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
    mainLog: path.join(OUT, `${TAG}-main.log`),
  });
  const { page } = app;
  const windows: Window[] = [];
  const totals = new Map<string, Map<string, number>>();
  const results: Record<string, unknown> = { variants: EXP, windows };
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 500 },
    );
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
    await control(page, 'pause');
    await control(page, 'setSpeed', 1);
    await page.waitForTimeout(3000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('HeapProfiler.enable');
    // unmeasured warm-up per view (programs, decals and fx of the first window), counted in drawn frames: on a
    // slow machine a fixed wall time draws too few frames, and the first measured window takes the compiles
    for (const view of VIEWS) await warm(page, view);
    const names = Object.keys(EXP);
    let flip = false;
    for (const view of VIEWS)
      for (const start of WINDOWS) {
        const order = flip ? [...names].reverse() : names;
        flip = !flip;
        for (const v of order) windows.push(await measureWindow(page, cdp, v, view, start, totals));
      }
    await hook(page, 'engine.experiment', { reset: true });
    await cdp.detach();
    // per variant: sums over its windows
    const summary: Record<string, unknown> = {};
    for (const v of names) {
      const ws = windows.filter((w) => w.variant === v);
      const wall = ws.reduce((a, w) => a + w.wallS, 0);
      const gc: Record<string, { n: number; ms: number }> = {};
      for (const w of ws)
        for (const [k, s] of Object.entries(w.gc)) {
          const g = gc[k] ?? { n: 0, ms: 0 };
          g.n += s.n;
          g.ms += s.ms;
          gc[k] = g;
        }
      const perMin = (x: number) => Math.round((x * 60 * 10) / Math.max(1e-3, wall)) / 10;
      const ticks = ws.map((w) => w.tickP50 ?? 0).sort((a, b) => a - b);
      // fps swings with machine load and the byte rate with it: per frame is the steadier number
      const frames = Math.max(
        1,
        ws.reduce((a, w) => a + w.rafFrames, 0),
      );
      const top = [...(totals.get(v) ?? new Map<string, number>()).entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30)
        .map(
          ([k, b]) =>
            `${(b / 1e6 / Math.max(1e-3, wall)).toFixed(3)} MB/s ${(b / 1e3 / frames).toFixed(1)} KB/frame ${k}`,
        );
      summary[v] = {
        wallS: Math.round(wall * 10) / 10,
        allocMBps: HEAP
          ? Math.round((ws.reduce((a, w) => a + (w.allocMB ?? 0), 0) / Math.max(1e-3, wall)) * 100) / 100
          : undefined,
        allocKBPerFrame: HEAP
          ? Math.round(((ws.reduce((a, w) => a + (w.allocMB ?? 0), 0) * 1e3) / frames) * 10) / 10
          : undefined,
        gcPerMin: Object.fromEntries(
          Object.entries(gc).map(([k, g]) => [k, { n: perMin(g.n), ms: perMin(g.ms) }]),
        ),
        over20PerMin: perMin(ws.reduce((a, w) => a + w.over20, 0)),
        over50PerMin: perMin(ws.reduce((a, w) => a + w.over50, 0)),
        framesPerS: Math.round((ws.reduce((a, w) => a + w.rafFrames, 0) / Math.max(1e-3, wall)) * 10) / 10,
        tickP50Median: ticks[Math.floor(ticks.length / 2)],
        top,
      };
    }
    results.summary = summary;
    // KB per drawn frame of the top 200 functions per variant: a function that runs once per tick costs the same
    // per frame at any frame rate, so these compare across variants (and runs) better than the totals
    results.perFrameKB = Object.fromEntries(
      names.map((v) => {
        const frames = Math.max(
          1,
          windows.filter((w) => w.variant === v).reduce((a, w) => a + w.rafFrames, 0),
        );
        const fns = [...(totals.get(v) ?? new Map<string, number>()).entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 200)
          .map(([k, b]) => [k, Math.round((b / 1e3 / frames) * 10) / 10]);
        return [v, Object.fromEntries(fns)];
      }),
    );
    console.log('[104] summary', JSON.stringify(summary, null, 1));
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-alloc.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});
