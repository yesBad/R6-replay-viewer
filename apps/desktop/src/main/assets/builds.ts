/**
 * Asset caches per game build (unit 77).
 *
 * Layout:
 *   <cacheDir>/…                     the live install (build key `live` or omitted): the frozen layout of
 *                                    @r6/shared contracts/assets.ts, unchanged, so existing caches, stamps and
 *                                    the forge index stay valid
 *   <cacheDir>/builds/<buildKey>/…   every other game build (a DepotDownloader build): the same layout inside —
 *                                    index/forge-index.bin, ui/, mapscene/, characters/, gadgets/, attachments/,
 *                                    sound/, decals/, anims/, fx/
 *
 * The r6asset:// handler serves paths relative to `<cacheDir>`, so a non-live build's refs carry
 * `builds/<key>/…` paths (`buildCacheUrl`). Builders that write absolute r6asset URLs into their manifests
 * (characters, gadgets, attachments, ui fonts/operators) build them for the live layout; `relocateManifests`
 * rewrites those to the build's prefix after the job.
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildCacheRel, type GameBuild, type JobKind, LIVE_BUILD_KEY } from '@r6/shared';

export { LIVE_BUILD_KEY };
export const BUILDS_DIR = 'builds';

/** Build keys are `<code>` or `m<manifest>` (GameBuildKey); anything path-like never reaches the file system. */
const BUILD_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Canonical build key of a request: undefined for the live install (omitted, '' or `live`), the key otherwise.
 * Throws on a key that is not a plain identifier.
 */
export function normalizeBuildKey(key: unknown): string | undefined {
  if (key === undefined || key === null || key === '' || key === LIVE_BUILD_KEY) return undefined;
  if (typeof key !== 'string' || !BUILD_KEY_RE.test(key))
    throw new Error(`bad game build key ${JSON.stringify(key)}`);
  return key;
}

/** Same as normalizeBuildKey but never throws (bad keys → null). */
export function safeBuildKey(key: unknown): string | undefined | null {
  try {
    return normalizeBuildKey(key);
  } catch {
    return null;
  }
}

/** Display / dedupe name of a build (`live` for the install). */
export function buildName(buildKey: string | undefined): string {
  return buildKey ?? LIVE_BUILD_KEY;
}

/** Asset cache root of a build: `<cacheDir>` for the live install, `<cacheDir>/builds/<key>` otherwise. */
export function buildCacheDir(cacheDir: string, buildKey: string | undefined): string {
  return buildKey ? path.join(cacheDir, BUILDS_DIR, buildKey) : cacheDir;
}

/** Cache-relative URL path of a build file (forward slashes), e.g. `builds/10030685/mapscene/1/manifest.json`. */
export { buildCacheRel };

/** Build keys that have a cache folder under `<cacheDir>/builds/`. */
export function listBuildCacheKeys(cacheDir: string): string[] {
  try {
    return fs
      .readdirSync(path.join(cacheDir, BUILDS_DIR), { withFileTypes: true })
      .filter((e) => e.isDirectory() && BUILD_KEY_RE.test(e.name) && e.name !== LIVE_BUILD_KEY)
      .map((e) => e.name);
  } catch {
    return [];
  }
}

export function sameDir(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  const x = norm(a);
  const y = norm(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export function isDir(p: string | undefined): boolean {
  if (!p) return false;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * One instance per build (created on first use, then reused): e.g. the decal / animation / fx library
 * services of each build. `undefined` = the live install.
 */
export function perBuild<T>(make: (buildKey: string | undefined) => T): (buildKey: string | undefined) => T {
  const made = new Map<string, T>();
  return (buildKey) => {
    const name = buildName(buildKey);
    let v = made.get(name);
    if (v === undefined) {
      v = make(buildKey);
      made.set(name, v);
    }
    return v;
  };
}

// ── partial builds ──

/**
 * Download scopes (unit 74/75 `GameBuild.scopes`: `core`, `map:<worldId>`, `all`) an asset job reads: a map
 * scene needs the core files and its map's forges; everything else the core files.
 */
export function requiredScopes(kind: JobKind, key?: string): string[] {
  if (kind === 'index') return [];
  if (kind === 'mapScene' && key) return ['core', `map:${key}`];
  return ['core'];
}

/**
 * Scopes a build lacks for an asset. A build that does not list its scopes (a local install, or a builds
 * store without the information) is assumed to have everything; `all` covers every scope.
 */
export function missingScopes(
  build: Pick<GameBuild, 'scopes' | 'complete'>,
  kind: JobKind,
  key?: string,
): string[] {
  const have = build.scopes;
  if (!have || have.includes('all')) return [];
  return requiredScopes(kind, key).filter((s) => !have.includes(s));
}

/** A game build lacks the files an asset needs; `scopes` names what to download (`core`, `map:<worldId>`). */
export class MissingBuildFilesError extends Error {
  constructor(
    readonly buildKey: string,
    readonly scopes: string[],
    what: string,
  ) {
    super(
      `game build ${buildKey} does not have the files for ${what}: download ${scopes
        .map((s) => `scope ${s}`)
        .join(' and ')}`,
    );
    this.name = 'MissingBuildFilesError';
  }
}

export function describeAsset(kind: JobKind, key?: string): string {
  if (kind === 'mapScene') return `map ${key}`;
  if (kind === 'index') return 'the forge index';
  return key ? `${kind} ${key}` : kind;
}

// ── manifests with absolute URLs ──

const LIVE_URL_RE = /r6asset:\/\/cache\/(?!builds\/)/g;

/**
 * Rewrite live-layout r6asset URLs (`r6asset://cache/characters/…`) in the JSON files directly inside `dir` to
 * the build's prefix (`r6asset://cache/builds/<key>/characters/…`). Returns how many files changed. Idempotent.
 */
export function relocateManifests(dir: string, buildKey: string): number {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json') && !n.startsWith('.'));
  } catch {
    return 0;
  }
  const prefix = `r6asset://cache/${encodeURIComponent(BUILDS_DIR)}/${encodeURIComponent(buildKey)}/`;
  let n = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    LIVE_URL_RE.lastIndex = 0;
    if (!LIVE_URL_RE.test(text)) continue;
    LIVE_URL_RE.lastIndex = 0;
    const tmp = `${file}.relocate.${process.pid}`;
    fs.writeFileSync(tmp, text.replace(LIVE_URL_RE, prefix));
    fs.renameSync(tmp, file);
    n++;
  }
  return n;
}
