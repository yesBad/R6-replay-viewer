/**
 * Unit 35 (destruction render) e2e on the mock scene + mock round (paused, free camera):
 *  - soft wall: intact (55 s) → bullet holes + shotgun (59 s) → melee rotation hole (62 s) → breach (67 s);
 *  - hatch blown open (91 s), floor melee holes (93 s) seen from 2F;
 *  - barricade A (map barricade, aliased from the replay entity): intact → planks mid-fall → settled;
 *  - barricade B (replay entity only → placeholder model unless a provider is registered): spawn → break;
 *  - cabinet (prop with 12 pieces): intact → mid-fall (143.2 s) → settled (147 s);
 *  - seek back to 40 s: everything intact again; a short live play matches a fresh seek;
 *  - `engine.raycast` passes through the breach hole after 66 s and is blocked before.
 * Screenshots: e2e/artifacts/35-destruction-render/*.png (copied with evidence.json to %TEMP%\r6-e2e\35).
 */
import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

type Vec3 = [number, number, number];
interface Pose {
  eye: Vec3;
  target: Vec3;
  fovDeg?: number;
}
interface Subject {
  subject: number;
  uid?: string;
  entityId?: string;
  kind: string;
  state: string;
  holes: number;
  coverage?: number;
  tBreak?: number;
  piecesShown?: number;
  piecesFlying?: number;
}
interface Summary {
  t: number;
  loaded: boolean;
  source: string;
  objects: number;
  subjects: number;
  elements: number;
  counts: Record<string, number>;
  events: { events: number; unresolved: number; byPosition: number; synthetic: number; melee: number };
  melee: { upToNow: number; total: number; hits: number };
  pieces: { shown: number; flying: number; landed: number };
  atlas: { tiles: number; overflow: number };
  chunks: { destruction: number; pieces: number; drawnPieces: number };
  patch: { vertex: boolean; fragment: boolean } | null;
  list: Subject[];
  barricades: { entityId: string; source: string; visible: boolean; frame: unknown }[];
}

const SLUG = '35-destruction-render';
const OUT = scratchDir('35');
const evidence: Record<string, unknown> = {};

const UID = { wall: '9100001', floor: '9100002', hatch: '9100003', barricade: '9100004', cabinet: '9100005' };
const ENTITY_B = '4027338753';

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

const frames = (page: Page, n = 4) =>
  page.evaluate(
    (k) =>
      new Promise<void>((res) => {
        let i = 0;
        const step = () => (++i >= k ? res() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    n,
  );

/** Call a playback action (play / pause / seek / setCameraMode …). */
const ctl = (page: Page, method: string, ...args: unknown[]) =>
  page.evaluate(
    ({ method, args }) => {
      const c = window.__r6test?.call('playbackControl') as
        | Record<string, (...a: unknown[]) => unknown>
        | undefined;
      c?.[method]?.(...args);
    },
    { method, args },
  );

const destruction = (page: Page) => page.evaluate(() => window.__r6test?.call('destruction') as Summary);

/** Pause, seek and let a few frames run; `exact` = the playhead must land on t (false: clamped to the round). */
async function seek(page: Page, t: number, exact = true): Promise<Summary> {
  await page.evaluate((tt) => {
    const c = window.__r6test?.call('playbackControl') as { pause(): void; seek(t: number): void };
    c.pause();
    c.seek(tt);
  }, t);
  await frames(page, 6);
  const s = await destruction(page);
  if (exact) expect(s.t).toBeCloseTo(t, 3);
  return s;
}

async function pose(page: Page, p: Pose): Promise<void> {
  await hook(page, 'engine.setCamera', p);
  await page.waitForTimeout(250);
}

async function snap(page: Page, name: string): Promise<void> {
  await frames(page, 3);
  expect(await canvasNonBlank(page), name).toBe(true);
  const file = await shot(page, SLUG, name);
  copyFileSync(file, path.join(OUT, `${name}.png`));
}

const sub = (s: Summary, uid: string) => {
  const x = s.list.find((e) => e.uid === uid);
  if (!x) throw new Error(`subject ${uid} not in the summary`);
  return x;
};
const ent = (s: Summary, id: string) => {
  const b = s.barricades.find((x) => x.entityId === id);
  return {
    ...s.list.find((x) => x.entityId === id),
    visible: b?.visible,
    source: b?.source,
    frame: b?.frame,
  };
};

const POSES: Record<string, Pose> = {
  wall: { eye: [-3.6, 7.0, 1.5], target: [0, 7.0, 1.3], fovDeg: 80 },
  wallAngle: { eye: [-2.2, 3.2, 1.4], target: [0, 6.0, 1.2], fovDeg: 75 },
  hatch: { eye: [-10.5, -2.6, 5.6], target: [-10.8, -6.3, 3.4], fovDeg: 75 },
  barricadeA: { eye: [-19.5, 8.0, 1.6], target: [-14.85, 8.0, 1.1], fovDeg: 70 },
  barricadeB: { eye: [-19.5, 0.0, 1.6], target: [-14.85, 0.0, 1.1], fovDeg: 70 },
  cabinet: { eye: [9.8, 6.2, 5.6], target: [13.0, 2.6, 3.9], fovDeg: 70 },
};

test('destruction: holes, breaks, barricades, seek both ways, raycasts through holes', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'free',
    paused: true,
    seek: 40,
  });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    await expect.poll(async () => (await destruction(page))?.loaded, { timeout: 30_000 }).toBe(true);
    // under the loading screen the engine ticks a few times a second (unit 98): seek once it is gone
    await expect(page.getByTestId('player-screen')).toHaveAttribute('data-ready', 'true', {
      timeout: 120_000,
    });
    const s40 = await seek(page, 40);
    expect(s40.source).toBe('manifest');
    expect(s40.objects).toBe(5);
    expect(s40.events.unresolved).toBe(0);
    expect(s40.patch).toEqual({ vertex: true, fragment: true });
    expect(s40.pieces.shown).toBe(0);
    evidence.initial = s40;

    // ── soft wall ──
    await pose(page, POSES.wall);
    const s55 = await seek(page, 55);
    expect(sub(s55, UID.wall).state).toBe('intact');
    await snap(page, '01-wall-55-intact');
    // ray through where the breach will be: blocked by the wall (x = −0.15) before 66 s
    const from: Vec3 = [-2, 5.3, 1.1];
    const blocked = await hook<{ distance: number } | null>(page, 'engine.raycast', from, [1, 0, 0], 12);
    expect(blocked?.distance).toBeGreaterThan(1.7);
    expect(blocked?.distance).toBeLessThan(2.0);

    const s59 = await seek(page, 59);
    expect(sub(s59, UID.wall)).toMatchObject({ state: 'holes', holes: 15 });
    await snap(page, '02-wall-59-bullets-shotgun');
    const s62 = await seek(page, 62);
    expect(sub(s62, UID.wall).holes).toBe(18);
    expect(s62.melee.upToNow).toBeGreaterThanOrEqual(6);
    await snap(page, '03-wall-62-melee-rotation');
    const s67 = await seek(page, 67);
    const wall67 = sub(s67, UID.wall);
    expect(wall67.holes).toBe(19);
    expect(wall67.coverage).toBeGreaterThan(0.05);
    await snap(page, '04-wall-67-breach');
    await pose(page, POSES.wallAngle);
    await snap(page, '05-wall-67-breach-angle');
    const through = await hook<{ distance: number } | null>(page, 'engine.raycast', from, [1, 0, 0], 12);
    expect(
      through === null || through.distance > 2.2,
      `ray through the breach: ${JSON.stringify(through)}`,
    ).toBe(true);
    // beside the holes the wall still blocks
    const beside = await hook<{ distance: number } | null>(
      page,
      'engine.raycast',
      [-2, 4.3, 2.8],
      [1, 0, 0],
      12,
    );
    expect(beside?.distance).toBeLessThan(2.0);
    evidence.wall = {
      s55: sub(s55, UID.wall),
      s59: sub(s59, UID.wall),
      s62: sub(s62, UID.wall),
      s67: wall67,
    };
    evidence.raycast = { from, blocked, through, beside };

    // ── barricade B (replay entity, provider / placeholder model) ──
    await pose(page, POSES.barricadeB);
    const b50 = await seek(page, 50);
    expect(ent(b50, ENTITY_B)).toMatchObject({ state: 'intact', visible: true, source: 'placeholder' });
    await snap(page, '06-barricadeB-50-intact');
    const b508 = await seek(page, 50.8);
    expect(ent(b508, ENTITY_B)).toMatchObject({ state: 'broken', visible: false, tBreak: 50.6 });
    await snap(page, '07-barricadeB-50.8-breaking');
    const b55 = await seek(page, 55);
    await snap(page, '08-barricadeB-55-settled');
    evidence.barricadeB = { b50: ent(b50, ENTITY_B), b508: ent(b508, ENTITY_B), b55: ent(b55, ENTITY_B) };

    // ── barricade A (map barricade) ──
    await pose(page, POSES.barricadeA);
    const a63 = await seek(page, 63.9);
    expect(sub(a63, UID.barricade).state).toBe('intact');
    await snap(page, '09-barricadeA-63.9-intact');
    const a64 = await seek(page, 64.25);
    expect(sub(a64, UID.barricade)).toMatchObject({ state: 'broken', tBreak: 64, piecesShown: 6 });
    await snap(page, '10-barricadeA-64.25-mid-fall');
    const a70 = await seek(page, 70.5);
    expect(sub(a70, UID.barricade).state).toBe('broken');
    await snap(page, '11-barricadeA-70.5-fading');
    evidence.barricadeA = {
      a63: sub(a63, UID.barricade),
      a64: sub(a64, UID.barricade),
      a70: sub(a70, UID.barricade),
    };

    // ── hatch + floor (2F) ──
    await pose(page, POSES.hatch);
    const h89 = await seek(page, 89);
    expect(sub(h89, UID.hatch).state).toBe('intact');
    await snap(page, '12-hatch-89-intact');
    const h91 = await seek(page, 91);
    expect(sub(h91, UID.hatch).state).toBe('removed');
    await snap(page, '13-hatch-91-open');
    const down = await hook<{ point: Vec3 } | null>(page, 'engine.raycast', [-10.5, -6.5, 5], [0, 0, -1], 12);
    expect(down?.point[2]).toBeLessThan(1);
    const h93 = await seek(page, 93);
    expect(sub(h93, UID.floor).holes).toBe(2);
    await snap(page, '14-floor-93-melee-holes');
    evidence.hatch = {
      h89: sub(h89, UID.hatch),
      h91: sub(h91, UID.hatch),
      floor93: sub(h93, UID.floor),
      down,
    };

    // ── cabinet (prop with pieces) ──
    await pose(page, POSES.cabinet);
    const c142 = await seek(page, 142.9);
    expect(sub(c142, UID.cabinet)).toMatchObject({ state: 'intact', piecesShown: 0 });
    await snap(page, '15-cabinet-142.9-intact');
    const c143 = await seek(page, 143.2);
    expect(sub(c143, UID.cabinet)).toMatchObject({ state: 'broken', piecesShown: 12, tBreak: 143 });
    expect(c143.chunks.drawnPieces).toBeGreaterThan(0);
    await snap(page, '16-cabinet-143.2-mid-fall');
    const c147 = await seek(page, 147);
    await snap(page, '17-cabinet-147-settled');
    evidence.cabinet = {
      c142: sub(c142, UID.cabinet),
      c143: sub(c143, UID.cabinet),
      c147: sub(c147, UID.cabinet),
    };

    // ── seek back: intact again ──
    const back = await seek(page, 40);
    for (const x of back.list) expect(x.state, `${x.uid ?? x.entityId} at 40 s`).toMatch(/intact|unspawned/);
    expect(back.pieces.shown).toBe(0);
    expect(back.chunks.drawnPieces).toBe(0);
    await pose(page, POSES.wall);
    await snap(page, '18-wall-40-seek-back-intact');
    await pose(page, POSES.cabinet);
    await snap(page, '19-cabinet-40-seek-back-intact');
    const ray40 = await hook<{ distance: number } | null>(page, 'engine.raycast', from, [1, 0, 0], 12);
    expect(ray40?.distance).toBeLessThan(2.0);
    evidence.back = { summary: back, ray40 };

    // ── live play across 55.9 → ~57.5 s matches a fresh seek to the same time ──
    await seek(page, 55.9);
    await ctl(page, 'play');
    await page.waitForTimeout(1500);
    await ctl(page, 'pause');
    await frames(page, 3);
    const played = await destruction(page);
    const reseek = await seek(page, played.t);
    expect(sub(played, UID.wall).holes).toBeGreaterThan(0);
    expect(played.list).toEqual(reseek.list);
    evidence.play = { t: played.t, wall: sub(played, UID.wall) };

    // back to the start and forward again in one jump
    const fwd = await seek(page, 200);
    expect(sub(fwd, UID.wall).holes).toBe(19);
    expect(sub(fwd, UID.hatch).state).toBe('removed');
    expect(sub(fwd, UID.cabinet).state).toBe('broken');
    evidence.final = fwd;

    const st = (await page.evaluate(() => window.__r6test?.call('engine'))) as {
      fps: number;
      drawCalls: number;
    };
    evidence.engine = st;
    expectNoConsoleErrors(app);
  } finally {
    writeFileSync(path.join(OUT, 'evidence.json'), JSON.stringify(evidence, null, 2));
    await app.close();
  }
});

/**
 * Camera pose on a replay barricade: from the side (±normal, ±normal±right) with the clearest line of
 * sight, found by a ray from just off the barricade towards each candidate eye.
 */
async function barricadeView(page: Page, entityId: string, fallback: Vec3): Promise<Pose> {
  const s = await destruction(page);
  const slot = s.barricades.find((x) => x.entityId === entityId) as
    | { frame?: { base: Vec3; normal: Vec3; right: Vec3 } }
    | undefined;
  const n = slot?.frame?.normal ?? [0, 1, 0];
  const r = slot?.frame?.right ?? [1, 0, 0];
  const base = slot?.frame?.base ?? fallback;
  const target: Vec3 = [base[0], base[1], base[2] + 1.1];
  let best = { clear: -1, dir: [-n[0], -n[1], 0] as Vec3 };
  for (const dir of [
    [-n[0], -n[1], 0],
    [n[0], n[1], 0],
    [-n[0] - r[0], -n[1] - r[1], 0],
    [n[0] + r[0], n[1] + r[1], 0],
  ] as Vec3[]) {
    const l = Math.hypot(dir[0], dir[1]) || 1;
    const u: Vec3 = [(dir[0] / l) * 3.5, (dir[1] / l) * 3.5, 0.5];
    const ul = Math.hypot(...u);
    const ud: Vec3 = [u[0] / ul, u[1] / ul, u[2] / ul];
    const from: Vec3 = [target[0] + ud[0] * 0.3, target[1] + ud[1] * 0.3, target[2] + ud[2] * 0.3];
    const hit = await hook<{ distance: number } | null>(page, 'engine.raycast', from, ud, ul);
    const clear = hit ? hit.distance : ul;
    if (clear > best.clear) best = { clear, dir: [dir[0] / l, dir[1] / l, 0] };
    if (!hit) break;
  }
  const d = Math.max(1.2, Math.min(3.5, best.clear));
  return {
    eye: [target[0] + best.dir[0] * d, target[1] + best.dir[1] * d, target[2] + (0.5 * d) / 3.5],
    target,
    fovDeg: 75,
  };
}

/**
 * Real data (R6_REAL=1 + R6_SHOTS_ROUND [+ R6_SHOTS_CACHE]): breakable stats of the real map scene, the
 * destruction state the real round produces, frame rate while playing, and replay barricades before /
 * after their despawn. Evidence only goes to %TEMP%\r6-e2e\35\real (nothing from it is committed).
 */
test('real round: breakables, barricades and frame rate', async () => {
  const REAL = process.env.R6_REAL === '1';
  const ROUND = process.env.R6_SHOTS_ROUND ?? '';
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  test.setTimeout(1_200_000);
  const fs = await import('node:fs');
  const os = await import('node:os');
  const out = path.join(OUT, 'real');
  fs.mkdirSync(out, { recursive: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-35-'));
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
  const real: Record<string, unknown> = {};
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await expect
      .poll(
        () =>
          page
            .evaluate(
              () =>
                !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
                (window.__r6test?.isReady('playback') ?? false) &&
                (window.__r6test?.isReady('map') ?? false),
            )
            .catch(() => false),
        { timeout: 600_000, intervals: [1500] },
      )
      .toBe(true);
    await expect.poll(async () => (await destruction(page))?.loaded, { timeout: 60_000 }).toBe(true);
    const map = await hook<{ breakables?: Record<string, unknown>; instances?: number }>(page, 'engine.map');
    real.mapBreakables = map?.breakables;
    real.instances = map?.instances;
    const s60 = await seek(page, 60);
    real.at60 = { ...s60, list: s60.list.slice(0, 40) };
    await ctl(page, 'setCameraMode', 'follow3p');
    await page.waitForTimeout(1500);
    // frame rate while playing 6 s from 60 s (rAF-paced) + an uncapped bench
    await hook(page, 'engine.resetFps');
    await ctl(page, 'play');
    await page.waitForTimeout(6000);
    const playing = (await page.evaluate(() => window.__r6test?.call('engine'))) as Record<string, unknown>;
    await ctl(page, 'pause');
    real.playing = {
      fps: playing.fps,
      fpsAvg: playing.fpsAvg,
      drawCalls: playing.drawCalls,
      triangles: playing.triangles,
    };
    real.bench = await hook(page, 'engine.bench', { frames: 120 });
    // the whole round folded at its end, and back
    const end = await seek(page, 10_000, false);
    real.endT = end.t;
    real.atEnd = {
      counts: end.counts,
      events: end.events,
      melee: end.melee,
      pieces: end.pieces,
      atlas: end.atlas,
      chunks: end.chunks,
      barricades: end.barricades.length,
      patch: end.patch,
    };
    const back = await seek(page, 1);
    real.back = { counts: back.counts, pieces: back.pieces };
    // replay barricades: before and after their despawn
    const round = await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as
        | {
            round(): {
              misc?: {
                kind: string;
                t: number;
                entityId?: string;
                pos?: number[];
                data?: Record<string, unknown>;
              }[];
              events: { kind: string }[];
            } | null;
          }
        | undefined;
      const r = c?.round();
      return {
        barricades: (r?.misc ?? [])
          .filter((m) => m.kind === 'barricade')
          .map((m) => ({ t: m.t, pos: m.pos, despawn: m.data?.despawn, entityId: String(m.entityId) })),
        destructionEvents: (r?.events ?? []).filter((e) => e.kind === 'destruction').length,
        meleeEvents: (r?.events ?? []).filter((e) => e.kind === 'melee').length,
      };
    });
    real.round = {
      barricades: round.barricades.length,
      destructionEvents: round.destructionEvents,
      meleeEvents: round.meleeEvents,
    };
    // one fully fitted (floor, jambs, header) intact barricade at 60 s
    await seek(page, 60);
    const at60 = await destruction(page);
    const fitted = at60.barricades.find((x) => {
      const f = (x.frame as { fitted?: Record<string, boolean> } | undefined)?.fitted;
      return x.visible && f?.floor && f.jambs && f.header;
    });
    if (fitted) {
      await ctl(page, 'setCameraMode', 'free');
      await pose(page, await barricadeView(page, fitted.entityId, [0, 0, 0]));
      await frames(page, 4);
      await page.screenshot({ path: path.join(out, 'barricade-fitted-60.png') });
    }
    const withDespawn = round.barricades.filter((b) => typeof b.despawn === 'number' && b.pos);
    for (const [i, b] of withDespawn.slice(0, 2).entries()) {
      const p = b.pos as Vec3;
      const tD = b.despawn as number;
      await ctl(page, 'setCameraMode', 'free');
      let view: Pose | null = null;
      for (const [tag, t] of [
        ['before', Math.max(b.t + 1, tD - 1)],
        ['after', tD + 0.3],
        ['settled', tD + 4],
      ] as const) {
        await seek(page, t);
        view ??= await barricadeView(page, b.entityId, p);
        await pose(page, view);
        await frames(page, 4);
        await page.screenshot({ path: path.join(out, `barricade${i}-${tag}.png`) });
      }
    }
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(real, null, 2));
    await app.close();
  }
});

/**
 * Budget check: the synthetic stress scene (~20k instances / ~11M tris) plus a TEST-ONLY breakables table
 * (`engine.loadStress({ breakables: 1 })`: 2.5k breakables, ~25k pre-fractured pieces) and TEST-ONLY
 * synthetic destruction (`destruction.stress`: every prop broken, half the surfaces holed). Frame rate
 * intact, mid-flight (every piece flying) and settled.
 */
test('stress: 2.5k breakables / ~25k pieces hold the frame rate', async () => {
  test.setTimeout(400_000);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'free',
    paused: true,
    seek: 40,
  });
  const { page } = app;
  const out: Record<string, unknown> = {};
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    const loaded = await hook<{ breakables?: Record<string, number> } | null>(page, 'engine.loadStress', {
      breakables: 1,
      objects: 2500,
      pieces: 26,
    });
    out.breakables = loaded?.breakables;
    expect(loaded?.breakables?.objects).toBeGreaterThanOrEqual(2400);
    expect(loaded?.breakables?.pieces).toBeGreaterThanOrEqual(20_000);
    await expect
      .poll(async () => (await destruction(page))?.objects, { timeout: 30_000 })
      .toBeGreaterThan(2000);
    const inside: Pose = { eye: [3, -2, 5.2], target: [30, 18, 4.6], fovDeg: 80 };
    const aerial: Pose = { eye: [-130, -110, 75], target: [0, 0, 4], fovDeg: 70 };
    const measure = async (name: string) => {
      const res: Record<string, unknown> = {};
      for (const [view, p] of [
        ['inside', inside],
        ['aerial', aerial],
      ] as const) {
        await pose(page, p);
        await page.waitForTimeout(1200);
        await hook(page, 'engine.resetFps');
        await page.waitForTimeout(3000);
        const st = (await page.evaluate(() => window.__r6test?.call('engine'))) as Record<string, number>;
        const bench = await hook<Record<string, number>>(page, 'engine.bench', { frames: 120 });
        await snap(page, `stress-${name}-${view}`);
        res[view] = { fpsAvg: st.fpsAvg, drawCalls: st.drawCalls, triangles: st.triangles, bench };
      }
      return res;
    };
    out.intact = await measure('1-intact');
    const ev = await hook<{ events: number } | null>(page, 'destruction.stress', { t: 40.05 });
    out.events = ev?.events;
    const mid = await seek(page, 40.35);
    out.midSummary = { counts: mid.counts, pieces: mid.pieces, atlas: mid.atlas, chunks: mid.chunks };
    expect(mid.pieces.flying).toBeGreaterThanOrEqual(20_000);
    out.midFlight = await measure('2-mid-flight');
    const settled = await seek(page, 46);
    out.settledSummary = { counts: settled.counts, pieces: settled.pieces, chunks: settled.chunks };
    expect(settled.pieces.flying).toBe(0);
    expect(settled.pieces.landed).toBe(mid.pieces.shown);
    out.settled = await measure('3-settled');
    const back = await seek(page, 40);
    expect(back.pieces.shown).toBe(0);
    expectNoConsoleErrors(app);
  } finally {
    writeFileSync(path.join(OUT, 'stress.json'), JSON.stringify(out, null, 2));
    await app.close();
  }
});
