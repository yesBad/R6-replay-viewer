/**
 * Animation library (unit 45): `<cacheDir>/anims/` (library.json + clips.bin, format in @r6/shared
 * contracts/animation.ts), built once per install by the animation worker (`anim.worker.ts`: openForge +
 * the forge animation module) and served to the renderer through r6asset:// (`animLibraryUrl()`).
 *
 * Its own cached asset beside the job kinds (no IPC / JobKind change), like the decal library: `ensure()`
 * returns at once when the library is fresh (same builder version and install fingerprint) and otherwise
 * builds it in the background (~0.2 s from a fresh index). The renderer retries the URL until it appears.
 * Under R6_MOCK a small procedural library is written instead (`animMock.ts`).
 *
 * Wiring (coordinator, apps/desktop/src/main/assets/index.ts): see docs/units/45-animations.md
 * "Integration needs".
 */
import fs from 'node:fs';
import path from 'node:path';
// TODO(integration): '@r6/forge' / '@r6/shared' once the indexes export the animation module / contract.
import { ANIM_LIBRARY_FILE, ANIM_LIBRARY_VERSION } from '../../../../../packages/forge/src/animation/library';
import { ANIM_LIBRARY_DIR, type AnimLibrary } from '../../../../../packages/shared/src/contracts/animation';
import { writeMockAnimLibrary } from './animMock';
import type { JobEnv } from './executors';
import type { AssetService } from './service';

/** What the animation worker gets (JobEnv + the fingerprint stamped into the library). */
export interface AnimBuildEnv extends JobEnv {
  fingerprint?: string;
}

export type AnimLibraryState = 'fresh' | 'stale' | 'missing';

export function readAnimLibraryHeader(cacheDir: string): AnimLibrary | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cacheDir, ANIM_LIBRARY_DIR, ANIM_LIBRARY_FILE), 'utf8'));
    return j && j.format === 'r6-anims' && Array.isArray(j.clips) ? (j as AnimLibrary) : undefined;
  } catch {
    return undefined;
  }
}

/** Freshness of the cached library against the builder version and the install. */
export function animLibraryState(
  cacheDir: string,
  want: { mock?: boolean; fingerprint?: string },
): AnimLibraryState {
  const lib = readAnimLibraryHeader(cacheDir);
  if (!lib) return 'missing';
  if (!fs.existsSync(path.join(cacheDir, ANIM_LIBRARY_DIR, lib.bin))) return 'missing';
  if (!!lib.mock !== !!want.mock) return 'stale';
  if (want.mock) return 'fresh';
  if (lib.version !== ANIM_LIBRARY_VERSION) return 'stale';
  if (want.fingerprint !== undefined && lib.fingerprint !== want.fingerprint) return 'stale';
  return 'fresh';
}

export interface AnimLibraryDeps {
  mock: boolean;
  cacheDir(): string;
  canExtract(): ReturnType<AssetService['canExtract']>;
  /** The forge index in the cache is fresh (the worker opens it read-only, without refreshing). */
  indexFresh(): Promise<boolean>;
  /** Install fingerprint (asset-service format); undefined when the install can't be listed. */
  fingerprint(gameDir: string): string | undefined;
  /** Build in the animation worker; resolves with the library stats. */
  build(env: AnimBuildEnv): Promise<unknown>;
  log(msg: string): void;
}

export class AnimLibraryService {
  private inflight: Promise<boolean> | null = null;
  private failures = 0;
  lastError?: string;

  constructor(private readonly d: AnimLibraryDeps) {}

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
        if (animLibraryState(cacheDir, { mock: true }) !== 'fresh') writeMockAnimLibrary(cacheDir);
        return true;
      }
      const can = await this.d.canExtract();
      if (!can.ok) return false;
      const fingerprint = this.d.fingerprint(can.env.gameDir);
      const st = animLibraryState(cacheDir, { fingerprint });
      if (st === 'fresh') return true;
      if (this.failures >= 3) return false; // a broken install: don't retry on every round
      if (!(await this.d.indexFresh())) {
        this.d.log('anims: forge index not fresh yet, library build deferred');
        return false;
      }
      const t0 = Date.now();
      const stats = await this.d.build({ ...can.env, fingerprint });
      this.failures = 0;
      this.lastError = undefined;
      this.d.log(`anims: library built (${st}) in ${Date.now() - t0} ms ${JSON.stringify(stats)}`);
      return true;
    } catch (e) {
      this.failures++;
      this.lastError = e instanceof Error ? e.message : String(e);
      this.d.log(`anims: library build failed: ${this.lastError}`);
      return false;
    }
  }
}
