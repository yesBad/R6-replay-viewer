/**
 * Unit 56 (ads-polish), real data only (R6_REAL=1): first person at the hip and aiming down sights for every
 * player of a round, with the `characters.vmSight` diagnostics of each frame (how the viewmodel was posed,
 * the eyepiece's share of the screen height, where the collimated reticle lands and how far the sight axis is
 * off the camera axis) and a centre crop of every ADS frame. With R6_ADS_AB=1 each frame is also taken with
 * unit 56's switches off (`characters.adsPolish(false)`: unit 54 / 55 as merged) for before / after pairs.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\56\assets [R6_SHOTS_OUT=…] [R6_ADS_AB=1]
 *   [R6_ADS_PLAYERS=0,1,…] [R6_ADS_TIMES=5:45.75:hip,5:47.25:ads] bun run --cwd apps/desktop e2e 56-ads-polish.spec.ts
 *
 * Shots carry the HUD's player names: they stay under %TEMP%.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
const AB = process.env.R6_ADS_AB === '1';
/** Reticle brightness calibration: extra shots of every explicit ADS frame at these intensities. */
const CAL = (process.env.R6_ADS_CAL ?? '').split(',').filter(Boolean).map(Number);
/** Viewmodel FOV calibration: extra shots of every explicit frame at these hip viewmodel FOVs. */
const VMBASE = (process.env.R6_ADS_VMBASE ?? '').split(',').filter(Boolean).map(Number);

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface VmSight {
  path: string;
  reason?: string;
  visible: boolean;
  ads: number;
  zoom?: number;
  hero?: string;
  weapon?: { kind: string; slot?: number; itemUid?: string; entityId?: string };
  layers?: Record<string, number>;
  hipFrom?: string;
  shift?: number[];
  info?: { sightHeight: number; magnification?: number; eyepiece?: number };
  probe?: {
    width: number;
    height: number;
    fov: number;
    compression: number;
    vmFov: number;
    eyepiece?: { fracH: number; fracW: number; center: [number, number]; distance: number };
    lenses: { y: number; depth: number; fracH: number }[];
    reticles: {
      center: [number, number];
      yaw: number;
      pitch: number;
      inWindow: boolean;
      window: Box;
      sizePx?: number;
    }[];
    aim?: [number, number];
    weapon?: Box;
  };
}

/** Reticle pixel read-out around a screen point: the strongest red / green dominance and its colour. */
function reticlePixels(png: PNG, cx: number, cy: number, r: number) {
  let best = { score: 0, rgb: [0, 0, 0] as number[], at: [0, 0] as number[] };
  let red = 0;
  let green = 0;
  for (let y = Math.max(0, Math.round(cy - r)); y <= Math.min(png.height - 1, Math.round(cy + r)); y++)
    for (let x = Math.max(0, Math.round(cx - r)); x <= Math.min(png.width - 1, Math.round(cx + r)); x++) {
      const k = 4 * (y * png.width + x);
      const R = png.data[k];
      const G = png.data[k + 1];
      const B = png.data[k + 2];
      const sr = R - Math.max(G, B);
      const sg = G - Math.max(R, B);
      if (sr > 60) red++;
      if (sg > 60) green++;
      const s = Math.max(sr, sg);
      if (s > best.score) best = { score: s, rgb: [R, G, B], at: [x, y] };
    }
  return { ...best, redPx: red, greenPx: green };
}

function crop(png: PNG, cx: number, cy: number, half: number, file: string) {
  const x0 = Math.max(0, Math.min(png.width - 2 * half, Math.round(cx - half)));
  const y0 = Math.max(0, Math.min(png.height - 2 * half, Math.round(cy - half)));
  const w = Math.min(2 * half, png.width);
  const h = Math.min(2 * half, png.height);
  const out = new PNG({ width: w, height: h });
  PNG.bitblt(png, out, x0, y0, w, h, 0, 0);
  fs.writeFileSync(file, PNG.sync.write(out));
}

test('ads polish: hip and ADS per player, sight diagnostics (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '56', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');
  const records: unknown[] = [];

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-ads-'));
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
  await page.waitForFunction(
    () => (window.__r6test?.call('optics') as { state?: string } | undefined)?.state === 'ready',
    undefined,
    { timeout: 900_000, polling: 1000 },
  );
  log(`optics ready after ${Date.now() - t0} ms`);
  // the FP library section and the per-hero fpanim files load lazily: give them a first-person frame
  const roster = await page.evaluate(() => {
    const c = window.__r6test?.call('playbackControl') as {
      round: () => {
        header: { duration?: number };
        players: { operator: { name?: string; heroName?: string } }[];
      } | null;
    };
    const r = c.round();
    return {
      duration: r?.header.duration ?? 180,
      players: (r?.players ?? []).map((p, i) => ({
        i,
        op: p.operator.name ?? `p${i}`,
        hero: p.operator.heroName,
      })),
    };
  });
  log(`roster ${JSON.stringify(roster.players)}`);

  const seekFp = async (
    t: number,
    p: number,
    polish: boolean,
    intensity = Number.NaN,
    vmBase = Number.NaN,
  ) => {
    await page.evaluate(
      ([tt, pp, on, ri, vb]) => {
        const hook = window.__r6test?.hooks['characters.adsPolish'] as ((f: unknown) => unknown) | undefined;
        hook?.(on as boolean);
        hook?.({ reticleIntensity: ri as number, vmFovBase: vb as number });
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.pause();
        c.seek(tt as number);
        c.follow(pp as number);
        c.setCameraMode('fpv' as never);
      },
      [t, p, polish, intensity, vmBase] as const,
    );
    // settle on rendered frames, not wall time (the machine may be loaded)
    await page.waitForTimeout(1200);
    await page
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
        12,
        { timeout: 30_000, polling: 100 },
      )
      .catch(() => {});
    return (await page.evaluate(() => window.__r6test?.call('characters.vmSight'))) as VmSight;
  };

  // warm the FP clips: one first-person frame per player (fpanim.json per hero loads on first use)
  for (const pl of roster.players) await seekFp(Math.min(60, roster.duration / 2), pl.i, true);
  await page.waitForTimeout(3000);

  const playersEnv = process.env.R6_ADS_PLAYERS;
  const players = playersEnv ? playersEnv.split(',').map(Number) : roster.players.map((p) => p.i);
  const explicit = (process.env.R6_ADS_TIMES ?? '')
    .split(',')
    .filter(Boolean)
    .map((s) => {
      const [p, t, kind] = s.split(':');
      return { p: Number(p), t: Number(t), kind: kind ?? 'shot' };
    });

  const bad = (s: VmSight) => {
    const l = s.layers ?? {};
    const busy = ['draw', 'reload', 'throw', 'melee', 'sprint'].filter((k) => (l[k] ?? 0) > 0.05);
    return !s.visible || s.path !== 'clip' ? `${s.path}${s.reason ? ` (${s.reason})` : ''}` : busy.join('+');
  };

  const take = async (
    p: number,
    t: number,
    kind: string,
    op: string,
    cal: number[] = [],
    vmBases: number[] = [],
  ) => {
    const passes: { on: boolean; ri: number; vb: number }[] = [
      { on: true, ri: Number.NaN, vb: Number.NaN },
      ...(AB ? [{ on: false, ri: Number.NaN, vb: Number.NaN }] : []),
      ...cal.map((ri) => ({ on: true, ri, vb: Number.NaN })),
      ...vmBases.map((vb) => ({ on: true, ri: Number.NaN, vb })),
    ];
    for (const { on, ri, vb } of passes) {
      const s = await seekFp(t, p, on, ri, vb);
      const post = (
        (await page.evaluate(() => window.__r6test?.call('engine'))) as {
          post?: { exposure?: number; toneScale?: number; tone?: string; bloom?: boolean; lut?: boolean };
        }
      )?.post;
      const tag = Number.isFinite(ri) ? `i${ri}` : Number.isFinite(vb) ? `vb${vb}` : on ? 'after' : 'before';
      const file = `p${p}-${op}-${kind}-t${t.toFixed(2)}-${tag}.png`.replace(/[^\w.-]/g, '_');
      const full = path.join(out, file);
      await page.screenshot({ path: full });
      const png = PNG.sync.read(fs.readFileSync(full));
      const pr = s.probe;
      const sx = pr ? png.width / pr.width : 1;
      const sy = pr ? png.height / pr.height : 1;
      const ret = pr?.reticles.map((r) => ({
        ...r,
        px: reticlePixels(png, r.center[0] * sx, r.center[1] * sy, 14),
      }));
      const centre = reticlePixels(png, png.width / 2, png.height / 2, 14);
      if (kind !== 'hip') crop(png, png.width / 2, png.height / 2, 220, full.replace(/\.png$/, '-crop.png'));
      const rec = {
        player: p,
        op,
        kind,
        t,
        polish: on,
        intensity: ri,
        file,
        sight: s,
        post,
        reticlePx: ret,
        centrePx: centre,
      };
      records.push(rec);
      const r0 = ret?.[0];
      log(
        `  ${file}: ${s.path}${s.reason ? ` (${s.reason})` : ''} ads ${s.ads.toFixed(2)} zoom ${s.zoom?.toFixed(3)} w ${s.weapon?.kind}/${s.weapon?.slot} mag ${s.info?.magnification ?? '-'} layers ${JSON.stringify(s.layers ?? {})}${s.hipFrom ? ` hipFrom ${s.hipFrom}` : ''}${s.shift ? ` shift ${s.shift.map((x) => x.toFixed(3)).join(',')}` : ''} | fov ${pr?.fov.toFixed(1)} s ${pr?.compression.toFixed(2)} vmFov ${pr?.vmFov?.toFixed(1)} eyepiece ${pr?.eyepiece ? `${pr.eyepiece.fracH.toFixed(3)}H @${pr.eyepiece.distance.toFixed(3)}m` : '-'} lenses ${JSON.stringify(pr?.lenses?.map((l) => [+l.y.toFixed(3), +l.depth.toFixed(3), +l.fracH.toFixed(3)]))} reticle ${r0 ? `(${r0.center.map((x) => x.toFixed(0)).join(',')}) size ${ret?.map((r) => r.sizePx?.toFixed(1)).join('/')}px yaw ${r0.yaw.toFixed(2)} pitch ${r0.pitch.toFixed(2)} in ${r0.inWindow} px ${r0.px.score} ${JSON.stringify(r0.px.rgb)} red ${r0.px.redPx} green ${r0.px.greenPx}` : '-'} aim ${pr?.aim?.map((x) => x.toFixed(0)).join(',') ?? '-'} weapon ${pr?.weapon ? [pr.weapon.x0, pr.weapon.y0, pr.weapon.x1, pr.weapon.y1].map((x) => x.toFixed(0)).join(',') : '-'} | post exp ${post?.exposure} scale ${post?.toneScale} ${post?.tone} bloom ${post?.bloom} lut ${post?.lut} centre ${centre.score} ${JSON.stringify(centre.rgb)} red ${centre.redPx}`,
      );
    }
  };

  for (const e of explicit) {
    const op = roster.players[e.p]?.op ?? `p${e.p}`;
    log(`explicit player ${e.p} ${op} ${e.kind} t=${e.t}`);
    if (e.kind === 'ads') {
      // the replay zoom and the ADS weight around the shot (the weight follows the zoom, unit 56)
      const trace = await page.evaluate(
        ([pi, tt]) => {
          const c = window.__r6test?.call('playbackControl') as {
            sceneAt: (t: number) => { players: { zoom: number }[] } | null;
          };
          const out: string[] = [];
          for (let t = (tt as number) - 1.5; t <= (tt as number) + 0.75; t += 0.05)
            out.push(`${t.toFixed(2)}:${c.sceneAt(t)?.players[pi as number]?.zoom.toFixed(3)}`);
          return out.join(' ');
        },
        [e.p, e.t] as const,
      );
      log(`  zoom ${trace}`);
    }
    await take(e.p, e.t, e.kind, op, e.kind === 'ads' ? CAL : [], VMBASE);
  }

  for (const p of players) {
    const op = roster.players[p]?.op ?? `p${p}`;
    // candidate moments from the replay state alone (alive, on foot, not on a device)
    const cand = await page.evaluate(
      ([pi, dur]) => {
        const c = window.__r6test?.call('playbackControl') as {
          sceneAt: (t: number) => {
            players: {
              alive: boolean;
              present: boolean;
              viewing?: string;
              zoom: number;
              speed: number;
              weapon?: { entityId?: string };
            }[];
          } | null;
        };
        const at = (t: number) => {
          const s = c.sceneAt(t)?.players[pi as number];
          return s?.alive && s.present && !s.viewing ? s : null;
        };
        const ads: { t: number; w?: string }[] = [];
        const hip: { t: number; w?: string }[] = [];
        for (let t = 5; t < (dur as number) - 2; t += 0.25) {
          const a = at(t);
          if (!a) continue;
          const b = at(t - 0.4);
          const d = at(t + 0.4);
          if (b && d && a.zoom < 0.98 && b.zoom < 0.98 && d.zoom < 0.98)
            ads.push({ t, w: a.weapon?.entityId });
          const e = at(t - 1);
          const f = at(t + 1);
          if (e && f && a.zoom >= 0.995 && e.zoom >= 0.995 && f.zoom >= 0.995 && a.speed < 1.2)
            hip.push({ t, w: a.weapon?.entityId });
        }
        return { ads, hip };
      },
      [p, roster.duration] as const,
    );
    log(
      `player ${p} ${op} (${roster.players[p]?.hero}): ${cand.hip.length} hip / ${cand.ads.length} ADS candidates`,
    );
    // one hip and one ADS per held weapon, first moment whose frame is a settled clip pose
    for (const [kind, list] of [
      ['hip', cand.hip],
      ['ads', cand.ads],
    ] as const) {
      const seen = new Set<string>();
      let tries = 0;
      let last = -10;
      for (const c of list) {
        if (tries > 14 || seen.size >= 2) break;
        const w = c.w ?? '?';
        if (seen.has(w) || c.t - last < 1.5) continue;
        last = c.t;
        tries++;
        const s = await seekFp(c.t, p, true);
        const why = bad(s);
        if (why) {
          log(`  skip ${kind} t=${c.t} ${why}`);
          continue;
        }
        seen.add(w);
        await take(p, c.t, kind, op);
      }
    }
  }
  fs.writeFileSync(path.join(out, 'shots.json'), JSON.stringify(records, null, 1));
  await page.evaluate(() =>
    (window.__r6test?.hooks['characters.adsPolish'] as ((f: boolean) => unknown) | undefined)?.(true),
  );
  const engine = await page.evaluate(() => window.__r6test?.call('engine'));
  log(`engine ${JSON.stringify(engine).slice(0, 1500)}`);
  log(`shots in ${out}`);
  expect(records.length).toBeGreaterThan(0);
  await app.close();
});
