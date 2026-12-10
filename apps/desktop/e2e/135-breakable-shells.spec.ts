/**
 * Breakable windows and walls seen from both sides (unit 135), on real data (R6_REAL=1):
 * before / after screenshots of soft walls and windows the round breaks, from each side of the surface,
 * once per experiment variant (the map reloaded with its switches), plus what the centre pixel shows
 * (`engine.pick`) and the map layers the load drew (`engine.map().layers`, unit 135).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_135_OUT=<dir>]
 *   [R6_135_TARGETS=<json: [{ uid, kind, center, normal }]>] [R6_135_N=<targets per kind, 3>]
 *   [R6_135_EXP='{"<name>":{<engine.experiment opts>},…}'] [R6_135_T=<seconds, for targets the round leaves intact>]
 *   bun run --cwd apps/desktop e2e 135-breakable-shells.spec.ts
 *
 * Targets: the walls and windows the round holes or breaks (their normals from the hole events, else from
 * R6_135_TARGETS), then R6_135_TARGETS entries the round leaves intact. Frames are clean (player names hidden,
 * no outlines, tags or aim indicators). Output: R6_135_OUT or %TEMP%\r6-e2e\135: `<kind>-<n>-<side>-<when>-<variant>.png`,
 * evidence.json, console.txt. Never point R6_SHOTS_CACHE at the shared asset cache; never commit the shots.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

type Vec3 = [number, number, number];
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
test.describe.configure({ retries: 0 });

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

interface Subject {
  subject: number;
  uid?: string;
  kind: string;
  procedural: boolean;
  state: string;
  holes: number;
  tBreak?: number;
  center: Vec3;
}
interface Target {
  uid: string;
  kind: string;
  center: Vec3;
  normal: Vec3;
  t0?: number;
  t1?: number;
}
interface Ev {
  t: number;
  target?: string;
  action: string;
  pos?: Vec3;
  normal?: Vec3;
}

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

async function canvasShot(page: Page, file: string): Promise<void> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file, timeout: 300_000 });
  await style.evaluate((n) => (n as HTMLElement).remove());
}

test('real data: breakable walls and windows from both sides', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_135_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '135');
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const log = (m: string) => fs.appendFileSync(consoleFile, `${m}\n`);
  const variants: Record<string, Record<string, unknown>> = process.env.R6_135_EXP
    ? JSON.parse(process.env.R6_135_EXP)
    : { shipped: {} };
  const perKind = Number(process.env.R6_135_N ?? 3);
  const listed: Target[] = process.env.R6_135_TARGETS
    ? JSON.parse(fs.readFileSync(process.env.R6_135_TARGETS, 'utf8'))
    : [];
  const evidence: Record<string, unknown> = {
    round: path.basename(ROUND),
    variants,
    maps: {},
    shots: [] as unknown[],
  };
  const save = () => fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 1));

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-135-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
    render: { outlines: false },
    hud: { elements: { nameTags: false, aimIndicators: false } },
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
  await page.setViewportSize({ width: 960, height: 540 }).catch(() => {});
  try {
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 1_800_000, polling: 1000 },
    );
    await page.waitForTimeout(6000); // textures stream in
    await hook(page, 'optics.enabled', false).catch(() => {});
    const seek = async (t: number, ms = 1500) => {
      await call(page, 'playbackControl', 'seek', t);
      await page.waitForTimeout(ms);
    };
    const round = await call<{ duration: number } | null>(page, 'playbackControl', 'round');
    const duration = round?.duration ?? 200;
    await seek(duration - 1, 3000);
    const end = await hook<{ list: Subject[] }>(page, 'destruction');
    const events = (await page.evaluate(() => {
      const r = (
        window.__r6test?.call('playbackControl') as { round: () => { events: unknown[] } } | undefined
      )?.round() ?? { events: [] };
      return (r.events as Record<string, unknown>[])
        .filter((e) => e.kind === 'destruction')
        .map((e) => ({ t: e.t, target: e.target, action: e.action, pos: e.pos, normal: e.normal }));
    })) as Ev[];

    // targets: what the round breaks (normal from its hole events, else the listed one), then listed intact ones
    const byUid = new Map(listed.map((x) => [x.uid, x]));
    const targets: Target[] = [];
    const count: Record<string, number> = {};
    const want = (k: string) => (count[k] ?? 0) < perKind;
    for (const s of end.list) {
      if (!s.uid || !['wall', 'window', 'glass'].includes(s.kind)) continue;
      if (s.state === 'intact' && !s.holes) continue;
      const evs = events.filter((e) => e.target === s.uid).sort((a, b) => a.t - b.t);
      const n = evs.find((e) => e.normal && Math.abs(e.normal[2]) < 0.4)?.normal ?? byUid.get(s.uid)?.normal;
      if (!n || !evs.length || !want(s.kind)) continue;
      const big = s.kind === 'wall' ? (byUid.get(s.uid)?.center ?? s.center) : s.center;
      targets.push({
        uid: s.uid,
        kind: s.kind,
        center: big,
        normal: n,
        t0: evs[0].t - 1,
        t1: evs[evs.length - 1].t + 1,
      });
      count[s.kind] = (count[s.kind] ?? 0) + 1;
    }
    const tIntact = Number(process.env.R6_135_T ?? 10);
    for (const x of listed) {
      const k = `${x.kind}-intact`;
      if (targets.some((t) => t.uid === x.uid) || !want(k) || !(x as { covers?: number }).covers) continue;
      targets.push({ ...x, kind: k, t0: tIntact });
      count[k] = (count[k] ?? 0) + 1;
    }
    evidence.targets = targets;
    save();
    expect(targets.length).toBeGreaterThan(0);

    await call(page, 'playbackControl', 'setCameraMode', 'free');
    await page.waitForTimeout(500);
    const box = await page.locator('[data-testid="engine-canvas"]').boundingBox();
    // camera per target side, placed once (the shipped map): 2.2 m out, pulled in before anything between it
    // and the surface's own slab
    const views: { t: Target; n: number; side: 'a' | 'b'; eye: Vec3; len: number }[] = [];
    let n = 0;
    for (const t of targets) {
      n++;
      const nn = norm([t.normal[0], t.normal[1], 0]);
      for (const [side, dir] of [
        ['a', nn],
        ['b', [-nn[0], -nn[1], 0] as Vec3],
      ] as const) {
        const view = norm(add(dir, [0, 0, 0.12]));
        const from = add(t.center, view, 0.4);
        const hit = await hook<{ distance: number } | null>(page, 'engine.raycast', from, view, 2.2).catch(
          () => null,
        );
        const len = hit ? Math.max(0.5, hit.distance - 0.15) + 0.4 : 2.2;
        views.push({ t, n, side, eye: add(t.center, view, len), len });
      }
    }
    // per variant: its switches, the map reloaded (map load switches apply at load), then every view
    for (const [vn, opts] of Object.entries(variants)) {
      await hook(page, 'engine.experiment', { reset: true });
      await hook(page, 'engine.experiment', opts);
      const stats = await hook<{ layers?: unknown } | null>(page, 'engine.reloadMap');
      (evidence.maps as Record<string, unknown>)[vn] = stats?.layers ?? null;
      await page.waitForTimeout(6000); // textures stream in
      for (const { t, n, side, eye, len } of views) {
        await hook(page, 'engine.setCamera', { eye, target: t.center, fovDeg: 70 });
        for (const [when, time] of [
          ['before', t.t0],
          ['after', t.t1],
        ] as const) {
          if (time === undefined) continue;
          await seek(Math.max(0.5, time), 2000);
          const file = `${t.kind}-${n}-${side}-${when}-${vn}.png`;
          await canvasShot(page, path.join(out, file));
          const pick = box
            ? await hook(page, 'engine.pick', box.x + box.width / 2, box.y + box.height / 2).catch((e) =>
                String(e),
              )
            : null;
          (evidence.shots as unknown[]).push({ file, uid: t.uid, side, when, variant: vn, eye, len, pick });
          save();
        }
      }
    }
    await hook(page, 'engine.experiment', { reset: true });
    await hook(page, 'engine.setCamera', null);
    log(`shots in ${out}`);
  } finally {
    save();
    await app.close();
  }
});
