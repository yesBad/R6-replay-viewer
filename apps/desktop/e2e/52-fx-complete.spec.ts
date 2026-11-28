/**
 * Unit 52 (fx complete): the game's renderer flags (blend, emissive, distortion), sub-emitters, effect-set
 * lights, the muzzle-flash mesh, a grown atlas (no sheet dropped) and the breakables' impact surfaces.
 *
 *  - mock: no library under R6_MOCK; the `fx.unit52` A/B switch exists and toggles, the procedural
 *    flash stays and nothing is surfaced.
 *  - real (R6_REAL=1, R6_SHOTS_ROUND = a .rec, R6_SHOTS_CACHE = your own copy of an asset cache): every
 *    moment framed twice in one session, interleaved: `u50` (unit 52's additions off: the library as unit
 *    50 read it, the procedural muzzle flash, no breakable surfaces) and `u52` (on). The round's gadgets,
 *    one impact per surface, destruction puffs given their breakable's surface, and muzzle flashes; then
 *    particle counts, lights and frame cost at the busiest moments, off/on interleaved 3×, and seek-back.
 *
 * Output (screenshots show the HUD's player names: they stay under %TEMP%): %TEMP%\r6-e2e\52\mock\*.png,
 * %TEMP%\r6-e2e\52\real\<round>\{u50,u52}\*.png, log.txt, library.txt and cost.json.
 */
import fs, { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { FxMeshMaterial } from '@r6/shared';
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

interface Unit52 {
  on: boolean;
  surfaced: Record<string, number>;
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
  surface?: string;
  target?: string;
}

const ROOT = path.join(process.env.TEMP ?? tmpdir(), 'r6-e2e', '52');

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

async function unit52(page: Page, on?: boolean): Promise<Unit52> {
  const u = await hook<Unit52>(page, 'fx.unit52', on);
  await frames(page, 3);
  return u;
}

test('mock: the unit 52 switch exists; nothing is surfaced without a library', async () => {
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
    expect(await unit52(page)).toEqual({ on: true, surfaced: {} });
    await hook(page, 'fx.inject', [
      { kind: 'frag', t: 50, pos: [-6, 0, 0.3] },
      { kind: 'impactPuff', t: 50, pos: [-4, 0, 0.05], normal: [0, 0, 1], surface: 'wood' },
    ]);
    await camera(page, { eye: [-4.5, -4, 1.6], target: [-4.5, 0, 0.6], fovDeg: 75 });
    const on = await seek(page, 50.1);
    expect(on.particles).toBeGreaterThan(0);
    await snap(page, path.join(ROOT, 'mock', 'u52-50.10.png'));
    // without a library the switch changes nothing: the same particles either way
    expect(await unit52(page, false)).toEqual({ on: false, surfaced: {} });
    const off = await seek(page, 50.1);
    expect(off.checksum).toBe(on.checksum);
    expect(await unit52(page, true)).toEqual({ on: true, surfaced: {} });
    expect(await canvasNonBlank(page)).toBe(true);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real data (R6_REAL=1) ──

const SMALL = new Set(['impactPuff', 'blood', 'sparks']);
const CLOUDS = new Set(['smoke', 'gas', 'microSmoke']);
const GADGETS = [
  'frag',
  'nitro',
  'breach',
  'hardBreach',
  'breachRound',
  'stun',
  'flashPop',
  'emp',
  'smoke',
  'gas',
  'fire',
  'volcan',
];

function agesFor(e: RealEvent): number[] {
  if (CLOUDS.has(e.kind)) return [0.5, 3, 9];
  if (SMALL.has(e.kind)) return [0.03, 0.1, 0.3];
  if (e.span > 0) return [0.3, Math.min(e.span * 0.5, 4)];
  return [0.03, 0.1, 0.25, 0.6, 1.5];
}

/**
 * One event per gadget kind (the middle one); with `impacts`, one impact per surface and one destruction
 * puff per surface family from its breakable (the middle one after the round-start breaks).
 */
function targets(events: RealEvent[], surfaced: Set<string>, impacts: boolean): RealEvent[] {
  const out: RealEvent[] = [];
  for (const k of GADGETS) {
    const of = events.filter((e) => e.kind === k);
    if (of.length) out.push(of[Math.floor(of.length / 2)]);
  }
  if (!impacts) return out;
  const imp = new Map<string, RealEvent>();
  for (const e of events)
    if (e.kind === 'impactPuff' && e.source === 'impact' && !imp.has(e.surface ?? 'dust'))
      imp.set(e.surface ?? 'dust', e);
  out.push(...imp.values());
  // destruction hits whose surface comes from their breakable (unit 52), one per family
  const des = new Map<string, RealEvent[]>();
  for (const e of events)
    if (e.source === 'destruction' && e.surface && surfaced.has(e.surface) && e.t > 2)
      des.set(e.surface, [...(des.get(e.surface) ?? []), e]);
  for (const of of des.values()) out.push(of[Math.floor(of.length / 2)]);
  return out;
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
    fxMs: Math.round(s.frameMs * 100) / 100,
    cpuMean: Math.round(p.cpuTotal.mean * 100) / 100,
    gpuMean: p.gpuTotal ? Math.round(p.gpuTotal.mean * 100) / 100 : undefined,
    draws: p.drawCalls,
    tris: p.triangles,
    fxSections: fxSec,
  };
}

/** The library in the copied cache: atlas size, lights and surfaces (written for the report). */
function describeLibrary(cache: string): { text: string; version: number; missing: string[] } {
  const lib = JSON.parse(fs.readFileSync(path.join(cache, 'fx', 'library.json'), 'utf8')) as {
    version: number;
    atlas: { width: number; height: number; rows?: number };
    stats: { cells: number; missing: string[]; sprites: number };
    lights?: { role: string; color: number[]; radius: number; curve?: { t: number[]; v: number[] } }[];
    surfaces?: Record<string, string>;
    meshes?: FxMeshMaterial[];
  };
  const { width, height } = lib.atlas;
  const mib = (width * height * 4) / 2 ** 20;
  const fams: Record<string, number> = {};
  for (const f of Object.values(lib.surfaces ?? {})) fams[f] = (fams[f] ?? 0) + 1;
  const lines = [
    `library v${lib.version}: ${lib.stats.sprites} sprites, ${lib.stats.cells} cells, missing [${lib.stats.missing.join(' ')}]`,
    `atlas ${width}×${height} (${lib.atlas.rows ?? 16} rows): ${mib.toFixed(1)} MiB RGBA8, ${((mib * 4) / 3).toFixed(1)} MiB with mips`,
    `surfaces ${Object.keys(lib.surfaces ?? {}).length}: ${JSON.stringify(fams)}`,
    ...(lib.lights ?? []).map(
      (l) =>
        `light ${l.role}: colour ${l.color.join(',')} radius ${l.radius}${l.curve ? ` curve t [${l.curve.t.join(' ')}] v [${l.curve.v.join(' ')}]` : ''}`,
    ),
    ...(lib.meshes ?? []).map(
      (m) =>
        `mesh ${m.role}: material ${m.material} emissive ${m.emissiveColor.join(',')} × ${m.emissiveStrength} → intensity ${m.intensity}, opacity ${m.opacity}`,
    ),
  ];
  return { text: lines.join('\n'), version: lib.version, missing: lib.stats.missing };
}

test('real round: unit 50 vs unit 52, A/B in one session', async () => {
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
    console.log(`[52] ${m}`);
  };
  const name = path.basename(rec, '.rec').replace(/^Match-/, '');
  const out = path.join(ROOT, 'real', name);
  mkdirSync(out, { recursive: true });
  const ud = fs.mkdtempSync(path.join(tmpdir(), 'r6-fxcomplete-'));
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
    // poll instead of one long wait, and log what is still loading once a minute: a stuck map load
    // otherwise only shows as a timeout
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
        player: !!document.querySelector('[data-testid="player-screen"][data-ready="true"]'),
        stages: [...document.querySelectorAll('[data-testid^="loading-stage-"]')].map(
          (e) =>
            `${e.getAttribute('data-testid')?.slice(14)}=${e.getAttribute('data-state')} ${(e.textContent ?? '').slice(0, 80)}`,
        ),
        failure: document.querySelector('[data-testid="loading-failure"]')?.textContent?.slice(0, 200) ?? '',
      }));
      log(`loading ${Math.round(waited / 1000)} s: ${JSON.stringify(status)}`);
      expect(waited, 'round ready').toBeLessThan(900_000);
    }
    // the library is rebuilt by the main process when the cached one is stale: wait for the game sprites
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
    await page.waitForTimeout(3000);
    const lib = describeLibrary(cache);
    fs.writeFileSync(path.join(out, 'library.txt'), `${lib.text}\n`);
    for (const l of lib.text.split('\n')) log(l);
    expect(lib.version).toBeGreaterThanOrEqual(3);
    expect(lib.missing).toEqual([]);
    const st = await fx(page);
    log(
      `characters ${chars}; sprites ${st.sprites.count} (${st.sprites.cells} cells); decoded ${st.decoded.roles.join(' ')}`,
    );

    // the breakables' surfaces: applied on, cleared off
    const on0 = await unit52(page, true);
    log(`surfaced puffs (unit 52): ${JSON.stringify(on0.surfaced)}`);
    expect((await unit52(page, false)).surfaced).toEqual({});
    const u = await unit52(page, true);
    expect(u.surfaced).toEqual(on0.surfaced);

    const events = await hook<RealEvent[]>(page, 'fx.events');
    const counts: Record<string, number> = {};
    for (const e of events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    log(`events ${events.length} ${JSON.stringify(counts)}`);
    await control(page, 'setCameraMode', 'free');
    await page.waitForTimeout(500);

    const parts = new Set((process.env.R6_52_PARTS ?? 'gadgets,impacts,muzzle,busy,seek').split(','));
    const picks = parts.has('gadgets')
      ? targets(events, new Set(Object.keys(u.surfaced)), parts.has('impacts'))
      : [];
    for (const e of picks) {
      const dist = CLOUDS.has(e.kind) ? 9 : SMALL.has(e.kind) ? 1.6 : 6;
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, dist);
      if (!vp) {
        log(`${e.kind}#${e.id} t=${e.t.toFixed(2)}: no clear viewpoint`);
        continue;
      }
      await camera(page, { ...vp, fovDeg: SMALL.has(e.kind) ? 50 : 70 });
      const tag =
        e.kind === 'impactPuff'
          ? `${e.source === 'destruction' ? 'hit' : 'impact'}-${e.surface ?? 'dust'}`
          : e.kind;
      for (const age of agesFor(e)) {
        const row: string[] = [];
        for (const on of [false, true]) {
          await unit52(page, on);
          const s = await seek(page, e.t + age);
          await snap(page, path.join(out, on ? 'u52' : 'u50', `${tag}-${e.id}-${age.toFixed(2)}.png`));
          row.push(
            `${on ? 'u52' : 'u50'} ${s.particles} p ${s.lights} lights (${s.active[e.kind] ?? 0} active)`,
          );
        }
        log(`${tag}#${e.id} t=${e.t.toFixed(2)} age ${age}: ${row.join(', ')}`);
      }
    }
    await camera(page, null);

    // muzzle flashes: a few shooters, third person and first person, a frame into the shot
    const shots = await hook<{ player: number; t: number }[]>(page, 'fx.shots', 40);
    const picked: { player: number; t: number }[] = [];
    for (const s of shots) if (!picked.some((p) => p.player === s.player) && s.t > 20) picked.push(s);
    for (const s of parts.has('muzzle') ? picked.slice(0, Number(process.env.R6_52_SHOOTERS ?? 3)) : []) {
      for (const view of ['side', 'follow3p', 'fpv']) {
        if (view === 'side') {
          // free camera 1.4 m to the side of the barrel, level with it, looking at the flash
          const m = await hook<{ pos: Vec3; fwd: Vec3 } | null>(page, 'fx.muzzlePose', s.player, s.t);
          if (!m) continue;
          const l = Math.hypot(m.fwd[0], m.fwd[1]) || 1;
          const side: Vec3 = [-m.fwd[1] / l, m.fwd[0] / l, 0];
          const at: Vec3 = [m.pos[0] + m.fwd[0] * 0.3, m.pos[1] + m.fwd[1] * 0.3, m.pos[2] + m.fwd[2] * 0.3];
          await control(page, 'setCameraMode', 'free');
          await page.waitForTimeout(300);
          await camera(page, {
            eye: [at[0] + side[0] * 1.4, at[1] + side[1] * 1.4, at[2] + 0.15],
            target: at,
            fovDeg: 50,
          });
        } else {
          await camera(page, null);
          await control(page, 'follow', s.player);
          await control(page, 'setCameraMode', view);
          await page.waitForTimeout(800);
        }
        for (const age of [0.008, 0.03]) {
          const row: string[] = [];
          for (const on of [false, true]) {
            await unit52(page, on);
            const st2 = await seek(page, s.t + age);
            await snap(
              page,
              path.join(out, on ? 'u52' : 'u50', `muzzle-p${s.player}-${view}-${age.toFixed(3)}.png`),
            );
            row.push(`${on ? 'u52' : 'u50'} ${st2.particles} p ${st2.lights} lights`);
            if (on && view === 'side') {
              // the flash particles (the mesh's parts are the ones 0.3 m or wider): screen ends of each
              const rec = await hook<
                { w: number; h: number; tile: number; a: number; ndc: [number, number][] }[]
              >(page, 'fx.records');
              for (const r of rec.filter((x) => x.w >= 0.3))
                log(
                  `  flash part w ${r.w.toFixed(2)} h ${r.h.toFixed(3)} tile ${r.tile} a ${r.a.toFixed(2)} ndc ${JSON.stringify(r.ndc)}`,
                );
            }
          }
          log(`muzzle p${s.player} t=${s.t.toFixed(3)} ${view} age ${age}: ${row.join(', ')}`);
        }
      }
    }
    await camera(page, null);
    await control(page, 'setCameraMode', 'free');
    await page.waitForTimeout(500);

    // particle counts, lights and frame cost at busy moments, off / on interleaved
    const busy = events
      .filter((e) => ['frag', 'nitro', 'breach', 'hardBreach', 'stun', 'emp', 'breachRound'].includes(e.kind))
      .slice(0, parts.has('busy') ? 4 : 0)
      .map((e) => ({ e, t: e.t + (e.kind === 'nitro' ? 0.5 : 0.2) }));
    const rows: Record<string, unknown>[] = [];
    for (const { e, t } of busy) {
      const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, 7);
      await camera(page, vp ? { ...vp, fovDeg: 70 } : null);
      for (let rep = 0; rep < 3; rep++)
        for (const on of [false, true]) {
          await unit52(page, on);
          await seek(page, t);
          const c = await cost(page, 90);
          rows.push({ t, on, rep, near: `${e.kind}#${e.id}`, ...c });
          log(
            `busy ${e.kind}#${e.id} t=${t.toFixed(2)} ${on ? 'u52' : 'u50'} rep ${rep}: ${JSON.stringify(c)}`,
          );
        }
    }
    if (rows.length) fs.writeFileSync(path.join(out, 'cost.json'), JSON.stringify(rows, null, 1));
    await camera(page, null);

    // seek-back exactness with unit 52 on (sub-emitters are closed form too)
    await unit52(page, true);
    const boom = parts.has('seek')
      ? events.find((e) => ['frag', 'nitro', 'breach', 'hardBreach', 'breachRound'].includes(e.kind))
      : undefined;
    if (boom) {
      for (const age of [0.1, 0.4]) {
        const a = (await seek(page, boom.t + age)).checksum;
        await seek(page, boom.t + 20);
        await seek(page, boom.t - 5);
        const b = (await seek(page, boom.t + age)).checksum;
        log(`seek-back ${boom.kind}#${boom.id} +${age}: ${a} → ${b}`);
        expect(b).toBe(a);
      }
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
