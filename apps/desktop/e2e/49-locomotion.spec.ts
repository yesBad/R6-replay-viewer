/**
 * Unit 49 real-data A/B sequences (R6_REAL=1): the game's locomotion / death clips vs the procedural rig
 * at the same seek-exact times, ~0.1 s apart, following a running, a crouch-walking and a dying player.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_49_OUT=<dir>]
 *   [R6_49_SEQ=name:player:t0:t1[:view];…] [R6_SHOTS_SIZE=1280x720]
 *   bun run --cwd apps/desktop e2e 49-locomotion.spec.ts
 *
 * Output (default %TEMP%\r6-e2e\49\shots): `<seq>/clips-t<time>.png` and `<seq>/procedural-t<time>.png`,
 * `log.txt` (characters stats per shot, the clip layer's in-app cost per character). Screenshots show the
 * HUD (player names): they stay under %TEMP%, never in the repo. The animation library is rebuilt by the
 * app when the cache holds an older version; the spec reloads it until the clip layer is live.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
// defaults: Outback R02 of the phase-4 reference match (run, crouch walk, standing death)
const SEQ = process.env.R6_49_SEQ ?? 'run:0:10.9:11.6;crouch:4:11.7:12.4;death:5:120.6:121.8';

type Hook = (...a: unknown[]) => unknown;

test('unit 49: clip locomotion A/B on real data', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_49_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '49', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'log.txt');
  fs.writeFileSync(logFile, '');
  const log = (m: string) => fs.appendFileSync(logFile, `${m}\n`);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-49-'));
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

  const control = (t: number, follow: number, view: string) =>
    page.evaluate(
      ([tt, ff, vv]) => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.pause();
        c.seek(tt as number);
        c.follow(ff as number);
        c.setCameraMode(vv as never);
      },
      [t, follow, view] as const,
    );
  const stats = () =>
    page.evaluate(() => window.__r6test?.call('characters') as Record<string, unknown> | undefined);
  const setLoco = (on: boolean) =>
    page.evaluate((o) => {
      const h = window.__r6test?.hooks['characters.animLoco'] as Hook | undefined;
      if (!h) throw new Error('hook characters.animLoco missing');
      return h(o);
    }, on) as Promise<{ calls: number; ms: number }>;

  // the library (v2, with locomotion) is rebuilt by the app from an older cache: reload until it plays
  const first = SEQ.split(';')[0].split(':');
  await control(Number(first[2]), Number(first[1]), first[4] ?? 'follow3p');
  let live = false;
  const t0 = Date.now();
  while (!live && Date.now() - t0 < 600_000) {
    await page.evaluate(() => (window.__r6test?.hooks['characters.animReload'] as Hook | undefined)?.());
    await page.waitForTimeout(1500);
    const s = await stats();
    live = Number(s?.animLoco ?? 0) > 0;
    if (!live) await page.waitForTimeout(5000);
  }
  log(`clip locomotion live: ${live} after ${Date.now() - t0} ms; ${JSON.stringify(await stats())}`);
  expect(live).toBe(true);

  for (const spec of SEQ.split(';').filter(Boolean)) {
    const [name, player, a, b, view = 'follow3p'] = spec.split(':');
    const dir = path.join(out, name);
    fs.mkdirSync(dir, { recursive: true });
    for (let k = 0; ; k++) {
      const t = Math.round((Number(a) + 0.1 * k) * 100) / 100;
      if (t > Number(b) + 1e-6) break;
      for (const mode of ['clips', 'procedural'] as const) {
        await setLoco(mode === 'clips');
        await control(t, Number(player), view);
        await page.waitForTimeout(600);
        const file = path.join(dir, `${mode}-t${t.toFixed(2)}.png`);
        await page.screenshot({ path: file });
        const s = await stats();
        log(`${name} ${mode} t=${t.toFixed(2)} animLoco=${s?.animLoco} poses=${JSON.stringify(s?.poses)}`);
      }
    }
  }
  await setLoco(true);

  // in-app cost of the clip layer: play live for a few seconds with every character drawn
  await page.evaluate(() => {
    const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
    c.seek(12);
    c.setCameraMode('overhead' as never);
    c.play();
  });
  await setLoco(true);
  await page.waitForTimeout(6000);
  const cost = await setLoco(true);
  const s = await stats();
  log(
    `in-app clip layer: ${cost.calls} calls, ${cost.ms.toFixed(1)} ms → ${(cost.ms / Math.max(1, cost.calls)).toFixed(4)} ms per character, ${((10 * cost.ms) / Math.max(1, cost.calls)).toFixed(3)} ms per 10 characters; tiers ${JSON.stringify(s?.tiers)} animLoco ${s?.animLoco}`,
  );
  log(`shots in ${out}`);
  await app.close();
});
