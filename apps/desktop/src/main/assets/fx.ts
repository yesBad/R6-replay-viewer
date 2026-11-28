/**
 * Fx sprite library (unit 44): `<cacheDir>/fx/` (library.json + atlas.bin, format in @r6/shared
 * contracts/fx.ts), built once per install by the fx worker (`fx.worker.ts`: openForge + the forge fx
 * module) and served to the renderer through r6asset:// (`fxLibraryUrl()`).
 *
 * Same lifecycle as unit 41's decal library: its own cached asset beside the job kinds (no IPC / JobKind
 * change). `ensure()` returns at once when the library is fresh (same builder version, install
 * fingerprint and texture tier) and otherwise builds it in the background (≈ 1 s). Under R6_MOCK nothing
 * is written: the renderer's procedural sprites are the mock (unit 42's fallback atlas).
 *
 * Hook-up (apps/desktop/src/main/assets/index.ts, coordinator): see `createFxLibrary` and
 * docs/units/44-fx-textures.md "Integration needs".
 */
import fs from 'node:fs';
import path from 'node:path';
// TODO(coordinator): import from '@r6/forge' / '@r6/shared' once their indexes export the fx library
import { FX_LIBRARY_FILE, FX_LIBRARY_VERSION } from '../../../../../packages/forge/src/fx/library';
import type { FxLibrary } from '../../../../../packages/shared/src/contracts/fx';
import { installFingerprint } from './decals';
import type { JobEnv } from './executors';
import type { AssetService } from './service';

export const FX_DIR = 'fx';

/** What the fx worker gets (JobEnv + the fingerprint stamped into the library). */
export interface FxBuildEnv extends JobEnv {
  fingerprint?: string;
}

export type FxLibraryState = 'fresh' | 'stale' | 'missing';

export function readFxLibraryHeader(cacheDir: string): FxLibrary | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cacheDir, FX_DIR, FX_LIBRARY_FILE), 'utf8'));
    return j && j.format === 'r6-fx' && Array.isArray(j.sprites) ? (j as FxLibrary) : undefined;
  } catch {
    return undefined;
  }
}

/** Freshness of the cached library against the current builder version, install and texture tier. */
export function fxLibraryState(
  cacheDir: string,
  want: { fingerprint?: string; textureTier?: number },
): FxLibraryState {
  const lib = readFxLibraryHeader(cacheDir);
  if (!lib) return 'missing';
  if (lib.version !== FX_LIBRARY_VERSION) return 'stale';
  if (want.fingerprint !== undefined && lib.fingerprint !== want.fingerprint) return 'stale';
  if (want.textureTier !== undefined && lib.textureTier !== want.textureTier) return 'stale';
  if (!fs.existsSync(path.join(cacheDir, FX_DIR, lib.atlas.uri))) return 'stale';
  return 'fresh';
}

export interface FxLibraryDeps {
  mock: boolean;
  cacheDir(): string;
  canExtract(): ReturnType<AssetService['canExtract']>;
  /** The forge index in the cache is fresh (the worker opens it read-only, without refreshing). */
  indexFresh(): Promise<boolean>;
  /** Install fingerprint (asset-service format); undefined when the install can't be listed. */
  fingerprint(gameDir: string): string | undefined;
  /** Build in the fx worker; resolves with the library stats. */
  build(env: FxBuildEnv): Promise<unknown>;
  log(msg: string): void;
}

export class FxLibraryService {
  private inflight: Promise<boolean> | null = null;
  private failures = 0;
  lastError?: string;

  constructor(private readonly d: FxLibraryDeps) {}

  /** Make sure a fresh library exists (deduped; never throws). Mock: nothing to build. */
  ensure(): Promise<boolean> {
    this.inflight ??= this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async run(): Promise<boolean> {
    if (this.d.mock) return true;
    const cacheDir = this.d.cacheDir();
    try {
      const can = await this.d.canExtract();
      if (!can.ok) return false;
      const fingerprint = this.d.fingerprint(can.env.gameDir);
      const st = fxLibraryState(cacheDir, { fingerprint, textureTier: can.env.textureTier });
      if (st === 'fresh') return true;
      if (this.failures >= 3) return false; // a broken install: don't retry on every map
      if (!(await this.d.indexFresh())) {
        this.d.log('fx: forge index not fresh yet, sprite library build deferred');
        return false;
      }
      const t0 = Date.now();
      const stats = await this.d.build({ ...can.env, fingerprint });
      this.failures = 0;
      this.lastError = undefined;
      this.d.log(`fx: sprite library built (${st}) in ${Date.now() - t0} ms ${JSON.stringify(stats)}`);
      return true;
    } catch (e) {
      this.failures++;
      this.lastError = e instanceof Error ? e.message : String(e);
      this.d.log(`fx: sprite library build failed: ${this.lastError}`);
      return false;
    }
  }
}

/** The pieces of the asset module the fx library needs (a subset of `registerAssets`' locals). */
export interface FxLibraryHost {
  mock: boolean;
  cacheDir(): string;
  service: Pick<AssetService, 'canExtract' | 'indexInfo'>;
  /** Runs `build` in the fx worker (`WorkerClient('fx', createFxWorker).call('build', [env])`). */
  build(env: FxBuildEnv): Promise<unknown>;
  log(msg: string): void;
}

/**
 * The exported job: an `FxLibraryService` wired like the decal library. `registerAssets` calls
 * `ensure()` after each `ensureMapScene` and once 5 s after start (not under e2e).
 */
export function createFxLibrary(h: FxLibraryHost): FxLibraryService {
  return new FxLibraryService({
    mock: h.mock,
    cacheDir: h.cacheDir,
    canExtract: () => h.service.canExtract(),
    indexFresh: async () => (await h.service.indexInfo()).state === 'fresh',
    fingerprint: installFingerprint,
    build: h.build,
    log: h.log,
  });
}
