/**
 * Decal worker (unit 41): builds `<cacheDir>/decals/` from the install off the main thread.
 *   ping() → 'pong'
 *   build(env: DecalBuildEnv) → DecalLibraryStats
 * The forge index is opened read-only (`refresh: false`; the service only builds when it is fresh) and the
 * Forge is closed after each build, so the worker holds no file handles between builds.
 */
import { openForge } from '@r6/forge';
import { forgeDecalSource, writeDecalLibraryDir } from '../../../../../packages/forge/src/decal/library';
import { serveWorker } from '../workers/serve';
import type { DecalBuildEnv } from './decals';

serveWorker({
  ping: () => 'pong',
  build: async ([env], progress) => {
    const e = env as DecalBuildEnv;
    const forge = await openForge({
      gameDir: e.gameDir,
      indexPath: e.indexPath,
      oodlePath: e.oodlePath,
      refresh: false,
      cacheBytes: 128 << 20,
    });
    try {
      const lib = await writeDecalLibraryDir(forgeDecalSource(forge), e.cacheDir, {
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
