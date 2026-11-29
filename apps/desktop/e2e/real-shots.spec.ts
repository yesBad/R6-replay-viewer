/**
 * Real-data screenshots (coordinator tool, R6_REAL=1). Opens one real round and saves screenshots of the
 * loading phase and of chosen views at chosen times, so visual work can be checked against the game data.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> [R6_SHOTS_CACHE=<asset cache dir>] [R6_SHOTS_OUT=<dir>]
 *   [R6_SHOTS_TIMES=60,120] [R6_SHOTS_VIEWS=fpv,follow3p,overhead,free] [R6_SHOTS_FOLLOW=<player index>]
 *   [R6_SHOTS_TIER=0..4] [R6_SHOTS_SIZE=1600x900] [R6_SHOTS_AT=name@x,y,z@t1,t2;…]
 *   bun run --cwd apps/desktop e2e real-shots.spec.ts
 *
 * R6_SHOTS_CACHE points the asset cache (forge index, map scenes, characters, sound) at an existing folder
 * so a cached map loads in seconds; it is written to like any asset cache (stale entries are rebuilt).
 * Default: a fresh temp cache (cold build). Output: R6_SHOTS_OUT or %TEMP%\r6-e2e\real-shots\<round>\:
 * `load-NN.png` every 1.5 s until the map is ready, `t<time>-<view>.png`, `at-<name>-t<time>.png` (paused,
 * free camera aimed at the point from its clearest side; the destruction state is logged), and `console.txt`.
 * `window.__r6shots` is not used; the spec only drives the e2e hooks (`playbackControl`).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

test('real-data screenshots', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out =
    process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', 'real-shots', path.basename(ROUND, '.rec'));
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');

  // settings are written before launch through a pre-created userData folder
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-shots-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: Number(process.env.R6_SHOTS_TIER ?? 2),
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
  page.on('console', (m) => log(`[${m.type()}] ${m.text()}`));
  const [w, h] = (process.env.R6_SHOTS_SIZE ?? '1600x900').split('x').map(Number);
  await page.setViewportSize({ width: w, height: h }).catch(() => {});

  const t0 = Date.now();
  let ready = false;
  const seenPrograms = new Set<string>();
  for (let i = 0; i < 400 && !ready; i++) {
    // 'map' is also ready for the empty pre-round scene: require the round to be loaded first
    ready = await page
      .evaluate(
        () =>
          !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
          (window.__r6test?.isReady('playback') ?? false) &&
          (window.__r6test?.isReady('map') ?? false),
      )
      .catch(() => false);
    // a screenshot waits for a frame: its duration shows main-thread / GPU stalls during the load
    const s0 = Date.now();
    await page.screenshot({
      path: path.join(out, `load-${String(i).padStart(2, '0')}.png`),
      timeout: 180_000,
    });
    // programs built since the last shot (a stall that grows them is synchronous compiles)
    const progs = await page
      .evaluate(
        () => (window.__r6test?.call('engine.programs') ?? []) as { name: string; cacheKey: string }[],
      )
      .catch(() => [] as { name: string; cacheKey: string }[]);
    const fresh = progs.filter((p) => !seenPrograms.has(p.cacheKey));
    for (const p of fresh) seenPrograms.add(p.cacheKey);
    const kinds = [...new Set(fresh.map((p) => `${p.name}:${p.cacheKey.split(',').slice(-1)[0]}`))].slice(
      0,
      6,
    );
    log(
      `load-${String(i).padStart(2, '0')} at ${s0 - t0} ms, frame wait ${Date.now() - s0} ms, programs ${progs.length} (+${fresh.length}${kinds.length ? ` ${kinds.join(' ')}` : ''})`,
    );
    if (!ready) await page.waitForTimeout(1500);
  }
  log(`map ready: ${ready} after ${Date.now() - t0} ms`);
  expect(ready).toBe(true);
  // characters build on first use (cold cache: tens of seconds); without them the shots show mannequins
  const chars = await page
    .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
    .then(
      () => true,
      () => false,
    );
  log(`characters ready: ${chars} after ${Date.now() - t0} ms`);
  await page.waitForTimeout(3000);
  // shader programs: their number drives the "Compiling shaders" part of the load
  const programs = (await page.evaluate(() => window.__r6test?.call('engine.programs'))) as
    | { name: string; cacheKey: string; usedTimes: number }[]
    | undefined;
  const phases = await page.evaluate(() => {
    const m = window.__r6test?.call('engine.map') as { phases?: Record<string, number> } | null | undefined;
    const l = window.__r6test?.call('engine.lighting') as { lighting?: { timings?: unknown } } | undefined;
    return { map: m?.phases, lighting: l?.lighting?.timings };
  });
  log(`load phases: ${JSON.stringify(phases)}`);
  if (programs) {
    const byName = new Map<string, number>();
    for (const p of programs) byName.set(p.name, (byName.get(p.name) ?? 0) + 1);
    log(`programs: ${programs.length} ${JSON.stringify(Object.fromEntries(byName))}`);
    fs.writeFileSync(path.join(out, 'programs.json'), JSON.stringify(programs, null, 1));
  }

  const follow = process.env.R6_SHOTS_FOLLOW;
  const views = (process.env.R6_SHOTS_VIEWS ?? 'fpv,follow3p,overhead').split(',');
  const times = (process.env.R6_SHOTS_TIMES ?? '60,120').split(',').map(Number);
  for (const t of times) {
    for (const v of views) {
      await page.evaluate(
        ([tt, vv, ff]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          // paused: the shot shows exactly time t (seek-exact), not t + the settle wait
          c.pause();
          c.seek(tt as number);
          if (ff !== undefined && ff !== '') c.follow(Number(ff));
          c.setCameraMode(vv as never);
        },
        [t, v, follow ?? ''] as const,
      );
      await page.waitForTimeout(2500);
      await page.screenshot({ path: path.join(out, `t${t}-${v}.png`) });
    }
  }
  // R6_SHOTS_AT="name@x,y,z@t1,t2,…[@nx,ny,nz];…": free camera on a world point (e.g. a destruction event) at each
  // time; the eye is put 3.2 m away, 0.4 m up, in the horizontal direction with the longest clear ray
  for (const spec of (process.env.R6_SHOTS_AT ?? '').split(';').filter(Boolean)) {
    const [name, xyz, ts, nrm] = spec.split('@');
    const target = xyz.split(',').map(Number) as [number, number, number];
    // optional surface normal (e.g. DestructionEvent.normal): look at the hit side from 2.6 m
    const n = nrm ? (nrm.split(',').map(Number) as [number, number, number]) : null;
    const eye = n
      ? [
          target[0] + n[0] * 2.6,
          target[1] + n[1] * 2.6,
          target[2] + n[2] * 2.6 + (Math.abs(n[2]) < 0.7 ? 0.25 : 0),
        ]
      : await page.evaluate(async (tg) => {
          const ray = window.__r6test?.hooks['engine.raycast'] as (
            o: number[],
            d: number[],
            far: number,
          ) => unknown;
          let best: { e: number[]; free: number } | null = null;
          for (let k = 0; k < 16; k++) {
            const a = (k / 16) * Math.PI * 2;
            const d = [Math.cos(a), Math.sin(a), 0.12];
            const n = Math.hypot(d[0], d[1], d[2]);
            const u = [d[0] / n, d[1] / n, d[2] / n];
            // start just off the surface so the hit object itself does not block
            const o = [tg[0] + u[0] * 0.25, tg[1] + u[1] * 0.25, tg[2] + u[2] * 0.25];
            const h = (await ray(o, u, 3.2)) as { distance: number } | null;
            const free = h ? h.distance : 3.2;
            if (!best || free > best.free)
              best = {
                e: [o[0] + u[0] * free * 0.9, o[1] + u[1] * free * 0.9, o[2] + u[2] * free * 0.9],
                free,
              };
          }
          return best?.e ?? [tg[0] + 3, tg[1], tg[2] + 0.4];
        }, target);
    for (const t of ts.split(',').map(Number)) {
      await page.evaluate(
        async ([tt, e, tg]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.setCameraMode('free' as never);
          const set = window.__r6test?.hooks['engine.setCamera'] as (p: unknown) => unknown;
          await set({ eye: e, target: tg, fovDeg: 70 });
        },
        [t, eye, target] as const,
      );
      await page.waitForTimeout(2500);
      await page.screenshot({ path: path.join(out, `at-${name}-t${t}.png`) });
      const summary = await page.evaluate((tg) => {
        type Sub = {
          center: number[];
          uid?: string;
          entityId?: string;
          kind: string;
          state: string;
          holes: number;
        };
        type S = { source?: string; counts?: unknown; events?: unknown; pieces?: unknown; list?: Sub[] };
        const s = window.__r6test?.call('destruction') as S | undefined;
        if (!s) return null;
        // the subjects within 2.5 m of the point, as the destruction system sees them now
        const near = (s.list ?? [])
          .filter((x) => Math.hypot(x.center[0] - tg[0], x.center[1] - tg[1], x.center[2] - tg[2]) < 2.5)
          .map((x) => `${x.uid ?? x.entityId}:${x.kind}:${x.state}:${x.holes}`);
        return { source: s.source, counts: s.counts, events: s.events, pieces: s.pieces, near };
      }, target);
      log(
        `at ${name} t=${t} eye=${eye.map((v) => v.toFixed(2)).join(',')} destruction=${JSON.stringify(summary)}`,
      );
    }
    await page.evaluate(() => {
      const set = window.__r6test?.hooks['engine.setCamera'] as ((p: unknown) => unknown) | undefined;
      return set?.(null);
    });
  }
  log(`shots in ${out}`);
  await app.close();
});
