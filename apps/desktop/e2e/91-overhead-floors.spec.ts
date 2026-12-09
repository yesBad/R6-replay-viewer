/**
 * Overhead (tactical) view per floor on a real round: for each floor of the map (bottom → top) the
 * overhead is shown at one moment, centred on one player, and the spec saves a screenshot, the frame
 * cost (`engine.bench`: draw calls, triangles, ms) and what a grid of screen points hits (`engine.pick`:
 * the object path and material), so terrain, sky or caps showing above the cut can be told apart.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache> [R6_SHOTS_OUT=<dir>]
 *   [R6_OVH_AT=<t>@<player>]   default: the README overhead pick (2 s before the third kill, its killer)
 *   [R6_OVH_PICKS=0]           skip the pick grid
 *   [R6_91_EXP={"<name>":{<engine.experiment opts>},…}]  A/B per floor: each variant measured in turn
 *                              (3 rounds, interleaved; the row keeps the fastest), plus one screenshot each;
 *                              a variant's `caps` key goes to the `tactical.capStyle` hook ({ground, exterior})
 *   bun run --cwd apps/desktop e2e 91-overhead-floors.spec.ts --retries=0
 *
 * Player names are hidden (Settings › Hide player names); shots stay under %TEMP% unless R6_SHOTS_OUT.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const EXP = process.env.R6_91_EXP
  ? (JSON.parse(process.env.R6_91_EXP) as Record<string, Record<string, unknown>>)
  : undefined;

type Control = Record<string, (...a: unknown[]) => unknown>;

async function control(page: Page, fn: string, ...args: unknown[]): Promise<void> {
  await page.evaluate(
    ([f, a]) => {
      const c = window.__r6test?.call('playbackControl') as Control | undefined;
      if (!c) throw new Error('playbackControl hook missing');
      c[f as string](...(a as unknown[]));
    },
    [fn, args] as const,
  );
}

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return (await fn(...args)) as never;
    },
    { name, args },
  );
}

interface Pick {
  pixel: string;
  hit: null | {
    path: string;
    type: string;
    userData?: Record<string, unknown>;
    material?: { type: string; name: string; color?: string; map?: string; side: number };
  };
}

test('overhead floors (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const label = path.basename(ROUND, '.rec');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '91', label);
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'log.txt');
  fs.writeFileSync(logFile, `round ${label}\n`);
  const log = (m: string) => {
    fs.appendFileSync(logFile, `${m}\n`);
    console.log(`[91] ${m}`);
  };

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-ovh91-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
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
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    const t0 = Date.now();
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 1000 },
    );
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    log(`map ready after ${Date.now() - t0} ms`);

    const facts = await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round(): {
          mapKey?: string;
          phases: { actionStart?: number; prepStart: number };
          events: { kind: string; t: number; killer?: number; teamkill?: boolean }[];
        };
      };
      const r = c.round();
      const kills = r.events.filter((e) => e.kind === 'kill' && !e.teamkill && e.killer !== undefined);
      return {
        mapKey: r.mapKey,
        actionStart: r.phases.actionStart ?? r.phases.prepStart,
        kills: kills.map((e) => ({ t: e.t, killer: e.killer ?? 0 })),
      };
    });
    const at = process.env.R6_OVH_AT?.split('@').map(Number);
    const k3 = facts.kills[Math.min(2, facts.kills.length - 1)];
    const t = at?.[0] ?? (k3 ? k3.t - 2 : facts.actionStart + 45);
    const player = at?.[1] ?? k3?.killer ?? 0;
    log(`map ${facts.mapKey} t ${t.toFixed(2)} player ${player}`);

    await control(page, 'pause');
    await control(page, 'seek', t);
    await control(page, 'follow', player);
    await control(page, 'setCameraMode', 'overhead');
    await page.waitForTimeout(4000);
    const floors = await page.evaluate(() => {
      const r = window.__r6test?.call('tactical') as { floors?: { key: string }[] } | undefined;
      // builds before the hook listed its floors: step the usual four
      return r?.floors?.map((f) => f.key) ?? ['B', '1F', '2F', 'R'];
    });
    log(`floors ${floors.join(',')}`);
    expect(floors.length).toBeGreaterThan(0);

    const rows: string[] = [];
    for (const key of floors) {
      await control(page, 'setFloor', key);
      await page.waitForTimeout(5000);
      const tac = await hook<{ floor?: string; clipZ: number | null; capTwins: number }>(page, 'tactical');
      type Bench = { drawCalls: number; triangles: number; msPerFrameSynced: number };
      const best: Record<string, Bench | undefined> = {};
      for (let rep = 0; rep < (EXP ? 3 : 1); rep++)
        for (const [name, opts] of Object.entries(EXP ?? { '': {} })) {
          if (EXP) {
            const { caps: capStyle, ...engineOpts } = opts as { caps?: Record<string, unknown> };
            await hook(page, 'engine.experiment', { reset: true });
            await hook(page, 'engine.experiment', engineOpts);
            await hook(page, 'tactical.capStyle', { reset: true, ...(capStyle ?? {}) });
            await page.waitForTimeout(1500);
          }
          const b = await hook<Bench | undefined>(page, 'engine.bench', { frames: 20 });
          const was = best[name];
          if (b && (!was || b.msPerFrameSynced < was.msPerFrameSynced)) best[name] = b;
          if (rep === 0)
            await page.screenshot({ path: path.join(out, `overhead-${key}${name ? `-${name}` : ''}.png`) });
        }
      if (EXP) {
        await hook(page, 'engine.experiment', { reset: true });
        await hook(page, 'tactical.capStyle', { reset: true });
      }
      for (const [name, b] of Object.entries(best)) {
        const row = `${key}${name ? ` ${name}` : ''}: clip ${tac.clipZ?.toFixed(2) ?? '∞'} draws ${b?.drawCalls} tris ${b?.triangles} ${b?.msPerFrameSynced.toFixed(1)} ms (${(1000 / (b?.msPerFrameSynced ?? 1)).toFixed(1)} fps) caps ${tac.capTwins}`;
        rows.push(row);
        log(row);
      }
      if (process.env.R6_OVH_PICKS !== '0') {
        // 6 × 4 grid inside the 3D area (clear of the HUD bars)
        for (let gy = 0; gy < 4; gy++)
          for (let gx = 0; gx < 6; gx++) {
            const x = 260 + gx * 230;
            const y = 130 + gy * 150;
            const p = await hook<Pick>(page, 'engine.pick', x, y);
            const h = p.hit;
            log(
              `  pick ${x},${y} px ${p.pixel} ${h ? `${h.path.slice(0, 110)} | ${h.material?.type} ${h.material?.name ?? ''} side ${h.material?.side} map ${h.material?.map ?? '-'} ud ${JSON.stringify(h.userData ?? {}).slice(0, 120)}` : 'background'}`,
            );
          }
      }
    }
    await control(page, 'setFloor', 'auto');
    fs.writeFileSync(path.join(out, 'summary.txt'), `${rows.join('\n')}\n`);
  } finally {
    await app.close();
  }
});
