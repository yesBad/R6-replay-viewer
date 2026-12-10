/**
 * "Check game files" worker (unit 124): opens a build's forge index read-only and answers one check per call
 *   open(env: JobEnv) → { entries, forges }   (the main forges whose first block is checked)
 *   check(kind, arg) → { state, detail }
 *   close()
 * The index is never built or refreshed here (`refresh: false`, and a missing file is an error), so a check
 * costs a few asset reads. Main ends the worker to cancel a run.
 */
import fs from 'node:fs';
import {
  checkForgeBlock,
  checkOperatorBody,
  checkOperatorWeapon,
  checkOptic,
  checkSoundBank,
  checkWorld,
  type Forge,
  mainForges,
  openForge,
} from '@r6/forge';
import { serveWorker } from '../workers/serve';
import type { JobEnv } from './executors';

let forge: Forge | undefined;

const need = (): Forge => {
  if (!forge) throw new Error('the index is not open');
  return forge;
};

serveWorker({
  ping: () => 'pong',
  open: async ([env]) => {
    const e = env as JobEnv;
    forge?.close();
    forge = undefined;
    if (!fs.existsSync(e.indexPath)) throw new Error('no forge index file');
    forge = await openForge({
      gameDir: e.gameDir,
      indexPath: e.indexPath,
      oodlePath: e.oodlePath,
      refresh: false,
      cacheBytes: 64 << 20,
    });
    return { entries: forge.index.entryCount, forges: mainForges(forge.index) };
  },
  check: ([kind, arg]) => {
    const f = need();
    switch (kind) {
      case 'block':
        return checkForgeBlock(f, String(arg));
      case 'world':
        return checkWorld(f, arg as { label: string; worldId: string }[]);
      case 'body':
        return checkOperatorBody(f, arg as { label: string; heroName: string });
      case 'weapon':
        return checkOperatorWeapon(f, arg as { label: string; heroName: string });
      case 'optic':
        return checkOptic(f, arg as { label: string; uid: string }[]);
      case 'bank':
        return checkSoundBank(f, arg as { uid: string; name?: string });
      default:
        throw new Error(`unknown check ${String(kind)}`);
    }
  },
  close: () => {
    forge?.close();
    forge = undefined;
  },
});
