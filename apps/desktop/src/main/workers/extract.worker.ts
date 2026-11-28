/**
 * Extract worker: forge index + asset jobs (koffi/Oodle live here, never on the main thread).
 *   ping() → 'pong'
 *   runJob(req: JobRequest, opts: ExtractWorkerOptions) → job result; posts ExtractionProgress-like progress
 */

import { buildAttachments, buildGadgets, type Forge, type JobContext, openForge, runJob } from '@r6/forge';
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
    const ctx: JobContext = {
      forge: f,
      cacheDir: o.cacheDir,
      jobId: o.jobId,
      kind: r.kind,
      key: r.key,
      force: r.force,
      textureTier: o.textureTier,
      progress: (p) => progress(p),
      log: (msg) => progress({ phase: 'log', done: 0, total: 0, message: msg }),
    };
    // unit 36: gadget models (key = comma-separated spawn resource uids); core/jobs.ts is frozen
    if (r.kind === 'gadgets') {
      const assets = await buildGadgets(ctx, (r.key ?? '').split(',').filter(Boolean));
      return { gadgets: assets.length, models: assets.filter((a) => a.model).length };
    }
    // unit 55: weapon attachments (key = comma-separated loadout attachment uids)
    if (r.kind === 'attachments') {
      const assets = await buildAttachments(ctx, (r.key ?? '').split(',').filter(Boolean));
      return { attachments: assets.length, models: assets.filter((a) => a.model).length };
    }
    return runJob(r, ctx);
  },
});
