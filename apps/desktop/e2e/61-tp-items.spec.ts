/**
 * Unit 61 (tp-items): third-person held items.
 *
 *  - Mock: the `characters.tpItems` hook answers and switches, and the mock round (no game data, no
 *    fpanim.json) plays no 3P item clip.
 *  - Real data (R6_REAL=1): follow3p sequences of held items (gadgets, throws, deploys, the drone phone)
 *    with the hook's last frame per player, an items on / off A/B with draw calls and triangles, and the
 *    weapon / socket pitch against the replay's view pitch (procedural gun hold vs the GadgetAim sweep).
 *    Every sequence is also written as a contact sheet (thumbnails, 4 a row).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\61\assets [R6_SHOTS_OUT=…]
 *   [R6_TP61_SEQ=p:t0:t1[:step],…] [R6_TP61_AB=p:t,…]
 *   bun run --cwd apps/desktop e2e 61-tp-items.spec.ts --retries=0
 *
 * Shots carry the HUD's player names: they stay under %TEMP%.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

/** Outback R02: Ash's phone and claymore, Blitz's drone phone, Ela's Grzmot, Mute's jammer, Gridlock's Trax. */
const DEFAULT_SEQ =
  '5:45.5:46.4:0.15,5:71.6:74.1:0.25,8:87.0:87.8:0.2,3:4.3:5.1:0.1,4:4.0:6.1:0.3,7:88.5:89.3:0.1';
const DEFAULT_AB = '5:72.4,5:73.6,3:4.6,4:5.0,8:87.3';

interface TpHook {
  items: boolean;
  frames: number;
  ms: number;
  drawn: number;
  roles: Record<string, number>;
  last: Record<
    string,
    {
      t: number;
      kind: string;
      item: string;
      itemKind: string;
      plays: { role: string; t: number; w: number }[];
      fade: number;
      drawn: boolean;
      gap: number;
      socket: number[] | null;
      gap0?: number;
      pos?: number[];
      yaw?: number;
    }
  >;
  pitch: { gun: [number, number][]; item: [number, number][] };
}

const hookOf = (page: import('@playwright/test').Page, flags: { items?: boolean; reset?: boolean } = {}) =>
  page.evaluate(
    (f) => (window.__r6test?.hooks['characters.tpItems'] as (x: unknown) => unknown)?.(f),
    flags,
  ) as Promise<TpHook | undefined>;

test('tp items: hook and switch on the mock round', async () => {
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
    const h = await hookOf(app.page, { reset: true });
    expect(h?.items).toBe(true);
    expect((await hookOf(app.page, { items: false }))?.items).toBe(false);
    expect((await hookOf(app.page, { items: true }))?.items).toBe(true);
    await app.page.waitForTimeout(500);
    // no game data in mock mode: no fpanim.json, no 3P item clip
    const after = await hookOf(app.page);
    expect(after?.frames).toBe(0);
    expect(after?.pitch.gun.length ?? 0).toBeGreaterThanOrEqual(0);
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

test('tp items: gadgets, throws, deploys and the drone phone in third person (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '61', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-tp61-'));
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
      return hookOf(page);
    };
    const describe = (h: TpHook | undefined, p: number, t: number) => {
      const l = h?.last[String(p)];
      if (!l || Math.abs(l.t - t) > 0.05) return 'no item frame';
      const plays = l.plays.map((x) => `${x.role}@${x.t.toFixed(3)}×${x.w.toFixed(2)}`).join(' ');
      return `${l.kind}/${l.itemKind} ${l.item} ${plays} fade ${l.fade.toFixed(2)} ${l.drawn ? 'drawn' : 'no model'} gap ${l.gap.toFixed(3)} socket ${l.socket?.map((v) => v.toFixed(2)).join(',') ?? '-'}`;
    };

    const seqs = (process.env.R6_TP61_SEQ ?? DEFAULT_SEQ)
      .split(',')
      .filter(Boolean)
      .map((x) => {
        const [p, a, b, st] = x.split(':').map(Number);
        return { p, a, b, step: st || 0.1 };
      });
    // warm: the gadget models and fpanim files load on first use
    for (const q of seqs) await seek3p(q.a + 0.3, q.p, 4);
    await page.waitForTimeout(8000);
    for (const q of seqs) await seek3p(q.a + 0.3, q.p, 4);
    await page.waitForTimeout(4000);

    await hookOf(page, { items: true, reset: true });
    for (const q of seqs) {
      const op = roster[q.p] ?? `p${q.p}`;
      const files: string[] = [];
      const fronts: string[] = [];
      log(`sequence p${q.p} ${op} ${q.a}–${q.b} step ${q.step}`);
      for (let t = q.a; t <= q.b + 1e-6; t += q.step) {
        const h = await seek3p(t, q.p);
        const file = path.join(out, `seq-p${q.p}-t${t.toFixed(2)}.png`);
        await page.screenshot({ path: file });
        files.push(file);
        log(`  ${path.basename(file)}: ${describe(h, q.p, t)}`);
        // the follow camera sits behind the player: a second shot from the front-right (body frame)
        const l = h?.last[String(q.p)];
        if (l?.pos && l.yaw !== undefined && Math.abs(l.t - t) < 0.05) {
          const [x, y, z] = l.pos;
          const f = [-Math.sin(l.yaw), Math.cos(l.yaw)];
          const r = [Math.cos(l.yaw), Math.sin(l.yaw)];
          const eye = [x + 1.7 * f[0] + 0.8 * r[0], y + 1.7 * f[1] + 0.8 * r[1], z + 1.55];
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
          const front = path.join(out, `front-p${q.p}-t${t.toFixed(2)}.png`);
          await page.screenshot({ path: front });
          fronts.push(front);
          await page.evaluate(() =>
            (window.__r6test?.hooks['engine.setCamera'] as (o: unknown) => void)?.(null),
          );
        }
      }
      const sheet = path.join(out, `sheet-p${q.p}-${q.a.toFixed(2)}-${q.b.toFixed(2)}.png`);
      contactSheet(files, sheet);
      log(`  sheet ${path.basename(sheet)} (${files.length} frames, 4 a row, ${q.a}+${q.step} s each)`);
      if (fronts.length) {
        const fs2 = path.join(out, `front-p${q.p}-${q.a.toFixed(2)}-${q.b.toFixed(2)}.png`);
        contactSheet(fronts, fs2);
        log(`  front sheet ${path.basename(fs2)} (${fronts.length} frames)`);
      }
    }
    const hk = await hookOf(page);
    log(
      `counters: frames ${hk?.frames} drawn ${hk?.drawn} ms ${hk?.ms} (${hk?.frames ? (hk.ms / hk.frames).toFixed(3) : '-'} ms / item frame) roles ${JSON.stringify(hk?.roles)}`,
    );

    // weapon pitch vs the replay's view pitch (deg): procedural gun hold, GadgetAim sweep socket
    for (const kind of ['gun', 'item'] as const) {
      const s = hk?.pitch[kind] ?? [];
      if (!s.length) {
        log(`pitch ${kind}: no samples`);
        continue;
      }
      const err = s.map(([a, w]) => w - a);
      const mean = err.reduce((x, y) => x + y, 0) / err.length;
      const mae = err.reduce((x, y) => x + Math.abs(y), 0) / err.length;
      const max = Math.max(...err.map(Math.abs));
      const aims = s.map(([a]) => a);
      log(
        `pitch ${kind}: ${s.length} samples, aim ${Math.min(...aims).toFixed(1)}…${Math.max(...aims).toFixed(1)}°, weapon − aim mean ${mean.toFixed(2)}° |mean| ${mae.toFixed(2)}° max ${max.toFixed(2)}°`,
      );
      const by = new Map<number, number[]>();
      for (const [a, w] of s) {
        const k = Math.round(a / 10) * 10;
        by.set(k, [...(by.get(k) ?? []), w - a]);
      }
      log(
        `  by aim (10° bins): ${[...by.entries()]
          .sort((x, y) => x[0] - y[0])
          .map(([k, v]) => `${k}°:${(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1)}(${v.length})`)
          .join(' ')}`,
      );
    }

    // items on / off: draw calls, triangles and the frame (unit 58's 3P: empty procedural hands)
    const ab = (process.env.R6_TP61_AB ?? DEFAULT_AB)
      .split(',')
      .filter(Boolean)
      .map((x) => x.split(':').map(Number));
    for (const [p, t] of ab) {
      const rows: string[] = [];
      for (const items of [true, false]) {
        await hookOf(page, { items });
        const h = await seek3p(t, p);
        const b = (await page.evaluate(() =>
          (window.__r6test?.hooks['engine.bench'] as (o: unknown) => unknown)?.({ frames: 20 }),
        )) as { drawCalls: number; triangles: number; msPerFrameSynced: number } | undefined;
        const file = path.join(out, `ab-p${p}-t${t.toFixed(2)}-${items ? 'after' : 'before'}.png`);
        await page.screenshot({ path: file });
        rows.push(
          `${items ? 'after ' : 'before'} draws ${b?.drawCalls} tris ${b?.triangles} ${b?.msPerFrameSynced.toFixed(1)} ms | ${items ? describe(h, p, t) : '-'}`,
        );
      }
      log(`ab p${p} ${roster[p] ?? ''} t ${t}:\n  ${rows.join('\n  ')}`);
    }
    await hookOf(page, { items: true });
    expect((await hookOf(page))?.frames ?? 0).toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
