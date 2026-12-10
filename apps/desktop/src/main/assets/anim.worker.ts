/**
 * Animation worker (unit 45): builds `<cacheDir>/anims/` from the install off the main thread.
 *   ping() → 'pong'
 *   build(env: AnimBuildEnv) → library stats
 * The forge index is opened read-only (`refresh: false`; the service only builds when it is fresh) and the
 * Forge is closed after each build, so the worker holds no file handles between builds.
 */
import { animRewalkForges, forgeAnimSource, openForge, writeAnimLibraryDir } from '@r6/forge';
import { serveWorker } from '../workers/serve';
import type { AnimBuildEnv } from './anim';

serveWorker({
  ping: () => 'pong',
  build: async ([env], progress) => {
    const e = env as AnimBuildEnv;
    const open = (rewalk?: string[]) =>
      openForge({
        gameDir: e.gameDir,
        indexPath: e.indexPath,
        oodlePath: e.oodlePath,
        refresh: !!rewalk,
        rewalk,
        cacheBytes: 64 << 20,
      });
    let forge = await open();
    // unit 123: the data forge's walk left TOCs out and the melee machine with them: walk it again once
    const rewalk = animRewalkForges(forge.index);
    if (rewalk.length) {
      forge.close();
      forge = await open(rewalk);
    }
    try {
      const lib = writeAnimLibraryDir(forgeAnimSource(forge, { gameBuild: e.gameBuild }), e.cacheDir, {
        fingerprint: e.fingerprint,
        progress: (phase, done, total) => progress({ phase, done, total }),
      });
      // unit 123: the sections that came out empty, with the stats (the service logs both)
      return lib.warnings ? { ...lib.stats, warnings: lib.warnings } : lib.stats;
    } finally {
      forge.close();
    }
  },
});
