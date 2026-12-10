/**
 * Install discovery (unit 18). Order: settings.core.gameDir → R6_GAME_DIR → Steam libraryfolders.vdf
 * (all libraries of all Steam roots) → Ubisoft Connect registry/paths → default Steam path
 * (see ./discovery.ts). `install:detect` adds the replay dir + match count, the game version (newest
 * replay header), the Steam build id and the GameSettings.ini DefaultFOV.
 *
 * Phase 5 (unit 76): the install's identity — depot manifests (appmanifest `InstalledDepots`), and from them
 * the replay build `code` and season (./identity.ts) — and `R6_REPLAY_DIR`, which overrides the replay folder
 * (also without a game install). Which build serves a replay: ./builds.ts (`ctx.use('builds')`).
 *
 * FOV import: on startup (real mode) DefaultFOV from `Documents\My Games\Rainbow Six - Siege\<id>\
 * GameSettings.ini` is copied once into settings.camera.fovDeg, unless the user already changed the FOV.
 * Read-only: nothing under the game install or the Documents folder is ever written.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { InstallInfo } from '@r6/shared';
import { DEFAULT_GAME_DIR } from '@r6/shared/node';
import { app } from 'electron';
import type { MainContext } from '../context';
import { registerBuilds } from './builds';
import { discoverInstall, documentsCandidates, findGameSettings, type GameSettingsHit } from './discovery';
import { hubVideos, importFovOnce, type ReplayDirInfo, replayDirInfo } from './gameInfo';
import { type InstallIdentity, installIdentity } from './identity';

export {
  discoverInstall,
  documentsCandidates,
  findGameSettings,
  isGameDir,
  normDir,
  steamCandidatesFromRoots,
} from './discovery';
export { hubVideos, importFovOnce, replayDirInfo } from './gameInfo';
export { installIdentity } from './identity';
export { type BuildIdentityCheck, checkBuildIdentity, formatBuildIdentity } from './identityCheck';

declare module '../context' {
  interface MainServices {
    /** Unit 124: what the app inferred about the live install (code, season, where the code came from). */
    installIdentity: { get(): Promise<InstallIdentity | undefined> };
  }
}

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
  type Detected = { info: InstallInfo; identity?: InstallIdentity };
  let cached: { key: string; result: Promise<Detected> } | undefined;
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

  const run = async (settingsDir: string | undefined): Promise<Detected> => {
    const t0 = Date.now();
    const r = await discoverInstall({
      settingsDir,
      envDir: process.env.R6_GAME_DIR,
      defaultDir: DEFAULT_GAME_DIR,
    });
    const info: InstallInfo = { ...r.info };
    if (r.buildId) info.buildId = r.buildId;
    if (r.manifests) info.manifests = r.manifests;
    // The install's own MatchReplay folder tells which build recorded its newest replay.
    const ownReplays = info.replayDir;
    const envReplays = process.env.R6_REPLAY_DIR;
    if (envReplays && fs.existsSync(envReplays)) info.replayDir = path.resolve(envReplays);
    let rd: ReplayDirInfo | undefined;
    if (info.replayDir) {
      rd = await replayDirInfo(info.replayDir);
      info.replayCount = rd.count;
      if (rd.version) info.version = rd.version;
    }
    let identity: InstallIdentity | undefined;
    if (info.exists) {
      const own =
        ownReplays && info.replayDir === ownReplays
          ? rd
          : ownReplays
            ? await replayDirInfo(ownReplays)
            : undefined;
      identity = installIdentity({ manifests: r.manifests, lastUpdated: r.lastUpdated, newestReplay: own });
      if (identity.season) info.season = identity.season;
      if (identity.code) info.code = identity.code;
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
        ? `game: ${info.gameDir} (${info.source}, ${info.version ?? '?'}, build ${info.code ?? '?'}${identity?.codeFrom ? ` from ${identity.codeFrom}` : ''}, ${info.replayCount ?? 0} matches, ${Date.now() - t0} ms)`
        : `game not found (tried ${r.tried.length} candidates)`,
    );
    return { info, identity };
  };

  const detected = (): Promise<Detected> => {
    if (ctx.mock) return Promise.resolve({ info: { exists: false, source: 'default' } });
    const key = ctx.use('settings').get().core.gameDir ?? '';
    if (!cached || cached.key !== key) {
      const result = run(key || undefined).catch((e): Detected => {
        ctx.log('install', `detection failed: ${String(e)}`);
        return { info: { exists: false } };
      });
      cached = { key, result };
    }
    return cached.result;
  };
  const detect = async (): Promise<InstallInfo> => (await detected()).info;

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
  ctx.provide('installIdentity', { get: async () => (await detected()).identity });
  registerBuilds(ctx, {
    identity: async () => (await detected()).identity,
  });
  ctx.handle('install', {
    // Explicit requests re-run detection (the user may just have installed / moved the game).
    'install:detect': () => {
      cached = undefined;
      gameSettingsRead = false;
      return detect();
    },
  });
}
