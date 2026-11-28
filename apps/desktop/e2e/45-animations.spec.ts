/**
 * Unit 45 (animations): the game's melee clips on the operator rig.
 *
 *  1. Mock round (R6_MOCK): the procedural mock animation library (main/assets/animMock.ts) is written into
 *     the app's asset cache before launch. The mock round has no melee events, so nothing is fetched
 *     (animLibrary 'idle'); after `characters.mockMelee` + `characters.animReload` the swing at 75 s plays
 *     as a clip (`characters` stats: animLibrary 'ready', animClips ≥ 1) instead of the procedural swing.
 *  2. R6_REAL=1 + R6_SHOTS_ROUND=<.rec> + R6_SHOTS_CACHE=<COPY of an asset cache>: the real round, before /
 *     after. The melee events come from the round itself (`round.events`, exported with the rec-parser CLI
 *     to %TEMP%\r6-e2e\45\<round>.json). For each swing: wind-up, impact and recovery times, a close
 *     camera on the attacker's front-right (shortened by a map raycast) and a follow3p view — first without
 *     the animation library in the cache (procedural swing), then with it (R6_ANIM_LIBRARY, default the
 *     CLI build at %TEMP%\r6-e2e\45\anims: `bun run --cwd packages/forge cli character anim library`)
 *     after `characters.animReload`. Output: R6_SHOTS_OUT or %TEMP%\r6-e2e\45\shots\ (+ shots.json).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { APP_DIR, canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

type Vec3 = [number, number, number];

interface Stats {
  players: number;
  tiers: number[];
  melees: number;
  animLibrary: string;
  animClips: number;
}

const SLUG = '45-animations';
const REPO = path.resolve(APP_DIR, '..', '..');
const TMP = path.join(os.tmpdir(), 'r6-e2e', '45');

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

const stats = (page: Page) => hook<Stats>(page, 'characters');

/** Write the R6_MOCK library with the main-process writer (bun resolves the workspace packages). */
function writeMockLibrary(cacheDir: string) {
  const mod = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'assets', 'animMock.ts').replace(/\\/g, '/');
  const script = path.join(cacheDir, '..', 'write-anims.ts');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    script,
    `import { writeMockAnimLibrary } from '${mod}';\nwriteMockAnimLibrary(process.argv[2]);\n`,
  );
  const r = spawnSync(process.platform === 'win32' ? 'bun.exe' : 'bun', [script, cacheDir], {
    cwd: REPO,
    encoding: 'utf8',
  });
  fs.rmSync(script, { force: true });
  if (r.status !== 0) throw new Error(`mock library: ${r.stderr || r.stdout || r.error}`);
}

test('mock round: the melee swing plays the library clip', async () => {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-45-mock-'));
  writeMockLibrary(path.join(ud, 'assets'));
  expect(fs.existsSync(path.join(ud, 'assets', 'anims', 'library.json'))).toBe(true);
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 75.06,
    view: 'follow3p',
    env: { R6_USER_DATA_DIR: ud },
  });
  try {
    for (const f of ['engine', 'map', 'camera', 'characters']) await waitForFeature(app.page, f);
    const before = await stats(app.page);
    // the mock round has melee events (unit 35's mock), so the library is fetched from the first frame;
    // none is playing at this time
    expect(before.animClips).toBe(0);
    expect(['loading', 'ready']).toContain(before.animLibrary);
    const events = (await app.page.evaluate(() =>
      window.__r6test?.call('characters.mockMelee'),
    )) as unknown[];
    expect(events.length).toBeGreaterThan(0);
    // test-injected melees don't fetch the library (only the round's own events do): load it now
    expect(await hook<boolean>(app.page, 'characters.animReload')).toBe(true);
    await app.page.waitForTimeout(500);
    expect(await canvasNonBlank(app.page)).toBe(true);
    const s = await stats(app.page);
    expect(s.animLibrary).toBe('ready');
    expect(s.animClips).toBeGreaterThanOrEqual(1);
    expect(s.melees).toBeGreaterThanOrEqual(s.animClips);
    await shot(app.page, SLUG, 'mock-3p-clip');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
    fs.rmSync(ud, { recursive: true, force: true });
  }
});

// ── real round ──

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const CACHE = process.env.R6_SHOTS_CACHE ?? '';

interface Track {
  playerIndex: number;
  t: number[];
  pos: number[];
  bodyT: number[];
  bodyQ: number[];
}

interface RoundJson {
  events: { kind: string; t: number; player?: number; victim?: number; hit?: boolean }[];
  tracks: Track[];
  players: { index: number; teamIndex: number }[];
}

/** Close-camera offsets around the attacker: [forward, right] in m (+0.35 m up). */
const SIDES: [number, number][] = [
  [1.6, 1.3],
  [1.6, -1.3],
  [0.3, 2],
  [0.3, -2],
  [-1.2, 1.6],
  [-1.2, -1.6],
];

function nearest(ts: number[], t: number): number {
  let best = 0;
  for (let i = 1; i < ts.length; i++) if (Math.abs(ts[i] - t) < Math.abs(ts[best] - t)) best = i;
  return best;
}

function rotate(q: number[], v: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

/** Player position and body frame (forward / right) at t from the exported round. */
function bodyAt(round: RoundJson, player: number, t: number) {
  const tr = round.tracks.find((x) => x.playerIndex === player);
  if (!tr?.t.length) return null;
  const i = nearest(tr.t, t);
  const pos: Vec3 = [tr.pos[3 * i], tr.pos[3 * i + 1], tr.pos[3 * i + 2]];
  const j = tr.bodyT.length ? nearest(tr.bodyT, t) : -1;
  const q = j >= 0 ? tr.bodyQ.slice(4 * j, 4 * j + 4) : [0, 0, 0, 1];
  return { pos, fwd: rotate(q, [0, 1, 0]), right: rotate(q, [1, 0, 0]) };
}

function exportRound(rec: string): RoundJson {
  const json = path.join(TMP, `${path.basename(rec, '.rec')}.json`);
  if (!fs.existsSync(json)) {
    fs.mkdirSync(TMP, { recursive: true });
    const r = spawnSync(
      process.platform === 'win32' ? 'bun.exe' : 'bun',
      ['run', '--cwd', path.join(REPO, 'packages', 'rec-parser'), 'cli', 'export', rec, json],
      { encoding: 'utf8' },
    );
    if (r.status !== 0) throw new Error(`export: ${r.stderr || r.stdout}`);
  }
  return JSON.parse(fs.readFileSync(json, 'utf8')) as RoundJson;
}

test('real round: melee swings before / after the game clips', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND || !CACHE, 'set R6_REAL=1, R6_SHOTS_ROUND and R6_SHOTS_CACHE (a copy)');
  const libSrc = process.env.R6_ANIM_LIBRARY ?? path.join(TMP, 'anims');
  expect(fs.existsSync(path.join(libSrc, 'library.json')), `animation library at ${libSrc}`).toBe(true);
  const out = process.env.R6_SHOTS_OUT ?? path.join(TMP, 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');

  const round = exportRound(ROUND);
  const swings = round.events.filter((e) => e.kind === 'melee' && e.player !== undefined);
  log(`melee events: ${JSON.stringify(swings.map((e) => ({ t: e.t, player: e.player, hit: e.hit })))}`);
  expect(swings.length).toBeGreaterThan(0);
  const PHASES: [string, number][] = [
    ['windup', -0.12],
    ['impact', 0],
    ['follow', 0.2],
    ['recover', 0.45],
  ];

  // "before": no library in the cache
  const animDir = path.join(CACHE, 'anims');
  fs.rmSync(animDir, { recursive: true, force: true });
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-45-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: Number(process.env.R6_SHOTS_TIER ?? 2), autoExtract: true, cacheDir: CACHE },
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
  const record: Record<string, unknown>[] = [];
  try {
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false),
      undefined,
      { timeout: 900_000, polling: 1000 },
    );
    await page.waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, {
      timeout: 600_000,
    });
    await page.waitForTimeout(3000);

    const pass = async (label: 'before' | 'after') => {
      for (const [k, e] of swings.entries()) {
        const p = e.player as number;
        for (const [phase, dt] of PHASES) {
          const t = e.t + dt;
          await page.evaluate(
            ([tt, pp]) => {
              const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
              c.seek(tt);
              c.follow(pp);
              c.setCameraMode('follow3p' as never);
            },
            [t, p] as const,
          );
          const body = bodyAt(round, p, t);
          if (body) {
            // close camera on the attacker: front-right first, then the other sides (the swing often
            // faces a wall); the first side with ≥ 1.6 m of free sight, else the freest one
            const target: Vec3 = [body.pos[0], body.pos[1], body.pos[2] + 1.15];
            let best: { eye: Vec3; free: number } | null = null;
            for (const [f, r] of SIDES) {
              const dir: Vec3 = [
                body.fwd[0] * f + body.right[0] * r,
                body.fwd[1] * f + body.right[1] * r,
                0.35,
              ];
              const len = Math.hypot(...dir);
              const unit = dir.map((v) => v / len);
              const hit = await hook<{ distance: number } | null>(page, 'engine.raycast', target, unit, len);
              const free = hit ? Math.max(0, hit.distance - 0.15) : len;
              const eye = target.map((v, a) => v + unit[a] * free) as Vec3;
              if (!best || free > best.free) best = { eye, free };
              if (free >= 1.6) break;
            }
            if (best) await hook(page, 'engine.setCamera', { eye: best.eye, target, fovDeg: 60 });
          }
          await page.waitForTimeout(1200);
          const s = await stats(page);
          const name = `${label}-m${k}-${phase}`;
          await page.screenshot({ path: path.join(out, `${name}.png`) });
          await hook(page, 'engine.setCamera', null);
          await page.waitForTimeout(600);
          await page.screenshot({ path: path.join(out, `${name}-follow3p.png`) });
          record.push({
            name,
            t,
            player: p,
            hit: e.hit,
            animLibrary: s.animLibrary,
            animClips: s.animClips,
            melees: s.melees,
            tier: s.tiers[p],
          });
          log(
            `${name}: t=${t.toFixed(3)} tier ${s.tiers[p]} melees ${s.melees} animClips ${s.animClips} (${s.animLibrary})`,
          );
        }
      }
    };

    await pass('before');
    expect(record.every((r) => r.animClips === 0)).toBe(true);

    // "after": publish the library into the cache and re-read it
    fs.cpSync(libSrc, animDir, { recursive: true });
    expect(await hook<boolean>(page, 'characters.animReload')).toBe(true);
    expect((await stats(page)).animLibrary).toBe('ready');
    const n = record.length;
    await pass('after');
    const after = record.slice(n);
    // the attacker (drawn at tier 2) plays a clip through the swing
    const impacts = after.filter((r) => String(r.name).endsWith('impact') && r.tier === 2);
    for (const r of impacts) expect(r.animClips as number).toBeGreaterThanOrEqual(1);
    fs.writeFileSync(path.join(out, 'shots.json'), JSON.stringify(record, null, 1));
    log(`shots in ${out}`);
  } finally {
    await app.close();
  }
});
