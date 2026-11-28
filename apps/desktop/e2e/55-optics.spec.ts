/**
 * Unit 55 (optics), real data only (R6_REAL=1): opens a real round with its asset cache, waits for the weapon
 * attachments, then for each followed player finds a hip-fire and an aim-down-sights moment and screenshots
 * first person with the real attachments ON and OFF (`optics.enabled` A/B: off = the operator export with the
 * procedural rail optic, the pre-unit look), plus a third-person close-up of the weapon. Logs the optics stats
 * (draws / triangles per weapon, fallbacks, sight lines).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\55\assets [R6_OPTICS_PLAYERS=5,0,4]
 *   [R6_SHOTS_OUT=%TEMP%\r6-e2e\55\shots] bun run --cwd apps/desktop e2e 55-optics.spec.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

type Q = [number, number, number, number];
type V = [number, number, number];
function qrot(q: Q, v: V): V {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

test('optics: real attachments, first and third person (real data)', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '55', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-optics-'));
  const settings = {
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
  page.on('console', (m) => {
    if (m.type() === 'warning' || m.type() === 'error') log(`[${m.type()}] ${m.text()}`);
  });
  await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
  const t0 = Date.now();
  await page.waitForFunction(
    () =>
      !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
      (window.__r6test?.isReady('playback') ?? false) &&
      (window.__r6test?.isReady('map') ?? false) &&
      (window.__r6test?.isReady('characters') ?? false),
    undefined,
    { timeout: 900_000, polling: 1000 },
  );
  log(`map + characters ready after ${Date.now() - t0} ms`);
  // attachments build on first use (one job, ~1 min for a round), then load
  await page.waitForFunction(
    () => (window.__r6test?.call('optics') as { state?: string } | undefined)?.state === 'ready',
    undefined,
    { timeout: 900_000, polling: 1000 },
  );
  const stats = await page.evaluate(() => window.__r6test?.call('optics'));
  log(`optics ready after ${Date.now() - t0} ms: ${JSON.stringify(stats)}`);
  fs.writeFileSync(path.join(out, 'optics.json'), JSON.stringify(stats, null, 1));
  const st = stats as { composed: number; loadouts: number };
  expect(st.composed).toBeGreaterThan(0);

  const players = (process.env.R6_OPTICS_PLAYERS ?? '5,6,0,1,4,8').split(',').map(Number);
  for (const p of players) {
    // hip and ADS moments of this player (alive, on foot, not on a device; ADS held ±0.5 s)
    const pick = await page.evaluate((pi) => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => { header: { duration?: number }; players: { operator: { name?: string } }[] } | null;
        sceneAt: (t: number) => {
          players: { alive: boolean; present: boolean; viewing?: string; zoom: number; speed: number }[];
        } | null;
      };
      const r = c.round();
      const dur = r?.header.duration ?? 180;
      const ok = (t: number) => {
        const s = c.sceneAt(t)?.players[pi];
        return s?.alive && s.present && !s.viewing ? s : null;
      };
      let ads: number | null = null;
      let hip: number | null = null;
      for (let t = 8; t < dur - 2 && ads === null; t += 0.5) {
        const a = ok(t);
        const b = ok(t - 0.5);
        const d = ok(t + 0.5);
        if (a && b && d && a.zoom < 0.98 && b.zoom < 0.98 && d.zoom < 0.98) ads = t + 0.25;
      }
      for (let t = (ads ?? 30) - 1.5; t > 5 && hip === null; t -= 0.5) {
        const a = ok(t);
        if (a && a.zoom >= 0.99 && a.speed < 1.5) hip = t;
      }
      return { ads, hip, op: r?.players[pi]?.operator.name ?? `p${pi}` };
    }, p);
    log(`player ${p} ${pick.op}: hip ${pick.hip} ads ${pick.ads}`);
    const shots: [string, number | null][] = [
      ['hip', pick.hip],
      ['ads', pick.ads],
    ];
    for (const [name, t] of shots) {
      if (t === null) continue;
      for (const on of [true, false]) {
        await page.evaluate(
          ([tt, pp, enabled]) => {
            (window.__r6test?.hooks['optics.enabled'] as ((on: boolean) => unknown) | undefined)?.(
              enabled as boolean,
            );
            const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
            c.pause();
            c.seek(tt as number);
            c.follow(pp as number);
            c.setCameraMode('fpv' as never);
          },
          [t, p, on] as const,
        );
        await page.waitForTimeout(2500);
        const file = `p${p}-${pick.op}-${name}-${on ? 'after' : 'before'}.png`.replace(/[^\w.-]/g, '_');
        await page.screenshot({ path: path.join(out, file) });
        const vm = await page.evaluate(() => ({
          vm: (window.__r6test?.call('optics') as { viewmodel?: unknown })?.viewmodel,
          engine: window.__r6test?.call('engine') as { drawCalls?: number; triangles?: number },
        }));
        log(
          `  ${file} t=${t} draws ${vm.engine?.drawCalls} tris ${vm.engine?.triangles} viewmodel ${JSON.stringify(vm.vm)}`,
        );
      }
    }
    // third-person close-up of the weapon at the ADS (else hip) moment, real attachments on
    const t = pick.ads ?? pick.hip;
    if (t === null) continue;
    const pose = await page.evaluate(
      ([tt, pp]) => {
        const c = window.__r6test?.call('playbackControl') as {
          sceneAt: (t: number) => { players: { pos: number[]; viewQ: number[] }[] } | null;
        };
        const s = c.sceneAt(tt as number)?.players[pp as number];
        return s ? { pos: s.pos, q: s.viewQ } : null;
      },
      [t, p] as const,
    );
    if (!pose) continue;
    const f = qrot(pose.q as Q, [0, 1, 0]);
    const fl = Math.hypot(f[0], f[1]) || 1;
    const fw: V = [f[0] / fl, f[1] / fl, 0];
    const rt: V = [fw[1], -fw[0], 0];
    const at = (k: number, r: number, up: number): V => [
      pose.pos[0] + fw[0] * k + rt[0] * r,
      pose.pos[1] + fw[1] * k + rt[1] * r,
      pose.pos[2] + up,
    ];
    for (const [side, eye] of [
      ['right', at(0.45, 0.85, 1.55)],
      ['left', at(0.55, -0.8, 1.5)],
    ] as const) {
      await page.evaluate(
        async ([tt, e, tg]) => {
          (window.__r6test?.hooks['optics.enabled'] as ((on: boolean) => unknown) | undefined)?.(true);
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.setCameraMode('free' as never);
          const set = window.__r6test?.hooks['engine.setCamera'] as (p: unknown) => unknown;
          await set({ eye: e, target: tg, fovDeg: 38 });
        },
        [t, eye, at(0.35, 0.05, 1.35)] as const,
      );
      await page.waitForTimeout(2500);
      const file = `p${p}-${pick.op}-3p-${side}.png`.replace(/[^\w.-]/g, '_');
      await page.screenshot({ path: path.join(out, file) });
      log(`  ${file} t=${t}`);
    }
    await page.evaluate(() => {
      const set = window.__r6test?.hooks['engine.setCamera'] as ((p: unknown) => unknown) | undefined;
      return set?.(null);
    });
  }
  // whole-team A/B: a free camera over the alive players' centroid, attachments on / off (draws, triangles)
  const tA = Number(process.env.R6_OPTICS_AB_TIME ?? 50);
  const centre = await page.evaluate((tt) => {
    const c = window.__r6test?.call('playbackControl') as {
      sceneAt: (t: number) => { players: { alive: boolean; present: boolean; pos: number[] }[] } | null;
    };
    const ps = (c.sceneAt(tt)?.players ?? []).filter((p) => p.alive && p.present);
    const n = ps.length || 1;
    return [0, 1, 2].map((i) => ps.reduce((s, p) => s + p.pos[i], 0) / n) as V;
  }, tA);
  for (const on of [true, false, true, false]) {
    await page.evaluate(
      async ([tt, cc, enabled]) => {
        (window.__r6test?.hooks['optics.enabled'] as ((on: boolean) => unknown) | undefined)?.(
          enabled as boolean,
        );
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.pause();
        c.seek(tt as number);
        c.setCameraMode('free' as never);
        const p = cc as number[];
        const set = window.__r6test?.hooks['engine.setCamera'] as (p: unknown) => unknown;
        await set({ eye: [p[0] + 14, p[1] - 14, p[2] + 12], target: p, fovDeg: 60 });
      },
      [tA, centre, on] as const,
    );
    await page.waitForTimeout(3000);
    const e = (await page.evaluate(() => window.__r6test?.call('engine'))) as {
      drawCalls: number;
      triangles: number;
      fps: number;
    };
    log(
      `A/B overview t=${tA} optics ${on ? 'on ' : 'off'}: draws ${e.drawCalls} tris ${e.triangles} fps ${e.fps.toFixed(1)}`,
    );
    if (on) await page.screenshot({ path: path.join(out, 'overview-after.png') });
  }
  const engine = await page.evaluate(() => window.__r6test?.call('engine'));
  log(`engine ${JSON.stringify(engine).slice(0, 2000)}`);
  log(`shots in ${out}`);
  await app.close();
});
