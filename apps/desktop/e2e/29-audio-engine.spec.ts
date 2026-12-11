/**
 * Unit 29 (audio engine) e2e: on the mock round, playing from 64 s in FPV, the WebAudio engine schedules
 * cues in sync with the playback clock (lookahead window), starts voices within the caps with buffers
 * loaded, drops everything on a seek back (no stale burst), and stops all voices on pause. Mock media
 * decode in Chromium. Evidence: e2e/artifacts/29-audio-engine/*.png and %TEMP%/r6-e2e/29/stats.json.
 *
 * Unit 148 (real round, R6_REAL=1 + R6_SHOTS_ROUND [+ R6_SHOTS_CACHE, an asset cache copy]): playing over the
 * round's first revive (else its first weapon switch) schedules `weaponSwitch` and `revive` cues
 * (`scheduledByKind`). Evidence: %TEMP%/r6-e2e/29/real-148.json.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { parseRound } from '@r6/rec-parser';
import {
  type AudioGraphStats,
  audioGraphStats,
  decodeAudioInRenderer,
  expectNoConsoleErrors,
  fetchInRenderer,
  launchApp,
  press,
  shot,
  waitForFeature,
} from './helpers';

interface RecentCue {
  t: number;
  at: number;
  kind: string;
  leadMs: number;
}

interface EngineAudioStats extends AudioGraphStats {
  time: number;
  playing: boolean;
  scrubbing: boolean;
  lookaheadMs: number;
  driftMs: number;
  seeks: number;
  voicesPeak: number;
  voicesReleasing: number;
  cuesDropped: number;
  caps: { global: number };
  buffers: { loaded: number; bytes: number; budgetBytes: number; failed: number };
  recent: RecentCue[];
  scheduledByKind?: Record<string, number>;
}

const OUT = path.join(tmpdir(), 'r6-e2e', '29');

/** The shared `audioGraphStats` helper; the engine returns a superset (EngineAudioStats). */
async function stats(page: Page): Promise<EngineAudioStats> {
  const s = await audioGraphStats(page);
  if (!s) throw new Error('audio stats hook missing');
  return s as EngineAudioStats;
}

async function playbackTime(page: Page): Promise<number> {
  return (await stats(page)).time;
}

test('audio engine schedules in sync, caps voices, handles seek and pause', async () => {
  test.setTimeout(150_000);
  mkdirSync(OUT, { recursive: true });
  const log: Record<string, unknown> = {};
  const app = await launchApp({ mock: true, screen: 'player', round: 'mock:1', seek: 64, view: 'fpv' });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'audio');

    // mock media decode in Chromium (synthetic tones + the auto-fire PLUG)
    for (const id of [900001, 900004, 900012, 900100]) {
      const dec = await decodeAudioInRenderer(page, await fetchInRenderer(page, `r6snd://media/${id}.wav`));
      expect(dec.duration, `media ${id}`).toBeGreaterThan(0.01);
      expect(dec.rms, `media ${id}`).toBeGreaterThan(0.001);
      expect(dec.nan).toBe(false);
    }

    // first cues of the round after 64 s are the shots at 69.6 s → ~5–6 s of playback
    await page.waitForFunction(
      () => {
        const s = window.__r6test?.call('audio') as
          | { cuesScheduled: number; voicesStarted: number }
          | undefined;
        return !!s && s.cuesScheduled > 0 && s.voicesStarted > 0;
      },
      undefined,
      { timeout: 30_000 },
    );
    const playing = await stats(page);
    log.playing = playing;
    expect(playing.contextState).toBe('running');
    expect(playing.playing).toBe(true);
    expect(playing.cuesScheduled).toBeGreaterThan(0);
    expect(playing.voicesStarted).toBeGreaterThan(0);
    expect(playing.buffersLoaded).toBeGreaterThan(0);
    expect(playing.lastCueT).toBeDefined();
    const look = playing.lookaheadMs / 1000;
    // lastCueT is at (or just ahead of) the playhead: scheduled within the lookahead window
    expect(playing.lastCueT ?? 0).toBeGreaterThanOrEqual(64);
    expect(Math.abs((playing.lastCueT ?? 0) - playing.time)).toBeLessThan(1);
    for (const r of playing.recent) {
      expect(r.t - r.at, `cue ${r.kind}@${r.t}`).toBeLessThanOrEqual(look + 0.02);
      expect(r.at - r.t, `cue ${r.kind}@${r.t}`).toBeLessThanOrEqual(0.06);
    }
    expect(playing.voicesActive).toBeLessThanOrEqual(playing.caps.global);
    expect(playing.voicesPeak).toBeLessThanOrEqual(playing.caps.global);
    expect(playing.masterGain).toBeGreaterThan(0);
    await shot(page, '29-audio-engine', 'playing');

    // seek back 5 s while voices are sounding: every voice is released, no stale burst
    await page.waitForFunction(
      () => ((window.__r6test?.call('audio') as { voicesActive: number } | undefined)?.voicesActive ?? 0) > 0,
      undefined,
      { timeout: 15_000 },
    );
    const pre = await stats(page);
    await press(page, 'ArrowLeft');
    const post = await stats(page);
    log.preSeek = pre;
    log.postSeek = post;
    expect(post.seeks).toBe(pre.seeks + 1);
    // every voice sounding before the seek is released; under load the scheduler may already have
    // started voices at the new playhead before this read, so those are not counted
    expect(post.voicesActive - (post.voicesStarted - pre.voicesStarted)).toBeLessThan(pre.voicesActive);
    await page.waitForTimeout(400);
    const settled = await stats(page);
    log.settled = settled;
    const seekTarget = settled.time - 0.4 * 1.5; // generous lower bound for the playhead after the seek
    expect(settled.time).toBeLessThan(pre.time - 3);
    const fresh = settled.recent.slice(
      Math.max(0, settled.recent.length - (settled.cuesScheduled - pre.cuesScheduled)),
    );
    for (const r of fresh)
      expect(r.t, 'no cue from before the seek target').toBeGreaterThanOrEqual(seekTarget - 0.06);
    expect(settled.cuesScheduled - pre.cuesScheduled).toBeLessThanOrEqual(8);
    expect(settled.voicesActive).toBeLessThanOrEqual(8);

    // play on to the shots again, then pause: voices stop and nothing more is scheduled
    await page.waitForFunction(
      () => ((window.__r6test?.call('audio') as { voicesActive: number } | undefined)?.voicesActive ?? 0) > 0,
      undefined,
      { timeout: 20_000 },
    );
    const beforePause = await stats(page);
    await press(page, 'Space');
    await page.waitForTimeout(150);
    const paused = await stats(page);
    log.beforePause = beforePause;
    log.paused = paused;
    expect(beforePause.voicesActive).toBeGreaterThan(0);
    expect(paused.voicesActive).toBe(0);
    expect(paused.playing).toBe(false);
    const t0 = await playbackTime(page);
    await page.waitForTimeout(1000);
    const later = await stats(page);
    log.pausedLater = later;
    expect(later.cuesScheduled).toBe(paused.cuesScheduled);
    expect(later.voicesActive).toBe(0);
    expect(later.time).toBeCloseTo(t0, 1);
    await shot(page, '29-audio-engine', 'paused');

    expectNoConsoleErrors(app);
  } finally {
    writeFileSync(path.join(OUT, 'stats.json'), JSON.stringify(log, null, 2));
    await app.close();
  }
});

test('unit 148: a real round plays its weapon switch and revive cues (R6_REAL)', async () => {
  const ROUND = process.env.R6_SHOTS_ROUND ?? '';
  const CACHE = process.env.R6_SHOTS_CACHE;
  test.skip(process.env.R6_REAL !== '1' || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND (and R6_SHOTS_CACHE)');
  test.setTimeout(1_200_000);
  mkdirSync(OUT, { recursive: true });
  const round = await parseRound(ROUND);
  const death = new Map<number, number>();
  for (const e of round.events)
    if ((e.kind === 'kill' || e.kind === 'death') && !death.has(e.victim)) death.set(e.victim, e.t);
  type Switch = Extract<(typeof round.events)[number], { kind: 'weaponSwitch' }>;
  const switches = round.events.filter(
    (e): e is Switch =>
      e.kind === 'weaponSwitch' &&
      !(e as { initial?: boolean }).initial &&
      e.t > (round.phases.actionStart ?? 0) &&
      e.t < (death.get(e.player) ?? Number.POSITIVE_INFINITY),
  );
  const revive = round.events.find((e) => e.kind === 'revive');
  expect(switches.length, 'the round has weapon switches').toBeGreaterThan(0);
  // the window: the listener follows the reviver (else the first switching player) in first person, from
  // 2 s before the revive (else that player's first switch) to that player's next switch: a free camera
  // can sit beyond the 20 m foley range and cull them
  const followP = revive ? (revive.by ?? revive.player) : switches[0].player;
  const own = switches.filter((e) => e.player === followP);
  const start = (revive?.t ?? (own[0] ?? switches[0]).t) - 2;
  const sw = own.find((e) => e.t >= start + 0.5) ?? own[0] ?? switches[0];
  const from = Math.min(start, sw.t - 2);
  const until = Math.max(revive?.t ?? 0, sw.t) + 1;
  const log: Record<string, unknown> = {
    from,
    until,
    switchAt: sw.t,
    reviveAt: revive?.t,
    ownSwitch: sw.player === followP,
  };
  const ud = mkdtempSync(path.join(tmpdir(), 'r6-29-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: 2, autoExtract: true, ...(CACHE ? { cacheDir: CACHE } : {}) },
  };
  writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    seek: Math.max(0, from),
    view: 'fpv',
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
    mainLog: path.join(OUT, 'real-148-main.log'),
  });
  const { page } = app;
  try {
    await waitForFeature(page, 'audio');
    await page.evaluate(
      ([t, p]) => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.pause();
        c.follow(p);
        c.setCameraMode('fpv');
        c.seek(t);
        c.play();
      },
      [Math.max(0, from), sw.player] as const,
    );
    log.startedAt = (await stats(page)).time;
    await page.waitForFunction(
      (end) => ((window.__r6test?.call('audio') as { time: number } | undefined)?.time ?? 0) > end,
      until,
      { timeout: 900_000, polling: 250 },
    );
    const s = await stats(page);
    log.scheduledByKind = s.scheduledByKind;
    const n = s as unknown as Record<string, number | undefined>;
    log.counters = {
      total: n.cuesTotal,
      dropped: n.cuesDropped,
      skipped: n.cuesSkipped,
      culled: n.cuesCulled,
      missing: n.cuesMissing,
      unavailable: n.cuesUnavailable,
    };
    log.recent = s.recent;
    expect(s.scheduledByKind?.weaponSwitch ?? 0, 'weapon switch cues').toBeGreaterThan(0);
    if (revive) expect(s.scheduledByKind?.revive ?? 0, 'revive cues').toBeGreaterThan(0);
  } finally {
    writeFileSync(path.join(OUT, 'real-148.json'), JSON.stringify(log, null, 2));
    await app.close();
    try {
      rmSync(ud, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* a lingering renderer still holds the profile: %TEMP% cleans up */
    }
  }
});
