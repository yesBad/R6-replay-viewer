/**
 * Unit 126 (fp-recoil), real data only (R6_REAL=1): the first-person weapon through sustained fire, aimed
 * and from the hip, with `engine.experiment({ fpRecoil })` off (units 26 / 54 as merged) and on, on the
 * clip viewmodel (the game's FP clips) and the procedural one (`characters.animFp(false)`). Every frame of
 * each burst is seeked (seek-exact poses) and measured with `characters.vmSight`: the sight axis against
 * the camera axis (deg) and where the collimated reticle / aim point lands against the crosshair (px).
 *
 *   R6_REAL=1 [R6_126_ROUND=<.rec>] [R6_SHOTS_CACHE=<asset cache>] [R6_126_SEQ=name:player:t0:t1[:ads|hip];…]
 *   [R6_126_STEP=0.0333] [R6_126_OUT=<dir>] bun run --cwd apps/desktop e2e 126-fp-recoil.spec.ts
 *
 * Default round: Chalet R04 of the reference match (the 628-shot round), with a 1x ADS burst (player 3,
 * 22 rounds), a 2.5x ADS burst (player 7, 24 rounds) and a hip burst (player 8, 20 rounds). The numbers go
 * to %TEMP%\r6-e2e\126 (log.txt, summary.json); no screenshots are taken.
 *
 * Checks (fpRecoil on, the default): aimed, the sight axis stays within ADS_MAX_DEG of the camera axis and
 * the reticle within ADS_MAX_PX of the crosshair on both paths; at the hip the kick (the sight axis's pitch
 * range over the burst) stays under HIP_MAX_DEG on the procedural path.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const DEFAULT_ROUND = process.env.R6_REPLAY_DIR
  ? path.join(
      process.env.R6_REPLAY_DIR,
      'Match-2026-11-25_20-06-26-22976',
      'Match-2026-11-25_20-06-26-22976-R04.rec',
    )
  : '';
const ROUND = process.env.R6_126_ROUND ?? DEFAULT_ROUND;
const SEQ =
  process.env.R6_126_SEQ ?? 'ads1x:3:25.85:27.45:ads;ads25x:7:165.0:166.5:ads;hip:8:173.25:174.65:hip';
const STEP = Number(process.env.R6_126_STEP ?? 1 / 30);
/** Aimed through sustained fire (fpRecoil on): sight axis vs camera axis, and the reticle vs the crosshair. */
const ADS_MAX_DEG = 0.75;
const ADS_MAX_PX = 24;
/** Hip, procedural: the sight axis's pitch range over the burst (unit 26 swung it by several degrees). */
const HIP_MAX_DEG = 4;

type Hook = (...a: unknown[]) => unknown;
interface VmSight {
  path: string;
  reason?: string;
  visible: boolean;
  ads: number;
  zoom?: number;
  layers?: Record<string, number>;
  weapon?: { kind: string; slot?: number; itemUid?: string };
  probe?: {
    width: number;
    height: number;
    reticles: { center: [number, number]; yaw: number; pitch: number }[];
    aim?: [number, number];
  };
}
interface Sample {
  t: number;
  path: string;
  ads: number;
  /** Sight axis vs camera axis (deg). */
  pitch?: number;
  yaw?: number;
  /** Reticle (else aim point) offset from the screen centre (px). */
  dx?: number;
  dy?: number;
  fire?: number;
  nav?: number;
}

const pct = (xs: number[], q: number) => {
  if (!xs.length) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
};

function summarise(samples: Sample[], mode: string) {
  const fp = samples.filter((s) => s.pitch !== undefined);
  const aimed = fp.filter((s) => s.ads >= 0.95);
  const set = mode === 'ads' ? aimed : fp;
  const ang = set.map((s) => Math.hypot(s.pitch ?? 0, s.yaw ?? 0));
  const px = set.filter((s) => s.dx !== undefined).map((s) => Math.hypot(s.dx ?? 0, s.dy ?? 0));
  const pitches = set.map((s) => s.pitch ?? 0);
  let step = 0;
  for (let i = 1; i < set.length; i++)
    if (set[i].dx !== undefined && set[i - 1].dx !== undefined)
      step = Math.max(
        step,
        Math.hypot((set[i].dx ?? 0) - (set[i - 1].dx ?? 0), (set[i].dy ?? 0) - (set[i - 1].dy ?? 0)),
      );
  return {
    frames: samples.length,
    measured: set.length,
    paths: [...new Set(samples.map((s) => s.path))].join(','),
    angleMax: Math.max(0, ...ang),
    angleP95: pct(ang, 0.95),
    pxMax: Math.max(0, ...px),
    pxP95: pct(px, 0.95),
    pxMean: px.length ? px.reduce((a, b) => a + b, 0) / px.length : Number.NaN,
    pitchRange: pitches.length ? Math.max(...pitches) - Math.min(...pitches) : Number.NaN,
    stepMax: step,
    navMax: Math.max(0, ...set.map((s) => s.nav ?? 0)),
  };
}

test('unit 126: first-person kick and aimed hold through sustained fire (real data)', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND || !fs.existsSync(ROUND), 'set R6_REAL=1 and R6_126_ROUND (or R6_REPLAY_DIR)');
  const out = process.env.R6_126_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '126');
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'log.txt');
  fs.writeFileSync(logFile, '');
  const log = (m: string) => fs.appendFileSync(logFile, `${m}\n`);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-126-'));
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
  try {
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
    await page.waitForFunction(
      () => (window.__r6test?.call('optics') as { state?: string } | undefined)?.state === 'ready',
      undefined,
      { timeout: 900_000, polling: 1000 },
    );
    log(`ready after ${Date.now() - t0} ms`);

    const set = (recoil: boolean, clips: boolean) =>
      page.evaluate(
        ([r, c]) => {
          (window.__r6test?.hooks['engine.experiment'] as Hook | undefined)?.({ fpRecoil: r });
          (window.__r6test?.hooks['characters.animFp'] as Hook | undefined)?.(c);
        },
        [recoil, clips] as const,
      );
    /** Seek, wait for two rendered frames, read the sight. */
    const at = async (t: number, player: number): Promise<VmSight> => {
      await page.evaluate(
        ([tt, pp]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(pp as number);
          c.setCameraMode('fpv' as never);
        },
        [t, player] as const,
      );
      await page.evaluate(
        () =>
          new Promise<void>((res) => {
            const e0 = (window.__r6test?.call('engine') as { frames?: number } | undefined)?.frames ?? 0;
            const tick = () => {
              const e = (window.__r6test?.call('engine') as { frames?: number } | undefined)?.frames ?? 0;
              if (e - e0 >= 2) res();
              else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }),
      );
      return (await page.evaluate(() => window.__r6test?.call('characters.vmSight'))) as VmSight;
    };

    const seqs = SEQ.split(';')
      .filter(Boolean)
      .map((s) => {
        const [name, p, a, b, mode = 'ads'] = s.split(':');
        return { name, player: Number(p), t0: Number(a), t1: Number(b), mode };
      });
    // the hero fpanim files load on first use: wait until each sequence's first frame draws from clips
    await set(true, true);
    for (const q of seqs) {
      let s = await at(q.t0, q.player);
      const w0 = Date.now();
      while (s.path !== 'clip' && Date.now() - w0 < 300_000) {
        await page.waitForTimeout(2000);
        s = await at(q.t0 + 0.001, q.player);
      }
      log(
        `${q.name}: first frame ${s.path}${s.reason ? ` (${s.reason})` : ''} weapon ${JSON.stringify(s.weapon)}`,
      );
    }

    const summary: Record<string, unknown> = {};
    const failures: string[] = [];
    for (const q of seqs)
      for (const clips of [true, false])
        for (const recoil of [false, true]) {
          await set(recoil, clips);
          const samples: Sample[] = [];
          for (let t = q.t0; t <= q.t1 + 1e-6; t += STEP) {
            const s = await at(t, q.player);
            const r = s.probe?.reticles[0];
            const point = r?.center ?? s.probe?.aim;
            const smp: Sample = {
              t,
              path: s.visible ? s.path : 'hidden',
              ads: s.ads,
              fire: s.layers?.fire,
              nav: s.layers?.nav,
            };
            if (r) {
              smp.pitch = r.pitch;
              smp.yaw = r.yaw;
            }
            if (point && s.probe) {
              smp.dx = point[0] - s.probe.width / 2;
              smp.dy = point[1] - s.probe.height / 2;
            }
            samples.push(smp);
            log(
              `${q.name} ${clips ? 'clip' : 'proc'} fpRecoil=${recoil} t=${t.toFixed(3)} ${smp.path} ads ${s.ads.toFixed(2)} zoom ${s.zoom?.toFixed(2)} axis ${smp.pitch?.toFixed(3)}/${smp.yaw?.toFixed(3)}° px ${smp.dx?.toFixed(1)},${smp.dy?.toFixed(1)} layers ${JSON.stringify(s.layers ?? {})}`,
            );
          }
          const key = `${q.name}/${clips ? 'clip' : 'procedural'}/${recoil ? 'on' : 'off'}`;
          const m = summarise(samples, q.mode);
          summary[key] = m;
          log(`SUMMARY ${key} ${JSON.stringify(m)}`);
          if (!recoil) continue;
          const wanted = clips ? 'clip' : 'procedural';
          if (!m.paths.split(',').includes(wanted)) {
            failures.push(`${key}: no ${wanted} frames (${m.paths})`);
            continue;
          }
          if (q.mode === 'ads') {
            if (!(m.measured > 5)) failures.push(`${key}: only ${m.measured} aimed frames measured`);
            if (m.angleMax > ADS_MAX_DEG) failures.push(`${key}: sight axis ${m.angleMax.toFixed(2)}° off`);
            if (m.pxMax > ADS_MAX_PX) failures.push(`${key}: reticle ${m.pxMax.toFixed(1)} px off`);
          } else if (!clips && m.pitchRange > HIP_MAX_DEG)
            failures.push(`${key}: hip kick ${m.pitchRange.toFixed(2)}°`);
        }
    fs.writeFileSync(path.join(out, 'summary.json'), JSON.stringify(summary, null, 1));
    await page.evaluate(() => {
      (window.__r6test?.hooks['engine.experiment'] as Hook | undefined)?.({ reset: true });
      (window.__r6test?.hooks['characters.animFp'] as Hook | undefined)?.(true);
    });
    log(`failures: ${JSON.stringify(failures)}`);
    expect(failures).toEqual([]);
  } finally {
    await app.close();
  }
});
