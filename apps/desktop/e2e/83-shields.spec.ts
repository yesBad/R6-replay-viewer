/**
 * Unit 83 (shields): operator shields (Blitz, Montagne, Fuze) on the left hand in first and third person,
 * and deployable shields in the world.
 *
 *  - Mock: the `characters.shields` hook answers and switches; the mock round (no fpanim.json) draws no shield.
 *  - Real data (R6_REAL=1): the round's shield carriers (the hook's `carriers`), at the first R6_SH83_TIMES
 *    where each one is drawn: a follow3p shot, a front shot (the follow camera sits behind) and an fpv shot,
 *    with the shield frame and fold state logged; shield on / off A/B (draw calls, triangles, pixels);
 *    then close-ups of the deployable shields (devices and barricades whose uid or name is a shield).
 *  - Unit 83b, Clash's CCE (a pawn-rooted shield, the hook's `carriers[].pawn` state spans): its shots are
 *    taken at the middle of its first `equipped` spans (in her hands), then one `secondary` and one `world`
 *    (deployed) time each, where no shield is on her.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\83\assets [R6_SHOTS_OUT=…]
 *   [R6_SH83_TIMES=20,45,…] [R6_SH83_PLAYERS=8,…]
 *   bun run --cwd apps/desktop e2e 83-shields.spec.ts --retries=0
 *
 * Shots carry the HUD's player names: they stay under %TEMP%.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const DEFAULT_TIMES = '20,30,40,48,60,75,90,110,130';
/** The Deployable Shield's device uid (forge gadget names). */
const DEPLOYABLE = '248730238908';
/** Held shields with their own mount (shields.ts `SHIELD_MOUNTS`: Montagne) and Blitz's mount, for the A/B. */
const OWN_MOUNT = new Set(['199595513874']);
const BLITZ_MOUNT = [0.5, -0.5, 0.5, 0.5];

interface ShieldFrame {
  t: number;
  p: number[];
  q: number[];
  uid: string;
  state: string;
  pos?: number[];
  yaw?: number;
}
interface ShieldHook {
  on: boolean;
  fold: boolean;
  fp: number;
  tp: number;
  missing: number;
  carried: number;
  extended: number;
  moving: number;
  bakes: number;
  bakeMs: number;
  ms: number;
  cached: number;
  last: Record<string, ShieldFrame>;
  carriers: {
    player: number;
    hero: string;
    item?: string;
    held?: string;
    slot?: number;
    primary: boolean;
    toSlot?: number[];
    pawn?: Record<'equipped' | 'secondary' | 'world', [number, number][]>;
  }[];
}

/** Unit 83b: the middle of the first `n` spans at least `min` s long (rounded to 0.1 s). */
function spanTimes(spans: [number, number][] | undefined, n: number, min = 2): number[] {
  return (spans ?? [])
    .filter(([a, b]) => b - a >= min)
    .slice(0, n)
    .map(([a, b]) => Math.round(((a + b) / 2) * 10) / 10);
}

const shieldHook = (
  page: Page,
  f: {
    on?: boolean;
    fold?: boolean;
    reset?: boolean;
    clear?: boolean;
    mount?: Record<string, number[] | null>;
    force?: 'carried' | 'extended' | null;
  } = {},
) =>
  page.evaluate(
    (x) => (window.__r6test?.hooks['characters.shields'] as (o: unknown) => unknown)?.(x),
    f,
  ) as Promise<ShieldHook | undefined>;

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

test('shields: hook and switches on the mock round', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 30,
    view: 'follow3p',
  });
  try {
    for (const f of ['engine', 'map', 'camera', 'characters']) await waitForFeature(app.page, f);
    await app.page.waitForTimeout(700);
    const h = await shieldHook(app.page, { reset: true });
    expect(h?.on).toBe(true);
    expect((await shieldHook(app.page, { on: false }))?.on).toBe(false);
    expect((await shieldHook(app.page, { on: true, fold: false }))?.fold).toBe(false);
    await shieldHook(app.page, { fold: true });
    await app.page.waitForTimeout(500);
    // no game data in mock mode: no shield item, no shield drawn
    const after = await shieldHook(app.page);
    expect(after?.fp).toBe(0);
    expect(after?.tp).toBe(0);
    expect(after?.carriers).toEqual([]);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

/** Pixels whose RGB differ by more than 30 (sum) between two same-size screenshots, and their box. */
function pixelDiff(a: string, b: string) {
  const [pa, pb] = [a, b].map((f) => PNG.sync.read(fs.readFileSync(f)));
  let n = 0;
  const box = [Infinity, Infinity, -1, -1];
  for (let y = 0; y < pa.height; y++)
    for (let x = 0; x < pa.width; x++) {
      const i = (y * pa.width + x) * 4;
      const d =
        Math.abs(pa.data[i] - pb.data[i]) +
        Math.abs(pa.data[i + 1] - pb.data[i + 1]) +
        Math.abs(pa.data[i + 2] - pb.data[i + 2]);
      if (d <= 30) continue;
      n++;
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], y);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], y);
    }
  return { n, text: n ? `${n} px, box ${box[0]},${box[1]}–${box[2]},${box[3]}` : '0 px' };
}

test('shields: carriers in 3P / FP and deployable shields (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '83', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), `round ${path.basename(ROUND)}\n`);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-sh83-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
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
  try {
    const { page } = app;
    page.on('console', (m) => {
      if (m.type() === 'warning' || m.type() === 'error') log(`[${m.type()}] ${m.text()}`);
    });
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    const t0 = Date.now();
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false) &&
        (window.__r6test?.isReady('characters') ?? false),
      undefined,
      { timeout: 1_200_000, polling: 1000 },
    );
    log(`map + characters ready after ${Date.now() - t0} ms`);

    const settle = (frames: number) =>
      page
        .waitForFunction(
          (n) => {
            const e = window.__r6test?.call('engine') as { frames?: number } | undefined;
            const w = window as unknown as { __r6f?: number };
            if (w.__r6f === undefined) w.__r6f = e?.frames ?? 0;
            if ((e?.frames ?? 0) - w.__r6f >= (n as number)) {
              w.__r6f = undefined;
              return true;
            }
            return false;
          },
          frames,
          { timeout: 30_000, polling: 50 },
        )
        .catch(() => {});
    const seek = async (t: number, p: number, mode: string, frames = 8) => {
      await page.evaluate(
        ([tt, pp, mm]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(pp as number);
          c.setCameraMode(mm as never);
        },
        [t, p, mode] as const,
      );
      await settle(frames);
      return shieldHook(page);
    };
    const frameAt = (h: ShieldHook | undefined, key: string, t: number) => {
      const f = h?.last[key];
      return f && Math.abs(f.t - t) < 0.05 ? f : undefined;
    };
    const fmt = (f: ShieldFrame | undefined) =>
      f
        ? `shield ${f.uid} ${f.state} at ${f.p.map((v) => v.toFixed(3)).join(',')} q ${f.q.map((v) => v.toFixed(3)).join(',')}`
        : 'no shield';

    /** Front shot of a 3P player: the first azimuth (front-left first: the shield arm) the map leaves clear. */
    const front = async (pos: number[], yaw: number, file: string, at: readonly number[]) => {
      const [lx, ly] = at;
      const h = Math.max(0.6, Math.min(1.5, at[2]));
      const x = pos[0] + lx * Math.cos(yaw) - ly * Math.sin(yaw);
      const y = pos[1] + lx * Math.sin(yaw) + ly * Math.cos(yaw);
      const z = pos[2] + h;
      const want = 2.0;
      let best = { a: 0, d: 0 };
      for (const deg of [35, -35, 0, 70, -70, 110, -110, 180]) {
        const a = yaw + (deg * Math.PI) / 180;
        const dir = [-Math.sin(a), Math.cos(a), 0.15];
        const n = Math.hypot(dir[0], dir[1], dir[2]);
        const hit = await hook<{ distance: number } | null>(
          page,
          'engine.raycast',
          [x, y, z + 0.05],
          dir.map((v) => v / n),
          want + 0.3,
        );
        const d = hit?.distance ?? want + 0.3;
        if (d > best.d) best = { a, d };
        if (d >= want + 0.25) break;
      }
      const d = Math.max(0.7, Math.min(want, best.d - 0.15));
      const eye = [x - Math.sin(best.a) * d, y + Math.cos(best.a) * d, z + 0.05 + 0.15 * d];
      await hook(page, 'engine.setCamera', { eye, target: [x, y, z], fovDeg: 50 });
      await settle(4);
      await page.screenshot({ path: file });
      await hook(page, 'engine.setCamera', null);
    };

    const roster = await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => { players: { operator: { name?: string } }[] } | null;
      };
      return (c.round()?.players ?? []).map((p, i) => p.operator.name ?? `p${i}`);
    });
    log(`roster ${roster.map((n, i) => `${i}:${n}`).join(' ')}`);
    const times = (process.env.R6_SH83_TIMES ?? DEFAULT_TIMES).split(',').map(Number).filter(Number.isFinite);

    // the carriers appear once their character (and its fpanim.json, version 8) has loaded: visit each
    // player in 3P once, then wait
    for (let i = 0; i < roster.length; i++) await seek(times[0], i, 'follow3p', 2);
    let h = await shieldHook(page);
    for (let i = 0; i < 90 && !h?.carriers.length; i++) {
      await page.waitForTimeout(1000);
      h = await shieldHook(page);
    }
    log(`carriers ${JSON.stringify(h?.carriers ?? [])}`);
    const only = process.env.R6_SH83_PLAYERS?.split(',').map(Number);
    // a hero with a shield item who took a primary weapon instead (no loadout match, a primary track: Fuze)
    // carries none
    for (const c of h?.carriers ?? [])
      if (c.slot === undefined && c.primary) log(`p${c.player} ${c.hero}: not carrying (a primary weapon)`);
    const carriers = (h?.carriers ?? []).filter(
      (c) => (!only || only.includes(c.player)) && (c.slot !== undefined || !c.primary),
    );

    let drawn3p = 0;
    let drawnFp = 0;
    const shots: string[] = [];
    for (const c of carriers) {
      const tag = `p${c.player}-${c.hero}`;
      // unit 83b: a pawn-rooted shield is in her hands over its `equipped` spans only
      if (c.pawn)
        log(
          `${tag} pawn shield spans: ${Object.entries(c.pawn)
            .map(([k, v]) => `${k} ${v.map(([a, b]) => `${a.toFixed(1)}–${b.toFixed(1)}`).join(' ')}`)
            .join(' | ')}`,
        );
      const ctimes = c.pawn ? spanTimes(c.pawn.equipped, 4) : times;
      // warm the shield model (bakes of the carried pose load on first use)
      for (const t of ctimes) await seek(t, c.player, 'follow3p', 2);
      await page.waitForTimeout(8000);
      let n = 0;
      let firstT: number | undefined;
      for (const t of ctimes) {
        if (n >= 2) break;
        const before = (await shieldHook(page))?.missing ?? 0;
        const r = await seek(t, c.player, 'follow3p');
        const f = frameAt(r, String(c.player), t);
        if (!f) {
          const why = (r?.missing ?? 0) > before ? 'model not loaded' : 'dead, down or another item in hand';
          log(`${tag} t ${t}: ${fmt(f)} (${why})`);
          continue;
        }
        n++;
        drawn3p++;
        const f3 = path.join(out, `${tag}-t${t}-follow3p.png`);
        await page.screenshot({ path: f3 });
        log(`${path.basename(f3)}: ${fmt(f)}`);
        shots.push(f3);
        if (f.pos && f.yaw !== undefined) {
          const ff = path.join(out, `${tag}-t${t}-front.png`);
          await front(f.pos, f.yaw, ff, f.p);
          shots.push(ff);
          log(`${path.basename(ff)}`);
        }
        const rf = await seek(t, c.player, 'fpv');
        const ffp = frameAt(rf, 'fp', t);
        const fv = path.join(out, `${tag}-t${t}-fpv.png`);
        await page.screenshot({ path: fv });
        shots.push(fv);
        if (ffp) drawnFp++;
        log(`${path.basename(fv)}: ${fmt(ffp)}`);

        // A/B at the first drawn time: shield on / off, 3P front and FP
        if (n === 1) {
          firstT = t;
          for (const mode of ['follow3p', 'fpv']) {
            const ab: Record<string, string> = {};
            const rows: string[] = [];
            for (const on of [true, false]) {
              await shieldHook(page, { on, reset: true });
              const r2 = await seek(t, c.player, mode);
              const b = await hook<
                { drawCalls: number; triangles: number; msPerFrameSynced: number } | undefined
              >(page, 'engine.bench', { frames: 20 });
              const file = path.join(out, `ab-${tag}-t${t}-${mode}-${on ? 'on' : 'off'}.png`);
              const fr = frameAt(r2, mode === 'fpv' ? 'fp' : String(c.player), t);
              if (mode === 'follow3p' && f.pos && f.yaw !== undefined) await front(f.pos, f.yaw, file, f.p);
              else await page.screenshot({ path: file });
              ab[on ? 'on' : 'off'] = file;
              rows.push(
                `${on ? 'on ' : 'off'} draws ${b?.drawCalls} tris ${b?.triangles} ${b?.msPerFrameSynced.toFixed(1)} ms | ${fmt(fr)}`,
              );
            }
            await shieldHook(page, { on: true });
            rows.push(`pixels on vs off: ${pixelDiff(ab.on, ab.off).text}`);
            log(`ab ${tag} ${mode} t ${t}:\n  ${rows.join('\n  ')}`);
          }
          // a shield with its own mount: the same views on Blitz's mount (the mount before the fix)
          if (c.held && OWN_MOUNT.has(c.held)) {
            await shieldHook(page, { mount: { [c.held]: BLITZ_MOUNT } });
            const r2 = await seek(t, c.player, 'follow3p');
            const fr = frameAt(r2, String(c.player), t);
            const fb = path.join(out, `${tag}-t${t}-front-blitzmount.png`);
            if (f.pos && f.yaw !== undefined) await front(f.pos, f.yaw, fb, f.p);
            await seek(t, c.player, 'fpv');
            const fv2 = path.join(out, `${tag}-t${t}-fpv-blitzmount.png`);
            await page.screenshot({ path: fv2 });
            await shieldHook(page, { mount: { [c.held]: null } });
            log(
              `mount A/B ${tag} t ${t}: Blitz's mount ${fmt(fr)} → ${path.basename(fb)}, ${path.basename(fv2)}`,
            );
          }
        }
      }
      // unit 83b: one time with her secondary in use and one with the CCE deployed: nothing on her
      for (const [state, list] of Object.entries(c.pawn ?? {}).filter(([k]) => k !== 'equipped')) {
        const t = spanTimes(list, 1, 1)[0];
        if (t === undefined) continue;
        const r = await seek(t, c.player, 'follow3p');
        const f3 = path.join(out, `${tag}-t${t}-${state}-follow3p.png`);
        await page.screenshot({ path: f3 });
        await seek(t, c.player, 'fpv');
        const fv = path.join(out, `${tag}-t${t}-${state}-fpv.png`);
        await page.screenshot({ path: fv });
        shots.push(f3, fv);
        log(
          `${tag} ${state} t ${t}: ${fmt(frameAt(r, String(c.player), t))} → ${path.basename(f3)}, ${path.basename(fv)}`,
        );
      }
      // extended: shortly after each switch to the shield slot (the unfold clip lasts 1 s); a folding
      // shield whose round never switches to its slot (every Montagne round seen): forced at the first time
      const ext: { t: number; forced: boolean }[] = (c.toSlot ?? [])
        .slice(0, 2)
        .flatMap((ts) => [0.5, 2].map((dt) => ({ t: Math.round((ts + dt) * 100) / 100, forced: false })));
      if (!ext.length && firstT !== undefined && c.held && OWN_MOUNT.has(c.held))
        ext.push({ t: firstT, forced: true });
      for (const { t, forced } of ext) {
        if (forced) await shieldHook(page, { force: 'extended' });
        try {
          const r = await seek(t, c.player, 'follow3p');
          const f = frameAt(r, String(c.player), t);
          if (!f) {
            log(`${tag} extended t ${t}: ${fmt(f)}`);
            continue;
          }
          const f3 = path.join(out, `${tag}-t${t}-ext-follow3p.png`);
          await page.screenshot({ path: f3 });
          shots.push(f3);
          if (f.pos && f.yaw !== undefined) {
            const ff = path.join(out, `${tag}-t${t}-ext-front.png`);
            await front(f.pos, f.yaw, ff, f.p);
            shots.push(ff);
          }
          const rf = await seek(t, c.player, 'fpv');
          const fv = path.join(out, `${tag}-t${t}-ext-fpv.png`);
          await page.screenshot({ path: fv });
          shots.push(fv);
          const how = forced ? ' (forced)' : '';
          log(`${tag} extended${how} t ${t}: 3P ${fmt(f)} | FP ${fmt(frameAt(rf, 'fp', t))}`);
        } finally {
          if (forced) await shieldHook(page, { force: null });
        }
      }
    }
    const hk = await shieldHook(page);
    log(
      `counters: FP ${hk?.fp} 3P ${hk?.tp} missing ${hk?.missing} carried ${hk?.carried} extended ${hk?.extended} moving ${hk?.moving} bakes ${hk?.bakes} (${hk?.bakeMs} ms) cached ${hk?.cached} shield ms ${hk?.ms}`,
    );

    // deployable shields: devices / barricades whose uid is the Deployable Shield or whose name is a shield
    interface Dev {
      entityId: string;
      kind?: string;
      uid?: string;
      name?: string;
      model: boolean;
      visible: boolean;
      pos: number[];
      center?: number[];
      oriented?: boolean;
    }
    const seen = new Set<string>();
    let deployables = 0;
    for (const t of times) {
      await seek(t, 0, 'follow3p', 4);
      let s = await hook<{ list: Dev[]; barricadeList: Dev[] }>(page, 'devices');
      for (let i = 0; i < 30 && s.list.some((d) => d.uid && !d.model); i++) {
        await page.waitForTimeout(1000);
        s = await hook<{ list: Dev[]; barricadeList: Dev[] }>(page, 'devices');
      }
      const all = [
        ...s.list.map((d) => ({ ...d, bar: false })),
        ...s.barricadeList.map((d) => ({ ...d, bar: true })),
      ].filter((d) => d.uid === DEPLOYABLE || /shield/i.test(d.name ?? ''));
      for (const d of all) {
        if (seen.has(d.entityId)) continue;
        seen.add(d.entityId);
        deployables++;
        log(
          `deployable t ${t}: ${d.bar ? 'barricade' : (d.kind ?? 'device')} ${d.entityId} uid ${d.uid} ${d.name ?? ''} model ${d.model} visible ${d.visible}${d.oriented === undefined ? '' : ` oriented ${d.oriented}`} pos ${d.pos.map((v) => v.toFixed(2)).join(',')}`,
        );
        if (!d.visible || seen.size > 4) continue;
        const c = d.center ?? [d.pos[0], d.pos[1], d.pos[2] + 0.5];
        let best = { free: -1, dir: [1, 0, 0] };
        for (const el of [0.3, 0.6])
          for (let k = 0; k < 16; k++) {
            const yaw = (k / 16) * Math.PI * 2;
            const dir = [Math.cos(el) * Math.cos(yaw), Math.cos(el) * Math.sin(yaw), Math.sin(el)];
            const hit = await hook<{ distance: number } | null>(page, 'engine.raycast', c, dir, 2.4);
            const free = hit ? hit.distance : 2.4;
            if (free > best.free + 0.05) best = { free, dir };
          }
        const dist = Math.max(0.4, Math.min(2.0, best.free - 0.2));
        const eye = c.map((v, i) => v + best.dir[i] * dist);
        await hook(page, 'engine.setCamera', { eye, target: c, fovDeg: 60 });
        await settle(6);
        const file = path.join(out, `deployable-t${t}-${d.entityId}.png`);
        await page.screenshot({ path: file });
        shots.push(file);
        log(`  ${path.basename(file)}`);
        await hook(page, 'engine.setCamera', null);
      }
    }
    log(`deployable shields seen: ${deployables}`);
    log(`shots:\n  ${shots.map((s) => path.basename(s)).join('\n  ')}`);
    if (carriers.length) expect(drawn3p + drawnFp).toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
