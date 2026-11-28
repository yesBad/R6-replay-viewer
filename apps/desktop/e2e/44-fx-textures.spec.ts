/**
 * Unit 44 (fx textures): the game's own particle sprites (fx library in the asset cache) in place of unit
 * 42's procedural atlas, and impact puffs by surface. Based on 42-fx.spec.ts.
 *
 *  - mock: no library is written under R6_MOCK, so the procedural sprites are used (`fx.sprites.source`);
 *    impact puffs injected on each surface family show the surface colours and the sparks on metal.
 *  - real (R6_REAL=1, R6_SHOTS_ROUND = a .rec, R6_FXTEX_CACHE = your own copy of the seed cache): the same
 *    effects framed twice, first without a library ("before": procedural), then after building the
 *    library into that cache with the forge CLI ("after": game sprites).
 *
 * Screenshots: %TEMP%\r6-e2e\44\mock\*.png and %TEMP%\r6-e2e\44\real\{before,after}\*.png.
 */
import { execFileSync } from 'node:child_process';
import fs, { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

type Vec3 = [number, number, number];

interface FxStats {
  events: number;
  counts: Record<string, number>;
  active: Record<string, number>;
  particles: number;
  dropped: number;
  lights: number;
  overlay: { smoke: number; blind: number };
  atlasDone: boolean;
  frameMs: number;
  checksum: string;
  sprites: { source: 'game' | 'procedural' | 'loading'; count: number; cells: number; keys: string[] };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(process.env.TEMP ?? tmpdir(), 'r6-e2e', '44');
const SURFACES = ['dust', 'wood', 'metal', 'glass', 'dirt', 'plaster', 'foliage', 'water', 'snow'];

async function snap(page: Page, name: string): Promise<void> {
  const file = path.join(ROOT, name.includes('/') ? '' : 'mock', `${name}.png`);
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file });
}

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return (await page.evaluate(
    async ({ n, a }) => {
      const f = window.__r6test?.hooks[n] as unknown as ((...x: unknown[]) => unknown) | undefined;
      if (!f) throw new Error(`no test hook ${n}`);
      return await f(...a);
    },
    { n: name, a: args },
  )) as T;
}

const fx = (page: Page) => hook<FxStats>(page, 'fx');

async function frames(page: Page, n = 3): Promise<void> {
  await page.evaluate(
    (k) =>
      new Promise<void>((res) => {
        let i = 0;
        const step = () => (++i >= k ? res() : requestAnimationFrame(step));
        requestAnimationFrame(step);
      }),
    n,
  );
}

async function seek(page: Page, t: number): Promise<FxStats> {
  await page.evaluate((tt) => {
    const c = window.__r6test?.call('playbackControl') as { pause(): void; seek(t: number): void };
    c.pause();
    c.seek(tt);
  }, t);
  await frames(page, 4);
  await page.waitForTimeout(120);
  return fx(page);
}

async function camera(page: Page, pose: { eye: Vec3; target: Vec3; fovDeg?: number } | null): Promise<void> {
  await hook(page, 'engine.setCamera', pose ? { fovDeg: 70, ...pose } : null);
  await frames(page, 2);
}

async function control(page: Page, fn: string, arg: unknown): Promise<void> {
  await page.evaluate(
    ({ f, a }) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (x: unknown) => void>;
      c[f](a);
    },
    { f: fn, a: arg },
  );
  await page.waitForTimeout(500);
}

test('mock: procedural fallback without a library; impact puffs differ by surface, sparks on metal', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 59,
    view: 'follow3p',
  });
  const page = app.page;
  try {
    for (const f of ['engine', 'map', 'camera', 'characters', 'fx']) await waitForFeature(page, f);
    await page.waitForTimeout(500);
    const s0 = await fx(page);
    expect(s0.atlasDone).toBe(true);
    expect(s0.sprites.source).toBe('procedural');

    // the mock round's own impacts still live at these times (DURATION.impactPuff 1.6 s since unit 50)
    const own: Record<string, number> = {};
    for (const t of [50.03, 50.08, 50.2]) own[t] = (await seek(page, t)).active.impactPuff ?? 0;

    // one impact per surface family, in a row on the 1F floor, normals up
    await hook(
      page,
      'fx.inject',
      SURFACES.map((surface, i) => ({
        kind: 'impactPuff',
        t: 50,
        pos: [-8 + i * 1.0, 0, 0.05],
        normal: [0, 0, 1],
        surface,
      })),
    );
    await camera(page, { eye: [-4, -3.2, 1.1], target: [-4, 0, 0.2], fovDeg: 75 });
    const sums: Record<string, string> = {};
    for (const t of [50.03, 50.08, 50.2]) {
      const s = await seek(page, t);
      sums[t] = s.checksum;
      expect(s.active.impactPuff, `t=${t}`).toBe(SURFACES.length + own[t]);
      await snap(page, `impacts-procedural-${t.toFixed(2)}`);
    }
    // metal adds spark layers: more particles than the same impacts without metal
    await hook(page, 'fx.clear');
    await hook(
      page,
      'fx.inject',
      SURFACES.filter((x) => x !== 'metal').map((surface, i) => ({
        kind: 'impactPuff',
        t: 50,
        pos: [-8 + i * 1.0, 0, 0.05],
        normal: [0, 0, 1],
        surface,
      })),
    );
    const noMetal = await seek(page, 50.08);
    await hook(page, 'fx.clear');
    await hook(page, 'fx.inject', [
      { kind: 'impactPuff', t: 50, pos: [-4, 0, 0.05], normal: [0, 0, 1], surface: 'metal' },
    ]);
    const metal = await seek(page, 50.08);
    await snap(page, 'impact-metal-procedural-50.08');
    console.log(
      `[44] particles: 8 non-metal impacts ${noMetal.particles}, one metal impact ${metal.particles}`,
    );
    expect(metal.particles).toBeGreaterThan(noMetal.particles / 8);
    expect(await canvasNonBlank(page)).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real data (R6_REAL=1) ──

interface RealEvent {
  id: number;
  kind: string;
  t: number;
  end: number;
  pos: Vec3;
  span: number;
  source: string;
  player?: number;
  surface?: string;
}

const ORDER = [
  'smoke',
  'frag',
  'impact',
  'stun',
  'breach',
  'hardBreach',
  'nitro',
  'claymore',
  'emp',
  'gas',
  'fire',
  'fireSpan',
  'thermite',
  'flashPop',
  'cluster',
  'debris',
  'blood',
];
const CLOUDS = new Set(['smoke', 'gas', 'microSmoke']);
const SMALL = new Set(['impactPuff', 'blood', 'sparks']);

function agesFor(e: RealEvent): number[] {
  if (CLOUDS.has(e.kind)) return [0.5, 3, 9];
  if (SMALL.has(e.kind)) return [0.04, 0.12, 0.3];
  if (e.span > 0) return [0.3, Math.min(e.span * 0.5, 4)];
  return [0.03, 0.15, 0.6, 2.5];
}

/** Effects to frame: one of each big kind, then impacts on as many surfaces as the round has (≤ 8). */
function pick(events: RealEvent[]): RealEvent[] {
  const out: RealEvent[] = [];
  for (const k of ORDER) {
    const of = events.filter((e) => e.kind === k);
    if (of.length) out.push(of[Math.floor(of.length / 2)]);
  }
  const imp = events.filter((e) => e.kind === 'impactPuff');
  const bySurface = new Map<string, RealEvent[]>();
  for (const e of imp) {
    const s = e.surface ?? 'dust';
    bySurface.set(s, [...(bySurface.get(s) ?? []), e]);
  }
  for (const [, list] of [...bySurface.entries()].sort()) {
    for (const e of list.slice(Math.floor(list.length / 2), Math.floor(list.length / 2) + 2)) out.push(e);
  }
  return out.slice(0, 24);
}

async function realRun(phase: 'before' | 'after', rec: string, cache: string): Promise<string[]> {
  const lines: string[] = [];
  const log = (m: string) => {
    lines.push(m);
    console.log(`[44 ${phase}] ${m}`);
  };
  const ud = fs.mkdtempSync(path.join(tmpdir(), 'r6-fxtex-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: 2, autoExtract: true, cacheDir: cache },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: rec, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false) &&
        (window.__r6test?.isReady('fx') ?? false),
      undefined,
      { timeout: 900_000, polling: 1000 },
    );
    await page.waitForTimeout(3000);
    // the library is fetched once the map is loaded (up to 3 tries, 1.5 s and 2.4 s apart)
    await page.waitForFunction(
      () => {
        const f = window.__r6test?.hooks.fx as unknown as (() => FxStats) | undefined;
        return !!f && f().sprites.source !== 'loading';
      },
      undefined,
      { timeout: 30_000, polling: 250 },
    );
    const st = await fx(page);
    log(`sprites ${JSON.stringify(st.sprites)}`);
    expect(st.sprites.source).toBe(phase === 'after' ? 'game' : 'procedural');
    const events = await hook<RealEvent[]>(page, 'fx.events');
    const counts: Record<string, number> = {};
    const surfaces: Record<string, number> = {};
    for (const e of events) {
      counts[e.kind] = (counts[e.kind] ?? 0) + 1;
      if (e.kind === 'impactPuff') surfaces[e.surface ?? '-'] = (surfaces[e.surface ?? '-'] ?? 0) + 1;
    }
    log(`events ${events.length} ${JSON.stringify(counts)}`);
    log(`impact surfaces ${JSON.stringify(surfaces)}`);
    await control(page, 'setCameraMode', 'free');
    for (const e of pick(events)) {
      const dist = CLOUDS.has(e.kind) ? 9 : SMALL.has(e.kind) ? 1.6 : 6;
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, dist);
      if (!vp) continue;
      await camera(page, { ...vp, fovDeg: SMALL.has(e.kind) ? 50 : 70 });
      for (const age of agesFor(e)) {
        const s = await seek(page, e.t + age);
        const tag = e.kind === 'impactPuff' ? `${e.kind}-${e.surface}` : e.kind;
        await snap(page, `real/${phase}/${tag}-${e.id}-${age.toFixed(2)}`);
        log(`${tag}#${e.id} t=${e.t.toFixed(2)} age ${age}: ${s.particles} particles, ${s.lights} lights`);
      }
    }
    // seek-back exactness with the sprites in use
    const boom = events.find((e) => !CLOUDS.has(e.kind) && !SMALL.has(e.kind) && e.span === 0);
    if (boom) {
      const a = (await seek(page, boom.t + 0.4)).checksum;
      await seek(page, boom.t + 20);
      await seek(page, boom.t - 5);
      const b = (await seek(page, boom.t + 0.4)).checksum;
      log(`seek-back ${boom.kind}#${boom.id}: ${a} → ${b}`);
      expect(b).toBe(a);
    }
    // controlled comparison: one impact per surface family in a row on the floor in front of a real event's
    // viewpoint (clear view by construction), 4 s into the round (prep: nobody stands there), seen from the
    // floor under the viewpoint, 1.4 m up
    const anchor = pick(events).find((e) => !SMALL.has(e.kind)) ?? events[0];
    const vp = anchor
      ? await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', anchor.id, 4)
      : null;
    type Hit = { distance: number; point: Vec3 } | null;
    const down = (p: Vec3) => hook<Hit>(page, 'engine.raycast', p, [0, 0, -1], 6);
    const under = vp ? await down(vp.eye) : null;
    if (anchor && vp && under) {
      const d = [vp.target[0] - vp.eye[0], vp.target[1] - vp.eye[1]];
      const len = Math.hypot(d[0], d[1]) || 1;
      const dir = [d[0] / len, d[1] / len];
      const side = [-dir[1], dir[0]];
      // 1.4 m from the eye towards the event, on the floor there (else under the eye)
      const ahead: Vec3 = [
        under.point[0] + dir[0] * 1.4,
        under.point[1] + dir[1] * 1.4,
        under.point[2] + 0.5,
      ];
      const hit = await down(ahead);
      const floor: Vec3 = hit && Math.abs(hit.point[2] - under.point[2]) < 0.4 ? hit.point : under.point;
      const T = 4;
      const n = await hook(
        page,
        'fx.inject',
        SURFACES.map((surface, i) => ({
          kind: 'impactPuff',
          t: T,
          pos: [floor[0] + side[0] * (i - 4) * 0.3, floor[1] + side[1] * (i - 4) * 0.3, floor[2] + 0.02],
          normal: [0, 0, 1],
          surface,
        })),
      );
      log(`surfaces row on the floor at ${floor.map((v) => v.toFixed(2)).join(', ')} (${n} injected)`);
      await camera(page, {
        eye: [under.point[0], under.point[1], under.point[2] + 1.4],
        target: [floor[0], floor[1], floor[2] + 0.1],
        fovDeg: 60,
      });
      for (const age of [0.04, 0.12, 0.3]) {
        const s = await seek(page, T + age);
        await snap(page, `real/${phase}/surfaces-${age.toFixed(2)}`);
        log(
          `surfaces row (${SURFACES.join(' ')}) age ${age}: ${s.active.impactPuff ?? 0} puffs, ${s.particles} particles`,
        );
      }
      await hook(page, 'fx.clear');
    }
    await camera(page, null);
    if (phase === 'before') {
      // no fx/library.json yet: the renderer's lookup 404s (Chromium logs it; the URL is not in the text)
      // up to 3 tries after the map loads (+ 1 per later round), the same cost a missing decal library has
      const is404 = (t: string) => /Failed to load resource: .* 404/.test(t);
      const n = app.consoleErrors.filter(is404).length;
      log(`expected library 404s: ${n}`);
      expect(n).toBeLessThanOrEqual(4);
      expect(app.consoleErrors.filter((t) => !is404(t))).toEqual([]);
    } else expectNoConsoleErrors(app);
  } finally {
    const out = path.join(ROOT, 'real', phase);
    mkdirSync(out, { recursive: true });
    fs.writeFileSync(
      path.join(out, 'log.txt'),
      `${lines.join('\n')}\n\nconsole errors:\n${app.consoleErrors.join('\n')}\n`,
    );
    await app.close();
  }
  return lines;
}

test('real round: procedural (before) vs the game sprites (after)', async () => {
  const rec = process.env.R6_SHOTS_ROUND ?? '';
  const cache = process.env.R6_FXTEX_CACHE ?? '';
  test.skip(
    process.env.R6_REAL !== '1' || !rec || !cache,
    'set R6_REAL=1, R6_SHOTS_ROUND and R6_FXTEX_CACHE',
  );
  test.setTimeout(3_600_000);
  // only ever a copied cache: refuse the live dev cache
  expect(path.resolve(cache).toLowerCase()).not.toContain(path.join('@r6', 'desktop').toLowerCase());
  fs.rmSync(path.join(cache, 'fx'), { recursive: true, force: true });
  await realRun('before', rec, cache);
  // build the library into the copied cache (the main-process job is wired by the coordinator)
  const cli = path.resolve(here, '../../../packages/forge/src/fx/cli.ts');
  execFileSync('bun', [cli, 'library', '--cache', cache], { stdio: 'inherit' });
  await realRun('after', rec, cache);
});
