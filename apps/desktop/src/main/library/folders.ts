/**
 * Replay folder discovery: `<dir>/Match-*` folders (or `<dir>` itself when it is a match folder) and
 * their `.rec` files with size + mtime, which key every cache. Game temp dirs (`DissectTmp`) and our own
 * partial copies are ignored.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';

export const MATCH_DIR_RE = /^Match-/i;
const IGNORED_DIR_RE = /^dissecttmp$/i;

export interface RecFileSig {
  name: string;
  size: number;
  mtimeMs: number;
}

export interface MatchFolder {
  matchId: string;
  folder: string;
  files: RecFileSig[];
  /** `name:size:mtime|…` of the sorted .rec files — the cache key. */
  sig: string;
}

export function isRecName(name: string): boolean {
  return name.toLowerCase().endsWith('.rec');
}

export function fileSig(f: Pick<RecFileSig, 'size' | 'mtimeMs'>): string {
  return `${f.size}:${Math.floor(f.mtimeMs)}`;
}

export function folderSig(files: RecFileSig[]): string {
  return files.map((f) => `${f.name}:${fileSig(f)}`).join('|');
}

/** Normalised absolute path for map keys (case-insensitive on Windows). */
export function normPath(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** True when `child` is `parent` or inside it. */
export function isInside(child: string, parent: string): boolean {
  const c = normPath(child);
  const p = normPath(parent);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function readMatchFolder(folder: string): Promise<MatchFolder | undefined> {
  let names: string[];
  try {
    names = (await fsp.readdir(folder)).filter(isRecName).sort();
  } catch {
    return undefined;
  }
  const stats = await Promise.all(
    names.map((name) => fsp.stat(path.join(folder, name)).catch(() => undefined)),
  );
  const files: RecFileSig[] = [];
  names.forEach((name, i) => {
    const st = stats[i]; // undefined: vanished between readdir and stat
    if (st?.isFile() && st.size > 0) files.push({ name, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
  });
  if (!files.length) return undefined;
  return { matchId: path.basename(folder), folder: path.resolve(folder), files, sig: folderSig(files) };
}

/** Match folders directly under `dir` (or `dir` itself if it is a match folder). Missing dir → []. */
export async function listMatchFolders(dir: string): Promise<MatchFolder[]> {
  if (MATCH_DIR_RE.test(path.basename(dir))) {
    const self = await readMatchFolder(dir);
    if (self) return [self];
  }
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = entries.filter(
    (e) => e.isDirectory() && !IGNORED_DIR_RE.test(e.name) && MATCH_DIR_RE.test(e.name),
  );
  const read = await mapLimit(dirs, 8, (e) => readMatchFolder(path.join(dir, e.name)));
  return read.filter((mf): mf is MatchFolder => !!mf);
}

/** Bounded-concurrency map preserving order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (t: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
