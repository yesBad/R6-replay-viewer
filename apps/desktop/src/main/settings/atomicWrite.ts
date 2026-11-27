/**
 * Crash-safe file writes: write a sibling temp file, fsync, then rename over the target. Readers see
 * either the old or the new content, never a torn file. On Windows a rename can fail transiently with
 * EPERM/EBUSY/EACCES while another process (indexer, antivirus) holds the target; those are retried.
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithRetry(from: string, to: string, attempts = 6): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= attempts - 1 || !code || !RETRY_CODES.has(code)) throw e;
      await new Promise((r) => setTimeout(r, 25 * 2 ** i));
    }
  }
}

/** Temp-file name used next to `file` (exported for tests). */
export function tempNameFor(file: string): string {
  return `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
}

export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = tempNameFor(file);
  try {
    const fh = await fsp.open(tmp, 'w');
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await renameWithRetry(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/**
 * Serialises writes of a single file: `schedule()` returns a promise that settles once a write
 * containing the state at call time has finished. Calls made while a write is queued share it, so a
 * burst of updates costs at most two writes.
 */
export class CoalescingWriter {
  private queued: Promise<void> | undefined;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly serialize: () => string | Uint8Array,
    private readonly onError: (e: unknown) => void = () => undefined,
  ) {}

  schedule(): Promise<void> {
    if (this.queued) return this.queued;
    const run = this.chain.then(async () => {
      this.queued = undefined;
      await writeFileAtomic(this.file, this.serialize());
    });
    const settled = run.catch((e) => this.onError(e));
    this.queued = settled;
    this.chain = settled;
    return settled;
  }

  /** Resolves when every scheduled write has settled. */
  flush(): Promise<void> {
    return this.chain;
  }
}
