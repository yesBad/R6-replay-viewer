/**
 * MapScene builder: placements (09) + meshes (10) + materials/textures (11) → frozen r6-mapscene cache
 * under `<cacheDir>/mapscene/<worldId>/` (manifest.json, geometry.bin, instances.bin, textures/*.bin,
 * plus `cache.json` for freshness). OWNER: unit 12.
 *
 * - MOCK_WORLD_ID writes the procedural mock scene (validated like every other output).
 * - Other worlds run the pipeline in `builder.ts` into a temp dir, validate it, then swap it in, so a
 *   cancelled or failed build never leaves a half-written scene behind.
 * - A fresh cache (same build version, options and contributing forge size+mtime) is reused unless
 *   `ctx.force`.
 * - Every successful build, cache hits included, writes `manifest.json` last (after every bin);
 *   unit 19 treats an untouched manifest as a failed build.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createMockMapScene, type MapSceneManifest, MOCK_WORLD_ID } from '@r6/shared';
import type { JobContext } from '../contracts';
import { buildSceneData, type SceneWriter } from './builder';
import { checkFresh, optionsHash, writeCacheInfo } from './cache';
import { filesFromDir, filesFromRecord } from './files';
import { forgeSource } from './source';
import { type MapSceneBuildOptions, type MapSceneBuildReport, resolveBuildOptions } from './types';
import { assertValidMapScene, type ValidationResult } from './validate';

export { MapSceneEmptyError } from './builder';
export { MAPSCENE_BUILD_VERSION } from './cache';
export { filesFromDir, filesFromRecord, type SceneFiles } from './files';
export { exportMapSceneGlb } from './glb';
export { forgeSource } from './source';
export type { MapSceneBuildOptions, MapSceneBuildReport, MapSceneSource } from './types';
export { assertValidMapScene, MapSceneValidationError, validateMapScene } from './validate';

const MANIFEST = 'manifest.json';

/** Write a MapScene into a directory: every file first, `manifest.json` last. */
export function writeMapSceneFiles(
  dir: string,
  manifest: MapSceneManifest,
  files: Record<string, Uint8Array>,
): void {
  const w = dirWriter(dir);
  for (const [uri, bytes] of Object.entries(files)) w.write(uri, [bytes]);
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(manifest));
}

/** Atomically replace `<dir>/manifest.json` (temp file + rename, so readers never see a partial one). */
function rewriteManifest(dir: string, manifest: MapSceneManifest): void {
  const f = path.join(dir, MANIFEST);
  const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, JSON.stringify(manifest));
  try {
    renameRetry(tmp, f);
  } catch (e) {
    rmQuiet(tmp);
    throw e;
  }
}

export interface MapSceneBuildResult {
  manifest: MapSceneManifest;
  dir: string;
  cached: boolean;
  report?: MapSceneBuildReport;
  validation?: ValidationResult;
}

function dirWriter(dir: string): SceneWriter {
  return {
    write(uri, chunks) {
      const f = path.join(dir, ...uri.split('/'));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const fd = fs.openSync(f, 'w');
      try {
        for (const c of chunks) {
          let off = 0;
          while (off < c.length) off += fs.writeSync(fd, c, off, c.length - off);
        }
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}

function rmQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // locked by a reader (Windows); a later build cleans it up
  }
}

/** Temp / old dirs of builds running in this process (never cleaned by a concurrent build). */
const activeDirs = new Set<string>();

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove leftovers of interrupted builds (`<worldId>.tmp-<pid>-…`, `<worldId>.old-<pid>-…`) whose
 * owning process is gone, or that belong to this process but no running build.
 */
function cleanSiblings(dir: string): void {
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const n of names) {
    const m = n.startsWith(`${base}.`) ? /^\.(?:tmp|old)-(\d+)-/.exec(n.slice(base.length)) : null;
    if (!m) continue;
    const full = path.join(parent, n);
    const pid = Number(m[1]);
    if (pid === process.pid ? !activeDirs.has(full) : !pidAlive(pid)) rmQuiet(full);
  }
}

/** renameSync with short retries (Windows: AV scanners / readers briefly hold handles). */
function renameRetry(from: string, to: string): void {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= 8 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
      Atomics.wait(wait, 0, 0, 50 * (i + 1));
    }
  }
}

/** Replace `dir` by `tmp`; on failure the previous scene is put back. */
function swapInto(tmp: string, dir: string): void {
  if (!fs.existsSync(dir)) {
    renameRetry(tmp, dir);
    return;
  }
  const old = `${dir}.old-${process.pid}-${Date.now().toString(36)}`;
  activeDirs.add(old);
  try {
    renameRetry(dir, old);
    try {
      renameRetry(tmp, dir);
    } catch (e) {
      renameRetry(old, dir); // roll back: keep serving the previous scene
      throw e;
    }
    rmQuiet(old);
  } finally {
    activeDirs.delete(old);
  }
}

/** Throttled `ctx.progress` (every phase change, completion, or ≥ 100 ms). */
function progressOf(ctx: JobContext) {
  let last = 0;
  let lastPhase = '';
  return (phase: string, done: number, total: number, message?: string) => {
    const now = performance.now();
    if (phase === lastPhase && done < total && now - last < 100) return;
    last = now;
    lastPhase = phase;
    ctx.progress(message === undefined ? { phase, done, total } : { phase, done, total, message });
  };
}

/** Build (or reuse) a MapScene and report what happened. */
export async function buildMapSceneDetailed(
  ctx: JobContext,
  worldId: string,
  opts: MapSceneBuildOptions = {},
): Promise<MapSceneBuildResult> {
  const dir = path.join(ctx.cacheDir, 'mapscene', worldId);
  const progress = progressOf(ctx);
  ctx.signal?.throwIfAborted();

  if (worldId === MOCK_WORLD_ID && !opts.source) {
    const { manifest, files } = createMockMapScene();
    const validation = assertValidMapScene(manifest, filesFromRecord(files));
    fs.mkdirSync(dir, { recursive: true });
    writeMapSceneFiles(dir, manifest, files);
    progress('done', 1, 1, 'mock');
    return { manifest, dir, cached: false, validation };
  }

  if (!/^\d+$/.test(worldId)) throw new Error(`mapscene: worldId must be a decimal U64, got "${worldId}"`);
  const o = resolveBuildOptions(opts, ctx.textureTier);
  const oh = optionsHash(o);
  const source = opts.source ?? forgeSource(ctx.forge);

  if (!ctx.force) {
    const f = checkFresh(dir, worldId, oh, source);
    if (f.fresh) {
      // every successful build rewrites the manifest (same content, fresh mtime; builtAt unchanged)
      rewriteManifest(dir, f.manifest);
      progress('cached', 1, 1, f.info.stamp);
      return {
        manifest: f.manifest,
        dir,
        cached: true,
        report: f.info.report && { ...f.info.report, cached: true },
      };
    }
    ctx.log(`mapscene ${worldId}: rebuilding (${f.reason})`);
  }

  fs.mkdirSync(path.dirname(dir), { recursive: true });
  cleanSiblings(dir);
  const tag = `${process.pid}-${(ctx.jobId || 'job').replace(/[^\w-]/g, '_')}-${Date.now().toString(36)}`;
  const tmp = `${dir}.tmp-${tag}`;
  activeDirs.add(tmp);
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const built = await buildSceneData(source, worldId, o, oh, dirWriter(tmp), {
      progress,
      log: (m) => ctx.log(m),
      signal: ctx.signal,
      allowEmpty: opts.allowEmpty,
    });
    ctx.signal?.throwIfAborted();
    progress('validate', 0, 1);
    const validation = assertValidMapScene(built.manifest, filesFromDir(tmp));
    for (const w of validation.warnings.slice(0, 5)) ctx.log(`mapscene ${worldId}: ${w}`);
    if (built.cacheInfo) writeCacheInfo(tmp, built.cacheInfo);
    ctx.signal?.throwIfAborted();
    // manifest last, after every bin (unit 19 keys on it); the dir swap then publishes all at once
    fs.writeFileSync(path.join(tmp, MANIFEST), JSON.stringify(built.manifest));
    swapInto(tmp, dir);
    progress('done', 1, 1, `${built.manifest.stats.instances} instances`);
    return { manifest: built.manifest, dir, cached: false, report: built.report, validation };
  } catch (e) {
    rmQuiet(tmp);
    throw e;
  } finally {
    activeDirs.delete(tmp);
  }
}

export async function buildMapScene(
  ctx: JobContext,
  worldId: string,
  opts: MapSceneBuildOptions = {},
): Promise<MapSceneManifest> {
  return (await buildMapSceneDetailed(ctx, worldId, opts)).manifest;
}
