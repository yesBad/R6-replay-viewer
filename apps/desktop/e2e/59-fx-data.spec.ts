/**
 * Unit 59 (fx data): effect lights on the map's lamp scale, the blinding gadgets' white-out from their
 * screen effect, the smoke grenade's fade and still puffs, and per-weapon / per-barrel muzzle flashes.
 *
 *  - mock: no library under R6_MOCK; the `fx.unit59` A/B switch exists and toggles, nothing changes
 *    without a library and no muzzles are looked up.
 *  - real (R6_REAL=1, R6_SHOTS_ROUND = a .rec, R6_SHOTS_CACHE = your own copy of an asset cache): every
 *    moment framed twice in one session, interleaved: `u52` (unit 59's additions off: the library as unit
 *    52 read it) and `u59` (on). The round's gadgets with their frame lights, the white-out of the most
 *    exposed player per blinding gadget, a suppressed, a shotgun and a default weapon's flash; then
 *    particle counts, lights and frame cost at the busiest moments, off/on interleaved 3×, and seek-back.
 *
 * Output (screenshots show the HUD's player names: they stay under %TEMP%): %TEMP%\r6-e2e\59\mock\*.png,
 * %TEMP%\r6-e2e\59\real\<round>\{u52,u59}\*.png, log.txt, library.txt and cost.json.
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
  overlay: { smoke: number; blind: number };
  sprites: { source: 'game' | 'procedural' | 'loading'; count: number; cells: number; keys: string[] };
  decoded: { on: boolean; roles: string[] };
}

interface Unit59 {
  on: boolean;
  library: number;
  lampScale: number;
  muzzles: {
    state: string;
    weapons: Record<
      string,
      {
        table: string;
        slot: number;
        barrel?: string;
        weapon?: string;
        set: string;
        cd?: number;
        scale: { len: number; width: number } | null;
      }
    >;
  };
  held: Record<number, string>;
  frameLights: { intensity: number; radius: number; color: number[]; cd?: number }[];
  lights: Record<string, { peak: number; cd?: number; radius: number }>;
  blind: Record<
    string,
    { near: number; far: number; hold: number; fade: number; max: number; curve?: unknown }
  >;
  smoke: { hold: number; fade: number; expand: number; drift?: number; envelope?: unknown } | null;
}

interface RealEvent {
  id: number;
  kind: string;
  t: number;
  end: number;
  pos: Vec3;
  span: number;
  source: string;
  player?: number;
}

const ROOT = path.join(process.env.TEMP ?? tmpdir(), 'r6-e2e', '59');

async function snap(page: Page, file: string): Promise<void> {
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

async function control(page: Page, f: string, ...a: unknown[]): Promise<void> {
  await page.evaluate(
    ({ f, a }) => {
      const c = window.__r6test?.call('playbackControl') as Record<string, (...x: unknown[]) => void>;
      c[f](...a);
    },
    { f, a },
  );
}

async function seek(page: Page, t: number): Promise<FxStats> {
  await control(page, 'pause');
  await control(page, 'seek', t);
  await frames(page, 4);
  await page.waitForTimeout(120);
  return fx(page);
}

async function camera(page: Page, pose: { eye: Vec3; target: Vec3; fovDeg?: number } | null): Promise<void> {
  await hook(page, 'engine.setCamera', pose ? { fovDeg: 70, ...pose } : null);
  await frames(page, 2);
}

async function unit59(page: Page, on?: boolean): Promise<Unit59> {
  const u = await hook<Unit59>(page, 'fx.unit59', on);
  await frames(page, 3);
  return u;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const lightsText = (u: Unit59) =>
  u.frameLights.length
    ? u.frameLights.map((l) => `${r2(l.intensity)}@${r2(l.radius)}m`).join(' ')
    : 'no lights';

test('mock: the unit 59 switch exists; nothing changes without a library', async () => {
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
    expect((await fx(page)).sprites.source).toBe('procedural');
    const u = await unit59(page);
    expect(u.on).toBe(true);
    expect(u.muzzles).toEqual({ state: 'idle', weapons: {} });
    expect(u.lights.stun?.cd).toBeUndefined();
    expect(u.blind.stun?.curve).toBeUndefined();
    await hook(page, 'fx.inject', [
      { kind: 'frag', t: 50, pos: [-6, 0, 0.3] },
      { kind: 'smoke', t: 50, pos: [-3, 2, 0.05] },
    ]);
    await camera(page, { eye: [-4.5, -6, 1.8], target: [-4.5, 0, 0.6], fovDeg: 75 });
    const on = await seek(page, 50.1);
    expect(on.particles).toBeGreaterThan(0);
    const onLights = (await unit59(page)).frameLights;
    await snap(page, path.join(ROOT, 'mock', 'u59-50.10.png'));
    // without a library the switch changes nothing: the same particles and lights either way
    expect((await unit59(page, false)).on).toBe(false);
    const off = await seek(page, 50.1);
    expect(off.checksum).toBe(on.checksum);
    expect((await unit59(page)).frameLights).toEqual(onLights);
    expect((await unit59(page, true)).on).toBe(true);
    expect(await canvasNonBlank(page)).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real data (R6_REAL=1) ──

const CLOUDS = new Set(['smoke', 'gas', 'microSmoke']);
const GADGETS = ['frag', 'nitro', 'breach', 'hardBreach', 'stun', 'flashPop', 'emp', 'smoke', 'gas'];
const BLINDING = ['stun', 'flashPop'];
/** Shotguns by name (the replay's weapon names). */
const SHOTGUN =
  /M590|M1014|SPAS|SG-?CQB|SASG|ITA ?12|SIX ?12|SUPER ?90|BOSG|SUPERNOVA|TCSG|ACS ?12|FO-?12|SHORTY|M870|870|SHOTGUN/i;

function agesFor(e: RealEvent): number[] {
  if (CLOUDS.has(e.kind)) return [0.3, 0.9, 6, 12.5, 13.5];
  if (BLINDING.includes(e.kind)) return [0.03, 0.1, 0.4];
  return [0.03, 0.1, 0.25, 0.6];
}

/** Profile `frames` real frames: CPU total, draws, triangles, the fx section and the fx system's own time. */
async function cost(page: Page, frameCount: number) {
  await hook(page, 'engine.resetFps');
  const p = await hook<{
    cpuTotal: { mean: number; p50: number };
    gpuTotal?: { mean: number };
    drawCalls: number;
    triangles: number;
    sections: Record<string, { cpuPerFrame: number; gpuPerFrame?: number }>;
  }>(page, 'engine.profile', { frames: frameCount });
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
    lights: s.lights,
    fxMs: r2(s.frameMs),
    cpuMean: r2(p.cpuTotal.mean),
    gpuMean: p.gpuTotal ? r2(p.gpuTotal.mean) : undefined,
    draws: p.drawCalls,
    tris: p.triangles,
    fxSections: fxSec,
  };
}

/** The library in the copied cache: version, effect lights' candela, screens and set curves. */
function describeLibrary(cache: string): { text: string; version: number; screens: number; curves: number } {
  const lib = JSON.parse(fs.readFileSync(path.join(cache, 'fx', 'library.json'), 'utf8')) as {
    version: number;
    stats: { cells: number; missing: string[]; sprites: number };
    lights?: { role: string; radius: number; candela?: number; multiplier?: number; colorRaw?: number[] }[];
    screens?: {
      role: string;
      inner: number;
      outer: number;
      fadeTime?: number;
      curve?: { t: number[]; v: number[] };
    }[];
    setCurves?: { role: string; set: string; curves: { cls: string; t: number[]; v: number[] }[] }[];
  };
  const lines = [
    `library v${lib.version}: ${lib.stats.sprites} sprites, ${lib.stats.cells} cells, missing [${lib.stats.missing.join(' ')}]`,
    ...(lib.lights ?? []).map(
      (l) =>
        `light ${l.role}: ${l.candela ?? '?'} cd (multiplier ${l.multiplier ?? '?'}, colour ${l.colorRaw?.join(',') ?? '?'}) radius ${l.radius}`,
    ),
    ...(lib.screens ?? []).map(
      (s) =>
        `screen ${s.role}: radii ${s.inner}/${s.outer} m, fade ${s.fadeTime ?? '?'} s, curve ${s.curve ? `t [${s.curve.t.join(' ')}] v [${s.curve.v.join(' ')}]` : 'none'}`,
    ),
    ...(lib.setCurves ?? []).flatMap((c) =>
      c.curves.map((k) => `set ${c.role} ${c.set} ${k.cls}: t [${k.t.join(' ')}] v [${k.v.join(' ')}]`),
    ),
  ];
  return {
    text: lines.join('\n'),
    version: lib.version,
    screens: lib.screens?.length ?? 0,
    curves: lib.setCurves?.length ?? 0,
  };
}

test('real round: unit 52 vs unit 59, A/B in one session', async () => {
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
    console.log(`[59] ${m}`);
  };
  const name = path.basename(rec, '.rec').replace(/^Match-/, '');
  const out = path.join(ROOT, 'real', name);
  mkdirSync(out, { recursive: true });
  const ud = fs.mkdtempSync(path.join(tmpdir(), 'r6-fxdata-'));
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
    const t0 = Date.now();
    for (let ready = false, next = 60_000; !ready; ) {
      ready = await page
        .waitForFunction(
          () =>
            !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
            (window.__r6test?.isReady('playback') ?? false) &&
            (window.__r6test?.isReady('map') ?? false) &&
            (window.__r6test?.isReady('fx') ?? false),
          undefined,
          { timeout: 15_000, polling: 1000 },
        )
        .then(
          () => true,
          () => false,
        );
      const waited = Date.now() - t0;
      if (ready || waited < next) continue;
      next += 60_000;
      const status = await page.evaluate(() => ({
        ready: Object.entries(window.__r6test?.ready ?? {})
          .map(([k, v]) => `${k}:${v ? 1 : 0}`)
          .join(' '),
        stages: [...document.querySelectorAll('[data-testid^="loading-stage-"]')].map(
          (e) =>
            `${e.getAttribute('data-testid')?.slice(14)}=${e.getAttribute('data-state')} ${(e.textContent ?? '').slice(0, 80)}`,
        ),
        failure: document.querySelector('[data-testid="loading-failure"]')?.textContent?.slice(0, 200) ?? '',
      }));
      log(`loading ${Math.round(waited / 1000)} s: ${JSON.stringify(status)}`);
      expect(waited, 'round ready').toBeLessThan(900_000);
    }
    // the library is rebuilt by the main process when the cached one is stale (v3 → v4)
    await page.waitForFunction(
      () => {
        const f = window.__r6test?.hooks.fx as unknown as (() => FxStats) | undefined;
        return !!f && f().sprites.source === 'game' && f().decoded.on;
      },
      undefined,
      { timeout: 900_000, polling: 500 },
    );
    const chars = await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 900_000 })
      .then(
        () => true,
        () => false,
      );
    // an older cached library is drawn until the main process has rebuilt it, then swapped (≈ 2 min at most);
    // the muzzle lookup runs in the fx worker after the round loads
    const first = (await hook<Unit59>(page, 'fx.unit59')).library;
    await page
      .waitForFunction(
        () => {
          const f = window.__r6test?.hooks['fx.unit59'] as unknown as (() => Unit59) | undefined;
          const u = f?.();
          const s = u?.muzzles.state;
          return (u?.library ?? 0) >= 4 && (s === 'loaded' || s === 'failed' || s === 'idle');
        },
        undefined,
        { timeout: 300_000, polling: 500 },
      )
      .catch(() => {});
    log(`library in use: v${first} at ready, v${(await hook<Unit59>(page, 'fx.unit59')).library} now`);
    await page.waitForTimeout(3000);
    const lib = describeLibrary(cache);
    fs.writeFileSync(path.join(out, 'library.txt'), `${lib.text}\n`);
    for (const l of lib.text.split('\n')) log(l);
    expect(lib.version).toBeGreaterThanOrEqual(4);
    expect(lib.screens).toBe(2);
    expect(lib.curves).toBe(1);

    const u0 = await unit59(page, true);
    log(`characters ${chars}; lamp scale ${u0.lampScale.toExponential(3)} per cd`);
    for (const [k, l] of Object.entries(u0.lights))
      log(
        `light ${k}: estimate ${l.peak}, game ${l.cd ?? '?'} cd → ${l.cd !== undefined ? r2(l.cd * u0.lampScale) : '?'}`,
      );
    for (const [k, b] of Object.entries(u0.blind)) log(`white-out ${k}: ${JSON.stringify(b)}`);
    log(`smoke: ${JSON.stringify(u0.smoke)}`);
    log(`muzzles ${u0.muzzles.state}: ${Object.keys(u0.muzzles.weapons).length} weapons`);
    for (const [k, m] of Object.entries(u0.muzzles.weapons))
      log(
        `  ${k} ${m.weapon ?? '?'}: table ${m.table} slot ${m.slot} (${m.barrel ?? 'no barrel'}) scale ${m.scale ? `${r2(m.scale.len)}×${r2(m.scale.width)}` : 'none'} cd ${m.cd ?? 'none'}`,
      );
    const u1 = await unit59(page, false);
    expect(u1.lights.stun?.cd).toBeUndefined();
    expect(u1.blind.stun?.curve).toBeUndefined();
    expect((await unit59(page, true)).blind.stun?.curve).toBeDefined();

    const events = await hook<RealEvent[]>(page, 'fx.events');
    const counts: Record<string, number> = {};
    for (const e of events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    log(`events ${events.length} ${JSON.stringify(counts)}`);
    await control(page, 'setCameraMode', 'free');
    await page.waitForTimeout(500);
    const parts = new Set((process.env.R6_59_PARTS ?? 'gadgets,whiteout,muzzle,busy,seek').split(','));

    // the gadgets: one per kind (the middle one), off / on interleaved, with this frame's lights
    const picks: RealEvent[] = [];
    for (const k of parts.has('gadgets') ? GADGETS : []) {
      const of = events.filter((e) => e.kind === k);
      // clouds: the earliest, so their 14 s fit in the round; others the middle one
      if (of.length) picks.push(CLOUDS.has(k) ? of[0] : of[Math.floor(of.length / 2)]);
    }
    for (const e of picks) {
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(
        page,
        'fx.viewpoint',
        e.id,
        CLOUDS.has(e.kind) ? 9 : 6,
      );
      if (!vp) {
        log(`${e.kind}#${e.id} t=${e.t.toFixed(2)}: no clear viewpoint`);
        continue;
      }
      await camera(page, { ...vp, fovDeg: 70 });
      for (const age of agesFor(e)) {
        const row: string[] = [];
        for (const on of [false, true]) {
          await unit59(page, on);
          const s = await seek(page, e.t + age);
          const u = await unit59(page);
          await snap(page, path.join(out, on ? 'u59' : 'u52', `${e.kind}-${e.id}-${age.toFixed(2)}.png`));
          row.push(`${on ? 'u59' : 'u52'} ${s.particles} p, ${lightsText(u)}`);
        }
        log(`${e.kind}#${e.id} t=${e.t.toFixed(2)} age ${age}: ${row.join(' | ')}`);
      }
    }
    await camera(page, null);

    // the white-out: the most exposed player of each blinding gadget, first person, over its fade
    for (const e of parts.has('whiteout')
      ? BLINDING.flatMap((k) => events.filter((x) => x.kind === k).slice(0, 2))
      : []) {
      let best = { p: -1, blind: 0 };
      await unit59(page, true);
      for (let p = 0; p < 10; p++) {
        await control(page, 'follow', p);
        await control(page, 'setCameraMode', 'fpv');
        await page.waitForTimeout(300);
        const s = await seek(page, e.t + 0.1);
        if (s.overlay.blind > best.blind) best = { p, blind: s.overlay.blind };
      }
      if (best.p < 0) {
        log(`white-out ${e.kind}#${e.id} t=${e.t.toFixed(2)}: nobody exposed`);
        continue;
      }
      await control(page, 'follow', best.p);
      await control(page, 'setCameraMode', 'fpv');
      await page.waitForTimeout(800);
      const series: Record<string, string[]> = { u52: [], u59: [] };
      for (const age of [0.05, 0.3, 0.6, 0.9, 1.2, 1.6, 2.0, 2.4, 2.8, 3.2]) {
        for (const on of [false, true]) {
          await unit59(page, on);
          const s = await seek(page, e.t + age);
          series[on ? 'u59' : 'u52'].push(`${age}:${r2(s.overlay.blind)}`);
          if ([0.3, 1.2, 2.4].includes(age))
            await snap(
              page,
              path.join(
                out,
                on ? 'u59' : 'u52',
                `whiteout-${e.kind}-${e.id}-p${best.p}-${age.toFixed(2)}.png`,
              ),
            );
        }
      }
      log(`white-out ${e.kind}#${e.id} t=${e.t.toFixed(2)} p${best.p}: u52 ${series.u52.join(' ')}`);
      log(`white-out ${e.kind}#${e.id} t=${e.t.toFixed(2)} p${best.p}: u59 ${series.u59.join(' ')}`);
    }
    await control(page, 'setCameraMode', 'free');
    await page.waitForTimeout(500);

    // muzzle flashes: a suppressed, a shotgun and a default weapon, from the side and third person
    const weapons = Object.entries(u0.muzzles.weapons);
    const cands = [
      { tag: 'suppressed', keys: weapons.filter(([, m]) => m.slot === 1) },
      { tag: 'shotgun', keys: weapons.filter(([, m]) => SHOTGUN.test(m.weapon ?? '')) },
      { tag: 'barrel', keys: weapons.filter(([, m]) => m.slot !== 1 && (m.scale?.len ?? 1) !== 1) },
    ].map((c) => ({ tag: c.tag, keys: c.keys.map(([k]) => k) }));
    const shots = parts.has('muzzle')
      ? await hook<{ player: number; t: number }[]>(page, 'fx.shots', 400)
      : [];
    // the weapon each burst was fired with (one probe per burst), for the candidates' players
    const firstShot = new Map<string, number>();
    for (const p of new Set(cands.flatMap((c) => c.keys.map((k) => Number(k.split(':')[0]))))) {
      let last = Number.NEGATIVE_INFINITY;
      // after the preparation phase (defenders shoot walls and floors then)
      for (const s of shots.filter((x) => x.player === p && x.t > 50)) {
        if (s.t - last < 1.5) continue;
        last = s.t;
        await control(page, 'seek', s.t + 0.008);
        await frames(page, 2);
        const k = (await hook<Unit59>(page, 'fx.unit59')).held[p];
        if (k && !firstShot.has(k)) firstShot.set(k, s.t);
      }
    }
    log(`muzzle shots by weapon: ${JSON.stringify(Object.fromEntries(firstShot))}`);
    for (const { tag, keys } of cands) {
      const key = keys.find((k) => firstShot.has(k));
      const shot = key !== undefined ? firstShot.get(key) : undefined;
      if (key === undefined || shot === undefined) {
        log(`muzzle ${tag} [${keys.join(' ')}]: no shot with one held`);
        continue;
      }
      const player = Number(key.split(':')[0]);
      const m = u0.muzzles.weapons[key];
      log(
        `muzzle ${tag} ${key} ${m.weapon ?? '?'} (${m.barrel ?? 'no barrel'}, slot ${m.slot}) t=${shot.toFixed(3)}`,
      );
      for (const view of ['side', 'follow3p']) {
        if (view === 'side') {
          const mp = await hook<{ pos: Vec3; fwd: Vec3 } | null>(page, 'fx.muzzlePose', player, shot);
          if (!mp) continue;
          const l = Math.hypot(mp.fwd[0], mp.fwd[1]) || 1;
          const side: Vec3 = [-mp.fwd[1] / l, mp.fwd[0] / l, 0];
          const at: Vec3 = [
            mp.pos[0] + mp.fwd[0] * 0.3,
            mp.pos[1] + mp.fwd[1] * 0.3,
            mp.pos[2] + mp.fwd[2] * 0.3,
          ];
          await control(page, 'setCameraMode', 'free');
          await page.waitForTimeout(300);
          await camera(page, {
            eye: [at[0] + side[0] * 1.4, at[1] + side[1] * 1.4, at[2] + 0.15],
            target: at,
            fovDeg: 50,
          });
        } else {
          await camera(page, null);
          await control(page, 'follow', player);
          await control(page, 'setCameraMode', view);
          await page.waitForTimeout(800);
        }
        for (const age of [0.008, 0.03]) {
          const row: string[] = [];
          for (const on of [false, true]) {
            await unit59(page, on);
            const s = await seek(page, shot + age);
            const u = await unit59(page);
            await snap(
              page,
              path.join(out, on ? 'u59' : 'u52', `muzzle-${tag}-p${player}-${view}-${age.toFixed(3)}.png`),
            );
            const recs = await hook<{ w: number; h: number; tile: number; a: number }[]>(page, 'fx.records');
            const flash = recs.filter((r) => r.w >= 0.1 && r.h <= 0.01 + r.w);
            row.push(
              `${on ? 'u59' : 'u52'} ${s.particles} p, ${lightsText(u)}, parts ${flash.map((r) => `${r2(r.w)}`).join(' ') || 'none'}`,
            );
          }
          log(`muzzle ${tag} ${view} age ${age}: ${row.join(' | ')}`);
        }
      }
    }
    await camera(page, null);
    await control(page, 'setCameraMode', 'free');
    await page.waitForTimeout(500);

    // particle counts, lights and frame cost at busy moments, off / on interleaved
    const busy = events
      .filter((e) => ['frag', 'nitro', 'breach', 'hardBreach', 'stun', 'emp', 'smoke'].includes(e.kind))
      .slice(0, parts.has('busy') ? 4 : 0)
      .map((e) => ({ e, t: e.t + (e.kind === 'smoke' ? 6 : 0.2) }));
    const rows: Record<string, unknown>[] = [];
    for (const { e, t } of busy) {
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, 7);
      await camera(page, vp ? { ...vp, fovDeg: 70 } : null);
      for (let rep = 0; rep < 3; rep++)
        for (const on of [false, true]) {
          await unit59(page, on);
          await seek(page, t);
          const c = await cost(page, 90);
          rows.push({ t, on, rep, near: `${e.kind}#${e.id}`, ...c });
          log(
            `busy ${e.kind}#${e.id} t=${t.toFixed(2)} ${on ? 'u59' : 'u52'} rep ${rep}: ${JSON.stringify(c)}`,
          );
        }
    }
    if (rows.length) fs.writeFileSync(path.join(out, 'cost.json'), JSON.stringify(rows, null, 1));
    await camera(page, null);

    // seek-back exactness with unit 59 on: particles, lights and the white-out
    await unit59(page, true);
    const checks = parts.has('seek')
      ? [
          ...['frag', 'nitro', 'breach', 'hardBreach'].flatMap((k) =>
            events
              .filter((e) => e.kind === k)
              .slice(0, 1)
              .flatMap((e) => [0.1, 0.4].map((a) => ({ e, a }))),
          ),
          ...events
            .filter((e) => e.kind === 'smoke')
            .slice(0, 1)
            .flatMap((e) => [0.5, 6, 13].map((a) => ({ e, a }))),
          ...events
            .filter((e) => BLINDING.includes(e.kind))
            .slice(0, 1)
            .flatMap((e) => [0.3, 1.5].map((a) => ({ e, a }))),
        ]
      : [];
    for (const { e, a } of checks) {
      const s1 = await seek(page, e.t + a);
      const l1 = (await unit59(page)).frameLights;
      await seek(page, e.t + 25);
      await seek(page, e.t - 5);
      const s2 = await seek(page, e.t + a);
      const l2 = (await unit59(page)).frameLights;
      log(
        `seek-back ${e.kind}#${e.id} +${a}: ${s1.checksum} → ${s2.checksum}, blind ${s1.overlay.blind} → ${s2.overlay.blind}, lights ${lightsText({ frameLights: l1 } as Unit59)} → ${lightsText({ frameLights: l2 } as Unit59)}, cd ${l1.map((l) => l.cd?.toFixed(3) ?? '-').join(' ')} → ${l2.map((l) => l.cd?.toFixed(3) ?? '-').join(' ')}`,
      );
      expect(s2.checksum).toBe(s1.checksum);
      expect(s2.overlay.blind).toBe(s1.overlay.blind);
      // the lights' radius, colour and game candela are exact; the drawn intensity of a light on the lamp
      // scale also follows the eye adaptation (as the map's lamps do), engine state that settles over frames
      expect(l2.map((l) => [l.radius, l.color, l.cd])).toEqual(l1.map((l) => [l.radius, l.color, l.cd]));
      for (const [i, l] of l2.entries()) if (l.cd === undefined) expect(l.intensity).toBe(l1[i].intensity);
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
