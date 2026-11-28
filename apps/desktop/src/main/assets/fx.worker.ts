/**
 * Fx worker (unit 44): builds `<cacheDir>/fx/` (the particle sprite library) from the install off the
 * main thread.
 *   ping() → 'pong'
 *   build(env: FxBuildEnv) → FxLibraryStats
 * The forge index is opened read-only (`refresh: false`; the service only builds when it is fresh) and the
 * Forge is closed after each build, so the worker holds no file handles between builds.
 */
import { openForge } from '@r6/forge';
// TODO(coordinator): import from '@r6/forge' once its index exports the fx library
import { forgeFxSource, writeFxLibraryDir } from '../../../../../packages/forge/src/fx/library';
import { serveWorker } from '../workers/serve';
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
});
