/**
 * Extract worker: forge index + asset jobs (koffi/Oodle live here, never on the main thread).
 *   ping() → 'pong'
 *   runJob(req: JobRequest, opts: ExtractWorkerOptions) → job result; posts ExtractionProgress-like progress
 */

import { type Forge, openForge, runJob } from '@r6/forge';
import type { JobRequest } from '@r6/shared';
import { serveWorker } from './serve';

export interface ExtractWorkerOptions {
  gameDir: string;
  indexPath: string;
  oodlePath?: string;
  cacheDir: string;
  textureTier: number;
  jobId: string;
}

let forge: Forge | undefined;
let forgeKey = '';

async function getForge(o: ExtractWorkerOptions, progress: (p: unknown) => void): Promise<Forge> {
  const key = `${o.gameDir}|${o.indexPath}|${o.oodlePath ?? ''}`;
  if (forge && forgeKey === key) return forge;
  forge?.close();
  forge = await openForge({
    gameDir: o.gameDir,
    indexPath: o.indexPath,
    oodlePath: o.oodlePath,
    onIndexProgress: (p) => progress({ phase: 'index', done: p.done, total: p.total, message: p.forge }),
  });
  forgeKey = key;
  return forge;
}

serveWorker({
  ping: () => 'pong',
  runJob: async ([req, opts], progress) => {
    const o = opts as ExtractWorkerOptions;
    const r = req as JobRequest;
    const f = await getForge(o, progress);
    return runJob(r, {
      forge: f,
      cacheDir: o.cacheDir,
      jobId: o.jobId,
      kind: r.kind,
      key: r.key,
      force: r.force,
      textureTier: o.textureTier,
      progress: (p) => progress(p),
      log: (msg) => progress({ phase: 'log', done: 0, total: 0, message: msg }),
    });
  },
});
