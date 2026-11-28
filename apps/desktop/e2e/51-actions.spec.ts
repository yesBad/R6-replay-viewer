/**
 * Unit 51 real-data A/B sequences (R6_REAL=1): the game's death / DBNO / revive clips vs unit 49 (death
 * clip by direction only, procedural DBNO) at the same seek-exact times, 0.1 s apart.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_51_OUT=<dir>]
 *   [R6_51_SEQ=name:player:t0:t1[:view];…] [R6_51_COST=<t>] [R6_51_PAIRS=2] [R6_SHOTS_SIZE=1280x720]
 *   (view: follow3p, fpv, overhead, or free = a fixed camera seeded behind the player at t0)
 *   bun run --cwd apps/desktop e2e 51-actions.spec.ts
 *
 * Output (default %TEMP%\r6-e2e\51\shots): `<seq>/actions-t<time>.png` and `<seq>/unit49-t<time>.png`,
 * `log.txt` (characters stats per shot, the death clips chosen with the kill inputs, the animation
 * layer's in-app cost). Screenshots show the HUD (player names): they stay under %TEMP%, never in the
 * repo. The app rebuilds an older animation library (v2) to v3; the spec reloads until v3 is live.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
// defaults: Outback R02 of the phase-4 reference match (crouched death from the front, crouched
// headshot, moving death, a reload, a throw, a first-person melee hit, a standing turn)
const SEQ =
  process.env.R6_51_SEQ ??
  'front:6:53.1:54.6;headshot:7:137.8:139.3;moving:5:120.6:121.9;reload:1:28.9:29.6;throw:0:126.4:127.0;melee:0:29.9:30.4:fpv;turn:3:12.9:13.6';

type Hook = (...a: unknown[]) => unknown;
interface ActionsHook {
  enabled: boolean;
  version: number;
  deaths: number;
  choices: Record<string, unknown>[];
}

test('unit 51: death / DBNO / revive clips A/B on real data', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_51_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '51', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'log.txt');
  fs.writeFileSync(logFile, '');
  const log = (m: string) => fs.appendFileSync(logFile, `${m}\n`);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-51-'));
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

  // view '' keeps the camera (a free camera stays where it was seeded across seeks)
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
  const actions = (on?: boolean) =>
    page.evaluate((o) => {
      const h = window.__r6test?.hooks['characters.animActions'] as Hook | undefined;
      if (!h) throw new Error('hook characters.animActions missing');
      return h(o ?? undefined);
    }, on) as Promise<ActionsHook>;
  const locoCost = () =>
    page.evaluate(() => {
      const h = window.__r6test?.hooks['characters.animLoco'] as Hook | undefined;
      if (!h) throw new Error('hook characters.animLoco missing');
      return h();
    }) as Promise<{ calls: number; ms: number }>;

  // the library is rebuilt by the app from an older cache (v2 → v3): reload until the death table is live
  const first = SEQ.split(';')[0].split(':');
  await control(Number(first[2]), Number(first[1]), first[4] ?? 'follow3p');
  let lib = await actions();
  const t0 = Date.now();
  while (!(lib.version >= 3 && lib.deaths > 0) && Date.now() - t0 < 900_000) {
    await page.evaluate(() => (window.__r6test?.hooks['characters.animReload'] as Hook | undefined)?.());
    await page.waitForTimeout(1500);
    lib = await actions();
    if (!(lib.version >= 3 && lib.deaths > 0)) await page.waitForTimeout(5000);
  }
  log(
    `library v${lib.version} with ${lib.deaths} death clips after ${Date.now() - t0} ms; ${JSON.stringify(await stats())}`,
  );
  expect(lib.version).toBeGreaterThanOrEqual(3);
  expect(lib.deaths).toBeGreaterThan(0);
  // the first clip frame after the reload: wait until the clip layer draws
  for (let i = 0; i < 30 && !Number((await stats())?.animLoco ?? 0); i++) await page.waitForTimeout(1000);

  for (const spec of SEQ.split(';').filter(Boolean)) {
    const [name, player, a, b, view = 'follow3p'] = spec.split(':');
    const dir = path.join(out, name);
    fs.mkdirSync(dir, { recursive: true });
    // 'free': seed the free camera 4 m behind and 2 m above the player at t0 (it holds across seeks), so a
    // falling body is seen from outside rather than from the follow camera inside it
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
      for (const mode of ['actions', 'unit49'] as const) {
        await actions(mode === 'actions');
        await control(t, Number(player), free ? '' : view);
        await page.waitForTimeout(600);
        await page.screenshot({ path: path.join(dir, `${mode}-t${t.toFixed(2)}.png`) });
        const s = await stats();
        log(
          `${name} ${mode} t=${t.toFixed(2)} animLoco=${s?.animLoco} animActions=${JSON.stringify(s?.animActions)} poses=${JSON.stringify(s?.poses)}`,
        );
      }
    }
  }
  const chosen = await actions(true);
  for (const c of chosen.choices) log(`death choice ${JSON.stringify(c)}`);

  // in-app cost of the animation layer (locomotion + actions): play live with every character drawn
  const pairs = Math.max(1, Number(process.env.R6_51_PAIRS ?? 2));
  const modes = Array.from({ length: 2 * pairs }, (_, i) => (i % 2 ? 'unit49' : 'actions'));
  for (const mode of modes) {
    await actions(mode === 'actions');
    await page.evaluate(
      (tt) => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.seek(tt);
        c.setCameraMode('overhead' as never);
        c.play();
      },
      Number(process.env.R6_51_COST ?? 118),
    );
    await locoCost();
    await page.waitForTimeout(6000);
    const cost = await locoCost();
    const s = await stats();
    log(
      `in-app animation (${mode}): ${cost.calls} calls, ${cost.ms.toFixed(1)} ms → ${(cost.ms / Math.max(1, cost.calls)).toFixed(4)} ms per character, ${((10 * cost.ms) / Math.max(1, cost.calls)).toFixed(3)} ms per 10 characters; animActions ${JSON.stringify(s?.animActions)}`,
    );
  }
  await actions(true);
  log(`shots in ${out}`);
  await app.close();
});
