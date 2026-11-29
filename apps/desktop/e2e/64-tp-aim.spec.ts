/**
 * Unit 64 (tp-aim): third-person aim, ADS, lean and holds from the game's clips.
 *
 *  - Mock: the `characters.tpAim` hook answers and switches, and the mock round (no game data, no
 *    fpanim.json) plays no 3P aim clip.
 *  - Real data (R6_REAL=1): moments picked from the replay's own tracks (left / right lean, ADS, crouch,
 *    prone, sprint, standing), each shot from the follow camera and from the front-right with the clips on
 *    and off (A/B), a left-lean sequence as a contact sheet, draw calls and triangles on / off, the weapon
 *    pitch against the view pitch per stance and gait, and the per-character cost (playing, on / off
 *    interleaved).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\64\assets [R6_SHOTS_OUT=…]
 *   [R6_TP64_PER=2] [R6_TP64_COST=40:6]
 *   bun run --cwd apps/desktop e2e 64-tp-aim.spec.ts --retries=0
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

type Cat = 'stand' | 'crouch' | 'prone' | 'sprint' | 'lowered';

interface AimHook {
  on: boolean;
  frames: number;
  ms: number;
  lean: number;
  mirrored: number;
  prone: number;
  ads: number;
  carry: number;
  pitch: Record<Cat, [number, number][]>;
  last: Record<
    string,
    {
      t: number;
      cat: Cat;
      pitch: number;
      weapon: number | null;
      lean: number;
      mirrored: number;
      ads: number;
      adsShift: number;
      aim: number;
      pos: number[];
      yaw: number;
    }
  >;
}

const aimHook = (page: Page, on?: boolean) =>
  page.evaluate(
    (o) => (window.__r6test?.hooks['characters.tpAim'] as (x: unknown) => unknown)?.(o),
    on,
  ) as Promise<AimHook | undefined>;

test('tp aim: hook and switch on the mock round', async () => {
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
    expect((await aimHook(app.page))?.on).toBe(true);
    expect((await aimHook(app.page, false))?.on).toBe(false);
    expect((await aimHook(app.page, true))?.on).toBe(true);
    await app.page.waitForTimeout(500);
    // no game data in mock mode: no fpanim.json, no 3P aim clip; the procedural hold stays
    const h = await aimHook(app.page);
    expect(h?.frames).toBe(0);
    expect(Object.keys(h?.last ?? {})).toHaveLength(0);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

function contactSheet(files: string[], out: string, cols = 4, scale = 4) {
  if (!files.length) return;
  const first = PNG.sync.read(fs.readFileSync(files[0]));
  const tw = Math.floor(first.width / scale);
  const th = Math.floor(first.height / scale);
  const rows = Math.ceil(files.length / cols);
  const sheet = new PNG({ width: tw * cols, height: th * rows });
  sheet.data.fill(255);
  files.forEach((f, i) => {
    const png = i === 0 ? first : PNG.sync.read(fs.readFileSync(f));
    const ox = (i % cols) * tw;
    const oy = Math.floor(i / cols) * th;
    for (let y = 0; y < th; y++)
      for (let x = 0; x < tw; x++) {
        const acc = [0, 0, 0];
        for (let dy = 0; dy < scale; dy++)
          for (let dx = 0; dx < scale; dx++) {
            const k = 4 * ((y * scale + dy) * png.width + x * scale + dx);
            acc[0] += png.data[k];
            acc[1] += png.data[k + 1];
            acc[2] += png.data[k + 2];
          }
        const o = 4 * ((oy + y) * sheet.width + ox + x);
        const edge = x === 0 || y === 0;
        for (let c = 0; c < 3; c++) sheet.data[o + c] = edge ? 0 : Math.round(acc[c] / (scale * scale));
        sheet.data[o + 3] = 255;
      }
  });
  fs.writeFileSync(out, PNG.sync.write(sheet));
}

interface Moment {
  p: number;
  t: number;
  start: number;
  kind: 'leanLeft' | 'leanRight' | 'ads' | 'crouch' | 'prone' | 'sprint' | 'stand';
}

test('tp aim: aim, ADS, lean and holds in third person (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '64', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-tp64-'));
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
    const roster = await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => { players: { operator: { name?: string } }[] } | null;
      };
      return (c.round()?.players ?? []).map((p, i) => p.operator.name ?? `p${i}`);
    });
    log(`roster ${roster.map((n, i) => `${i}:${n}`).join(' ')}`);
    const acc: AimHook['pitch'] = { stand: [], crouch: [], prone: [], sprint: [], lowered: [] };
    const tot = { frames: 0, lean: 0, mirrored: 0, prone: 0, ads: 0, carry: 0, ms: 0 };
    const hook = async (on?: boolean) => {
      const r = await aimHook(page, on);
      if (r) {
        for (const c of Object.keys(acc) as Cat[]) acc[c].push(...(r.pitch[c] ?? []));
        for (const k of Object.keys(tot) as (keyof typeof tot)[]) tot[k] += r[k];
      }
      return r;
    };

    // moments from the replay's own view tracks: runs of ≥ 0.6 s (lean, ADS zoom, stance, speed)
    const per = Number(process.env.R6_TP64_PER ?? 2);
    const moments = (await page.evaluate((perKind) => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => {
          tracks: {
            view?: {
              t: Float32Array;
              zoom: Float32Array;
              stance: Uint8Array;
              lean: Uint8Array;
              speed: Float32Array;
            };
          }[];
        } | null;
      };
      const r = c.round();
      const kinds: Record<
        string,
        (v: NonNullable<(typeof r & object)['tracks'][number]['view']>, k: number) => boolean
      > = {
        leanLeft: (v, k) => v.lean[k] === 1 && v.stance[k] !== 2,
        leanRight: (v, k) => v.lean[k] === 2 && v.stance[k] !== 2,
        ads: (v, k) => v.zoom[k] < 0.9 && v.lean[k] === 0 && v.stance[k] === 0,
        crouch: (v, k) => v.stance[k] === 1 && v.lean[k] === 0 && v.zoom[k] > 0.99,
        prone: (v, k) => v.stance[k] === 2,
        sprint: (v, k) => v.speed[k] > 3.7 && v.stance[k] === 0,
        stand: (v, k) => v.stance[k] === 0 && v.lean[k] === 0 && v.zoom[k] > 0.99 && v.speed[k] < 0.3,
      };
      const found: { p: number; t: number; start: number; kind: string }[] = [];
      for (const [kind, test] of Object.entries(kinds)) {
        let n = 0;
        for (let p = 0; p < (r?.tracks.length ?? 0) && n < perKind; p++) {
          const v = r?.tracks[p]?.view;
          if (!v) continue;
          let s = -1;
          for (let k = 0; k < v.t.length && n < perKind; k++) {
            const ok = v.t[k] > 4 && test(v, k);
            if (ok && s < 0) s = k;
            if (!ok && s >= 0) {
              if (v.t[k] - v.t[s] >= 0.6) {
                found.push({ p, t: Math.min(v.t[s] + 0.45, (v.t[s] + v.t[k]) / 2), start: v.t[s], kind });
                n++;
                // one per player and kind
                break;
              }
              s = -1;
            }
          }
        }
      }
      return found;
    }, per)) as Moment[];
    log(
      `moments: ${moments.map((m) => `${m.kind} p${m.p} ${roster[m.p] ?? ''} @${m.t.toFixed(2)}`).join(', ')}`,
    );

    const seek3p = async (t: number, p: number, frames = 8) => {
      await page.evaluate(
        ([tt, pp]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(pp as number);
          c.setCameraMode('follow3p' as never);
        },
        [t, p] as const,
      );
      // settle on rendered frames, not wall time (the machine may be loaded)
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
          frames,
          { timeout: 30_000, polling: 50 },
        )
        .catch(() => {});
      return hook();
    };
    const front = async (h: AimHook | undefined, p: number, t: number, file: string, side = 1) => {
      const l = h?.last[String(p)];
      if (!l || Math.abs(l.t - t) > 0.05) return false;
      const [x, y, z] = l.pos;
      const f = [-Math.sin(l.yaw), Math.cos(l.yaw)];
      const r = [Math.cos(l.yaw), Math.sin(l.yaw)];
      const eye = [x + 1.7 * f[0] + 0.8 * side * r[0], y + 1.7 * f[1] + 0.8 * side * r[1], z + 1.55];
      await page.evaluate(
        ([e, tg]) =>
          (window.__r6test?.hooks['engine.setCamera'] as (o: unknown) => void)?.({
            eye: e,
            target: tg,
            fovDeg: 50,
          }),
        [eye, [x, y, z + 1.1]] as const,
      );
      await page.waitForTimeout(250);
      await page.screenshot({ path: file });
      await page.evaluate(() => (window.__r6test?.hooks['engine.setCamera'] as (o: unknown) => void)?.(null));
      return true;
    };
    const describe = (h: AimHook | undefined, p: number, t: number) => {
      const l = h?.last[String(p)];
      if (!l || Math.abs(l.t - t) > 0.05) return 'no aim frame';
      return `${l.cat} view ${l.pitch.toFixed(1)}° weapon ${l.weapon?.toFixed(1) ?? '-'}° lean ${l.lean.toFixed(2)} mirrored ${l.mirrored.toFixed(2)} ads ${l.ads.toFixed(2)} shift ${(l.adsShift * 1000).toFixed(0)} mm aim ${l.aim.toFixed(2)}`;
    };

    // warm: the fpanim files load on first use
    for (const m of moments) await seek3p(m.t, m.p, 4);
    await page.waitForTimeout(8000);
    for (const m of moments) await seek3p(m.t, m.p, 4);
    await page.waitForTimeout(3000);

    // A/B per moment: follow3p + front-right, clips on / off at the same frame
    await hook(true);
    for (const m of moments) {
      const rows: string[] = [];
      for (const on of [true, false]) {
        await hook(on);
        const h = await seek3p(m.t, m.p);
        const tag = `${m.kind}-p${m.p}-t${m.t.toFixed(2)}-${on ? 'on' : 'off'}`;
        await page.screenshot({ path: path.join(out, `f3p-${tag}.png`) });
        // left lean: the camera on the left
        const ok = await front(
          h,
          m.p,
          m.t,
          path.join(out, `front-${tag}.png`),
          m.kind === 'leanLeft' ? -1 : 1,
        );
        rows.push(`${on ? 'on ' : 'off'} ${on ? describe(h, m.p, m.t) : '-'}${ok ? '' : ' (no front shot)'}`);
      }
      log(
        `${m.kind} p${m.p} ${roster[m.p] ?? ''} t ${m.t.toFixed(2)} (run from ${m.start.toFixed(2)}):\n  ${rows.join('\n  ')}`,
      );
    }

    // a left lean as a sequence (front-left camera), clips on
    await hook(true);
    for (const m of moments.filter((x) => x.kind === 'leanLeft' || x.kind === 'leanRight').slice(0, 2)) {
      const files: string[] = [];
      for (let t = m.start - 0.15; t <= m.start + 0.45 + 1e-6; t += 0.05) {
        const h = await seek3p(t, m.p);
        const file = path.join(out, `seq-${m.kind}-p${m.p}-t${t.toFixed(2)}.png`);
        if (await front(h, m.p, t, file, m.kind === 'leanLeft' ? -1 : 1)) files.push(file);
        log(`  seq ${path.basename(file)}: ${describe(h, m.p, t)}`);
      }
      const sheet = path.join(out, `sheet-${m.kind}-p${m.p}-${m.start.toFixed(2)}.png`);
      contactSheet(files, sheet);
      log(
        `  sheet ${path.basename(sheet)} (${files.length} frames, 0.05 s each from ${(m.start - 0.15).toFixed(2)})`,
      );
    }

    // weapon pitch vs view pitch per category (all frames posed so far with the clips on)
    await hook();
    log(
      `counters: frames ${tot.frames} lean ${tot.lean} mirrored ${tot.mirrored} prone ${tot.prone} ads ${tot.ads} carry ${tot.carry} ms ${tot.ms.toFixed(1)}`,
    );
    const posed = tot.frames;
    for (const cat of ['stand', 'crouch', 'prone', 'sprint', 'lowered'] as const) {
      const s = acc[cat];
      if (!s.length) {
        log(`pitch ${cat}: no samples`);
        continue;
      }
      const err = s.map(([a, w]) => w - a);
      const mean = err.reduce((x, y) => x + y, 0) / err.length;
      const mae = err.reduce((x, y) => x + Math.abs(y), 0) / err.length;
      const max = Math.max(...err.map(Math.abs));
      const aims = s.map(([a]) => a);
      const by = new Map<number, number[]>();
      for (const [a, w] of s) {
        const k = Math.round(a / 10) * 10;
        by.set(k, [...(by.get(k) ?? []), w - a]);
      }
      log(
        `pitch ${cat}: ${s.length} samples, aim ${Math.min(...aims).toFixed(1)}…${Math.max(...aims).toFixed(1)}°, weapon − aim mean ${mean.toFixed(2)}° |mean| ${mae.toFixed(2)}° max ${max.toFixed(2)}°; by 10° bin ${[
          ...by.entries(),
        ]
          .sort((x, y) => x[0] - y[0])
          .map(([k, v]) => `${k}°:${(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1)}(${v.length})`)
          .join(' ')}`,
      );
    }

    // draws / triangles / frame time, on / off at the same frame
    for (const m of moments.slice(0, 3)) {
      const rows: string[] = [];
      for (const on of [true, false]) {
        await hook(on);
        await seek3p(m.t, m.p);
        const b = (await page.evaluate(() =>
          (window.__r6test?.hooks['engine.bench'] as (o: unknown) => unknown)?.({ frames: 20 }),
        )) as { drawCalls: number; triangles: number; msPerFrameSynced: number } | undefined;
        rows.push(
          `${on ? 'on ' : 'off'} draws ${b?.drawCalls} tris ${b?.triangles} ${b?.msPerFrameSynced.toFixed(1)} ms`,
        );
      }
      log(`bench ${m.kind} p${m.p} t ${m.t.toFixed(2)}: ${rows.join(' | ')}`);
    }

    // per-character cost while playing: locomotion (+ procedural dress) and the aim layer, on / off ×2
    const [cs, cd] = (process.env.R6_TP64_COST ?? '40:6').split(':').map(Number);
    const loco = (on?: boolean) =>
      page.evaluate(
        (o) => (window.__r6test?.hooks['characters.animLoco'] as (x: unknown) => unknown)?.(o),
        on,
      ) as Promise<{ enabled: boolean; calls: number; ms: number } | undefined>;
    for (const on of [true, false, true, false]) {
      await hook(on);
      await seek3p(cs, moments[0]?.p ?? 0, 6);
      await loco();
      await hook();
      await page.evaluate(() =>
        (window.__r6test?.call('playbackControl') as Record<string, () => void> | undefined)?.play(),
      );
      await page.waitForTimeout(cd * 1000);
      await page.evaluate(() =>
        (window.__r6test?.call('playbackControl') as Record<string, () => void> | undefined)?.pause(),
      );
      const l = await loco();
      const a = await hook();
      const per = l?.calls ? (l.ms + (a?.ms ?? 0)) / l.calls : 0;
      log(
        `cost ${on ? 'on ' : 'off'}: loco ${l?.calls} calls ${l?.ms.toFixed(1)} ms, aim ${a?.frames} frames ${a?.ms.toFixed(1)} ms → ${(per * 1000).toFixed(1)} µs per character frame (${(per * 10).toFixed(3)} ms per 10 characters)`,
      );
    }
    await hook(true);
    expect(moments.length).toBeGreaterThan(0);
    expect(posed).toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
