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
 * Under R6_MOCK the mock MapScene / characters are written directly (as before) and jobs run on a mock
 * executor that simulates progress.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  type AssetManifest,
  type AssetStatus,
  type AttachmentRef,
  type CharacterRef,
  characterUrl,
  createMockSoundMap,
  type DeepPartial,
  type ExtractionProgress,
  type GadgetRef,
  gadgetUrl,
  type IpcEventMap,
  type JobKind,
  type JobRequest,
  type JobState,
  type MapSceneRef,
  MOCK_WORLD_ID,
  mapSceneUrl,
  type OodleCandidate,
  type Settings,
  type SoundMap,
} from '@r6/shared';
import { type AttachHost, attachmentStates, ensureAttachmentsWith } from './attach';
import {
  type AssetStamp,
  assetDir,
  assetMainFile,
  assetState,
  CLEARABLE,
  type ClearableDir,
  cacheBytesByKind,
  dirJobKind,
  exists,
  type ForgeStat,
  type Freshness,
  fingerprintOf,
  INDEX_REL,
  isU64,
  listForgeStats,
  listKeys,
  mtimeOf,
  readIndexHeader,
  removeDir,
  removeStamp,
  seedIndexFile,
  staleForgeNames,
  writeStamp,
} from './cache';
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
const OODLE_RETRY_MS = 30_000;
/** Kinds the loading screen waits for, and the kinds that yield to them (`preemptWarmup`). */
const YIELDS_TO: ReadonlySet<JobKind> = new Set(['mapScene', 'characters', 'gadgets', 'attachments']);
const WARMUP_KINDS: ReadonlySet<JobKind> = new Set(['ui', 'sound']);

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
}

type ExtractCheck = { ok: true; env: JobEnv } | { ok: false; reason: string };

export class AssetService {
  readonly runner: JobRunner;
  private oodleState: { explicit?: string; result: ResolvedOodle; at: number } | undefined;
  private oodleResolving: { explicit?: string; promise: Promise<ResolvedOodle> } | undefined;
  private probes = new Map<string, OodleProbe>();
  private forgeCache: { gameDir: string; at: number; forges: ForgeStat[]; fingerprint: string } | undefined;
  private failures = new Map<string, number>();
  private memo = new Map<string, { mtimeMs: number; size: number; value: unknown }>();
  private sizes: {
    dirty: boolean;
    value?: Record<string, number>;
    computing?: Promise<Record<string, number>>;
  } = { dirty: true };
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
      onLog: (job, msg) => this.d.log(`[${job.kind}${job.key ? ` ${job.key}` : ''}] ${msg}`),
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
        await this.submit({ kind }, PRIORITY.warmup);
  }

  // ───────────────────────── paths / install ─────────────────────────

  cacheDir(): string {
    return this.d.cacheDir();
  }

  indexPath(): string {
    return path.join(this.cacheDir(), INDEX_REL);
  }

  private async forgeStats(): Promise<
    { gameDir: string; forges: ForgeStat[]; fingerprint: string } | undefined
  > {
    const gameDir = await this.d.detectGameDir();
    if (!gameDir) return undefined;
    const c = this.forgeCache;
    if (c && c.gameDir === gameDir && Date.now() - c.at < (this.d.installCacheMs ?? 10_000)) return c;
    const forges = listForgeStats(gameDir);
    this.forgeCache = { gameDir, at: Date.now(), forges, fingerprint: fingerprintOf(forges) };
    return this.forgeCache;
  }

  private async freshness(kind: JobKind): Promise<Freshness> {
    if (this.d.mock) return {};
    const stats = await this.forgeStats();
    const tiered =
      kind === 'mapScene' || kind === 'characters' || kind === 'gadgets' || kind === 'attachments';
    return {
      fingerprint: stats?.fingerprint,
      textureTier: tiered ? this.d.settings.get().assets.textureTier : undefined,
      code: this.d.codeVersion?.(kind),
    };
  }

  /** Persistent forge index state (header only; seeds from the dev index when the cache has none). */
  async indexInfo(): Promise<IndexInfo> {
    const file = this.indexPath();
    if (!this.d.mock) {
      try {
        if (seedIndexFile(file, this.d.devIndexPath))
          this.d.log(`forge index seeded from ${this.d.devIndexPath}`);
      } catch (e) {
        this.d.log(`forge index seed failed: ${String(e)}`);
      }
    }
    const h = readIndexHeader(file);
    if (!h) return { state: 'missing', path: file };
    const cur = await this.forgeStats();
    const stale = cur ? staleForgeNames(h, cur.forges).length : 0;
    return {
      state: stale ? 'stale' : 'fresh',
      path: file,
      entries: h.entries,
      builtAt: h.builtAt,
      staleForges: stale || undefined,
    };
  }

  // ───────────────────────── Oodle ─────────────────────────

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

  async canExtract(): Promise<ExtractCheck> {
    const cacheDir = this.cacheDir();
    const textureTier = this.d.settings.get().assets.textureTier;
    if (this.d.mock)
      return { ok: true, env: { gameDir: '', indexPath: this.indexPath(), cacheDir, textureTier } };
    const gameDir = await this.d.detectGameDir();
    if (!gameDir) return { ok: false, reason: 'Rainbow Six Siege install not found' };
    const oodle = await this.resolveOodle();
    if (!oodle.ok || !oodle.path) return { ok: false, reason: oodle.error ?? 'no Oodle DLL' };
    return {
      ok: true,
      env: { gameDir, indexPath: this.indexPath(), oodlePath: oodle.path, cacheDir, textureTier },
    };
  }

  // ───────────────────────── jobs ─────────────────────────

  /** Validate a request coming over IPC. */
  normalizeRequest(req: JobRequest): JobRequest {
    if (!req || !JOB_KINDS.has(req.kind)) throw new Error(`unknown job kind ${String(req?.kind)}`);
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
      const uids = gadgetKeys(raw);
      if (!uids.length || !raw.every((u) => isU64(u) && /[1-9]/.test(u)))
        throw new Error('attachments job needs key = comma-separated loadout attachment uids');
      return { kind: 'attachments', key: uids.sort().join(','), force };
    }
    return { kind: req.kind, force };
  }

  /** Queue a job behind the index (when the index must be built first). */
  async submit(req: JobRequest, priority: number): Promise<JobHandle> {
    let after: string | undefined;
    if (!this.d.mock && req.kind !== 'index') {
      const active = this.runner.findActive('index');
      if (active) after = this.runner.submit(active.req, { priority }).jobId;
      else if ((await this.indexInfo()).state !== 'fresh')
        after = this.runner.submit({ kind: 'index' }, { priority }).jobId;
    }
    const h = this.runner.submit(req, { priority, after });
    // after queueing, so the demanded job is what runs next once the warm-up job has stopped
    if (priority >= PRIORITY.demand && YIELDS_TO.has(req.kind)) this.preemptWarmup(req.kind, priority);
    return h;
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
    const req = this.normalizeRequest(raw);
    const can = await this.canExtract();
    if (!can.ok) throw new Error(`cannot extract assets: ${can.reason}`);
    const h = await this.submit(req, PRIORITY.user);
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
    const can = await this.canExtract();
    live();
    if (!can.ok) throw new Error(can.reason);
    const env = can.env;
    if (this.d.mock) return this.d.executor.run(run, env, onProgress);

    const cacheDir = env.cacheDir;
    const want = await this.freshness(req.kind);
    live();
    let effective = req;
    if (req.kind === 'index') {
      // always runs in the worker: a fresh index is just loaded + checked (and warms the worker's Forge),
      // a stale one is rebuilt incrementally, a forced one from scratch. The worker caches its Forge per
      // (gameDir, indexPath, oodle), so it must be reset or it would keep serving the old index.
      seedIndexFile(env.indexPath, this.d.devIndexPath);
      const info = await this.indexInfo();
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
    /** Stamp the outputs this run (re)wrote — never a leftover file from an older build. */
    const stampWritten = (): number => {
      let n = 0;
      for (const o of outputs) {
        const now = mtimeOf(o.main);
        if (now === undefined || now === o.before) continue;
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
        writeStamp(o.dir, s);
        n++;
      }
      return n;
    };
    live();
    try {
      const result = await this.d.executor.run({ ...run, req: effective }, env, onProgress);
      live();
      if (stampWritten() < outputs.length && !MULTI_KEY.has(effective.kind))
        throw new Error(`${effective.kind} job finished without writing its output`);
      return result;
    } catch (e) {
      // heroes completed before a failure are kept (never after a cancel: the dir may be being cleared)
      if (MULTI_KEY.has(effective.kind) && !signal.aborted && !(e instanceof JobCancelledError))
        stampWritten();
      throw e;
    }
  }

  private onJobState(job: JobRecord): void {
    if (job.state === 'done' || job.state === 'error' || job.state === 'cancelled') {
      this.sizes.dirty = true;
      if (job.kind === 'index') this.forgeCache = undefined;
      if (job.state === 'done') this.failures.delete(this.failureKey(job.kind, job.key));
      if (job.state === 'error')
        this.d.log(`job ${job.jobId} ${job.kind}${job.key ? ` ${job.key}` : ''}: ${job.error}`);
    }
    this.scheduleStatus();
  }

  // ───────────────────────── on demand ─────────────────────────

  private failureKey(kind: JobKind, key?: string): string {
    return dedupeKey({ kind, key });
  }

  private inCooldown(kind: JobKind, key?: string): boolean {
    const t = this.failures.get(this.failureKey(kind, key));
    return t !== undefined && Date.now() - t < (this.d.failureCooldownMs ?? 60_000);
  }

  /**
   * Make sure an asset is built (waiting for an active job or starting one). Returns whether its output
   * exists afterwards — a stale build is still served when a rebuild is impossible or fails.
   */
  private async ensureAsset(kind: 'ui' | 'sound' | 'mapScene', key?: string): Promise<boolean> {
    const cacheDir = this.cacheDir();
    const st = assetState(cacheDir, kind, key, await this.freshness(kind));
    if (st === 'fresh') return true;
    const usable = () => exists(assetMainFile(cacheDir, kind, key));
    if (!this.runner.findActive(kind, key)) {
      if (!this.d.settings.get().assets.autoExtract || this.inCooldown(kind, key)) return usable();
      const can = await this.canExtract();
      if (!can.ok) return usable();
    }
    try {
      await (await this.submit({ kind, key }, demand(kind))).promise;
    } catch (e) {
      if (!(e instanceof JobCancelledError)) {
        this.failures.set(this.failureKey(kind, key), Date.now());
        this.d.log(
          `${kind}${key ? ` ${key}` : ''} unavailable: ${e instanceof Error ? e.message.split('\n')[0] : e}`,
        );
      }
    }
    return usable();
  }

  async ensureMapScene(worldId: string): Promise<MapSceneRef | null> {
    if (!isU64(worldId)) {
      this.d.log(`ensureMapScene: bad worldId ${JSON.stringify(worldId)}`);
      return null;
    }
    if (this.d.mock || worldId === MOCK_WORLD_ID) {
      writeMockMapScene(this.cacheDir());
      this.sizes.dirty = true;
      return { worldId: MOCK_WORLD_ID, manifestUrl: mapSceneUrl(MOCK_WORLD_ID) };
    }
    return (await this.ensureAsset('mapScene', worldId))
      ? { worldId, manifestUrl: mapSceneUrl(worldId) }
      : null;
  }

  async ensureCharacters(heroIds: string[]): Promise<Record<string, CharacterRef | null>> {
    const out: Record<string, CharacterRef | null> = {};
    const list = Array.isArray(heroIds) ? heroIds : [];
    const heroes = [...new Set(list.filter(isU64))];
    for (const h of list) if (typeof h === 'string' && !isU64(h)) out[h] = null;
    const cacheDir = this.cacheDir();
    const ref = (h: string): CharacterRef => ({ heroName: h, manifestUrl: characterUrl(h) });
    if (this.d.mock) {
      for (const h of heroes) {
        writeMockCharacter(cacheDir, h);
        out[h] = ref(h);
      }
      this.sizes.dirty = true;
      return out;
    }
    const want = await this.freshness('characters');
    const missing = heroes.filter((h) => assetState(cacheDir, 'characters', h, want) !== 'fresh');
    const waits: Promise<unknown>[] = [];
    if (missing.length) {
      // heroes already part of an active characters job: wait for that job
      const covered = new Set<string>();
      for (const j of this.runner.active()) {
        if (j.kind !== 'characters') continue;
        const inJob = (j.key ?? '').split(',');
        if (!missing.some((h) => inJob.includes(h))) continue;
        for (const h of inJob) covered.add(h);
        waits.push(this.runner.submit(j.req, { priority: demand('characters') }).promise);
      }
      const todo = missing.filter((h) => !covered.has(h) && !this.inCooldown('characters', h));
      if (todo.length && this.d.settings.get().assets.autoExtract && (await this.canExtract()).ok) {
        const key = todo.sort().join(',');
        const h = await this.submit({ kind: 'characters', key }, demand('characters'));
        waits.push(
          h.promise.catch((e) => {
            if (e instanceof JobCancelledError) return;
            for (const hero of todo)
              if (!exists(assetMainFile(cacheDir, 'characters', hero)))
                this.failures.set(this.failureKey('characters', hero), Date.now());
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
  async ensureGadgets(assetUids: string[]): Promise<Record<string, GadgetRef | null>> {
    const out: Record<string, GadgetRef | null> = {};
    const list: unknown[] = Array.isArray(assetUids) ? assetUids : [];
    const uids = gadgetKeys(list);
    for (const u of list) if (typeof u === 'string' && (!isU64(u) || !/[1-9]/.test(u))) out[u] = null;
    const cacheDir = this.cacheDir();
    const ref = (u: string): GadgetRef => ({ assetUid: u, manifestUrl: gadgetUrl(u) });
    if (this.d.mock) {
      for (const u of uids) {
        writeMockGadget(cacheDir, u);
        out[u] = ref(u);
      }
      this.sizes.dirty = true;
      return out;
    }
    const want = await this.freshness('gadgets');
    const missing = uids.filter((u) => assetState(cacheDir, 'gadgets', u, want) !== 'fresh');
    if (missing.length) {
      const waits: Promise<unknown>[] = [];
      const covered = new Set<string>();
      for (const j of this.runner.active()) {
        if (j.kind !== 'gadgets') continue;
        const inJob = (j.key ?? '').split(',');
        if (!missing.some((u) => inJob.includes(u))) continue;
        for (const u of inJob) covered.add(u);
        waits.push(this.runner.submit(j.req, { priority: demand('gadgets') }).promise);
      }
      const todo = missing.filter((u) => !covered.has(u) && !this.inCooldown('gadgets', u));
      if (todo.length && this.d.settings.get().assets.autoExtract && (await this.canExtract()).ok) {
        const h = await this.submit({ kind: 'gadgets', key: todo.sort().join(',') }, demand('gadgets'));
        waits.push(
          h.promise.catch((e) => {
            if (e instanceof JobCancelledError) return;
            for (const u of todo)
              if (!exists(assetMainFile(cacheDir, 'gadgets', u)))
                this.failures.set(this.failureKey('gadgets', u), Date.now());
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
  async ensureAttachments(uidList: string[]): Promise<Record<string, AttachmentRef | null>> {
    return ensureAttachmentsWith(this.attachHost(), uidList);
  }

  private attachHost(): AttachHost {
    return {
      mock: this.d.mock,
      cacheDir: () => this.cacheDir(),
      freshness: () => this.freshness('attachments'),
      active: () => this.runner.active(),
      rejoin: (req) => this.runner.submit(req, { priority: demand('attachments') }).promise,
      inCooldown: (u) => this.inCooldown('attachments', u),
      canSubmit: async () => this.d.settings.get().assets.autoExtract && (await this.canExtract()).ok,
      submit: async (key) => (await this.submit({ kind: 'attachments', key }, demand('attachments'))).promise,
      fail: (u) => this.failures.set(this.failureKey('attachments', u), Date.now()),
      dirty: () => {
        this.sizes.dirty = true;
      },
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

  async getSoundMap(): Promise<SoundMap | null> {
    if (this.d.mock) return createMockSoundMap();
    if (!(await this.ensureAsset('sound'))) return null;
    return this.readJson<SoundMap>(assetMainFile(this.cacheDir(), 'sound'));
  }

  async getManifest(): Promise<AssetManifest | null> {
    if (this.d.mock) return null;
    if (!(await this.ensureAsset('ui'))) return null;
    return this.readJson<AssetManifest>(assetMainFile(this.cacheDir(), 'ui'));
  }

  // ───────────────────────── cache management ─────────────────────────

  async clearCache(what: ClearableDir | 'all'): Promise<void> {
    const dirs: readonly ClearableDir[] = what === 'all' ? CLEARABLE : [what];
    if (!dirs.every((d) => (CLEARABLE as readonly string[]).includes(d)))
      throw new Error(`clearCache: unknown cache ${String(what)}`);
    const kinds = new Set<JobKind>(dirs.map(dirJobKind));
    await this.runner.cancelWhere((j) => kinds.has(j.kind));
    const root = this.cacheDir();
    for (const d of dirs) removeDir(path.join(root, d));
    this.memo.clear();
    this.failures.clear();
    this.sizes.dirty = true;
    this.scheduleStatus();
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

  async status(): Promise<AssetStatus> {
    const cacheDir = this.cacheDir();
    const gameDir = this.d.mock ? this.d.settings.get().core.gameDir : await this.d.detectGameDir();
    const oodle = this.d.mock ? undefined : await this.resolveOodle().catch(() => undefined);
    const jobs = this.runner.list();
    const latest = (kind: JobKind, key?: string) => this.runner.latest(kind, key);

    // index
    const info = this.d.mock ? undefined : await this.indexInfo();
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
    const wantUi = await this.freshness('ui');
    // same install listing (cached), but each kind's own tier and builder code version
    const wantSound = await this.freshness('sound');
    const wantMap = await this.freshness('mapScene');
    const wantChars = await this.freshness('characters');
    const wantGadgets = await this.freshness('gadgets');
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

    const attachments = attachmentStates(cacheDir, jobs, await this.freshness('attachments'), (s, j) =>
      this.combine(s, j),
    );

    const sizes = await this.cacheSizes().catch(() => undefined);
    const cacheBytes = sizes ? Object.values(sizes).reduce((a, b) => a + b, 0) : undefined;
    return {
      gameDir,
      oodle: {
        path: oodle?.path,
        found: !!oodle?.ok,
        source: oodle?.source,
        version: oodle?.version,
        ok: oodle ? oodle.ok : undefined,
        error: oodle?.error,
      },
      index,
      ui,
      sound,
      mapScenes,
      characters,
      gadgets,
      attachments,
      cacheDir,
      cacheBytes,
      cacheByKind: sizes,
      queue: this.runner.active().map((j) => this.runner.toProgress(j)),
    };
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
