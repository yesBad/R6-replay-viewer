/**
 * Decal library (unit 41): `<cacheDir>/decals/` (library.json + textures/*.bin, format in @r6/shared
 * contracts/decals.ts), built once per install by the decal worker (`decals.worker.ts`: openForge + the
 * forge decal module) and served to the renderer through r6asset:// (`decalLibraryUrl()`).
 *
 * It is its own cached asset beside the job kinds (no IPC / JobKind change): `ensure()` runs after every
 * `ensureMapScene` (and on start-up outside e2e), returns at once when the library is fresh (same
 * builder version, install fingerprint and texture tier) and otherwise builds it in the background. The
 * renderer polls the URL until it appears. Under R6_MOCK a small procedural library is written instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DecalLibrary } from '@r6/shared';
import { DECAL_LIBRARY_FILE, DECAL_LIBRARY_VERSION } from '../../../../../packages/forge/src/decal/library';
import { fingerprintOf, listForgeStats } from './cache';
import { writeMockDecalLibrary } from './decalsMock';
import type { JobEnv } from './executors';
import type { AssetService } from './service';

export const DECALS_DIR = 'decals';

/** What the decal worker gets (JobEnv + the fingerprint stamped into the library). */
export interface DecalBuildEnv extends JobEnv {
  fingerprint?: string;
}

export type DecalLibraryState = 'fresh' | 'stale' | 'missing';

export function readLibraryHeader(cacheDir: string): DecalLibrary | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cacheDir, DECALS_DIR, DECAL_LIBRARY_FILE), 'utf8'));
    return j && j.format === 'r6-decals' && Array.isArray(j.defs) ? (j as DecalLibrary) : undefined;
  } catch {
    return undefined;
  }
}

/** Freshness of the cached library against the current builder version, install and texture tier. */
export function decalLibraryState(
  cacheDir: string,
  want: { mock?: boolean; fingerprint?: string; textureTier?: number },
): DecalLibraryState {
  const lib = readLibraryHeader(cacheDir);
  if (!lib) return 'missing';
  if (!!lib.mock !== !!want.mock) return 'stale';
  if (want.mock) return 'fresh';
  if (lib.version !== DECAL_LIBRARY_VERSION) return 'stale';
  if (want.fingerprint !== undefined && lib.fingerprint !== want.fingerprint) return 'stale';
  if (want.textureTier !== undefined && lib.textureTier !== want.textureTier) return 'stale';
  return 'fresh';
}

export interface DecalLibraryDeps {
  mock: boolean;
  cacheDir(): string;
  canExtract(): ReturnType<AssetService['canExtract']>;
  /** The forge index in the cache is fresh (the worker opens it read-only, without refreshing). */
  indexFresh(): Promise<boolean>;
  /** Install fingerprint (asset-service format); undefined when the install can't be listed. */
  fingerprint(gameDir: string): string | undefined;
  /** Build in the decal worker; resolves with the library stats. */
  build(env: DecalBuildEnv): Promise<unknown>;
  log(msg: string): void;
}

export function installFingerprint(gameDir: string): string | undefined {
  const forges = listForgeStats(gameDir);
  return forges.length ? fingerprintOf(forges) : undefined;
}

export class DecalLibraryService {
  private inflight: Promise<boolean> | null = null;
  private failures = 0;
  lastError?: string;

  constructor(private readonly d: DecalLibraryDeps) {}

  /** Make sure a fresh library exists (deduped; never throws). */
  ensure(): Promise<boolean> {
    this.inflight ??= this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async run(): Promise<boolean> {
    const cacheDir = this.d.cacheDir();
    try {
      if (this.d.mock) {
        if (decalLibraryState(cacheDir, { mock: true }) !== 'fresh') writeMockDecalLibrary(cacheDir);
        return true;
      }
      const can = await this.d.canExtract();
      if (!can.ok) return false;
      const fingerprint = this.d.fingerprint(can.env.gameDir);
      const st = decalLibraryState(cacheDir, { fingerprint, textureTier: can.env.textureTier });
      if (st === 'fresh') return true;
      if (this.failures >= 3) return false; // a broken install: don't retry on every map
      if (!(await this.d.indexFresh())) {
        this.d.log('decals: forge index not fresh yet, library build deferred');
        return false;
      }
      const t0 = Date.now();
      const stats = await this.d.build({ ...can.env, fingerprint });
      this.failures = 0;
      this.lastError = undefined;
      this.d.log(`decals: library built (${st}) in ${Date.now() - t0} ms ${JSON.stringify(stats)}`);
      return true;
    } catch (e) {
      this.failures++;
      this.lastError = e instanceof Error ? e.message : String(e);
      this.d.log(`decals: library build failed: ${this.lastError}`);
      return false;
    }
  }
}
