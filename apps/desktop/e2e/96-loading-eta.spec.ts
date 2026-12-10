/**
 * Unit 96 (loading bar accuracy, time left, alive during stalls) e2e, mock mode.
 *
 * 1. First open (R6_MOCK_PARSE_MS: the mock round takes seconds, step by step): the overall bar never moves
 *    back, no stage bar moves back while it runs, and the screen never goes STALL_MAX_MS without a visible
 *    change (%, phase line, a stage's %, time left). Time inside long frames (the renderer's main thread was
 *    blocked, e.g. by other load on the machine) does not count: no DOM text can change then, and part 3
 *    shows the compositor animations keep the screen alive meanwhile. While a stage waits on one step that
 *    reports only when it ends (shader compile on a busy GPU), its bar eases toward that step's end and then
 *    holds; such a wait may last STEP_MAX_MS. The stage timings land in localStorage.
 * 2. A round switch (U menu) with that history: "about N s left" appears early and its number never goes up.
 * 3. While that load runs, the renderer's main thread is blocked for 2 s (a busy loop, like synchronous shader
 *    linking). Frames captured from the main process meanwhile still change: the bar's light sweep and the
 *    spinners are compositor animations. The elapsed counter (React) does not change in those frames, which
 *    proves the main thread was really blocked.
 * Evidence: %TEMP%\r6-e2e\96\{first-open,switch,stall}.json, e2e/artifacts/96-loading-eta/*.png.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot } from './helpers';

const SLUG = '96-loading-eta';
const OUT = path.join(os.tmpdir(), 'r6-e2e', '96');
/** Longest time the loading screen may show no change at all (mock loads report often). */
const STALL_MAX_MS = 2500;
/** Longest wait on one step in flight (a running stage below its `ceiling`) without a visible change. */
const STEP_MAX_MS = 10_000;

interface StageState {
  id: string;
  state: string;
  progress?: number;
  ceiling?: number;
  detail?: string;
  note?: string;
  etaSeconds?: number;
}
interface LoadingHook {
  key: string | null;
  active: boolean;
  ready: boolean;
  overall: number;
  phaseText: string;
  etaSeconds?: number;
  etaText?: string;
  stages: StageState[];
  log: { t: number; overall: number; phase: string }[];
}
interface Sample {
  wall: number;
  /** The renderer's performance.now() when the sample was taken (the long frames' clock). */
  pt: number;
  s: LoadingHook;
}

/** Record frames longer than 150 ms (main-thread stalls) as [start, length] on the performance.now() clock. */
async function recordLongFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __r6gaps?: number[][] };
    if (w.__r6gaps) return;
    const gaps: number[][] = [];
    w.__r6gaps = gaps;
    let last = performance.now();
    const loop = (t: number) => {
      if (t - last > 150) gaps.push([Math.round(last), Math.round(t - last)]);
      last = t;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}
const longFrames = (page: Page) =>
  page.evaluate(() => (window as unknown as { __r6gaps?: number[][] }).__r6gaps ?? []);

/** What a viewer sees change: the %, the phase line, the stages' % and texts, the time left. */
function visible(s: LoadingHook): string {
  return JSON.stringify([
    Math.floor(s.overall * 100),
    s.phaseText,
    s.etaText,
    s.stages.map((x) => [
      x.state,
      x.progress === undefined ? '-' : Math.floor(x.progress * 100),
      x.detail,
      x.etaSeconds,
    ]),
  ]);
}

const loadingAt = (page: Page) =>
  page.evaluate(() => ({
    s: window.__r6test?.call('loading') as LoadingHook | undefined,
    pt: performance.now(),
  }));

/** Sample the hook every ~100 ms until `done` holds (or the time runs out). */
async function sampleUntil(page: Page, done: (s: LoadingHook) => boolean, maxMs = 60_000): Promise<Sample[]> {
  const out: Sample[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const { s, pt } = await loadingAt(page).catch(() => ({ s: undefined, pt: 0 }));
    if (s) out.push({ wall: Date.now() - t0, pt, s });
    if (s && done(s)) break;
    await page.waitForTimeout(100);
  }
  return out;
}

function checkSamples(samples: Sample[]): void {
  // the overall bar never goes back; a stage's bar never goes back while it runs
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1].s;
    const b = samples[i].s;
    if (a.key !== b.key) continue;
    expect(b.overall).toBeGreaterThanOrEqual(a.overall);
    for (const sb of b.stages) {
      const sa = a.stages.find((x) => x.id === sb.id);
      if (
        sa?.state === 'running' &&
        sb.state === 'running' &&
        sa.progress !== undefined &&
        sb.progress !== undefined
      )
        expect(sb.progress, `${sb.id} at ${samples[i].wall} ms`).toBeGreaterThanOrEqual(sa.progress);
    }
  }
}

/** A gate stage without measurable progress runs (spinner, indeterminate bar and its clock show it). */
const indeterminate = (s: LoadingHook) =>
  s.stages.some((x) => x.state === 'running' && x.progress === undefined && x.id !== 'sound');

/** A stage waits on a step in flight: its bar eases toward the step's end (`ceiling`) until it reports. */
const inFlight = (s: LoadingHook) =>
  s.stages.some(
    (x) =>
      x.state === 'running' && x.progress !== undefined && x.ceiling !== undefined && x.ceiling > x.progress,
  );

/** Frames at least this long count as a blocked main thread (no DOM change can show during them). */
const BLOCKED_FRAME_MS = 250;

/** How much of [from, to] (performance.now() ms) the renderer spent inside long frames. */
function blockedMs(gaps: number[][], from: number, to: number): number {
  let ms = 0;
  for (const [start, len] of gaps)
    if (len >= BLOCKED_FRAME_MS) ms += Math.max(0, Math.min(to, start + len) - Math.max(from, start));
  return ms;
}

interface Stillest {
  /** Longest run without a visible change (ms, long frames excluded), unless a step was in flight all along. */
  maxStillMs: number;
  stillFrom?: number;
  blockedMs?: number;
  /** Longest such run while a step was in flight all along. */
  maxStepMs: number;
  stepFrom?: number;
}

/**
 * The longest runs of samples without a visible change, and when they began (ms). Time while an
 * indeterminate stage runs does not count: its spinner, bar animation and elapsed clock are what moves then.
 * Nor does time inside long frames (`gaps`, see {@link recordLongFrames}): the main thread could not change
 * anything then. Runs during which a step was in flight throughout are kept apart (`maxStepMs`).
 */
function stillest(samples: Sample[], gaps: number[][] = []): Stillest {
  const out: Stillest = { maxStillMs: 0, maxStepMs: 0 };
  let since = 0;
  let stepAll = samples[0] ? inFlight(samples[0].s) : false;
  for (let i = 1; i < samples.length; i++) {
    if (visible(samples[i].s) !== visible(samples[i - 1].s) || indeterminate(samples[i].s)) {
      since = i;
      stepAll = inFlight(samples[i].s);
      continue;
    }
    stepAll &&= inFlight(samples[i].s);
    const b = blockedMs(gaps, samples[since].pt, samples[i].pt);
    const still = samples[i].wall - samples[since].wall - b;
    if (stepAll && still > out.maxStepMs) {
      out.maxStepMs = still;
      out.stepFrom = samples[since].wall;
    } else if (!stepAll && still > out.maxStillMs) {
      out.maxStillMs = still;
      out.stillFrom = samples[since].wall;
      out.blockedMs = b;
    }
  }
  return out;
}

test('loading screen: time left, monotonic bars, alive while the main thread is blocked', async () => {
  test.setTimeout(360_000);
  fs.mkdirSync(OUT, { recursive: true });
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    env: { R6_MOCK_PARSE_MS: '6000' },
  });
  const { page } = app;
  try {
    await expect(page.getByTestId('loading-overlay')).toBeVisible({ timeout: 30_000 });
    await recordLongFrames(page);

    // ── 1. first open: no history yet ──
    // (generous: under heavy machine load a mock open has taken over a minute)
    const first = await sampleUntil(page, (s) => s.ready && !s.active, 150_000);
    const last = first[first.length - 1]?.s;
    const history = await page.evaluate(() => localStorage.getItem('r6.loading.timings.v1'));
    const still = stillest(first, await longFrames(page));
    fs.writeFileSync(
      path.join(OUT, 'first-open.json'),
      JSON.stringify(
        {
          ...still,
          history: JSON.parse(history ?? '{}'),
          longFrames: await longFrames(page),
          samples: first,
        },
        null,
        2,
      ),
    );
    expect(last?.ready).toBe(true);
    checkSamples(first);
    expect(still.maxStillMs).toBeLessThan(STALL_MAX_MS);
    expect(still.maxStepMs).toBeLessThan(STEP_MAX_MS);
    const keys = Object.keys(JSON.parse(history ?? '{}'));
    expect(keys).toEqual(expect.arrayContaining(['round:mock']));
    expect(keys.some((k) => k.startsWith('map:'))).toBe(true);
    await expect(page.getByTestId('loading-overlay')).toHaveCount(0, { timeout: 5_000 });

    // ── 2. round switch with history: the time left shows early and only counts down ──
    await page.keyboard.press('KeyU');
    await expect(page.getByTestId('round-menu')).toBeVisible();
    await page.locator('[data-testid="round-option"][data-round-index="1"]').click();
    await expect(page.getByTestId('loading-overlay')).toBeVisible({ timeout: 5_000 });
    const early = await sampleUntil(page, (s) => !!s.key?.endsWith('#1') && s.etaSeconds !== undefined, 4000);
    const shownAt = early.find((x) => x.s.key?.endsWith('#1') && x.s.etaSeconds !== undefined);
    expect(shownAt, 'time left shown within 4 s of the switch').toBeDefined();
    await expect(page.getByTestId('loading-eta')).toBeVisible();
    await expect(page.getByTestId('loading-eta')).toHaveText(/^(about \d+ s left|almost done)$/i);
    await shot(page, SLUG, '01-time-left');

    // ── 3. block the main thread for 2 s; frames captured meanwhile must still move ──
    const bar = await page.getByTestId('loading-progress').boundingBox();
    expect(bar).toBeTruthy();
    const rect = {
      x: Math.floor(bar?.x ?? 0),
      y: Math.floor(bar?.y ?? 0),
      width: Math.ceil(bar?.width ?? 1),
      height: Math.max(2, Math.ceil(bar?.height ?? 2)),
    };
    await page.evaluate(() => {
      const w = window as unknown as { __busy?: number[] };
      w.__busy = undefined;
      setTimeout(() => {
        const start = Date.now();
        const end = performance.now() + 2000;
        while (performance.now() < end) {
          /* a long synchronous task, like linking shader programs */
        }
        w.__busy = [start, Date.now()];
      }, 50);
    });
    // from the main process (the renderer's main thread is busy): frames of the bar, and in each the column
    // where the light sweep's bright band is (brightest column vs the median column)
    const caps = await app.app.evaluate(async ({ BrowserWindow }, r) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));
      await wait(350);
      const out: { at: number; png: string; peakCol: number; peak: number; median: number }[] = [];
      for (let i = 0; i < 5; i++) {
        const img = await wc.capturePage(r);
        const at = Date.now();
        const bmp = img.toBitmap(); // BGRA
        const size = img.getSize();
        const scale = Math.sqrt(bmp.length / 4 / Math.max(1, size.width * size.height)) || 1;
        const w = Math.round(size.width * scale);
        const h = Math.round(size.height * scale);
        const lum: number[] = [];
        for (let x = 0; x < w; x++) {
          let sum = 0;
          for (let y = 0; y < h; y++) {
            const o = (y * w + x) * 4;
            sum += 0.0722 * bmp[o] + 0.7152 * bmp[o + 1] + 0.2126 * bmp[o + 2];
          }
          lum.push(sum / h);
        }
        let peakCol = 0;
        for (let x = 1; x < w; x++) if (lum[x] > lum[peakCol]) peakCol = x;
        const sorted = [...lum].sort((a, b) => a - b);
        out.push({
          at,
          png: img.toPNG().toString('base64'),
          peakCol: peakCol / Math.max(1, w),
          peak: lum[peakCol],
          median: sorted[Math.floor(sorted.length / 2)],
        });
        await wait(230);
      }
      return out;
    }, rect);
    const busy = await page.evaluate(() => (window as unknown as { __busy?: number[] }).__busy);
    expect(busy).toBeDefined();
    const [b0, b1] = busy as number[];
    const inside = caps.filter((c) => c.at > b0 && c.at < b1);
    // the band: clearly brighter than the rest of the bar
    const bands = inside.filter((c) => c.peak - c.median > 12).map((c) => Math.round(c.peakCol * 50));
    const report = {
      busyMs: b1 - b0,
      captures: caps.map((c) => ({
        at: c.at - b0,
        peakCol: Number(c.peakCol.toFixed(3)),
        peak: Math.round(c.peak),
        median: Math.round(c.median),
      })),
      inside: inside.length,
      bandPositions: bands,
    };
    fs.writeFileSync(path.join(OUT, 'stall.json'), JSON.stringify(report, null, 2));
    for (const [i, c] of inside.entries())
      fs.writeFileSync(path.join(OUT, `stall-bar-${i}.png`), Buffer.from(c.png, 'base64'));
    // several frames while the busy loop ran (Date.now() inside it brackets them), and the band moved
    expect(b1 - b0).toBeGreaterThanOrEqual(1990);
    expect(inside.length).toBeGreaterThanOrEqual(3);
    expect(new Set(bands).size).toBeGreaterThanOrEqual(2);

    // ── the switch finishes: the label only counted down ──
    const rest = await sampleUntil(page, (s) => !!s.key?.endsWith('#1') && s.ready && !s.active);
    const sw = [...early, ...rest].filter((x) => x.s.key?.endsWith('#1'));
    expect(sw[sw.length - 1]?.s.ready).toBe(true);
    checkSamples(sw);
    const etas = sw.map((x) => x.s.etaSeconds).filter((e): e is number => e !== undefined);
    expect(etas.length).toBeGreaterThan(5);
    for (let i = 1; i < etas.length; i++) expect(etas[i]).toBeLessThanOrEqual(etas[i - 1]);
    fs.writeFileSync(
      path.join(OUT, 'switch.json'),
      JSON.stringify(
        { etas, ...stillest(sw, await longFrames(page)), longFrames: await longFrames(page), samples: sw },
        null,
        2,
      ),
    );
    await expect(page.getByTestId('loading-overlay')).toHaveCount(0, { timeout: 5_000 });
    await shot(page, SLUG, '02-switch-ready');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
