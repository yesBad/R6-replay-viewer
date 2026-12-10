/**
 * Unit 97 (cancel abandoned loads) e2e.
 *
 * Mock (always; R6_MOCK_PARSE_MS makes every round load take 15 s, step by step — long enough that a player
 * page stalled for seconds on a loaded machine still presses Back before the load ends): open a round from the library,
 * press Back mid-load → main cancels that request (`library:roundCancelled`, no progress after it, no error);
 * open a round of another match → it loads fully; then a round switch through the U menu while the next round
 * is still loading cancels that one too; finally re-open the first round → it starts again from 0 and loads
 * fully (no stale progress, no stale error).
 *
 * Real (R6_REAL=1 + R6_97_ROUND=<.rec>, optional R6_LOAD_CACHE=<asset cache dir>; R6_97_BASELINE=1 for a build
 * without unit 97): the match alone in a temp replay dir (hard links), fresh userData. A prep launch lets the
 * match stats warm-up parse every round, then the round cache files are deleted. Cold, from the idle library
 * page: request the round with a handle, release it on the worker's first parse progress (what Back / a round
 * switch send; cancelled: `library:roundCancelled`, no error), request it again (a fresh parse that loads
 * fully). Warm, three opens from the library (disk-cache hits): main's own event-loop stalls while it serves
 * the round and its times to the disk hit and the reply, measured inside main.
 * Report: R6_97_OUT (default %TEMP%\r6-e2e\97\real.json). Main log: R6_E2E_MAIN_LOG.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, type LaunchedApp, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '97-cancel-load';
/** Mock round parse time (ms). */
const MOCK_PARSE_MS = 15_000;

interface LoadingHook {
  key: string | null;
  active: boolean;
  ready: boolean;
  overall: number;
  fatal?: { stage: string; message: string };
  stages: { id: string; state: string; progress?: number }[];
}
interface Ev {
  t: number;
  type: 'progress' | 'cancelled';
  key: string;
  phase?: string;
  progress?: number;
  source?: string;
}

const loading = (page: Page) =>
  page.evaluate(() => window.__r6test?.call('loading') as LoadingHook | undefined);

/** Record `library:roundProgress` / `library:roundCancelled` in the page (performance.now() clock). */
async function recordRoundEvents(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __r697?: Ev[];
      r6: { on(e: string, cb: (p: unknown) => void): () => void };
    };
    if (w.__r697) return;
    const evs: Ev[] = [];
    w.__r697 = evs;
    const keyOf = (ref: Record<string, unknown>) =>
      'mock' in ref
        ? `mock:${ref.mock}`
        : 'file' in ref
          ? `file:${ref.file}`
          : `${ref.matchId}#${ref.roundIndex}`;
    w.r6.on('library:roundProgress', (p) => {
      const x = p as { ref: Record<string, unknown>; phase: string; progress: number; source?: string };
      evs.push({
        t: performance.now(),
        type: 'progress',
        key: keyOf(x.ref),
        phase: x.phase,
        progress: x.progress,
        source: x.source,
      });
    });
    w.r6.on('library:roundCancelled', (p) => {
      const x = p as { ref: Record<string, unknown> };
      evs.push({ t: performance.now(), type: 'cancelled', key: keyOf(x.ref) });
    });
  });
}
const events = (page: Page) => page.evaluate(() => (window as unknown as { __r697?: Ev[] }).__r697 ?? []);

/** Wait until the loading screen of `key` shows the round stage past `min`. */
async function waitRoundProgress(page: Page, key: string, min: number, timeout = 30_000): Promise<void> {
  await page.waitForFunction(
    ([k, m]) => {
      const s = window.__r6test?.call('loading') as LoadingHook | undefined;
      const r = s?.stages.find((x) => x.id === 'round');
      return s?.key === k && !!r && r.state === 'running' && (r.progress ?? 0) > (m as number);
    },
    [key, min] as const,
    { timeout },
  );
}

async function waitReady(page: Page, key: string, timeout = 60_000): Promise<void> {
  await page.waitForFunction(
    (k) => {
      const s = window.__r6test?.call('loading') as LoadingHook | undefined;
      return s?.key === k && s.ready && !s.active;
    },
    key,
    { timeout },
  );
}

/** Track the loading hook for `key` (fatal errors, round stage progress) until stopped. */
async function watchLoading(page: Page, key: string): Promise<void> {
  await page.evaluate((k) => {
    const w = window as unknown as { __r697w?: { stop: boolean; fatal: string[]; round: number[] } };
    const rec = { stop: false, fatal: [] as string[], round: [] as number[] };
    w.__r697w = rec;
    const tick = () => {
      if (rec.stop) return;
      const s = window.__r6test?.call('loading') as LoadingHook | undefined;
      if (s?.key === k) {
        if (s.fatal) rec.fatal.push(s.fatal.message);
        const r = s.stages.find((x) => x.id === 'round');
        if (r?.progress !== undefined) rec.round.push(r.progress);
      }
      requestAnimationFrame(tick);
    };
    tick();
  }, key);
}
const stopWatch = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __r697w?: { stop: boolean; fatal: string[]; round: number[] } };
    if (w.__r697w) w.__r697w.stop = true;
    return w.__r697w ?? { stop: true, fatal: [], round: [] };
  });

async function openRound(page: Page, row: number, round: number): Promise<string> {
  await page.getByTestId('match-row').nth(row).click();
  const detail = page.locator('[data-testid="match-detail"][data-ready="true"]');
  await expect(detail).toBeVisible({ timeout: 15_000 });
  const matchId = await detail.getAttribute('data-match-id');
  await detail.getByTestId('round-button').nth(round).click();
  return `${matchId}#${round}`;
}

test('mock: Back cancels the load, the next round loads, a re-open starts fresh', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({
    mock: true,
    screen: 'library',
    env: { R6_MOCK_PARSE_MS: String(MOCK_PARSE_MS) },
  });
  const { page } = app;
  const out = path.join(os.tmpdir(), 'r6-e2e', '97');
  fs.mkdirSync(out, { recursive: true });
  try {
    await waitForFeature(page, 'library');
    await recordRoundEvents(page);

    // 1. open round 1 of the first match, Back while it parses
    const a = await openRound(page, 0, 0);
    await expect(page.getByTestId('loading-overlay')).toBeVisible({ timeout: 10_000 });
    await waitRoundProgress(page, a, 0.15);
    await shot(page, SLUG, '01-first-mid-load');
    await page.getByTestId('loading-back').click();
    await waitForFeature(page, 'library');
    await expect(page.getByTestId('player-screen')).toHaveCount(0);
    await page.waitForFunction(
      (k) =>
        ((window as unknown as { __r697?: Ev[] }).__r697 ?? []).some(
          (e) => e.type === 'cancelled' && e.key === k,
        ),
      a,
      { timeout: 15_000 }, // main confirms within ms; a loaded machine can stall the page for seconds
    );

    // 2. open a round of another match right away: it loads fully, promptly
    const b = await openRound(page, 1, 0);
    expect(b).not.toBe(a);
    const tB = Date.now();
    await waitReady(page, b);
    const bMs = Date.now() - tB;
    await expect(page.getByTestId('player-screen')).toHaveAttribute('data-ready', 'true');
    await shot(page, SLUG, '02-second-ready');
    // nothing about the first round after its cancel; never an error for it
    const evA = (await events(page)).filter((e) => e.key === a);
    const cancelAt = evA.findIndex((e) => e.type === 'cancelled');
    expect(cancelAt).toBeGreaterThan(0);
    expect(evA.slice(cancelAt + 1)).toEqual([]);
    expect(evA.some((e) => e.phase === 'error')).toBe(false);
    // the second round's data took its own mock parse time, not the rest of the first one's
    const evB = (await events(page)).filter((e) => e.key === b);
    const bRoundMs = (evB.find((e) => e.phase === 'transfer')?.t ?? 1e9) - (evB[0]?.t ?? 0);
    expect(bRoundMs).toBeLessThan(MOCK_PARSE_MS + 3_000);

    // 3. U menu → round 2, and while it loads → round 3: round 2's request is cancelled
    const matchB = b.split('#')[0];
    await page.keyboard.press('KeyU');
    await expect(page.getByTestId('round-menu')).toBeVisible();
    await page.locator('[data-testid="round-option"][data-round-index="1"]').click();
    await waitRoundProgress(page, `${matchB}#1`, 0.15);
    await page.keyboard.press('KeyU');
    await expect(page.getByTestId('round-menu')).toBeAttached();
    // the loading screen covers the menu: click the option directly
    await page.locator('[data-testid="round-option"][data-round-index="2"]').dispatchEvent('click');
    await page.waitForFunction(
      (k) =>
        ((window as unknown as { __r697?: Ev[] }).__r697 ?? []).some(
          (e) => e.type === 'cancelled' && e.key === k,
        ),
      `${matchB}#1`,
      { timeout: 15_000 }, // main confirms within ms; a loaded machine can stall the page for seconds
    );
    await waitReady(page, `${matchB}#2`);
    const pb = await page.evaluate(
      () => window.__r6test?.call('playback') as { roundIndex?: number } | undefined,
    );
    expect(pb?.roundIndex).toBe(2);
    await shot(page, SLUG, '03-switch-ready');

    // 4. back to the library, re-open the first round: fresh progress from 0, no stale error, loads fully
    await page.keyboard.press('Escape');
    await waitForFeature(page, 'library');
    await page.getByTestId('match-row').nth(0).click();
    const detail = page.locator('[data-testid="match-detail"][data-ready="true"]');
    await expect(detail).toHaveAttribute('data-match-id', a.split('#')[0]);
    await watchLoading(page, a);
    const before = (await events(page)).length;
    await detail.getByTestId('round-button').nth(0).click();
    await waitRoundProgress(page, a, 0.05);
    await waitReady(page, a);
    const w = await stopWatch(page);
    expect(w.fatal).toEqual([]);
    // the round stage restarted near 0 (a stale signal would start at the cancelled load's progress)
    expect(w.round[0] ?? 1).toBeLessThan(0.15);
    for (let i = 1; i < w.round.length; i++) expect(w.round[i]).toBeGreaterThanOrEqual(w.round[i - 1]);
    const again = (await events(page)).slice(before).filter((e) => e.key === a);
    expect(again[0]).toMatchObject({ type: 'progress', phase: 'queued', progress: 0 });
    expect(again.some((e) => e.type === 'cancelled')).toBe(false);
    await shot(page, SLUG, '04-reopen-ready');
    fs.writeFileSync(
      path.join(out, 'mock.json'),
      JSON.stringify(
        { secondRoundReadyMs: bMs, secondRoundDataMs: Math.round(bRoundMs), events: await events(page) },
        null,
        2,
      ),
    );
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real data ──

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_97_ROUND ?? '';

interface MainProbe {
  /** Main event-loop stalls (ms past a 1 ms timer): worst, p99, and how many exceeded 16 / 33 ms. */
  lag: { max: number; p99: number; over16: number; over33: number; samples: number };
  /** The five longest stalls: when each began (ms from the first progress send) and how long it was. */
  stalls: { at: number; ms: number }[];
  /** `library:roundProgress` as main sent it (main clock, ms from the first). */
  sent: { t: number; phase: string; source?: string }[];
}

/** Watch main itself (Playwright runs this in the Electron main process): loop lag + round progress sends. */
async function startMainProbe(app: LaunchedApp): Promise<void> {
  await app.app.evaluate(({ BrowserWindow }) => {
    type Rec = {
      lags: number[];
      ends: number[];
      sent: { t: number; phase: string; source?: string }[];
      timer?: ReturnType<typeof setInterval>;
      undo: (() => void)[];
    };
    const g = globalThis as unknown as { __r697?: Rec };
    const rec: Rec = { lags: [], ends: [], sent: [], undo: [] };
    g.__r697 = rec;
    let last = performance.now();
    rec.timer = setInterval(() => {
      const now = performance.now();
      rec.lags.push(now - last - 1);
      rec.ends.push(now);
      last = now;
    }, 1);
    for (const w of BrowserWindow.getAllWindows()) {
      const wc = w.webContents;
      const orig = wc.send;
      wc.send = (channel: string, ...args: unknown[]) => {
        if (channel === 'library:roundProgress') {
          const p = args[0] as { phase: string; source?: string };
          rec.sent.push({ t: performance.now(), phase: p.phase, source: p.source });
        }
        return orig.call(wc, channel, ...args);
      };
      rec.undo.push(() => {
        wc.send = orig;
      });
    }
  });
}

const stopMainProbe = (app: LaunchedApp): Promise<MainProbe> =>
  app.app.evaluate(() => {
    const g = globalThis as unknown as {
      __r697?: {
        lags: number[];
        ends: number[];
        sent: { t: number; phase: string; source?: string }[];
        timer?: ReturnType<typeof setInterval>;
        undo: (() => void)[];
      };
    };
    const rec = g.__r697;
    if (!rec) return { lag: { max: 0, p99: 0, over16: 0, over33: 0, samples: 0 }, stalls: [], sent: [] };
    clearInterval(rec.timer);
    for (const u of rec.undo) u();
    const l = [...rec.lags].sort((a, b) => a - b);
    const t0 = rec.sent[0]?.t ?? 0;
    return {
      lag: {
        max: Math.round(l[l.length - 1] ?? 0),
        p99: Math.round(l[Math.floor(l.length * 0.99)] ?? 0),
        over16: l.filter((x) => x > 16).length,
        over33: l.filter((x) => x > 33).length,
        samples: l.length,
      },
      stalls: rec.lags
        .map((ms, i) => ({ at: Math.round(rec.ends[i] - ms - t0), ms: Math.round(ms) }))
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 5),
      sent: rec.sent.map((s) => ({ ...s, t: Math.round(s.t - t0) })),
    };
  });

function realSettings(ud: string): void {
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_LOAD_CACHE ? { cacheDir: process.env.R6_LOAD_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
}

/** Fingerprint of a round, compared between a cancelled-then-reopened load and later disk-cache loads. */
const roundPrint = (page: Page) =>
  page.evaluate(() => {
    const c = window.__r6test?.call('playbackControl') as { round(): unknown } | undefined;
    const r = c?.round() as
      | {
          duration: number;
          players: unknown[];
          events: unknown[];
          tracks: { t: ArrayLike<number> }[];
          devices: unknown[];
          header: { worldId?: string };
        }
      | null
      | undefined;
    if (!r) return null;
    return {
      duration: r.duration,
      players: r.players.length,
      events: r.events.length,
      samples: r.tracks.reduce((n, t) => n + t.t.length, 0),
      devices: r.devices.length,
      worldId: r.header.worldId,
    };
  });

const roundStageDone = (page: Page, key: string, timeout: number) =>
  page.waitForFunction(
    (k) => {
      const s = window.__r6test?.call('loading') as LoadingHook | undefined;
      return s?.key === k && s.stages.find((x) => x.id === 'round')?.state === 'done';
    },
    key,
    { timeout },
  );

test('real round: a cold parse cancelled mid-way re-opens correctly; disk-cache hits keep main responsive', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_97_ROUND');
  // R6_97_BASELINE=1: no cancel step (a build without unit 97), the rest measured the same way
  const baseline = process.env.R6_97_BASELINE === '1';
  const outFile =
    process.env.R6_97_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '97', baseline ? 'base.json' : 'real.json');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-97-'));
  realSettings(ud);
  // the library sees only this match: hard links of its rounds in a temp replay dir (the scan skips junctions)
  const matchId = path.basename(path.dirname(ROUND));
  const replays = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-97-replays-'));
  fs.mkdirSync(path.join(replays, matchId));
  const recs = fs.readdirSync(path.dirname(ROUND)).filter((f) => /-R\d+\.rec$/i.test(f));
  for (const f of recs) {
    const from = path.join(path.dirname(ROUND), f);
    const to = path.join(replays, matchId, f);
    try {
      fs.linkSync(from, to);
    } catch {
      fs.copyFileSync(from, to);
    }
  }
  const roundIndex = Number(/-R(\d+)\.rec$/i.exec(ROUND)?.[1] ?? '1') - 1; // R04 → 3
  const key = `${matchId}#${roundIndex}`;
  const report: Record<string, unknown> = { round: path.basename(ROUND), baseline };
  const launch = () =>
    launchApp({
      mock: false,
      screen: 'library',
      paused: true,
      env: { R6_USER_DATA_DIR: ud, R6_REPLAY_DIR: replays },
      timeoutMs: 180_000,
    });
  // what the page saw (round events, loading state) next to the report, also when a step fails
  const dump = async (page: Page, name: string) => {
    const evs = await events(page).catch(() => []);
    const ld = await loading(page).catch(() => undefined);
    fs.writeFileSync(
      outFile.replace(/\.json$/, `.${name}.json`),
      JSON.stringify({ events: evs, loading: ld ? { ...ld, log: undefined } : null }, null, 2),
    );
  };
  const selectMatch = async (page: Page) => {
    await waitForFeature(page, 'library', 120_000);
    await page.locator(`[data-testid="match-row"][data-match-id="${matchId}"]`).click({ timeout: 120_000 });
    const detail = page.locator(
      `[data-testid="match-detail"][data-ready="true"][data-match-id="${matchId}"]`,
    );
    await expect(detail).toBeVisible({ timeout: 60_000 });
    await recordRoundEvents(page);
    return detail;
  };
  const statsComplete = (page: Page) =>
    page.evaluate(
      async (id) =>
        !(
          (await (
            window as unknown as { r6: { invoke(c: string, ...a: unknown[]): Promise<unknown> } }
          ).r6.invoke('library:getMatch', id)) as { statsRounds?: unknown } | null
        )?.statsRounds,
      matchId,
    );

  try {
    // 0. prep: the match stats warm-up parses every round once in the background as soon as the match is
    //    selected (it would race the loads below); then the round cache files go, so step 1 parses for real
    let app = await launch();
    try {
      await selectMatch(app.page);
      await expect.poll(() => statsComplete(app.page), { timeout: 900_000, intervals: [2_000] }).toBe(true);
    } finally {
      await app.close();
    }
    const roundsDir = path.join(ud, 'cache', 'rounds');
    for (const f of fs.existsSync(roundsDir) ? fs.readdirSync(roundsDir) : [])
      if (f.endsWith('.r6rd')) fs.rmSync(path.join(roundsDir, f));

    // 1. cold, from the library screen (an idle page: it sees progress as main sends it, unlike the player page,
    //    which can stall for many seconds on a loaded GPU): request the round with a handle, release it on the
    //    worker's first parse progress (what Back / a round switch send), then request it again: a fresh parse
    //    that loads fully and writes the round cache
    app = await launch();
    try {
      const { page } = app;
      await selectMatch(page);
      const ref = { matchId, roundIndex };
      if (!baseline) {
        const c = await page.evaluate(async (r) => {
          const r6 = (
            window as unknown as {
              r6: {
                invoke(ch: string, ...a: unknown[]): Promise<unknown>;
                on(ev: string, cb: (p: unknown) => void): () => void;
              };
            }
          ).r6;
          const handle = `e2e-97-${Date.now()}`;
          const evs: { t: number; phase: string; source?: string }[] = [];
          let releasedAt: number | undefined;
          let cancelledAt: number | undefined;
          const offP = r6.on('library:roundProgress', (p) => {
            const x = p as { ref: { roundIndex?: number }; phase: string; source?: string };
            if (x.ref.roundIndex !== r.roundIndex) return;
            evs.push({ t: performance.now(), phase: x.phase, source: x.source });
            if (releasedAt === undefined && x.source === 'parse' && x.phase !== 'read') {
              releasedAt = performance.now();
              void r6.invoke('library:releaseRound', handle);
            }
          });
          const offC = r6.on('library:roundCancelled', (p) => {
            if ((p as { handle: string }).handle === handle) cancelledAt = performance.now();
          });
          const t0 = performance.now();
          let error = '';
          try {
            await r6.invoke('library:getRound', r, { handle });
          } catch (e) {
            error = String(e);
          }
          const settledAt = performance.now();
          await new Promise((res) => setTimeout(res, 1000)); // anything late would show here
          offP();
          offC();
          const after = releasedAt === undefined ? [] : evs.filter((e) => e.t > (cancelledAt ?? settledAt));
          return {
            error,
            released: releasedAt !== undefined,
            atPhase: evs.filter((e) => e.t <= (releasedAt ?? 0)).at(-1)?.phase,
            requestToReleaseMs: releasedAt === undefined ? undefined : Math.round(releasedAt - t0),
            releaseToRejectMs: releasedAt === undefined ? undefined : Math.round(settledAt - releasedAt),
            releaseToCancelledEventMs:
              releasedAt === undefined || cancelledAt === undefined
                ? undefined
                : Math.round(cancelledAt - releasedAt),
            phasesAfterCancelled: after.map((e) => e.phase),
            sawTransferOrError: evs.some((e) => e.phase === 'transfer' || e.phase === 'error'),
          };
        }, ref);
        report.cancel = c;
        expect(c.released).toBe(true);
        expect(c.error).toMatch(/cancelled/i);
        expect(c.releaseToCancelledEventMs).toBeDefined();
        expect(c.phasesAfterCancelled).toEqual([]);
        expect(c.sawTransferOrError).toBe(false);
      }
      // the round again: loads fully from a fresh parse
      const again = await page.evaluate(async (r) => {
        const r6 = (
          window as unknown as {
            r6: {
              invoke(ch: string, ...a: unknown[]): Promise<unknown>;
              on(ev: string, cb: (p: unknown) => void): () => void;
            };
          }
        ).r6;
        const evs: { phase: string; source?: string; progress: number }[] = [];
        const off = r6.on('library:roundProgress', (p) => {
          const x = p as { ref: { roundIndex?: number }; phase: string; source?: string; progress: number };
          if (x.ref.roundIndex === r.roundIndex)
            evs.push({ phase: x.phase, source: x.source, progress: x.progress });
        });
        const t0 = performance.now();
        const round = (await r6.invoke('library:getRound', r)) as {
          duration: number;
          players: unknown[];
          events: unknown[];
          tracks: { t: ArrayLike<number> }[];
          devices: unknown[];
          header: { worldId?: string };
        };
        const ms = Math.round(performance.now() - t0);
        off();
        return {
          ms,
          first: evs[0],
          parsed: evs.some((e) => e.source === 'parse'),
          print: {
            duration: round.duration,
            players: round.players.length,
            events: round.events.length,
            samples: round.tracks.reduce((n, t) => n + t.t.length, 0),
            devices: round.devices.length,
            worldId: round.header.worldId,
          },
        };
      }, ref);
      expect(again.first).toMatchObject({ phase: 'queued', progress: 0 });
      expect(again.parsed).toBe(true);
      report.coldParseMs = again.ms;
      report.cold = again.print;
      expectNoConsoleErrors(app);
    } finally {
      await dump(app.page, 'cold');
      await app.close();
    }

    // 2. warm (the .r6rd from step 1), opened from the library: main's event-loop stalls while it serves the
    //    round (until the page has it), and main's own times to the disk hit and the reply; three launches
    const warm: Record<string, unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      app = await launch();
      try {
        const { page } = app;
        const detail = await selectMatch(page);
        await page.waitForTimeout(1500); // let the library settle (match detail, art)
        await startMainProbe(app);
        await detail.getByTestId('round-button').nth(roundIndex).click();
        await roundStageDone(page, key, 600_000);
        const probe = await stopMainProbe(app);
        const disk = probe.sent.find((e) => e.source === 'disk');
        const transfer = probe.sent.find((e) => e.phase === 'transfer');
        warm.push({
          source: disk ? 'disk' : (probe.sent.find((e) => e.source)?.source ?? 'unknown'),
          mainQueuedToDiskMs: disk?.t,
          mainQueuedToTransferMs: transfer?.t,
          mainLag: probe.lag,
          mainStalls: probe.stalls,
          mainSent: probe.sent.map((e) => `${e.phase}${e.source ? `/${e.source}` : ''}@${e.t}`),
        });
        expect(disk).toBeTruthy();
        // the round the player got is the one parsed in step 1 (the player may still be loading its map)
        await page.waitForFunction(
          (ri) =>
            (
              (
                window.__r6test?.call('playbackControl') as
                  | { round(): { roundIndex?: number } | null }
                  | undefined
              )?.round() as { roundIndex?: number } | null
            )?.roundIndex === ri,
          roundIndex,
          { timeout: 600_000 },
        );
        expect(await roundPrint(page)).toEqual(report.cold);
      } finally {
        await dump(app.page, `warm${i}`);
        await app.close();
      }
    }
    report.warm = warm;
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
    console.log(`[97] ${JSON.stringify(report)}`);
  } finally {
    // removing a hard link leaves the original replay alone
    for (const dir of [replays, ud]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch {
        /* left in %TEMP% */
      }
    }
  }
});
