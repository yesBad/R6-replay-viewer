/**
 * Unit 48 (characters-detail) real-data close-ups: faces (eyes) and gear of chosen players at chosen
 * times, for before / after comparisons of the character materials. Opt-in like real-shots.spec.ts:
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_SHOTS_OUT=<dir>]
 *   [R6_48_PLAYERS=0,1,…] [R6_48_TIMES=30.04,60] [R6_48_DIST=0.55] [R6_SHOTS_SIZE=1600x900]
 *   bun run --cwd apps/desktop e2e 48-characters-detail.spec.ts
 *
 * For each player and time: follow the player in first person to read its eye position and view
 * direction (camera test hook), then put the free camera `R6_48_DIST` m in front of the face looking back
 * at it (`face-p<i>-t<t>.png`) and 1.8 m away at chest height for the whole body (`body-p<i>-t<t>.png`);
 * when a map raycast finds a wall on that side, the camera turns around the head (±30° steps) or comes
 * closer. Attackers are drones in the preparation phase, hence the second default time (60 s).
 * The HUD shows player names: shots stay under %TEMP%.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

type V3 = [number, number, number];

/** Camera directions tried around the head, degrees from the view direction (front first). */
const AZIMUTHS = [0, 30, -30, 60, -60, 90, -90, 120, -120];

/** Rotate v by quaternion q = [x, y, z, w]. */
function rotate(q: number[], v: V3): V3 {
  const [x, y, z, w] = q;
  const ix = w * v[0] + y * v[2] - z * v[1];
  const iy = w * v[1] + z * v[0] - x * v[2];
  const iz = w * v[2] + x * v[1] - y * v[0];
  const iw = -x * v[0] - y * v[1] - z * v[2];
  return [
    ix * w + iw * -x + iy * -z - iz * -y,
    iy * w + iw * -y + iz * -x - ix * -z,
    iz * w + iw * -z + ix * -y - iy * -x,
  ];
}

test('unit 48 character close-ups (real data)', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '48', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-48-'));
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
  page.on('console', (m) => log(`[${m.type()}] ${m.text()}`));
  const [w, h] = (process.env.R6_SHOTS_SIZE ?? '1600x900').split('x').map(Number);
  await page.setViewportSize({ width: w, height: h }).catch(() => {});

  // the round, the map and the characters (real-shots.spec.ts readiness)
  await page.waitForFunction(
    () =>
      !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
      (window.__r6test?.isReady('playback') ?? false) &&
      (window.__r6test?.isReady('map') ?? false),
    undefined,
    { timeout: 900_000, polling: 1500 },
  );
  const chars = await page
    .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
    .then(
      () => true,
      () => false,
    );
  await page.waitForTimeout(3000);
  const loaded = (await page.evaluate(() => window.__r6test?.call('characters'))) as { assets?: number };
  log(`ready: characters ${chars}, assets ${loaded?.assets}`);

  const players = (process.env.R6_48_PLAYERS ?? '0,1,2,3,4,5,6,7,8,9').split(',').map(Number);
  const times = (process.env.R6_48_TIMES ?? '30.04,60').split(',').map(Number);
  const dist = Number(process.env.R6_48_DIST ?? 0.55);
  for (const t of times)
    for (const p of players) {
      const view = await page.evaluate(
        async ([tt, pp]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt);
          c.follow(pp);
          c.setCameraMode('fpv' as never);
          await new Promise((r) => setTimeout(r, 1200));
          const cam = window.__r6test?.call('camera') as { view?: { eye: number[]; q: number[] } | null };
          return cam?.view ?? null;
        },
        [t, p] as const,
      );
      if (!view) {
        log(`p${p} t${t}: no view`);
        continue;
      }
      // game frame (Z up, +Y forward): face the player from the front, level; turn away from walls (map
      // raycast from the head towards the camera spot) so the shot is not taken through one
      const f = rotate(view.q, [0, 1, 0]);
      const hl = Math.hypot(f[0], f[1]) || 1;
      const e = view.eye;
      const frame = async (want: number, dz: number): Promise<V3> => {
        let best: V3 = [f[0] / hl, f[1] / hl, 0];
        for (const az of AZIMUTHS) {
          const a = (az * Math.PI) / 180;
          const dx = (Math.cos(a) * f[0] - Math.sin(a) * f[1]) / hl;
          const dy = (Math.sin(a) * f[0] + Math.cos(a) * f[1]) / hl;
          const hit = await page.evaluate(
            ([o, d, far]) => {
              const ray = window.__r6test?.hooks['engine.raycast'] as unknown as (
                o: number[],
                d: number[],
                far: number,
              ) => { distance: number } | null;
              return ray?.(o, d, far)?.distance ?? far;
            },
            [[e[0], e[1], e[2] + dz], [dx, dy, 0], want + 0.25] as [number[], number[], number],
          );
          if (hit >= want + 0.2) return [dx, dy, want];
          if (hit - 0.15 > best[2]) best = [dx, dy, hit - 0.15];
        }
        return [best[0], best[1], Math.max(0.3, best[2])];
      };
      const [fx, fy, fd] = await frame(dist, -0.02);
      const [bx, by, bd] = await frame(1.8, -0.45);
      const shots: [string, V3, V3, number][] = [
        ['face', [e[0] + fx * fd, e[1] + fy * fd, e[2] - 0.02], [e[0], e[1], e[2] - 0.03], 35],
        ['body', [e[0] + bx * bd, e[1] + by * bd, e[2] - 0.45], [e[0], e[1], e[2] - 0.6], 60],
      ];
      for (const [name, eye, target, fovDeg] of shots) {
        await page.evaluate(
          async ([ee, tg, fv]) => {
            const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
            c.setCameraMode('free' as never);
            const set = window.__r6test?.hooks['engine.setCamera'] as (p: unknown) => unknown;
            await set({ eye: ee, target: tg, fovDeg: fv });
          },
          [eye, target, fovDeg] as const,
        );
        await page.waitForTimeout(2000);
        await page.screenshot({ path: path.join(out, `${name}-p${p}-t${t}.png`) });
      }
      const dir = (x: number, y: number, d: number) => `${x.toFixed(2)},${y.toFixed(2)} ${d.toFixed(2)} m`;
      log(
        `p${p} t${t}: eye ${e.map((v) => v.toFixed(2)).join(',')} face ${dir(fx, fy, fd)} body ${dir(bx, by, bd)}`,
      );
    }
  const eng = (await page.evaluate(() => window.__r6test?.call('engine'))) as
    | Record<string, unknown>
    | undefined;
  log(`engine: ${JSON.stringify({ fps: eng?.fps, drawCalls: eng?.drawCalls, triangles: eng?.triangles })}`);
  await app.close();
});
