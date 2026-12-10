/**
 * Fx worker (unit 44): builds `<cacheDir>/fx/` (the particle sprite library) from the install off the
 * main thread.
 *   ping() → 'pong'
 *   build(env: FxBuildEnv) → FxLibraryStats
 *   muzzles(env: FxBuildEnv, req: FxMuzzleRequest) → FxMuzzleAnswer (unit 59)
 *   weaponIcons(env: JobEnv, uids: string[]) → { [uid]: { w, h } | null } (unit 150: `ui/weapons/<uid>.png`)
 * The forge index is opened read-only (`refresh: false`; the service only builds when it is fresh) and the
 * Forge is closed after each build, so the worker holds no file handles between builds.
 */
// TODO(coordinator): import from '@r6/forge' once its index exports the fx library
import { extractWeaponIcons, forgeFxSource, openForge, resolveMuzzles, writeFxLibraryDir } from '@r6/forge';
import type { FxMuzzleRequest } from '@r6/shared';
import { serveWorker } from '../workers/serve';
import type { JobEnv } from './executors';
import type { FxBuildEnv } from './fx';

serveWorker({
  ping: () => 'pong',
  build: async ([env], progress) => {
    const e = env as FxBuildEnv;
    const forge = await openForge({
      gameDir: e.gameDir,
      indexPath: e.indexPath,
      oodlePath: e.oodlePath,
      refresh: false,
      cacheBytes: 128 << 20,
    });
    try {
      const lib = await writeFxLibraryDir(forgeFxSource(forge), e.cacheDir, {
        textureTier: e.textureTier,
        fingerprint: e.fingerprint,
        progress: (phase, done, total) => progress({ phase, done, total }),
      });
      return lib.stats;
    } finally {
      forge.close();
    }
  },
  muzzles: async ([env, req]) => {
    const e = env as FxBuildEnv;
    const forge = await openForge({
      gameDir: e.gameDir,
      indexPath: e.indexPath,
      oodlePath: e.oodlePath,
      refresh: false,
      // unit 93: the weapons' appearance → visual set → entity chains share ~150–250 MB of decompressed containers;
      // at 64 MB each weapon re-read them (Chalet R04: 18 weapons in 130 s, 128 MB: 28 s, 256 MB: 1.9 s). Held
      // only for the lookup: the Forge is closed after it.
      cacheBytes: 256 << 20,
    });
    try {
      return resolveMuzzles(forgeFxSource(forge), req as FxMuzzleRequest);
    } finally {
      forge.close();
    }
  },
  // unit 150: kill-feed weapon icons (a few small GUI images: a small read cache)
  weaponIcons: async ([env, uids]) => {
    const e = env as JobEnv;
    const forge = await openForge({
      gameDir: e.gameDir,
      indexPath: e.indexPath,
      oodlePath: e.oodlePath,
      refresh: false,
      cacheBytes: 32 << 20,
    });
    try {
      return await extractWeaponIcons(forge, Array.isArray(uids) ? (uids as string[]) : [], e.cacheDir);
    } finally {
      forge.close();
    }
  },
});
