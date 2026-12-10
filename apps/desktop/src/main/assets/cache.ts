/**
 * Asset cache helpers (frozen layout in @r6/shared contracts/assets.ts):
 *   ui/manifest.json, mapscene/<worldId>/manifest.json, characters/<heroName>/manifest.json,
 *   sound/{media-index,soundmap}.json, index/forge-index.bin, gadgets/<assetUid>/manifest.json (unit 36),
 *   attachments/<uid>/manifest.json (unit 55)
 *
 * Validity: a cached asset counts as built when its manifest exists AND the stamp `.r6-stamp.json` that
 * the asset service writes after a successful job matches the current install fingerprint (+ texture
 * tier for meshes). A job deletes the stamp before it starts, so a cancelled / failed / half-written
 * build is never mistaken for a complete one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type AssetKind, isAttachmentKey, type JobKind } from '@r6/shared';

export const STAMP_FILE = '.r6-stamp.json';
/** jobId of stamps written for the R6_MOCK assets. */
export const MOCK_JOB_ID = 'mock';
export const INDEX_REL = path.join('index', 'forge-index.bin');
/** Cache dirs that `assets:clearCache` may remove (the forge index is kept). */
export const CLEARABLE = ['ui', 'mapscene', 'characters', 'gadgets', 'attachments', 'sound'] as const;
export type ClearableDir = (typeof CLEARABLE)[number];

const U64_RE = /^\d{1,20}$/;

/** worldId / heroName are U64 decimal strings — anything else never reaches the file system. */
export function isU64(s: unknown): s is string {
  return typeof s === 'string' && U64_RE.test(s);
}

/** Job kind that produces a clearable cache dir. */
export function dirJobKind(dir: ClearableDir): JobKind {
  return dir === 'mapscene' ? 'mapScene' : dir;
}

/** Directory holding one asset (ui, sound, mapscene/<id>, characters/<id>). */
export function assetDir(cacheDir: string, kind: JobKind, key?: string): string {
  switch (kind) {
    case 'mapScene':
      return path.join(cacheDir, 'mapscene', key ?? '');
    case 'characters':
      return path.join(cacheDir, 'characters', key ?? '');
    case 'gadgets':
      return path.join(cacheDir, 'gadgets', key ?? '');
    case 'attachments':
      return path.join(cacheDir, 'attachments', key ?? '');
    case 'index':
      return path.join(cacheDir, 'index');
    default:
      return path.join(cacheDir, kind);
  }
}

/** The "this asset is complete" file of an asset dir. */
export function assetMainFile(cacheDir: string, kind: JobKind, key?: string): string {
  const dir = assetDir(cacheDir, kind, key);
  if (kind === 'sound') return path.join(dir, 'soundmap.json');
  if (kind === 'index') return path.join(cacheDir, INDEX_REL);
  return path.join(dir, 'manifest.json');
}

export function mtimeOf(p: string): number | undefined {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return undefined;
  }
}

export function exists(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

// ── stamps ──

export interface AssetStamp {
  v: 1;
  kind: JobKind;
  key?: string;
  jobId: string;
  builtAt: string;
  /** Install fingerprint (forge names/sizes/mtimes) at build time. */
  fingerprint?: string;
  textureTier?: number;
  /** Builder code version (`assetCodeVersion` in @r6/forge) at build time. */
  code?: string;
  /**
   * Downloaded game builds (unit 77): the forges present at build time (`forgeEntries`). Such a build only
   * grows (another map's forges are added), so an asset stays fresh while every forge it saw is unchanged.
   */
  forges?: string[];
}

export function readStamp(dir: string): AssetStamp | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, STAMP_FILE), 'utf8')) as AssetStamp;
    return s && s.v === 1 ? s : undefined;
  } catch {
    return undefined;
  }
}

export function writeStamp(dir: string, stamp: AssetStamp): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, STAMP_FILE), JSON.stringify(stamp));
}

export function removeStamp(dir: string): void {
  fs.rmSync(path.join(dir, STAMP_FILE), { force: true });
}

export interface Freshness {
  fingerprint?: string;
  /** Required texture tier (meshes only). */
  textureTier?: number;
  /** Required builder code version; a stamp from an older builder (or without one) is stale. */
  code?: string;
  /**
   * Additive mode (downloaded builds, unit 77): instead of the whole-install `fingerprint`, the stamp's `forges`
   * must all still be present and unchanged; forges added since (a later map download) keep the asset fresh.
   */
  forges?: ForgeStat[];
}

/** Compact identity of each forge (`name:size:mtime`, lower-case name) as stamped in additive mode. */
export function forgeEntries(forges: readonly ForgeStat[]): string[] {
  return forges.map((f) => `${f.name.toLowerCase()}:${f.size}:${Math.round(f.mtimeMs)}`);
}

/** Every forge a stamp saw is still present and unchanged. */
function forgesUnchanged(stamped: readonly string[] | undefined, current: readonly ForgeStat[]): boolean {
  if (!stamped) return false;
  const now = new Set(forgeEntries(current));
  return stamped.every((e) => now.has(e));
}

/** 'fresh' = built for this install; 'stale' = built for another build/tier; 'missing' otherwise. */
export function assetState(
  cacheDir: string,
  kind: JobKind,
  key: string | undefined,
  want: Freshness,
): 'fresh' | 'stale' | 'missing' {
  if (!exists(assetMainFile(cacheDir, kind, key))) return 'missing';
  const st = readStamp(assetDir(cacheDir, kind, key));
  if (!st) return 'stale';
  if (st.jobId === MOCK_JOB_ID) return 'fresh'; // procedural mock assets don't depend on the install
  // a stamp lacking a value we can now compare against counts as stale
  if (want.forges !== undefined) {
    if (!forgesUnchanged(st.forges, want.forges)) return 'stale';
  } else if (want.fingerprint !== undefined && st.fingerprint !== want.fingerprint) return 'stale';
  if (want.textureTier !== undefined && st.textureTier !== want.textureTier) return 'stale';
  if (want.code !== undefined && st.code !== want.code) return 'stale';
  return 'fresh';
}

// ── install fingerprint ──

export interface ForgeStat {
  name: string;
  size: number;
  mtimeMs: number;
}

/** `.forge` files of the install (name, size, mtime). Empty when the dir is unreadable. */
export function listForgeStats(gameDir: string): ForgeStat[] {
  let names: string[];
  try {
    names = fs.readdirSync(gameDir).filter((f) => f.toLowerCase().endsWith('.forge'));
  } catch {
    return [];
  }
  const out: ForgeStat[] = [];
  for (const name of names.sort()) {
    try {
      const st = fs.statSync(path.join(gameDir, name));
      out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      /* vanished */
    }
  }
  return out;
}

/** FNV-1a (32 bit, hex) over the forge list — changes whenever the game is patched. */
export function fingerprintOf(forges: ForgeStat[]): string {
  let h = 0x811c9dc5;
  const s = forges.map((f) => `${f.name.toLowerCase()}:${f.size}:${Math.round(f.mtimeMs)}`).join(';');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${forges.length}-${h.toString(16).padStart(8, '0')}`;
}

// ── forge index header (R6FI, see packages/forge/src/core/forgeIndex.ts) ──

const INDEX_MAGIC = 0x49463652;

/** One forge as the index header lists it (`ForgeFileInfo` without its path). */
export interface IndexForge {
  name: string;
  size: number;
  mtimeMs: number;
  /** World id named by the forge's package trailer (map forges). */
  packageWorldId?: string;
  /** Asset TOCs the walk could not decode (their resources are not in the index). */
  skipped?: number;
  skipError?: string;
}

export interface IndexHeader {
  version: number;
  assets: number;
  entries: number;
  gameDir: string;
  builtAt: string;
  forges: IndexForge[];
  /** Oodle DLL file name, recorded only when some forge has skipped TOCs. */
  oodle?: string;
  /** Byte offset of the sorted u64 uid section. */
  uidsAt: number;
  fileBytes: number;
}

function readHeaderFd(fd: number): IndexHeader | undefined {
  const fileBytes = fs.fstatSync(fd).size;
  const head = Buffer.alloc(24);
  if (fs.readSync(fd, head, 0, 24, 0) !== 24) return undefined;
  if (head.readUInt32LE(0) !== INDEX_MAGIC) return undefined;
  const version = head.readUInt32LE(4);
  const assets = head.readUInt32LE(8);
  const entries = head.readUInt32LE(12);
  const metaLen = head.readUInt32LE(16);
  if (metaLen <= 0 || metaLen > 64 * 1024 * 1024 || 24 + metaLen > fileBytes) return undefined;
  const meta = Buffer.alloc(metaLen);
  if (fs.readSync(fd, meta, 0, metaLen, 24) !== metaLen) return undefined;
  const m = JSON.parse(meta.toString('utf8')) as {
    gameDir: string;
    builtAt: string;
    oodle?: string;
    forges: IndexForge[];
  };
  return {
    version,
    assets,
    entries,
    gameDir: m.gameDir,
    builtAt: m.builtAt,
    forges: m.forges ?? [],
    ...(typeof m.oodle === 'string' ? { oodle: m.oodle } : {}),
    uidsAt: (24 + metaLen + 7) & ~7,
    fileBytes,
  };
}

function withIndexFd<T>(file: string, f: (fd: number) => T): T | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    return f(fd);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Reads only the header + metadata JSON of a persistent index (no 80 MB load, no Oodle). */
export function readIndexHeader(file: string): IndexHeader | undefined {
  return withIndexFd(file, readHeaderFd);
}

/**
 * A persistent index's header, and whether `uid` is in it: a binary search over its sorted uid section with 8-byte
 * reads (~23 reads for the 4.5 M entries of a full install), so main can check a map's World without loading the
 * index. Header and uids are read through one descriptor, so an index another thread replaces meanwhile (tmp +
 * rename) is never read half old, half new. `has` is undefined when the file is not a readable index.
 */
export function lookupIndexUid(file: string, uid: bigint): { header?: IndexHeader; has?: boolean } {
  return (
    withIndexFd(file, (fd) => {
      const header = readHeaderFd(fd);
      if (!header || header.uidsAt + header.entries * 8 > header.fileBytes) return { header };
      const b = Buffer.alloc(8);
      let lo = 0;
      let hi = header.entries;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (fs.readSync(fd, b, 0, 8, header.uidsAt + mid * 8) !== 8) return { header };
        const v = b.readBigUInt64LE(0);
        if (v === uid) return { header, has: true };
        if (v < uid) lo = mid + 1;
        else hi = mid;
      }
      return { header, has: false };
    }) ?? {}
  );
}

/** Whether a uid is in a persistent index (`lookupIndexUid`); undefined when the file is not a readable index. */
export function indexHasUid(file: string, uid: bigint): boolean | undefined {
  return lookupIndexUid(file, uid).has;
}

/** Forges of an index whose walk left assets out, and how many TOCs in all. */
export function incompleteIndexForges(header: IndexHeader): { forges: IndexForge[]; tables: number } {
  const forges = header.forges.filter((f) => (f.skipped ?? 0) > 0);
  return { forges, tables: forges.reduce((s, f) => s + (f.skipped ?? 0), 0) };
}

/**
 * Forge names that are new, removed or changed relative to the index (same rule as forge `staleForges`, without
 * its retry of forges with skipped TOCs: the service decides about those, see `AssetService.indexInfo`).
 */
export function staleForgeNames(header: IndexHeader, current: ForgeStat[]): string[] {
  const known = new Map(header.forges.map((f) => [f.name.toLowerCase(), f]));
  const stale: string[] = [];
  for (const c of current) {
    const f = known.get(c.name.toLowerCase());
    if (!f || f.size !== c.size || f.mtimeMs !== c.mtimeMs) stale.push(c.name);
    known.delete(c.name.toLowerCase());
  }
  for (const f of known.values()) stale.push(f.name);
  return stale;
}

/**
 * Seed the cache's index from a dev index (R6_FORGE_INDEX) when the cache has none: hard link when on the
 * same volume (rebuilds replace the link via tmp+rename, never touching the source), copy otherwise.
 */
export function seedIndexFile(target: string, source: string | undefined): boolean {
  if (!source || exists(target) || !exists(source)) return false;
  if (!readIndexHeader(source)) return false;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.linkSync(source, target);
  } catch {
    const tmp = `${target}.seed.${process.pid}`;
    fs.copyFileSync(source, tmp);
    fs.renameSync(tmp, target);
  }
  return true;
}

// ── sizes / clearing ──

/** Total bytes under a directory (0 when missing). */
export async function dirBytes(dir: string): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const sizes = await Promise.all(
    entries.map(async (e): Promise<number> => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return dirBytes(p);
      if (!e.isFile()) return 0;
      try {
        return (await fs.promises.stat(p)).size;
      } catch {
        return 0; // vanished
      }
    }),
  );
  return sizes.reduce((a, b) => a + b, 0);
}

export async function cacheBytesByKind(cacheDir: string): Promise<Record<AssetKind, number>> {
  const kinds: AssetKind[] = ['ui', 'mapscene', 'characters', 'gadgets', 'attachments', 'sound', 'index'];
  const sizes = await Promise.all(kinds.map((k) => dirBytes(path.join(cacheDir, k))));
  return Object.fromEntries(kinds.map((k, i) => [k, sizes[i]])) as Record<AssetKind, number>;
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/** Sub-directories (asset keys) of mapscene/, characters/ or gadgets/ that look like U64 ids. */
export function listKeys(
  cacheDir: string,
  dir: 'mapscene' | 'characters' | 'gadgets' | 'attachments',
): string[] {
  try {
    return fs
      .readdirSync(path.join(cacheDir, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory() && (dir === 'attachments' ? isAttachmentKey(e.name) : isU64(e.name)))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** Unit 123: the extract worker's log line for a job whose asset reads failed (`forge reads failed: N assets …`). */
export const READ_FAILURES = 'forge reads failed:';
