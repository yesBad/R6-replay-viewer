/**
 * Unit 47 — lighting match against the game's own data (real data only).
 *
 *   R6_REAL=1 R6_47_ROUND=<.rec> R6_47_CACHE=<copy of an asset cache> [R6_47_OUT=<dir>]
 *   [R6_47_TIMES=30.04,60,90] [R6_47_VIEWS=follow3p,fpv,overhead] [R6_47_FOLLOW=<player index>]
 *   [R6_47_ART=<map art png>] [R6_47_POSE='{"eye":[x,y,z],"target":[x,y,z],"fovDeg":40,"t":5}']
 *   [R6_47_ART_CROP=0.6] (compare only the central part of the art)
 *   [R6_47_BENCH=1] [R6_47_VARIANTS='{"name":{"dataTone":0,…}}'] (R6_47_TIMES=none: no shots)
 *   bun run --cwd apps/desktop e2e 47-lighting-match.spec.ts
 *
 * Opens the round and, per time × view, saves `t<time>-<view>-<variant>.png` for two variants rendered
 * back to back in the same session: `data` (the shipped look: the map's sun, LUT, haze; lamps at the
 * GI-measured scale with stored colours; ACES) and `legacy` (the unit-38 estimates: engine.tune switches
 * them off). With R6_47_ART and R6_47_POSE it also captures the canvas (HUD hidden, fog off) from a
 * top-down free camera per variant, registers it to the map art (rotation / mirror / scale / shift search
 * on gradient images) and writes the metrics (mean luminance, channel means, saturation, histogram
 * distance, 3×3 regions, plus exposure-free contrast, histogram shape, chroma and regional pattern) to
 * `compare.json` plus `compare-<variant>.png` (art | aligned render). Console shader errors fail the test.
 * Output: R6_47_OUT or %TEMP%\r6-e2e\47\shots\<round>\ (screenshots show player names: never commit them).
 * Never point R6_47_CACHE at the live dev cache; copy one first.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_47_ROUND ?? '';

/**
 * The shipped look: map sun, lamps, haze, LUT, and the map's tone curve with the game exposure model
 * (unit 53; `dataTone: 0` = unit 47's ACES + key model).
 */
const DATA = { dataSun: 1, lampData: 1, dataHaze: 1, dataTone: 1, dataLut: 1, sun: 1 };
const LEGACY = { dataSun: 0, lampData: 0, dataHaze: 0, dataTone: 0, dataLut: 0, sun: 1 };
/** `data` and `legacy`, or R6_47_VARIANTS: named overrides of `data` (ablations), `legacy` always last. */
const VARIANTS: Record<string, Record<string, number>> = process.env.R6_47_VARIANTS
  ? {
      ...Object.fromEntries(
        Object.entries(JSON.parse(process.env.R6_47_VARIANTS) as Record<string, Record<string, number>>).map(
          ([k, v]) => [k, { ...DATA, ...v }],
        ),
      ),
      legacy: LEGACY,
    }
  : { data: DATA, legacy: LEGACY };

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return await fn(...args);
    },
    { name, args },
  ) as Promise<T>;
}

/**
 * Waits until the eye adaptation has settled: `lighting.adapt` changes by < 2 % over 0.7 s (at least
 * `minMs` first, at most 20 s). Frames stall after a seek (streaming, programs), and a fixed wait then
 * catches the exposure half way.
 */
async function settle(page: Page, minMs: number): Promise<number> {
  await page.waitForTimeout(minMs);
  const adapt = async () =>
    (await hook<{ lighting: { adapt: number } }>(page, 'engine.lighting')).lighting.adapt;
  let a = await adapt();
  for (let i = 0; i < 28; i++) {
    await page.waitForTimeout(700);
    const b = await adapt();
    if (Math.abs(Math.log(b / a)) < 0.02) return b;
    a = b;
  }
  return a;
}

/** Canvas pixels only: every element that neither is nor holds the engine canvas is hidden meanwhile. */
async function canvasShot(page: Page, file: string): Promise<Buffer> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  const png = await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file });
  await style.evaluate((n) => (n as HTMLElement).remove());
  return png;
}

/**
 * Registers `shot` to `art` and measures both (runs in the page: canvas decoding, no dependencies).
 * Transform: shot = c + s · M · (art − artCentre), M one of 8 rotations / mirrors (+ a small angle at
 * the fine level), searched on gradient magnitudes of log luminance (coarse 64 px, then 256 px wide).
 * `crop` < 1 keeps the central part of the art (the playable core) and drops its surroundings.
 */
async function compareInPage(page: Page, artB64: string, shotB64: string, crop = 1) {
  return page.evaluate(
    async ({ artB64, shotB64, crop }) => {
      const load = async (b64: string) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        return img;
      };
      const cropped = async (img: HTMLImageElement) => {
        if (!(crop > 0 && crop < 1)) return img;
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * crop);
        c.height = Math.round(img.height * crop);
        const g = c.getContext('2d');
        if (!g) throw new Error('no 2d context');
        g.drawImage(
          img,
          (img.width - c.width) / 2,
          (img.height - c.height) / 2,
          c.width,
          c.height,
          0,
          0,
          c.width,
          c.height,
        );
        const out = new Image();
        out.src = c.toDataURL('image/png');
        await out.decode();
        return out;
      };
      const [artImg, shotImg] = await Promise.all([load(artB64).then(cropped), load(shotB64)]);
      const pixels = (img: HTMLImageElement, w: number) => {
        const h = Math.round((img.height / img.width) * w);
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        if (!g) throw new Error('no 2d context');
        g.imageSmoothingQuality = 'high';
        g.drawImage(img, 0, 0, w, h);
        return { w, h, d: g.getImageData(0, 0, w, h).data };
      };
      const lin = (v: number) => {
        const x = v / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      };
      const LIN = new Float32Array(256).map((_, i) => lin(i));
      const grad = (p: { w: number; h: number; d: Uint8ClampedArray }) => {
        const L = new Float32Array(p.w * p.h);
        for (let i = 0; i < L.length; i++)
          L[i] = Math.log(
            1e-3 + 0.2126 * LIN[p.d[i * 4]] + 0.7152 * LIN[p.d[i * 4 + 1]] + 0.0722 * LIN[p.d[i * 4 + 2]],
          );
        const G = new Float32Array(p.w * p.h);
        for (let y = 1; y < p.h - 1; y++)
          for (let x = 1; x < p.w - 1; x++) {
            const i = y * p.w + x;
            G[i] = Math.hypot(L[i + 1] - L[i - 1], L[i + p.w] - L[i - p.w]);
          }
        return G;
      };
      const mats = [
        [1, 0, 0, 1],
        [0, -1, 1, 0],
        [-1, 0, 0, -1],
        [0, 1, -1, 0],
        [-1, 0, 0, 1],
        [0, 1, 1, 0],
        [1, 0, 0, -1],
        [0, -1, -1, 0],
      ];
      type T = { m: number; ang: number; s: number; cx: number; cy: number };
      const matOf = (t: T) => {
        const [a, b, c, d] = mats[t.m];
        const co = Math.cos(t.ang);
        const si = Math.sin(t.ang);
        return [co * a - si * c, co * b - si * d, si * a + co * c, si * b + co * d];
      };
      // NCC of art gradients against shot gradients sampled through the transform (nearest), on a stride
      const score = (
        A: Float32Array,
        aw: number,
        ah: number,
        S: Float32Array,
        sw: number,
        sh: number,
        t: T,
        stride: number,
      ) => {
        const M = matOf(t);
        let n = 0;
        let sa = 0;
        let ss = 0;
        let saa = 0;
        let sss = 0;
        let sas = 0;
        const ax0 = aw / 2;
        const ay0 = ah / 2;
        for (let y = 1; y < ah - 1; y += stride)
          for (let x = 1; x < aw - 1; x += stride) {
            const u = x - ax0;
            const v = y - ay0;
            const X = Math.round(t.cx + t.s * (M[0] * u + M[1] * v));
            const Y = Math.round(t.cy + t.s * (M[2] * u + M[3] * v));
            if (X < 1 || Y < 1 || X >= sw - 1 || Y >= sh - 1) continue;
            const a = A[y * aw + x];
            const b = S[Y * sw + X];
            n++;
            sa += a;
            ss += b;
            saa += a * a;
            sss += b * b;
            sas += a * b;
          }
        if (n < ((aw * ah) / (stride * stride)) * 0.8) return -1; // the art must lie inside the render
        const cov = sas / n - (sa / n) * (ss / n);
        const va = saa / n - (sa / n) ** 2;
        const vs = sss / n - (ss / n) ** 2;
        return va > 0 && vs > 0 ? cov / Math.sqrt(va * vs) : -1;
      };
      // coarse: art 64 px wide, shot at the same pixel scale ratio
      const artW = artImg.width;
      const shotW = shotImg.width;
      const coarseA = pixels(artImg, 64);
      const coarseS = pixels(shotImg, Math.round((64 * shotW) / artW));
      const GA = grad(coarseA);
      const GS = grad(coarseS);
      let best: T & { score: number } = { m: 0, ang: 0, s: 1, cx: 0, cy: 0, score: -2 };
      for (let m = 0; m < 8; m++)
        for (let k = 0; k <= 24; k++) {
          const s = 0.3 * 10 ** (k / 24); // 0.3 … 3: render pixels per art pixel
          for (let cy = 0; cy < coarseS.h; cy += 1)
            for (let cx = 0; cx < coarseS.w; cx += 1) {
              const t = { m, ang: 0, s, cx, cy };
              const sc = score(GA, coarseA.w, coarseA.h, GS, coarseS.w, coarseS.h, t, 2);
              if (sc > best.score) best = { ...t, score: sc };
            }
        }
      // fine: 4× the resolution, small angles, finer scale and shift
      const F = 4;
      const fineA = pixels(artImg, 64 * F);
      const fineS = pixels(shotImg, Math.round((64 * F * shotW) / artW));
      const FA = grad(fineA);
      const FS = grad(fineS);
      let fine: T & { score: number } = { ...best, cx: best.cx * F, cy: best.cy * F, score: -2 };
      for (let it = 0; it < 2; it++) {
        const c0 = { ...fine };
        const span = it === 0 ? 6 : 2;
        for (let da = -2; da <= 2; da++)
          for (let k = -4; k <= 4; k++)
            for (let dy = -span; dy <= span; dy++)
              for (let dx = -span; dx <= span; dx++) {
                const t = {
                  m: c0.m,
                  ang: c0.ang + (da * Math.PI) / 180 / (it + 1),
                  s: c0.s * 1.015 ** (k / (it + 1)),
                  cx: c0.cx + dx,
                  cy: c0.cy + dy,
                };
                const sc = score(FA, fineA.w, fineA.h, FS, fineS.w, fineS.h, t, 2);
                if (sc > fine.score) fine = { ...t, score: sc };
              }
      }
      // measure at 480 px wide: art pixels and the render sampled through the transform (bilinear)
      const MW = 480;
      const art = pixels(artImg, MW);
      const shot = pixels(shotImg, Math.round((MW * shotW) / artW));
      const k = MW / (64 * F);
      const M = matOf(fine);
      const aligned = new Uint8ClampedArray(art.w * art.h * 4);
      const valid = new Uint8Array(art.w * art.h);
      for (let y = 0; y < art.h; y++)
        for (let x = 0; x < art.w; x++) {
          const u = x / k - fineA.w / 2;
          const v = y / k - fineA.h / 2;
          const X = (fine.cx + fine.s * (M[0] * u + M[1] * v)) * k;
          const Y = (fine.cy + fine.s * (M[2] * u + M[3] * v)) * k;
          const x0 = Math.floor(X);
          const y0 = Math.floor(Y);
          if (x0 < 0 || y0 < 0 || x0 >= shot.w - 1 || y0 >= shot.h - 1) continue;
          const fx = X - x0;
          const fy = Y - y0;
          const o = (y * art.w + x) * 4;
          for (let c = 0; c < 3; c++) {
            const p = (yy: number, xx: number) => shot.d[(yy * shot.w + xx) * 4 + c];
            aligned[o + c] =
              (p(y0, x0) * (1 - fx) + p(y0, x0 + 1) * fx) * (1 - fy) +
              (p(y0 + 1, x0) * (1 - fx) + p(y0 + 1, x0 + 1) * fx) * fy;
          }
          aligned[o + 3] = 255;
          valid[y * art.w + x] = 1;
        }
      const stats = (d: Uint8ClampedArray, cells: number) => {
        let n = 0;
        let lum = 0;
        let sat = 0;
        const ch = [0, 0, 0];
        const hist = new Float64Array(32);
        const logs: number[] = [];
        const linCh = [0, 0, 0];
        const reg = Array.from({ length: cells * cells }, () => ({ n: 0, lum: 0, rgb: [0, 0, 0] }));
        for (let y = 0; y < art.h; y++)
          for (let x = 0; x < art.w; x++) {
            const i = y * art.w + x;
            if (!valid[i]) continue;
            const r = d[i * 4];
            const g = d[i * 4 + 1];
            const b = d[i * 4 + 2];
            const L = 0.2126 * LIN[r] + 0.7152 * LIN[g] + 0.0722 * LIN[b];
            const mx = Math.max(r, g, b);
            const mn = Math.min(r, g, b);
            n++;
            lum += L;
            logs.push(Math.log2(Math.max(1e-5, L)));
            linCh[0] += LIN[r];
            linCh[1] += LIN[g];
            linCh[2] += LIN[b];
            sat += mx > 0 ? (mx - mn) / mx : 0;
            ch[0] += r;
            ch[1] += g;
            ch[2] += b;
            const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            hist[Math.min(31, Math.floor(luma / 8))]++;
            const cell =
              reg[
                Math.min(cells - 1, Math.floor((y / art.h) * cells)) * cells +
                  Math.min(cells - 1, Math.floor((x / art.w) * cells))
              ];
            cell.n++;
            cell.lum += L;
            cell.rgb[0] += r;
            cell.rgb[1] += g;
            cell.rgb[2] += b;
          }
        // exposure-free shape: log2 luminance around its own mean, 0.25-stop bins over ±8 stops
        const mLog = logs.reduce((a, v) => a + v, 0) / n;
        const logStd = Math.sqrt(logs.reduce((a, v) => a + (v - mLog) ** 2, 0) / n);
        const shape = new Float64Array(64);
        for (const v of logs) shape[Math.max(0, Math.min(63, Math.floor((v - mLog) * 4 + 32)))]++;
        const linSum = linCh[0] + linCh[1] + linCh[2];
        return {
          n,
          logStd,
          shape: Array.from(shape, (v) => v / n),
          chroma: linCh.map((v) => v / linSum),
          meanLum: lum / n,
          channels: ch.map((v) => v / n),
          saturation: sat / n,
          hist: Array.from(hist, (v) => v / n),
          regions: reg.map((c) => ({
            lum: c.lum / Math.max(1, c.n),
            rgb: c.rgb.map((v) => v / Math.max(1, c.n)),
          })),
        };
      };
      const A = stats(art.d, 3);
      const B = stats(aligned, 3);
      let emd = 0;
      let cum = 0;
      for (let i = 0; i < 32; i++) {
        cum += A.hist[i] - B.hist[i];
        emd += Math.abs(cum);
      }
      let shapeEmd = 0;
      cum = 0;
      for (let i = 0; i < 64; i++) {
        cum += A.shape[i] - B.shape[i];
        shapeEmd += Math.abs(cum) / 4;
      }
      const r2 = (v: number) => Math.round(v * 1000) / 1000;
      const globalStops = Math.log2(B.meanLum / A.meanLum);
      const metrics = {
        registration: {
          ...fine,
          ang: r2((fine.ang * 180) / Math.PI),
          s: r2(fine.s),
          score: r2(fine.score),
          coarse: r2(best.score),
        },
        coverage: r2(A.n / (art.w * art.h)),
        art: {
          meanLum: r2(A.meanLum),
          channels: A.channels.map(r2),
          saturation: r2(A.saturation),
          logStd: r2(A.logStd),
          chroma: A.chroma.map(r2),
        },
        render: {
          meanLum: r2(B.meanLum),
          channels: B.channels.map(r2),
          saturation: r2(B.saturation),
          logStd: r2(B.logStd),
          chroma: B.chroma.map(r2),
        },
        diff: {
          /** stops: log2(render / art) of the mean linear luminance */
          lumStops: r2(Math.log2(B.meanLum / A.meanLum)),
          channels: B.channels.map((v, i) => r2(v - A.channels[i])),
          saturation: r2(B.saturation - A.saturation),
          /** earth mover's distance of the 32-bin luma histograms, in bins (0 = identical) */
          histEmd: r2(emd),
          /** per 3×3 region: stops of mean luminance, mean |Δ| of sRGB channel means */
          regionsStops: A.regions.map((a, i) =>
            r2(Math.log2(Math.max(1e-6, B.regions[i].lum) / Math.max(1e-6, a.lum))),
          ),
          regionsRgb: A.regions.map((a, i) =>
            r2(a.rgb.reduce((s, v, c) => s + Math.abs(B.regions[i].rgb[c] - v), 0) / 3),
          ),
          /** exposure-free: contrast (std of log2 luminance) render − art, in stops */
          contrastStops: r2(B.logStd - A.logStd),
          /** exposure-free: EMD of the log2-luminance histograms around their own means, in stops */
          shapeEmd: r2(shapeEmd),
          /** exposure-free: linear chromaticity r, g, b / (r + g + b), render − art */
          chroma: B.chroma.map((v, i) => r2(v - A.chroma[i])),
          /** exposure-free: mean |regional stops − global stops| over the 3×3 regions */
          regionsRel: r2(
            A.regions.reduce(
              (acc, a, i) =>
                acc +
                Math.abs(Math.log2(Math.max(1e-6, B.regions[i].lum) / Math.max(1e-6, a.lum)) - globalStops),
              0,
            ) / 9,
          ),
        },
      };
      // side-by-side: art | aligned render
      const c = document.createElement('canvas');
      c.width = art.w * 2;
      c.height = art.h;
      const g = c.getContext('2d');
      if (!g) throw new Error('no 2d context');
      g.putImageData(new ImageData(new Uint8ClampedArray(art.d), art.w, art.h), 0, 0);
      g.putImageData(new ImageData(aligned, art.w, art.h), art.w, 0);
      return { metrics, png: c.toDataURL('image/png').split(',')[1] };
    },
    { artB64, shotB64, crop },
  );
}

test('map environment vs unit-38 estimates on real data', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_47_ROUND');
  const out =
    process.env.R6_47_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '47', 'shots', path.basename(ROUND, '.rec'));
  fs.mkdirSync(out, { recursive: true });
  const consoleFile = path.join(out, 'console.txt');
  fs.writeFileSync(consoleFile, '');
  const shaderErrors: string[] = [];
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-47-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_47_CACHE ? { cacheDir: process.env.R6_47_CACHE } : {}),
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
    const t = m.text();
    fs.appendFileSync(consoleFile, `[${m.type()}] ${t}\n`);
    if (/Shader Error|could not link|link failed|VALIDATE_STATUS false/i.test(t))
      shaderErrors.push(t.slice(0, 300));
  });
  await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
  try {
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false) &&
        (window.__r6test?.isReady('lighting') ?? false),
      undefined,
      { timeout: 1_500_000, polling: 1000 },
    );
    await page
      .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, { timeout: 600_000 })
      .catch(() => undefined);
    await page.waitForTimeout(3000);
    const evidence: Record<string, unknown> = {
      lighting: await hook(page, 'engine.lighting'),
      map: await hook(page, 'engine.map'),
    };
    const follow = process.env.R6_47_FOLLOW ?? '';
    const times =
      process.env.R6_47_TIMES === 'none'
        ? []
        : (process.env.R6_47_TIMES ?? '30.04,60,90').split(',').map(Number);
    const views = (process.env.R6_47_VIEWS ?? 'follow3p,fpv,overhead').split(',');
    const perShot: Record<string, unknown> = {};
    for (const t of times)
      for (const v of views) {
        await page.evaluate(
          ([tt, vv, ff]) => {
            const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
            c.pause();
            c.seek(tt as number);
            if (ff !== '') c.follow(Number(ff));
            c.setCameraMode(vv as never);
          },
          [t, v, follow] as const,
        );
        for (const [name, tune] of Object.entries(VARIANTS)) {
          await hook(page, 'engine.tune', tune);
          await settle(page, 1500);
          await page.screenshot({ path: path.join(out, `t${t}-${v}-${name}.png`) });
          perShot[`t${t}-${v}-${name}`] = await hook(page, 'engine.lighting');
        }
      }
    evidence.shots = perShot;
    const art = process.env.R6_47_ART;
    const pose = process.env.R6_47_POSE ? JSON.parse(process.env.R6_47_POSE) : null;
    if (art && pose) {
      const artB64 = fs.readFileSync(art).toString('base64');
      await page.evaluate((tt) => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.pause();
        c.seek(tt as number);
        c.setCameraMode('free' as never);
      }, pose.t ?? 5);
      await hook(page, 'engine.setCamera', { eye: pose.eye, target: pose.target, fovDeg: pose.fovDeg ?? 40 });
      await page.waitForTimeout(20_000); // textures stream in at the new pose; the meter settles
      const compare: Record<string, unknown> = {};
      for (const [name, tune] of Object.entries(VARIANTS)) {
        await hook(page, 'engine.tune', { ...tune, fog: 0 });
        await settle(page, 3000);
        const png = await canvasShot(page, path.join(out, `pose-${name}.png`));
        const r = await compareInPage(
          page,
          artB64,
          png.toString('base64'),
          Number(process.env.R6_47_ART_CROP ?? 1),
        );
        fs.writeFileSync(path.join(out, `compare-${name}.png`), Buffer.from(r.png, 'base64'));
        compare[name] = { ...r.metrics, lighting: await hook(page, 'engine.lighting') };
      }
      await hook(page, 'engine.tune', { fog: 1 });
      await hook(page, 'engine.setCamera', null);
      fs.writeFileSync(path.join(out, 'compare.json'), JSON.stringify(compare, null, 1));
      evidence.compare = compare;
    }
    if (process.env.R6_47_BENCH === '1') {
      const bench: Record<string, unknown> = {};
      await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.setCameraMode('follow3p' as never);
      });
      for (let rep = 0; rep < 3; rep++)
        for (const [name, tune] of Object.entries(VARIANTS)) {
          await hook(page, 'engine.tune', tune);
          await page.waitForTimeout(800);
          bench[`${name}-${rep}`] = await hook(page, 'engine.bench', { frames: 120 });
        }
      evidence.bench = bench;
    }
    await hook(page, 'engine.tune', { reset: 1 });
    evidence.shaderErrors = shaderErrors;
    fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 1));
    expect(shaderErrors).toEqual([]);
  } finally {
    await app.close();
  }
});
