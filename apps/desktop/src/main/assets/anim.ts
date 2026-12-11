/**
 * Animation library (unit 45): `<cacheDir>/anims/` (library.json + clips.bin, format in @r6/shared
 * contracts/animation.ts), built once per install by the animation worker (`anim.worker.ts`: openForge +
 * the forge animation module) and served to the renderer through r6asset:// (`animLibraryUrl()`).
 *
 * Its own cached asset beside the job kinds (no JobKind), like the decal library: `ensure()` returns at once
 * when the library is fresh (same builder version and install fingerprint) and otherwise builds it in the
 * background (~0.2 s from a fresh index), deduplicated. Unit 92: the renderer's round load waits for it
 * through `assets:ensureAnimLibrary` (resolves with `reason` when there is none) before reading the URL.
 * Under R6_MOCK a small procedural library is written instead (`animMock.ts`).
 *
 * Wiring (coordinator, apps/desktop/src/main/assets/index.ts): see docs/units/45-animations.md
 * "Integration needs".
 */
import fs from 'node:fs';
import path from 'node:path';
import { ANIM_LIBRARY_FILE, ANIM_LIBRARY_VERSION } from '@r6/forge';
import {
  ANIM_LIBRARY_DIR,
  type AnimLibrary,
  type AnimLibraryEnsure,
  type AssetBuildOptions,
} from '@r6/shared';
import { writeMockAnimLibrary } from './animMock';
import type { JobEnv } from './executors';
import type { AssetService } from './service';

/** What the animation worker gets (JobEnv + the fingerprint and game build stamped into the library). */
export interface AnimBuildEnv extends JobEnv {
  fingerprint?: string;
  /** Unit 123: build code of the install (`library.gameBuild`, and in the error messages). */
  gameBuild?: string;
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

/**
 * Freshness of the cached library against the builder version and the install. Unit 123: a game library
 * without locomotion is stale too (Y11S4 libraries built before its clip layout was known are empty), so it is
 * built again rather than served; the service's failure cap bounds the retries.
 */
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
  if (!lib.locomotion?.length) return 'stale';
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
  /** Unit 123: build code of the install, for the library and the error messages (undefined: unknown). */
  gameBuild?(): Promise<string | undefined>;
  log(msg: string): void;
}

/** Unit 123: why a built library can't serve a real round (missing sections, the game build, the warnings). */
export function incompleteMessage(lib: AnimLibrary | undefined, gameBuild?: string): string {
  const build = gameBuild ?? lib?.gameBuild;
  const at = build ? ` for game build ${build}` : '';
  if (!lib) return `library unreadable after the build${at}`;
  const w = lib.warnings?.length ? `: ${lib.warnings.join('; ')}` : '';
  return `library built without locomotion${at} (${lib.clips.length} clips)${w}`;
}

export class AnimLibraryService {
  private inflight: Promise<boolean> | null = null;
  private failures = 0;
  lastError?: string;
  /** Why the last `ensure()` resolved false (unit 92: the loading screen shows it). */
  reason?: string;

  constructor(private readonly d: AnimLibraryDeps) {}

  /**
   * Unit 123: one line for the diagnostics report: why there is no library, or the cached library's game build,
   * clip count and warnings.
   */
  describe(): string {
    if (this.reason) return `unavailable: ${this.reason}`;
    const lib = readAnimLibraryHeader(this.d.cacheDir());
    if (!lib) return 'not built';
    const w = lib.warnings?.length ? `; ${lib.warnings.join('; ')}` : '';
    return `v${lib.version}${lib.gameBuild ? ` from game build ${lib.gameBuild}` : ''}, ${lib.clips.length} clips, ${lib.locomotion?.length ?? 0} locomotion cycles${w}`;
  }

  /** Make sure a fresh library exists (deduped; never throws). */
  ensure(): Promise<boolean> {
    this.inflight ??= this.run().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async run(): Promise<boolean> {
    const cacheDir = this.d.cacheDir();
    const no = (reason: string) => {
      this.reason = reason;
      return false;
    };
    this.reason = undefined;
    try {
      if (this.d.mock) {
        if (animLibraryState(cacheDir, { mock: true }) !== 'fresh') writeMockAnimLibrary(cacheDir);
        return true;
      }
      const can = await this.d.canExtract();
      // unit 92: no install to build from, but a library of this builder version is in the cache: serve it
      if (!can.ok) return animLibraryState(cacheDir, {}) === 'fresh' || no(`cannot extract (${can.reason})`);
      const fingerprint = this.d.fingerprint(can.env.gameDir);
      const st = animLibraryState(cacheDir, { fingerprint });
      if (st === 'fresh') return true;
      // a broken install: don't retry on every round
      if (this.failures >= 3) return no(`build failed: ${this.lastError ?? 'unknown error'}`);
      if (!(await this.d.indexFresh())) {
        this.d.log('anims: forge index not fresh yet, library build deferred');
        return no('forge index not built yet');
      }
      const t0 = Date.now();
      const gameBuild = await this.d.gameBuild?.().catch(() => undefined);
      const stats = await this.d.build({ ...can.env, fingerprint, ...(gameBuild ? { gameBuild } : {}) });
      // unit 123: a library without locomotion can't play a real round: a failure that says what is missing
      const built = readAnimLibraryHeader(cacheDir);
      if (!built?.locomotion?.length) throw new Error(incompleteMessage(built, gameBuild));
      this.failures = 0;
      this.lastError = undefined;
      this.d.log(`anims: library built (${st}) in ${Date.now() - t0} ms ${JSON.stringify(stats)}`);
      return true;
    } catch (e) {
      this.failures++;
      this.lastError = e instanceof Error ? e.message : String(e);
      this.d.log(`anims: library build failed: ${this.lastError}`);
      return no(`build failed: ${this.lastError}`);
    }
  }
}

/** Build + reason pairs whose fallback to the live library was logged this session. */
const fallbacksLogged = new Set<string>();

export interface RoundAnimDeps {
  /** The canonical build of a request: undefined = the live install, null = a malformed key. */
  buildOf(opts?: AssetBuildOptions): Promise<string | undefined | null>;
  /** Ensure one build's library (undefined = the live install's); never throws. */
  ensure(buildKey: string | undefined): Promise<{ ready: boolean; reason?: string }>;
  log(msg: string): void;
}

/**
 * Unit 145: `assets:ensureAnimLibrary` for a round. A round of another game build reads that build's own library
 * (its clips match its skeletons and its melee / death sets); `ensureCharacters` already started its build, this
 * joins it. When that build has none (it can't be built, it failed, its index is not ready yet), the live
 * install's library is served with the reason in `fallback`, logged once per build and reason.
 */
export async function ensureRoundAnimLibrary(
  opts: AssetBuildOptions | undefined,
  d: RoundAnimDeps,
  logged: Set<string> = fallbacksLogged,
): Promise<AnimLibraryEnsure> {
  let key: string | undefined | null;
  try {
    key = await d.buildOf(opts && typeof opts === 'object' ? opts : undefined);
  } catch {
    key = null;
  }
  let fallback: string | undefined;
  if (key === null) fallback = `unknown game build ${String(opts?.buildKey)}`;
  else if (key) {
    const own = await d.ensure(key);
    if (own.ready) return { ready: true, buildKey: key };
    fallback = own.reason ?? 'not built';
  }
  if (fallback !== undefined) {
    const once = `${key ?? opts?.buildKey}|${fallback}`;
    if (!logged.has(once)) {
      logged.add(once);
      d.log(
        `anims: build ${key ?? opts?.buildKey} library unavailable (${fallback}), using the live install's`,
      );
    }
  }
  const live = await d.ensure(undefined);
  const out: AnimLibraryEnsure = live.ready
    ? { ready: true }
    : { ready: false, reason: live.reason ?? 'not built' };
  if (fallback !== undefined) out.fallback = fallback;
  return out;
}
