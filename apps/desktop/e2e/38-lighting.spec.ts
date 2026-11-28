/**
 * Unit 38 — lighting, sky and the image pipeline.
 *
 * Mock (always): every quality preset renders (post chain on medium+, direct on low), the lighting rig
 * reports its state, the shader hook reaches the map materials, and the bench frame time per preset is
 * recorded. Mock scenes carry no lighting data, so this covers the fallback sun / sky path.
 *
 * Real (R6_REAL=1 + R6_38_ROUND=<.rec> + R6_38_CACHE=<copy of an asset cache>): opens the round, waits for
 * the map and its lighting, and per quality × time × view saves a screenshot, the lighting / post stats
 * and (R6_38_BENCH=1) a GPU-synced bench into R6_38_OUT (default %TEMP%\r6-e2e\38\shots\<round>):
 *   R6_38_QUALITY=high[,low,…]  R6_38_TIMES=60,120  R6_38_VIEWS=fpv,follow3p,overhead
 *   R6_38_TUNES='[{"name":"a","ev":0.3},…]'  (engine.tune look-dev variants, one set of shots each)
 *   R6_38_POSES='[{"name":"ext","eye":[x,y,z],"target":[x,y,z]}]' (free-camera shots, replay frame)
 *   R6_38_FOLLOW=<player index>  R6_38_PICKS='x,y;x,y' (engine.pick those CSS pixels in R6_38_PICKVIEW)
 * Never point R6_38_CACHE at the live dev cache; copy one first.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
/** Baseline mode: the same shots / bench on a build without unit 38 (no lighting hooks or readiness). */
const BASELINE = process.env.R6_38_BASELINE === '1';
const ROUND = process.env.R6_38_ROUND ?? '';
const OUT = path.join(os.tmpdir(), 'r6-e2e', '38');

interface Bench {
  frames: number;
  msPerFrameSynced: number;
  msPerFrameCpu: number;
  drawCalls: number;
  triangles: number;
}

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

const stats = (page: Page) => hook<Record<string, unknown>>(page, 'engine');

test('quality presets drive the post chain, light pool and GI shader config', async () => {
  test.setTimeout(240_000);
  fs.mkdirSync(OUT, { recursive: true });
  const app = await launchApp({ screen: 'player', paused: true, seek: 30, view: 'follow3p' });
  const { page } = app;
  const evidence: Record<string, unknown> = {};
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map', 90_000);
    await waitForFeature(page, 'lighting', 30_000);
    for (const q of ['low', 'medium', 'high', 'ultra'] as const) {
      expect(await hook<string>(page, 'engine.setQuality', q)).toBe(q);
      await page.waitForTimeout(1200);
      const st = (await stats(page)) as {
        quality: string;
        drawCalls: number;
        lighting: {
          source: string;
          shader: { gi: number; lights: number };
          hookedMaterials: number;
          adapt: number;
        };
        post: { enabled: boolean; msaa: number; ssao: number; bloom: boolean; size: [number, number] };
      };
      expect(st.quality).toBe(q);
      expect(st.drawCalls).toBeGreaterThan(0);
      expect(st.post.enabled).toBe(q !== 'low');
      expect(st.post.bloom).toBe(q !== 'low');
      expect(st.post.ssao > 0).toBe(q === 'high' || q === 'ultra');
      expect(st.lighting.shader.lights).toBe({ low: 4, medium: 8, high: 16, ultra: 24 }[q]);
      expect(st.lighting.hookedMaterials).toBeGreaterThan(0);
      expect(Number.isFinite(st.lighting.adapt)).toBe(true);
      expect(await canvasNonBlank(page)).toBe(true);
      const bench = await hook<Bench>(page, 'engine.bench', { frames: 60 });
      await shot(page, '38-lighting', `mock-${q}`);
      evidence[q] = { lighting: st.lighting, post: st.post, bench };
    }
    // the low preset must stay cheap: no post passes, so its frame is not slower than high's
    const ms = (q: string) => (evidence[q] as { bench: Bench }).bench.msPerFrameSynced;
    expect(ms('low')).toBeLessThanOrEqual(ms('high') * 1.25 + 0.5);
    expectNoConsoleErrors(app);
  } finally {
    fs.writeFileSync(path.join(OUT, 'mock-presets.json'), JSON.stringify(evidence, null, 1));
    await app.close();
  }
});

test('real map lighting screenshots + stats', async () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND || !process.env.R6_38_CACHE, 'set R6_REAL=1, R6_38_ROUND and R6_38_CACHE');
  const out = process.env.R6_38_OUT ?? path.join(OUT, 'shots', path.basename(ROUND, '.rec'));
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');
  const qualities = (process.env.R6_38_QUALITY ?? 'high').split(',');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-38-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { textureTier: 2, autoExtract: true, cacheDir: process.env.R6_38_CACHE },
    render: { quality: qualities[0], shadows: true },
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
  const all: Record<string, unknown> = {};
  try {
    const t0 = Date.now();
    let ready = false;
    for (let i = 0; i < 1200 && !ready; i++) {
      ready = await page
        .evaluate(
          (base) =>
            !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
            (window.__r6test?.isReady('playback') ?? false) &&
            (window.__r6test?.isReady('map') ?? false) &&
            (base || (window.__r6test?.isReady('lighting') ?? false)),
          BASELINE,
        )
        .catch(() => false);
      if (!ready) await page.waitForTimeout(1000);
    }
    log(`map + lighting ready: ${ready} after ${Date.now() - t0} ms`);
    expect(ready).toBe(true);
    await page.waitForTimeout(2500);
    const views = (process.env.R6_38_VIEWS ?? 'fpv,follow3p,overhead').split(',');
    const times = (process.env.R6_38_TIMES ?? '60,120').split(',').map(Number);
    const follow = process.env.R6_38_FOLLOW ?? '';
    const poses = JSON.parse(process.env.R6_38_POSES ?? '[]') as ({ name: string } & Record<
      string,
      unknown
    >)[];
    const capture = async (name: string, view: string) => {
      await page.waitForTimeout(2500);
      await page.screenshot({ path: path.join(out, `${name}.png`) });
      const st = (await stats(page)) as Record<string, unknown>;
      const bench =
        process.env.R6_38_BENCH === '1' ? await hook<Bench>(page, 'engine.bench', { frames: 60 }) : undefined;
      const picks =
        process.env.R6_38_PICKS && view === (process.env.R6_38_PICKVIEW ?? 'overhead')
          ? await Promise.all(
              process.env.R6_38_PICKS.split(';').map((xy) => {
                const [x, y] = xy.split(',').map(Number);
                return hook(page, 'engine.pick', x, y).then((r) => ({ x, y, r }));
              }),
            )
          : undefined;
      all[name] = {
        lighting: st.lighting,
        post: st.post,
        drawCalls: st.drawCalls,
        fps: st.fps,
        bench,
        picks,
      };
    };
    const tunes = JSON.parse(process.env.R6_38_TUNES ?? '[{}]') as Record<string, unknown>[];
    for (const q of qualities) {
      if (!BASELINE) {
        await hook(page, 'engine.setQuality', q);
        // a preset change can reload the map (and with it the lighting): wait until both are back and stay
        // loaded for three consecutive seconds, so benches never measure a half-loaded scene
        const tq = Date.now();
        let settled = 0;
        await page.waitForTimeout(3000);
        for (let i = 0; i < 300 && settled < 3; i++) {
          const st = (await stats(page).catch(() => ({}))) as { lighting?: { loaded?: boolean } };
          const ok = await page
            .evaluate(
              () =>
                !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
                (window.__r6test?.isReady('map') ?? false),
            )
            .catch(() => false);
          settled = ok && st.lighting?.loaded ? settled + 1 : 0;
          await page.waitForTimeout(1000);
        }
        log(`quality ${q}: settled ${settled >= 3} after ${Date.now() - tq} ms`);
      }
      await page.waitForTimeout(2500);
      for (const tune of tunes) {
        const { name: tuneName, ...params } = tune;
        if (!BASELINE) await hook(page, 'engine.tune', { reset: 1, ...params });
        for (const t of times)
          for (const v of views) {
            await page.evaluate(
              ([tt, vv, ff]) => {
                const c = window.__r6test?.call('playbackControl') as Record<
                  string,
                  (...a: unknown[]) => void
                >;
                c.seek(tt as number);
                if (ff !== '') c.follow(Number(ff));
                c.setCameraMode(vv as never);
              },
              [t, v, follow] as const,
            );
            await capture(`${q}${tuneName ? `-${tuneName}` : ''}-t${t}-${v}`, v);
          }
        for (const pose of poses) {
          const { name: poseName, ...cam } = pose;
          await hook(page, 'engine.setCamera', { fovDeg: 80, ...cam });
          await capture(`${q}${tuneName ? `-${tuneName}` : ''}-${poseName}`, 'pose');
          await hook(page, 'engine.setCamera', null);
        }
      }
    }
    if (BASELINE) return;
    const first = Object.values(all)[0] as { lighting: { loaded: boolean; lights: number; giGpu: boolean } };
    expect(first.lighting.loaded).toBe(true);
    expect(first.lighting.lights).toBeGreaterThan(0);
  } finally {
    fs.writeFileSync(path.join(out, 'stats.json'), JSON.stringify(all, null, 1));
    log(`shots in ${out}`);
    await app.close();
  }
});
