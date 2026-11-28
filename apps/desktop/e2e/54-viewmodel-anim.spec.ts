/**
 * Unit 54 real-data A/B sequences (R6_REAL=1): the first-person viewmodel posed from the game's FP clips
 * (per-weapon hip / aimed bases, fire kick, nav sway, idle, sprint, reload, draw, melee, throw) vs the
 * procedural viewmodel of unit 26, and the third-person reload clip on the arms, at the same seek-exact
 * times, 0.1 s apart.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_54_OUT=<dir>]
 *   [R6_54_SEQ=name:player:t0:t1[:view];…] [R6_54_COST=<t>] [R6_54_PAIRS=2] [R6_SHOTS_SIZE=1280x720]
 *   (view: fpv, follow3p, overhead, or free = a fixed camera seeded from the overhead view at t0)
 *   bun run --cwd apps/desktop e2e 54-viewmodel-anim.spec.ts
 *
 * Output (default %TEMP%\r6-e2e\54\shots): `<seq>/clips-t<time>.png` and `<seq>/procedural-t<time>.png`,
 * `log.txt` (FP layer weights, joints, weapon and reason per shot; the FP solve cost per frame). The
 * screenshots show the HUD (player names): they stay under %TEMP%, never in the repo. The app rebuilds
 * an older animation library to v4 (FP section) and tops up the characters' fpanim files; the spec
 * reloads until the clip path draws.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
// defaults: Outback R02 of the phase-4 reference match, recording player 0 (MPX): standing still,
// walking, sprint start and full sprint, ADS in, ADS fire, empty and tactical reloads, a knife hit, a
// weapon draw, a gadget throw; third-person reloads of player 0 and player 1
const SEQ =
  process.env.R6_54_SEQ ??
  [
    'idle:0:16.0:16.6:fpv',
    'walk:0:84.0:84.6:fpv',
    'sprint-start:0:35.2:35.8:fpv',
    'sprint:0:37.0:37.6:fpv',
    'ads-in:0:47.0:47.6:fpv',
    'fire:0:48.4:49.0:fpv',
    'reload-empty:0:51.4:53.2:fpv',
    'reload-tactical:0:54.5:55.8:fpv',
    'melee:0:29.8:30.4:fpv',
    'draw:0:46.3:46.9:fpv',
    'throw:0:126.2:127.0:fpv',
    'reload3p-p0:0:51.6:53.0:follow3p',
    'reload3p-p1:1:28.9:29.6:follow3p',
  ].join(';');

type Hook = (...a: unknown[]) => unknown;
interface FpHook {
  enabled: boolean;
  frames: number;
  procedural: number;
  joints: number;
  ms: number;
  solveMs: number;
  layers: Record<string, number>;
  reason?: string;
  weapon?: string;
  reload3p: number;
  reload3pMs: number;
}

test('unit 54: first-person clips A/B on real data', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_54_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '54', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'log.txt');
  fs.writeFileSync(logFile, '');
  const log = (m: string) => fs.appendFileSync(logFile, `${m}\n`);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-54-'));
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
    const [w, h] = (process.env.R6_SHOTS_SIZE ?? '1280x720').split('x').map(Number);
    await page.setViewportSize({ width: w, height: h }).catch(() => {});

    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000 },
    );
    await page.waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, {
      timeout: 900_000,
    });

    const control = (t: number, follow: number, view: string) =>
      page.evaluate(
        ([tt, ff, vv]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(ff as number);
          if (vv) c.setCameraMode(vv as never);
        },
        [t, follow, view] as const,
      );
    const stats = () =>
      page.evaluate(() => window.__r6test?.call('characters') as Record<string, unknown> | undefined);
    const fp = (on?: boolean) =>
      page.evaluate((o) => {
        const h = window.__r6test?.hooks['characters.animFp'] as Hook | undefined;
        if (!h) throw new Error('hook characters.animFp missing');
        return h(o ?? undefined);
      }, on) as Promise<FpHook>;

    // the app rebuilds the library (v4: FP section) and tops up the fpanim files: reload until clips draw
    const first = SEQ.split(';')[0].split(':');
    await control(Number(first[2]), Number(first[1]), first[4] ?? 'fpv');
    await fp(true);
    await page.waitForTimeout(1500);
    let s = await fp();
    const t0 = Date.now();
    while (!(s.frames > 0 && s.joints > 0) && Date.now() - t0 < 900_000) {
      log(`waiting for FP clips: ${JSON.stringify(s)}`);
      if (/library/.test(s.reason ?? ''))
        await page.evaluate(() => (window.__r6test?.hooks['characters.animReload'] as Hook | undefined)?.());
      await page.waitForTimeout(5000);
      await control(Number(first[2]) + 0.01, Number(first[1]), '');
      await page.waitForTimeout(1000);
      s = await fp();
    }
    log(`FP clips live after ${Date.now() - t0} ms: ${JSON.stringify(s)}; ${JSON.stringify(await stats())}`);
    expect(s.frames).toBeGreaterThan(0);
    expect(s.joints).toBeGreaterThan(0);

    let clipShots = 0;
    let clipFrames = 0;
    for (const spec of SEQ.split(';').filter(Boolean)) {
      const [name, player, a, b, view = 'fpv'] = spec.split(':');
      const dir = path.join(out, name);
      fs.mkdirSync(dir, { recursive: true });
      // 'free': seed the free camera from the overhead view at t0 (it holds across seeks), so a
      // third-person reload is seen from outside rather than from behind
      const free = view === 'free';
      if (free) {
        await control(Number(a), Number(player), 'overhead');
        await page.waitForTimeout(800);
        await control(Number(a), Number(player), 'free');
        await page.waitForTimeout(800);
      }
      for (let k = 0; ; k++) {
        const t = Math.round((Number(a) + 0.1 * k) * 100) / 100;
        if (t > Number(b) + 1e-6) break;
        for (const mode of ['clips', 'procedural'] as const) {
          await fp(mode === 'clips');
          await control(t, Number(player), free ? '' : view);
          await page.waitForTimeout(600);
          await fp();
          // one more frame after the counters reset, so the stats describe this time
          await page.waitForTimeout(150);
          await page.screenshot({ path: path.join(dir, `${mode}-t${t.toFixed(2)}.png`) });
          const r = await fp();
          // shots where the viewmodel is hidden in this mode (a gadget held after its throw) do not count
          if (mode === 'clips' && view === 'fpv' && r.frames + r.procedural > 0) {
            clipShots++;
            if (r.frames > 0) clipFrames++;
          }
          const layers = Object.entries(r.layers)
            .map(([k2, v]) => `${k2}=${v.toFixed(2)}`)
            .join(' ');
          log(
            `${name} ${mode} t=${t.toFixed(2)} frames=${r.frames} procedural=${r.procedural} joints=${r.joints} weapon=${r.weapon ?? '-'} reason=${r.reason ?? '-'} reload3p=${r.reload3p} layers[${mode === 'clips' && r.frames ? layers : ''}]`,
          );
        }
      }
    }
    log(`clip frames on ${clipFrames}/${clipShots} first-person clip shots with a viewmodel`);
    expect(clipFrames).toBeGreaterThan(clipShots * 0.8);

    // in-app cost of the FP solve + joint upload per frame, playing live in first person
    const pairs = Math.max(1, Number(process.env.R6_54_PAIRS ?? 2));
    for (let i = 0; i < 2 * pairs; i++) {
      const mode = i % 2 ? 'procedural' : 'clips';
      await fp(mode === 'clips');
      await page.evaluate(
        (tt) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.seek(tt);
          c.follow(0);
          c.setCameraMode('fpv' as never);
          c.play();
        },
        Number(process.env.R6_54_COST ?? 47),
      );
      await page.waitForTimeout(500);
      await fp();
      await page.evaluate(() => (window.__r6test?.hooks['engine.resetFps'] as Hook | undefined)?.());
      await page.waitForTimeout(6000);
      const r = await fp();
      const eng = await page.evaluate(() => {
        const e = window.__r6test?.call('engine') as { fpsAvg?: number; frameMs?: number } | undefined;
        return { fpsAvg: e?.fpsAvg, frameMsCpu: e?.frameMs };
      });
      log(
        `in-app FP (${mode}): ${r.frames} clip frames, ${r.procedural} procedural, ${r.ms.toFixed(1)} ms → ${(r.ms / Math.max(1, r.frames)).toFixed(4)} ms per frame (solve ${(r.solveMs / Math.max(1, r.frames)).toFixed(4)}, joint upload the rest); 3P reload ${r.reload3p} character frames, ${(r.reload3pMs / Math.max(1, r.reload3p)).toFixed(4)} ms each; engine ${JSON.stringify(eng)}`,
      );
    }
    await fp(true);
    log(`shots in ${out}`);
  } finally {
    await app.close();
  }
});
