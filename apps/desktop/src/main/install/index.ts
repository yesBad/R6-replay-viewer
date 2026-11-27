/**
 * Install discovery. OWNER: unit 18 (Steam libraryfolders / Ubisoft registry, GameSettings.ini FOV).
 * SCAFFOLD: settings.core.gameDir → R6_GAME_DIR → default Steam path.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { InstallInfo } from '@r6/shared';
import { DEFAULT_GAME_DIR } from '@r6/shared/node';
import type { MainContext } from '../context';

export function registerInstall(ctx: MainContext): void {
  const detect = async (): Promise<InstallInfo> => {
    if (ctx.mock) return { exists: false, source: 'default' };
    const fromSettings = ctx.use('settings').get().core.gameDir;
    const candidates: [string | undefined, InstallInfo['source']][] = [
      [fromSettings, 'settings'],
      [process.env.R6_GAME_DIR, 'env'],
      [DEFAULT_GAME_DIR, 'steam'],
    ];
    for (const [dir, source] of candidates) {
      if (dir && fs.existsSync(path.join(dir, 'datapc64.forge'))) {
        const replayDir = path.join(dir, 'MatchReplay');
        return {
          gameDir: dir,
          replayDir: fs.existsSync(replayDir) ? replayDir : undefined,
          source,
          exists: true,
        };
      }
    }
    return { exists: false };
  };
  ctx.provide('install', { detect });
  ctx.handle('install', { 'install:detect': detect });
}
