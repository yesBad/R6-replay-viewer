/**
 * Unit 50 (fx params): recipes from the game's decoded particle emitters (fx library v2 `effects[].emitters`)
 * in place of unit 42's estimates, and the player-hit (blood) effect's own sprites.
 *
 *  - mock: no library under R6_MOCK, so there is nothing decoded (`fx.decoded` reports off) and every
 *    effect keeps its estimate; the hook and the stats field exist.
 *  - real (R6_REAL=1, R6_SHOTS_ROUND = a .rec, R6_SHOTS_CACHE = your own copy of an asset cache): every
 *    moment framed twice in one session, A/B interleaved: `est` (decoded recipes off: unit 42's estimates
 *    with unit 44's sprites) and `dec` (decoded on). Frags, the nitro, blood hits, breaches and impacts per
 *    surface; then particle counts and frame cost at the busiest moments, off/on interleaved 3×.
 *
 * Output: %TEMP%\r6-e2e\50\mock\*.png, %TEMP%\r6-e2e\50\real\{est,dec}\*.png, real\log.txt,
 * real\decoded.json (the recipes in use) and real\cost.json.
 */
import fs, { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  frameMs: number;
  checksum: string;
  sprites: { source: 'game' | 'procedural' | 'loading'; count: number; cells: number; keys: string[] };
  decoded: { on: boolean; roles: string[] };
}

interface DecodedInfo {
  on: boolean;
  roles: Record<string, { layers: { src: string; key: string; count: number; life: number[] }[] }>;
}

const ROOT = path.join(process.env.TEMP ?? tmpdir(), 'r6-e2e', '50');

async function snap(page: Page, name: string): Promise<void> {
  const file = path.join(ROOT, `${name}.png`);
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

async function decoded(page: Page, on: boolean): Promise<DecodedInfo> {
  const d = await hook<DecodedInfo>(page, 'fx.decoded', on);
  await frames(page, 3);
  return d;
}

test('mock: nothing decoded without a library; estimates stay', async () => {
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
    expect(s0.sprites.source).toBe('procedural');
    expect(s0.decoded).toEqual({ on: false, roles: [] });
    // switching on without a library keeps the estimates
    const d = await decoded(page, true);
    expect(d).toEqual({ on: false, roles: {} });
    await hook(page, 'fx.inject', [
      { kind: 'frag', t: 50, pos: [-6, 0, 0.3] },
      { kind: 'blood', t: 50, pos: [-3, 0, 1.2], normal: [0, -1, 0] },
      { kind: 'impactPuff', t: 50, pos: [-4, 0, 0.05], normal: [0, 0, 1], surface: 'wood' },
    ]);
    await camera(page, { eye: [-4.5, -4, 1.6], target: [-4.5, 0, 0.6], fovDeg: 75 });
    const s = await seek(page, 50.1);
    expect(s.particles).toBeGreaterThan(0);
    expect(s.decoded.on).toBe(false);
    await snap(page, 'mock/estimates-50.10');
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
  normal?: Vec3;
  span: number;
  source: string;
  surface?: string;
}

const SMALL = new Set(['impactPuff', 'blood', 'sparks']);
const CLOUDS = new Set(['smoke', 'gas', 'microSmoke']);

function agesFor(e: RealEvent): number[] {
  if (CLOUDS.has(e.kind)) return [0.5, 3, 9];
  if (SMALL.has(e.kind)) return [0.03, 0.1, 0.3, 0.7];
  if (e.span > 0) return [0.3, Math.min(e.span * 0.5, 4)];
  return [0.03, 0.12, 0.4, 1.2, 2.5];
}

/** Moments to frame (R6_50_AT="kind@t,…" overrides): the round's frags, nitro, blood hits and breaches. */
function targets(events: RealEvent[]): RealEvent[] {
  const want = (
    process.env.R6_50_AT ??
    'nitro@95.82,nitro@130.43,breachRound@116.3,blood@52.38,blood@121.39,frag@0,breach@0,hardBreach@0,smoke@0,stun@0,emp@0,fire@0'
  )
    .split(',')
    .map((s) => s.split('@'))
    .map(([k, t]) => ({ k, t: Number(t) }));
  const out: RealEvent[] = [];
  for (const w of want) {
    const of = events.filter(
      (e) =>
        e.kind === w.k || (w.t > 0 && !SMALL.has(e.kind) && w.k !== 'blood' && Math.abs(e.t - w.t) < 0.3),
    );
    if (!of.length) continue;
    const best =
      w.t > 0
        ? of.reduce((a, b) => (Math.abs(b.t - w.t) < Math.abs(a.t - w.t) ? b : a))
        : of[Math.floor(of.length / 2)];
    if (!out.includes(best)) out.push(best);
  }
  // impacts: one per surface family the round has
  const bySurface = new Map<string, RealEvent>();
  for (const e of events)
    if (e.kind === 'impactPuff' && !bySurface.has(e.surface ?? 'dust')) bySurface.set(e.surface ?? 'dust', e);
  out.push(...[...bySurface.values()]);
  return out;
}

/** Profile `frames` real frames: CPU total, draws, triangles, the fx section and the fx system's own time. */
async function cost(page: Page, frames: number) {
  await hook(page, 'engine.resetFps');
  const p = await hook<{
    cpuTotal: { mean: number; p50: number };
    gpuTotal?: { mean: number };
    drawCalls: number;
    triangles: number;
    sections: Record<string, { cpuPerFrame: number; gpuPerFrame?: number }>;
  }>(page, 'engine.profile', { frames });
  const s = await fx(page);
  const fxSec = Object.entries(p.sections)
    .filter(([k]) => /fx|particle/i.test(k))
    .map(
      ([k, v]) =>
        `${k} cpu ${v.cpuPerFrame.toFixed(2)}${v.gpuPerFrame !== undefined ? ` gpu ${v.gpuPerFrame.toFixed(2)}` : ''}`,
    );
  return {
    particles: s.particles,
    dropped: s.dropped,
    fxMs: Math.round(s.frameMs * 100) / 100,
    cpuMean: Math.round(p.cpuTotal.mean * 100) / 100,
    gpuMean: p.gpuTotal ? Math.round(p.gpuTotal.mean * 100) / 100 : undefined,
    draws: p.drawCalls,
    tris: p.triangles,
    fxSections: fxSec,
  };
}

test('real round: estimated vs decoded recipes, A/B in one session', async () => {
  const rec = process.env.R6_SHOTS_ROUND ?? '';
  const cache = process.env.R6_SHOTS_CACHE ?? '';
  test.skip(
    process.env.R6_REAL !== '1' || !rec || !cache,
    'set R6_REAL=1, R6_SHOTS_ROUND and R6_SHOTS_CACHE',
  );
  test.setTimeout(3_600_000);
  // only ever a copied cache: refuse the live dev cache
  expect(path.resolve(cache).toLowerCase()).not.toContain(path.join('@r6', 'desktop').toLowerCase());
  const lines: string[] = [];
  const log = (m: string) => {
    lines.push(m);
    console.log(`[50] ${m}`);
  };
  const out = path.join(ROOT, 'real');
  mkdirSync(out, { recursive: true });
  const ud = fs.mkdtempSync(path.join(tmpdir(), 'r6-fxparams-'));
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
    const [w, h] = (process.env.R6_SHOTS_SIZE ?? '1600x900').split('x').map(Number);
    await page.setViewportSize({ width: w, height: h }).catch(() => {});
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
    // the library may be (re)built by the main process when the cached one is stale: wait for the game sprites
    await page.waitForFunction(
      () => {
        const f = window.__r6test?.hooks.fx as unknown as (() => FxStats) | undefined;
        return !!f && f().sprites.source === 'game' && f().decoded.on;
      },
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    const st = await fx(page);
    log(
      `sprites ${st.sprites.count} (${st.sprites.cells} cells); decoded roles ${st.decoded.roles.join(' ')}`,
    );
    expect(st.decoded.roles).toEqual(expect.arrayContaining(['frag', 'blood', 'nitro', 'smoke']));
    const info = await decoded(page, true);
    fs.writeFileSync(path.join(out, 'decoded.json'), JSON.stringify(info, null, 1));
    for (const [role, r] of Object.entries(info.roles))
      log(`  ${role}: ${r.layers.map((l) => `${l.key}×${l.count}`).join(' ')}`);

    const events = await hook<RealEvent[]>(page, 'fx.events');
    const counts: Record<string, number> = {};
    for (const e of events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    log(`events ${events.length} ${JSON.stringify(counts)}`);
    const pageCall = (f: string, a: unknown) =>
      page.evaluate(
        ({ f, a }) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (x: unknown) => void>;
          c[f](a);
        },
        { f, a },
      );
    await pageCall('setCameraMode', 'free');
    await page.waitForTimeout(500);

    for (const e of targets(events)) {
      const dist = CLOUDS.has(e.kind) ? 9 : SMALL.has(e.kind) ? 1.6 : 6;
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, dist);
      if (!vp) {
        log(`${e.kind}#${e.id} t=${e.t.toFixed(2)}: no clear viewpoint`);
        continue;
      }
      await camera(page, { ...vp, fovDeg: SMALL.has(e.kind) ? 50 : 70 });
      const tag = e.kind === 'impactPuff' ? `impact-${e.surface ?? 'dust'}` : e.kind;
      for (const age of agesFor(e)) {
        const row: string[] = [];
        for (const on of [false, true]) {
          await decoded(page, on);
          const s = await seek(page, e.t + age);
          await snap(page, `real/${on ? 'dec' : 'est'}/${tag}-${e.id}-${age.toFixed(2)}`);
          row.push(`${on ? 'dec' : 'est'} ${s.particles} p (${s.active[e.kind] ?? 0} active)`);
        }
        log(`${tag}#${e.id} t=${e.t.toFixed(2)} age ${age}: ${row.join(', ')}`);
      }
    }

    // particle counts and frame cost at busy moments, off / on interleaved
    const busy = (process.env.R6_50_BUSY ?? '95.9,97.95,102.88,116.35,121.5').split(',').map(Number);
    const rows: Record<string, unknown>[] = [];
    for (const t of busy) {
      const near = events
        .filter((e) => !SMALL.has(e.kind) && e.t <= t && e.end >= t)
        .sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
      const vp = near
        ? await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', near.id, 7)
        : null;
      await camera(page, vp ? { ...vp, fovDeg: 70 } : null);
      for (let rep = 0; rep < 3; rep++)
        for (const on of [false, true]) {
          await decoded(page, on);
          await seek(page, t);
          const c = await cost(page, 90);
          rows.push({ t, on, rep, near: near ? `${near.kind}#${near.id}` : '-', ...c });
          log(`busy t=${t} ${on ? 'dec' : 'est'} rep ${rep}: ${JSON.stringify(c)}`);
        }
    }
    fs.writeFileSync(path.join(out, 'cost.json'), JSON.stringify(rows, null, 1));
    await camera(page, null);

    // seek-back exactness with the decoded recipes
    await decoded(page, true);
    const boom =
      events.find((e) => ['frag', 'nitro', 'breachRound'].includes(e.kind)) ??
      events.find((e) => !SMALL.has(e.kind) && !CLOUDS.has(e.kind));
    if (boom) {
      const a = (await seek(page, boom.t + 0.4)).checksum;
      await seek(page, boom.t + 20);
      await seek(page, boom.t - 5);
      const b = (await seek(page, boom.t + 0.4)).checksum;
      log(`seek-back ${boom.kind}#${boom.id}: ${a} → ${b}`);
      expect(b).toBe(a);
    }
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(
      path.join(out, 'log.txt'),
      `${lines.join('\n')}\n\nconsole errors:\n${app.consoleErrors.join('\n')}\n`,
    );
    await app.close();
  }
});
