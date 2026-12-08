/**
 * Install discovery (unit 18). Order: settings.core.gameDir → R6_GAME_DIR → Steam libraryfolders.vdf
 * (all libraries of all Steam roots) → Ubisoft Connect registry/paths → default Steam path
 * (see ./discovery.ts). `install:detect` adds the replay dir + match count, the game version (newest
 * replay header), the Steam build id and the GameSettings.ini DefaultFOV.
 *
 * FOV import: on startup (real mode) DefaultFOV from `Documents\My Games\Rainbow Six - Siege\<id>\
 * GameSettings.ini` is copied once into settings.camera.fovDeg, unless the user already changed the FOV.
 * Read-only: nothing under the game install or the Documents folder is ever written.
 */
import type { InstallInfo } from '@r6/shared';
import { DEFAULT_GAME_DIR } from '@r6/shared/node';
import { app } from 'electron';
import type { MainContext } from '../context';
import { registerBuilds } from './builds';
import { discoverInstall, documentsCandidates, findGameSettings, type GameSettingsHit } from './discovery';
import { hubVideos, importFovOnce, replayDirInfo } from './gameInfo';

export {
  discoverInstall,
  documentsCandidates,
  findGameSettings,
  isGameDir,
  normDir,
  steamCandidatesFromRoots,
} from './discovery';
export { hubVideos, importFovOnce, replayDirInfo } from './gameInfo';
export { iniGet, parseIni, readDefaultFov } from './ini';
export { parseAppManifest, parseVdf, steamLibrariesFromVdf, vdfGet } from './vdf';

function documentsDir(): string | undefined {
  try {
    return app.getPath('documents');
  } catch {
    return undefined;
  }
}

export function registerInstall(ctx: MainContext): void {
  let cached: { key: string; info: Promise<InstallInfo> } | undefined;
  let gameSettings: GameSettingsHit | undefined;
  let gameSettingsRead = false;

  const readGameSettings = (): GameSettingsHit | undefined => {
    if (!gameSettingsRead) {
      gameSettingsRead = true;
      try {
        gameSettings = findGameSettings(documentsCandidates(documentsDir()));
      } catch (e) {
        ctx.log('install', `GameSettings.ini: ${String(e)}`);
      }
    }
    return gameSettings;
  };

  const run = async (settingsDir: string | undefined): Promise<InstallInfo> => {
    const t0 = Date.now();
    const r = await discoverInstall({
      settingsDir,
      envDir: process.env.R6_GAME_DIR,
      defaultDir: DEFAULT_GAME_DIR,
    });
    const info: InstallInfo = { ...r.info };
    if (r.buildId) info.buildId = r.buildId;
    if (info.replayDir) {
      const rd = await replayDirInfo(info.replayDir);
      info.replayCount = rd.count;
      if (rd.version) info.version = rd.version;
    }
    if (info.exists && info.gameDir) {
      const vids = await hubVideos(info.gameDir);
      if (vids.length) info.hubVideos = vids;
    }
    const gs = readGameSettings();
    if (gs) {
      info.defaultFov = gs.fov;
      info.gameSettingsPath = gs.path;
    }
    ctx.log(
      'install',
      info.exists
        ? `game: ${info.gameDir} (${info.source}, ${info.version ?? '?'}, ${info.replayCount ?? 0} matches, ${Date.now() - t0} ms)`
        : `game not found (tried ${r.tried.length} candidates)`,
    );
    return info;
  };

  const detect = async (): Promise<InstallInfo> => {
    if (ctx.mock) return { exists: false, source: 'default' };
    const key = ctx.use('settings').get().core.gameDir ?? '';
    if (!cached || cached.key !== key) {
      const info = run(key || undefined).catch((e): InstallInfo => {
        ctx.log('install', `detection failed: ${String(e)}`);
        return { exists: false };
      });
      cached = { key, info };
    }
    return cached.info;
  };

  if (!ctx.mock) {
    try {
      const store = ctx.use('settingsStore');
      // Synchronous read so the imported FOV is in place before the renderer's first settings:get.
      void importFovOnce(store, readGameSettings())
        .then((r) => {
          if (r === 'imported') ctx.log('install', `imported DefaultFOV ${store.get().camera.fovDeg}°`);
        })
        .catch((e) => ctx.log('install', `FOV import failed: ${String(e)}`));
    } catch (e) {
      ctx.log('install', `FOV import unavailable: ${String(e)}`);
    }
  }

  ctx.provide('install', { detect });
  registerBuilds(ctx);
  ctx.handle('install', {
    // Explicit requests re-run detection (the user may just have installed / moved the game).
    'install:detect': () => {
      cached = undefined;
      gameSettingsRead = false;
      return detect();
    },
  });
}
