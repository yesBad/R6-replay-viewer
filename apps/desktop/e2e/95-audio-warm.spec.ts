/**
 * Unit 95 (audio: warm before reveal, honour scrubbing) e2e.
 *
 * Mock (always): the mock round opens at 69.9 s (shots at 69.92 / 70.0 s, kill confirm at 70.0 s) with
 * autoplay held under the loading overlay (R6_MOCK_PARSE_MS keeps it up long enough to probe). A rAF probe
 * records the first frames after the reveal: the warm window is decoded and the AudioContext running at
 * the reveal frame, the first cues are scheduled ahead of time (lead > 0) within the first frames, none late
 * or dropped. Then a timeline drag (pointer on the scrubber, 100 s → 124.3 s, rest, release): quiet while
 * dragging (duck 0, no voices, nothing scheduled, the store's `scrubbing` drives it), the rest position is
 * decoded during the drag, and on release cues resume at the final time: none from before it, none late or
 * dropped (no burst). Evidence: %TEMP%/r6-e2e/95/mock.json.
 *
 * Real (R6_REAL=1 + R6_95_ROUND=<.rec> [+ R6_95_SEEK=<s>] + R6_95_CACHE=<asset cache dir>): opens the round
 * with autoplay at the seek time and records the same probe (first-cue latency after the reveal, warm
 * stats, late / dropped cues in the first 3 s) into %TEMP%/r6-e2e/95/real-<R6_95_LABEL>.json, plus the
 * size of `<cache>/sound/decoded` (the disk cache; a second run reads it). Point R6_95_CACHE at a %TEMP%
 * copy, never at a shared cache: this writes `sound/decoded` into it. Works on builds without unit 95 too
 * (warm fields absent) for before / after comparisons.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const OUT = path.join(os.tmpdir(), 'r6-e2e', '95');

interface RecentCue {
  t: number;
  at: number;
  kind: string;
  recipe: string;
  leadMs: number;
}
interface WarmStats {
  t: number;
  total: number;
  done: number;
  complete: boolean;
  startedAt: number;
  doneAt?: number;
  holds: number;
  holdMs: number;
  holdTimeouts: number;
  heldCues: number;
  windows: number;
}
interface Audio {
  contextState: string;
  outputLatencyMs?: number;
  time: number;
  playing: boolean;
  scrubbing: boolean;
  scrubDrag?: boolean;
  masterGain: number;
  voicesActive: number;
  voicesStarted: number;
  cuesScheduled: number;
  cuesDropped: number;
  cuesLate: number;
  cuesUnavailable: number;
  buffers: { loaded: number; misses: number; hits: number };
  warm?: WarmStats;
  recent: RecentCue[];
}
interface ProbeFrame {
  dt: number;
  audio: Audio | undefined;
}
interface Probe {
  revealAt?: number;
  /** Audio stats on the last frame under the overlay (the baseline). */
  pre?: Audio;
  frames: ProbeFrame[];
  sound?: { state: string; gate: boolean; note?: string; detail?: string; elapsedMs?: number };
  elapsedMs?: number;
}

const audio = (page: Page) => page.evaluate(() => window.__r6test?.call('audio') as Audio | undefined);

/** rAF probe: the reveal frame (loading ready and gone) and the audio stats of `frames` frames after it. */
async function installRevealProbe(page: Page, frames: number): Promise<void> {
  await page.evaluate((n) => {
    const rec: Probe = { frames: [] };
    (window as unknown as { __r95: Probe }).__r95 = rec;
    const loop = (now: number) => {
      const ld = window.__r6test?.call('loading') as
        | {
            ready: boolean;
            active: boolean;
            elapsedMs: number;
            stages: NonNullable<Probe['sound']>[] & { id: string }[];
          }
        | undefined;
      if (rec.revealAt === undefined && ld?.ready && !ld.active) {
        rec.revealAt = now;
        rec.elapsedMs = ld.elapsedMs;
        rec.sound = (ld.stages as unknown as (NonNullable<Probe['sound']> & { id: string })[]).find(
          (s) => s.id === 'sound',
        );
      }
      if (rec.revealAt === undefined && ld) rec.pre = window.__r6test?.call('audio') as Audio | undefined;
      if (rec.revealAt !== undefined) {
        rec.frames.push({
          dt: now - rec.revealAt,
          audio: window.__r6test?.call('audio') as Audio | undefined,
        });
        if (rec.frames.length >= n) return;
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }, frames);
}

const probe = (page: Page) => page.evaluate(() => (window as unknown as { __r95: Probe }).__r95);

interface RevealWait {
  /** Probe frames recorded after the reveal. */
  frames: number;
  /** The loading state at the last poll (stage lines). */
  loading?: { ready: boolean; active: boolean; phase: string; stages: string[] };
  /** Every `traceMs`: elapsed, phase, warm window (a slow map vs a stuck decode). */
  trace: string[];
}

/** Polls until the probe has `n` frames after the reveal, or `waitMs` passed; reports where loading stood. */
async function awaitReveal(page: Page, n: number, waitMs: number, traceMs: number): Promise<RevealWait> {
  const t0 = Date.now();
  const out: RevealWait = { frames: 0, trace: [] };
  while (Date.now() - t0 < waitMs) {
    const st = await page.evaluate(() => {
      const ld = window.__r6test?.call('loading') as
        | {
            ready: boolean;
            active: boolean;
            phaseText: string;
            stages: { id: string; state: string; gate: boolean; detail?: string; note?: string }[];
          }
        | undefined;
      const a = window.__r6test?.call('audio') as Audio | undefined;
      return {
        frames: (window as unknown as { __r95?: Probe }).__r95?.frames.length ?? 0,
        warm: a?.warm && `${a.warm.done}/${a.warm.total}${a.warm.complete ? ' complete' : ''}`,
        loading: ld && {
          ready: ld.ready,
          active: ld.active,
          phase: ld.phaseText,
          stages: ld.stages.map(
            (x) => `${x.id} ${x.state}${x.gate ? ' (gate)' : ''} ${x.detail ?? x.note ?? ''}`,
          ),
        },
      };
    });
    out.frames = st.frames;
    out.loading = st.loading;
    const ms = Date.now() - t0;
    if (ms >= out.trace.length * traceMs)
      out.trace.push(`${Math.round(ms / 1000)}s ${st.loading?.phase ?? '-'} · warm ${st.warm ?? '-'}`);
    if (st.frames >= n) break;
    await page.waitForTimeout(250);
  }
  return out;
}

/** A main-thread stall longer than this makes the scheduler drop stale cues by design (never burst). */
const STALL_MS = 150;

/**
 * Lowest lead (ms) of a cue that started: `leadMs` is measured against the context's render clock, so a cue
 * due right at play() is late by the output latency, and the scheduler starts cues up to STALE_S (50 ms) late.
 */
const minLead = (a: Audio | undefined) => -(50 + (a?.outputLatencyMs ?? 60) + 25);

/** Longest rAF gap from now until `stopGaps` (main-thread stalls: other e2e workers load the machine). */
async function startGaps(page: Page): Promise<void> {
  await page.evaluate(() => {
    const g = { max: 0, last: performance.now(), on: true };
    (window as unknown as { __r95gap: typeof g }).__r95gap = g;
    const loop = (now: number) => {
      if (!g.on) return;
      g.max = Math.max(g.max, now - g.last);
      g.last = now;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
}
async function stopGaps(page: Page): Promise<number> {
  return page.evaluate(() => {
    const g = (window as unknown as { __r95gap: { max: number; last: number; on: boolean } }).__r95gap;
    g.on = false;
    return Math.round(Math.max(g.max, performance.now() - g.last));
  });
}

/**
 * The first cue scheduled after the reveal (baseline: the last frame under the overlay): the frame it was
 * seen on (ms after the reveal frame; audio may schedule before the first rAF of the reveal), its lead
 * (> 0 = on time) and when it sounds after the reveal's playback time (ms, speed 1).
 */
function firstCue(p: Probe): { seenMs: number; soundsAfterMs: number; cue: RecentCue } | undefined {
  const base = p.pre?.cuesScheduled ?? 0;
  const t0 = p.pre?.time ?? 0;
  for (const f of p.frames) {
    const a = f.audio;
    if (a && a.cuesScheduled > base) {
      const cue = a.recent[a.recent.length - Math.min(a.recent.length, a.cuesScheduled - base)];
      if (cue) return { seenMs: Math.round(f.dt), soundsAfterMs: Math.round((cue.t - t0) * 1000), cue };
    }
  }
  return undefined;
}

test('mock: sound at the reveal, quiet drag, clean resume at the release', async () => {
  test.setTimeout(180_000);
  fs.mkdirSync(OUT, { recursive: true });
  const log: Record<string, unknown> = {};
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    seek: 69.9,
    view: 'fpv',
    env: { R6_MOCK_PARSE_MS: '2500' },
  });
  const { page } = app;
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await installRevealProbe(page, 40);
    const wait = await awaitReveal(page, 40, 90_000, 5000);
    log.wait = wait;
    expect(wait.frames, `no reveal: ${JSON.stringify(wait)}`).toBeGreaterThanOrEqual(40);
    const p = await probe(page);
    log.reveal = { ...p, frames: p.frames.filter((_, i) => i < 10 || i % 10 === 0) };
    // the sound stage gated the reveal and finished with the window decoded
    expect(p.sound).toMatchObject({ state: 'done', gate: true });
    const at0 = p.frames[0].audio;
    expect(at0?.contextState).toBe('running');
    expect(at0?.warm?.complete).toBe(true);
    expect(at0?.warm?.total ?? 0).toBeGreaterThan(0);
    expect(at0?.warm?.done).toBe(at0?.warm?.total);
    expect(at0?.warm?.t).toBeCloseTo(69.9, 1);
    // nothing sounded under the overlay; the first cue after 69.9 s (the 69.92 s shot) starts at once:
    // within the output latency of play() its lead is slightly negative, never dropped; later ones are early
    expect(p.pre?.cuesScheduled).toBe(0);
    const first = firstCue(p);
    log.firstCue = first;
    expect(first).toBeDefined();
    expect(first?.cue.t).toBeCloseTo(69.92, 2);
    expect(first?.seenMs ?? 1e9).toBeLessThan(250);
    expect(first?.cue.leadMs ?? -1e9).toBeGreaterThan(minLead(at0));
    // the first second after the reveal: nothing late or dropped (unless the main thread stalled, when the
    // scheduler drops stale cues by design)
    const win = p.frames.filter((f) => f.dt <= 1000);
    let gap = win[0]?.dt ?? 0;
    for (let i = 1; i < win.length; i++) gap = Math.max(gap, win[i].dt - win[i - 1].dt);
    const last = (win[win.length - 1] ?? p.frames[0]).audio;
    log.revealWindow = { frames: win.length, maxGapMs: Math.round(gap) };
    expect(last?.voicesStarted ?? 0).toBeGreaterThan(0);
    expect(last?.warm?.holdTimeouts).toBe(0);
    for (const r of last?.recent ?? [])
      expect(r.leadMs, `cue ${r.kind}@${r.t}`).toBeGreaterThan(minLead(last));
    if (gap < STALL_MS) {
      expect(last?.cuesLate).toBe(0);
      expect(last?.cuesDropped).toBe(0);
      for (const r of last?.recent ?? [])
        if (r.t >= 70) expect(r.leadMs, `cue ${r.kind}@${r.t}`).toBeGreaterThan(0);
    }

    // ── timeline drag ──
    await page.waitForFunction(
      () => ((window.__r6test?.call('audio') as Audio | undefined)?.time ?? 0) > 70.5,
      undefined,
      { timeout: 20_000 },
    );
    const bar = page.getByTestId('scrubber');
    await page.mouse.move(800, 450);
    await page.mouse.move(800, 860);
    await expect(bar).toBeVisible();
    const box = await bar.boundingBox();
    if (!box) throw new Error('scrubber not laid out');
    const dur = await page.evaluate(
      () =>
        (
          window.__r6test?.call('playbackControl') as { round(): { duration: number } | null } | undefined
        )?.round()?.duration ?? 210,
    );
    const x = (t: number) => box.x + (box.width * t) / dur;
    const y = box.y + box.height / 2;
    await page.mouse.move(x(100), y);
    await page.mouse.down();
    const down = await audio(page);
    for (const t of [104, 108, 112, 116, 120, 124.3]) {
      await page.mouse.move(x(t), y, { steps: 3 });
      await page.waitForTimeout(60);
    }
    await page.waitForTimeout(500); // rest: the window at the final position decodes now
    const during = await audio(page);
    log.drag = { down, during };
    expect(during?.scrubDrag).toBe(true);
    expect(during?.masterGain).toBe(0);
    expect(during?.voicesActive).toBe(0);
    expect(during?.cuesScheduled).toBe(down?.cuesScheduled);
    const restT = during?.time ?? 0;
    expect(Math.abs(restT - 124.3)).toBeLessThan(0.5);
    expect(during?.warm?.complete).toBe(true);
    expect(Math.abs((during?.warm?.t ?? 0) - restT)).toBeLessThan(0.06);
    await startGaps(page);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    const after = await audio(page);
    const afterGap = await stopGaps(page);
    log.after = { ...after, maxGapMs: afterGap };
    expect(after?.scrubDrag).toBe(false);
    expect(after?.scrubbing).toBe(false);
    expect(after?.masterGain).toBeGreaterThan(0);
    expect(after?.playing).toBe(true);
    const n = (after?.cuesScheduled ?? 0) - (during?.cuesScheduled ?? 0);
    expect(n).toBeGreaterThan(0);
    const fresh = after?.recent.slice(-Math.min(n, after.recent.length)) ?? [];
    // nothing from before the release (no stale burst), nothing started late
    for (const r of fresh) {
      expect(r.t, `cue ${r.kind}@${r.t}`).toBeGreaterThanOrEqual(restT - 0.06);
      expect(r.leadMs, `cue ${r.kind}@${r.t}`).toBeGreaterThan(minLead(after));
    }
    expect(after?.warm?.holdTimeouts).toBe(0);
    if (afterGap < STALL_MS) {
      for (const r of fresh) expect(r.leadMs, `cue ${r.kind}@${r.t}`).toBeGreaterThan(0);
      expect(fresh.some((r) => r.kind === 'kill' && Math.abs(r.t - 125) < 0.01)).toBe(true);
      expect(after?.cuesLate).toBe(during?.cuesLate);
      expect(after?.cuesDropped).toBe(during?.cuesDropped);
    }
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(OUT, 'mock.json'), JSON.stringify(log, null, 2));
    await app.close();
  }
});

// ── real data ──

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_95_ROUND ?? '';

function dirBytes(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  const walk = (d: string) => {
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        files++;
        bytes += fs.statSync(p).size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

test('real round: first cue latency after the reveal, warm window, disk cache', async () => {
  // a loaded machine can take many minutes for the map: R6_95_WAIT_MS raises the wait for the reveal
  const waitMs = Number(process.env.R6_95_WAIT_MS ?? 600_000) || 600_000;
  test.setTimeout(waitMs + 300_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_95_ROUND');
  const cache = process.env.R6_95_CACHE;
  const label = process.env.R6_95_LABEL ?? 'run';
  fs.mkdirSync(OUT, { recursive: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-95-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: 2, autoExtract: true, ...(cache ? { cacheDir: cache } : {}) },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const decoded = cache ? path.join(cache, 'sound', 'decoded') : undefined;
  const before = decoded ? dirBytes(decoded) : undefined;
  const app = await launchApp({
    mock: false,
    seek: Number(process.env.R6_95_SEEK ?? 0) || undefined,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
    mainLog: path.join(OUT, `real-${label}-main.log`),
  });
  const { page } = app;
  const result: Record<string, unknown> = { label, decodedBefore: before };
  try {
    await installRevealProbe(page, 240);
    const wait = await awaitReveal(page, 240, waitMs, 10_000);
    Object.assign(result, { loading: wait.loading, trace: wait.trace });
    expect(wait.frames, `no reveal: ${JSON.stringify(wait.loading)}`).toBeGreaterThanOrEqual(240);
    await waitForFeature(page, 'audio');
    const p = await probe(page);
    const at0 = p.frames[0]?.audio;
    const last = p.frames[p.frames.length - 1]?.audio;
    const first = firstCue(p);
    const firstStarted = p.frames.find((f) => (f.audio?.voicesStarted ?? 0) > (p.pre?.voicesStarted ?? 0));
    Object.assign(result, {
      loadMs: p.elapsedMs,
      sound: p.sound,
      atReveal: at0 && {
        time: at0.time,
        contextState: at0.contextState,
        warm: at0.warm,
        buffers: at0.buffers,
      },
      firstCue: first,
      firstVoiceMs: firstStarted ? Math.round(firstStarted.dt) : undefined,
      after: last && {
        frames: p.frames.length,
        spanMs: Math.round(p.frames[p.frames.length - 1].dt),
        cuesScheduled: last.cuesScheduled - (p.pre?.cuesScheduled ?? 0),
        voicesStarted: last.voicesStarted - (p.pre?.voicesStarted ?? 0),
        cuesLate: last.cuesLate - (p.pre?.cuesLate ?? 0),
        cuesDropped: last.cuesDropped - (p.pre?.cuesDropped ?? 0),
        cuesUnavailable: last.cuesUnavailable - (p.pre?.cuesUnavailable ?? 0),
        leads: last.recent.slice(-12).map((r) => Math.round(r.leadMs)),
        warm: last.warm,
      },
    });
    await page.waitForTimeout(3000);
    result.decodedAfter = decoded ? dirBytes(decoded) : undefined;
  } finally {
    fs.writeFileSync(path.join(OUT, `real-${label}.json`), JSON.stringify(result, null, 2));
    await app.close();
    try {
      fs.rmSync(ud, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* a lingering renderer still holds the profile: %TEMP% cleans up */
    }
  }
});
