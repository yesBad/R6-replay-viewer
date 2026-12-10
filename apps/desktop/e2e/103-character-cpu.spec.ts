/**
 * Unit 103 (character CPU) e2e: the characters' per-frame CPU while the replay plays, A/B interleaved.
 *
 * Mock (always): the switches reach the engine, a mock round plays with the pose skip on and off and the
 * counters move (players posed / skipped off screen, pose writes skipped while paused). Image A/B: the canvas
 * with the switches on (`new`), off (`old`) and on again (`same`, the repeat run) in follow3p, overhead and fpv
 * after a seek (the poses must follow it), and with a free camera that looks away from every body and back
 * (culled, then posed on re-entry), after a `warm` pass. `new` must differ from `old` no more than from `same`.
 * Shots and diffs: %TEMP%\r6-e2e\103\mock-parity\.
 *
 * Real (R6_REAL=1, R6_SHOTS_ROUND=<.rec>, R6_SHOTS_CACHE=<asset cache>): for every R6_103_TIMES (default 60,90)
 * × R6_103_VIEWS (default fpv,follow3p,overhead), R6_103_REPS (default 3) rounds of: for each variant,
 * `engine.experiment(variant)`, seek to t, play at 1×, settle R6_103_SETTLE ms, `engine.profile` over
 * R6_103_FRAMES (default 120) frames; then pause. Every variant sees the same stretch of the replay, and the
 * rounds interleave them (other load on the machine hits all of them alike).
 * Variants (R6_103_EXP, JSON name → experiment): default `new` (shipped), `old` (pose skip and change-only
 * bone writes off) and `same` (a control repeat of `new`). R6_103_TRACE=1 adds an `engine.trace` per block
 * (long frames, time between ticks). R6_103_SHOTS=1 a paused screenshot per variant (real rounds show player
 * names: %TEMP% only, never commit). R6_103_TIER (texture tier, default 2) and R6_103_SIZE (viewport `WxH`,
 * default 1600x900) shrink the GPU footprint on a shared GPU; neither changes the characters' CPU work.
 * R6_103_QUALITY=low|medium|high|ultra sets the render preset (low: 512 px textures, no shadows or post).
 * R6_103_UD=<dir> keeps the app profile across runs, so the GPU program cache spares later runs the shader
 * compiles. Each block sets all three of the unit's keys (no `reset`, which also rebuilds the env map).
 * Output: %TEMP%\r6-e2e\103\<R6_103_TAG|run>-real.json (per block and the median per variant).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { PNG } from 'pngjs';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const OUT = scratchDir('103');
const TAG = process.env.R6_103_TAG ?? 'run';
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const OLD = { charPoseCull: false, boneUploadDirty: false };
/** The unit's keys as shipped: every block sets all of them (no `reset`, which also rebuilds GPU state). */
const BASE = { charPoseCull: true, boneUploadDirty: true, charAnimRate: false };
const VARIANTS: Record<string, Record<string, unknown>> = process.env.R6_103_EXP
  ? JSON.parse(process.env.R6_103_EXP)
  : { new: {}, old: OLD, same: {} };

interface Summary {
  mean: number;
  p10?: number;
  p50: number;
  p90?: number;
  max: number;
}
interface Profile {
  frames: number;
  interval: Summary;
  cpuTotal: Summary;
  sections: Record<string, { frames: number; cpu: Summary; cpuPerFrame: number }>;
}
interface CharStats {
  cpu: { posed: number; culled: number; rated: number; boneSkips: number; boneWrites: number };
  visible: number;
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

async function control(
  page: Page,
  op: 'play' | 'pause' | 'seek' | 'follow' | 'setCameraMode',
  arg?: unknown,
) {
  await page.evaluate(
    ([o, a]) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (...x: unknown[]) => void>;
      c[o as string](a);
    },
    [op, arg] as const,
  );
}

/** Canvas pixels only: every element that neither is nor holds the engine canvas is hidden meanwhile. */
async function canvasShot(page: Page, file: string): Promise<void> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file, timeout: 120_000 });
  await style.evaluate((n) => (n as HTMLElement).remove());
}

/** Share of pixels with a channel more than 8 levels apart, and the largest channel difference. */
function pixelDiff(a: string, b: string): { frac: number; max: number } {
  const pa = PNG.sync.read(fs.readFileSync(a));
  const pb = PNG.sync.read(fs.readFileSync(b));
  if (pa.width !== pb.width || pa.height !== pb.height) return { frac: 1, max: 255 };
  let n = 0;
  let max = 0;
  for (let i = 0; i < pa.data.length; i += 4) {
    let d = 0;
    for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(pa.data[i + c] - pb.data[i + c]));
    if (d > 8) n++;
    if (d > max) max = d;
  }
  return { frac: n / (pa.width * pa.height), max };
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

/** One measured block: the variant on, the stretch from t played, the profile and the counters at its end. */
async function block(page: Page, variant: Record<string, unknown>, t: number, frames: number) {
  await hook(page, 'engine.experiment', { ...BASE, ...variant });
  await control(page, 'pause');
  await control(page, 'seek', t);
  await page.waitForTimeout(400);
  await control(page, 'play');
  await page.waitForTimeout(Number(process.env.R6_103_SETTLE ?? 600));
  const trace = process.env.R6_103_TRACE === '1';
  if (trace) await hook(page, 'engine.trace', { start: true, longMs: 50 });
  const prof = trace ? null : await hook<Profile>(page, 'engine.profile', { frames });
  if (trace) await page.waitForTimeout((frames / 60) * 1000);
  const tr = trace ? await hook<Record<string, unknown>>(page, 'engine.trace', { stop: true }) : null;
  const chars = (await page.evaluate(() => window.__r6test?.call('characters'))) as CharStats;
  await control(page, 'pause');
  const c = prof?.sections.chars;
  return {
    chars: c ? r2(c.cpuPerFrame) : undefined,
    charsP10: c?.cpu.p10,
    charsP50: c?.cpu.p50,
    cpuP10: prof?.cpuTotal.p10,
    cpuP50: prof?.cpuTotal.p50,
    cpuMean: prof?.cpuTotal.mean,
    intervalP50: prof?.interval.p50,
    frames: prof?.frames,
    posed: chars.cpu.posed,
    culled: chars.cpu.culled,
    rated: chars.cpu.rated,
    visible: chars.visible,
    trace: tr
      ? {
          tick: tr.tick,
          gap: tr.gap,
          over50: tr.over50,
          sections: tr.sections,
          long: (tr.long as unknown[]).length,
        }
      : undefined,
  };
}

test('mock round: the switches reach the engine and the counters move', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'fpv',
    seek: 60,
    paused: true,
  });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'characters');
    const state = await hook<Record<string, unknown>>(page, 'engine.experiment', { charAnimRate: true });
    expect(state.charPoseCull).toBe(true);
    expect(state.boneUploadDirty).toBe(true);
    expect((state.charAnimRate as { on: boolean }).on).toBe(true);
    const reset = await hook<Record<string, unknown>>(page, 'engine.experiment', { reset: true });
    expect((reset.charAnimRate as { on: boolean }).on).toBe(false);
    await page.waitForTimeout(500);
    // paused: the poses repeat, their writes are skipped
    const a = (await page.evaluate(() => window.__r6test?.call('characters'))) as CharStats;
    await page.waitForTimeout(500);
    const b = (await page.evaluate(() => window.__r6test?.call('characters'))) as CharStats;
    expect(b.cpu.boneSkips).toBeGreaterThan(a.cpu.boneSkips);
    // a camera looking at the sky: no body in view, none posed but the followed one's drive (fpv: hidden);
    // with the switch off, every shown body is posed
    await hook(page, 'engine.setCamera', { eye: [0, 0, 300], target: [60, 0, 400], fovDeg: 60 });
    const on = await block(page, {}, 60, 30);
    const off = await block(page, OLD, 60, 30);
    await hook(page, 'engine.setCamera', null);
    console.log('[103] mock', JSON.stringify({ on, off }));
    expect(on.visible).toBeGreaterThan(2);
    expect(on.culled).toBe(on.visible);
    expect(on.posed).toBeLessThanOrEqual(1);
    expect(off.culled).toBe(0);
    expect(off.posed).toBeGreaterThanOrEqual(off.visible);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('mock round: the same image with the switches on and off (follow3p, overhead, fpv, re-entry)', async () => {
  test.setTimeout(600_000);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'follow3p',
    seek: 60,
    paused: true,
  });
  const { page } = app;
  const dir = path.join(OUT, 'mock-parity');
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const f of ['engine', 'map', 'characters']) await waitForFeature(page, f);
    await page.waitForTimeout(1500);
    const shots: Record<string, Record<string, string>> = {};
    const take = async (name: string, variant: string) => {
      const file = path.join(dir, `${name}-${variant}.png`);
      await canvasShot(page, file);
      shots[name] = { ...(shots[name] ?? {}), [variant]: file };
    };
    // `warm` (not compared): the first pass after launch differs in the tactical overlay (the followed
    // player's marker), so every compared pass follows a full pass
    for (const [vn, x] of Object.entries({ warm: {}, new: {}, old: OLD, same: {} })) {
      await hook(page, 'engine.experiment', { ...BASE, ...x });
      for (const v of ['follow3p', 'overhead', 'fpv']) {
        await control(page, 'setCameraMode', v);
        await control(page, 'seek', 58);
        await page.waitForTimeout(600);
        await control(page, 'seek', 66); // a new pose for every body: the change-only writes must follow
        await page.waitForTimeout(1500);
        await take(v, vn);
      }
      // every body off the view (culled), a seek meanwhile, then back on them (posed on re-entry)
      await control(page, 'setCameraMode', 'free');
      await hook(page, 'engine.setCamera', { eye: [0, 0, 300], target: [60, 0, 400], fovDeg: 60 });
      await control(page, 'seek', 70);
      await page.waitForTimeout(800);
      await hook(page, 'engine.setCamera', { eye: [-42, -36, 24], target: [0, 0, 1] });
      await page.waitForTimeout(1500);
      await take('reentry', vn);
      await hook(page, 'engine.setCamera', null);
    }
    await hook(page, 'engine.experiment', BASE);
    const diffs: Record<string, { oldVsNew: unknown; sameVsNew: unknown }> = {};
    for (const [name, s] of Object.entries(shots)) {
      const oldVsNew = pixelDiff(s.new, s.old);
      const sameVsNew = pixelDiff(s.new, s.same);
      diffs[name] = { oldVsNew, sameVsNew };
      expect(oldVsNew.frac, name).toBeLessThanOrEqual(sameVsNew.frac + 0.002);
    }
    fs.writeFileSync(path.join(dir, 'diffs.json'), JSON.stringify(diffs, null, 1));
    console.log('[103] mock parity', JSON.stringify(diffs));
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('real round: character CPU while playing (A/B interleaved)', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  // R6_103_UD: a profile kept across runs (the GPU program cache survives: a fresh one compiles every shader)
  const ud = process.env.R6_103_UD ?? fs.mkdtempSync(path.join(os.tmpdir(), 'r6-103-'));
  fs.mkdirSync(ud, { recursive: true });
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: Number(process.env.R6_103_TIER ?? 2),
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
    ...(process.env.R6_103_QUALITY ? { render: { quality: process.env.R6_103_QUALITY } } : {}),
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const [width, height] = (process.env.R6_103_SIZE ?? '1600x900').split('x').map(Number);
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
    await page.setViewportSize({ width, height }).catch(() => {});
    const t0 = Date.now();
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
    results.readyMs = Date.now() - t0;
    console.log(`[103] ready in ${results.readyMs} ms`);
    await page.waitForTimeout(3000);
    const times = (process.env.R6_103_TIMES ?? '60,90').split(',').map(Number);
    const views = (process.env.R6_103_VIEWS ?? 'fpv,follow3p,overhead').split(',');
    const reps = Number(process.env.R6_103_REPS ?? 3);
    const frames = Number(process.env.R6_103_FRAMES ?? 120);
    const summary: Record<string, Record<string, unknown>> = {};
    for (const t of times) {
      for (const v of views) {
        await control(page, 'pause');
        await control(page, 'follow', 0);
        await control(page, 'setCameraMode', v);
        await page.waitForTimeout(1500);
        const runs: Record<string, Awaited<ReturnType<typeof block>>[]> = {};
        for (let r = 0; r < reps; r++)
          for (const [name, x] of Object.entries(VARIANTS)) {
            const res = await block(page, x, t, frames);
            runs[name] = [...(runs[name] ?? []), res];
            console.log(`[103] t${t}-${v} ${name} #${r}`, JSON.stringify(res));
          }
        if (process.env.R6_103_SHOTS === '1')
          for (const [name, x] of Object.entries(VARIANTS)) {
            await hook(page, 'engine.experiment', { ...BASE, ...x });
            await control(page, 'seek', t);
            await page.waitForTimeout(1500);
            await page.screenshot({ path: path.join(OUT, `${TAG}-t${t}-${v}-${name}.png`) });
          }
        await hook(page, 'engine.experiment', BASE);
        const med: Record<string, unknown> = {};
        for (const [name, list] of Object.entries(runs)) {
          const m = (
            k: 'chars' | 'charsP10' | 'charsP50' | 'cpuP10' | 'cpuP50' | 'cpuMean' | 'intervalP50',
          ) => r2(median(list.map((x) => x[k] ?? Number.NaN).filter(Number.isFinite)));
          med[name] = {
            chars: m('chars'),
            charsP10: m('charsP10'),
            charsP50: m('charsP50'),
            cpuP10: m('cpuP10'),
            cpuP50: m('cpuP50'),
            cpuMean: m('cpuMean'),
            intervalP50: m('intervalP50'),
            posed: list.map((x) => x.posed),
            culled: list.map((x) => x.culled),
          };
        }
        summary[`t${t}-${v}`] = med;
        results[`t${t}-${v}`] = runs;
        console.log(`[103] t${t}-${v} median`, JSON.stringify(med));
      }
    }
    results.summary = summary;
    console.log('[103] summary', JSON.stringify(summary, null, 1));
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-real.json`), JSON.stringify(results, null, 1));
    await app.close();
  }
});
