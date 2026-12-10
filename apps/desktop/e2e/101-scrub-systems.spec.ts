/**
 * Unit 101 (engine systems during a timeline drag) on the mock scene + mock round, free camera at the soft
 * wall:
 *  - a drag sweeping 40 → 150 → 50 → 150 s (a seek on every frame, across every destruction event): with
 *    `scrubThrottle` the static shadow map refreshes at most once a second during the drag and once at its
 *    end (without it: on every frame with a change), nothing is left unwritten after the drag, and the
 *    settled state and image equal a discrete seek to the same time (and the same drag with the switch off);
 *  - the minimap during the same drag in first person: at most one render per 200 ms with the switch (renders
 *    and tile renders recorded on vs off);
 *  - the next round's destruction warm-up finishes once the round has played (`destruction` hook `warm`).
 * Reduced motion is on, so the HUD's pulsing icons do not differ between the screenshots compared.
 * Evidence: %TEMP%\r6-e2e\101\evidence.json and the settled screenshots.
 */
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { PNG } from 'pngjs';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '101-scrub-systems';
const OUT = scratchDir('101');
const evidence: Record<string, unknown> = {};

interface Summary {
  t: number;
  loaded: boolean;
  counts: Record<string, number>;
  list: { subject: number; state: string; holes: number; coverage?: number; piecesShown?: number }[];
  pieces: { shown: number; flying: number; landed: number };
  pending: number;
  shadowRefreshes: number;
  warm: { state: string; next?: number; variants: number; queued: number; compiled: number };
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

const frames = (page: Page, n = 4) =>
  page.evaluate(
    (k) =>
      new Promise<void>((res) => {
        let i = 0;
        const step = () => (++i >= k ? res() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    n,
  );

const destruction = (page: Page) => page.evaluate(() => window.__r6test?.call('destruction') as Summary);
/** Minimap renders and tile renders so far. */
const minimapCounts = (page: Page) =>
  page.evaluate(() => {
    const t = window.__r6test?.call('tactical') as
      | { minimapFrames: number; minimapTiles: { rendered: number } }
      | undefined;
    return { frames: t?.minimapFrames ?? 0, tiles: t?.minimapTiles.rendered ?? 0 };
  });

async function seek(page: Page, t: number): Promise<void> {
  await page.evaluate((tt) => {
    const c = window.__r6test?.call('playbackControl') as { pause(): void; seek(t: number): void };
    c.pause();
    c.seek(tt);
  }, t);
  await frames(page, 6);
}

/**
 * Drag the timeline for `n` frames (40 → 150 → 50 → 150 s, a seek per frame) and release. Returns the drag's
 * wall time and the destruction summary just before the release.
 */
function drag(
  page: Page,
  n = 120,
): Promise<{ ms: number; p50: number; p90: number; before: Summary; during: Summary }> {
  return page.evaluate(async (count) => {
    const r6 = window.__r6test;
    const c = r6?.call('playbackControl') as {
      beginScrub(): void;
      scrubTo(t: number): void;
      endScrub(): void;
    };
    const before = r6?.call('destruction') as Summary;
    c.beginScrub();
    const t0 = performance.now();
    const gaps: number[] = [];
    let last = performance.now();
    await new Promise<void>((res) => {
      let i = 0;
      const step = () => {
        const now = performance.now();
        gaps.push(now - last);
        last = now;
        const u = i / count;
        const t = u < 1 / 3 ? 40 + 330 * u : u < 2 / 3 ? 150 - 300 * (u - 1 / 3) : 50 + 300 * (u - 2 / 3);
        c.scrubTo(t);
        if (++i > count) res();
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    // one frame with the last seek, still dragging
    await new Promise((res) => requestAnimationFrame(res));
    const during = r6?.call('destruction') as Summary;
    const ms = performance.now() - t0;
    c.endScrub();
    gaps.sort((a, b) => a - b);
    const q = (f: number) => Math.round(gaps[Math.floor(f * (gaps.length - 1))] * 10) / 10;
    return { ms, p50: q(0.5), p90: q(0.9), before, during };
  }, n);
}

/** Share of pixels differing by more than 8 levels in any channel, and the largest difference. */
function diff(a: string, b: string): { over8: number; max: number } {
  const pa = PNG.sync.read(readFileSync(a));
  const pb = PNG.sync.read(readFileSync(b));
  let over = 0;
  let max = 0;
  for (let i = 0; i < pa.data.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(pa.data[i + k] - pb.data[i + k]));
    if (d > 8) over++;
    max = Math.max(max, d);
  }
  return { over8: over / (pa.data.length / 4), max };
}

async function canvasShot(page: Page, name: string): Promise<string> {
  await frames(page, 20); // exposure snap frames, the shadow refresh, the gate
  // stale minimap tiles redraw one per 200 ms (after a drag or a seek alike): wait until none is left
  let tiles = -1;
  for (let i = 0; i < 40; i++) {
    const n = (await minimapCounts(page)).tiles;
    if (n === tiles) break;
    tiles = n;
    await page.waitForTimeout(800);
  }
  await page.waitForTimeout(300);
  const file = await shot(page, SLUG, name);
  copyFileSync(file, path.join(OUT, `${name}.png`));
  return file;
}

/** What a settled state is compared on (not the time stamps or counters). */
const stateOf = (s: Summary) => ({
  counts: s.counts,
  list: s.list.map((x) => ({
    s: x.subject,
    state: x.state,
    holes: x.holes,
    cov: x.coverage,
    p: x.piecesShown,
  })),
  pieces: s.pieces,
});

test('timeline drag: throttled shadow refreshes, exact settled state, minimap tiles, next-round warm-up', async () => {
  test.setTimeout(900_000);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'free',
    paused: true,
    seek: 40,
  });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    // reduced motion: the HUD's pulsing icons (CSS animations) are static in the compared screenshots
    await page.evaluate(() => window.r6?.invoke('settings:update', { ui: { reducedMotion: true } }));
    await expect.poll(async () => (await destruction(page))?.loaded, { timeout: 30_000 }).toBe(true);
    const exp = await hook<Record<string, unknown>>(page, 'engine.experiment', {});
    expect(exp.scrubThrottle).toBe(true);
    expect(exp.nextRoundWarm).toBe(true);
    await hook(page, 'engine.setCamera', { eye: [-2.2, 3.2, 1.4], target: [0, 6.0, 1.2], fovDeg: 75 });

    const runs: Record<string, unknown> = {};
    const settled: Record<string, { file: string; state: ReturnType<typeof stateOf> }> = {};
    // the HUD minimap as a live render of the scene: its tile cache can miss content that changed on the
    // frames of a discrete seek (or of a drag without the throttle: tiles drawn then are not drawn again),
    // which is not what is compared here (see docs/units/101-scrub-systems.md › Known gaps)
    await hook(page, 'engine.experiment', { minimapTiles: false });
    for (const throttle of [true, false]) {
      const tag = throttle ? 'on' : 'off';
      await hook(page, 'engine.experiment', { scrubThrottle: throttle });
      await seek(page, 40);
      const { ms, p50, p90, before, during } = await drag(page);
      await frames(page, 3);
      const after = await destruction(page);
      const inDrag = during.shadowRefreshes - before.shadowRefreshes;
      const atEnd = after.shadowRefreshes - during.shadowRefreshes;
      runs[tag] = {
        dragMs: Math.round(ms),
        gapP50: p50,
        gapP90: p90,
        refreshesInDrag: inDrag,
        refreshesAtEnd: atEnd,
        pendingAtEnd: during.pending,
      };
      // nothing is left unwritten once the drag is over
      expect(after.pending).toBe(0);
      expect(after.t).toBeCloseTo(150, 3);
      if (throttle) {
        expect(inDrag, `refreshes during a ${Math.round(ms)} ms drag`).toBeLessThanOrEqual(
          Math.ceil(ms / 1000) + 1,
        );
        expect(atEnd, 'one refresh when the drag ends').toBe(1);
      }
      settled[tag] = { file: await canvasShot(page, `drag-${tag}`), state: stateOf(await destruction(page)) };
    }
    // without the throttle every frame with a change refreshed
    const on = runs.on as { refreshesInDrag: number };
    const off = runs.off as { refreshesInDrag: number };
    expect(off.refreshesInDrag).toBeGreaterThan(on.refreshesInDrag);

    // a discrete seek to the same time
    await hook(page, 'engine.experiment', { scrubThrottle: true });
    await seek(page, 0);
    await seek(page, 150);
    const seekState = stateOf(await destruction(page));
    const seekFile = await canvasShot(page, 'seek-150');
    await hook(page, 'engine.experiment', { reset: true });
    // the same drag with the throttle on and off: the same image
    const onOff = diff(settled.on.file, settled.off.file);
    runs.onVsOff = onOff;
    expect(onOff.over8, `image after the drag, on vs off: ${JSON.stringify(onOff)}`).toBe(0);
    for (const tag of ['on', 'off']) {
      expect(settled[tag].state, `settled state after the drag (${tag})`).toEqual(seekState);
      const d = diff(settled[tag].file, seekFile);
      runs[`${tag}VsSeek`] = d;
      expect(d.over8, `image after the drag (${tag}) vs a seek: ${JSON.stringify(d)}`).toBe(0);
    }
    evidence.drag = runs;

    // ── minimap tiles during the same drag, in first person ──
    await page.evaluate(() =>
      (
        window.__r6test?.call('playbackControl') as { setCameraMode(m: string): void } | undefined
      )?.setCameraMode('fpv'),
    );
    await frames(page, 30);
    const miniRuns: Record<string, { dragMs: number; gapP50: number; renders: number; tiles: number }> = {};
    for (const throttle of [false, true]) {
      await hook(page, 'engine.experiment', { scrubThrottle: throttle });
      await seek(page, 40);
      await page.waitForTimeout(500);
      const c0 = await minimapCounts(page);
      const d = await drag(page);
      const c1 = await minimapCounts(page);
      miniRuns[throttle ? 'on' : 'off'] = {
        dragMs: Math.round(d.ms),
        gapP50: d.p50,
        renders: c1.frames - c0.frames,
        tiles: c1.tiles - c0.tiles,
      };
    }
    evidence.minimap = miniRuns;
    // during a drag the minimap renders at most every 200 ms (each render may draw two new tiles)
    expect(miniRuns.on.renders).toBeGreaterThan(0);
    expect(miniRuns.on.renders).toBeLessThanOrEqual(Math.ceil(miniRuns.on.dragMs / 200) + 2);
    expect(miniRuns.on.tiles).toBeLessThanOrEqual(2 * miniRuns.on.renders + 2);
    await hook(page, 'engine.experiment', { reset: true });

    // ── next round warm-up: starts once the round has played a few seconds ──
    await seek(page, 20);
    await page.evaluate(() =>
      (window.__r6test?.call('playbackControl') as { play(): void } | undefined)?.play(),
    );
    await expect
      .poll(async () => (await destruction(page)).warm.state, { timeout: 60_000, intervals: [500] })
      .toBe('done');
    const warm = (await destruction(page)).warm;
    evidence.warm = warm;
    expect(warm.next).toBe(5);
    expect(warm.variants).toBeGreaterThan(0);
    // the mock rounds share their destruction events: every variant is compiled already
    expect(warm.queued).toBe(warm.compiled);

    expectNoConsoleErrors(app);
  } finally {
    writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 1));
    await app.close();
  }
});
