/**
 * Unit 71 (held-models): the knife in melee (first and third person), the drone phone (the operator's
 * phone object on the socket, first and third person), Gridlock's Trax in the hands, and the shield gap.
 *
 *  - Mock: the `characters.heldModels` hook answers and switches; the mock round (no fpanim.json, no
 *    gadget models) draws no knife and no phone.
 *  - Real data (R6_REAL=1): sequences per player and camera (`fpv` / `follow3p`, a second shot from the
 *    front in 3P, from a side the map leaves clear) with the knife frame, the 3P item frame and the FP item frame logged per shot;
 *    the held-model sizes (as drawn vs the skinned template); knife / phone on / off A/B with draw calls,
 *    triangles and ms; the cost of the knife frames.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\71\assets [R6_SHOTS_OUT=…]
 *   [R6_HM71_SEQ=p:t0:t1:step:fpv|follow3p,…] [R6_HM71_AB=p:t:fpv|follow3p:knife|phone,…]
 *   bun run --cwd apps/desktop e2e 71-held-models.spec.ts --retries=0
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

/**
 * Outback R02 (Match-2026-11-26_20-04-49-3440): Tubarão's melee at 30.04 s (a destructible hit), Blitz's
 * and Ash's drone phone (first and third person), Gridlock's Trax throw, Blitz with the shield (not drawn).
 */
const DEFAULT_SEQ = [
  '0:29.85:30.45:0.1:fpv',
  '0:29.85:30.45:0.1:follow3p',
  '8:87.0:87.8:0.2:follow3p',
  '5:45.6:46.0:0.2:follow3p',
  '5:45.6:46.0:0.2:fpv',
  '8:87.0:87.4:0.4:fpv',
  '7:88.5:89.3:0.2:fpv',
  '7:88.5:89.3:0.2:follow3p',
  '8:48.0:48.0:1:follow3p',
].join(',');
const DEFAULT_AB = '0:30.04:fpv:knife,0:30.04:follow3p:knife,8:87.3:follow3p:phone,8:87.3:fpv:phone';

interface HeldHook {
  knife: boolean;
  phone: boolean;
  knifeFp: number;
  knife3p: number;
  knifeMissing: number;
  phoneFrames: number;
  ms: number;
  last: Record<
    string,
    { t: number; u: number; w?: number; p: number[]; q: number[]; uid: string; pos?: number[]; yaw?: number }
  >;
  sizes: Record<string, { drawn: number[]; template: number[]; held: boolean }>;
}

const heldHook = (page: Page, f: { knife?: boolean; phone?: boolean; reset?: boolean } = {}) =>
  page.evaluate(
    (x) => (window.__r6test?.hooks['characters.heldModels'] as (o: unknown) => unknown)?.(x),
    f,
  ) as Promise<HeldHook | undefined>;

test('held models: hook and switches on the mock round', async () => {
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
    const h = await heldHook(app.page, { reset: true });
    expect(h?.knife).toBe(true);
    expect((await heldHook(app.page, { knife: false }))?.knife).toBe(false);
    expect((await heldHook(app.page, { knife: true, phone: false }))?.phone).toBe(false);
    await heldHook(app.page, { phone: true });
    await app.page.waitForTimeout(500);
    // no game data in mock mode: no knife, no phone model
    const after = await heldHook(app.page);
    expect(after?.knifeFp).toBe(0);
    expect(after?.knife3p).toBe(0);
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
  return n ? `${n} px, box ${box[0]},${box[1]}–${box[2]},${box[3]}` : '0 px';
}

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

test('held models: knife, drone phone, Trax (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '71', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-hm71-'));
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
      // settle on rendered frames, not wall time (the machine may be loaded)
      await settle(frames);
      const held = await heldHook(page);
      const tp = (await page.evaluate(() =>
        (window.__r6test?.hooks['characters.tpItems'] as (x: unknown) => unknown)?.({}),
      )) as
        | {
            last: Record<
              string,
              {
                t: number;
                kind: string;
                itemKind: string;
                drawn: boolean;
                item: string;
                pos?: number[];
                yaw?: number;
                socket: number[] | null;
              }
            >;
          }
        | undefined;
      const fp = (await page.evaluate(() =>
        (window.__r6test?.hooks['characters.fpGadgets'] as (x: unknown) => unknown)?.({}),
      )) as
        | { last: { kind: string; itemKind: string; item: string; modelUid?: string; drawn: boolean } | null }
        | undefined;
      const vm = (await page.evaluate(() => window.__r6test?.call('characters.vmSight'))) as
        | { path: string; reason?: string }
        | undefined;
      return { held, tp, fp, vm };
    };
    const describe = (r: Awaited<ReturnType<typeof seek>>, p: number, t: number, mode: string) => {
      const parts: string[] = [];
      const k = r.held?.last[mode === 'fpv' ? 'fp' : String(p)];
      parts.push(
        k && Math.abs(k.t - t) < 0.05
          ? `knife ${k.uid} clip ${k.u.toFixed(3)}${k.w !== undefined ? ` w ${k.w.toFixed(2)}` : ''} at ${k.p.map((v) => v.toFixed(3)).join(',')}`
          : 'no knife',
      );
      if (mode === 'fpv') {
        const l = r.fp?.last;
        parts.push(`vm ${r.vm?.path ?? '-'}${r.vm?.reason ? ` (${r.vm.reason})` : ''}`);
        if (l)
          parts.push(
            `fp item ${l.kind}/${l.itemKind} ${l.item} model ${l.modelUid ?? '-'} ${l.drawn ? 'drawn' : 'not drawn'}`,
          );
      } else {
        const l = r.tp?.last[String(p)];
        parts.push(
          l && Math.abs(l.t - t) < 0.05
            ? `3p item ${l.kind}/${l.itemKind} ${l.item} ${l.drawn ? 'drawn' : 'not drawn'} socket ${l.socket?.map((v) => v.toFixed(2)).join(',') ?? '-'}`
            : 'no 3p item frame',
        );
      }
      return parts.join(' | ');
    };
    /**
     * Front shot of a 3P player (the follow camera sits behind): pos / yaw from the hooks. The first
     * azimuth from the body's forward (front-left first: the knife hand) whose line from the chest to the
     * eye the map leaves clear (`engine.raycast`), else the clearest one, pulled in to its hit. `at`: the
     * item's point in the body frame (the hooks' knife / socket point), else the chest; the camera aims at
     * it, so a crouched player's item stays in the frame.
     */
    const front = async (pos: number[], yaw: number, file: string, at?: readonly number[] | null) => {
      const [lx, ly, h] = at ?? [0, 0, 1.15];
      const x = pos[0] + lx * Math.cos(yaw) - ly * Math.sin(yaw);
      const y = pos[1] + lx * Math.sin(yaw) + ly * Math.cos(yaw);
      const z = pos[2] + h;
      const want = 1.6;
      let best = { a: 0, d: 0 };
      // +deg turns from the forward (−sin yaw, cos yaw) towards the body's left
      for (const deg of [35, -35, 0, 70, -70, 110, -110, 180]) {
        const a = yaw + (deg * Math.PI) / 180;
        const dir = [-Math.sin(a), Math.cos(a), 0.2];
        const n = Math.hypot(dir[0], dir[1], dir[2]);
        const hit = await page.evaluate(
          ([o, d, far]) => {
            const ray = window.__r6test?.hooks['engine.raycast'] as unknown as (
              o: number[],
              d: number[],
              far: number,
            ) => { distance: number } | null;
            return ray?.(o, d, far)?.distance ?? far;
          },
          [[x, y, z + 0.05], dir.map((v) => v / n), want + 0.3] as [number[], number[], number],
        );
        if (hit > best.d) best = { a, d: hit };
        if (hit >= want + 0.25) break;
      }
      const d = Math.max(0.6, Math.min(want, best.d - 0.15));
      const eye = [x - Math.sin(best.a) * d, y + Math.cos(best.a) * d, z + 0.05 + 0.2 * d];
      await page.evaluate(
        ([e, tg]) =>
          (window.__r6test?.hooks['engine.setCamera'] as (o: unknown) => void)?.({
            eye: e,
            target: tg,
            fovDeg: 45,
          }),
        [eye, [x, y, z]] as const,
      );
      await settle(4);
      await page.screenshot({ path: file });
      await page.evaluate(() => (window.__r6test?.hooks['engine.setCamera'] as (o: unknown) => void)?.(null));
    };

    /** Front shot of player p at t: the body root and item point from the 3P item hook, else the knife hook. */
    const frontOf = async (r: Awaited<ReturnType<typeof seek>>, p: number, t: number, file: string) => {
      const l = r.tp?.last[String(p)];
      const k = r.held?.last[String(p)];
      const item = l && Math.abs(l.t - t) < 0.05 ? l : undefined;
      const knife = k && Math.abs(k.t - t) < 0.05 ? k : undefined;
      const pos = item?.pos ?? knife?.pos;
      const yaw = item?.yaw ?? knife?.yaw;
      if (!pos || yaw === undefined) return false;
      await front(pos, yaw, file, item ? item.socket : knife?.p);
      return true;
    };

    const seqs = (process.env.R6_HM71_SEQ ?? DEFAULT_SEQ)
      .split(',')
      .filter(Boolean)
      .map((x) => {
        const [p, a, b, st, mode] = x.split(':');
        return {
          p: Number(p),
          a: Number(a),
          b: Number(b),
          step: Number(st) || 0.1,
          mode: mode || 'follow3p',
        };
      });
    // warm: the fpanim files (version 7: the knife), the gadget and knife models load on first use
    for (const q of seqs) await seek(q.a, q.p, q.mode, 4);
    await page.waitForTimeout(10_000);
    for (const q of seqs) await seek(q.a, q.p, q.mode, 4);
    await page.waitForTimeout(4000);

    await heldHook(page, { reset: true });
    for (const q of seqs) {
      const op = roster[q.p] ?? `p${q.p}`;
      const files: string[] = [];
      const fronts: string[] = [];
      log(`sequence p${q.p} ${op} ${q.mode} ${q.a}–${q.b} step ${q.step}`);
      for (let t = q.a; t <= q.b + 1e-6; t += q.step) {
        const r = await seek(t, q.p, q.mode);
        const file = path.join(out, `seq-${q.mode}-p${q.p}-t${t.toFixed(2)}.png`);
        await page.screenshot({ path: file });
        files.push(file);
        log(`  ${path.basename(file)}: ${describe(r, q.p, t, q.mode)}`);
        if (q.mode !== 'fpv') {
          const ff = path.join(out, `front-p${q.p}-t${t.toFixed(2)}.png`);
          if (await frontOf(r, q.p, t, ff)) fronts.push(ff);
        }
      }
      const sheet = path.join(out, `sheet-${q.mode}-p${q.p}-${q.a.toFixed(2)}-${q.b.toFixed(2)}.png`);
      contactSheet(files, sheet);
      log(`  sheet ${path.basename(sheet)} (${files.length} frames, 4 a row, ${q.a}+${q.step} s each)`);
      if (fronts.length) {
        const fsheet = path.join(out, `front-p${q.p}-${q.a.toFixed(2)}-${q.b.toFixed(2)}.png`);
        contactSheet(fronts, fsheet);
        log(`  front sheet ${path.basename(fsheet)} (${fronts.length} frames)`);
      }
    }
    const hk = await heldHook(page);
    log(
      `counters: knife FP ${hk?.knifeFp} 3P ${hk?.knife3p} missing ${hk?.knifeMissing} phone 3P frames ${hk?.phoneFrames} ms ${hk?.ms}`,
    );
    for (const [uid, s] of Object.entries(hk?.sizes ?? {}))
      log(
        `size ${uid}: drawn ${s.drawn.join(' × ')} m, skinned template ${s.template.join(' × ')} m, ${s.held ? 'held' : 'too large'}`,
      );

    // A/B: knife / phone on and off at a frame — draw calls, triangles, frame ms
    const ab = (process.env.R6_HM71_AB ?? DEFAULT_AB)
      .split(',')
      .filter(Boolean)
      .map((x) => x.split(':'));
    for (const [ps, ts, mode, what] of ab) {
      const p = Number(ps);
      const t = Number(ts);
      const rows: string[] = [];
      const shots: Record<string, string> = {};
      for (const on of [true, false, true, false]) {
        await heldHook(page, what === 'phone' ? { phone: on } : { knife: on });
        const r = await seek(t, p, mode);
        const b = (await page.evaluate(() =>
          (window.__r6test?.hooks['engine.bench'] as (o: unknown) => unknown)?.({ frames: 30 }),
        )) as { drawCalls: number; triangles: number; msPerFrameSynced: number } | undefined;
        const name = `${what}-${mode}-p${p}-t${t.toFixed(2)}-${on ? 'on' : 'off'}`;
        const file = path.join(out, `ab-${name}.png`);
        await page.screenshot({ path: file });
        shots[on ? 'on' : 'off'] = file;
        // the follow camera sits behind the body: a front shot too, the same camera on and off
        const ff = path.join(out, `ab-front-${name}.png`);
        if (mode !== 'fpv' && (await frontOf(r, p, t, ff))) shots[on ? 'frontOn' : 'frontOff'] = ff;
        rows.push(
          `${on ? 'on ' : 'off'} draws ${b?.drawCalls} tris ${b?.triangles} ${b?.msPerFrameSynced.toFixed(1)} ms | ${describe(r, p, t, mode)}`,
        );
      }
      for (const [a, b] of [
        ['on', 'off'],
        ['frontOn', 'frontOff'],
      ])
        if (shots[a] && shots[b]) rows.push(`pixels ${a} vs ${b}: ${pixelDiff(shots[a], shots[b])}`);
      log(`ab ${what} p${p} ${roster[p] ?? ''} ${mode} t ${t}:\n  ${rows.join('\n  ')}`);
    }
    await heldHook(page, { knife: true, phone: true });

    // cost of the knife frame: many seeks inside the swing (the first knife A/B's player and time), the hook's
    // ms over its knife frames
    const [kp, kt] = (ab.find((x) => x[3] === 'knife') ?? ['0', '30.04']).map(Number);
    await heldHook(page, { reset: true });
    for (let i = 0; i < 40; i++) await seek(kt - 0.19 + (i % 20) * 0.03, kp, 'follow3p', 2);
    const c = await heldHook(page);
    if (c?.knife3p)
      log(
        `knife 3P cost: ${c.knife3p} knife frames, ${c.ms.toFixed(3)} ms → ${((1000 * c.ms) / c.knife3p).toFixed(1)} µs per character frame, ${((10 * c.ms) / c.knife3p).toFixed(3)} ms per 10 characters`,
      );
    // knife frames in the sequences or the cost seeks (a run may set no sequence: R6_HM71_SEQ="")
    expect((hk?.knifeFp ?? 0) + (hk?.knife3p ?? 0) + (c?.knife3p ?? 0)).toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
