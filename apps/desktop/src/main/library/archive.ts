/**
 * Match archive: COPY match folders out of the game's MatchReplay (the game keeps only 30 matches).
 * Game files are only ever read — never moved, renamed, deleted or touched. Copies are incremental
 * (files already present with the same size are skipped), each file goes through `<name>.partial` and
 * a rename so the archive never holds a torn `.rec`, and the source mtime is preserved. Files that are
 * younger than `minAgeMs` or change during the copy are left for a later pass ("pending").
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isInside, isRecName, type MatchFolder, normPath } from './folders';

export const PARTIAL_SUFFIX = '.partial';

export interface ArchiveResult {
  matchId: string;
  dest: string;
  copied: string[];
  skipped: string[];
  pending: string[];
}

export interface ArchiveOptions {
  /** Skip source files modified less than this many ms ago (still being written). */
  minAgeMs?: number;
  now?: number;
  /** Directories the archive must not be in (the game install, its MatchReplay). */
  forbidden?: string[];
}

/** Throws when `archiveRoot` would put files inside the game install (or another forbidden dir). */
export function assertSafeArchiveRoot(archiveRoot: string, forbidden: (string | undefined)[]): void {
  for (const f of forbidden)
    if (f && isInside(archiveRoot, f)) throw new Error(`archive folder must not be inside ${f}`);
}

export async function archiveMatchFolder(
  src: string,
  archiveRoot: string,
  opts: ArchiveOptions = {},
): Promise<ArchiveResult> {
  assertSafeArchiveRoot(archiveRoot, [...(opts.forbidden ?? []), src]);
  const matchId = path.basename(src);
  const dest = path.join(archiveRoot, matchId);
  const result: ArchiveResult = { matchId, dest, copied: [], skipped: [], pending: [] };
  if (normPath(dest) === normPath(src)) return result; // already lives in the archive
  const names = (await fsp.readdir(src)).filter(isRecName).sort();
  if (!names.length) return result;
  await fsp.mkdir(dest, { recursive: true });
  const now = opts.now ?? Date.now();
  for (const name of names) {
    const from = path.join(src, name);
    const to = path.join(dest, name);
    const st = await fsp.stat(from);
    if (!st.isFile()) continue;
    if (opts.minAgeMs && now - st.mtimeMs < opts.minAgeMs) {
      result.pending.push(name);
      continue;
    }
    const existing = await fsp.stat(to).catch(() => undefined);
    if (existing?.isFile() && existing.size === st.size) {
      result.skipped.push(name);
      continue;
    }
    const tmp = to + PARTIAL_SUFFIX;
    try {
      await fsp.copyFile(from, tmp);
      const [after, copy] = await Promise.all([fsp.stat(from), fsp.stat(tmp)]);
      if (after.size !== st.size || after.mtimeMs !== st.mtimeMs || copy.size !== st.size) {
        await fsp.rm(tmp, { force: true });
        result.pending.push(name); // source changed mid-copy
        continue;
      }
      await fsp.utimes(tmp, st.atime, st.mtime);
      await fsp.rename(tmp, to);
      result.copied.push(name);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
  }
  return result;
}

/** True when `archived` holds every `.rec` of `primary` with the same size. */
export function isArchiveComplete(primary: MatchFolder, archived: MatchFolder | undefined): boolean {
  if (!archived) return false;
  const have = new Map(archived.files.map((f) => [f.name.toLowerCase(), f.size]));
  return primary.files.every((f) => have.get(f.name.toLowerCase()) === f.size);
}
