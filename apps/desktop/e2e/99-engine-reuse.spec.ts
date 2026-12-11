/**
 * Unit 99 e2e: one 3D engine across replay opens (features/engine/EngineHost.ts, appEngine.ts).
 *
 * Mock (always):
 *  (a) 5 cycles library → round → library over two matches: one engine (serial 1, 4 reuses); in the library
 *      the canvas is out of the page, the loop is stopped (no frames), `engine` is not ready and the audio
 *      context does not run; every open shows the loading overlay and gates on it (the map stage "Already
 *      loaded" after the first open); playback starts fresh (time, view, followed player); engine event
 *      listeners, test hooks and window / document DOM listeners stay the same; JS heap (after GC), GL
 *      textures, geometries and programs stay bounded.
 *  (b) state reset: a test scene (`engine.loadStress`) and a test camera (`engine.setCamera`) of one open
 *      don't reach the next; the overhead's floor list mounts in the new viewport.
 *  (c) release: the keep policy gives the memory back (simulated 8 GB machine; setting off) and the next open
 *      builds a new engine that works.
 *  (d) a context lost on screen: rebuilt on a new canvas once restored, map back, frames running.
 *  (e) parity: the kept engine draws the same frames (fpv, overhead, 3P) as a new one, within the noise of
 *      a repeat.
 *  (g) unit 146: with the setting Off, five opens leave no disposed engine (or its canvas) reachable once
 *      collected, and the JS heap stays flat.
 * Real (R6_REAL=1, R6_99_ROUND=<.rec> or R6_SHOTS_ROUND, R6_99_SAME_MAP=<another .rec of that map>,
 *   R6_99_OTHER_MAP=<a .rec of another map>, R6_99_OTHER_BUILD=<a .rec of another game build>, R6_99_CACHE=
 *   <asset cache dir> or R6_SHOTS_CACHE, R6_99_VARIANTS=`off,on` by default): open times of the round, the same
 *   round again, another round of the same map, another map, another build and the first round again, with the
 *   engine kept (`on`) and disposed on leave (`off`, as before); memory and the optics holds per open.
 * R6_99_SNAPSHOT=1 writes a heap snapshot in the library after every open (g and real; never commit them).
 * Output: %TEMP%\r6-e2e\99-engine-reuse\*.json (+ canvas shots of the real opens, never committed).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { PNG } from 'pngjs';
import { canvasNonBlank, expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '99-engine-reuse';
const OUT = scratchDir(SLUG);
const REAL = process.env.R6_REAL === '1';

const MATCH_A = 'Match-2026-01-02_18-30-00-0000';
const MATCH_B = 'Match-2026-01-03_21-10-00-0000';

interface HostState {
  engines: number;
  serial: number;
  opens: number;
  reuses: number;
  releases: number;
  rebuilds: number;
  attached: boolean;
  kept: boolean;
  mode: string;
  lastDecision: { keep: boolean; reason: string } | null;
  lastRelease: string | null;
  disposedAlive: number;
}
interface LoadingHook {
  key: string | null;
  active: boolean;
  ready: boolean;
  elapsedMs: number;
  stages: { id: string; state: string; note?: string; gate: boolean }[];
  log: { t: number; overall: number; phase: string }[];
}

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return (await fn(...args)) as never;
    },
    { name, args },
  ) as Promise<T>;
}

const host = (page: Page, o?: Record<string, unknown>) => hook<HostState>(page, 'engineHost', o);
const loading = (page: Page) =>
  page.evaluate(() => window.__r6test?.call('loading') as LoadingHook | undefined);
const engine = (page: Page) =>
  page.evaluate(
    () =>
      window.__r6test?.call('engine') as
        | {
            frames: number;
            programs: number;
            textures: number;
            geometries: number;
            mapLoaded: boolean;
            cameraMode: string;
            listeners: Record<string, number>;
            camera: { position: number[] };
            programGate?: { pending: number };
          }
        | undefined,
  );
const ready = (page: Page, f: string) => page.evaluate((x) => window.__r6test?.isReady(x) ?? false, f);

/** Force a GC, then the exact V8 heap in use (MB). */
async function gcHeapMb(page: Page): Promise<number | null> {
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    const u = (await cdp.send('Runtime.getHeapUsage')) as unknown as { usedSize: number };
    await cdp.detach();
    return Math.round((u.usedSize / 1048576) * 10) / 10;
  } catch {
    return null;
  }
}

/** Unit 146: a full heap snapshot of the page (R6_99_SNAPSHOT=1; analyse offline, never commit). */
async function heapSnapshot(page: Page, file: string): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const fd = fs.openSync(file, 'w');
  cdp.on('HeapProfiler.addHeapSnapshotChunk', (e) => fs.writeSync(fd, e.chunk));
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  fs.closeSync(fd);
  await cdp.detach();
}

/** DOM event listeners on window and document (CDP), by type. */
async function domListeners(page: Page): Promise<Record<string, number> | null> {
  try {
    const cdp = await page.context().newCDPSession(page);
    const out: Record<string, number> = {};
    for (const expr of ['window', 'document']) {
      const { result } = (await cdp.send('Runtime.evaluate', { expression: expr })) as unknown as {
        result: { objectId: string };
      };
      const { listeners } = (await cdp.send('DOMDebugger.getEventListeners', {
        objectId: result.objectId,
      })) as unknown as { listeners: { type: string }[] };
      for (const l of listeners) out[`${expr}:${l.type}`] = (out[`${expr}:${l.type}`] ?? 0) + 1;
    }
    await cdp.detach();
    return out;
  } catch {
    return null;
  }
}

async function setView(page: Page, mode: string): Promise<void> {
  await page.evaluate((m) => {
    const c = window.__r6test?.call('playbackControl') as Record<string, (v: string) => void> | undefined;
    c?.setCameraMode(m);
  }, mode);
}

async function waitPlayerReady(page: Page, timeout = 60_000): Promise<void> {
  await page.waitForSelector('[data-testid="player-screen"][data-ready="true"]', { timeout });
}

/** Open round `roundIndex` of `matchId` from the library; returns ms until the player is ready. */
async function openFromLibrary(page: Page, matchId: string, roundIndex: number) {
  await page.locator(`[data-testid="match-row"][data-match-id="${matchId}"]`).click();
  const btn = page.getByTestId('match-detail').getByTestId('round-button').nth(roundIndex);
  await expect(btn).toBeVisible({ timeout: 10_000 });
  const t0 = Date.now();
  await btn.click();
  // every open goes through the loading screen (a first open compiles shaders on the main thread: on a busy
  // machine the page can stay unresponsive for a while)
  await page.waitForSelector('[data-testid="player-screen"]', { timeout: 60_000 });
  const first = await loading(page);
  await waitPlayerReady(page);
  return { ms: Date.now() - t0, overlayAtOpen: !!first?.active };
}

async function backToLibrary(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('player-screen')).toHaveCount(0, { timeout: 10_000 });
  await waitForFeature(page, 'library');
}

// ── mock ──

test('(a) five opens share one engine: stopped in the library, fresh per open, nothing grows', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({ mock: true });
  const { page } = app;
  const rows: Record<string, unknown>[] = [];
  try {
    await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});
    await waitForFeature(page, 'library');
    // the machine's memory must not decide here: (c) covers the policy
    await host(page, { mode: 'on' });
    expect(await page.locator('[data-testid="engine-canvas"]').count()).toBe(0);
    const plan: [string, number][] = [
      [MATCH_A, 0],
      [MATCH_A, 2],
      [MATCH_B, 1],
      [MATCH_A, 0],
      [MATCH_B, 3],
    ];
    for (let i = 0; i < plan.length; i++) {
      const [match, round] = plan[i];
      const open = await openFromLibrary(page, match, round);
      const ld = await loading(page);
      const st = await host(page);
      const pbState = (await page.evaluate(() => window.__r6test?.call('playback'))) as {
        time: number;
        cameraMode: string;
        followed: number;
        roundIndex: number;
        matchId: string;
      };
      expect(pbState.matchId).toBe(match);
      expect(pbState.roundIndex).toBe(round);
      // fresh playback per open: settings defaults (fpv, the recording player), not the last open's state
      expect(pbState.cameraMode).toBe('fpv');
      expect(pbState.followed).toBe(0);
      expect(await canvasNonBlank(page)).toBe(true);
      expect(await ready(page, 'engine')).toBe(true);
      expect(await ready(page, 'map')).toBe(true);
      const e1 = await engine(page);
      // change state the next open must not inherit
      await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
        c.seek(80);
        c.follow(3);
        c.setCameraMode('follow3p');
      });
      await page.waitForTimeout(300);
      if (i === 0) await shot(page, SLUG, 'a-open1');
      if (i === 4) await shot(page, SLUG, 'a-open5');

      await backToLibrary(page);
      await page.waitForTimeout(400);
      // in the library: canvas out of the page, loop stopped, engine not ready, audio not running
      expect(await page.locator('[data-testid="engine-canvas"]').count()).toBe(0);
      expect(await ready(page, 'engine')).toBe(false);
      const f0 = (await engine(page))?.frames ?? -1;
      await page.waitForTimeout(600);
      const f1 = (await engine(page))?.frames ?? -2;
      expect(f1).toBe(f0);
      const audio = (await page.evaluate(() => window.__r6test?.call('audio'))) as
        | { contextState: string }
        | undefined;
      expect(audio?.contextState).not.toBe('running');
      const kept = await host(page);
      expect(kept).toMatchObject({ kept: true, attached: false, serial: 1, engines: 1 });
      const heap = await gcHeapMb(page);
      const dom = await domListeners(page);
      const hooks = await page.evaluate(() => Object.keys(window.__r6test?.hooks ?? {}).sort());
      rows.push({
        cycle: i + 1,
        match,
        round,
        openMs: open.ms,
        overlayAtOpen: open.overlayAtOpen,
        loadMs: ld?.elapsedMs,
        mapNote: ld?.stages.find((s) => s.id === 'map')?.note,
        buildNote: ld?.stages.find((s) => s.id === 'build')?.note,
        gates: ld?.stages.filter((s) => s.gate).map((s) => `${s.id}:${s.state}`),
        host: { serial: st.serial, opens: st.opens, reuses: st.reuses },
        programs: e1?.programs,
        textures: e1?.textures,
        geometries: e1?.geometries,
        listeners: e1?.listeners,
        heapMb: heap,
        dom,
        hooks: hooks.length,
        hookNames: hooks,
      });
      // the open showed the overlay and gated on it (all gate stages finished)
      expect(open.overlayAtOpen).toBe(true);
      expect(ld?.ready).toBe(true);
      for (const s of ld?.stages.filter((x) => x.gate) ?? []) expect(['done', 'skipped']).toContain(s.state);
      if (i > 0) expect(st.reuses).toBe(i);
    }
    fs.writeFileSync(path.join(OUT, 'mock-cycles.json'), JSON.stringify(rows, null, 2));
    const r = rows as {
      mapNote?: string;
      listeners: Record<string, number>;
      dom: Record<string, number> | null;
      hooks: number;
      heapMb: number | null;
      textures: number;
      geometries: number;
      programs: number;
    }[];
    // same world (all mock matches share it): the kept map is reused
    for (const row of r.slice(1)) expect(row.mapNote).toBe('Already loaded');
    // nothing accumulates per open
    for (const row of r.slice(2)) {
      expect(row.listeners).toEqual(r[1].listeners);
      expect(row.hooks).toBe(r[1].hooks);
      if (row.dom && r[1].dom) expect(row.dom).toEqual(r[1].dom);
    }
    const last = r[r.length - 1];
    expect(last.textures).toBeLessThanOrEqual(r[1].textures + 8);
    expect(last.geometries).toBeLessThanOrEqual(r[1].geometries + 16);
    // the program cache is kept on purpose (idle programs past 160 are released, EngineProgramKeep.ts); other
    // rounds and views add their operator / view combinations once
    expect(last.programs).toBeLessThanOrEqual(r[1].programs + 24);
    if (last.heapMb !== null && r[1].heapMb !== null)
      expect(last.heapMb).toBeLessThan(r[1].heapMb * 1.15 + 6);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('(b) test scene, test camera and overhead overlay belong to one open', async () => {
  test.setTimeout(180_000);
  const app = await launchApp({ mock: true });
  const { page } = app;
  try {
    await waitForFeature(page, 'library');
    await host(page, { mode: 'on' });
    await openFromLibrary(page, MATCH_A, 0);
    const own = (await hook<{ baseUrl?: string } | null>(page, 'engine.map'))?.baseUrl;
    expect(own).toBeTruthy();
    // a test scene and a test camera in this open
    const stress = await hook<unknown>(page, 'engine.loadStress', {
      instances: 400,
      meshes: 40,
      materials: 12,
      textureSize: 64,
    });
    expect(stress).not.toBeNull();
    expect((await hook<{ baseUrl?: string } | null>(page, 'engine.map'))?.baseUrl).toBe('mem://stress/');
    await hook(page, 'engine.setCamera', { eye: [0, 0, 300], target: [0, 0, 0] });
    // the overhead's floor list in this viewport
    await setView(page, 'overhead');
    await expect(page.locator('[data-testid="player-screen"] [data-testid="tactical-overlay"]')).toBeVisible({
      timeout: 10_000,
    });
    await backToLibrary(page);
    expect(await page.locator('[data-testid="tactical-overlay"]').count()).toBe(0);

    // the next open: its own map, the camera follows the view again
    await openFromLibrary(page, MATCH_A, 1);
    const m2 = await hook<{ baseUrl?: string } | null>(page, 'engine.map');
    expect(m2?.baseUrl).toBe(own);
    const ld = await loading(page);
    // the test scene was dropped on leave: this open loaded the round's map again
    expect(ld?.stages.find((s) => s.id === 'map')?.state).toBe('done');
    const camA = (await engine(page))?.camera.position;
    expect(camA?.[1]).not.toBeCloseTo(300, 0); // three frame: replay z → three y
    // overhead again in the new viewport, with the settings default view being overhead too
    await setView(page, 'overhead');
    await expect(page.locator('[data-testid="player-screen"] [data-testid="tactical-overlay"]')).toBeVisible({
      timeout: 10_000,
    });
    expect(await page.locator('[data-testid="tactical-overlay"]').count()).toBe(1);
    await backToLibrary(page);
    // leave in overhead, open with overhead as the default view: the controller re-activates in the new
    // viewport even though the mode did not change
    await page.evaluate(() =>
      window.r6!.invoke('settings:update', { playback: { defaultView: 'overhead' } }),
    );
    await page.waitForTimeout(300);
    await openFromLibrary(page, MATCH_A, 2);
    expect(((await engine(page)) ?? { cameraMode: '' }).cameraMode).toBe('overhead');
    await expect(page.locator('[data-testid="player-screen"] [data-testid="tactical-overlay"]')).toBeVisible({
      timeout: 10_000,
    });
    expect(await page.locator('[data-testid="tactical-overlay"]').count()).toBe(1);
    await shot(page, SLUG, 'b-overhead-reopen');
    expect((await host(page)).engines).toBe(1);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('(c) the keep policy gives the memory back; the next open builds a working engine', async () => {
  test.setTimeout(180_000);
  const app = await launchApp({ mock: true });
  const { page } = app;
  const GIB = 1024 ** 3;
  try {
    await waitForFeature(page, 'library');
    // auto on a simulated 8 GB machine: released on leave
    await host(page, { mode: 'auto', simulate: { totalBytes: 7.8 * GIB, freeBytes: 3 * GIB } });
    await openFromLibrary(page, MATCH_A, 0);
    await backToLibrary(page);
    await expect.poll(async () => (await host(page)).kept, { timeout: 5_000 }).toBe(false);
    let st = await host(page);
    expect(st).toMatchObject({ releases: 1, lastRelease: 'low-ram', engines: 1 });
    expect(await page.evaluate(() => window.__r6test?.call('engine'))).toBeUndefined();

    // auto with plenty of memory: kept
    await host(page, { simulate: { totalBytes: 32 * GIB, freeBytes: 20 * GIB } });
    await openFromLibrary(page, MATCH_A, 1);
    expect(await canvasNonBlank(page)).toBe(true);
    expect(await ready(page, 'map')).toBe(true);
    st = await host(page);
    expect(st).toMatchObject({ engines: 2, serial: 2, reuses: 0 });
    await backToLibrary(page);
    await page.waitForTimeout(300);
    st = await host(page);
    expect(st).toMatchObject({ kept: true, lastDecision: { keep: true, reason: 'ok' } });

    // memory runs low while the library is shown: the re-check releases it
    await host(page, { simulate: { totalBytes: 32 * GIB, freeBytes: 0.5 * GIB }, check: true });
    st = await host(page);
    expect(st).toMatchObject({ kept: false, releases: 2, lastRelease: 'low-free' });

    // setting off: disposed on leave at once (the previous behaviour)
    await host(page, { mode: null, simulate: null });
    await page.evaluate(() => window.r6!.invoke('settings:update', { render: { keepLoaded: 'off' } }));
    await page.waitForTimeout(300);
    await openFromLibrary(page, MATCH_B, 0);
    expect(await canvasNonBlank(page)).toBe(true);
    await backToLibrary(page);
    st = await host(page);
    expect(st).toMatchObject({ kept: false, releases: 3, lastRelease: 'setting-off', engines: 3 });
    await openFromLibrary(page, MATCH_B, 1);
    expect(await canvasNonBlank(page)).toBe(true);
    expect((await host(page)).engines).toBe(4);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('(d) a context lost on screen is rebuilt on a new canvas', async () => {
  test.setTimeout(180_000);
  const app = await launchApp({ mock: true });
  const { page } = app;
  try {
    await waitForFeature(page, 'library');
    await host(page, { mode: 'on' });
    await openFromLibrary(page, MATCH_A, 0);
    await page.evaluate(() => {
      const c = document.querySelector<HTMLCanvasElement>('[data-testid="engine-canvas"]');
      const gl = c?.getContext('webgl2');
      const ext = gl?.getExtension('WEBGL_lose_context');
      (window as unknown as { __r6lose?: WEBGL_lose_context | null }).__r6lose = ext;
      ext?.loseContext();
    });
    await page.waitForTimeout(500);
    await page.evaluate(() =>
      (window as unknown as { __r6lose?: WEBGL_lose_context }).__r6lose?.restoreContext(),
    );
    await expect.poll(async () => (await host(page)).rebuilds, { timeout: 30_000 }).toBe(1);
    await waitForFeature(page, 'map', 30_000);
    await waitForFeature(page, 'engine', 30_000);
    const a = (await engine(page))?.frames ?? 0;
    await page.waitForTimeout(500);
    const b = (await engine(page))?.frames ?? 0;
    expect(b).toBeGreaterThan(a);
    expect(await page.locator('[data-testid="engine-canvas"]').count()).toBe(1);
    expect(await canvasNonBlank(page)).toBe(true);
    expect((await engine(page))?.mapLoaded).toBe(true);
    await shot(page, SLUG, 'd-after-rebuild');
    // and the rebuilt engine is kept across the next open as usual
    await backToLibrary(page);
    await openFromLibrary(page, MATCH_A, 1);
    expect(await host(page)).toMatchObject({ engines: 2, rebuilds: 1, reuses: 1 });
    expect(await canvasNonBlank(page)).toBe(true);
    // the lost context's console noise is WebGL warnings, not errors
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

/** Mean absolute difference per channel (0–255) and the share of pixels off by more than 8 levels. */
function diffPng(a: string, b: string): { meanAbs: number; off8: number } {
  const pa = PNG.sync.read(fs.readFileSync(a));
  const pb = PNG.sync.read(fs.readFileSync(b));
  if (pa.width !== pb.width || pa.height !== pb.height) return { meanAbs: 255, off8: 1 };
  let sum = 0;
  let off8 = 0;
  const n = pa.width * pa.height;
  for (let i = 0; i < n * 4; i += 4) {
    let px = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(pa.data[i + c] - pb.data[i + c]);
      sum += d;
      if (d > px) px = d;
    }
    if (px > 8) off8++;
  }
  return { meanAbs: Math.round((sum / (n * 3)) * 1000) / 1000, off8: Math.round((off8 / n) * 1e4) / 1e4 };
}

async function canvasShot(page: Page, file: string): Promise<void> {
  const style = await page.addStyleTag({
    content:
      'body *:not([data-testid="engine-canvas"]):not(:has([data-testid="engine-canvas"])) { visibility: hidden !important; }',
  });
  await page.waitForTimeout(300);
  await page.locator('[data-testid="engine-canvas"]').screenshot({ path: file });
  await style.evaluate((n) => (n as HTMLElement).remove());
}

test('(e) a kept engine draws the same frames as a new one', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({ mock: true });
  const { page } = app;
  const out: Record<string, unknown> = {};
  try {
    await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});
    await waitForFeature(page, 'library');
    await host(page, { mode: 'on' });
    await page.evaluate(() => window.r6!.invoke('settings:update', { playback: { autoplay: false } }));
    // warm the kept engine with another round and views first
    await openFromLibrary(page, MATCH_B, 1);
    await setView(page, 'overhead');
    await page.waitForTimeout(500);
    await backToLibrary(page);
    const views = ['fpv', 'overhead', 'follow3p'];
    const files: Record<string, string> = {};
    for (const kind of ['kept', 'fresh', 'kept2']) {
      if (kind === 'fresh') expect((await host(page, { release: true })).kept).toBe(false);
      await openFromLibrary(page, MATCH_A, 2);
      for (const v of views) {
        await page.evaluate((view) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(60);
          c.follow(1);
          c.setCameraMode(view);
        }, v);
        // exposure adaptation and the minimap tiles settle; programs compiled for the first time on a busy
        // machine (the viewmodel's) are held back by the program gate until they link
        await page.waitForTimeout(3000);
        await expect
          .poll(async () => (await engine(page))?.programGate?.pending ?? 0, { timeout: 30_000 })
          .toBe(0);
        await page.waitForTimeout(300);
        const f = path.join(OUT, `e-${kind}-${v}.png`);
        await canvasShot(page, f);
        files[`${kind}-${v}`] = f;
      }
      await backToLibrary(page);
    }
    for (const v of views) {
      // a repeat of the kept engine is the noise floor; the new engine must be as close
      const noise = diffPng(files[`kept-${v}`], files[`kept2-${v}`]);
      const d = diffPng(files[`kept-${v}`], files[`fresh-${v}`]);
      out[v] = { noise, keptVsFresh: d };
      expect(d.meanAbs).toBeLessThan(Math.max(1.5, noise.meanAbs * 2 + 0.5));
    }
    fs.writeFileSync(path.join(OUT, 'mock-parity.json'), JSON.stringify(out, null, 2));
    expect((await host(page)).engines).toBe(2);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('(f) re-open time with the engine kept and disposed', async () => {
  test.setTimeout(600_000);
  const app = await launchApp({ mock: true });
  const { page } = app;
  const runs: { mode: string; label: string; ms: number; loadMs?: number; map?: string }[] = [];
  try {
    await waitForFeature(page, 'library');
    // A B B A: machine load drifts over a run
    for (const mode of ['off', 'on', 'on', 'off']) {
      await host(page, { mode });
      const plan: [string, string, number][] = [
        ['first', MATCH_A, 0],
        ['same round', MATCH_A, 0],
        ['other match', MATCH_B, 1],
      ];
      for (const [label, match, round] of plan) {
        const r = await openFromLibrary(page, match, round);
        const ld = await loading(page);
        runs.push({
          mode,
          label,
          ms: r.ms,
          loadMs: ld?.elapsedMs,
          map: ld?.stages.find((s) => s.id === 'map')?.note,
        });
        await backToLibrary(page);
      }
    }
    fs.writeFileSync(path.join(OUT, 'mock-reopen.json'), JSON.stringify(runs, null, 2));
    const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const reopen = (mode: string) =>
      median(runs.filter((r) => r.mode === mode && r.label !== 'first').map((r) => r.ms));
    console.log(`[99] mock re-open median: kept ${reopen('on')} ms, disposed ${reopen('off')} ms`);
    expect(reopen('on')).toBeLessThan(reopen('off'));
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('(g) disposed on leave: no engine of an earlier open stays reachable', async () => {
  test.setTimeout(240_000);
  const app = await launchApp({ mock: true });
  const { page } = app;
  const rows: Record<string, unknown>[] = [];
  try {
    await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});
    await waitForFeature(page, 'library');
    // unit 146: the setting Off (dispose on leave); every open builds a new engine
    await host(page, { mode: 'off' });
    const plan: [string, number][] = [
      [MATCH_A, 0],
      [MATCH_B, 1],
      [MATCH_A, 2],
      [MATCH_B, 3],
      [MATCH_A, 0],
    ];
    for (let i = 0; i < plan.length; i++) {
      const [match, round] = plan[i];
      await openFromLibrary(page, match, round);
      expect(await canvasNonBlank(page)).toBe(true);
      const e = await engine(page);
      await backToLibrary(page);
      await page.waitForTimeout(500);
      const heapMb = await gcHeapMb(page);
      const st = await host(page);
      rows.push({ cycle: i + 1, match, round, heapMb, disposedAlive: st.disposedAlive, engines: st.engines });
      if (process.env.R6_99_SNAPSHOT === '1')
        await heapSnapshot(page, path.join(OUT, `g-lib-${i + 1}.heapsnapshot`));
      expect(st).toMatchObject({ kept: false, engines: i + 1, lastRelease: 'setting-off' });
      expect(e?.textures).toBeGreaterThan(0);
    }
    fs.writeFileSync(path.join(OUT, 'mock-disposed.json'), JSON.stringify(rows, null, 2));
    console.log('[99] (g)', JSON.stringify(rows));
    const r = rows as { heapMb: number | null; disposedAlive: number }[];
    // nothing of a disposed engine (its scene, renderer, canvas) is reachable once collected
    for (const row of r) expect(row.disposedAlive).toBe(0);
    const last = r[r.length - 1];
    if (last.heapMb !== null && r[1].heapMb !== null)
      expect(last.heapMb).toBeLessThan(r[1].heapMb * 1.15 + 6);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

// ── real data ──

const REAL_ROUND = process.env.R6_99_ROUND ?? process.env.R6_SHOTS_ROUND ?? '';
const SAME_MAP = process.env.R6_99_SAME_MAP ?? '';
const OTHER_MAP = process.env.R6_99_OTHER_MAP ?? '';
/** Unit 146: a round of another game build (season), opened after the other map. */
const OTHER_BUILD = process.env.R6_99_OTHER_BUILD ?? '';
const CACHE = process.env.R6_99_CACHE ?? process.env.R6_SHOTS_CACHE ?? '';
const VARIANTS = (process.env.R6_99_VARIANTS ?? 'off,on').split(',').filter(Boolean);

/** What a second `R6ReplayViewer.exe <file>` delivers to the running instance (spec 31). */
async function openFile(app: ElectronApplication, file: string): Promise<void> {
  await app.evaluate(({ app }, f) => {
    const argv = [process.execPath, ...(process.defaultApp ? ['.'] : []), f];
    app.emit('second-instance', {}, argv, process.cwd(), { argv, cwd: process.cwd() });
  }, file);
}

/** Working sets (MB) of the app's processes by type (the GPU process holds the WebGL textures and buffers). */
async function appMemMb(app: ElectronApplication): Promise<Record<string, number>> {
  const metrics = await app.evaluate(({ app }) =>
    app.getAppMetrics().map((m) => ({ type: m.type, kb: m.memory.workingSetSize })),
  );
  const out: Record<string, number> = { total: 0 };
  for (const m of metrics) {
    const mb = m.kb / 1024;
    out[m.type] = Math.round(((out[m.type] ?? 0) + mb) * 10) / 10;
    out.total = Math.round((out.total + mb) * 10) / 10;
  }
  return out;
}

test('real: re-open times with the engine kept and disposed', async () => {
  test.skip(!REAL || !REAL_ROUND || !fs.existsSync(REAL_ROUND), 'R6_REAL=1 and R6_99_ROUND / R6_SHOTS_ROUND');
  test.setTimeout(3_600_000);
  const results: Record<string, unknown>[] = [];
  const errors: string[] = [];
  for (const variant of VARIANTS) {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-99-'));
    const settings: Record<string, unknown> = {
      ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
      playback: { autoplay: false },
      render: { keepLoaded: variant === 'on' ? 'on' : 'off' },
      assets: { textureTier: 2, autoExtract: true, ...(CACHE ? { cacheDir: CACHE } : {}) },
    };
    fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
    const app = await launchApp({
      mock: false,
      env: { R6_OPEN_REPLAY: REAL_ROUND, R6_USER_DATA_DIR: ud },
      timeoutMs: 180_000,
    });
    const { page } = app;
    const opens: Record<string, unknown>[] = [];
    try {
      await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
      const plan: [string, string][] = [
        ['first', REAL_ROUND],
        ['same round', REAL_ROUND],
        ...(SAME_MAP && fs.existsSync(SAME_MAP) ? ([['same map', SAME_MAP]] as [string, string][]) : []),
        ...(OTHER_MAP && fs.existsSync(OTHER_MAP) ? ([['other map', OTHER_MAP]] as [string, string][]) : []),
        ...(OTHER_BUILD && fs.existsSync(OTHER_BUILD)
          ? ([['other build', OTHER_BUILD]] as [string, string][])
          : []),
        ['first again', REAL_ROUND],
      ];
      for (let i = 0; i < plan.length; i++) {
        const [label, file] = plan[i];
        let t0 = Date.now();
        if (i > 0) {
          await backToLibrary(page);
          await page.waitForTimeout(1500);
          const heap = await gcHeapMb(page);
          opens.push({
            label: `library after ${plan[i - 1][0]}`,
            heapMb: heap,
            memMb: await appMemMb(app.app),
            host: await host(page),
          });
          if (process.env.R6_99_SNAPSHOT === '1')
            await heapSnapshot(page, path.join(OUT, `real-${variant}-lib-${i}.heapsnapshot`));
          t0 = Date.now();
          await openFile(app.app, file);
        }
        await waitPlayerReady(page, 900_000);
        const ms = Date.now() - t0;
        const ld = await loading(page);
        const e = await engine(page);
        const shotFile = path.join(OUT, `real-${variant}-${i + 1}.png`);
        await canvasShot(page, shotFile);
        opens.push({
          label,
          wallMs: ms,
          loadMs: ld?.elapsedMs,
          stages: ld?.stages.map((s) => ({ id: s.id, state: s.state, note: s.note })),
          programs: e?.programs,
          textures: e?.textures,
          geometries: e?.geometries,
          heapMb: await gcHeapMb(page),
          memMb: await appMemMb(app.app),
          host: await host(page),
          optics: await page.evaluate(() => {
            const o = window.__r6test?.call('optics') as
              | { state: string; composed: number; held?: number; freed?: unknown }
              | undefined;
            return o ? { state: o.state, composed: o.composed, held: o.held, freed: o.freed } : undefined;
          }),
          shot: shotFile,
        });
        console.log(`[99] ${variant} ${label}: ${ms} ms (session ${ld?.elapsedMs} ms)`);
      }
    } finally {
      // unit 146: the measurements are written before any console error fails the test
      errors.push(...app.consoleErrors.map((m) => `${variant}: ${m}`));
      await app.close();
      results.push({ variant, opens });
      fs.writeFileSync(path.join(OUT, 'real-reopen.json'), JSON.stringify(results, null, 2));
    }
  }
  expect(errors, `console errors:\n${errors.join('\n')}`).toEqual([]);
});
