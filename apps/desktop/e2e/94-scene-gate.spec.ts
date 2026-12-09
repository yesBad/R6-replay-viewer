/**
 * Unit 94 (scene gate covers lighting and every warm-up) e2e.
 *
 * After the loading screen goes, nothing should still be compiling: no program builds in the first seconds
 * of play, and none on the first switch into each camera mode (fpv, follow3p, free, overhead). Both tests
 * record `engine.compileLog` from the reveal (`loading.readyAt`) on, per phase:
 *   reveal     reveal → play starts
 *   play       R6_94_PLAY_S seconds at 1× (default 10)
 *   <mode>     the first switch into follow3p / free / overhead / fpv (2.5 s each)
 *   follow     the next player in fpv, then in follow3p (1.5 s each)
 * plus the scene gate's warm-up state at the reveal (`engine.warmups`: lighting, pending warm-ups).
 *
 * Mock (always): asserts the reveal waited for lighting and every registered warm-up, and that no program is
 * built after the reveal in play and on the camera switches (but MOCK_LATE).
 *
 * Real (R6_REAL=1, R6_94_ROUND=<.rec> or R6_SHOTS_ROUND, R6_94_CACHE or R6_SHOTS_CACHE = asset cache): the
 * same phases on a real round, reported (not asserted beyond the warm-up state). R6_94_EXP='{…}' is passed as
 * R6_EXPERIMENT (A/B: `{"sceneWarm":false}` turns this unit's warm-ups off). R6_94_TAG names the output:
 * %TEMP%\r6-e2e\94\<tag>.json. R6_94_SHOTS=1 saves a screenshot per phase there (never commit them).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { expectNoConsoleErrors, type LaunchedApp, launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_94_ROUND ?? process.env.R6_SHOTS_ROUND;
const CACHE = process.env.R6_94_CACHE ?? process.env.R6_SHOTS_CACHE;
const TAG = process.env.R6_94_TAG ?? 'run';
const OUT = scratchDir('94');

interface LoadingHook {
  active: boolean;
  ready: boolean;
  startedAt: number;
  readyAt?: number;
  elapsedMs: number;
  stages: { id: string; state: string; note?: string; detail?: string; elapsedMs?: number }[];
  log: { t: number; overall: number; phase: string }[];
}
interface CompileEntry {
  at: number;
  ms: number;
  programs: string[];
}
interface PhaseResult {
  name: string;
  ms: number;
  programs: number;
  /** Program names built in the phase (with the frame time they were built in; -1 = between frames). */
  built: { ms: number; programs: string[] }[];
  firstUses: number;
  maxGap: number;
  over100: number;
  gl?: Record<string, number>;
}

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T | undefined> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      return fn ? ((await fn(...args)) as never) : undefined;
    },
    { name, args },
  ) as Promise<T | undefined>;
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

const now = (page: Page) => page.evaluate(() => performance.now());

/** rAF timestamps of the page from the first frame on (installed before the reveal). */
async function recordFrames(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __r94raf?: number[] };
    if (w.__r94raf) return;
    const raf: number[] = [];
    w.__r94raf = raf;
    const loop = (t: number) => {
      raf.push(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}

/** Start the engine's frame trace (GL time per category) for the next phase. */
const traceStart = (page: Page) =>
  hook(page, 'engine.trace', { start: true, longMs: 100 }).catch(() => undefined);

async function phase(page: Page, name: string, from: number, to?: number): Promise<PhaseResult> {
  const end = to ?? (await now(page));
  const tr = await hook<{ frames: number; gl: Record<string, number> }>(page, 'engine.trace', {
    stop: true,
  }).catch(() => undefined);
  const clog = await hook<{ entries: CompileEntry[]; firstUses: { at: number }[] }>(
    page,
    'engine.compileLog',
    {
      since: from,
    },
  );
  const entries = (clog?.entries ?? []).filter((e) => e.at >= from && e.at <= end);
  const raf = await page.evaluate(
    ([a, b]) =>
      ((window as unknown as { __r94raf: number[] }).__r94raf ?? []).filter((t) => t >= a && t <= b),
    [from, end] as const,
  );
  const gaps: number[] = [];
  for (let i = 1; i < raf.length; i++) gaps.push(raf[i] - raf[i - 1]);
  return {
    name,
    ms: Math.round(end - from),
    programs: entries.reduce((a, e) => a + e.programs.length, 0),
    built: entries.map((e) => ({ ms: Math.round(e.ms), programs: e.programs })),
    firstUses: (clog?.firstUses ?? []).filter((e) => e.at >= from && e.at <= end).length,
    maxGap: Math.round(Math.max(0, ...gaps)),
    over100: gaps.filter((g) => g > 100).length,
    // GL ms in the phase by category (mean per frame × frames)
    gl: tr
      ? Object.fromEntries(Object.entries(tr.gl).map(([k, v]) => [k, Math.round(v * tr.frames)]))
      : undefined,
  };
}

async function waitReveal(page: Page, timeout: number): Promise<LoadingHook> {
  await page.waitForFunction(
    () => {
      const s = window.__r6test?.call('loading') as { ready?: boolean; active?: boolean } | undefined;
      return !!s?.ready && !s.active;
    },
    undefined,
    { timeout, polling: 100 },
  );
  return (await page.evaluate(() => window.__r6test?.call('loading'))) as LoadingHook;
}

/** The phases after the reveal: play, the first switch into each camera mode, a follow switch per view. */
async function runPhases(
  page: Page,
  readyAt: number,
  opts: { playS: number; shots?: string },
): Promise<PhaseResult[]> {
  const out: PhaseResult[] = [];
  const snap = async (name: string) => {
    if (opts.shots) await page.screenshot({ path: path.join(opts.shots, `${TAG}-${name}.png`) });
  };
  // the playback hold ends with the overlay; the spec plays explicitly from where the round opened
  const playAt = await now(page);
  out.push(await phase(page, 'reveal', readyAt, playAt));
  await traceStart(page);
  await control(page, 'setSpeed', 1);
  await control(page, 'play');
  await page.waitForTimeout(opts.playS * 1000);
  out.push(await phase(page, 'play', playAt));
  await snap('play');
  for (const mode of ['follow3p', 'free', 'overhead', 'fpv']) {
    const t = await now(page);
    await traceStart(page);
    await control(page, 'setCameraMode', mode);
    await page.waitForTimeout(2500);
    out.push(await phase(page, mode, t));
    await snap(mode);
  }
  const n = await page.evaluate(
    () =>
      (window.__r6test?.call('playbackControl') as { round(): { players: unknown[] } } | undefined)?.round()
        .players.length ?? 0,
  );
  if (n > 1) {
    const t = await now(page);
    await traceStart(page);
    for (const mode of ['fpv', 'follow3p']) {
      await control(page, 'setCameraMode', mode);
      for (let i = 1; i < Math.min(n, 4); i++) {
        await control(page, 'follow', i);
        await page.waitForTimeout(1500);
      }
    }
    out.push(await phase(page, 'follow', t));
  }
  await control(page, 'pause');
  return out;
}

function report(name: string, phases: PhaseResult[]) {
  for (const p of phases)
    console.log(
      `[94] ${name} ${p.name}: ${p.ms} ms, programs ${p.programs}, first uses ${p.firstUses}, max gap ${p.maxGap} ms, >100 ${p.over100}, gl ${JSON.stringify(p.gl ?? {})}${p.programs ? ` — ${p.built.map((b) => `${b.ms}ms:${b.programs.join('|')}`).join(' ; ')}` : ''}`,
    );
}

/**
 * Built on first show in the mock: the placeholder viewmodel of a followed player (a mock round loads no replay
 * weapons, so the viewmodel warm-up has nothing to compile) and the particle material on the first effect
 * (unit 94 doc, known gaps).
 */
const MOCK_LATE = /^(r6-weapon-vm|r6-vm-arms|fx-particles)(\[|$)/;

test('mock: the reveal waits for lighting and every warm-up; nothing compiles afterwards', async () => {
  test.setTimeout(240_000);
  let app: LaunchedApp | undefined;
  try {
    app = await launchApp({ mock: true, screen: 'player', round: 'mock:1', paused: true });
    const { page } = app;
    await recordFrames(page);
    const ld = await waitReveal(page, 120_000);
    const warm = await hook<{
      lighting: { ready: boolean; error?: string };
      pending: number;
      byName: Record<string, number>;
      done: Record<string, number>;
      atReveal?: { pending: number; lighting: boolean; programs: number };
    }>(page, 'engine.warmups');
    console.log('[94] mock loading', JSON.stringify({ elapsedMs: ld.elapsedMs, stages: ld.stages, warm }));
    expect(ld.stages.find((s) => s.id === 'scene')?.state).toBe('done');
    expect(warm?.atReveal?.lighting).toBe(true);
    expect(warm?.atReveal?.pending).toBe(0);
    expect(warm?.atReveal?.programs).toBe(0);
    const phases = await runPhases(page, ld.readyAt ?? 0, { playS: 5 });
    report('mock', phases);
    fs.writeFileSync(
      path.join(OUT, `mock-${TAG}.json`),
      JSON.stringify({ loading: ld, warm, phases }, null, 1),
    );
    for (const p of phases) {
      const late = p.built.flatMap((b) => b.programs).filter((n) => !MOCK_LATE.test(n));
      expect(late, `${p.name}: ${JSON.stringify(p.built)}`).toEqual([]);
    }
    expectNoConsoleErrors(app);
  } finally {
    await app?.close();
  }
});

test('real round: compile log after the reveal', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_94_ROUND (or R6_SHOTS_ROUND)');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-94-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: 2, autoExtract: true, ...(CACHE ? { cacheDir: CACHE } : {}) },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: {
      R6_OPEN_REPLAY: ROUND as string,
      R6_USER_DATA_DIR: ud,
      ...(process.env.R6_94_EXP ? { R6_EXPERIMENT: process.env.R6_94_EXP } : {}),
    },
    timeoutMs: 180_000,
  });
  const { page } = app;
  const result: Record<string, unknown> = { tag: TAG, exp: process.env.R6_94_EXP ?? null };
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await recordFrames(page);
    const ld = await waitReveal(page, 900_000);
    result.loading = { elapsedMs: ld.elapsedMs, stages: ld.stages, log: ld.log };
    result.warm = await hook(page, 'engine.warmups');
    // every program built during the load (ms from the session start; ms -1 = between frames)
    const clog = await hook<{ entries: CompileEntry[] }>(page, 'engine.compileLog', { since: ld.startedAt });
    result.loadCompiles = (clog?.entries ?? [])
      .filter((e) => e.at <= (ld.readyAt ?? Number.POSITIVE_INFINITY))
      .map((e) => ({ t: Math.round(e.at - ld.startedAt), ms: Math.round(e.ms), programs: e.programs }));
    result.map = (await hook<{ map?: unknown }>(page, 'engine'))?.map;
    console.log('[94] real loading', JSON.stringify({ elapsedMs: ld.elapsedMs, stages: ld.stages }));
    console.log('[94] real warm-ups', JSON.stringify(result.warm));
    const phases = await runPhases(page, ld.readyAt ?? 0, {
      playS: Number(process.env.R6_94_PLAY_S ?? 10),
      shots: process.env.R6_94_SHOTS === '1' ? OUT : undefined,
    });
    result.phases = phases;
    report('real', phases);
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}.json`), JSON.stringify(result, null, 1));
    await app.close();
  }
});
