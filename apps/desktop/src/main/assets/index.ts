/**
 * Asset service. OWNER: unit 19 (Oodle wiring, job runner in the extract worker with progress/cancel,
 * on-demand MapScenes per worldId, characters per round, sound index + soundmap, cache size/clearing).
 * SCAFFOLD: status + Oodle discovery; under R6_MOCK the mock MapScene / characters / soundmap are written
 * to the cache dir so the renderer loads them through r6asset:// exactly like real assets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findOodleCandidates } from '@r6/forge';
import {
  type AssetStatus,
  type CharacterRef,
  characterUrl,
  createMockCharacter,
  createMockMapScene,
  createMockSoundMap,
  type MapSceneRef,
  MOCK_WORLD_ID,
  mapSceneUrl,
} from '@r6/shared';
import type { MainContext } from '../context';

function writeMockMapScene(cacheDir: string): void {
  const dir = path.join(cacheDir, 'mapscene', MOCK_WORLD_ID);
  if (fs.existsSync(path.join(dir, 'manifest.json'))) return;
  const { manifest, files } = createMockMapScene();
  for (const [uri, bytes] of Object.entries(files)) {
    const f = path.join(dir, uri);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, bytes);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

export function registerAssets(ctx: MainContext): void {
  const status = (): AssetStatus => {
    const s = ctx.use('settings').get();
    const oodle = ctx.mock
      ? undefined
      : findOodleCandidates({ explicit: s.assets.oodlePath, deep: false })[0];
    return {
      gameDir: s.core.gameDir,
      oodle: { path: oodle?.path, found: !!oodle, source: oodle?.source },
      index: { state: 'idle' },
      ui: { state: 'idle' },
      sound: { state: ctx.mock ? 'done' : 'idle' },
      mapScenes: {},
      characters: {},
      cacheDir: ctx.paths.cacheDir(),
    };
  };

  const ensureMapScene = async (worldId: string): Promise<MapSceneRef | null> => {
    if (worldId === MOCK_WORLD_ID || ctx.mock) {
      writeMockMapScene(ctx.paths.cacheDir());
      return { worldId: MOCK_WORLD_ID, manifestUrl: mapSceneUrl(MOCK_WORLD_ID) };
    }
    const f = path.join(ctx.paths.cacheDir(), 'mapscene', worldId, 'manifest.json');
    return fs.existsSync(f) ? { worldId, manifestUrl: mapSceneUrl(worldId) } : null;
  };

  ctx.provide('assets', { ensureMapScene });
  ctx.handle('assets', {
    'assets:getStatus': status,
    'assets:getManifest': () => null,
    'assets:findOodle': () => (ctx.mock ? [] : findOodleCandidates()),
    'assets:setOodlePath': async (p) => {
      await ctx.use('settings').update({ assets: { oodlePath: p ?? undefined } });
      return status();
    },
    'assets:startJob': async () => {
      throw new Error('asset jobs: not implemented yet (unit 19)');
    },
    'assets:cancelJob': () => undefined,
    'assets:ensureMapScene': ensureMapScene,
    'assets:ensureCharacters': async (heroNames) => {
      const out: Record<string, CharacterRef | null> = {};
      for (const h of heroNames) {
        if (!ctx.mock) {
          out[h] = null;
          continue;
        }
        const dir = path.join(ctx.paths.cacheDir(), 'characters', h);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(createMockCharacter(h)));
        out[h] = { heroName: h, manifestUrl: characterUrl(h) };
      }
      return out;
    },
    'assets:getSoundMap': () => (ctx.mock ? createMockSoundMap() : null),
    'assets:clearCache': async (what) => {
      const root = ctx.paths.cacheDir();
      const dirs = what === 'all' ? ['ui', 'mapscene', 'characters', 'sound'] : [what];
      for (const d of dirs) fs.rmSync(path.join(root, d), { recursive: true, force: true });
    },
  });
}
