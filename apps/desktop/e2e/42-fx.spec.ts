/**
 * Unit 42 (fx): gameplay effects on the mock round, framed with the engine camera override.
 *
 * Mock timeline used: player 5 fires 5 rounds at 60.00–60.32 s (muzzle flash, light, smoke wisps); player
 * 4's frag grenade comes to rest at (12, 2, 3.6) on 2F and explodes at 143 s. The mock round has no smoke
 * grenade, so a smoke cloud and a stun are injected with the `fx.inject` test hook (1F, t = 50 s).
 * Seeking back to an earlier time must reproduce the same particles (checksum of the particle buffer).
 * Screenshots: %TEMP%\r6-e2e\42\mock\*.png.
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
  muzzleFlashes: number;
  wisps: number;
  overlay: { smoke: number; blind: number };
  atlasDone: boolean;
  frameMs: number;
  time: number;
  checksum: string;
}

const ROOT = path.join(process.env.TEMP ?? tmpdir(), 'r6-e2e', '42');

/** Screenshot to %TEMP%\r6-e2e\42\<name>.png (`mock/…`, `real/<round>/…`). */
async function snap(page: Page, name: string): Promise<void> {
  const file = path.join(ROOT, name.includes('/') ? '' : 'mock', `${name}.png`);
  mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file });
}

/** Call a renderer test hook that takes arguments. */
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

async function fx(page: Page): Promise<FxStats> {
  return hook<FxStats>(page, 'fx');
}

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
  await page.waitForTimeout(500); // follow / mode blends
}

async function ready(page: Page): Promise<void> {
  for (const f of ['engine', 'map', 'camera', 'characters', 'fx']) await waitForFeature(page, f);
  await page.waitForTimeout(500);
}

const launch = () =>
  launchApp({ mock: true, screen: 'player', round: 'mock:1', paused: true, seek: 59, view: 'follow3p' });

test('muzzle flash, light and smoke wisps at shot times (3P), light only in first person', async () => {
  const app = await launch();
  const page = app.page;
  try {
    await ready(page);
    const s0 = await fx(page);
    expect(s0.atlasDone).toBe(true);
    expect(s0.counts.frag).toBe(1);
    await control(page, 'follow', 5);
    const at = await seek(page, 60.17); // round 3 fired at 60.16
    expect(at.muzzleFlashes).toBeGreaterThan(0);
    expect(at.lights).toBeGreaterThan(0);
    expect(at.wisps).toBeGreaterThan(0);
    expect(await canvasNonBlank(page)).toBe(true);
    await snap(page, 'muzzle-3p-60.17');

    // side view of the shooter
    const p5 = (await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        sceneAt(t: number): { players: { pos: Vec3 }[] } | null;
      };
      return c.sceneAt(60.17)?.players[5].pos;
    })) as Vec3;
    await camera(page, {
      eye: [p5[0] + 2.2, p5[1] - 1.6, p5[2] + 1.7],
      target: [p5[0], p5[1] + 0.6, p5[2] + 1.4],
      fovDeg: 55,
    });
    await seek(page, 60.17);
    await snap(page, 'muzzle-side-60.17');
    const after = await seek(page, 60.6); // 0.28 s after the last round: wisps only
    expect(after.muzzleFlashes).toBe(0);
    expect(after.wisps).toBeGreaterThan(0);
    await snap(page, 'muzzle-side-60.60');
    expect((await seek(page, 62)).wisps).toBe(0);
    await camera(page, null);

    await control(page, 'setCameraMode', 'fpv');
    const fp = await seek(page, 60.17);
    expect(fp.muzzleFlashes).toBe(0); // the viewmodel (unit 39) draws the first-person flash
    expect(fp.lights).toBeGreaterThan(0);
    await snap(page, 'muzzle-1p-60.17');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('frag explosion: fireball, sparks, debris and smoke over time; seeking back is exact', async () => {
  const app = await launch();
  const page = app.page;
  try {
    await ready(page);
    await camera(page, { eye: [12, -4.5, 5.3], target: [12, 2, 4.1] });
    const sums: Record<string, string> = {};
    for (const t of [142.9, 143.02, 143.1, 143.3, 144, 145.5, 148]) {
      const s = await seek(page, t);
      sums[t] = s.checksum;
      if (t < 143) expect(s.active.frag ?? 0).toBe(0);
      else expect(s.active.frag, `t=${t}`).toBe(1);
      if (t === 143.02) {
        expect(s.particles).toBeGreaterThan(60);
        expect(s.lights).toBeGreaterThan(0);
      }
      await snap(page, `frag-${t.toFixed(2)}`);
    }
    expect((await seek(page, 150)).active.frag ?? 0).toBe(0);
    for (const t of [143.1, 145.5, 143.02]) {
      const s = await seek(page, t);
      expect(s.checksum, `seek back to ${t}`).toBe(sums[t]);
    }
    await snap(page, 'frag-143.02-after-seek-back');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('smoke grenade cloud (injected): expands, blocks sight, dissipates; inside view; stun white-out', async () => {
  const app = await launch();
  const page = app.page;
  try {
    await ready(page);
    await hook(page, 'fx.inject', [{ kind: 'smoke', t: 50, pos: [-4, 0, 0.05] }]);
    await camera(page, { eye: [-4, -8.5, 1.9], target: [-4, 0, 1.1] });
    const depth = () => hook<number>(page, 'fx.opticalDepth', [-10, 0, 1.2], [2, 0, 1.2]);
    const sums: Record<string, string> = {};
    const through: Record<string, number> = {};
    for (const t of [50.3, 51, 53, 57, 60, 61.5, 62.7]) {
      const s = await seek(page, t);
      sums[t] = s.checksum;
      expect(s.active.smoke, `t=${t}`).toBe(1);
      through[t] = await depth();
      await snap(page, `smoke-${t.toFixed(1)}`);
    }
    console.log(`[42] smoke optical depth through the centre: ${JSON.stringify(through)}`);
    expect(through[51]).toBeGreaterThan(through[50.3]);
    expect(through[53]).toBeGreaterThan(2); // opaque: sight lines through it are blocked
    expect(through[57]).toBeGreaterThan(2);
    expect(through[62.7]).toBeLessThan(through[57]);
    // DURATION.smoke is 14.5 s (unit 50: the decoded cloud holds 11.2 s): gone after 64.5
    expect((await seek(page, 65)).active.smoke ?? 0).toBe(0);
    expect(await depth()).toBe(0);
    for (const t of [53, 50.3]) expect((await seek(page, t)).checksum, `seek back to ${t}`).toBe(sums[t]);
    await snap(page, 'smoke-50.3-after-seek-back');

    // camera inside the cloud: the veil overlay
    await camera(page, { eye: [-4, 0.5, 1.5], target: [-4, 6, 1.4] });
    const inside = await seek(page, 55);
    expect(inside.overlay.smoke).toBeGreaterThan(0.5);
    await snap(page, 'smoke-inside-55.0');
    await camera(page, null);

    // stun 2 m in front of the followed player (first person) → white-out
    await control(page, 'follow', 0);
    await control(page, 'setCameraMode', 'fpv');
    await seek(page, 66);
    const view = (await page.evaluate(() => {
      const c = window.__r6test?.call('camera') as {
        view: { eye: Vec3; q: [number, number, number, number] };
      };
      return c.view;
    })) as { eye: Vec3; q: [number, number, number, number] };
    const [x, y, z, w] = view.q;
    // rotate +Y (replay forward) by q
    const fwd: Vec3 = [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)];
    const flash: Vec3 = [view.eye[0] + fwd[0] * 2, view.eye[1] + fwd[1] * 2, view.eye[2] - 1.2];
    await hook(page, 'fx.inject', [{ kind: 'stun', t: 65.8, pos: flash }]);
    const blind = await seek(page, 66);
    console.log(`[42] stun: ${JSON.stringify(blind.overlay)} at ${JSON.stringify(flash)}`);
    expect(blind.overlay.blind).toBeGreaterThan(0.5);
    await snap(page, 'stun-1p-66.0');
    const later = await seek(page, 69.5);
    expect(later.overlay.blind).toBeLessThan(blind.overlay.blind);
    await snap(page, 'stun-1p-69.5');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('frame cost with every effect active stays within a 60 fps budget', async () => {
  const app = await launch();
  const page = app.page;
  try {
    await ready(page);
    const kinds = ['smoke', 'gas', 'frag', 'nitro', 'breach', 'fire', 'emp', 'stun', 'thermite', 'debris'];
    await hook(
      page,
      'fx.inject',
      kinds.map((kind, i) => ({
        kind,
        t: 80 - (i % 3) * 0.4,
        pos: [-12 + i * 2.6, 2, 0.05],
        span: kind === 'thermite' ? 5 : undefined,
      })),
    );
    await camera(page, { eye: [-1, -9, 3], target: [-1, 2, 0.8], fovDeg: 75 });
    const s = await seek(page, 80.5);
    const bench = await hook<{ msPerFrameSynced: number; msPerFrameCpu: number }>(page, 'engine.bench', {
      frames: 120,
    });
    const after = await fx(page);
    console.log(
      `[42] all effects: ${JSON.stringify(s.active)} ${s.particles} particles, ${s.lights} lights, fx ${after.frameMs.toFixed(2)} ms; bench ${JSON.stringify(bench)}`,
    );
    expect(s.particles).toBeGreaterThan(300);
    expect(s.dropped).toBe(0);
    expect(after.frameMs).toBeLessThan(4);
    expect(bench.msPerFrameSynced).toBeLessThan(16.7);
    await snap(page, 'all-effects-80.5');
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
}

const ORDER = [
  'smoke',
  'frag',
  'stun',
  'breach',
  'hardBreach',
  'impact',
  'nitro',
  'claymore',
  'emp',
  'gas',
  'fire',
  'fireSpan',
  'thermite',
  'volcan',
  'concussion',
  'cluster',
  'flashPop',
  'breachRound',
  'pellet',
  'smallBlast',
  'microSmoke',
  'generic',
  'bomb',
  'debris',
  'sparks',
  'blood',
  'impactPuff',
];
const CLOUDS = new Set(['smoke', 'gas', 'microSmoke']);
const SMALL = new Set(['impactPuff', 'blood', 'sparks']);

function agesFor(e: RealEvent): number[] {
  if (CLOUDS.has(e.kind)) return [0.5, 2, 5, 9, 12];
  if (SMALL.has(e.kind)) return [0.03, 0.25];
  if (e.span > 0) return [0.3, Math.min(e.span * 0.5, 4), e.span + 0.5];
  return [-0.1, 0.03, 0.15, 0.6, 2.5];
}

/**
 * Real rounds (R6_FX_ROUNDS = ';'-separated .rec paths, R6_FX_CACHE = an asset cache folder of your own):
 * frames each real effect from a clear viewpoint and saves screenshots at several ages, plus muzzle
 * flashes at real shot times and a seek-back check. Output: %TEMP%\r6-e2e\42\real\<round>\.
 */
test('real rounds: effects at their replay times', async () => {
  const rounds = (process.env.R6_FX_ROUNDS ?? '').split(';').filter(Boolean);
  test.skip(process.env.R6_REAL !== '1' || rounds.length === 0, 'set R6_REAL=1 and R6_FX_ROUNDS');
  test.setTimeout(3_600_000);
  for (const rec of rounds) {
    const name = path.basename(rec, '.rec');
    const out = path.join(ROOT, 'real', name);
    mkdirSync(out, { recursive: true });
    const lines: string[] = [];
    const log = (m: string) => {
      lines.push(m);
      console.log(`[42 ${name}] ${m}`);
    };
    const ud = fs.mkdtempSync(path.join(tmpdir(), 'r6-fx-'));
    const settings = {
      ui: { firstRunCompleted: true, showIntroVideo: false },
      assets: {
        textureTier: 2,
        autoExtract: true,
        ...(process.env.R6_FX_CACHE ? { cacheDir: process.env.R6_FX_CACHE } : {}),
      },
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
      const events = await hook<RealEvent[]>(page, 'fx.events');
      const counts: Record<string, number> = {};
      for (const e of events) counts[e.kind] = (counts[e.kind] ?? 0) + 1;
      log(`events ${events.length} ${JSON.stringify(counts)}`);

      // free camera mode for framing: no first-person viewmodel in front of the override camera
      await control(page, 'setCameraMode', 'free');
      // pick: up to 2 of each big kind, 1 of each small one, at most 14 per round
      const picked: RealEvent[] = [];
      for (const k of ORDER) {
        const of = events.filter((e) => e.kind === k);
        const n = SMALL.has(k) || k === 'debris' ? 1 : 2;
        for (let i = 0; i < Math.min(n, of.length); i++) picked.push(of[Math.floor((i * of.length) / n)]);
      }
      for (const e of picked.slice(0, 14)) {
        const dist = CLOUDS.has(e.kind) ? 9 : SMALL.has(e.kind) ? 2.5 : 6;
        const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', e.id, dist);
        if (!vp) continue;
        await camera(page, { ...vp, fovDeg: 70 });
        for (const age of agesFor(e)) {
          const s = await seek(page, e.t + age);
          await snap(page, `real/${name}/${e.kind}-${e.id}-${age.toFixed(2)}`);
          log(
            `${e.kind}#${e.id} t=${e.t.toFixed(2)} ${e.source} age ${age}: ${s.particles} particles, ${s.lights} lights, overlay ${JSON.stringify(s.overlay)}`,
          );
        }
      }

      // seek-back exactness on real data
      const boom = events.find((e) => !CLOUDS.has(e.kind) && !SMALL.has(e.kind) && e.span === 0);
      const cloud = events.find((e) => CLOUDS.has(e.kind));
      for (const e of [boom, cloud]) {
        if (!e) continue;
        const a = (await seek(page, e.t + 0.4)).checksum;
        await seek(page, e.t + 30);
        await seek(page, e.t - 5);
        const b = (await seek(page, e.t + 0.4)).checksum;
        log(`seek-back ${e.kind}#${e.id}: ${a} → ${b}`);
        expect(b).toBe(a);
      }
      if (cloud) {
        const vp = await hook<{ eye: Vec3; target: Vec3 } | null>(page, 'fx.viewpoint', cloud.id, 9);
        if (vp) await camera(page, vp);
        await seek(page, cloud.t + 3);
        const bench = await hook<{ msPerFrameSynced: number }>(page, 'engine.bench', { frames: 120 });
        const s = await fx(page);
        log(
          `bench in smoke: ${JSON.stringify(bench)}; fx ${s.frameMs.toFixed(2)} ms, ${s.particles} particles`,
        );
      }
      await camera(page, null);

      // muzzle flashes at real shot times (follow the shooter, 3P and 1P)
      const shots = await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as {
          round(): { events: { kind: string; t: number; player?: number }[] } | null;
        };
        return (c.round()?.events ?? [])
          .filter((e) => e.kind === 'shot' && e.player !== undefined)
          .map((e) => ({ t: e.t, player: e.player as number }));
      });
      log(`shot events: ${shots.length}`);
      const chosen = [shots[Math.floor(shots.length * 0.3)], shots[Math.floor(shots.length * 0.7)]].filter(
        Boolean,
      );
      for (const s of chosen) {
        await control(page, 'follow', s.player);
        for (const mode of ['follow3p', 'fpv']) {
          await control(page, 'setCameraMode', mode);
          const st = await seek(page, s.t + 0.01);
          await snap(page, `real/${name}/muzzle-${mode}-p${s.player}-${s.t.toFixed(2)}`);
          log(
            `muzzle ${mode} p${s.player} t=${s.t.toFixed(2)}: flashes ${st.muzzleFlashes}, lights ${st.lights}`,
          );
        }
      }
    } finally {
      fs.writeFileSync(
        path.join(out, 'log.txt'),
        `${lines.join('\n')}\n\nconsole errors:\n${app.consoleErrors.join('\n')}\n`,
      );
      await app.close();
    }
  }
});
