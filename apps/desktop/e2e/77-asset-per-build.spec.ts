/**
 * Unit 77 — asset caches per game build (mock mode). The live install's calls are unchanged (status, map scene
 * URL, the player loads), and a request for another build (`{ buildKey }`) is served from
 * `<cache>/builds/<key>/…` through the real r6asset:// handler. Real forge extraction needs an Oodle DLL and a
 * game install, neither of which this machine has; see docs/units/77-asset-per-build.md.
 */

import { expect, type Page, test } from '@playwright/test';
import { type AssetStatus, characterUrl, MOCK_WORLD_ID, mapSceneUrl } from '@r6/shared';
import {
  canvasNonBlank,
  expectNoConsoleErrors,
  fetchInRenderer,
  launchApp,
  shot,
  waitForFeature,
} from './helpers';

const SLUG = '77-asset-per-build';
const OLD = '10030685';
const HERO = '423855929';

function invoke<T>(page: Page, channel: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([c, a]) =>
      (window.r6 as unknown as { invoke(c: string, ...a: unknown[]): Promise<unknown> }).invoke(c, ...a),
    [channel, args] as const,
  ) as Promise<T>;
}

test('asset service per build (mock): live unchanged, another build under builds/<key>', async () => {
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
    // 1. the live install: status and refs exactly as before phase 5
    const st = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(st.cacheDir).toContain('assets');
    expect(st.sound.state).toBe('done');
    expect(st.builds).toBeUndefined();
    const live = await invoke<{ worldId: string; manifestUrl: string }>(
      page,
      'assets:ensureMapScene',
      MOCK_WORLD_ID,
    );
    expect(live).toEqual({ worldId: MOCK_WORLD_ID, manifestUrl: mapSceneUrl(MOCK_WORLD_ID) });
    const liveLive = await invoke<{ manifestUrl: string }>(page, 'assets:ensureMapScene', MOCK_WORLD_ID, {
      buildKey: 'live',
    });
    expect(liveLive.manifestUrl).toBe(mapSceneUrl(MOCK_WORLD_ID));

    // the mock player loads (engine + map) on the live install
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map');
    await page.waitForTimeout(500);
    expect(await canvasNonBlank(page)).toBe(true);
    await shot(page, SLUG, 'mock-player');

    // 2. another build: its own folder, served by r6asset:// end to end
    const old = await invoke<{ worldId: string; manifestUrl: string }>(
      page,
      'assets:ensureMapScene',
      MOCK_WORLD_ID,
      {
        buildKey: OLD,
      },
    );
    expect(old.manifestUrl).toBe(`r6asset://cache/builds/${OLD}/mapscene/${MOCK_WORLD_ID}/manifest.json`);
    const oldManifest = JSON.parse(new TextDecoder().decode(await fetchInRenderer(page, old.manifestUrl)));
    const liveManifest = JSON.parse(new TextDecoder().decode(await fetchInRenderer(page, live.manifestUrl)));
    expect(oldManifest).toEqual(liveManifest); // the same mock scene, from two folders

    const chars = await invoke<Record<string, { manifestUrl: string } | null>>(
      page,
      'assets:ensureCharacters',
      [HERO],
      { buildKey: OLD },
    );
    expect(chars[HERO]?.manifestUrl).toBe(`r6asset://cache/builds/${OLD}/characters/${HERO}/manifest.json`);
    expect((await fetchInRenderer(page, chars[HERO]?.manifestUrl ?? '')).length).toBeGreaterThan(10);
    const liveChars = await invoke<Record<string, { manifestUrl: string } | null>>(
      page,
      'assets:ensureCharacters',
      [HERO],
    );
    expect(liveChars[HERO]?.manifestUrl).toBe(characterUrl(HERO));

    // 3. status per build, then clearing only that build
    const st2 = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(st2.builds?.[OLD]?.mapScenes[MOCK_WORLD_ID]?.state).toBe('done');
    expect(st2.builds?.[OLD]?.characters[HERO]?.state).toBe('done');
    expect(st2.builds?.[OLD]?.cacheDir).toMatch(/builds[\\/]10030685$/);
    expect(st2.mapScenes[MOCK_WORLD_ID]?.state).toBe('done');
    await invoke(page, 'assets:clearCache', 'all', { buildKey: OLD });
    const st3 = await invoke<AssetStatus>(page, 'assets:getStatus');
    expect(st3.builds?.[OLD]?.mapScenes ?? {}).toEqual({});
    expect(st3.mapScenes[MOCK_WORLD_ID]?.state).toBe('done'); // the live cache is untouched

    // 4. malformed keys are refused, never a path
    expect(await invoke(page, 'assets:ensureMapScene', MOCK_WORLD_ID, { buildKey: '../x' })).toBeNull();
    await shot(page, SLUG, 'after-build-requests');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
