/**
 * Animation worker (unit 45): builds `<cacheDir>/anims/` from the install off the main thread.
 *   ping() → 'pong'
 *   build(env: AnimBuildEnv) → library stats
 * The forge index is opened read-only (`refresh: false`; the service only builds when it is fresh) and the
 * Forge is closed after each build, so the worker holds no file handles between builds.
 */
import { forgeAnimSource, openForge, writeAnimLibraryDir } from '@r6/forge';
import { serveWorker } from '../workers/serve';
import type { AnimBuildEnv } from './anim';

serveWorker({
  ping: () => 'pong',
  build: async ([env], progress) => {
    const e = env as AnimBuildEnv;
    const forge = await openForge({
      gameDir: e.gameDir,
      indexPath: e.indexPath,
      oodlePath: e.oodlePath,
      refresh: false,
      cacheBytes: 64 << 20,
    });
    try {
      const lib = writeAnimLibraryDir(forgeAnimSource(forge), e.cacheDir, {
        fingerprint: e.fingerprint,
        progress: (phase, done, total) => progress({ phase, done, total }),
      });
      return lib.stats;
    } finally {
      forge.close();
    }
  },
});
