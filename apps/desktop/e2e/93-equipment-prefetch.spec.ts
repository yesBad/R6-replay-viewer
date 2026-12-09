/**
 * Unit 93 — the round's equipment is prefetched and compiled while the loading screen is up
 * (docs/units/93-equipment-prefetch.md).
 *
 *  1. Mock round: the loading screen has an Equipment stage that is done before the reveal; the prefetch
 *     (`characters.equipment`) is complete with every planned warm-up group compiled and nothing pending
 *     for the scene gate; a round switch with `engine.experiment({ equipmentWarm: false })` still loads
 *     (no warm-up planned). No console errors.
 *  2. R6_REAL=1 + R6_SHOTS_ROUND=<.rec>: the real app on a real round, played after the reveal until the
 *     playback clock has advanced R6_93_PLAY_S (60) round seconds (a slow machine's long frames advance it less
 *     than the wall clock; at most R6_93_PLAY_WALL_MS, 15 min). Records the programs built in play
 *     (`engine.compileLog` since the reveal) and which of them
 *     are equipment materials (names of the materials the warm-up compiled), the devices drawn as proxies
 *     although their model is loaded, and the load time. R6_93_EXP='{"equipmentWarm":false}' applies an
 *     experiment before the map loads (A/B; R6_93_NAMES_FROM=<tag of a warm run> classifies the programs by
 *     that run's material names). R6_SHOTS_CACHE: the asset cache dir. Output:
 *     %TEMP%\r6-e2e\93\<R6_93_TAG|run>.json (never committed: real rounds hold account names).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { expectNoConsoleErrors, launchApp } from './helpers';

interface StageState {
  id: string;
  state: string;
  note?: string;
  detail?: string;
  elapsedMs?: number;
}
interface LoadingHook {
  key: string | null;
  active: boolean;
  ready: boolean;
  elapsedMs: number;
  startedAt: number;
  readyAt?: number;
  stages: StageState[];
}
interface EquipmentStats {
  total: number;
  done: number;
  missing: number;
  warmTotal: number;
  warmDone: number;
  complete: boolean;
  detail?: string;
  timedOut?: number;
  enabled: boolean;
  gadgets: Record<string, string>;
  held: Record<string, string>;
  heldDerived: boolean;
  attachments: { done: number; total: number; missing: number };
  muzzles?: string;
  libraries: { fx: boolean; decals: boolean; required: boolean };
  warm: {
    queued: number;
    inflight: number;
    compiled: number;
    failed: number;
    keys: string[];
    timing?: { startMs: number; spanMs: number; maxMs: number; meanMs: number };
  };
  materials: string[];
  pending: number;
  ms?: number;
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

const loading = (page: Page) => hook<LoadingHook>(page, 'loading');
const programKeys = (page: Page) =>
  hook<{ name: string; cacheKey: string }[]>(page, 'engine.programs', { max: 0 }).then((l) =>
    l.map((p) => ({ name: p.name, cacheKey: p.cacheKey })),
  );

/** The existing key closest to `key` (fewest differing comma fields) and the fields that differ. */
function nearestKey(key: string, keys: string[]): { distance: number; diff: string[] } {
  const a = key.split(',');
  let best = { distance: Number.POSITIVE_INFINITY, diff: [] as string[] };
  for (const k of keys) {
    const b = k.split(',');
    if (b.length !== a.length) {
      if (keys.length === 1)
        best = {
          distance: -1,
          diff: [`fields ${a.length} | ${b.length}`, b.slice(-2).join(',').slice(0, 120)],
        };
      continue;
    }
    const diff: string[] = [];
    for (let i = 0; i < a.length && diff.length < 6; i++)
      if (a[i] !== b[i]) diff.push(`#${i}: ${a[i].slice(0, 60)} | ${b[i].slice(0, 60)}`);
    const distance = a.filter((x, i) => x !== b[i]).length;
    if (distance < best.distance) best = { distance, diff };
  }
  return best;
}
const equipment = (page: Page) => hook<EquipmentStats>(page, 'characters.equipment');

/** Wait until the loading screen of the round whose key ends with `suffix` is gone. */
async function waitRevealed(page: Page, suffix: string, timeout: number): Promise<LoadingHook> {
  await page.waitForFunction(
    (sfx) => {
      const s = window.__r6test?.call('loading') as {
        key?: string | null;
        ready?: boolean;
        active?: boolean;
      };
      return !!s?.key?.endsWith(sfx) && !!s.ready && !s.active;
    },
    suffix,
    { timeout, polling: 100 },
  );
  return loading(page);
}

test('mock round: the Equipment stage finishes before the reveal, warm-up compiled', async () => {
  const app = await launchApp({ mock: true, screen: 'player', round: 'mock:1' });
  const { page } = app;
  try {
    const first = await waitRevealed(page, '', 90_000);
    const st = first.stages.find((s) => s.id === 'equipment');
    expect(st?.state).toBe('done');
    expect(st?.note).toBeTruthy();
    const eq = await equipment(page);
    expect(eq).toMatchObject({ complete: true, enabled: true, pending: 0, heldDerived: true });
    expect(eq.timedOut ?? 0).toBe(0);
    expect(eq.warm.keys).toContain('accent');
    expect(eq.warm.failed).toBe(0);
    expect(eq.warm.queued + eq.warm.inflight).toBe(0);
    expect(eq.warm.compiled).toBe(eq.warm.keys.length);
    expect(eq.warmDone).toBe(eq.warmTotal);
    console.log(
      '[93] mock',
      JSON.stringify({
        readyMs: first.elapsedMs,
        stages: first.stages.map((s) => `${s.id} ${s.state} ${s.elapsedMs ?? '-'}`),
        ...eq,
        materials: eq.materials.length,
      }),
    );

    // the switch: a round switch with the warm-up off still loads its equipment, plans no warm-up
    await hook(page, 'engine.experiment', { equipmentWarm: false });
    await page.keyboard.press('KeyU');
    await expect(page.getByTestId('round-menu')).toBeVisible();
    await page.locator('[data-testid="round-option"][data-round-index="1"]').click();
    const sw = await waitRevealed(page, '#1', 60_000);
    expect(sw.stages.find((s) => s.id === 'equipment')?.state).toBe('done');
    const off = await equipment(page);
    expect(off).toMatchObject({ complete: true, enabled: false, pending: 0, warmTotal: 0 });
    expect(off.warm.keys).toEqual([]);
    await hook(page, 'engine.experiment', { reset: true });
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
/** Round seconds of play after the reveal, and the wall-clock limit for them. */
const PLAY_S = Number(process.env.R6_93_PLAY_S ?? 60);
const PLAY_WALL_MS = Number(process.env.R6_93_PLAY_WALL_MS ?? 900_000);
/** How long the real round may take to reveal (R6_93_WAIT_MS; relaxed caps on a loaded machine need more). */
const WAIT_MS = Number(process.env.R6_93_WAIT_MS ?? 900_000);

interface DevStats {
  devices: number;
  models: number;
  proxies: number;
  barricades: number;
  list: { uid?: string; model: boolean; visible: boolean; kind: string }[];
  barricadeList: { uid?: string; model: boolean; visible: boolean }[];
}

/** Proxies drawn for devices whose model the prefetch has loaded (should be none). */
function proxiesWithModel(d: DevStats, eq: EquipmentStats): number {
  const all = [...d.list, ...d.barricadeList];
  return all.filter((x) => x.visible && !x.model && x.uid && eq.gadgets[x.uid] === 'ready').length;
}

test('real round: no equipment programs built in play', async () => {
  test.setTimeout(WAIT_MS + PLAY_WALL_MS + 600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-93-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  const out: Record<string, unknown> = { round: path.basename(ROUND) };
  try {
    if (process.env.R6_93_EXP) {
      await page.waitForFunction(() => !!window.__r6test?.hooks['engine.experiment'], undefined, {
        timeout: 120_000,
        polling: 20,
      });
      out.experiment = await hook(page, 'engine.experiment', JSON.parse(process.env.R6_93_EXP));
    }
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    // a loaded machine with relaxed caps can take long: log where the loading screen is every 30 s
    const t0 = Date.now();
    const tick = setInterval(() => {
      void Promise.all([loading(page), equipment(page)])
        .then(([s, e]) => {
          const w = e.warm;
          console.log(
            '[93] waiting',
            JSON.stringify({
              s: Math.round((Date.now() - t0) / 1000),
              stages: s.stages.map((x) => `${x.id} ${x.state}`).join(', '),
              items: `${e.done}/${e.total}`,
              warm: `${w.compiled}/${w.keys.length} q${w.queued} f${w.inflight}`,
              timing: w.timing,
              detail: e.detail,
            }),
          );
        })
        .catch(() => {});
    }, 30_000);
    const l = await waitRevealed(page, '', WAIT_MS).finally(() => clearInterval(tick));
    const readyAt = l.readyAt ?? 0;
    out.readyMs = l.elapsedMs;
    out.stages = Object.fromEntries(
      l.stages.map((s) => [s.id, `${s.state} ${s.elapsedMs ?? '-'}${s.note ? ` (${s.note})` : ''}`]),
    );
    // R6_93_KEYS=1: program cache keys at the reveal, to tell what differs in an equipment program built in play
    const keysAtReveal = process.env.R6_93_KEYS ? await programKeys(page) : null;
    const eq0 = await equipment(page);
    const dev0 = await hook<DevStats>(page, 'devices').catch(() => null);
    out.atReveal = {
      equipment: { ...eq0, materials: eq0.materials.length, gadgets: undefined, held: undefined },
      gadgets: Object.values(eq0.gadgets).reduce<Record<string, number>>(
        (a, s) => ({ ...a, [s]: (a[s] ?? 0) + 1 }),
        {},
      ),
      held: Object.values(eq0.held).reduce<Record<string, number>>(
        (a, s) => ({ ...a, [s]: (a[s] ?? 0) + 1 }),
        {},
      ),
      devices: dev0 && { devices: dev0.devices, models: dev0.models, proxies: dev0.proxies },
      proxiesWithModel: dev0 ? proxiesWithModel(dev0, eq0) : undefined,
    };
    console.log('[93] reveal', JSON.stringify({ readyMs: out.readyMs, stages: out.stages }));
    console.log('[93] equipment at reveal', JSON.stringify(out.atReveal));
    // play until the round clock has advanced PLAY_S; sample (renderer clock, round time) to place each build
    const clock = () =>
      page.evaluate(() => ({
        now: performance.now(),
        t: (window.__r6test?.call('playback') as { time?: number } | undefined)?.time ?? 0,
      }));
    const samples = [await clock()];
    const playStart = Date.now();
    while (samples[samples.length - 1].t - samples[0].t < PLAY_S && Date.now() - playStart < PLAY_WALL_MS) {
      await page.waitForTimeout(1000);
      samples.push(await clock());
    }
    const last = samples[samples.length - 1];
    /** Round time (s) at a renderer clock time: the last sample at or before it. */
    const roundAt = (at: number) => {
      let t = samples[0].t;
      for (const s of samples) if (s.now <= at) t = s.t;
      return Math.round(t * 10) / 10;
    };
    out.roundTime = { reveal: samples[0].t, end: last.t, wallS: Math.round((Date.now() - playStart) / 1000) };
    const eq = await equipment(page);
    // with the warm-up off (A/B) nothing was compiled: take the names from the warm run's report
    const from = process.env.R6_93_NAMES_FROM;
    const names = new Set(
      eq.materials.length || !from
        ? eq.materials
        : (
            JSON.parse(fs.readFileSync(path.join(scratchDir('93'), `${from}.json`), 'utf8')) as {
              materials: string[];
            }
          ).materials,
    );
    out.materials = [...names];
    const log = await hook<{
      entries: { at: number; ms: number; programs: string[] }[];
      firstUses: { at: number; ms: number; program: string }[];
    }>(page, 'engine.compileLog', { since: readyAt });
    const base = (p: string) => p.replace(/\[[^\]]*\]$/, '');
    // t: ms after the reveal; rt: round time (s)
    const built = log.entries.flatMap((e) =>
      e.programs.map((p) => ({ t: Math.round(e.at - readyAt), rt: roundAt(e.at), ms: Math.round(e.ms), p })),
    );
    const inPlay = built.filter((b) => b.t <= last.now - readyAt);
    const equipmentBuilt = inPlay.filter((b) => names.has(base(b.p)));
    // built inside a frame (a hitch) vs between frames (compileAsync: the program gate's background compile of
    // the overhead view's clipped variants, 15 s after the map, as for the map's own programs)
    const inFrame = equipmentBuilt.filter((b) => b.ms >= 0);
    const dev1 = await hook<DevStats>(page, 'devices').catch(() => null);
    out.play = {
      programs: inPlay.length,
      slowFrames: inPlay.filter((b) => b.ms > 50).length,
      equipmentPrograms: equipmentBuilt,
      equipmentInFrame: inFrame.length,
      otherPrograms: inPlay.filter((b) => !names.has(base(b.p))).map((b) => `${b.p}@${b.rt}s`),
      firstUses: log.firstUses.map((f) => `${f.program} ${Math.round(f.ms)}ms@${Math.round(f.at - readyAt)}`),
      warm: eq.warm,
      proxiesWithModel: dev1 ? proxiesWithModel(dev1, eq) : undefined,
    };
    console.log(
      '[93] play',
      JSON.stringify({
        roundTime: out.roundTime,
        programs: inPlay.length,
        equipment: equipmentBuilt.length,
        equipmentInFrame: inFrame.length,
        equipmentPrograms: equipmentBuilt.map((b) => `${b.p}@${b.rt}s ${b.ms}ms`),
        warm: eq.warm.compiled,
        proxiesWithModel: (out.play as { proxiesWithModel?: number }).proxiesWithModel,
      }),
    );
    if (keysAtReveal) {
      const before = new Set(keysAtReveal.map((p) => p.cacheKey));
      const fresh = (await programKeys(page)).filter((p) => !before.has(p.cacheKey));
      out.keyDiffs = equipmentBuilt.map((b) => {
        const p = fresh.find((f) => f.name === base(b.p));
        if (!p) return { program: b.p, missing: true };
        // the programs this material (by name) had at the reveal: what the warm-up compiled for it
        const same = keysAtReveal
          .filter((k) => k.name === p.name)
          .map((k) => nearestKey(p.cacheKey, [k.cacheKey]));
        return { program: b.p, ...nearestKey(p.cacheKey, [...before]), sameName: same };
      });
      console.log('[93] key diffs', JSON.stringify(out.keyDiffs));
      out.users = await hook(page, 'characters.equipmentUsers', [
        ...new Set(equipmentBuilt.map((b) => base(b.p).replace(/\+holes$/, ''))),
      ]);
      console.log('[93] users', JSON.stringify(out.users));
    }
  } finally {
    const file = path.join(scratchDir('93'), `${process.env.R6_93_TAG ?? 'run'}.json`);
    fs.writeFileSync(file, JSON.stringify(out, null, 1));
    console.log('[93] wrote', file);
    await app.close();
    try {
      fs.rmSync(ud, { recursive: true, force: true });
    } catch {
      /* files still locked by the closing app (Windows): left in %TEMP% */
    }
  }
});
