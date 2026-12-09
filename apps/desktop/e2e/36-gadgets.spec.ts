/**
 * Unit 36 — gadget / device models.
 *
 *  1. Mock round: devices draw (proxies, the mock round has no spawn resources), no console errors.
 *  2. R6_REAL=1 + R6_SHOTS_ROUND=<.rec>: the real app on a real round; at each of R6_GADGET_TIMES the
 *     camera is aimed at up to R6_GADGET_PER_TIME devices / barricades (via `engine.setCamera`) for
 *     close-ups, plus a follow3p view. R6_SHOTS_CACHE points at a COPY of an asset cache.
 *     Output: R6_SHOTS_OUT or %TEMP%\r6-e2e\36\gadget-shots\ (+ devices.json per time).
 *     R6_36_EXP='{"<name>":{<engine.experiment opts>},…}': each close-up is shot again after each entry
 *     (`<file>-<name>.png`, reset in between), for image diffs of a switch.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '36-gadgets';
const EXP = process.env.R6_36_EXP
  ? (JSON.parse(process.env.R6_36_EXP) as Record<string, Record<string, unknown>>)
  : {};

interface DevStats {
  devices: number;
  visible: number;
  models: number;
  proxies: number;
  barricades: number;
  barricadesVisible: number;
  list: {
    entityId: string;
    kind: string;
    uid?: string;
    name?: string;
    model: boolean;
    visible: boolean;
    pos: number[];
    center?: number[];
  }[];
  barricadeList: {
    entityId: string;
    uid?: string;
    model: boolean;
    visible: boolean;
    pos: number[];
    center?: number[];
    oriented: boolean;
  }[];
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

test('devices draw on the mock round (proxy fallback)', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 20,
    view: 'overhead',
  });
  try {
    for (const f of ['engine', 'map', 'characters']) await waitForFeature(app.page, f);
    await app.page.waitForTimeout(800);
    const s = await hook<DevStats>(app.page, 'devices');
    expect(s.devices).toBeGreaterThan(0);
    expect(s.models).toBe(0);
    expect(s.proxies).toBe(s.devices);
    await shot(app.page, SLUG, 'mock-overhead');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

test('real round: gadget close-ups', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '36', 'gadget-shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-36-'));
  const settings = {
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
  await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
  try {
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 1000 },
    );
    await page.waitForTimeout(3000);
    const times = (process.env.R6_GADGET_TIMES ?? '20,40,60,90').split(',').map(Number);
    const per = Number(process.env.R6_GADGET_PER_TIME ?? 5);
    /** Uids photographed at an earlier time: later times prefer new ones. */
    const done = new Set<string>();
    for (const t of times) {
      await page.evaluate((tt) => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.seek(tt);
        c.setCameraMode('follow3p' as never);
      }, t);
      // models load on first sight of the round's uids: wait until no visible device is a pending proxy
      let s = await hook<DevStats>(page, 'devices');
      for (let i = 0; i < 60 && s.list.some((d) => d.uid && !d.model); i++) {
        await page.waitForTimeout(1000);
        s = await hook<DevStats>(page, 'devices');
      }
      fs.writeFileSync(path.join(out, `t${t}-devices.json`), JSON.stringify(s, null, 1));
      log(
        `t=${t}: devices ${s.devices} visible ${s.visible} models ${s.models} proxies ${s.proxies} barricades ${s.barricadesVisible}/${s.barricades}`,
      );
      await page.screenshot({ path: path.join(out, `t${t}-follow3p.png`) });
      // close-ups: distinct uids, visible ones only (devices, then a few barricades)
      const seen = new Set<string>();
      const distinct = <T extends { uid?: string; kind: string }>(d: T) => {
        const k = d.uid ?? d.kind;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      };
      const targets = [
        ...s.list
          .filter((d) => d.visible)
          .sort((a, b) => Number(done.has(a.uid ?? a.kind)) - Number(done.has(b.uid ?? b.kind)))
          .map((d) => ({ ...d, bar: false }))
          .filter(distinct)
          .slice(0, per),
        ...s.barricadeList
          .filter((b) => b.visible)
          .map((b) => ({ ...b, kind: 'barricade', name: 'Barricade', bar: true }))
          .slice(0, 2),
      ];
      for (const d of targets) {
        const big = d.bar || /Reinforcement|Shield|Panel|Barrier/.test(d.name ?? '');
        const back = big ? 2.6 : 0.9;
        const [x, y, z] = d.pos;
        const c = d.center ?? [x, y, z + (big ? 1 : 0.05)];
        const target: [number, number, number] = [c[0], c[1], c[2]];
        // the most open direction around the device (map raycasts), slightly from above
        let best = { free: -1, dir: [1, 0, 0] as [number, number, number] };
        for (const el of [0.35, 0.7])
          for (let k = 0; k < 16; k++) {
            const yaw = (k / 16) * Math.PI * 2;
            const dir: [number, number, number] = [
              Math.cos(el) * Math.cos(yaw),
              Math.cos(el) * Math.sin(yaw),
              Math.sin(el),
            ];
            const hit = await hook<{ distance: number } | null>(
              page,
              'engine.raycast',
              target,
              dir,
              back + 0.4,
            );
            const free = hit ? hit.distance : back + 0.4;
            if (free > best.free + 0.05) best = { free, dir };
          }
        const dist = Math.max(0.25, Math.min(back, best.free - 0.2));
        const eye = target.map((v, i) => v + best.dir[i] * dist);
        await hook(page, 'engine.setCamera', { eye, target, fovDeg: 60 });
        await page.waitForTimeout(900);
        if (d.uid) done.add(d.uid);
        const file = `t${t}-${d.kind}-${d.bar ? d.entityId : (d.uid ?? d.entityId)}.png`;
        await page.screenshot({ path: path.join(out, file) });
        for (const [name, x] of Object.entries(EXP)) {
          await hook(page, 'engine.experiment', x);
          await page.waitForTimeout(900);
          await page.screenshot({ path: path.join(out, file.replace(/\.png$/, `-${name}.png`)) });
          await hook(page, 'engine.experiment', { reset: true });
        }
        log(`  ${file}: ${d.name ?? '-'} model=${d.model} pos=${d.pos.map((v) => v.toFixed(2)).join(',')}`);
      }
      await hook(page, 'engine.setCamera', null);
    }
  } finally {
    await app.close();
  }
});
