/**
 * Unit 134 (hole edges) on real data: close-ups of the holes a round cuts, one per kind of hit, each shot with
 * `engine.experiment({ holeEdges })` off and on, from the front and at an angle:
 *  - the densest 8 s burst of bullet holes on one soft wall,
 *  - the same for shotgun pellets,
 *  - melee (hammer / knife) holes,
 *  - the largest blast hole (breach charge, impact grenade, gadget) on a wall,
 *  - the largest floor hole, from above.
 * Frames are the engine canvas only (no HUD), with player names hidden and without outlines, name tags or aim
 * indicators. They contain real map geometry: keep them local (never commit them).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_SHOTS_OUT=<dir>]
 *   bun run --cwd apps/desktop e2e 134-hole-edges.spec.ts
 *
 * Output: R6_SHOTS_OUT or %TEMP%\r6-e2e\134: <case>-<view>-<off|on>.png, evidence.json, console.txt.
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

interface Hole {
  t: number;
  target?: string;
  pos: Vec3;
  normal?: Vec3;
  cause?: string;
  radius?: number;
}

interface Summary {
  loaded: boolean;
  list: {
    uid?: string;
    kind: string;
    procedural: boolean;
    holes: number;
    state?: string;
    coverage?: number;
  }[];
}

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** The densest `win` s burst of a list of holes. */
function burst(l: Hole[], win = 8): Hole[] {
  const s = [...l].sort((a, b) => a.t - b.t);
  let best: Hole[] = [];
  for (let i = 0; i < s.length; i++) {
    const w = s.filter((h) => h.t >= s[i].t && h.t <= s[i].t + win);
    if (w.length > best.length) best = w;
  }
  return best;
}

test('real-data hole edges, before / after', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '134');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');
  const evidence: Record<string, unknown> = { round: path.basename(ROUND), cases: [] as unknown[] };
  const save = () => fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));
  const shaderErrors: string[] = [];

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-shots-134-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
    render: { outlines: false },
    // the canvas alone: no HUD over it
    hud: {
      elements: {
        nameTags: false,
        aimIndicators: false,
        topBar: false,
        killFeed: false,
        casterCards: false,
        minimap: false,
        fpvHud: false,
        controlBar: false,
        crosshair: false,
      },
    },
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
  page.on('console', (m) => {
    const t = m.text();
    log(`[${m.type()}] ${t}`);
    if (/Shader Error|could not link|link failed|VALIDATE_STATUS false/i.test(t))
      shaderErrors.push(t.slice(0, 300));
  });
  await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});

  try {
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 1000 },
    );
    await page.waitForTimeout(6000); // textures stream in
    await hook(page, 'optics.enabled', false).catch(() => undefined);

    const summary = () => hook<Summary>(page, 'destruction');
    const seek = async (t: number, ms = 1500) => {
      await call(page, 'playbackControl', 'seek', t);
      await page.waitForTimeout(ms);
    };
    const round = await call<{ duration: number } | null>(page, 'playbackControl', 'round');
    await seek((round?.duration ?? 200) - 1, 3000);
    const end = await summary();
    expect(end.loaded).toBe(true);

    const holes = (await page.evaluate(() => {
      const r = (
        window.__r6test?.call('playbackControl') as { round: () => { events: unknown[] } } | undefined
      )?.round() ?? { events: [] };
      return (r.events as Record<string, unknown>[])
        .filter((e) => e.kind === 'destruction' && e.action === 'hole' && e.pos)
        .map((e) => ({
          t: e.t,
          target: e.target,
          pos: e.pos,
          normal: e.normal,
          cause: e.cause,
          radius: e.radius,
        }));
    })) as Hole[];
    const causes: Record<string, number> = {};
    for (const h of holes) causes[h.cause ?? 'none'] = (causes[h.cause ?? 'none'] ?? 0) + 1;
    evidence.causes = causes;
    save();

    const walls = new Set(
      end.list.filter((s) => s.kind === 'wall' && s.procedural && s.holes > 0).map((s) => s.uid),
    );
    const floors = new Set(end.list.filter((s) => s.kind === 'floor' && s.holes > 0).map((s) => s.uid));
    const onWall = (h: Hole) =>
      !!h.target && walls.has(h.target) && !!h.normal && Math.abs(h.normal[2]) < 0.3;
    /** Bursts of holes of these causes and radii, per surface, densest first. */
    const bursts = (cs: string[], rMax: number, pick: (h: Hole) => boolean): Hole[][] => {
      const by = new Map<string, Hole[]>();
      for (const h of holes) {
        if (!pick(h) || !cs.includes(h.cause ?? '') || (h.radius ?? 0) > rMax) continue;
        const l = by.get(h.target as string) ?? [];
        l.push(h);
        by.set(h.target as string, l);
      }
      return [...by.values()].map((l) => burst(l, 8)).sort((a, b) => b.length - a.length);
    };
    const onFloor = (h: Hole) => !!h.target && floors.has(h.target);
    const cases: { name: string; lists: Hole[][]; dist: number; floor?: boolean }[] = [
      { name: 'bullet', lists: bursts(['bullet'], 1, onWall), dist: 1.0 },
      { name: 'shotgun', lists: bursts(['shotgun'], 1, onWall), dist: 1.3 },
      { name: 'melee', lists: bursts(['melee'], 1, onWall), dist: 1.8 },
      // single blasts, largest first, that leave the wall standing
      {
        name: 'blast',
        lists: holes
          .filter((h) => onWall(h) && ['breach', 'explosion'].includes(h.cause ?? '') && (h.radius ?? 0) <= 1)
          .sort((a, b) => (b.radius ?? 0) - (a.radius ?? 0))
          .map((h) => [h]),
        dist: 2.2,
      },
      {
        name: 'floor',
        lists: holes
          .filter((h) => onFloor(h) && (h.radius ?? 0) <= 1)
          .sort((a, b) => (b.radius ?? 0) - (a.radius ?? 0))
          .map((h) => [h]),
        dist: 2.4,
        floor: true,
      },
    ];

    await call(page, 'playbackControl', 'setCameraMode', 'free');
    await page.waitForTimeout(500);
    const canvas = page.locator('[data-testid="engine-canvas"]');
    /** Free distance from `centre` along `dir` (the room the hole opens into), capped at `far`. */
    const free = async (centre: Vec3, dir: Vec3, far: number) => {
      const d = norm(dir);
      const hit = await hook<{ distance: number } | null>(
        page,
        'engine.raycast',
        add(centre, d, 0.12),
        d,
        far,
      );
      return hit ? hit.distance + 0.12 : far;
    };
    const aim = async (centre: Vec3, dir: Vec3, dist: number) => {
      const len = Math.max(0.45, Math.min(dist, (await free(centre, dir, dist + 0.3)) - 0.2));
      await hook(page, 'engine.setCamera', { eye: add(centre, norm(dir), len), target: centre, fovDeg: 55 });
    };
    const variants = (process.env.R6_134_VARIANTS ?? 'off,on').split(',');
    for (const c of cases) {
      const row: Record<string, unknown> = { name: c.name, candidates: c.lists.length };
      (evidence.cases as unknown[]).push(row);
      save();
      // the first candidate whose surface still stands (holes, not removed) a little after its last hole
      let list: Hole[] | null = null;
      let tAfter = 0;
      for (const l of c.lists.slice(0, 8)) {
        tAfter = Math.max(...l.map((h) => h.t)) + 3;
        await seek(tAfter, 1200);
        const st = (await summary()).list.find((s) => s.uid === l[0].target) as
          | { state?: string; coverage?: number }
          | undefined;
        if (st?.state === 'holes' && (st.coverage ?? 0) < 0.6) {
          list = l;
          break;
        }
      }
      if (!list) continue;
      const centre: Vec3 = [0, 1, 2].map(
        (a) => (list as Hole[]).reduce((s, h) => s + h.pos[a], 0) / (list as Hole[]).length,
      ) as Vec3;
      let n = c.floor ? ([0, 0, 1] as Vec3) : norm(list[0].normal as Vec3);
      // look from the side with the most room
      if (!c.floor && (await free(centre, [-n[0], -n[1], -n[2]], 4)) > (await free(centre, n, 4)))
        n = [-n[0], -n[1], -n[2]];
      const side = c.floor ? ([1, 0, 0] as Vec3) : norm(cross([0, 0, 1], n));
      Object.assign(row, {
        holes: list.length,
        t: tAfter,
        target: list[0].target,
        causes: [...new Set(list.map((h) => h.cause))],
        radii: [...new Set(list.map((h) => h.radius))],
      });
      const views: [string, Vec3][] = c.floor
        ? [
            ['above', [0.3, 0.2, 1]],
            ['below', [0.25, 0.2, -1]],
          ]
        : [
            ['front', add(n, [0, 0, 0.08])],
            ['angle', add(add(n, side, 1.1), [0, 0, 0.15])],
            ['back', add([-n[0], -n[1], -n[2]], side, 0.4)],
          ];
      await seek(tAfter, 2500);
      row.rubble = ((await summary()) as unknown as { rubble?: unknown }).rubble ?? null;
      for (const [view, dir] of views) {
        await aim(centre, dir, c.dist);
        for (const v of variants) {
          await hook(page, 'engine.experiment', { holeEdges: v === 'on' });
          await page.waitForTimeout(700);
          await canvas.screenshot({ path: path.join(out, `${c.name}-${view}-${v}.png`) });
        }
      }
    }
    await hook(page, 'engine.experiment', { reset: true });
    await hook(page, 'engine.setCamera', null);
    evidence.shaderErrors = shaderErrors;
    save();
    expect(shaderErrors).toEqual([]);
    log(`shots in ${out}`);
  } finally {
    save();
    await app.close();
  }
});
