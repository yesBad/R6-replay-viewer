/**
 * Disk cache for parsed rounds. OWNER: unit 05.
 *
 * One file per source `.rec`: `<dir>/<basename>-<sha1(path)[0..12]>.r6rd` (format in ./codec.ts).
 * An entry is valid when its magic and ROUND_CACHE_VERSION match, its parser id matches the cache's, and the
 * source file's size and mtime equal the ones recorded when it was written. Anything else is a miss, and the
 * stale entry is deleted. Writes are atomic (temp file + rename). Never point `dir` into the game folder.
 */
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RoundData } from '@r6/shared';
import {
  decodeRound,
  encodeRound,
  ROUND_CACHE_VERSION,
  type RoundCacheMeta,
  readRoundCacheMeta,
  roundCacheMetaBytes,
} from './codec';

export interface RoundCacheOptions {
  /**
   * Parser build id stored with each entry; entries from another id are stale. Default `defaultParserId()`
   * (version + fingerprint of the parsing code); pass an app build id to override.
   */
  parserId?: string;
}

export interface RoundCacheStats {
  hits: number;
  misses: number;
  stale: number;
  writes: number;
  errors: number;
}

export interface RoundCache {
  readonly dir: string;
  readonly parserId: string;
  readonly stats: RoundCacheStats;
  /** Cache file path for a source `.rec`. */
  pathFor(file: string): string;
  /** Cached round for `file`, or undefined when missing / stale / unreadable. */
  get(file: string): Promise<RoundData | undefined>;
  /** Store `round` for `file` (stamped with the file's current size and mtime). Returns the cache path. */
  put(file: string, round: RoundData): Promise<string>;
  invalidate(file: string): Promise<void>;
  /** Delete entries (oldest first) until the cache uses at most `maxBytes`. Returns the bytes freed. */
  prune(maxBytes: number): Promise<number>;
}

const EXT = '.r6rd';

function normalize(file: string): string {
  const abs = path.resolve(file);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

async function statOf(file: string): Promise<{ size: number; mtimeMs: number } | undefined> {
  try {
    const st = await fs.stat(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  }
}

const sameMtime = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) < 1;

async function readHead(p: string): Promise<Uint8Array | undefined> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(p, 'r');
    const buf = new Uint8Array(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

function listSources(dir: string, out: string[] = []): string[] {
  for (const e of fsSync.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listSources(p, out);
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

let defaultId: string | undefined;

/**
 * Default parser id: `rec-parser/v<ROUND_CACHE_VERSION>+<fingerprint>`, where the fingerprint hashes the code
 * that produces RoundData, so any decoder / assembly / game-data change invalidates the cache automatically:
 * the rec-parser and game-data sources when running from source (CLI, tests, dev), or the bundle file this
 * module was built into. Falls back to the plain version when the code cannot be read.
 */
export function defaultParserId(): string {
  if (defaultId !== undefined) return defaultId;
  let fp = '';
  try {
    const self = fileURLToPath(import.meta.url);
    const h = createHash('sha1');
    if (/\.ts$/.test(self)) {
      const src = path.resolve(path.dirname(self), '..'); // packages/rec-parser/src
      const roots = [src, path.resolve(src, '..', '..', 'game-data', 'src')].filter((d) =>
        fsSync.existsSync(d),
      );
      for (const root of roots)
        for (const f of listSources(root).sort()) {
          h.update(path.relative(root, f).replace(/\\/g, '/'));
          h.update(fsSync.readFileSync(f));
        }
    } else h.update(fsSync.readFileSync(self));
    fp = h.digest('hex').slice(0, 12);
  } catch {
    fp = '';
  }
  defaultId = `rec-parser/v${ROUND_CACHE_VERSION}${fp ? `+${fp}` : ''}`;
  return defaultId;
}

export function createRoundCache(dir: string, opts: RoundCacheOptions = {}): RoundCache {
  const parserId = opts.parserId ?? defaultParserId();
  const stats: RoundCacheStats = { hits: 0, misses: 0, stale: 0, writes: 0, errors: 0 };
  const pathFor = (file: string) => {
    const key = createHash('sha1').update(normalize(file)).digest('hex').slice(0, 12);
    const base = path
      .basename(file)
      .replace(/\.rec$/i, '')
      .replace(/[^\w.-]+/g, '_');
    return path.join(dir, `${base}-${key}${EXT}`);
  };
  const drop = async (p: string) => {
    await fs.rm(p, { force: true }).catch(() => undefined);
  };

  const isFresh = (meta: RoundCacheMeta, src: { size: number; mtimeMs: number }) =>
    meta.version === ROUND_CACHE_VERSION &&
    meta.parserId === parserId &&
    meta.srcSize === src.size &&
    sameMtime(meta.srcMtimeMs, src.mtimeMs);

  return {
    dir,
    parserId,
    stats,
    pathFor,
    async get(file) {
      const p = pathFor(file);
      const src = await statOf(file);
      const head = await readHead(p);
      if (!src || !head) {
        stats.misses++;
        return undefined;
      }
      try {
        // magic + version check on the first bytes; the body is read only for a fresh entry
        let full: Uint8Array | undefined;
        if (head.length < roundCacheMetaBytes(head)) full = new Uint8Array(await fs.readFile(p));
        const meta: RoundCacheMeta = readRoundCacheMeta(full ?? head);
        if (!isFresh(meta, src)) {
          stats.stale++;
          stats.misses++;
          await drop(p);
          return undefined;
        }
        if (!full) {
          const b = await fs.readFile(p);
          full = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
        }
        const round = decodeRound(full);
        stats.hits++;
        return round;
      } catch {
        // bad magic / old version / truncated: stale
        stats.stale++;
        stats.misses++;
        await drop(p);
        return undefined;
      }
    },
    async put(file, round) {
      const src = await statOf(file);
      if (!src) throw new Error(`round cache: source not found: ${file}`);
      const p = pathFor(file);
      const bytes = encodeRound(round, {
        file: path.resolve(file),
        srcSize: src.size,
        srcMtimeMs: src.mtimeMs,
        parserId,
        createdAt: Date.now(),
      });
      await fs.mkdir(dir, { recursive: true });
      const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        await fs.writeFile(tmp, bytes);
        await fs.rename(tmp, p);
      } catch (e) {
        stats.errors++;
        await drop(tmp);
        throw e;
      }
      stats.writes++;
      return p;
    },
    async invalidate(file) {
      await drop(pathFor(file));
    },
    async prune(maxBytes) {
      let names: string[];
      try {
        names = (await fs.readdir(dir)).filter((n) => n.endsWith(EXT));
      } catch {
        return 0;
      }
      const entries: { p: string; size: number; atime: number }[] = [];
      for (const n of names) {
        const p = path.join(dir, n);
        const st = await fs.stat(p).catch(() => undefined);
        if (st) entries.push({ p, size: st.size, atime: Math.max(st.mtimeMs, st.atimeMs) });
      }
      let total = entries.reduce((s, e) => s + e.size, 0);
      let freed = 0;
      entries.sort((a, b) => a.atime - b.atime);
      for (const e of entries) {
        if (total <= maxBytes) break;
        await drop(e.p);
        total -= e.size;
        freed += e.size;
      }
      return freed;
    },
  };
}
