/**
 * Extract worker: forge index + asset jobs (koffi/Oodle live here, never on the main thread).
 *   ping() → 'pong'
 *   runJob(req: JobRequest, opts: ExtractWorkerOptions) → job result; posts ExtractionProgress-like progress
 */

import fs from 'node:fs';
import {
  buildAttachments,
  buildGadgets,
  ensureWorldIndexed,
  type Forge,
  type JobContext,
  openForge,
  runJob,
} from '@r6/forge';
import type { JobRequest } from '@r6/shared';
import { READ_FAILURES, readIndexHeader } from '../assets/cache';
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
/** Size + mtime of the index file when `forge` was opened: another opener (the sound backend) may rebuild it. */
let forgeIndexStamp = '';

function indexStamp(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'none';
  }
}

async function getForge(
  o: ExtractWorkerOptions,
  progress: (p: unknown) => void,
  rewalk: readonly string[] = [],
): Promise<Forge> {
  const key = `${o.gameDir}|${o.indexPath}|${o.oodlePath ?? ''}`;
  // a cached Forge is reused only while its index file is the one it read: an index rebuilt on disk after a game
  // update (by another opener) would otherwise be read at the old forges' offsets
  if (forge && forgeKey === key && !rewalk.length && forgeIndexStamp === indexStamp(o.indexPath))
    return forge;
  forge?.close();
  forge = undefined;
  const opened = await openForge({
    gameDir: o.gameDir,
    indexPath: o.indexPath,
    oodlePath: o.oodlePath,
    rewalk,
    onIndexProgress: (p) => progress({ phase: 'index', done: p.done, total: p.total, message: p.forge }),
  });
  forge = opened;
  forgeKey = key;
  // stamp the file (after the open, which may have saved a refreshed index) only when it is the index this Forge
  // holds: another thread may have replaced it meanwhile, and then no stamp makes the next job reopen
  const stamp = indexStamp(o.indexPath);
  const onDisk = readIndexHeader(o.indexPath)?.builtAt;
  forgeIndexStamp = onDisk === opened.index.d.builtAt && indexStamp(o.indexPath) === stamp ? stamp : '';
  return opened;
}

serveWorker({
  ping: () => 'pong',
  runJob: async ([req, opts], progress) => {
    const o = opts as ExtractWorkerOptions;
    const r = req as JobRequest;
    let f = await getForge(o, progress);
    const log = (msg: string) => progress({ phase: 'log', done: 0, total: 0, message: msg });
    // unit 108: a World the index left out (its package forge is in the build) is indexed again first
    if (r.kind === 'mapScene' && r.key)
      f = await ensureWorldIndexed(f, r.key, (rewalk) => getForge(o, progress, rewalk), log);
    // unit 123: asset reads that fail are skipped by most builders (stand-ins, missing clips): count them per job
    const reads = f.reader.readErrors;
    const before = reads.count;
    const ctx: JobContext = {
      forge: f,
      cacheDir: o.cacheDir,
      jobId: o.jobId,
      kind: r.kind,
      key: r.key,
      force: r.force,
      textureTier: o.textureTier,
      progress: (p) => progress(p),
      log,
    };
    const failed = () => {
      const n = reads.count - before;
      if (n) log(`${READ_FAILURES} ${n} assets (first since the index opened: ${reads.first})`);
      return n ? { readErrors: n, readError: reads.first } : {};
    };
    let result: unknown;
    try {
      // unit 36: gadget models (key = comma-separated spawn resource uids); core/jobs.ts is frozen
      if (r.kind === 'gadgets') {
        const assets = await buildGadgets(ctx, (r.key ?? '').split(',').filter(Boolean));
        result = { gadgets: assets.length, models: assets.filter((a) => a.model).length };
      } else if (r.kind === 'attachments') {
        // unit 55: weapon attachments (key = comma-separated loadout attachment uids)
        const assets = await buildAttachments(ctx, (r.key ?? '').split(',').filter(Boolean));
        result = { attachments: assets.length, models: assets.filter((a) => a.model).length };
      } else result = await runJob(r, ctx);
    } catch (e) {
      failed();
      throw e;
    }
    const extra = failed();
    return result && typeof result === 'object' && extra.readErrors ? { ...result, ...extra } : result;
  },
});
