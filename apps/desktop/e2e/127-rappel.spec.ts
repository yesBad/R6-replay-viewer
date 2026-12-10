/**
 * Unit 127 (rappel): the `rappel` switch, and real rounds' rope spans in third person, from the side and in
 * first person, switch on / off (A/B).
 *
 *  - Mock: `engine.experiment` reports `rappel` (on by default) and toggles it; the characters' stats carry
 *    the per-frame rope counters (no rope on the mock round).
 *  - Real data (R6_REAL=1): every decoded rope span of the round (`PlayerTrack.rappel`, up to R6_127_MAX):
 *    the attach turn, on the rope, mid-span, every stance change and the detach turn, each from the follow
 *    camera and from the side (out of the wall), plus a first-person shot mid-span; the rope counters per
 *    shot (posed by clips / stand-in, ropes drawn) are logged and checked.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_127_OUT=<dir>] [R6_127_MAX=6]
 *   bash ~/.r6-gpu/gpu-lock.sh <tag> bun run --cwd apps/desktop e2e 127-rappel.spec.ts --retries=0
 *
 * Shots carry the HUD's player names: they stay under %TEMP%, never in the repo. The animation library is
 * rebuilt by the app when the cache holds an older version (rappel clips: version 5); the spec reloads it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

interface RopeStats {
  posed: number;
  clips: number;
  standIn: number;
  ropes: number;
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

const stats = (page: Page) =>
  page.evaluate(
    () =>
      window.__r6test?.call('characters') as
        | { rappel?: RopeStats; animLibrary?: string; animLoco?: number }
        | undefined,
  );

test('rappel: switch and counters on the mock round', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 30,
    view: 'follow3p',
  });
  try {
    for (const f of ['engine', 'map', 'camera', 'characters']) await waitForFeature(app.page, f);
    await app.page.waitForTimeout(500);
    expect((await hook<Record<string, unknown>>(app.page, 'engine.experiment', {})).rappel).toBe(true);
    expect(
      (await hook<Record<string, unknown>>(app.page, 'engine.experiment', { rappel: false })).rappel,
    ).toBe(false);
    expect((await hook<Record<string, unknown>>(app.page, 'engine.experiment', { reset: true })).rappel).toBe(
      true,
    );
    await app.page.waitForTimeout(300);
    expect((await stats(app.page))?.rappel).toEqual({ posed: 0, clips: 0, standIn: 0, ropes: 0 });
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

interface Span {
  p: number;
  start: number;
  end?: number;
  stances: { t: number; stance: string }[];
  normal: number[];
  hook: boolean;
}

test('rappel: rope spans of a real round, switch on / off', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_127_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '127', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'log.txt');
  fs.writeFileSync(logFile, '');
  const log = (m: string) => fs.appendFileSync(logFile, `${m}\n`);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-127-'));
  const settings = {
    // names hidden, no outlines or HUD: the shots show the bodies and the ropes
    ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
    render: { outlines: false },
    hud: {
      elements: Object.fromEntries(
        [
          'topBar',
          'killFeed',
          'casterCards',
          'minimap',
          'fpvHud',
          'controlBar',
          'aimIndicators',
          'nameTags',
        ].map((k) => [k, false]),
      ),
    },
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
  try {
    const { page } = app;
    page.on('console', (m) => {
      if (m.type() === 'error') log(`[error] ${m.text()}`);
    });
    await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false) &&
        (window.__r6test?.isReady('characters') ?? false),
      undefined,
      { timeout: 1_200_000, polling: 1000 },
    );

    const spans = (await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => {
          tracks: {
            rappel?: {
              start: number;
              end?: number;
              stances: { t: number; stance: string }[];
              normal: number[];
              hook?: unknown;
            }[];
          }[];
        } | null;
      };
      return (c.round()?.tracks ?? []).flatMap((tr, p) =>
        (tr.rappel ?? []).map((s) => ({
          p,
          start: s.start,
          end: s.end,
          stances: s.stances,
          normal: s.normal,
          hook: !!s.hook,
        })),
      );
    })) as Span[];
    log(
      `${spans.length} rope spans: ${spans.map((s) => `p${s.p} ${s.start.toFixed(2)}-${s.end?.toFixed(2) ?? '…'} ${s.stances.map((x) => x.stance).join('>')}${s.hook ? '' : ' (no hook)'}`).join(', ')}`,
    );
    expect(spans.length).toBeGreaterThan(0);

    const settle = (frames = 8) =>
      page
        .waitForFunction(
          (n) => {
            const e = window.__r6test?.call('engine') as { frames?: number } | undefined;
            const w = window as unknown as { __r6f?: number };
            if (w.__r6f === undefined) w.__r6f = e?.frames ?? 0;
            if ((e?.frames ?? 0) - w.__r6f >= (n as number)) {
              w.__r6f = undefined;
              return true;
            }
            return false;
          },
          frames,
          { timeout: 30_000, polling: 50 },
        )
        .catch(() => {});
    const control = async (t: number, p: number, view: string) => {
      await page.evaluate(
        ([tt, pp, vv]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(pp as number);
          c.setCameraMode(vv as never);
        },
        [t, p, view] as const,
      );
      await settle();
    };
    const posAt = (p: number, t: number) =>
      page.evaluate(
        ([pp, tt]) => {
          const c = window.__r6test?.call('playbackControl') as {
            round: () => { tracks: { t: Float32Array; pos: Float32Array }[] } | null;
          };
          const tr = c.round()?.tracks[pp as number];
          if (!tr?.t.length) return null;
          let i = 0;
          while (i + 1 < tr.t.length && tr.t[i + 1] <= (tt as number)) i++;
          return [tr.pos[3 * i], tr.pos[3 * i + 1], tr.pos[3 * i + 2]];
        },
        [p, t] as const,
      );

    // the library (version 5, with the rappel clips) is rebuilt by the app from an older cache
    const first = spans[0];
    await control((first.start + (first.end ?? first.start + 2)) / 2, first.p, 'follow3p');
    let live = false;
    const t0 = Date.now();
    while (!live && Date.now() - t0 < 900_000) {
      await hook(page, 'characters.animReload');
      await page.waitForTimeout(1500);
      await settle(4);
      live = ((await stats(page))?.rappel?.clips ?? 0) > 0;
      if (!live) await page.waitForTimeout(5000);
    }
    log(
      `rappel clips live: ${live} after ${Date.now() - t0} ms; ${JSON.stringify((await stats(page))?.rappel)}`,
    );
    expect(live).toBe(true);

    const max = Number(process.env.R6_127_MAX ?? 6);
    let checked = 0;
    for (const [k, s] of spans.slice(0, max).entries()) {
      const end = s.end ?? s.start + 3;
      const mid = (s.start + end) / 2;
      const moments: [string, number][] = [
        ['attach', s.start + 0.08],
        ['on', s.start + 0.6],
        ['mid', mid],
        ...s.stances.slice(1).map((x, i): [string, number] => [`stance${i + 1}`, x.t + 0.15]),
      ];
      if (s.end !== undefined) moments.push(['detach', s.end - 0.05]);
      for (const [name, t] of moments) {
        for (const on of [true, false]) {
          await hook(page, 'engine.experiment', { rappel: on });
          const tag = `s${k}-p${s.p}-${name}-t${t.toFixed(2)}-${on ? 'on' : 'off'}`;
          await control(t, s.p, 'follow3p');
          await page.screenshot({ path: path.join(out, `f3p-${tag}.png`) });
          const st = (await stats(page))?.rappel;
          // out of the wall (a little to the side and above) and in profile (along the wall), at the Hips
          const pos = await posAt(s.p, t);
          if (pos) {
            const n = s.normal;
            const hips = [pos[0] + 0.7 * n[0], pos[1] + 0.7 * n[1], pos[2] - 0.4];
            const views: [string, number[]][] = [
              ['out', [hips[0] + 3.4 * n[0] - 1.2 * n[1], hips[1] + 3.4 * n[1] + 1.2 * n[0], hips[2] + 0.8]],
              [
                'profile',
                [hips[0] + 0.9 * n[0] - 3.2 * n[1], hips[1] + 0.9 * n[1] + 3.2 * n[0], hips[2] + 0.3],
              ],
            ];
            for (const [side, eye] of views) {
              await hook(page, 'engine.setCamera', { eye, target: hips, fovDeg: 55 });
              await settle(4);
              await page.screenshot({ path: path.join(out, `${side}-${tag}.png`) });
            }
            await hook(page, 'engine.setCamera', null);
          }
          if (name === 'mid') {
            await control(t, s.p, 'fpv');
            await page.screenshot({ path: path.join(out, `fpv-${tag}.png`) });
          }
          log(`${tag} ${JSON.stringify(st)}`);
          if (name === 'mid') {
            if (on) {
              expect(st?.posed, tag).toBeGreaterThanOrEqual(1);
              expect(st?.clips, tag).toBeGreaterThanOrEqual(1);
              if (s.hook) expect(st?.ropes, tag).toBeGreaterThanOrEqual(1);
              checked++;
            } else expect(st).toEqual({ posed: 0, clips: 0, standIn: 0, ropes: 0 });
          }
        }
      }
    }
    await hook(page, 'engine.experiment', { reset: true });
    log(`${checked} spans checked; shots in ${out}`);
    expect(checked).toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
