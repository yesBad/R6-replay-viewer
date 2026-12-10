/**
 * Asset service (unit 19): owns the asset cache dir and every extraction job.
 *
 *  - Oodle: discovery (sizes/versions + static PE check), validation by loading, effective DLL for jobs
 *  - forge index: `<cache>/index/forge-index.bin`, freshness from its header vs the install's forges,
 *    (re)built by an `index` job in the extract worker; dev runs may seed it from R6_FORGE_INDEX
 *  - jobs: ui, mapScene per worldId, characters per heroName list, gadgets per spawn resource uid list
 *    (unit 36), sound (media index + soundmap) —
 *    queued (priority, dedupe, index dependency), progress → `assets:progress`, cancel, errors, retry
 *  - on-demand: ensureMapScene / ensureCharacters / getSoundMap / getManifest wait for (or trigger) the
 *    build and return null when the asset can't be produced
 *  - cache: validity stamps (install fingerprint + texture tier), sizes, clearing
 *  - game builds (unit 77): every request may name a `buildKey`; omitted / `live` is the detected install with
 *    the cache layout above, unchanged. Any other build (`ctx.use('builds').list()`) reads its own `gameDir`
 *    and has its own cache under `<cache>/builds/<key>/` (own forge index, scenes, characters, …), its own jobs
 *    (dedupe `kind:build:key`, chained behind that build's index) and its own status (`AssetStatus.builds`).
 *    See ./builds.ts and docs/units/77-asset-per-build.md.
 * Under R6_MOCK the mock MapScene / characters are written directly (as before) and jobs run on a mock
 * executor that simulates progress.
 *
 * Demand tokens (unit 97, ./demand.ts): `ensure*` requests tagged `opts.demand` hold the jobs they wait for until
 * `releaseDemand(token)` (the player closed). A job every holder released is "abandoned": queued, it is cancelled
 * (re-opening queues it again; nothing was built yet); running, it drops to warm-up priority and finishes as
 * cache warm-up, unless the next replay asks for another asset of the same kind (another map, other operators)
 * before it reached its last phases (`preemptAbandoned`): then it is cancelled. Index jobs, untagged requests and
 * user / warm-up jobs are never touched. See docs/units/97-cancel-load.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { oodleTooOld, parseWorldMissing, retrySkipped, worldPackageForges } from '@r6/forge';
import {
  type AssetBuildOptions,
  type AssetBuildStatus,
  type AssetManifest,
  type AssetStatus,
  type AttachmentRef,
  attachmentUrl,
  buildCacheUrl,
  type CharacterRef,
  createMockSoundMap,
  type DeepPartial,
  type ExtractionProgress,
  type GadgetRef,
  type GameBuild,
  type IpcEventMap,
  type JobKind,
  type JobRequest,
  type JobState,
  LIVE_BUILD_KEY,
  type MapSceneRef,
  MOCK_WORLD_ID,
  type OodleCandidate,
  type Settings,
  type SoundMap,
} from '@r6/shared';
import {
  type AttachHost,
  attachmentKeyOf,
  attachmentKeys,
  attachmentStates,
  ensureAttachmentsWith,
} from './attach';
import {
  buildCacheDir,
  describeAsset,
  isDir,
  listBuildCacheKeys,
  MissingBuildFilesError,
  missingScopes,
  normalizeBuildKey,
  relocateManifests,
  safeBuildKey,
  sameDir,
} from './builds';
import {
  type AssetStamp,
  assetDir,
  assetMainFile,
  assetState,
  CLEARABLE,
  type ClearableDir,
  cacheBytesByKind,
  dirBytes,
  dirJobKind,
  exists,
  type ForgeStat,
  type Freshness,
  fingerprintOf,
  forgeEntries,
  INDEX_REL,
  incompleteIndexForges,
  isU64,
  listForgeStats,
  listKeys,
  lookupIndexUid,
  mtimeOf,
  READ_FAILURES,
  readIndexHeader,
  removeDir,
  removeStamp,
  seedIndexFile,
  staleForgeNames,
  writeStamp,
} from './cache';
import { DemandTracker } from './demand';
import type { ExtractExecutor, JobEnv } from './executors';
import {
  dedupeKey,
  JobCancelledError,
  type JobHandle,
  type JobRecord,
  JobRunner,
  type JobRunnerOptions,
  type RunnableJob,
} from './jobRunner';
import { writeMockCharacter, writeMockGadget, writeMockMapScene } from './mock';
import type { OodleBackend, OodleProbe } from './oodle';
import { oodleVersionOf, precheckWorld, worldFailureMessage } from './world';

export const PRIORITY = { demand: 20, user: 10, warmup: 0 } as const;
/**
 * On-demand order between kinds (the queue never preempts a running job): the map a viewer is waiting
 * for first, then the round's characters, the sound map, and UI art (fonts/icons) last.
 */
const DEMAND_BOOST: Record<JobKind, number> = {
  mapScene: 4,
  characters: 3,
  gadgets: 2.5,
  attachments: 2.5,
  sound: 2,
  ui: 1,
  index: 0,
};
const demand = (kind: JobKind) => PRIORITY.demand + DEMAND_BOOST[kind];
/** Fingerprint no stamp carries: the freshness of a build that cannot be read. */
const UNAVAILABLE = 'unavailable';
const OODLE_RETRY_MS = 30_000;
/** Kinds the loading screen waits for, and the kinds that yield to them (`preemptWarmup`). */
const YIELDS_TO: ReadonlySet<JobKind> = new Set(['mapScene', 'characters', 'gadgets', 'attachments']);
const WARMUP_KINDS: ReadonlySet<JobKind> = new Set(['ui', 'sound']);
/** Map scene phases that write the output (pack, bake, validate): an abandoned map build this far finishes. */
const MAP_FINAL_PHASES: ReadonlySet<string> = new Set(['pack', 'emissive-bake', 'validate', 'done']);

/**
 * Whether an abandoned running job is close enough to done that finishing it (as cache warm-up) beats
 * restarting it later: a map build in its writing phases, any other job 60 % through its counted work
 * (characters, gadgets, attachments count operators / models).
 */
function nearlyDone(job: JobRecord): boolean {
  if (job.kind === 'mapScene') return MAP_FINAL_PHASES.has(job.phase);
  return job.total > 0 && job.done / job.total >= 0.6;
}

const JOB_KINDS: ReadonlySet<JobKind> = new Set([
  'index',
  'ui',
  'mapScene',
  'characters',
  'gadgets',
  'attachments',
  'sound',
]);
/** Kinds whose job key is a comma-separated list of asset keys (one output dir + stamp each). */
const MULTI_KEY: ReadonlySet<JobKind> = new Set(['characters', 'gadgets', 'attachments']);

/** The demand token of a request (unit 97), when it is a usable string. */
function demandToken(opts: AssetBuildOptions | undefined): string | undefined {
  const t = opts?.demand;
  return typeof t === 'string' && t ? t : undefined;
}

/** Spawn resource uids as cache keys: canonical decimal (no leading zeros), never '0' (map objects). */
function gadgetKeys(list: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const u of list) if (isU64(u) && /[1-9]/.test(u)) out.add(BigInt(u).toString());
  return [...out];
}

export interface AssetServiceDeps {
  mock: boolean;
  /** Queue index/ui/sound in the background shortly after start (real mode, autoExtract). */
  warmup?: boolean;
  warmupDelayMs?: number;
  cacheDir(): string;
  settings: { get(): Settings; update(patch: DeepPartial<Settings>): Promise<Settings> };
  /** Siege install dir (install service), undefined when not found. */
  detectGameDir(): Promise<string | undefined>;
  /**
   * Every game build the app can read (unit 76 `ctx.use('builds').list()`): resolves the `buildKey` of a request
   * to its `gameDir`. Omitted = only the live install exists (a request for any other build fails).
   */
  listBuilds?(): Promise<GameBuild[]>;
  executor: ExtractExecutor;
  oodle: OodleBackend;
  emit<E extends 'assets:progress' | 'assets:status'>(event: E, payload: IpcEventMap[E]): void;
  log(msg: string, ...rest: unknown[]): void;
  /** Dev: seed the cache's forge index from this file when the cache has none (R6_FORGE_INDEX). */
  devIndexPath?: string;
  /**
   * Builder code version per asset kind (@r6/forge `assetCodeVersion`). Stamped on every build; a
   * cached asset from another version is stale, so decoder changes reach existing caches.
   */
  codeVersion?(kind: JobKind): string | undefined;
  /** After a failed on-demand build, don't retry it automatically for this long (default 60 s). */
  failureCooldownMs?: number;
  /** How long the install's forge listing (fingerprint / index freshness) is reused (default 10 s). */
  installCacheMs?: number;
  runner?: Partial<Omit<JobRunnerOptions, 'executor' | 'onProgress' | 'onStateChange'>>;
  statusDebounceMs?: number;
  /**
   * e2e under R6_MOCK (unit 92): `job` runs a mock characters job (with progress) before the mock characters
   * are written (R6_MOCK_CHARACTERS_MS); `broken` gives the first n heroes (sorted) a body GLB that fails to
   * load (R6_MOCK_CHARACTER_FAIL).
   */
  mockCharacters?: { job?: boolean; broken?: number };
}

export interface ResolvedOodle {
  path?: string;
  source?: OodleCandidate['source'];
  version?: number;
  size?: number;
  ok: boolean;
  error?: string;
}

export interface IndexInfo {
  state: 'fresh' | 'stale' | 'missing';
  path: string;
  entries?: number;
  builtAt?: string;
  staleForges?: number;
  /**
   * Forges whose walk could not decode some TOCs (unit 108): their resources are missing from the index. Such an
   * index is `stale` when the DLL jobs use now differs from the one that walked it (it may read them); with the
   * same DLL it stays `fresh` (re-walking would fail the same way); a map whose World is missing still has its
   * package forge walked again by the worker (`ensureWorldIndexed`), and its failure explains the gaps.
   */
  incomplete?: { forges: number; tables: number; oodle?: string; error?: string };
}

type ExtractCheck = { ok: true; env: JobEnv } | { ok: false; reason: string };

/**
 * Where one game build's assets come from and go to (unit 77). `buildKey` undefined = the live install (also
 * when a requested build is the live install's own folder, so its caches are shared, never duplicated).
 */
export interface BuildScope {
  buildKey?: string;
  /** Asset cache root of the build: `<cacheDir>` (live) or `<cacheDir>/builds/<key>`. */
  cacheDir: string;
  /** Folder holding the build's `.forge` files, when known. */
  gameDir?: string;
  build?: GameBuild;
  /** Why this build cannot be read (unknown key, folder missing). */
  error?: string;
  /**
   * A downloaded build only grows (unit 75 adds a map's forges to it): its assets stay fresh while the forges
   * they were built from are unchanged (`Freshness.forges`), instead of the whole-install fingerprint.
   */
  additive: boolean;
}

/** `AssetService.diagnose`: the asset side of the diagnostics report (unit 108). */
export interface AssetDiagnosis {
  /** `live` or a downloaded build's key. */
  buildKey?: string;
  label: string;
  gameDir?: string;
  /** Why the build cannot be read (unknown key, folder missing). */
  error?: string;
  scopes?: string[];
  forges?: { count: number; bytes: number };
  oodle?: { file?: string; version?: number; source?: string; ok: boolean; error?: string };
  index?: IndexInfo & { forges?: number };
  world?: {
    worldId: string;
    inIndex?: boolean;
    /** Forges of the index that hold the map's package. */
    packageForges: string[];
    precheck?: string;
    cache?: 'fresh' | 'stale' | 'missing';
    job?: { state: string; error?: string; message?: string };
  };
  builds: { key: string; label?: string; source?: string; scopes?: string[]; complete?: boolean }[];
  mock?: boolean;
  /** Unit 123: the last job of this build whose asset reads failed (decompression, I/O), and when. */
  readFailures?: { job: string; message: string; at: number };
}

/** What `onBuildChanged` did. */
export type BuildChangeAction = 'cleared' | 'refreshed' | 'kept';

export class AssetService {
  readonly runner: JobRunner;
  /** Unit 97: which demand tokens wait for which jobs. */
  readonly demand = new DemandTracker();
  private oodleState: { explicit?: string; result: ResolvedOodle; at: number } | undefined;
  private oodleResolving: { explicit?: string; promise: Promise<ResolvedOodle> } | undefined;
  private probes = new Map<string, OodleProbe>();
  /** Forge listing per game dir (fingerprint / index freshness), reused for `installCacheMs`. */
  private forgeCache = new Map<string, { at: number; forges: ForgeStat[]; fingerprint: string }>();
  private failures = new Map<string, number>();
  /** Unit 123: the last job per build whose asset reads failed (see `READ_FAILURES`). */
  private readFailures = new Map<string, { job: string; message: string; at: number }>();
  /** Unit 124: the build error of each attachment key per build (`<build>|<key>` → the job's log line). */
  private attachmentErrors = new Map<string, string>();
  private memo = new Map<string, { mtimeMs: number; size: number; value: unknown }>();
  private sizes: {
    dirty: boolean;
    value?: Record<string, number>;
    computing?: Promise<Record<string, number>>;
  } = { dirty: true };
  /** Total cache bytes per non-live build, valid for one generation of that build (bumped by its jobs / clears). */
  private buildSizes = new Map<string, { gen: number; bytes: number }>();
  private sizeGen = new Map<string, number>();
  private statusTimer: ReturnType<typeof setTimeout> | undefined;
  private warmupTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly d: AssetServiceDeps) {
    this.runner = new JobRunner({
      ...d.runner,
      executor: {
        run: (job, onProgress) => this.runJob(job, onProgress),
        cancel: (job) => d.executor.cancel(job),
      },
      onProgress: (p) => this.d.emit('assets:progress', p),
      onStateChange: (job) => this.onJobState(job),
      onLog: (job, msg) => {
        // unit 123: failed asset reads a job skipped (the extract worker's count), for the diagnostics report
        if (msg.startsWith(READ_FAILURES))
          this.readFailures.set(job.buildKey ?? LIVE_BUILD_KEY, {
            job: `${job.kind}${job.key ? ` ${job.key.slice(0, 40)}` : ''}`,
            message: msg.slice(READ_FAILURES.length).trim(),
            at: Date.now(),
          });
        // unit 124: why one attachment of a batch got no model (`attachment <key>: <error>`)
        if (job.kind === 'attachments') {
          const m = /^attachment (\d+(?:-\d+)?): (.+)$/.exec(msg);
          if (m?.[1] && m[2] && !/^(?:reticle texture|mesh )/.test(m[2]) && this.attachmentErrors.size < 2000)
            this.attachmentErrors.set(`${job.buildKey ?? LIVE_BUILD_KEY}|${m[1]}`, m[2]);
        }
        this.d.log(`[${job.kind}${job.key ? ` ${job.key}` : ''}] ${msg}`);
      },
    });
  }

  // ───────────────────────── lifecycle ─────────────────────────

  start(): void {
    if (this.d.mock) return;
    void this.resolveOodle().catch((e) => this.d.log(`oodle: ${String(e)}`));
    if (this.d.warmup) {
      this.warmupTimer = setTimeout(() => void this.warmup(), this.d.warmupDelayMs ?? 4000);
      this.warmupTimer.unref?.();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.warmupTimer) clearTimeout(this.warmupTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    await this.runner.cancelWhere(() => true);
  }

  /** Background: index, then UI art and the sound map, at the lowest priority. */
  async warmup(): Promise<void> {
    if (this.disposed || this.d.mock || !this.d.settings.get().assets.autoExtract) return;
    const can = await this.canExtract();
    if (!can.ok) {
      this.d.log(`warm-up skipped: ${can.reason}`);
      return;
    }
    if ((await this.indexInfo()).state !== 'fresh') await this.submit({ kind: 'index' }, PRIORITY.warmup);
    const want = await this.freshness('ui');
    for (const kind of ['ui', 'sound'] as const)
      if (assetState(this.cacheDir(), kind, undefined, want) !== 'fresh')
        await this.submit({ kind }, PRIORITY.warmup, { token: undefined });
  }

  // ───────────────────────── paths / install ─────────────────────────

  /** Asset cache root of the live install. */
  cacheDir(): string {
    return this.d.cacheDir();
  }

  /** Forge index file of a build (default: the live install, `<cache>/index/forge-index.bin`). */
  indexPath(buildKey?: string): string {
    return path.join(buildCacheDir(this.cacheDir(), normalizeBuildKey(buildKey)), INDEX_REL);
  }

  private liveScope(gameDir: string | undefined): BuildScope {
    return { cacheDir: this.cacheDir(), gameDir, additive: false };
  }

  /** The builds list (unit 76); [] when unavailable. */
  private async listBuilds(): Promise<GameBuild[]> {
    if (!this.d.listBuilds) return [];
    try {
      return (await this.d.listBuilds()) ?? [];
    } catch (e) {
      this.d.log(`builds: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }

  /** A build's scope from its builds-list entry (no lookups). */
  private scopeOf(key: string, build: GameBuild | undefined): BuildScope {
    const cacheDir = buildCacheDir(this.cacheDir(), key);
    const error = this.d.mock
      ? undefined
      : !build
        ? `game build ${key} not found`
        : !isDir(build.gameDir)
          ? `game build ${key}: its folder is missing (${build.gameDir})`
          : undefined;
    return {
      buildKey: key,
      cacheDir,
      gameDir: build?.gameDir,
      build,
      error,
      additive: build?.source === 'depot',
    };
  }

  /**
   * Resolve a request's build: omitted / `live` → the detected install; any other key → its entry in the builds
   * list (a build whose folder is the live install's is the live install). Throws on a malformed key; an
   * unknown or missing build comes back with `error` set.
   */
  async scope(buildKey?: string): Promise<BuildScope> {
    const key = normalizeBuildKey(buildKey);
    if (!key) return this.liveScope(this.d.mock ? undefined : await this.d.detectGameDir());
    if (this.d.mock) return this.scopeOf(key, undefined);
    const build = (await this.listBuilds()).find((b) => b.key === key);
    if (build && build.source !== 'depot') {
      const live = await this.d.detectGameDir();
      if (sameDir(build.gameDir, live)) return this.liveScope(live);
    }
    return this.scopeOf(key, build);
  }

  private async forgeStats(
    gameDir: string | undefined,
  ): Promise<{ forges: ForgeStat[]; fingerprint: string } | undefined> {
    if (!gameDir) return undefined;
    const c = this.forgeCache.get(gameDir);
    if (c && Date.now() - c.at < (this.d.installCacheMs ?? 10_000)) return c;
    const forges = listForgeStats(gameDir);
    const entry = { at: Date.now(), forges, fingerprint: fingerprintOf(forges) };
    this.forgeCache.set(gameDir, entry);
    return entry;
  }

  private async freshness(kind: JobKind, scope?: BuildScope): Promise<Freshness> {
    if (this.d.mock) return {};
    // a build that cannot be read (unknown, folder gone): its cached assets are stale — still served, like a
    // live asset that cannot be rebuilt, but never reported as up to date
    if (scope?.error) return { fingerprint: UNAVAILABLE };
    const gameDir = scope ? scope.gameDir : await this.d.detectGameDir();
    const stats = await this.forgeStats(gameDir);
    const tiered =
      kind === 'mapScene' || kind === 'characters' || kind === 'gadgets' || kind === 'attachments';
    const additive = !!scope?.additive && !!stats;
    return {
      fingerprint: additive ? undefined : stats?.fingerprint,
      forges: additive ? stats?.forges : undefined,
      textureTier: tiered ? this.d.settings.get().assets.textureTier : undefined,
      code: this.d.codeVersion?.(kind),
    };
  }

  /**
   * Persistent forge index state of a build (header only; the live install's seeds from the dev index when
   * the cache has none). A downloaded build's index is stale whenever its forge list changed (a map was added),
   * so its next index job is an incremental update.
   */
  async indexInfo(buildKey?: string): Promise<IndexInfo> {
    return this.indexInfoOf(await this.scope(buildKey));
  }

  private async indexInfoOf(scope: BuildScope): Promise<IndexInfo> {
    const file = path.join(scope.cacheDir, INDEX_REL);
    if (!this.d.mock && !scope.buildKey) {
      try {
        if (seedIndexFile(file, this.d.devIndexPath))
          this.d.log(`forge index seeded from ${this.d.devIndexPath}`);
      } catch (e) {
        this.d.log(`forge index seed failed: ${String(e)}`);
      }
    }
    const h = readIndexHeader(file);
    if (!h) return { state: 'missing', path: file };
    const cur = await this.forgeStats(scope.gameDir);
    const stale = cur ? staleForgeNames(h, cur.forges).length : 0;
    const inc = incompleteIndexForges(h);
    const incomplete = inc.tables
      ? {
          forges: inc.forges.length,
          tables: inc.tables,
          oodle: h.oodle,
          error: inc.forges.find((f) => f.skipError)?.skipError,
        }
      : undefined;
    // a lossy index walked with another DLL than the current one: walk it again (the same rule as forge's
    // `staleForges`; with the same DLL it stays fresh, its gaps are explained when a map needs them)
    const otherDll = !!incomplete && retrySkipped(h.oodle, this.currentOodleName());
    return {
      state: stale || otherDll ? 'stale' : 'fresh',
      path: file,
      entries: h.entries,
      builtAt: h.builtAt,
      staleForges: stale || undefined,
      ...(incomplete ? { incomplete } : {}),
    };
  }

  // ───────────────────────── Oodle ─────────────────────────

  /** File name of the DLL jobs use now (resolved earlier; undefined before that or when there is none). */
  private currentOodleName(): string | undefined {
    const r = this.oodleState?.result;
    return r?.ok && r.path ? path.basename(r.path) : undefined;
  }

  private explicitOodle(): string | undefined {
    return this.d.settings.get().assets.oodlePath || undefined;
  }

  private async probe(file: string): Promise<OodleProbe> {
    const hit = this.probes.get(file.toLowerCase());
    if (hit) return hit;
    const p = await this.d.oodle.probe(file);
    this.probes.set(file.toLowerCase(), p);
    return p;
  }

  /**
   * Effective DLL for jobs: the configured path if it validates, else the best validating candidate.
   * A good result is reused while its file exists; a failure is retried after 30 s (a game providing a
   * DLL may have been installed meanwhile).
   */
  async resolveOodle(force = false): Promise<ResolvedOodle> {
    if (this.d.mock) return { ok: false, error: 'mock mode' };
    const explicit = this.explicitOodle();
    const cached = this.oodleState;
    if (!force && cached && cached.explicit === explicit) {
      const r = cached.result;
      const valid = r.ok ? !!r.path && exists(r.path) : Date.now() - cached.at < OODLE_RETRY_MS;
      if (valid) return r;
      force = true;
    }
    if (!force && this.oodleResolving && this.oodleResolving.explicit === explicit)
      return this.oodleResolving.promise;
    if (force) this.probes.clear();
    const promise = (async (): Promise<ResolvedOodle> => {
      let firstBad: ResolvedOodle | undefined;
      for (const deep of [false, true]) {
        const cands = await this.d.oodle.find({ explicit, deep });
        for (const c of cands.slice(0, 8)) {
          // unit 108: a DLL older than Oodle 2.6 loads fine but cannot decode a single Leviathan chunk
          const tooOld = oodleTooOld(c.version);
          if (tooOld) {
            firstBad ??= {
              path: c.path,
              source: c.source,
              version: c.version,
              size: c.size,
              ok: false,
              error: tooOld,
            };
            continue;
          }
          // probe = static PE check first (no load when that fails), then koffi load
          const p = await this.probe(c.path);
          if (p.ok) {
            const explicitBad =
              c.source !== 'settings' && firstBad?.source === 'settings' ? firstBad : undefined;
            return {
              path: c.path,
              source: c.source,
              version: c.version ?? p.version,
              size: c.size ?? p.size,
              ok: true,
              error: explicitBad
                ? `configured DLL unusable (${explicitBad.error}); using ${c.source}`
                : undefined,
            };
          }
          firstBad ??= {
            path: c.path,
            source: c.source,
            version: c.version,
            size: c.size,
            ok: false,
            error: p.error ?? 'unusable DLL',
          };
        }
      }
      return (
        firstBad ?? {
          ok: false,
          error: 'No Oodle DLL (oo2core_*_win64.dll) found — set its path in Settings › Assets',
        }
      );
    })();
    this.oodleResolving = { explicit, promise };
    try {
      const result = await promise;
      this.oodleState = { explicit, result, at: Date.now() };
      return result;
    } finally {
      if (this.oodleResolving?.promise === promise) this.oodleResolving = undefined;
    }
  }

  /** Full (deep) search; also re-resolves the effective DLL so a newly found one is used right away. */
  async findOodle(): Promise<OodleCandidate[]> {
    if (this.d.mock) return [];
    const cands = await this.d.oodle.find({ explicit: this.explicitOodle(), deep: true });
    const before = this.oodleState?.result.path;
    const resolved = await this.resolveOodle(true);
    if (resolved.path !== before) {
      this.failures.clear();
      this.scheduleStatus();
    }
    return cands.map((c) => {
      const p = this.probes.get(c.path.toLowerCase());
      return p ? { ...c, ok: p.ok } : c;
    });
  }

  async setOodlePath(p: string | null): Promise<AssetStatus> {
    const file = p?.trim() || '';
    if (file && !this.d.mock) {
      const tooOld = oodleTooOld(oodleVersionOf(file));
      if (tooOld) throw new Error(`Not a usable Oodle DLL (${tooOld}): ${file}`);
      this.probes.delete(file.toLowerCase());
      const probe = await this.probe(file);
      if (!probe.ok) throw new Error(`Not a usable Oodle DLL (${probe.error ?? 'unknown error'}): ${file}`);
    }
    // '' clears (settings merge ignores undefined)
    await this.d.settings.update({ assets: { oodlePath: file } });
    this.oodleState = undefined;
    this.failures.clear();
    if (!this.d.mock) await this.resolveOodle();
    this.scheduleStatus();
    return this.status();
  }

  /** Whether a build's assets can be extracted now, and the job environment (game dir, index, cache) if so. */
  async canExtract(buildKey?: string): Promise<ExtractCheck> {
    let scope: BuildScope;
    try {
      scope = await this.scope(buildKey);
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
    return this.canExtractIn(scope);
  }

  private async canExtractIn(scope: BuildScope): Promise<ExtractCheck> {
    const cacheDir = scope.cacheDir;
    const indexPath = path.join(cacheDir, INDEX_REL);
    const textureTier = this.d.settings.get().assets.textureTier;
    if (this.d.mock) return { ok: true, env: { gameDir: '', indexPath, cacheDir, textureTier } };
    if (scope.error) return { ok: false, reason: scope.error };
    const gameDir = scope.gameDir;
    if (!gameDir) return { ok: false, reason: 'Rainbow Six Siege install not found' };
    if (scope.buildKey && !(await this.forgeStats(gameDir))?.forges.length)
      return {
        ok: false,
        reason: new MissingBuildFilesError(
          scope.buildKey,
          ['core'],
          `any asset (no .forge files in ${gameDir})`,
        ).message,
      };
    const oodle = await this.resolveOodle();
    if (!oodle.ok || !oodle.path) return { ok: false, reason: oodle.error ?? 'no Oodle DLL' };
    return { ok: true, env: { gameDir, indexPath, oodlePath: oodle.path, cacheDir, textureTier } };
  }

  // ───────────────────────── jobs ─────────────────────────

  /** Validate a request coming over IPC. */
  normalizeRequest(req: JobRequest): JobRequest {
    if (!req || !JOB_KINDS.has(req.kind)) throw new Error(`unknown job kind ${String(req?.kind)}`);
    const buildKey = normalizeBuildKey(req.buildKey);
    const r = this.normalizeKind(req);
    // live requests keep their pre-phase-5 shape (no buildKey field)
    return buildKey ? { ...r, buildKey } : r;
  }

  private normalizeKind(req: JobRequest): JobRequest {
    const force = req.force === true || undefined;
    if (req.kind === 'mapScene') {
      if (!isU64(req.key)) throw new Error('mapScene job needs key = worldId (decimal U64)');
      return { kind: 'mapScene', key: req.key, force };
    }
    if (req.kind === 'characters') {
      const heroes = [
        ...new Set(
          String(req.key ?? '')
            .split(',')
            .map((h) => h.trim())
            .filter(Boolean),
        ),
      ];
      if (!heroes.length || !heroes.every(isU64))
        throw new Error('characters job needs key = comma-separated heroName ids');
      return { kind: 'characters', key: heroes.sort().join(','), force };
    }
    if (req.kind === 'gadgets') {
      const raw = String(req.key ?? '')
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);
      const uids = gadgetKeys(raw);
      if (!uids.length || !raw.every((u) => isU64(u) && /[1-9]/.test(u)))
        throw new Error('gadgets job needs key = comma-separated spawn resource uids');
      return { kind: 'gadgets', key: uids.sort().join(','), force };
    }
    if (req.kind === 'attachments') {
      const raw = String(req.key ?? '')
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);
      // unit 85: `<uid>-<skin>` keys build with the replay's equipped skin
      const uids = attachmentKeys(raw);
      if (!uids.length || !raw.every((u) => attachmentKeyOf(u) !== undefined))
        throw new Error('attachments job needs key = comma-separated loadout attachment uids');
      return { kind: 'attachments', key: uids.sort().join(','), force };
    }
    return { kind: req.kind, force };
  }

  /**
   * Queue a job behind its build's index (when that index must be built first). `req.buildKey` must already be
   * canonical (`normalizeRequest`, or a scope's key): undefined for the live install.
   */
  async submit(
    req: JobRequest,
    priority: number,
    holder?: { token: string | undefined },
  ): Promise<JobHandle> {
    let after: string | undefined;
    if (!this.d.mock && req.kind !== 'index') {
      const b = req.buildKey;
      const active = this.runner.findActive('index', undefined, b);
      if (active) after = this.runner.submit(active.req, { priority }).jobId;
      else if ((await this.indexInfo(b)).state !== 'fresh')
        after = this.runner.submit(b ? { kind: 'index', buildKey: b } : { kind: 'index' }, {
          priority,
        }).jobId;
    }
    // unit 97: `holder` waits for the job (undefined token: pinned). A session that closed while this request
    // was on its way boosts nothing and keeps nothing alive: its job is dropped unless someone else waits for it.
    const closed = !!holder && this.demand.isReleased(holder.token);
    const h = this.runner.submit(req, { priority: closed ? PRIORITY.warmup : priority, after });
    if (holder) this.demand.hold(h.jobId, holder.token);
    if (closed) {
      this.settleAbandoned(h.jobId);
      return h;
    }
    // after queueing, so the demanded job is what runs next once the warm-up job has stopped
    if (priority >= PRIORITY.demand && YIELDS_TO.has(req.kind)) {
      this.preemptWarmup(req.kind, priority);
      this.preemptAbandoned(req.kind, h.jobId);
    }
    return h;
  }

  /**
   * Unit 97: a replay asked for a `kind` asset (`jobId`: the job it waits for; none on a cache hit) while the
   * running job is another `kind` job nobody waits for any more (its player closed): another map, other
   * operators. Cancel it, so the new replay's assets do not wait behind it — unless it is `nearlyDone`
   * (finishing beats rebuilding it later). Only the same kind: a request of another kind cannot tell yet whether
   * its replay needs the running job (a map request still on its way may join it), and an index job is shared
   * by every asset of its build.
   */
  private preemptAbandoned(kind: JobKind, jobId?: string): void {
    const run = this.runner.active()[0];
    if (run?.state !== 'running' || run.kind !== kind || run.jobId === jobId) return;
    if (!this.demand.abandoned(run.jobId) || nearlyDone(run) || this.runner.isCancelling(run.jobId)) return;
    if (this.runner.cancel(run.jobId))
      this.d.log(`abandoned ${run.kind} job ${run.jobId} cancelled: the next replay needs another ${kind}`);
  }

  /** Unit 97: an abandoned job is dropped when still queued, and lowered to warm-up priority when running. */
  private settleAbandoned(jobId: string): void {
    const job = this.runner.get(jobId);
    if (!job || job.kind === 'index' || !this.demand.abandoned(jobId)) return;
    if (job.state === 'queued') {
      if (this.runner.cancel(jobId)) this.d.log(`abandoned ${job.kind} job ${jobId} dropped from the queue`);
    } else if (job.state === 'running' && job.priority > PRIORITY.warmup) {
      this.runner.demote(jobId, PRIORITY.warmup);
      this.d.log(`abandoned ${job.kind} job ${jobId} continues as cache warm-up`);
    }
  }

  /**
   * Unit 97: the player session `token` closed. Its jobs that nobody else waits for are dropped when still
   * queued, and lowered to warm-up priority when running (they finish as cache warm-up unless newer demand
   * preempts them, see `preemptAbandoned`). Unknown tokens are a no-op.
   */
  releaseDemand(token: string): void {
    if (typeof token !== 'string' || !token) return;
    for (const jobId of this.demand.release(token)) this.settleAbandoned(jobId);
  }

  /** Unit 97: the renderer reloaded or crashed: every player session it had is gone. */
  releaseAllDemand(): void {
    for (const jobId of this.demand.releaseAll()) this.settleAbandoned(jobId);
  }

  /**
   * A replay is waiting for `kind` (it blocks the loading screen): a running menu-art or sound-map job of
   * lower priority goes back to the queue (same job, waiters keep waiting) so the map / operators build
   * first; sound loads in the background of the loading screen anyway. A job past 60 % of its current
   * phase finishes instead (re-running it would cost more than it saves). Unit 32 measured the open round
   * queued ~15 s behind menu art on a cold first run; a soundmap rebuild queues it ~30 s.
   */
  private preemptWarmup(kind: JobKind, priority: number): void {
    const run = this.runner.active()[0];
    if (run?.state !== 'running' || run.priority >= priority || !WARMUP_KINDS.has(run.kind)) return;
    if (run.total > 0 && run.done / run.total >= 0.6) return;
    if (this.runner.preempt(run.jobId)) this.d.log(`warm-up ${run.kind} job yields to on-demand ${kind}`);
  }

  async startJob(raw: JobRequest): Promise<{ jobId: string }> {
    const norm = this.normalizeRequest(raw);
    const scope = await this.scope(norm.buildKey);
    const can = await this.canExtractIn(scope);
    if (!can.ok) throw new Error(`cannot extract assets: ${can.reason}`);
    const { buildKey: _b, ...rest } = norm;
    const req: JobRequest = scope.buildKey ? { ...rest, buildKey: scope.buildKey } : rest;
    const h = await this.submit(req, PRIORITY.user, { token: undefined }); // pinned: never dropped (unit 97)
    return { jobId: h.jobId };
  }

  cancelJob(jobId: string): void {
    if (typeof jobId === 'string') this.runner.cancel(jobId);
  }

  /**
   * The runner's executor: prepare → extract worker → stamps. Checks the job's abort signal after every
   * await, so a job cancelled before it reached the worker never starts it (nor writes stamps).
   */
  private async runJob(
    run: RunnableJob,
    onProgress: Parameters<ExtractExecutor['run']>[2],
  ): Promise<unknown> {
    const { jobId, req, attempt, signal } = run;
    const live = () => {
      if (signal.aborted) throw new JobCancelledError(jobId);
    };
    // the job's own build: game dir, forge index and cache dir are per job (unit 77)
    const scope = await this.scope(req.buildKey);
    live();
    const can = await this.canExtractIn(scope);
    live();
    if (!can.ok) throw new Error(can.reason);
    const env = can.env;
    if (this.d.mock) return this.d.executor.run(run, env, onProgress);

    // a partial download (core + some maps) without the files this asset needs: say what to download
    if (scope.buildKey && scope.build) {
      const miss = missingScopes(scope.build, req.kind, req.key);
      if (miss.length)
        throw new MissingBuildFilesError(scope.buildKey, miss, describeAsset(req.kind, req.key));
    }

    const cacheDir = env.cacheDir;
    const want = await this.freshness(req.kind, scope);
    live();
    let effective = req;
    if (req.kind === 'index') {
      // always runs in the worker: a fresh index is just loaded + checked (and warms the worker's Forge),
      // a stale one is rebuilt incrementally, a forced one from scratch. The worker caches its Forge per
      // (gameDir, indexPath, oodle), so it must be reset or it would keep serving the old index.
      if (!scope.buildKey) seedIndexFile(env.indexPath, this.d.devIndexPath);
      const info = await this.indexInfoOf(scope);
      live();
      if (req.force && attempt === 1) fs.rmSync(env.indexPath, { force: true });
      if (req.force || info.state !== 'fresh') {
        await this.d.executor.reset();
        live();
      }
    } else if (MULTI_KEY.has(req.kind)) {
      const heroes = (req.key ?? '').split(',').filter(Boolean);
      const todo = req.force
        ? heroes
        : heroes.filter((h) => assetState(cacheDir, req.kind, h, want) !== 'fresh');
      if (!todo.length) {
        onProgress({ phase: 'cached', done: 1, total: 1 });
        return { cached: true };
      }
      effective = { ...req, key: todo.join(',') };
    } else if (!req.force && assetState(cacheDir, req.kind, req.key, want) === 'fresh') {
      onProgress({ phase: 'cached', done: 1, total: 1 });
      return { cached: true };
    }

    // unit 108: a map the build does not have fails here, in words, before any output is touched (its stamp
    // stays); one whose package forge is in the build is indexed again by the worker (`ensureWorldIndexed`)
    const isMap = effective.kind === 'mapScene' && !!effective.key;
    const label = isMap ? await this.buildLabel(scope) : '';
    if (isMap && (await this.indexInfoOf(scope)).state === 'fresh') {
      const pre = precheckWorld(env.indexPath, effective.key as string, { buildLabel: label });
      if (pre.state === 'absent') {
        this.d.log(
          `mapScene ${effective.key}${scope.buildKey ? ` (build ${scope.buildKey})` : ''}: ${pre.message}`,
        );
        throw new Error(pre.message);
      }
    }
    live();

    // outputs of this job: (key, dir, main file, main file's mtime before the run)
    const keys: (string | undefined)[] = MULTI_KEY.has(effective.kind)
      ? (effective.key ?? '').split(',')
      : effective.kind === 'index'
        ? []
        : [effective.key];
    const outputs = keys.map((key) => {
      const main = assetMainFile(cacheDir, effective.kind, key);
      return { key, dir: assetDir(cacheDir, effective.kind, key), main, before: mtimeOf(main) };
    });
    for (const o of outputs) removeStamp(o.dir);
    const written = (o: (typeof outputs)[number]) => {
      const now = mtimeOf(o.main);
      return now !== undefined && now !== o.before;
    };
    /**
     * Builders write live-layout r6asset URLs into some manifests: point every manifest this run wrote at the
     * build's folder — also after a failure or cancel, since an unstamped manifest is still served as stale.
     */
    const relocateWritten = () => {
      if (!scope.buildKey) return;
      for (const o of outputs)
        if (written(o))
          try {
            relocateManifests(o.dir, scope.buildKey);
          } catch (e) {
            this.d.log(`relocate ${o.dir}: ${e instanceof Error ? e.message : String(e)}`);
          }
    };
    /** Stamp the outputs this run (re)wrote — never a leftover file from an older build. */
    const stampWritten = (): number => {
      relocateWritten();
      let n = 0;
      for (const o of outputs) {
        if (!written(o)) continue;
        const s: AssetStamp = {
          v: 1,
          kind: effective.kind,
          key: o.key,
          jobId,
          builtAt: new Date().toISOString(),
          fingerprint: want.fingerprint,
          textureTier: want.textureTier,
          code: want.code,
        };
        if (want.forges) s.forges = forgeEntries(want.forges);
        writeStamp(o.dir, s);
        n++;
      }
      return n;
    };
    live();
    const runOnce = () => this.d.executor.run({ ...run, req: effective }, env, onProgress);
    try {
      let result: unknown;
      try {
        result = await runOnce();
      } catch (e) {
        // the forges changed under the worker's open index (a game update while the app runs): reopen, build again
        if (!isMap || signal.aborted || parseWorldMissing(errorText(e))?.reason !== 'unreadable') throw e;
        this.d.log(
          `mapScene ${effective.key}: ${errorText(e).split('\n')[0]}; reopening the game files once`,
        );
        await this.d.executor.reset();
        live();
        result = await runOnce();
      }
      live();
      if (stampWritten() < outputs.length && !MULTI_KEY.has(effective.kind))
        throw new Error(`${effective.kind} job finished without writing its output`);
      return result;
    } catch (e) {
      // heroes completed before a failure are kept (never after a cancel: the dir may be being cleared)
      if (MULTI_KEY.has(effective.kind) && !signal.aborted && !(e instanceof JobCancelledError))
        stampWritten();
      else relocateWritten();
      throw partialBuildHint(isMap ? this.worldError(e, label, env.indexPath) : e, scope);
    }
  }

  /** Words for a build in messages: its builds-list label (`Steam install · Y11S3 · 10048442`). */
  private async buildLabel(scope: BuildScope): Promise<string> {
    if (scope.build?.label) return scope.build.label;
    if (scope.buildKey) return `game build ${scope.buildKey}`;
    const live = (await this.listBuilds()).find((b) => b.key === LIVE_BUILD_KEY);
    return live?.label ?? 'the game install';
  }

  /**
   * A map scene job's `WorldNotFoundError` from the worker, in words (the job error shows the first line; the
   * technical detail stays in the log). Any other error is returned as it is.
   */
  private worldError(e: unknown, label: string, indexPath: string): unknown {
    if (!(e instanceof Error) || e instanceof JobCancelledError) return e;
    const words = worldFailureMessage(e.message, label, readIndexHeader(indexPath));
    if (!words) return e;
    this.d.log(`mapScene: ${e.message.split('\n').slice(0, 2).join(' ')}`);
    return new Error(words);
  }

  private onJobState(job: JobRecord): void {
    if (job.state === 'done' || job.state === 'error' || job.state === 'cancelled') {
      this.demand.forget(job.jobId);
      this.markDirty(job.buildKey);
      if (job.kind === 'index') this.forgeCache.clear();
      if (job.state === 'done') this.failures.delete(this.failureKey(job.kind, job.key, job.buildKey));
      if (job.state === 'error')
        this.d.log(`job ${job.jobId} ${job.kind}${job.key ? ` ${job.key}` : ''}: ${job.error}`);
    }
    this.scheduleStatus();
  }

  // ───────────────────────── on demand ─────────────────────────

  private failureKey(kind: JobKind, key?: string, buildKey?: string): string {
    return dedupeKey({ kind, key, buildKey });
  }

  private inCooldown(kind: JobKind, key?: string, buildKey?: string): boolean {
    const t = this.failures.get(this.failureKey(kind, key, buildKey));
    return t !== undefined && Date.now() - t < (this.d.failureCooldownMs ?? 60_000);
  }

  /** A request's build scope; null (logged) for a malformed key. */
  private async requestScope(what: string, opts?: AssetBuildOptions): Promise<BuildScope | null> {
    try {
      return await this.scope(opts?.buildKey);
    } catch (e) {
      this.d.log(`${what}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** A job request of a scope's build (live requests keep their pre-phase-5 shape). */
  private req(scope: BuildScope, kind: JobKind, key?: string): JobRequest {
    const r: JobRequest = { kind, key };
    if (scope.buildKey) r.buildKey = scope.buildKey;
    return r;
  }

  /** Active jobs of a kind that read a scope's build. */
  private activeOf(kind: JobKind, scope: BuildScope): JobRecord[] {
    return this.runner.active().filter((j) => j.kind === kind && j.buildKey === scope.buildKey);
  }

  /**
   * Make sure an asset is built (waiting for an active job or starting one). Returns whether its output
   * exists afterwards — a stale build is still served when a rebuild is impossible or fails.
   */
  private async ensureAsset(
    kind: 'ui' | 'sound' | 'mapScene',
    key: string | undefined,
    scope: BuildScope,
    token?: string,
  ): Promise<boolean> {
    const cacheDir = scope.cacheDir;
    const b = scope.buildKey;
    const st = assetState(cacheDir, kind, key, await this.freshness(kind, scope));
    if (st === 'fresh') {
      // the next replay's map is built: a closed session's build of another map need not finish first (unit 97)
      if (token && !this.demand.isReleased(token)) this.preemptAbandoned(kind);
      return true;
    }
    const usable = () => exists(assetMainFile(cacheDir, kind, key));
    // a request of a closed player session (unit 97) starts no work
    if (this.demand.isReleased(token)) return usable();
    if (!this.runner.findActive(kind, key, b)) {
      if (!this.d.settings.get().assets.autoExtract || this.inCooldown(kind, key, b)) return usable();
      const can = await this.canExtractIn(scope);
      if (!can.ok) {
        if (b) this.d.log(`${describeAsset(kind, key)} of build ${b} unavailable: ${can.reason}`);
        return usable();
      }
    }
    try {
      await (await this.submit(this.req(scope, kind, key), demand(kind), { token })).promise;
    } catch (e) {
      if (!(e instanceof JobCancelledError)) {
        this.failures.set(this.failureKey(kind, key, b), Date.now());
        this.d.log(
          `${kind}${key ? ` ${key}` : ''}${b ? ` (build ${b})` : ''} unavailable: ${e instanceof Error ? e.message.split('\n')[0] : e}`,
        );
      }
    }
    return usable();
  }

  /**
   * The MapScene of `worldId` from a game build (`opts.buildKey`, default the live install), building it when
   * needed. A non-live build's ref points into `builds/<key>/mapscene/<worldId>/`.
   */
  async ensureMapScene(worldId: string, opts?: AssetBuildOptions): Promise<MapSceneRef | null> {
    if (!isU64(worldId)) {
      this.d.log(`ensureMapScene: bad worldId ${JSON.stringify(worldId)}`);
      return null;
    }
    const scope = await this.requestScope('ensureMapScene', opts);
    if (!scope) return null;
    const url = (w: string) => buildCacheUrl(scope.buildKey, `mapscene/${w}/manifest.json`);
    if (this.d.mock || worldId === MOCK_WORLD_ID) {
      writeMockMapScene(scope.cacheDir);
      this.markDirty(scope.buildKey);
      return { worldId: MOCK_WORLD_ID, manifestUrl: url(MOCK_WORLD_ID) };
    }
    return (await this.ensureAsset('mapScene', worldId, scope, demandToken(opts)))
      ? { worldId, manifestUrl: url(worldId) }
      : null;
  }

  async ensureCharacters(
    heroIds: string[],
    opts?: AssetBuildOptions,
  ): Promise<Record<string, CharacterRef | null>> {
    const out: Record<string, CharacterRef | null> = {};
    const list = Array.isArray(heroIds) ? heroIds : [];
    const heroes = [...new Set(list.filter(isU64))];
    for (const h of list) if (typeof h === 'string' && !isU64(h)) out[h] = null;
    const scope = await this.requestScope('ensureCharacters', opts);
    if (!scope) {
      for (const h of heroes) out[h] = null;
      return out;
    }
    const cacheDir = scope.cacheDir;
    const b = scope.buildKey;
    const ref = (h: string): CharacterRef => ({
      heroName: h,
      manifestUrl: buildCacheUrl(b, `characters/${h}/manifest.json`),
    });
    if (this.d.mock) {
      const mc = this.d.mockCharacters;
      if (mc?.job && heroes.length) {
        const h = await this.submit(
          this.req(scope, 'characters', [...heroes].sort().join(',')),
          demand('characters'),
        );
        await h.promise.catch(() => undefined);
      }
      const broken = new Set([...heroes].sort().slice(0, mc?.broken ?? 0));
      for (const h of heroes) {
        writeMockCharacter(cacheDir, h, broken.has(h));
        out[h] = ref(h);
      }
      this.markDirty(b);
      return out;
    }
    const want = await this.freshness('characters', scope);
    const missing = heroes.filter((h) => assetState(cacheDir, 'characters', h, want) !== 'fresh');
    const waits: Promise<unknown>[] = [];
    const token = demandToken(opts);
    // every operator built: a closed session's characters job need not finish first (unit 97)
    if (!missing.length && token && !this.demand.isReleased(token)) this.preemptAbandoned('characters');
    // a request of a closed player session (unit 97) starts no work
    if (missing.length && !this.demand.isReleased(token)) {
      // heroes already part of an active characters job of this build: wait for that job
      const covered = new Set<string>();
      for (const j of this.activeOf('characters', scope)) {
        const inJob = (j.key ?? '').split(',');
        if (!missing.some((h) => inJob.includes(h))) continue;
        for (const h of inJob) covered.add(h);
        waits.push(this.join(j.req, demand('characters'), token));
      }
      const todo = missing.filter((h) => !covered.has(h) && !this.inCooldown('characters', h, b));
      if (todo.length && this.d.settings.get().assets.autoExtract && (await this.canExtractIn(scope)).ok) {
        const key = todo.sort().join(',');
        const h = await this.submit(this.req(scope, 'characters', key), demand('characters'), { token });
        waits.push(
          h.promise.catch((e) => {
            if (e instanceof JobCancelledError) return;
            for (const hero of todo)
              if (!exists(assetMainFile(cacheDir, 'characters', hero)))
                this.failures.set(this.failureKey('characters', hero, b), Date.now());
            throw e;
          }),
        );
      }
      await Promise.allSettled(waits);
    }
    for (const h of heroes) out[h] = exists(assetMainFile(cacheDir, 'characters', h)) ? ref(h) : null;
    return out;
  }

  /**
   * Gadget models (unit 36) for spawn resource uids (`DeviceTrack.assetUid`, misc barricade `assetUid`),
   * mirroring ensureCharacters: one gadgets job for the missing uids, waiting for active jobs that cover
   * them. null = no manifest (can't extract, failed); a manifest may itself say `error` (no model).
   */
  async ensureGadgets(
    assetUids: string[],
    opts?: AssetBuildOptions,
  ): Promise<Record<string, GadgetRef | null>> {
    const out: Record<string, GadgetRef | null> = {};
    const list: unknown[] = Array.isArray(assetUids) ? assetUids : [];
    const uids = gadgetKeys(list);
    for (const u of list) if (typeof u === 'string' && (!isU64(u) || !/[1-9]/.test(u))) out[u] = null;
    const scope = await this.requestScope('ensureGadgets', opts);
    if (!scope) {
      for (const u of uids) out[u] = null;
      return out;
    }
    const cacheDir = scope.cacheDir;
    const b = scope.buildKey;
    const ref = (u: string): GadgetRef => ({
      assetUid: u,
      manifestUrl: buildCacheUrl(b, `gadgets/${u}/manifest.json`),
    });
    if (this.d.mock) {
      for (const u of uids) {
        writeMockGadget(cacheDir, u);
        out[u] = ref(u);
      }
      this.markDirty(b);
      return out;
    }
    const want = await this.freshness('gadgets', scope);
    const missing = uids.filter((u) => assetState(cacheDir, 'gadgets', u, want) !== 'fresh');
    const token = demandToken(opts);
    // a request of a closed player session (unit 97) starts no work
    if (missing.length && !this.demand.isReleased(token)) {
      const waits: Promise<unknown>[] = [];
      const covered = new Set<string>();
      for (const j of this.activeOf('gadgets', scope)) {
        const inJob = (j.key ?? '').split(',');
        if (!missing.some((u) => inJob.includes(u))) continue;
        for (const u of inJob) covered.add(u);
        waits.push(this.join(j.req, demand('gadgets'), token));
      }
      const todo = missing.filter((u) => !covered.has(u) && !this.inCooldown('gadgets', u, b));
      if (todo.length && this.d.settings.get().assets.autoExtract && (await this.canExtractIn(scope)).ok) {
        const h = await this.submit(this.req(scope, 'gadgets', todo.sort().join(',')), demand('gadgets'), {
          token,
        });
        waits.push(
          h.promise.catch((e) => {
            if (e instanceof JobCancelledError) return;
            for (const u of todo)
              if (!exists(assetMainFile(cacheDir, 'gadgets', u)))
                this.failures.set(this.failureKey('gadgets', u, b), Date.now());
            throw e;
          }),
        );
      }
      await Promise.allSettled(waits);
    }
    for (const u of uids) out[u] = exists(assetMainFile(cacheDir, 'gadgets', u)) ? ref(u) : null;
    return out;
  }

  /**
   * Weapon attachment models (unit 55) for loadout attachment uids (`Loadout.attachments[].uid`), mirroring
   * ensureGadgets: one attachments job for the missing uids. null = no manifest (can't extract, failed).
   */
  async ensureAttachments(
    uidList: string[],
    opts?: AssetBuildOptions,
  ): Promise<Record<string, AttachmentRef | null>> {
    const scope = await this.requestScope('ensureAttachments', opts);
    if (!scope) {
      const out: Record<string, AttachmentRef | null> = {};
      for (const u of Array.isArray(uidList) ? uidList : []) if (typeof u === 'string') out[u] = null;
      return out;
    }
    return ensureAttachmentsWith(this.attachHost(scope, demandToken(opts)), uidList);
  }

  /**
   * Unit 124: why attachment keys have no model in a build's cache, for the fallback registry: the extraction
   * step that failed and its error. Keys that have a manifest are left out. Read-only (no job is started).
   */
  async attachmentFailures(uidList: unknown, opts?: AssetBuildOptions): Promise<Record<string, string>> {
    const uids = (Array.isArray(uidList) ? uidList : [])
      .filter((u): u is string => typeof u === 'string')
      .slice(0, 500);
    const out: Record<string, string> = {};
    let scope: BuildScope;
    try {
      scope = await this.scope(opts?.buildKey);
    } catch (e) {
      const why = `the game build is not available: ${e instanceof Error ? e.message : String(e)}`;
      for (const u of uids) out[u] = why;
      return out;
    }
    const b = scope.buildKey;
    const can = await this.canExtractIn(scope);
    const auto = this.d.settings.get().assets.autoExtract;
    const jobs = this.runner.list().filter((j) => j.kind === 'attachments' && j.buildKey === b);
    for (const u of uids) {
      if (!attachmentKeyOf(u)) {
        out[u] = `not an attachment id (${u.slice(0, 40)})`;
        continue;
      }
      if (exists(assetMainFile(scope.cacheDir, 'attachments', u))) continue;
      const logged = this.attachmentErrors.get(`${b ?? LIVE_BUILD_KEY}|${u}`);
      let job: JobRecord | undefined;
      for (const j of jobs) if ((j.key ?? '').split(',').includes(u)) job = j;
      if (logged) out[u] = logged;
      else if (job && (job.state === 'queued' || job.state === 'running'))
        out[u] = 'pending: the extraction job is still running';
      else if (job?.state === 'error') out[u] = `job error: ${job.error ?? 'unknown'}`;
      else if (!can.ok) out[u] = `cannot extract: ${can.reason ?? 'unknown reason'}`;
      else if (!auto) out[u] = 'automatic extraction is off (Settings › Assets)';
      else if (this.inCooldown('attachments', u, b))
        out[u] = 'an extraction failed recently; it is retried later';
      else out[u] = 'no model was built (the extraction job wrote no manifest)';
    }
    return out;
  }

  /** Join an active job at `priority`, held by `token` (unit 97; a closed session's request boosts nothing). */
  private join(req: JobRequest, priority: number, token: string | undefined): Promise<unknown> {
    const h = this.runner.submit(req, {
      priority: this.demand.isReleased(token) ? PRIORITY.warmup : priority,
    });
    this.demand.hold(h.jobId, token);
    return h.promise;
  }

  private attachHost(scope: BuildScope, token?: string): AttachHost {
    const b = scope.buildKey;
    return {
      mock: this.d.mock,
      cacheDir: () => scope.cacheDir,
      url: (u) => (b ? buildCacheUrl(b, `attachments/${u}/manifest.json`) : attachmentUrl(u)),
      freshness: () => this.freshness('attachments', scope),
      active: () => this.activeOf('attachments', scope),
      rejoin: (req) => this.join(req, demand('attachments'), token),
      inCooldown: (u) => this.inCooldown('attachments', u, b),
      canSubmit: async () =>
        !this.demand.isReleased(token) &&
        this.d.settings.get().assets.autoExtract &&
        (await this.canExtractIn(scope)).ok,
      submit: async (key) => {
        const h = await this.submit(this.req(scope, 'attachments', key), demand('attachments'), { token });
        return h.promise;
      },
      fail: (u) => this.failures.set(this.failureKey('attachments', u, b), Date.now()),
      dirty: () => this.markDirty(b),
    };
  }

  private readJson<T>(file: string): T | null {
    try {
      const st = fs.statSync(file);
      const m = this.memo.get(file);
      if (m && m.mtimeMs === st.mtimeMs && m.size === st.size) return m.value as T;
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as T;
      this.memo.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
      return value;
    } catch {
      return null;
    }
  }

  /** The sound map (live install only: `r6snd://` and the sound service read the live install). */
  async getSoundMap(): Promise<SoundMap | null> {
    if (this.d.mock) return createMockSoundMap();
    const scope = await this.scope();
    if (!(await this.ensureAsset('sound', undefined, scope))) return null;
    return this.readJson<SoundMap>(assetMainFile(scope.cacheDir, 'sound'));
  }

  /** Menu art (live install only). */
  async getManifest(): Promise<AssetManifest | null> {
    if (this.d.mock) return null;
    const scope = await this.scope();
    if (!(await this.ensureAsset('ui', undefined, scope))) return null;
    return this.readJson<AssetManifest>(assetMainFile(scope.cacheDir, 'ui'));
  }

  // ───────────────────────── cache management ─────────────────────────

  /** A build's cache changed (default: the live install's): its size is recomputed on the next status. */
  private markDirty(buildKey?: string): void {
    if (!buildKey) this.sizes.dirty = true;
    else this.sizeGen.set(buildKey, (this.sizeGen.get(buildKey) ?? 0) + 1);
  }

  /**
   * Clear cache kinds of a build (`opts.buildKey`, default the live install: `<cache>/<dir>`; another build:
   * `<cache>/builds/<key>/<dir>`), cancelling that build's jobs of those kinds first. The forge index is kept —
   * except for `all` on a build that no longer exists (unknown key or folder gone, `AssetBuildStatus.orphan`):
   * then its whole cache folder goes (`clearBuildCache`). Returns the cache root that was cleared.
   */
  async clearCache(what: ClearableDir | 'all', opts?: AssetBuildOptions): Promise<string> {
    const dirs: readonly ClearableDir[] = what === 'all' ? CLEARABLE : [what];
    if (!dirs.every((d) => (CLEARABLE as readonly string[]).includes(d)))
      throw new Error(`clearCache: unknown cache ${String(what)}`);
    // the build's own cache (a key that is the live install's folder clears the live cache)
    const scope = await this.scope(opts?.buildKey);
    const b = scope.buildKey;
    if (b && what === 'all' && scope.error) {
      await this.clearBuildCache(b);
      return scope.cacheDir;
    }
    const kinds = new Set<JobKind>(dirs.map(dirJobKind));
    await this.runner.cancelWhere((j) => kinds.has(j.kind) && j.buildKey === b);
    for (const d of dirs) removeDir(path.join(scope.cacheDir, d));
    this.memo.clear();
    this.failures.clear();
    this.markDirty(b);
    this.scheduleStatus();
    return scope.cacheDir;
  }

  /**
   * Remove a non-live build's whole cache folder (`<cache>/builds/<key>`, forge index included), after
   * cancelling its jobs. For a build that was deleted (see `onBuildChanged`, `orphanBuildCaches`). The live
   * install's cache is never removed this way.
   */
  async clearBuildCache(buildKey: string): Promise<void> {
    const b = normalizeBuildKey(buildKey);
    if (!b) throw new Error('clearBuildCache: the live install cache is cleared with clearCache');
    await this.runner.cancelWhere((j) => j.buildKey === b);
    removeDir(buildCacheDir(this.cacheDir(), b));
    this.memo.clear();
    for (const k of [...this.failures.keys()]) if (k.split(':')[1] === b) this.failures.delete(k);
    this.markDirty(b);
    this.scheduleStatus();
  }

  /**
   * Build keys with a cache folder but no readable build any more (not in the builds list, or its folder is
   * gone). Nothing is deleted: a build on an unplugged drive looks the same, so clearing stays a decision
   * (`clearBuildCache`, or `assets:clearCache('all', { buildKey })` from the UI).
   */
  async orphanBuildCaches(): Promise<string[]> {
    const builds = await this.listBuilds();
    return listBuildCacheKeys(this.cacheDir()).filter(
      (k) => !builds.some((b) => b.key === k && isDir(b.gameDir)),
    );
  }

  /**
   * The depot service reports a build changed (`ctx.use('depot').onBuildChanged`): files were added (a map
   * download: the forge listing is re-read, so the index goes stale and its next job is incremental) or the
   * build was deleted. Its cache is cleared only after checking that the build's folder is gone and that the
   * builds list serves this key from no other existing folder.
   */
  async onBuildChanged(build: Pick<GameBuild, 'key' | 'gameDir'>): Promise<BuildChangeAction> {
    this.forgeCache.clear();
    const b = safeBuildKey(build?.key);
    this.markDirty(b ?? undefined);
    this.scheduleStatus();
    if (!b) return 'refreshed';
    if (isDir(build.gameDir)) return 'refreshed';
    const still = (await this.listBuilds()).some((x) => x.key === b && isDir(x.gameDir));
    if (still) return 'kept';
    if (!exists(buildCacheDir(this.cacheDir(), b))) return 'kept';
    await this.clearBuildCache(b);
    this.d.log(`build ${b} was removed: its asset cache was cleared`);
    return 'cleared';
  }

  async cacheSizes(): Promise<Record<string, number>> {
    if (!this.sizes.dirty && this.sizes.value) return this.sizes.value;
    if (this.sizes.computing) return this.sizes.computing;
    this.sizes.dirty = false;
    const p = cacheBytesByKind(this.cacheDir());
    this.sizes.computing = p;
    try {
      const v = await p;
      this.sizes.value = v;
      return v;
    } finally {
      this.sizes.computing = undefined;
    }
  }

  // ───────────────────────── status ─────────────────────────

  private jobState(j: JobRecord): JobState {
    const progress =
      j.state === 'done'
        ? 1
        : j.total > 0
          ? Math.min(1, j.done / j.total)
          : j.state === 'running'
            ? 0
            : undefined;
    return {
      state: j.state,
      progress,
      message: j.message,
      error: j.error,
      updatedAt: new Date(j.finishedAt ?? j.startedAt ?? j.createdAt).toISOString(),
      jobId: j.jobId,
    };
  }

  /** active job > fresh on disk > last failure > stale on disk > idle. */
  private combine(disk: 'fresh' | 'stale' | 'missing', latest: JobRecord | undefined): JobState {
    if (latest && (latest.state === 'queued' || latest.state === 'running')) return this.jobState(latest);
    if (disk === 'fresh') {
      return latest?.state === 'done'
        ? { ...this.jobState(latest), message: undefined }
        : { state: 'done', progress: 1 };
    }
    if (latest && (latest.state === 'error' || latest.state === 'cancelled')) return this.jobState(latest);
    if (disk === 'stale') return { state: 'idle', message: 'out of date' };
    return { state: 'idle' };
  }

  /**
   * Facts about the game files a map is built from, for the diagnostics report (unit 108, ./diagnostics.ts):
   * the build, its folder, the Oodle DLL, the forge index and whether the World is in it. Paths are absolute
   * here; the report redacts them. Never throws.
   */
  async diagnose(q: { worldId?: string; buildKey?: string } = {}): Promise<AssetDiagnosis> {
    let scope: BuildScope;
    try {
      scope = await this.scope(q.buildKey);
    } catch (e) {
      return { buildKey: q.buildKey, label: q.buildKey ?? LIVE_BUILD_KEY, error: errorText(e), builds: [] };
    }
    const builds = (await this.listBuilds()).map((b) => ({
      key: b.key,
      label: b.label,
      source: b.source,
      scopes: b.scopes,
      complete: b.complete,
    }));
    const out: AssetDiagnosis = {
      buildKey: scope.buildKey ?? LIVE_BUILD_KEY,
      label: await this.buildLabel(scope),
      gameDir: scope.gameDir,
      error: scope.error,
      scopes: scope.build?.scopes,
      builds,
    };
    if (this.d.mock) return { ...out, mock: true };
    const rf = this.readFailures.get(scope.buildKey ?? LIVE_BUILD_KEY);
    if (rf) out.readFailures = rf;
    const stats = await this.forgeStats(scope.gameDir).catch(() => undefined);
    if (stats)
      out.forges = { count: stats.forges.length, bytes: stats.forges.reduce((a, f) => a + f.size, 0) };
    const oodle = await this.resolveOodle().catch(
      (e) => ({ ok: false, error: errorText(e) }) as ResolvedOodle,
    );
    out.oodle = {
      file: oodle.path ? path.basename(oodle.path) : undefined,
      version: oodle.version,
      source: oodle.source,
      ok: oodle.ok,
      error: oodle.error,
    };
    const info = await this.indexInfoOf(scope).catch(() => undefined);
    const look =
      info && q.worldId && isU64(q.worldId)
        ? lookupIndexUid(info.path, BigInt(q.worldId))
        : { header: info ? readIndexHeader(info.path) : undefined, has: undefined };
    const header = look.header;
    if (info) out.index = { ...info, forges: header?.forges.length };
    if (q.worldId && isU64(q.worldId)) {
      const world: NonNullable<AssetDiagnosis['world']> = {
        worldId: q.worldId,
        inIndex: look.has,
        packageForges: header ? worldPackageForges(header.forges, q.worldId) : [],
      };
      if (info?.state === 'fresh') {
        const pre = precheckWorld(info.path, q.worldId, { buildLabel: out.label });
        world.precheck = pre.state === 'proceed' ? `proceed (${pre.why})` : `${pre.state}: ${pre.message}`;
      }
      const job = this.runner.latest('mapScene', q.worldId, scope.buildKey);
      const want = await this.freshness('mapScene', scope);
      world.cache = assetState(scope.cacheDir, 'mapScene', q.worldId, want);
      if (job) world.job = { state: job.state, error: job.error, message: job.message };
      out.world = world;
    }
    return out;
  }

  async status(): Promise<AssetStatus> {
    const cacheDir = this.cacheDir();
    const gameDir = this.d.mock ? this.d.settings.get().core.gameDir : await this.d.detectGameDir();
    const oodle = this.d.mock ? undefined : await this.resolveOodle().catch(() => undefined);
    const jobs = this.runner.list();
    const s = await this.scopeStates(this.liveScope(this.d.mock ? undefined : gameDir), jobs);

    const sizes = await this.cacheSizes().catch(() => undefined);
    const cacheBytes = sizes ? Object.values(sizes).reduce((a, b) => a + b, 0) : undefined;
    const out: AssetStatus = {
      gameDir,
      oodle: {
        path: oodle?.path,
        found: !!oodle?.ok,
        source: oodle?.source,
        version: oodle?.version,
        ok: oodle ? oodle.ok : undefined,
        error: oodle?.error,
      },
      index: s.index,
      ui: s.ui,
      sound: s.sound,
      mapScenes: s.mapScenes,
      characters: s.characters,
      gadgets: s.gadgets,
      attachments: s.attachments,
      cacheDir,
      cacheBytes,
      cacheByKind: sizes,
      queue: this.runner.active().map((j) => this.runner.toProgress(j)),
    };
    const builds = await this.buildStatuses(jobs, this.d.mock ? undefined : gameDir);
    if (Object.keys(builds).length) out.builds = builds;
    return out;
  }

  /**
   * Every non-live build the app knows (builds list, cache folders, jobs) with its asset states. A builds-list
   * entry that is the live install's folder is the live install (reported above, not here).
   */
  private async buildStatuses(
    jobs: readonly JobRecord[],
    liveDir: string | undefined,
  ): Promise<Record<string, AssetBuildStatus>> {
    const known = new Map<string, GameBuild | undefined>();
    for (const b of await this.listBuilds()) {
      const k = safeBuildKey(b.key);
      if (!k || (b.source !== 'depot' && sameDir(b.gameDir, liveDir))) continue;
      known.set(k, b);
    }
    for (const k of listBuildCacheKeys(this.cacheDir())) if (!known.has(k)) known.set(k, undefined);
    // a job still queued/running for a build no longer listed (finished ones of a removed build are history)
    for (const j of jobs)
      if (j.buildKey && !known.has(j.buildKey) && (j.state === 'queued' || j.state === 'running'))
        known.set(j.buildKey, undefined);
    const out: Record<string, AssetBuildStatus> = {};
    for (const [k, b] of known) {
      const scope = this.scopeOf(k, b);
      const s = await this.scopeStates(scope, jobs);
      const memo = this.buildSizes.get(k);
      const gen = this.sizeGen.get(k) ?? 0;
      let bytes: number;
      if (memo && memo.gen === gen) bytes = memo.bytes;
      else {
        // a job of this build finishing meanwhile bumps its generation: this result is recomputed next time
        bytes = await dirBytes(scope.cacheDir);
        this.buildSizes.set(k, { gen, bytes });
      }
      const forges =
        scope.gameDir && !scope.error ? (await this.forgeStats(scope.gameDir))?.forges.length : undefined;
      const st: AssetBuildStatus = { buildKey: k, cacheDir: scope.cacheDir, cacheBytes: bytes, ...s };
      if (b) {
        st.label = b.label;
        st.gameDir = b.gameDir;
        if (b.scopes) st.scopes = b.scopes;
      }
      if (forges !== undefined) st.forges = forges;
      if (scope.error) st.error = scope.error;
      else if (forges === 0)
        st.error = new MissingBuildFilesError(k, ['core'], 'any asset (no .forge files)').message;
      if (scope.error && bytes > 0 && !this.d.mock) st.orphan = true;
      out[k] = st;
    }
    return out;
  }

  /** Index, ui, sound, map scene, character, gadget and attachment states of one build. */
  private async scopeStates(
    scope: BuildScope,
    allJobs: readonly JobRecord[],
  ): Promise<
    Pick<AssetStatus, 'index' | 'ui' | 'sound' | 'mapScenes' | 'characters' | 'gadgets' | 'attachments'>
  > {
    const cacheDir = scope.cacheDir;
    const b = scope.buildKey;
    const jobs = allJobs.filter((j) => j.buildKey === b);
    const latest = (kind: JobKind, key?: string) => this.runner.latest(kind, key, b);

    // index
    const info = this.d.mock ? undefined : await this.indexInfoOf(scope);
    const idxJob = latest('index');
    let index: AssetStatus['index'];
    if (this.d.mock) index = idxJob ? this.jobState(idxJob) : { state: 'idle' };
    else {
      index = { ...this.combine(info?.state ?? 'missing', idxJob), entries: info?.entries };
      if (info?.state === 'fresh' && !index.updatedAt) index.updatedAt = info.builtAt;
      if (info?.state === 'stale' && index.state === 'idle')
        index.message = `${info.staleForges} forges changed`;
      if (info?.state === 'missing' && index.state === 'idle') index.message = 'not built';
    }

    // one install listing for every freshness check below
    const wantUi = await this.freshness('ui', scope);
    // same install listing (cached), but each kind's own tier and builder code version
    const wantSound = await this.freshness('sound', scope);
    const wantMap = await this.freshness('mapScene', scope);
    const wantChars = await this.freshness('characters', scope);
    const wantGadgets = await this.freshness('gadgets', scope);
    // mock ui jobs write nothing to the cache: like the index, their state is the job's own
    const uiJob = latest('ui');
    const ui =
      this.d.mock && uiJob
        ? this.jobState(uiJob)
        : this.combine(assetState(cacheDir, 'ui', undefined, wantUi), uiJob);
    const sound: JobState = this.d.mock
      ? { state: 'done', progress: 1 }
      : this.combine(assetState(cacheDir, 'sound', undefined, wantSound), latest('sound'));

    const mapScenes: Record<string, JobState> = {};
    const worlds = new Set([
      ...listKeys(cacheDir, 'mapscene'),
      ...jobs.filter((j) => j.kind === 'mapScene').map((j) => j.key ?? ''),
    ]);
    for (const w of worlds) {
      if (!isU64(w)) continue;
      mapScenes[w] = this.combine(assetState(cacheDir, 'mapScene', w, wantMap), latest('mapScene', w));
    }

    // characters jobs cover several heroes: the latest job containing the hero wins
    const characters: Record<string, JobState> = {};
    const heroJob = new Map<string, JobRecord>();
    for (const j of jobs) {
      if (j.kind !== 'characters') continue;
      for (const h of (j.key ?? '').split(',')) {
        const prev = heroJob.get(h);
        if (!prev || j.createdAt >= prev.createdAt) heroJob.set(h, j);
      }
    }
    for (const h of new Set([...listKeys(cacheDir, 'characters'), ...heroJob.keys()])) {
      if (!isU64(h)) continue;
      characters[h] = this.combine(assetState(cacheDir, 'characters', h, wantChars), heroJob.get(h));
    }

    // gadgets (unit 36): like characters, one job covers several uids
    const gadgets: Record<string, JobState> = {};
    const gadgetJob = new Map<string, JobRecord>();
    for (const j of jobs) {
      if (j.kind !== 'gadgets') continue;
      for (const u of (j.key ?? '').split(',')) {
        const prev = gadgetJob.get(u);
        if (!prev || j.createdAt >= prev.createdAt) gadgetJob.set(u, j);
      }
    }
    for (const u of new Set([...listKeys(cacheDir, 'gadgets'), ...gadgetJob.keys()])) {
      if (!isU64(u)) continue;
      gadgets[u] = this.combine(assetState(cacheDir, 'gadgets', u, wantGadgets), gadgetJob.get(u));
    }

    const attachments = attachmentStates(cacheDir, jobs, await this.freshness('attachments', scope), (s, j) =>
      this.combine(s, j),
    );

    return { index, ui, sound, mapScenes, characters, gadgets, attachments };
  }

  /** Coalesced `assets:status` broadcast. */
  scheduleStatus(): void {
    if (this.statusTimer || this.disposed) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      this.status().then(
        (s) => this.d.emit('assets:status', s),
        (e) => this.d.log(`status: ${String(e)}`),
      );
    }, this.d.statusDebounceMs ?? 150);
    this.statusTimer.unref?.();
  }

  /** Subscribe-style helper for other main modules. */
  progressOf(jobId: string): ExtractionProgress | undefined {
    const j = this.runner.get(jobId);
    return j ? this.runner.toProgress(j) : undefined;
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * A job of a partially downloaded build failed (e.g. a forge it needs is not there): say so in the first line
 * of the message (the line status shows), with the scopes the build has. Cancels and scope errors pass through.
 */
function partialBuildHint(e: unknown, scope: BuildScope): unknown {
  const b = scope.build;
  if (!scope.buildKey || !b || b.complete) return e;
  if (!(e instanceof Error) || e instanceof JobCancelledError || e instanceof MissingBuildFilesError)
    return e;
  const [first, ...rest] = e.message.split('\n');
  const have = b.scopes?.length ? b.scopes.join(', ') : 'unknown';
  e.message = [
    `${first} (game build ${scope.buildKey} is a partial download with scopes ${have}: the asset may need another download)`,
    ...rest,
  ].join('\n');
  return e;
}
