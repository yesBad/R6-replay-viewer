/**
 * Unit 58 (fp-gadgets), real data only (R6_REAL=1): first-person sequences of the held items (gadgets, the
 * drone, the drone phone) 0.1 s apart with the `characters.fpGadgets` diagnostics of each frame, and aimed
 * sights with the viewmodel's own near plane on and off (`characters.fpGadgets({ ownNear })`, the A/B
 * "before" is unit 56's push). Every sequence is also written as a contact sheet (thumbnails, 4 a row).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\58\assets [R6_SHOTS_OUT=…]
 *   [R6_FP58_SEQ=p:t0:t1[:step],…] [R6_FP58_AB=p:t,…] [R6_FP58_ADS=p:t,…] [R6_FP58_AO=p:t,…]
 *   bun run --cwd apps/desktop e2e 58-fp-gadgets.spec.ts --retries=0
 *
 * R6_FP58_AO: SSAO on the viewmodel with its own near plane on / off (`engine.experiment` ssao 0 for the
 * reference): mean luma darkening by the AO pass in the weapon region and in the world region.
 *
 * Shots carry the HUD's player names: they stay under %TEMP%.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from '@playwright/test';
import { PNG } from 'pngjs';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

/** Outback R02 defaults: Ash's phone, claymore, Blitz's drone and phone, Ela's and Gridlock's throws, Mute's jammer. */
const DEFAULT_SEQ =
  '5:45.5:46.4,5:71.6:74.1,8:86.0:86.6,8:87.0:87.8:0.2,3:4.3:5.1,7:88.5:89.3,4:4.0:6.1:0.15';
const DEFAULT_AB = '5:45.6,5:72.4,5:73.3,8:86.2,3:4.6,4:5.0';
const DEFAULT_ADS = '5:47.75,0:48.25,2:119.25,3:123.0';
const DEFAULT_AO = '5:47.75,3:123.0';

/** Mean luma (Rec. 709) of a region (fractions of the frame) and the pixels darker than in `ref` by > 4. */
function regionLuma(
  png: PNG,
  r: [number, number, number, number],
  ref?: PNG,
): { luma: number; darker: number } {
  const [fx0, fy0, fx1, fy1] = r;
  const x0 = Math.floor(fx0 * png.width);
  const x1 = Math.floor(fx1 * png.width);
  const y0 = Math.floor(fy0 * png.height);
  const y1 = Math.floor(fy1 * png.height);
  const lum = (d: Buffer, i: number) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  let sum = 0;
  let n = 0;
  let darker = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const i = (y * png.width + x) * 4;
      const l = lum(png.data, i);
      sum += l;
      n++;
      if (ref && lum(ref.data, i) - l > 4) darker++;
    }
  return { luma: n ? sum / n : 0, darker: n ? darker / n : 0 };
}

interface Gadgets {
  items: boolean;
  ownNear: boolean;
  swaps: number;
  frames: number;
  ms: number;
  last: {
    kind: string;
    itemKind?: string;
    item?: string;
    modelUid?: string;
    drawn: boolean;
    model: boolean;
    since?: number;
    throwFor?: number;
    deployFor?: number;
    unequipFor?: number;
    layers?: Record<string, number>;
  } | null;
}
interface VmSight {
  path: string;
  reason?: string;
  visible: boolean;
  ads: number;
  zoom?: number;
  layers?: Record<string, number>;
  probe?: {
    width: number;
    height: number;
    fov: number;
    compression: number;
    vmFov: number;
    eyepiece?: { fracH: number; fracW: number; center: [number, number]; distance: number };
    lenses: { y: number; depth: number; fracH: number }[];
    reticles: { center: [number, number]; yaw: number; pitch: number; inWindow: boolean; sizePx?: number }[];
  };
}

/** Box-filtered thumbnail grid of PNG files (4 a row). */
function contactSheet(files: string[], out: string, scale = 4, cols = 4): void {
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
        // a 1 px dark frame between thumbnails
        const edge = x === 0 || y === 0;
        for (let c = 0; c < 3; c++) sheet.data[o + c] = edge ? 0 : Math.round(acc[c] / (scale * scale));
        sheet.data[o + 3] = 255;
      }
  });
  fs.writeFileSync(out, PNG.sync.write(sheet));
}

function crop(png: PNG, cx: number, cy: number, half: number, file: string) {
  const x0 = Math.max(0, Math.min(png.width - 2 * half, Math.round(cx - half)));
  const y0 = Math.max(0, Math.min(png.height - 2 * half, Math.round(cy - half)));
  const out = new PNG({ width: 2 * half, height: 2 * half });
  PNG.bitblt(png, out, x0, y0, 2 * half, 2 * half, 0, 0);
  fs.writeFileSync(file, PNG.sync.write(out));
}

/** Red-dominant pixels (reticle) within r of a point. */
function redPixels(png: PNG, cx: number, cy: number, r: number): number {
  let n = 0;
  for (let y = Math.max(0, Math.round(cy - r)); y <= Math.min(png.height - 1, Math.round(cy + r)); y++)
    for (let x = Math.max(0, Math.round(cx - r)); x <= Math.min(png.width - 1, Math.round(cx + r)); x++) {
      const k = 4 * (y * png.width + x);
      if (png.data[k] - Math.max(png.data[k + 1], png.data[k + 2]) > 60) n++;
    }
  return n;
}

test('fp gadgets: held items and the viewmodel near plane (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '58', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-fp58-'));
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
    await page
      .waitForFunction(
        () => (window.__r6test?.call('optics') as { state?: string } | undefined)?.state === 'ready',
        undefined,
        { timeout: 900_000, polling: 1000 },
      )
      .catch(() => log('optics not ready'));
    const roster = await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => { players: { operator: { name?: string } }[] } | null;
      };
      return (c.round()?.players ?? []).map((p, i) => p.operator.name ?? `p${i}`);
    });

    const hook = async (flags: { items?: boolean; ownNear?: boolean }) =>
      (await page.evaluate(
        (f) => (window.__r6test?.hooks['characters.fpGadgets'] as (x: unknown) => unknown)?.(f),
        flags,
      )) as Gadgets;
    const seekFp = async (t: number, p: number, frames = 8) => {
      await page.evaluate(
        ([tt, pp]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(pp as number);
          c.setCameraMode('fpv' as never);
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
      const g = await hook({});
      const s = (await page.evaluate(() => window.__r6test?.call('characters.vmSight'))) as VmSight;
      return { g, s };
    };
    const describe = (g: Gadgets, s: VmSight) => {
      const l = g.last;
      const lay = Object.entries(s.layers ?? l?.layers ?? {})
        .filter(([, v]) => v > 0.01)
        .map(([k, v]) => `${k}${v.toFixed(2)}`)
        .join(' ');
      const it = l
        ? `${l.kind}/${l.itemKind} item ${l.item} model ${l.modelUid}${l.drawn ? ' drawn' : l.model ? ' (loading)' : ' (released)'}${l.since !== undefined ? ` since ${l.since.toFixed(2)}` : ''}${l.throwFor !== undefined ? ` throw ${l.throwFor.toFixed(2)}` : ''}${l.deployFor !== undefined ? ` deploy ${l.deployFor.toFixed(2)}` : ''}${l.unequipFor !== undefined ? ` unequip ${l.unequipFor.toFixed(2)}` : ''}`
        : '-';
      // aimed weapons: the ADS weight, the eyepiece share and whether the reticle is inside its window
      const r0 = s.probe?.reticles[0];
      const aim =
        s.path === 'clip' && s.ads > 0
          ? ` | ads ${s.ads.toFixed(2)} zoom ${s.zoom?.toFixed(3)} eyepiece ${s.probe?.eyepiece?.fracH.toFixed(3) ?? '-'}H reticle ${r0 ? `(${r0.center.map((x) => x.toFixed(0)).join(',')}) in ${r0.inWindow}` : '-'}`
          : '';
      return `${s.path}${s.reason ? ` (${s.reason})` : ''} | ${it} | ${lay}${aim}`;
    };

    // warm: the gadget models and fpanim files load on first use
    const seqs = (process.env.R6_FP58_SEQ ?? DEFAULT_SEQ)
      .split(',')
      .filter(Boolean)
      .map((x) => {
        const [p, a, b, st] = x.split(':').map(Number);
        return { p, a, b, step: st || 0.1 };
      });
    for (const q of seqs) await seekFp(q.a + 0.3, q.p, 4);
    await page.waitForTimeout(8000);
    for (const q of seqs) await seekFp(q.a + 0.3, q.p, 4);
    await page.waitForTimeout(4000);

    await hook({ items: true, ownNear: true });
    for (const q of seqs) {
      const op = roster[q.p] ?? `p${q.p}`;
      const files: string[] = [];
      log(`sequence p${q.p} ${op} ${q.a}–${q.b} step ${q.step}`);
      for (let t = q.a; t <= q.b + 1e-6; t += q.step) {
        const { g, s } = await seekFp(t, q.p);
        const file = path.join(out, `seq-p${q.p}-t${t.toFixed(2)}.png`);
        await page.screenshot({ path: file });
        files.push(file);
        log(`  ${path.basename(file)}: ${describe(g, s)}`);
      }
      const sheet = path.join(out, `sheet-p${q.p}-${q.a.toFixed(2)}-${q.b.toFixed(2)}.png`);
      contactSheet(files, sheet);
      log(`  sheet ${path.basename(sheet)} (${files.length} frames, 4 a row, ${q.a}+${q.step} s each)`);
    }

    // items on / off (unit 54's empty-handed gadgets)
    const ab = (process.env.R6_FP58_AB ?? DEFAULT_AB)
      .split(',')
      .filter(Boolean)
      .map((x) => x.split(':').map(Number));
    const abFiles: string[] = [];
    for (const [p, t] of ab)
      for (const items of [true, false]) {
        await hook({ items });
        const { g, s } = await seekFp(t, p);
        const file = path.join(out, `ab-p${p}-t${t.toFixed(2)}-${items ? 'after' : 'before'}.png`);
        await page.screenshot({ path: file });
        abFiles.push(file);
        log(`ab ${path.basename(file)}: ${describe(g, s)}`);
      }
    contactSheet(abFiles, path.join(out, 'sheet-ab.png'), 4, 2);
    await hook({ items: true });

    // aimed sights: the viewmodel's own near plane on (after) / off (unit 56's push, before)
    const ads = (process.env.R6_FP58_ADS ?? DEFAULT_ADS)
      .split(',')
      .filter(Boolean)
      .map((x) => x.split(':').map(Number));
    const crops: string[] = [];
    for (const [p, t] of ads)
      for (const ownNear of [true, false]) {
        const before = await hook({ ownNear });
        const { s } = await seekFp(t, p, 12);
        const tag = ownNear ? 'after' : 'before';
        const file = path.join(out, `ads-p${p}-t${t.toFixed(2)}-${tag}.png`);
        await page.screenshot({ path: file });
        const png = PNG.sync.read(fs.readFileSync(file));
        const pr = s.probe;
        const sx = pr ? png.width / pr.width : 1;
        const r0 = pr?.reticles[0];
        const red = r0
          ? redPixels(png, r0.center[0] * sx, r0.center[1] * sx, 30)
          : redPixels(png, 800, 450, 30);
        const cf = file.replace(/\.png$/, '-crop.png');
        crop(png, png.width / 2, png.height / 2, 220, cf);
        crops.push(cf);
        log(
          `ads ${path.basename(file)}: ${s.path}${s.reason ? ` (${s.reason})` : ''} ads ${s.ads.toFixed(2)} zoom ${s.zoom?.toFixed(3)} | fov ${pr?.fov.toFixed(1)} s ${pr?.compression.toFixed(2)} eyepiece ${pr?.eyepiece ? `${pr.eyepiece.fracH.toFixed(3)}H @${pr.eyepiece.distance.toFixed(3)}m` : '-'} lenses ${JSON.stringify(pr?.lenses?.map((l) => [+l.y.toFixed(3), +l.depth.toFixed(3), +l.fracH.toFixed(3)]))} reticle ${r0 ? `(${r0.center.map((x) => x.toFixed(0)).join(',')}) ${r0.sizePx?.toFixed(1)}px in ${r0.inWindow}` : '-'} red ${red} swaps ${before.swaps}`,
        );
      }
    contactSheet(crops, path.join(out, 'sheet-ads.png'), 1, 2);
    await hook({ ownNear: true });

    // SSAO on the viewmodel: its depths come from its own projection (near VM_NEAR) while the AO pass
    // reconstructs them with the camera's. Darkening = mean luma without AO − with AO, per region.
    const exp = (x: unknown) =>
      page.evaluate(
        (v) => (window.__r6test?.hooks['engine.experiment'] as (o: unknown) => unknown)?.(v),
        x,
      ) as Promise<{ post?: { ssao?: unknown } } | undefined>;
    const regions: Record<string, [number, number, number, number]> = {
      weapon: [0.5, 0.5, 0.9, 0.8],
      world: [0.05, 0.1, 0.45, 0.45],
    };
    const aoList = (process.env.R6_FP58_AO ?? DEFAULT_AO)
      .split(',')
      .filter(Boolean)
      .map((x) => x.split(':').map(Number));
    for (const [p, t] of aoList)
      for (const ownNear of [true, false]) {
        const shots: Record<string, PNG> = {};
        for (const ssao of [true, false]) {
          await exp({ reset: true });
          const st = ssao ? undefined : await exp({ post: { ssao: 0 } });
          await hook({ ownNear });
          await seekFp(t, p, 12);
          const file = path.join(
            out,
            `ao-p${p}-t${t.toFixed(2)}-${ownNear ? 'after' : 'before'}-${ssao ? 'ssao' : 'nossao'}.png`,
          );
          await page.screenshot({ path: file });
          shots[ssao ? 'on' : 'off'] = PNG.sync.read(fs.readFileSync(file));
          if (st) log(`  ao reference: post ${JSON.stringify(st.post)}`);
        }
        const parts = Object.entries(regions).map(([k, r]) => {
          const on = regionLuma(shots.on, r, shots.off);
          const off = regionLuma(shots.off, r);
          return `${k} luma ${off.luma.toFixed(1)} → ${on.luma.toFixed(1)} (darkening ${(off.luma - on.luma).toFixed(2)}, ${(on.darker * 100).toFixed(1)} % px darker > 4)`;
        });
        log(`ao p${p} t${t} ${ownNear ? 'after' : 'before'}: ${parts.join('; ')}`);
      }
    await exp({ reset: true });
    await hook({ ownNear: true });
    const end = await hook({});
    log(
      `item frames ${end.frames}, solve ${end.ms} ms total (${end.frames ? (end.ms / end.frames).toFixed(3) : '-'} ms/frame), projection swaps ${end.swaps}`,
    );
  } finally {
    await app.close().catch(() => {});
  }
});
