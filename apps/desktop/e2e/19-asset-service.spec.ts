/**
 * Unit 19 — asset service (mock mode): status over IPC, ensureMapScene for the mock round's worldId →
 * the player loads the map, jobs stream `assets:progress` (dedupe, cancel), cache sizes + clearing.
 */

import { expect, type Page, test } from '@playwright/test';
import { type AssetStatus, type ExtractionProgress, MOCK_WORLD_ID, mapSceneUrl } from '@r6/shared';
import {
  canvasNonBlank,
  engineStats,
  expectNoConsoleErrors,
  fetchInRenderer,
  launchApp,
  shot,
  waitForFeature,
} from './helpers';

const SLUG = '19-asset-service';

function invoke<T>(page: Page, channel: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([c, a]) =>
      (window.r6 as unknown as { invoke(c: string, ...a: unknown[]): Promise<unknown> }).invoke(c, ...a),
    [channel, args] as const,
  ) as Promise<T>;
}

async function progressOf(page: Page, jobId: string): Promise<ExtractionProgress[]> {
  return page.evaluate(
    (id) =>
      ((window as unknown as { __p19: ExtractionProgress[] }).__p19 ?? []).filter(
        (p: ExtractionProgress) => p.jobId === id,
      ),
    jobId,
  );
}

test('asset service (mock): status, map scene for the round, job progress, cancel, cache', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    view: 'fpv',
    seek: 60,
    paused: true,
  });
  const { page } = app;
  try {
    // collect progress events from the start
    await page.evaluate(() => {
      const w = window as unknown as { __p19: unknown[]; __s19: unknown[] };
      w.__p19 = [];
      w.__s19 = [];
      window.r6?.on('assets:progress', (p) => w.__p19.push(p));
      window.r6?.on('assets:status', (s) => w.__s19.push(s));
    });

    // 1. status
    const st = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(st.cacheDir).toContain('assets');
    expect(st.sound.state).toBe('done');
    expect(st.oodle.found).toBe(false); // mock mode never touches a DLL
    expect(Array.isArray(st.queue)).toBe(true);

    // 2. ensureMapScene for the mock round's worldId → ref; the player loads the map
    const round = await invoke<{ header: { worldId: string } }>(page, 'library:getRound', { mock: 1 });
    expect(round.header.worldId).toBe(MOCK_WORLD_ID);
    const ref = await invoke<{ worldId: string; manifestUrl: string }>(
      page,
      'assets:ensureMapScene',
      round.header.worldId,
    );
    expect(ref).toEqual({ worldId: MOCK_WORLD_ID, manifestUrl: mapSceneUrl(MOCK_WORLD_ID) });
    const manifest = JSON.parse(new TextDecoder().decode(await fetchInRenderer(page, ref.manifestUrl)));
    expect(manifest.worldId ?? MOCK_WORLD_ID).toBe(MOCK_WORLD_ID);
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    await page.waitForTimeout(500);
    const es = await engineStats(page);
    expect(es?.mapLoaded).toBe(true);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'player-map');

    // bad ids never reach the file system
    expect(await invoke(page, 'assets:ensureMapScene', '../../etc')).toBeNull();

    // 3. a job streams progress to done; an identical request joins it
    const a = await invoke<{ jobId: string }>(page, 'assets:startJob', {
      kind: 'mapScene',
      key: MOCK_WORLD_ID,
    });
    const b = await invoke<{ jobId: string }>(page, 'assets:startJob', {
      kind: 'mapScene',
      key: MOCK_WORLD_ID,
    });
    expect(b.jobId).toBe(a.jobId);
    await expect
      .poll(async () => (await progressOf(page, a.jobId)).at(-1)?.state, { timeout: 15_000 })
      .toBe('done');
    const pa = await progressOf(page, a.jobId);
    expect(pa[0].state).toBe('queued');
    const running = pa.filter((p) => p.state === 'running');
    expect(running.length).toBeGreaterThanOrEqual(3);
    expect(new Set(running.map((p) => p.phase)).size).toBeGreaterThan(1);
    expect(pa.at(-1)).toMatchObject({ kind: 'mapScene', key: MOCK_WORLD_ID, state: 'done' });

    // 4. cancel a running job
    const c = await invoke<{ jobId: string }>(page, 'assets:startJob', {
      kind: 'characters',
      key: '423855929,1',
    });
    await expect
      .poll(async () => (await progressOf(page, c.jobId)).some((p) => p.state === 'running'), {
        timeout: 10_000,
      })
      .toBe(true);
    await invoke(page, 'assets:cancelJob', c.jobId);
    await expect
      .poll(async () => (await progressOf(page, c.jobId)).at(-1)?.state, { timeout: 10_000 })
      .toBe('cancelled');

    // invalid requests are rejected with a message
    const err = await page.evaluate(() =>
      window.r6?.invoke('assets:startJob', { kind: 'mapScene', key: 'x/y' }).then(
        () => 'resolved',
        (e: Error) => e.message,
      ),
    );
    expect(err).toMatch(/worldId/);

    // 5. status reflects the jobs; status events were broadcast; cache size is known
    const st2 = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(st2.mapScenes[MOCK_WORLD_ID]?.state).toBe('done');
    expect(st2.cacheBytes ?? 0).toBeGreaterThan(0);
    expect(st2.cacheByKind?.mapscene ?? 0).toBeGreaterThan(0);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __s19: unknown[] }).__s19.length))
      .toBeGreaterThan(0);

    // 6. characters + sound map through the same IPC
    const chars = await invoke<Record<string, { manifestUrl: string } | null>>(
      page,
      'assets:ensureCharacters',
      ['423855929'],
    );
    expect(chars['423855929']?.manifestUrl).toContain('characters/423855929/manifest.json');
    const sm = await invoke<{ recipes: Record<string, unknown> } | null>(page, 'assets:getSoundMap');
    expect(Object.keys(sm?.recipes ?? {}).length).toBeGreaterThan(0);

    // 7. clearing a cache kind
    await invoke(page, 'assets:clearCache', 'characters');
    const st3 = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(st3.cacheByKind?.characters ?? 0).toBe(0);
    await shot(page, SLUG, 'after-jobs');

    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

/**
 * Opt-in (R6_REAL=1): the real extract worker + Oodle worker inside Electron. The cache index is seeded
 * from the fixture index (R6_FORGE_INDEX, copied — the fixture is never written); nothing touches the
 * game folder. Map building itself depends on unit 12, so a null ref + error state is accepted.
 */
test('asset service (real install): Oodle + index job through the extract worker', async () => {
  test.skip(process.env.R6_REAL !== '1', 'set R6_REAL=1 to run against the installed game');
  const { testEnv, corpus } = await import('@r6/shared/node');
  const env = testEnv();
  test.skip(
    !env.hasGame || !env.hasOodle || !env.hasForgeIndex,
    'needs the game, an Oodle DLL and the fixture index',
  );
  const app = await launchApp({
    mock: false,
    screen: 'settings',
    env: { R6_FORGE_INDEX: env.forgeIndex },
    timeoutMs: 120_000,
  });
  const { page } = app;
  try {
    await page.evaluate(() => {
      const w = window as unknown as { __p19: unknown[] };
      w.__p19 = [];
      window.r6?.on('assets:progress', (p) => w.__p19.push(p));
    });
    const st = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(st.oodle.found).toBe(true);
    expect(st.oodle.ok).toBe(true);
    expect(st.index.entries ?? 0).toBeGreaterThan(1_000_000);
    const cands = await invoke<{ path: string; ok?: boolean; size?: number; version?: number }[]>(
      page,
      'assets:findOodle',
    );
    expect(cands.some((c) => c.ok && (c.size ?? 0) > 0 && c.version)).toBe(true);

    const t0 = Date.now();
    const { jobId } = await invoke<{ jobId: string }>(page, 'assets:startJob', { kind: 'index' });
    await expect
      .poll(async () => (await progressOf(page, jobId)).at(-1)?.state, { timeout: 600_000, intervals: [500] })
      .toBe('done');
    const after = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(after.index.state).toBe('done');
    console.log(
      `[19] real: index job ${((Date.now() - t0) / 1000).toFixed(1)} s, entries=${after.index.entries}, ` +
        `oodle v${after.oodle.version} (${after.oodle.source}), ${cands.length} candidates, cache ` +
        `${((after.cacheBytes ?? 0) / 1e6).toFixed(1)} MB`,
    );

    const worldId = corpus()[0]?.worldId;
    if (worldId) {
      const ref = await invoke<{ manifestUrl: string } | null>(page, 'assets:ensureMapScene', worldId);
      const ms = (await invoke<AssetStatus>(page, 'assets:getStatus')).mapScenes[worldId];
      console.log(
        `[19] real: ensureMapScene(corpus[0]) → ${ref ? 'ref' : 'null'} (${ms?.state} ${ms?.error ?? ''})`,
      );
      if (!ref) expect(ms?.state).toBe('error');
    }
    await shot(page, SLUG, 'real-settings');
  } finally {
    await app.close();
  }
});
