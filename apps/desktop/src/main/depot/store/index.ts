/**
 * Downloaded game builds on disk (unit 75).
 *
 *   <buildsDir>/<buildKey>/                  one folder per build; game files at the install's relative paths
 *   <buildsDir>/<buildKey>/.r6-build.json    what the folder holds (BuildMeta below)
 *   <buildsDir>/<buildKey>/.DepotDownloader/ DepotDownloader's own state (manifests, depot.config, staging)
 *
 * The key is the replay build code (`10030685`), or `m<manifest of depot 359551>` when no code is known. Only
 * folders that carry a `.r6-build.json` are builds; deletion only ever happens to such a folder directly under
 * `buildsDir`. Nothing here writes outside `buildsDir` (and never into a game install).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DepotFile, DepotListing } from '@r6/forge';
import type { GameBuild, GameBuildKey, SeasonId } from '@r6/shared';

export const BUILD_META = '.r6-build.json';
export const BUILD_META_VERSION = 1;
/** Content depot of app 359550 (the whole game); builds without a code are keyed by its manifest. */
export const CONTENT_DEPOT = '359551';
/** Files up to this size are SHA-1-checked after a download or copy; larger ones by size only. */
export const SHA_VERIFY_MAX = 64 * 1024 * 1024;

/** A file of the build that is present and verified. */
export interface BuildFile {
  /** Path as the listing writes it (backslashes, relative to the install root). */
  path: string;
  size: number;
  /** SHA-1 from the manifest listing (hex). */
  sha: string;
  depot: string;
  /** How it was checked: `sha` (hashed) or `size` (large file, size only). */
  verified: 'sha' | 'size';
}

/** `.r6-build.json`. */
export interface BuildMeta {
  version: number;
  key: GameBuildKey;
  codes?: number[];
  season?: SeasonId;
  /** depot id → manifest id. */
  manifests: Record<string, string>;
  /** Cached `-manifest-only` listings, by depot id (only for the depot's manifest in `manifests`). */
  listings: Record<string, DepotListing>;
  files: BuildFile[];
  /** Scope id (`core`, `map:<worldId>`, `all`) → the paths that scope selected. */
  scopeFiles: Record<string, string[]>;
  /** Scopes whose files are all present (derived from `scopeFiles` and `files`; written for readers). */
  scopes: string[];
  /** The scope of the last download request (`GameBuild.complete` refers to it). */
  lastScope?: string;
  /** Sum of the present files' sizes. */
  bytes: number;
  createdAt: string;
  updatedAt: string;
}

/** Normalised lookup key of a listing path (`a\B.forge` → `a/b.forge`). */
export function fileKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

/** On-disk path of a listing path under `root`. Throws on paths that escape `root`. */
export function filePath(root: string, listed: string): string {
  const parts = listed.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.' || /[:]/.test(p)))
    throw new Error(`unsafe path in manifest listing: ${listed}`);
  return path.join(root, ...parts);
}

export function scopeId(scope: string, worldId?: string): string {
  return scope === 'map' ? `map:${worldId ?? ''}` : scope;
}

const KEY_RE = /^(?:\d{1,20}|m\d{1,20}(?:_\d{1,20})?)$/;

/** True when `key` is a well-formed build key (and so a single, safe folder name). */
export function isBuildKey(key: unknown): key is GameBuildKey {
  return typeof key === 'string' && KEY_RE.test(key);
}

/** Build key for a code and/or manifests: the code when known, else `m<359551 manifest>` (or `m<depot>_<manifest>`). */
export function buildKeyFor(
  code: number | undefined,
  manifests: Record<string, string> | undefined,
): GameBuildKey {
  if (code !== undefined && Number.isInteger(code) && code >= 0) return String(code);
  const m = manifests ?? {};
  if (m[CONTENT_DEPOT]) return `m${m[CONTENT_DEPOT]}`;
  const depot = Object.keys(m).sort()[0];
  if (!depot) throw new Error('a build needs a replay code or depot manifests');
  return `m${depot}_${m[depot]}`;
}

export async function sha1File(file: string, signal?: AbortSignal): Promise<string> {
  const h = createHash('sha1');
  const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  const onAbort = () => stream.destroy(new Error('cancelled'));
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const chunk of stream) h.update(chunk as Buffer);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return h.digest('hex');
}

/** Checks one file of a listing on disk: size always, SHA-1 when ≤ SHA_VERIFY_MAX. */
export async function verifyFile(
  root: string,
  f: Pick<DepotFile, 'path' | 'size' | 'sha'>,
  signal?: AbortSignal,
): Promise<{ ok: true; verified: 'sha' | 'size' } | { ok: false; reason: string }> {
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(filePath(root, f.path));
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!st.isFile()) return { ok: false, reason: 'not a file' };
  if (st.size !== f.size) return { ok: false, reason: `size ${st.size} ≠ ${f.size}` };
  if (f.size > SHA_VERIFY_MAX || !/^[0-9a-f]{40}$/i.test(f.sha)) return { ok: true, verified: 'size' };
  const sha = await sha1File(filePath(root, f.path), signal);
  return sha.toLowerCase() === f.sha.toLowerCase()
    ? { ok: true, verified: 'sha' }
    : { ok: false, reason: `sha1 ${sha} ≠ ${f.sha}` };
}

function presentKeys(meta: BuildMeta): Set<string> {
  return new Set(meta.files.map((f) => fileKey(f.path)));
}

/** Scopes whose selected files are all present. */
export function scopesPresent(meta: BuildMeta): string[] {
  const have = presentKeys(meta);
  return Object.entries(meta.scopeFiles)
    .filter(([, paths]) => paths.every((p) => have.has(fileKey(p))))
    .map(([id]) => id)
    .sort();
}

export function newMeta(key: GameBuildKey, now: Date = new Date()): BuildMeta {
  const t = now.toISOString();
  return {
    version: BUILD_META_VERSION,
    key,
    manifests: {},
    listings: {},
    files: [],
    scopeFiles: {},
    scopes: [],
    bytes: 0,
    createdAt: t,
    updatedAt: t,
  };
}

function isObj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

/** Parses and sanity-checks a `.r6-build.json`; undefined when it is not one. */
export function parseMeta(text: string, key: GameBuildKey): BuildMeta | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObj(raw) || raw.key !== key || !isObj(raw.manifests)) return undefined;
  const meta = { ...newMeta(key), ...(raw as Partial<BuildMeta>) } as BuildMeta;
  if (!Array.isArray(meta.files)) meta.files = [];
  meta.files = meta.files.filter(
    (f) => isObj(f) && typeof f.path === 'string' && typeof f.size === 'number' && typeof f.sha === 'string',
  );
  if (!isObj(meta.listings)) meta.listings = {};
  if (!isObj(meta.scopeFiles)) meta.scopeFiles = {};
  return meta;
}

/** Recomputes the derived fields (`bytes`, `scopes`, `updatedAt`). */
export function finalizeMeta(meta: BuildMeta, now: Date = new Date()): BuildMeta {
  const byKey = new Map<string, BuildFile>();
  for (const f of meta.files) byKey.set(fileKey(f.path), f);
  meta.files = [...byKey.values()].sort((a, b) => a.path.localeCompare(b.path));
  meta.bytes = meta.files.reduce((s, f) => s + f.size, 0);
  meta.scopes = scopesPresent(meta);
  meta.updatedAt = now.toISOString();
  return meta;
}

export function toGameBuild(meta: BuildMeta, dir: string): GameBuild {
  const have = presentKeys(meta);
  const last = meta.lastScope ? meta.scopeFiles[meta.lastScope] : undefined;
  const present = last ? last.filter((p) => have.has(fileKey(p))).length : meta.files.length;
  const total = last ? last.length : meta.files.length;
  const codes = meta.codes?.length ? meta.codes : undefined;
  const name = codes ? codes.join('/') : meta.key;
  return {
    key: meta.key,
    season: meta.season,
    codes,
    label: `${meta.season ? `${meta.season} · ` : ''}${name} (downloaded)`,
    source: 'depot',
    gameDir: dir,
    manifests: { ...meta.manifests },
    complete: total > 0 && present === total,
    files: { present, total },
    bytesOnDisk: meta.bytes,
    scopes: scopesPresent(meta),
  };
}

export class BuildStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BuildStoreError';
  }
}

/** True when `child` is `parent` or inside it (case-insensitive on Windows). */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export interface BuildStoreOptions {
  /** Current builds folder (settings.depot.buildsDir › R6_DEPOT_BUILDS_DIR › <userData>/builds). */
  dir(): string;
  log?(msg: string): void;
  now?(): Date;
}

/**
 * The builds folder. `list()` is served from memory; `refresh()` rescans the folder (and re-checks the
 * present files' sizes, dropping files that changed or vanished).
 */
export class BuildStore {
  private cache = new Map<GameBuildKey, { meta: BuildMeta; dir: string }>();
  private scannedDir: string | undefined;
  /** save / delete / refresh run one at a time (a rescan never overwrites a save made during it). */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: BuildStoreOptions) {}

  get dir(): string {
    return path.resolve(this.o.dir());
  }

  buildDir(key: GameBuildKey): string {
    if (!isBuildKey(key)) throw new BuildStoreError(`invalid build key: ${JSON.stringify(key)}`);
    return path.join(this.dir, key);
  }

  list(): GameBuild[] {
    if (this.scannedDir !== this.dir) this.refreshSync();
    return [...this.cache.values()].map(({ meta, dir }) => toGameBuild(meta, dir)).sort(compareBuilds);
  }

  get(key: GameBuildKey): GameBuild | undefined {
    if (this.scannedDir !== this.dir) this.refreshSync();
    const e = this.cache.get(key);
    return e ? toGameBuild(e.meta, e.dir) : undefined;
  }

  /** The build's metadata (a copy), or undefined when it has none. */
  meta(key: GameBuildKey): BuildMeta | undefined {
    if (this.scannedDir !== this.dir) this.refreshSync();
    const e = this.cache.get(key);
    return e ? structuredClone(e.meta) : undefined;
  }

  /** Every build's metadata (copies). */
  metas(): BuildMeta[] {
    if (this.scannedDir !== this.dir) this.refreshSync();
    return [...this.cache.values()].map((e) => structuredClone(e.meta));
  }

  /**
   * Writes `.r6-build.json` atomically (creating the build folder) and updates the cache. With `root`, refuses
   * when the builds folder is no longer `root` (it moved while a job was writing into the old one).
   */
  save(meta: BuildMeta, root?: string): Promise<GameBuild> {
    return this.exclusive(() => this.saveNow(meta, root));
  }

  private async saveNow(meta: BuildMeta, root?: string): Promise<GameBuild> {
    if (root !== undefined && path.resolve(root) !== this.dir)
      throw new BuildStoreError(`the builds folder changed from ${root} to ${this.dir} during the download`);
    const dir = this.buildDir(meta.key);
    finalizeMeta(meta, this.now());
    await fs.promises.mkdir(dir, { recursive: true });
    const file = path.join(dir, BUILD_META);
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, `${JSON.stringify(meta, null, 1)}\n`);
    await fs.promises.rename(tmp, file);
    this.cache.set(meta.key, { meta: structuredClone(meta), dir });
    return toGameBuild(meta, dir);
  }

  /**
   * Deletes a build folder. Refused unless `key` is a build key whose folder sits directly under the builds
   * folder and carries a `.r6-build.json`; refused when the builds folder is (inside) `protectedDirs` (a game
   * install). Never follows a junction / symlink out of the builds folder.
   */
  delete(key: GameBuildKey, protectedDirs: string[] = []): Promise<void> {
    return this.exclusive(() => this.deleteNow(key, protectedDirs));
  }

  private async deleteNow(key: GameBuildKey, protectedDirs: string[]): Promise<void> {
    if (!isBuildKey(key))
      throw new BuildStoreError(`refusing to delete ${JSON.stringify(key)}: not a build key`);
    const root = this.dir;
    const dir = path.join(root, key);
    if (path.dirname(dir) !== root || !isInside(root, dir) || dir === root)
      throw new BuildStoreError(`refusing to delete ${dir}: not inside ${root}`);
    for (const p of protectedDirs)
      if (p && (isInside(p, dir) || isInside(dir, p)))
        throw new BuildStoreError(`refusing to delete ${dir}: it overlaps the game install`);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(dir);
    } catch {
      this.cache.delete(key);
      return; // already gone
    }
    if (st.isSymbolicLink() || !st.isDirectory())
      throw new BuildStoreError(`refusing to delete ${dir}: not a plain folder`);
    const real = await fs.promises.realpath(dir);
    const realRoot = await fs.promises.realpath(root);
    if (path.dirname(real).toLowerCase() !== realRoot.toLowerCase())
      throw new BuildStoreError(`refusing to delete ${dir}: resolves outside ${root}`);
    if (!fs.existsSync(path.join(dir, BUILD_META)))
      throw new BuildStoreError(`refusing to delete ${dir}: no ${BUILD_META} (not a downloaded build)`);
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    this.cache.delete(key);
    this.o.log?.(`deleted build ${key}`);
  }

  /** Rescans the builds folder; drops files whose size changed or which vanished (and rewrites their meta). */
  refresh(): Promise<GameBuild[]> {
    return this.exclusive(() => this.refreshNow());
  }

  private async refreshNow(): Promise<GameBuild[]> {
    const root = this.dir;
    const next = new Map<GameBuildKey, { meta: BuildMeta; dir: string }>();
    let entries: fs.Dirent[] = [];
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      /* no builds folder yet */
    }
    for (const e of entries) {
      if (!e.isDirectory() || !isBuildKey(e.name)) continue;
      const dir = path.join(root, e.name);
      let text: string;
      try {
        text = await fs.promises.readFile(path.join(dir, BUILD_META), 'utf8');
      } catch {
        continue;
      }
      const meta = parseMeta(text, e.name);
      if (!meta) {
        this.o.log?.(`ignoring ${dir}: unreadable ${BUILD_META}`);
        continue;
      }
      const kept: BuildFile[] = [];
      for (const f of meta.files) {
        try {
          const st = await fs.promises.stat(filePath(dir, f.path));
          if (st.isFile() && st.size === f.size) kept.push(f);
        } catch {
          /* gone */
        }
      }
      if (kept.length !== meta.files.length) {
        this.o.log?.(
          `build ${meta.key}: ${meta.files.length - kept.length} file(s) changed or missing on disk`,
        );
        meta.files = kept;
        finalizeMeta(meta, this.now());
        try {
          await fs.promises.writeFile(path.join(dir, BUILD_META), `${JSON.stringify(meta, null, 1)}\n`);
        } catch {
          /* read-only: keep the corrected copy in memory */
        }
      }
      next.set(meta.key, { meta, dir });
    }
    this.cache = next;
    this.scannedDir = root;
    return this.list();
  }

  /** Synchronous scan without the size re-check (first access only). */
  private refreshSync(): void {
    const root = this.dir;
    const next = new Map<GameBuildKey, { meta: BuildMeta; dir: string }>();
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      /* none */
    }
    for (const e of names) {
      if (!e.isDirectory() || !isBuildKey(e.name)) continue;
      const dir = path.join(root, e.name);
      try {
        const meta = parseMeta(fs.readFileSync(path.join(dir, BUILD_META), 'utf8'), e.name);
        if (meta) next.set(meta.key, { meta, dir });
      } catch {
        /* not a build */
      }
    }
    this.cache = next;
    this.scannedDir = root;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }
}

/** Newest season first, then by key. */
function compareBuilds(a: GameBuild, b: GameBuild): number {
  return (b.season ?? '').localeCompare(a.season ?? '') || b.key.localeCompare(a.key);
}
