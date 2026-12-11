/**
 * Unit 100 (scrubber and timeline controls):
 *   mock  - a continuous drag across the scrubber (many Playwright mouse moves, several per frame): at most
 *           one seek per animation frame, the playhead follows the pointer, the release lands exactly on
 *           the pointer; frame pacing during the drag (`engine.trace`) with the coalescer off (every move
 *           seeks, the old behaviour) and on, interleaved; the playhead moves at frame rate while playing
 *           (> 10 distinct positions per second, not the store's 10 Hz); held-arrow repeats coalesced;
 *           frame step, previous / next event, the speed ladder, DBNO markers and marker clicks.
 *   real  - R6_REAL=1 R6_SHOTS_ROUND=<.rec> [R6_SHOTS_CACHE=<asset cache>]: the same drag on a real round,
 *           coalescer off / on interleaved R6_100_RUNS times (default 3), frame times while dragging.
 * Without the `scrub.trace` hook (a build before unit 100) the drag still runs and reports frame times, so
 * the spec can measure master too. Output: %TEMP%\r6-e2e\100\<R6_100_TAG|run>-{mock,real}.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '100-scrub';
const OUT = scratchDir('100');
const TAG = process.env.R6_100_TAG ?? 'run';

interface Pb {
  time: number;
  playing: boolean;
  speed: number;
  scrubbing: boolean;
  duration?: number;
}
interface SeekTrace {
  frames: number;
  seeks: number;
  foreign?: number;
  maxPerFrame: number;
  histogram: number[];
}
interface Pct {
  p50: number;
  p90: number;
  p99: number;
  max: number;
}
interface DragResult {
  coalesce: boolean | null;
  style: 'mouse' | 'burst';
  moves: number;
  ms: number;
  seeks?: SeekTrace;
  gap?: Pct;
  tick?: Pct;
  frames?: number;
  /** Worst |playhead − pointer| (px) over the samples taken during the drag. */
  followPx: number;
  /** |released time − pointer time| (s). */
  releaseErr: number;
}

const pb = (page: Page) => page.evaluate(() => window.__r6test?.call('playback') as Pb);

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

const hasHook = (page: Page, name: string) => page.evaluate((n) => !!window.__r6test?.hooks[n], name);

/** The loading screen covers the bar until the round is ready. */
const loadingDone = (page: Page, timeout = 300_000) =>
  page.waitForFunction(
    () => !(window.__r6test?.call('loading') as { active?: boolean } | undefined)?.active,
    undefined,
    { timeout },
  );

async function control(page: Page, fn: string, ...args: unknown[]) {
  await page.evaluate(
    ([f, a]) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (...x: unknown[]) => void>;
      c[f as string](...(a as unknown[]));
    },
    [fn, args] as const,
  );
}

/** Playhead centre x after the next two animation frames (the display loop has written it). */
const playheadX = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((res) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const r = document.querySelector('[data-testid="playhead"]')?.getBoundingClientRect();
            res(r ? r.left + r.width / 2 : Number.NaN);
          }),
        ),
      ),
  );

type DragStyle = 'mouse' | 'burst';

/**
 * Drag across the scrubber and release; `coalesce` null = the build's default (works without the hook).
 *   mouse  Playwright moves from 10 % to 90 % and back to 30 % (each move waits for its ack: about one
 *          per frame, like Chromium's rAF-aligned pointer input);
 *   burst  a real press, then synthetic pointer moves every ~4 ms for 1.5 s (several per frame, like
 *          un-aligned or high-rate input on a slow frame), then a real move to the end and the release.
 */
async function drag(
  page: Page,
  coalesce: boolean | null,
  style: DragStyle,
  moves = 160,
): Promise<DragResult> {
  const box = await page.getByTestId('scrubber').boundingBox();
  if (!box) throw new Error('scrubber not laid out');
  const dur = (await pb(page)).duration ?? 1;
  const y = box.y + box.height / 2;
  const xs: number[] = [];
  for (let i = 0; i <= moves; i++) xs.push(box.x + box.width * (0.1 + (0.8 * i) / moves));
  for (let i = 1; i <= moves / 4; i++) xs.push(box.x + box.width * (0.9 - (0.6 * i) / (moves / 4)));
  const xEnd = Math.round(xs[xs.length - 1]) + 0.5;
  xs[xs.length - 1] = xEnd;
  const traced = await hasHook(page, 'scrub.trace');
  if (traced && coalesce !== null) await hook(page, 'scrub.trace', { coalesce });
  if (traced) await hook(page, 'scrub.trace', { start: true });
  await hook(page, 'engine.trace', { start: true });
  const t0 = Date.now();
  await page.mouse.move(xs[0], y);
  await page.mouse.down();
  let followPx = 0;
  let sent = 0;
  if (style === 'mouse') {
    for (let i = 1; i < xs.length; i++) {
      await page.mouse.move(xs[i], y);
      sent++;
      if (i % 40 === 0) {
        // the playhead is where the pointer is (within a pixel or two), even mid-drag
        const hx = await playheadX(page);
        followPx = Math.max(followPx, Math.abs(hx - xs[i]));
      }
    }
  } else {
    sent = await page.evaluate(
      ({ x0, x1, x2, y, ms }) =>
        new Promise<number>((res) => {
          const el = document.querySelector('[data-testid="scrubber"]');
          const t0 = performance.now();
          let n = 0;
          const step = () => {
            const f = Math.min(1, (performance.now() - t0) / ms);
            // there and back: 0 → 0.8 of the way out, then back to x2
            const x = f < 0.8 ? x0 + ((x1 - x0) * f) / 0.8 : x1 + ((x2 - x1) * (f - 0.8)) / 0.2;
            el?.dispatchEvent(
              new PointerEvent('pointermove', {
                pointerId: 1,
                pointerType: 'mouse',
                isPrimary: true,
                clientX: x,
                clientY: y,
                bubbles: true,
              }),
            );
            n++;
            if (f < 1) setTimeout(step, 4);
            else res(n);
          };
          step();
        }),
      { x0: xs[0], x1: box.x + box.width * 0.9, x2: xEnd, y, ms: 1500 },
    );
    await page.mouse.move(xEnd, y);
    sent++;
  }
  followPx = Math.max(followPx, Math.abs((await playheadX(page)) - xEnd));
  await page.mouse.up();
  const ms = Date.now() - t0;
  const tr = await hook<{ frames: number; gap: Pct; tick: Pct } | null>(page, 'engine.trace', { stop: true });
  const seeks = traced ? await hook<SeekTrace>(page, 'scrub.trace', { stop: true }) : undefined;
  const s = await pb(page);
  const want = ((xEnd - box.x) / box.width) * dur;
  return {
    coalesce,
    style,
    moves: sent,
    ms,
    seeks,
    gap: tr?.gap,
    tick: tr?.tick,
    frames: tr?.frames,
    followPx,
    releaseErr: Math.abs(s.time - want),
  };
}

function summary(rs: DragResult[]) {
  const med = (v: number[]) => {
    const a = [...v].sort((x, y) => x - y);
    return a.length ? a[Math.floor(a.length / 2)] : Number.NaN;
  };
  return {
    runs: rs.length,
    moves: med(rs.map((r) => r.moves)),
    frames: med(rs.map((r) => r.frames ?? Number.NaN)),
    gapP50: med(rs.map((r) => r.gap?.p50 ?? Number.NaN)),
    gapP90: med(rs.map((r) => r.gap?.p90 ?? Number.NaN)),
    tickP50: med(rs.map((r) => r.tick?.p50 ?? Number.NaN)),
    tickP90: med(rs.map((r) => r.tick?.p90 ?? Number.NaN)),
    seeksPerDrag: med(rs.map((r) => r.seeks?.seeks ?? Number.NaN)),
    maxSeeksPerFrame: Math.max(...rs.map((r) => r.seeks?.maxPerFrame ?? Number.NaN)),
    foreignSeeks: rs.reduce((n, r) => n + (r.seeks?.foreign ?? 0), 0),
  };
}

test('mock: coalesced drag, frame-rate playhead, transport keys and marker clicks', async () => {
  test.setTimeout(900_000);
  const app = await launchApp({ mock: true, screen: 'player', round: 'mock:1', seek: 60, paused: true });
  const { page } = app;
  const report: Record<string, unknown> = {};
  try {
    await waitForFeature(page, 'playback');
    await waitForFeature(page, 'hud');
    await waitForFeature(page, 'engine');
    await loadingDone(page, 60_000);
    await expect(page.getByTestId('controlbar')).toBeVisible();
    await page.waitForTimeout(1000);
    const box = await page.getByTestId('scrubber').boundingBox();
    if (!box) throw new Error('scrubber not laid out');
    const dur = (await pb(page)).duration ?? 210;
    const traced = await hasHook(page, 'scrub.trace');

    // ── drags: coalescer off (the old per-move seek) and on, interleaved, mouse-paced and bursts ──
    const runs: DragResult[] = [];
    const pairs = Number(process.env.R6_100_PAIRS ?? 2);
    const modes: (boolean | null)[] = [];
    for (let i = 0; i < pairs; i++) modes.push(...(traced ? [false, true] : [null]));
    for (const style of ['mouse', 'burst'] as const) {
      for (const c of modes) {
        const r = await drag(page, c, style, 80);
        runs.push(r);
        console.log(
          `[100] ${style} coalesce=${c}: ${r.moves} moves, ${r.frames} frames, seeks ${JSON.stringify(r.seeks?.histogram)} (${r.seeks?.foreign ?? '?'} foreign), gap p50 ${r.gap?.p50} p90 ${r.gap?.p90}`,
        );
        await page.mouse.move(box.x + box.width / 2, box.y - 200);
        await page.waitForTimeout(400);
      }
    }
    report.drags = runs;
    for (const r of runs) {
      expect(r.followPx, `playhead follows the pointer (${r.style})`).toBeLessThanOrEqual(3);
      expect(r.releaseErr, `release lands on the pointer (${r.style})`).toBeLessThan(dur / box.width);
    }
    for (const style of ['mouse', 'burst'] as const) {
      const of = runs.filter((r) => r.style === style);
      if (traced) {
        const on = of.filter((r) => r.coalesce === true);
        const off = of.filter((r) => r.coalesce === false);
        report[`${style}-off`] = summary(off);
        report[`${style}-on`] = summary(on);
        console.log(`[100] ${style} drag, coalescer off`, JSON.stringify(report[`${style}-off`]));
        console.log(`[100] ${style} drag, coalescer on `, JSON.stringify(report[`${style}-on`]));
        // at most one seek between two frames; the release may add the exact final one to a frame
        for (const r of on) expect(r.seeks?.histogram[3] ?? 99, JSON.stringify(r.seeks)).toBe(0);
        for (const r of on)
          expect(r.seeks?.histogram[2] ?? 99, JSON.stringify(r.seeks)).toBeLessThanOrEqual(1);
        for (const r of on) expect(r.seeks?.seeks ?? 999).toBeLessThanOrEqual((r.seeks?.frames ?? 0) + 2);
        // every seek during a drag is the scrubber's
        for (const r of of) expect(r.seeks?.foreign ?? 0, JSON.stringify(r.seeks)).toBe(0);
        // off seeks once per move: with bursts that is several seeks in most frames
        if (style === 'burst')
          for (const r of off) expect(r.seeks?.maxPerFrame ?? 0).toBeGreaterThanOrEqual(3);
      } else {
        report[`${style}-master`] = summary(of);
        console.log(`[100] ${style} drag (no hook)`, JSON.stringify(report[`${style}-master`]));
      }
    }
    expect((await pb(page)).scrubbing).toBe(false);
    await shot(page, SLUG, '01-after-drag');

    // ── the playhead moves at frame rate while playing ──
    await control(page, 'seek', 60);
    await control(page, 'play');
    const distinct = await page.evaluate(
      () =>
        new Promise<{ positions: number; frames: number; texts: string[] }>((res) => {
          const head = document.querySelector('[data-testid="playhead"]');
          const seen = new Set<number>();
          const texts = new Set<string>();
          let frames = 0;
          const t0 = performance.now();
          const step = () => {
            frames++;
            const r = head?.getBoundingClientRect();
            if (r) seen.add(Math.round(r.left * 100) / 100);
            texts.add(document.querySelector('[data-testid="time-elapsed"]')?.textContent ?? '');
            if (performance.now() - t0 < 1000) requestAnimationFrame(step);
            else res({ positions: seen.size, frames, texts: [...texts] });
          };
          requestAnimationFrame(step);
        }),
    );
    report.playing = distinct;
    console.log('[100] playhead while playing', JSON.stringify(distinct));
    // every frame moves the playhead (> 10 positions per second whenever the frame rate is above 10)
    if (traced)
      expect(distinct.positions).toBeGreaterThanOrEqual(Math.min(11, Math.floor(distinct.frames * 0.8)));
    expect(distinct.texts.length).toBeGreaterThanOrEqual(1);
    await control(page, 'pause');

    if (traced) {
      // ── held arrow: repeats are coalesced, no step lost ──
      await control(page, 'seek', 20);
      await hook(page, 'scrub.trace', { start: true });
      await page.evaluate(() => {
        const kd = (repeat: boolean) =>
          window.dispatchEvent(
            new KeyboardEvent('keydown', { code: 'ArrowRight', repeat, bubbles: true, cancelable: true }),
          );
        kd(false);
        for (let i = 0; i < 20; i++) kd(true); // a burst within one frame
        window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowRight', bubbles: true }));
      });
      await playheadX(page);
      const held = await hook<SeekTrace>(page, 'scrub.trace', { stop: true });
      report.heldArrow = held;
      expect(held.seeks).toBe(2); // the press at once, the 20 repeats in the next frame
      expect(held.maxPerFrame).toBe(1);
      expect((await pb(page)).time).toBeCloseTo(Math.min(dur, 20 + 21 * 5), 3);

      // ── frame step, previous / next event, speed ladder ──
      await control(page, 'seek', 60);
      await page.keyboard.press('Period');
      expect((await pb(page)).time).toBeCloseTo(60 + 1 / 60, 4);
      await page.keyboard.press('Comma');
      await page.keyboard.press('Comma');
      expect((await pb(page)).time).toBeCloseTo(60 - 1 / 60, 4);
      await page.keyboard.press('ArrowDown');
      expect((await pb(page)).time).toBeCloseTo(68, 4); // kill at 70, 2 s before
      await page.keyboard.press('ArrowDown');
      expect((await pb(page)).time).toBeCloseTo(80, 4); // kill at 82
      await page.keyboard.press('ArrowUp');
      expect((await pb(page)).time).toBeCloseTo(68, 4);
      await page.keyboard.press('Equal');
      await page.keyboard.press('Equal');
      await page.keyboard.press('Equal');
      expect((await pb(page)).speed).toBe(4);
      await expect(page.getByTestId('speed')).toHaveText('4×');
      for (let i = 0; i < 5; i++) await page.keyboard.press('Minus');
      expect((await pb(page)).speed).toBe(0.25);
      await expect(page.getByTestId('speed')).toHaveText('0.25×');
      await shot(page, SLUG, '02-speed-quarter');
      await page.keyboard.press('Equal');
      await page.keyboard.press('Equal');
      expect((await pb(page)).speed).toBe(1);

      // ── markers: DBNO drawn; a click on the kill at 70 jumps to 68 without scrubbing ──
      await expect(page.locator('[data-testid="scrubber"] [data-marker="dbno"]')).toHaveCount(1);
      await control(page, 'seek', 150);
      const y = box.y + box.height / 2;
      const kx = box.x + (box.width * 70) / dur;
      await page.mouse.move(kx + 2, y);
      await expect(page.getByTestId('scrubber-tooltip')).toContainText(/click: from 1:08/i);
      await shot(page, SLUG, '03-marker-tooltip');
      await page.mouse.down();
      expect((await pb(page)).scrubbing).toBe(false);
      await page.mouse.up();
      expect((await pb(page)).time).toBeCloseTo(68, 4);
      // the DBNO at 95
      await page.mouse.move(box.x + (box.width * 95) / dur, y);
      await expect(page.getByTestId('scrubber-tooltip')).toContainText(/down/i);
      await page.mouse.move(box.x + box.width / 2, box.y - 200);

      // ── event buttons (xl and up) ──
      if (await page.getByTestId('next-event').isVisible()) {
        await control(page, 'seek', 60);
        await page.getByTestId('next-event').click();
        expect((await pb(page)).time).toBeCloseTo(68, 4);
        await page.getByTestId('prev-event').click();
        expect((await pb(page)).time).toBeCloseTo(43, 4); // the action phase at 45
      }
    }
    await shot(page, SLUG, '04-bar');
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-mock.json`), JSON.stringify(report, null, 2));
    await app.close();
  }
});

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

test('real round: drag-scrub frame times, coalescer off / on interleaved', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-100-'));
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
  const report: Record<string, unknown> = {};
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
    await loadingDone(page).catch(() => undefined);
    await expect(
      page.getByTestId('controlbar'),
      `control bar; console errors: ${app.consoleErrors.slice(0, 5).join(' | ')}`,
    ).toBeVisible({ timeout: 60_000 });
    await control(page, 'pause');
    await control(page, 'seek', 60);
    await page.waitForTimeout(3000);
    const traced = await hasHook(page, 'scrub.trace');
    const n = Number(process.env.R6_100_RUNS ?? 3);
    const modes: (boolean | null)[] = [];
    for (let i = 0; i < n; i++) modes.push(...(traced ? [false, true] : [null]));
    // moves per drag: each Playwright move waits for a frame, so lower it on a slow machine
    const moves = Number(process.env.R6_100_MOVES ?? 160);
    // one warm-up drag (first visits of the round's spans load their gadgets / decals)
    await drag(page, traced ? true : null, 'mouse', Math.max(8, Math.round(moves / 2)));
    await page.waitForTimeout(2000);
    const runs: DragResult[] = [];
    const styles = (process.env.R6_100_STYLES ?? 'mouse,burst').split(',') as DragStyle[];
    for (const c of modes) {
      for (const style of styles) {
        runs.push(await drag(page, c, style, moves));
        await page.mouse.move(800, 300);
        await page.waitForTimeout(2000);
      }
    }
    report.drags = runs;
    for (const style of styles) {
      const of = runs.filter((r) => r.style === style);
      if (traced) {
        report[`${style}-off`] = summary(of.filter((r) => r.coalesce === false));
        report[`${style}-on`] = summary(of.filter((r) => r.coalesce === true));
        console.log(`[100] real ${style} drag off`, JSON.stringify(report[`${style}-off`]));
        console.log(`[100] real ${style} drag on `, JSON.stringify(report[`${style}-on`]));
      } else {
        report[`${style}-master`] = summary(of);
        console.log(`[100] real ${style} drag (no hook)`, JSON.stringify(report[`${style}-master`]));
      }
    }
    for (const r of runs) expect(r.releaseErr).toBeLessThan(0.5);
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(OUT, `${TAG}-real.json`), JSON.stringify(report, null, 2));
    await app.close();
    fs.rmSync(ud, { recursive: true, force: true });
  }
});

test('real round: gadget dots take a click from their lane (unit 150)', async () => {
  test.setTimeout(1_200_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-150-'));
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
  });
  const { page } = app;
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false),
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    await loadingDone(page).catch(() => undefined);
    await expect(page.getByTestId('controlbar')).toBeVisible({ timeout: 60_000 });
    await control(page, 'pause');
    const dur = (await pb(page)).duration ?? 1;
    const scrubber = page.getByTestId('scrubber');
    const box = await scrubber.boundingBox();
    if (!box) throw new Error('no scrubber');
    // a gadget dot with no event marker within reach (events win the snap there)
    const dots = await page.$$eval('[data-testid="scrubber"] [data-marker]', (els) =>
      els.map((e) => ({
        kind: e.getAttribute('data-marker'),
        left: Number.parseFloat((e as HTMLElement).style.left),
      })),
    );
    const gadgets = dots.filter((d) => d.kind === 'gadget');
    expect(gadgets.length).toBeGreaterThan(0);
    const reach = (7 / box.width) * 100;
    const free = gadgets.find(
      (g) =>
        !dots.some((d) => d.kind !== 'gadget' && d.kind !== 'phase' && Math.abs(d.left - g.left) <= reach),
    );
    test.skip(!free, 'every gadget dot has an event marker in reach');
    const g = free as { left: number };
    const x = box.x + (box.width * g.left) / 100;
    const lane = box.y + box.height / 2 + 7;
    await page.mouse.move(x, lane);
    await expect(page.getByTestId('scrubber-tooltip')).toContainText(/deployed/i);
    await expect(page.getByTestId('scrubber-tooltip')).toContainText(/click: from/i);
    await page.mouse.down();
    expect((await pb(page)).scrubbing).toBe(false);
    await page.mouse.up();
    const t = (g.left / 100) * dur;
    // the jump lands 2 s before the deployment (within the dot's pixel)
    expect(Math.abs((await pb(page)).time - Math.max(0, t - 2))).toBeLessThan(dur / box.width + 0.05);
    // on the track itself, the same x seeks to the pointer
    await page.mouse.move(x + 1, box.y + box.height / 2 - 2);
    await page.mouse.down();
    await page.mouse.up();
    expect(Math.abs((await pb(page)).time - ((x + 1 - box.x) / box.width) * dur)).toBeLessThan(0.5);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
    // the closed app may still hold a file of its data folder for a moment (EPERM on Windows)
    try {
      fs.rmSync(ud, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch {}
  }
});
