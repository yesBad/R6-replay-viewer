/**
 * Unit 41 real-data decal screenshots (R6_REAL=1; a copy of the coordinator's real-shots.spec.ts that also
 * frames decal clusters). Opens one real round with an asset cache copy, waits for the map and the decal
 * library (built by the main process from the install), then:
 *  - records decal stats (resolution, visible / drawn, conformed, removals) at several times;
 *  - picks the densest decal clusters (impacts near walls after firefights, blood) and shoots each from the
 *    surface normal just before its first decal and after its last one (free camera override);
 *  - shoots the same fpv / follow3p views as the phase-4 baseline.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_SHOTS_OUT=<dir>]
 *   [R6_SHOTS_TIMES=60,120] [R6_SHOTS_VIEWS=fpv,follow3p] [R6_SHOTS_CLUSTERS=6]
 *   npx playwright test 41-decals-real.spec.ts --retries 0       (after `npx electron-vite build`)
 *
 * Output: R6_SHOTS_OUT or %TEMP%\r6-e2e\41\shots: cluster-NN-{before,after}.png, t<time>-<view>.png,
 * evidence.json, console.txt. Never point R6_SHOTS_CACHE at the live dev cache.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

type Vec3 = [number, number, number];
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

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

async function call<T = unknown>(page: Page, name: string, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, method, args }) => {
      const o = window.__r6test?.call(name) as Record<string, (...a: unknown[]) => unknown> | undefined;
      if (!o?.[method]) throw new Error(`${name}.${method} missing`);
      return (await o[method](...args)) as never;
    },
    { name, method, args },
  ) as Promise<T>;
}

interface DecalInfo {
  i: number;
  t: number;
  removeAt: number | null;
  def: string;
  pos: Vec3;
  normal: Vec3;
}

interface Cluster {
  members: DecalInfo[];
  centre: Vec3;
  normal: Vec3;
  t0: number;
  t1: number;
  blood: number;
}

const BLOOD_DEFS = new Set([0x03f51ceb4cn.toString(), 0x060e39e93en.toString(), 0x5c65757536n.toString()]);

/** Greedy clusters of decals within `r` m with similar normals (the densest first). */
function clusters(list: DecalInfo[], r = 1.6): Cluster[] {
  const left = new Set(list.map((_, k) => k));
  const out: Cluster[] = [];
  const near = (a: DecalInfo, b: DecalInfo) =>
    Math.hypot(a.pos[0] - b.pos[0], a.pos[1] - b.pos[1], a.pos[2] - b.pos[2]) < r &&
    a.normal[0] * b.normal[0] + a.normal[1] * b.normal[1] + a.normal[2] * b.normal[2] > 0.8;
  while (left.size) {
    let best = -1;
    let bestN: number[] = [];
    for (const k of left) {
      const n = [...left].filter((j) => near(list[k], list[j]));
      if (n.length > bestN.length) {
        best = k;
        bestN = n;
      }
    }
    if (best < 0) break;
    for (const j of bestN) left.delete(j);
    const m = bestN.map((j) => list[j]);
    const c: Vec3 = [0, 0, 0];
    const n: Vec3 = [0, 0, 0];
    for (const d of m)
      for (let a = 0; a < 3; a++) {
        c[a] += d.pos[a] / m.length;
        n[a] += d.normal[a];
      }
    const nl = Math.hypot(...n) || 1;
    out.push({
      members: m,
      centre: c,
      normal: [n[0] / nl, n[1] / nl, n[2] / nl],
      t0: Math.min(...m.map((d) => d.t)),
      t1: Math.max(...m.map((d) => d.t)),
      blood: m.filter((d) => BLOOD_DEFS.has(d.def)).length,
    });
  }
  return out.sort((a, b) => b.members.length - a.members.length);
}

test('real-data decal screenshots', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '41', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');
  const evidence: Record<string, unknown> = { round: path.basename(ROUND) };
  const save = () => fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-shots-41-'));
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

  try {
    const t0 = Date.now();
    let ready = false;
    for (let i = 0; i < 400 && !ready; i++) {
      ready = await page
        .evaluate(
          () =>
            !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
            (window.__r6test?.isReady('playback') ?? false) &&
            (window.__r6test?.isReady('map') ?? false),
        )
        .catch(() => false);
      if (!ready) await page.waitForTimeout(1500);
    }
    log(`map ready: ${ready} after ${Date.now() - t0} ms`);
    expect(ready).toBe(true);

    type Stats = Record<string, unknown> & {
      library: string;
      settled: boolean;
      visible: number;
      drawn: number;
    };
    const stats = () => call<Stats>(page, 'decals', 'stats');
    const settle = async (ms = 60_000) => {
      const s0 = Date.now();
      let s = await stats();
      while (!s.settled && Date.now() - s0 < ms) {
        await page.waitForTimeout(250);
        s = await stats();
      }
      await page.waitForTimeout(400);
      return stats();
    };
    const seek = async (t: number) => {
      await call(page, 'playbackControl', 'seek', t);
      await page.waitForTimeout(300);
      return settle();
    };

    // the library is built by the main process after the map scene; wait for it
    const l0 = Date.now();
    let s = await stats();
    while (s.library !== 'loaded' && Date.now() - l0 < 120_000) {
      await page.waitForTimeout(1000);
      s = await stats();
    }
    log(`decal library ${s.library} after ${Date.now() - l0} ms`);
    expect(s.library).toBe('loaded');

    const round = await call<{ duration: number } | null>(page, 'playbackControl', 'round');
    const duration = round?.duration ?? 200;
    const per: Record<string, Stats> = {};
    for (const t of [10, 30, 60, 90, 120, 150, Math.floor(duration - 1)]) per[`t${t}`] = await seek(t);
    evidence.perTime = per;
    evidence.final = per[`t${Math.floor(duration - 1)}`];
    save();

    const all = await call<DecalInfo[]>(page, 'decals', 'decals');
    evidence.decalCount = all.length;
    const cl = clusters(all.filter((d) => d.t > 1));
    const nShots = Number(process.env.R6_SHOTS_CLUSTERS ?? 6);
    const picked = [...cl.slice(0, nShots)];
    const blood = cl.find((c) => c.blood > 0 && !picked.includes(c));
    if (blood) picked.push(blood);
    evidence.clusters = picked.map((c) => ({
      n: c.members.length,
      blood: c.blood,
      centre: c.centre,
      normal: c.normal,
      t0: c.t0,
      t1: c.t1,
      defs: [...new Set(c.members.map((d) => d.def))],
    }));
    save();

    // the camera override drives the free camera
    await call(page, 'playbackControl', 'setCameraMode', 'free');
    await page.waitForTimeout(500);
    for (let k = 0; k < picked.length; k++) {
      const c = picked[k];
      const spread = Math.max(
        ...c.members.map((d) =>
          Math.hypot(d.pos[0] - c.centre[0], d.pos[1] - c.centre[1], d.pos[2] - c.centre[2]),
        ),
      );
      const dist = Math.min(3.5, Math.max(1.1, spread * 1.8 + 0.6));
      // slightly from above / the side so floors and walls both read
      const up: Vec3 = Math.abs(c.normal[2]) < 0.7 ? [0, 0, 0.25] : [0.25, 0.15, 0];
      const eye: Vec3 = [0, 1, 2].map((a) => c.centre[a] + c.normal[a] * dist + up[a] * dist) as Vec3;
      // keep the eye out of geometry: shorten to just before any surface between centre and eye
      const dir: Vec3 = [0, 1, 2].map((a) => eye[a] - c.centre[a]) as Vec3;
      const len = Math.hypot(...dir);
      const from: Vec3 = [0, 1, 2].map((a) => c.centre[a] + c.normal[a] * 0.05) as Vec3;
      const hit = await hook<{ distance: number } | null>(
        page,
        'engine.raycast',
        from,
        dir.map((v) => v / len),
        len,
      );
      const scale = hit ? Math.max(0.3, (hit.distance - 0.15) / len) : 1;
      const eye2: Vec3 = [0, 1, 2].map((a) => c.centre[a] + dir[a] * scale) as Vec3;
      await hook(page, 'engine.setCamera', { eye: eye2, target: c.centre, fovDeg: 70 });
      const before = await seek(Math.max(0.5, c.t0 - 0.5));
      await page.screenshot({ path: path.join(out, `cluster-${String(k).padStart(2, '0')}-before.png`) });
      const after = await seek(Math.min(duration - 0.5, c.t1 + 0.5));
      await page.screenshot({ path: path.join(out, `cluster-${String(k).padStart(2, '0')}-after.png`) });
      const vis = await call<Array<{ conformed: boolean; def: string }>>(page, 'decals', 'visible', 2000);
      (evidence.clusters as Record<string, unknown>[])[k].shot = {
        eye: eye2,
        before: before.visible,
        after: after.visible,
        drawn: after.drawn,
        conformedVisible: vis.filter((v) => v.conformed).length,
      };
      save();
    }
    await hook(page, 'engine.setCamera', null);

    // the baseline views (phase-4 coordinator shots without decals)
    const views = (process.env.R6_SHOTS_VIEWS ?? 'fpv,follow3p').split(',');
    const times = (process.env.R6_SHOTS_TIMES ?? '60,120').split(',').map(Number);
    for (const t of times) {
      for (const v of views) {
        await page.evaluate(
          ([tt, vv]) => {
            const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
            c.seek(tt as number);
            c.setCameraMode(vv as never);
          },
          [t, v] as const,
        );
        await page.waitForTimeout(2500);
        await page.screenshot({ path: path.join(out, `t${t}-${v}.png`) });
      }
    }
    log(`shots in ${out}`);
  } finally {
    save();
    await app.close();
  }
});
