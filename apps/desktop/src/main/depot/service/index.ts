/**
 * Depot service (unit 75): downloaded game builds, the download queue, the tool and login state.
 *
 * A download job (`download(req)`) runs, one at a time:
 *   1. manifests   request.manifests › the build's own › catalog `manifestsForCode(code)`; none → error naming the code
 *   2. tool        `ensureTool` (settings.depot.toolPath › R6_DEPOT_TOOL › the pinned release)
 *   3. login       a remembered username is required (`missing: 'login'`); the service never prompts by itself
 *   4. manifest    `-manifest-only` listing per depot, cached in the build's `.r6-build.json`
 *   5. select      `selectDepotFiles` for the scope / worldId / texture tier
 *   6. reuse       files with the same SHA-1 in other local builds, or in the live install, are copied (never linked)
 *   7. download    `-filelist` + `-dir <build> -username <u> -remember-password -loginid <n>` (+ `-validate` when forced)
 *   8. progress    files / bytes from the listing sizes of the files DepotDownloader reports finished
 *   9. verify      size, SHA-1 for files ≤ 64 MiB; `.r6-build.json` updated; `onBuildChanged`
 *
 * Downloads are a fallback: nothing here starts one by itself (unit 76 decides, `settings.depot.autoDownload`).
 * The Steam username is redacted (`<user>`) from every log line and job message.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DepotFile, DepotListing, DepotSelection, DepotSelectOptions } from '@r6/forge';
import type {
  DeepPartial,
  DepotDownloadRequest,
  DepotJob,
  DepotLogin,
  DepotQrPrompt,
  DepotSettings,
  DepotStatus,
  DepotToolStatus,
  GameBuild,
  GameBuildKey,
  Settings,
} from '@r6/shared';
import type { DepotLine, DepotRunResult, DepotServiceApi, DepotToolApi } from '../contracts';
import { runQrLogin, SIEGE_APP } from '../login';
import { DepotCancelledError, DepotJobError, DepotQueue, type DepotTask } from '../queue';
import {
  type BuildFile,
  type BuildMeta,
  BuildStore,
  buildKeyFor,
  CONTENT_DEPOT,
  fileKey,
  filePath,
  isBuildKey,
  isInside,
  newMeta,
  scopeId,
  verifyFile,
} from '../store';

export interface DepotCatalog {
  manifestsForCode(code: number): Record<string, string> | undefined;
  seasonForCode?(code: number): string | undefined;
  /** Replay code of the build whose `depot` manifest is `manifest`. */
  codeForManifest?(depot: string, manifest: string): number | undefined;
  /** Every replay code served by the build whose `depot` manifest is `manifest` (codes can share a Steam build). */
  codesForManifest?(depot: string, manifest: string): number[];
}

export interface DepotListingApi {
  parse(text: string): DepotListing;
  select(listing: DepotListing, opts: DepotSelectOptions): DepotSelection;
  toFilelist(files: DepotFile[]): string;
}

export interface LiveInstall {
  gameDir?: string;
  manifests?: Record<string, string>;
}

export interface DepotServiceDeps {
  userData: string;
  mock: boolean;
  tool: Pick<DepotToolApi, 'ensureTool' | 'runDepot'>;
  /** Version of the pinned release (for the tool status). */
  pinnedVersion?: string;
  /** Finds an already installed pinned DepotDownloader under `<userData>` (no download). */
  findInstalledTool?(userData: string): string | undefined;
  listing: DepotListingApi;
  catalog: DepotCatalog;
  settings: { get(): Settings; update(patch: DeepPartial<Settings>): Promise<Settings> };
  /** R6_DEPOT_TOOL / R6_DEPOT_BUILDS_DIR / R6_DEPOT_USERNAME / R6_DEPOT_LOGINID. */
  env: { toolPath?: string; buildsDir?: string; username?: string; loginId?: number };
  /** The detected game install (read only: a copy source, and the folder builds must never be inside). */
  liveInstall(): Promise<LiveInstall | undefined>;
  emitStatus(status: DepotStatus): void;
  emitProgress(job: DepotJob): void;
  emitQr(prompt: DepotQrPrompt): void;
  log(msg: string): void;
  /** Parent of the service's temp folders (default os.tmpdir()). */
  tempRoot?: string;
  progressIntervalMs?: number;
  /** How long a QR login run may continue after success (default 20 s). */
  loginSettleMs?: number;
}

/** `-loginid` of every run unless R6_DEPOT_LOGINID overrides it (DepotDownloader allows one session per id). */
export const DEFAULT_LOGIN_ID = 0x7236_0075;

/** DepotDownloader's line when Steam refuses a login because of too many recent logins. */
const RATE_LIMIT_RE = /RateLimitExceeded/i;
const DEPOT_RE = /^\d{1,12}$/;
const MANIFEST_RE = /^\d{1,20}$/;

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Pinned DepotDownloader under `<userData>/tools` (up to three levels deep), if installed. */
export function findToolUnder(root: string, exe = 'DepotDownloader.exe'): string | undefined {
  const walk = (dir: string, depth: number): string | undefined => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    const hit = entries.find((e) => e.isFile() && e.name.toLowerCase() === exe.toLowerCase());
    if (hit) return path.join(dir, hit.name);
    if (depth <= 0) return undefined;
    for (const e of entries)
      if (e.isDirectory()) {
        const r = walk(path.join(dir, e.name), depth - 1);
        if (r) return r;
      }
    return undefined;
  };
  return walk(root, 3);
}

interface Plan {
  key: GameBuildKey;
  code?: number;
  season?: string;
}

interface Needed {
  depot: string;
  file: DepotFile;
}

export class DepotService implements DepotServiceApi {
  readonly store: BuildStore;
  private readonly queue: DepotQueue;
  private readonly listeners = new Set<(b: GameBuild) => void>();
  /** Listings fetched for copy sources (live install manifests), `<depot>_<manifest>` → listing. */
  private readonly listingCache = new Map<string, DepotListing>();
  private toolInstall: { progress: number } | undefined;
  private toolError: string | undefined;
  private resolvedTool: string | undefined;
  private login: { controller: AbortController; promise: Promise<DepotLogin> } | undefined;
  private loginError: string | undefined;
  /** `depot:logout` also forgets R6_DEPOT_USERNAME for this session. */
  private envLoginCleared = false;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly d: DepotServiceDeps) {
    this.store = new BuildStore({ dir: () => this.buildsDir(), log: (m) => this.log(m) });
    this.queue = new DepotQueue({
      run: (task) => this.runJob(task),
      onProgress: (job) => this.d.emitProgress(job),
      onChange: () => this.emitStatus(),
      redact: (s) => this.redact(s),
      progressIntervalMs: d.progressIntervalMs ?? 250,
    });
  }

  // ── DepotServiceApi ──

  status(): DepotStatus {
    return {
      tool: this.toolStatus(),
      login: this.loginState(),
      builds: this.store.list(),
      jobs: this.queue.jobs(),
    };
  }

  builds(): GameBuild[] {
    return this.store.list();
  }

  build(key: GameBuildKey): GameBuild | undefined {
    return isBuildKey(key) ? this.store.get(key) : undefined;
  }

  async download(req: DepotDownloadRequest): Promise<{ jobId: string }> {
    const plan = this.plan(req);
    const sid = scopeId(req.scope, req.worldId);
    const { jobId } = this.queue.submit(
      { ...req },
      { buildKey: plan.key, season: plan.season, dedupe: `${plan.key}|${sid}` },
    );
    this.log(`download queued: ${jobId} build ${plan.key} scope ${sid}${req.force ? ' (validate)' : ''}`);
    return { jobId };
  }

  waitFor(jobId: string): Promise<DepotJob> {
    return this.queue.waitFor(jobId);
  }

  onBuildChanged(cb: (build: GameBuild) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  // ── IPC operations ──

  cancel(jobId: string): void {
    this.queue.cancel(jobId);
  }

  async deleteBuild(key: GameBuildKey): Promise<void> {
    if (!isBuildKey(key)) throw new Error(`not a downloaded build: ${JSON.stringify(key)}`);
    const before = this.store.get(key);
    await this.queue.cancelBuild(key);
    const live = await this.live();
    await this.store.delete(key, live?.gameDir ? [live.gameDir] : []);
    if (before)
      this.notifyBuild({
        ...before,
        complete: false,
        files: { present: 0, total: 0 },
        bytesOnDisk: 0,
        scopes: [],
      });
    this.emitStatus();
  }

  /** Rescan the builds folder (start-up, settings change). */
  async refresh(): Promise<void> {
    await this.store.refresh();
    this.emitStatus();
  }

  toolStatus(): DepotToolStatus {
    if (this.toolInstall) return { state: 'downloading', progress: this.toolInstall.progress };
    const override = this.toolOverride();
    if (override) {
      if (!fs.existsSync(override))
        return { state: 'error', path: override, error: `DepotDownloader not found at ${override}` };
      return { state: 'ready', path: override, ...(this.toolError ? { error: this.toolError } : {}) };
    }
    if (this.d.mock)
      return { state: 'missing', error: 'mock mode: set R6_DEPOT_TOOL to use a real DepotDownloader' };
    if (this.toolError) return { state: 'error', error: this.toolError };
    const found = this.resolvedTool ?? this.d.findInstalledTool?.(this.d.userData);
    if (found && fs.existsSync(found)) return { state: 'ready', path: found, version: this.d.pinnedVersion };
    return { state: 'missing' };
  }

  async installTool(): Promise<DepotToolStatus> {
    if (this.toolInstall) return this.toolStatus();
    if (this.d.mock && !this.toolOverride()) return this.toolStatus();
    this.toolInstall = { progress: 0 };
    this.toolError = undefined;
    this.emitStatus();
    try {
      await this.ensureTool((f) => {
        if (this.toolInstall) this.toolInstall.progress = f;
        this.emitStatusSoon();
      });
    } catch {
      /* toolError set by ensureTool */
    } finally {
      this.toolInstall = undefined;
    }
    this.emitStatus();
    return this.toolStatus();
  }

  async setToolPath(p: string | null): Promise<DepotToolStatus> {
    const v = typeof p === 'string' && p.trim() ? path.resolve(p.trim()) : undefined;
    await this.updateDepotSettings({ toolPath: v });
    this.resolvedTool = undefined;
    this.toolError = undefined;
    this.emitStatus();
    return this.toolStatus();
  }

  loginState(): DepotLogin {
    if (this.login) return { state: 'pending' };
    return this.settledLogin();
  }

  /** The login state ignoring a QR login in progress. */
  private settledLogin(): DepotLogin {
    const username = this.username();
    if (this.loginError) return { state: 'error', username, error: this.redact(this.loginError) };
    return username ? { state: 'remembered', username } : { state: 'none' };
  }

  /** QR login: relays each QR as `depot:qr`; resolves when it ends. Joins a login already in progress. */
  loginWithQr(): Promise<DepotLogin> {
    if (this.login) return this.login.promise;
    const controller = new AbortController();
    const promise = this.doLogin(controller.signal).finally(() => {
      this.login = undefined;
      this.emitStatus();
    });
    this.login = { controller, promise };
    this.emitStatus();
    return promise;
  }

  cancelLogin(): void {
    this.login?.controller.abort(new Error('login cancelled'));
  }

  /**
   * Forget the remembered login: clears `settings.depot.username` (and R6_DEPOT_USERNAME for this session).
   * DepotDownloader's own token (IsolatedStorage `account.config`) is left alone — the app never uses it
   * without a username, and the user can revoke it in the Steam mobile app (Authorized devices).
   */
  async logout(): Promise<DepotLogin> {
    this.cancelLogin();
    this.envLoginCleared = true;
    this.loginError = undefined;
    await this.updateDepotSettings({ username: undefined });
    this.emitStatus();
    return this.loginState();
  }

  /** Cancel every queued and running download (the builds folder moved, or the app quits). */
  cancelAll(): void {
    for (const j of this.queue.jobs()) this.queue.cancel(j.jobId);
  }

  /** Stops the QR login and every download (DepotDownloader is killed through the AbortSignals). */
  dispose(): void {
    this.cancelLogin();
    this.cancelAll();
    if (this.statusTimer) clearTimeout(this.statusTimer);
  }

  // ── internals: settings / state ──

  /** True when a remembered Steam login exists (downloads can run without the QR prompt). */
  hasLogin(): boolean {
    return !!this.username();
  }

  /**
   * Download files from another Steam app's depot with the remembered login (e.g. the Oodle DLL from a free
   * game; DepotDownloader requests the free license itself). Uses its own logon id so it can run next to a
   * build download. Throws `DepotJobError` (`login` when not signed in).
   */
  async fetchAppFiles(o: {
    app: number;
    depot: number;
    filelist: string;
    dir: string;
    signal: AbortSignal;
    onLine?: (line: DepotLine) => void;
  }): Promise<void> {
    const username = this.username();
    if (!username)
      throw new DepotJobError(
        'a Steam login is needed: sign in with the QR code in Settings › Game files',
        'login',
      );
    const tool = await this.ensureTool();
    const args = [
      '-app',
      String(o.app),
      '-depot',
      String(o.depot),
      '-dir',
      o.dir,
      '-filelist',
      o.filelist,
      '-username',
      username,
      '-remember-password',
      '-loginid',
      String((this.loginId() + 1) >>> 0),
    ];
    const r = await this.run(tool, args, o.signal, o.onLine);
    if (r.error || (r.exitCode !== null && r.exitCode !== 0))
      throw this.runError(r, `DepotDownloader failed for app ${o.app}`);
  }

  private depotSettings(): Partial<DepotSettings> {
    return this.d.settings.get().depot ?? {};
  }

  buildsDir(): string {
    const s = this.depotSettings().buildsDir;
    return path.resolve(s?.trim() || this.d.env.buildsDir || path.join(this.d.userData, 'builds'));
  }

  private toolOverride(): string | undefined {
    const s = this.depotSettings().toolPath;
    return s?.trim() || this.d.env.toolPath || undefined;
  }

  private username(): string | undefined {
    return (
      this.depotSettings().username || (this.envLoginCleared ? undefined : this.d.env.username) || undefined
    );
  }

  private loginId(): number {
    return this.d.env.loginId ?? DEFAULT_LOGIN_ID;
  }

  private async updateDepotSettings(patch: Partial<DepotSettings>): Promise<void> {
    const cur = this.depotSettings();
    // `undefined` resets a key (settings store convention)
    await this.d.settings.update({ depot: { autoDownload: cur.autoDownload ?? false, ...patch } });
  }

  redact(text: string): string {
    let out = text;
    for (const u of new Set([this.depotSettings().username, this.d.env.username]))
      if (u && u.length >= 2) out = out.replace(new RegExp(escapeRe(u), 'gi'), '<user>');
    return out;
  }

  private log(msg: string): void {
    this.d.log(this.redact(msg));
  }

  private emitStatus(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = undefined;
    this.d.emitStatus(this.status());
  }

  private emitStatusSoon(): void {
    this.statusTimer ??= setTimeout(() => this.emitStatus(), 250);
  }

  private notifyBuild(b: GameBuild): void {
    for (const cb of this.listeners)
      try {
        cb(b);
      } catch (e) {
        this.log(`onBuildChanged listener failed: ${errMsg(e)}`);
      }
  }

  private async live(): Promise<LiveInstall | undefined> {
    if (this.d.mock) return undefined;
    try {
      return await this.d.liveInstall();
    } catch {
      return undefined;
    }
  }

  private async ensureTool(onProgress?: (f: number) => void): Promise<string> {
    const override = this.toolOverride();
    if (this.d.mock && !override)
      throw new DepotJobError('DepotDownloader is not set up (mock mode: set R6_DEPOT_TOOL)', 'tool');
    try {
      const p = await this.d.tool.ensureTool({ userData: this.d.userData, override, onProgress });
      if (!override) this.resolvedTool = p;
      this.toolError = undefined;
      return p;
    } catch (e) {
      this.toolError = errMsg(e);
      throw new DepotJobError(`DepotDownloader is not available: ${errMsg(e)}`, 'tool');
    }
  }

  private async doLogin(signal: AbortSignal): Promise<DepotLogin> {
    let tool: string;
    try {
      tool = await this.ensureTool();
    } catch (e) {
      return { state: 'error', error: errMsg(e) };
    }
    const tmp = await this.tempDir('login');
    try {
      this.log('QR login started');
      const r = await runQrLogin({
        tool,
        runDepot: this.d.tool.runDepot,
        tempDir: tmp,
        loginId: this.loginId(),
        signal,
        onQr: (p) => this.d.emitQr(p),
        settleMs: this.d.loginSettleMs,
        log: (m) => this.log(m),
      });
      if (r.username && signal.aborted) {
        // cancelled (or logged out) after the scan: do not remember the account
        this.log('QR login cancelled after it succeeded; not remembering the account');
        return this.settledLogin();
      }
      if (r.username) {
        this.loginError = undefined;
        this.envLoginCleared = false;
        await this.updateDepotSettings({ username: r.username });
        this.log('QR login: remembered <user>');
        return { state: 'remembered', username: r.username };
      }
      if (r.cancelled) {
        this.log('QR login cancelled');
        return this.settledLogin();
      }
      this.log(`QR login failed: ${r.error}`);
      return { state: 'error', error: this.redact(r.error ?? 'login failed') };
    } finally {
      await rmQuiet(tmp);
    }
  }

  private async tempDir(tag: string): Promise<string> {
    const root = this.d.tempRoot ?? os.tmpdir();
    await fs.promises.mkdir(root, { recursive: true });
    return fs.promises.mkdtemp(path.join(root, `r6-depot-${tag}-`));
  }

  // ── internals: jobs ──

  /** Build key (and code / season) of a request; throws on a request that names no build. */
  private plan(req: DepotDownloadRequest): Plan {
    if (!req || !['core', 'map', 'all'].includes(req.scope))
      throw new Error('download: scope must be core, map or all');
    if (req.scope === 'map' && !(typeof req.worldId === 'string' && /^\d+$/.test(req.worldId)))
      throw new Error('download: scope "map" needs a worldId');
    if (req.manifests) checkManifests(req.manifests);
    if (req.code !== undefined && !(Number.isSafeInteger(req.code) && req.code >= 0))
      throw new Error(`download: invalid build code ${req.code}`);
    if (req.buildKey !== undefined) {
      if (!isBuildKey(req.buildKey))
        throw new Error(`download: invalid build key ${JSON.stringify(req.buildKey)}`);
      const meta = this.store.meta(req.buildKey);
      if (!meta && !req.manifests && req.code === undefined && !/^\d+$/.test(req.buildKey))
        throw new Error(`download: unknown build ${req.buildKey}`);
      const code =
        req.code ?? meta?.codes?.[0] ?? (/^\d+$/.test(req.buildKey) ? Number(req.buildKey) : undefined);
      return { key: req.buildKey, code, season: req.season ?? meta?.season ?? this.seasonOf(code) };
    }
    let code = req.code;
    if (code === undefined && req.manifests?.[CONTENT_DEPOT])
      code = this.d.catalog.codeForManifest?.(CONTENT_DEPOT, req.manifests[CONTENT_DEPOT]);
    if (code === undefined && !req.manifests)
      throw new Error('download: give a build code, manifests or a build key');
    // Codes that share one Steam build (10030685 and 10048442 are both Y11S3.3) share one download: key
    // the build by its content manifest whenever the catalog knows the code's manifests.
    const known = req.manifests ?? (code !== undefined ? this.d.catalog.manifestsForCode(code) : undefined);
    const shared =
      known?.[CONTENT_DEPOT] && this.d.catalog.codesForManifest
        ? this.d.catalog.codesForManifest(CONTENT_DEPOT, known[CONTENT_DEPOT])
        : [];
    const key = shared.length > 1 ? buildKeyFor(undefined, known) : buildKeyFor(code, req.manifests);
    return { key, code, season: req.season ?? this.seasonOf(code) };
  }

  private seasonOf(code: number | undefined): string | undefined {
    return code === undefined ? undefined : this.d.catalog.seasonForCode?.(code);
  }

  private async runJob(task: DepotTask): Promise<void> {
    const req = task.req;
    const plan = this.plan(req);
    const key = plan.key;
    const sid = scopeId(req.scope, req.worldId);
    const root = this.store.dir;
    const buildDir = this.store.buildDir(key);
    let meta = this.store.meta(key) ?? newMeta(key);

    // 1. manifests
    const manifests =
      req.manifests ??
      (Object.keys(meta.manifests).length ? meta.manifests : undefined) ??
      (plan.code !== undefined ? this.d.catalog.manifestsForCode(plan.code) : undefined);
    if (!manifests || !Object.keys(manifests).length)
      throw new DepotJobError(
        `No Steam depot manifests are known for game build ${plan.code ?? key}${plan.season ? ` (${plan.season})` : ''}: ` +
          'the build catalog does not list it, so it cannot be downloaded.',
        'manifest',
      );
    checkManifests(manifests);
    if (Object.keys(meta.manifests).length && !sameManifests(meta.manifests, manifests))
      throw new DepotJobError(
        `build ${key} already holds other manifests (${fmtManifests(meta.manifests)}); delete it first`,
        'build',
      );
    const live = await this.live();
    if (live?.gameDir && isInside(live.gameDir, buildDir))
      throw new DepotJobError(
        `the builds folder ${this.buildsDir()} is inside the game install; choose another folder`,
      );
    meta.manifests = { ...manifests };
    const sameBuild = manifests[CONTENT_DEPOT]
      ? (this.d.catalog.codesForManifest?.(CONTENT_DEPOT, manifests[CONTENT_DEPOT]) ?? [])
      : [];
    const codes = [...(meta.codes ?? []), ...(plan.code !== undefined ? [plan.code] : []), ...sameBuild];
    if (codes.length) meta.codes = [...new Set(codes)];
    meta.season ??= plan.season;

    // 2. tool
    task.update({ state: 'tool', message: 'preparing DepotDownloader' });
    const tool = await this.ensureTool();
    task.checkCancelled();

    // 3. login (never prompts)
    task.update({ state: 'login', message: 'checking the Steam login' });
    const username = this.username();
    if (!username)
      throw new DepotJobError(
        'Steam login needed: sign in once with the Steam mobile app (QR code) under Settings → Game files.',
        'login',
      );
    const auth = ['-username', username, '-remember-password', '-loginid', String(this.loginId())];

    // 4. manifest listings (cached in .r6-build.json)
    task.update({ state: 'manifest', message: 'reading the depot manifests' });
    const depots = Object.keys(manifests).sort((a, b) =>
      a === CONTENT_DEPOT ? -1 : b === CONTENT_DEPOT ? 1 : a.localeCompare(b),
    );
    const toRead = depots.filter((d) => String(meta.listings[d]?.manifestId) !== manifests[d]);
    if (toRead.length) {
      const got = await this.fetchListings(
        tool,
        auth,
        toRead.map((d) => [d, manifests[d]]),
        task,
      );
      for (const d of toRead) meta.listings[d] = got.get(d) as DepotListing;
    }
    meta = await this.saveMeta(meta, root);

    // 5. selection
    const tier = this.d.settings.get().assets.textureTier;
    const selected: Needed[] = [];
    for (const depot of depots) {
      const sel = this.d.listing.select(meta.listings[depot], {
        scope: req.scope,
        worldId: req.worldId,
        textureTier: tier,
      });
      for (const file of sel.files) if (!(file.flags & 0x40)) selected.push({ depot, file });
    }
    meta.scopeFiles[sid] = selected.map((n) => n.file.path);
    meta.lastScope = sid;
    const bytesTotal = selected.reduce((s, n) => s + n.file.size, 0);
    const present = new Map(meta.files.map((f) => [fileKey(f.path), f]));
    if (req.force) for (const n of selected) present.delete(fileKey(n.file.path));
    let filesDone = 0;
    let bytesDone = 0;
    const needed: Needed[] = [];
    for (const n of selected) {
      const have = present.get(fileKey(n.file.path));
      if (have && have.size === n.file.size && have.sha.toLowerCase() === n.file.sha.toLowerCase()) {
        filesDone++;
        bytesDone += n.file.size;
      } else needed.push(n);
    }
    task.update(
      {
        state: 'downloading',
        filesTotal: selected.length,
        bytesTotal,
        filesDone,
        bytesDone,
        message: `${needed.length} of ${selected.length} files needed`,
      },
      true,
    );
    this.log(
      `job ${task.jobId}: build ${key} ${sid}: ${selected.length} files, ${needed.length} needed (${fmtBytes(bytesTotal)} selected)`,
    );
    meta = await this.saveMeta(meta, root);
    if (!needed.length) {
      this.notifyBuild(this.store.get(key) as GameBuild);
      return;
    }

    // 6. reuse identical files from other builds / the live install (copies only)
    let toFetch = needed;
    let validate = !!req.force;
    if (!req.force) {
      const copied = await this.reuse(key, needed, buildDir, live, tool, auth, task);
      // a large copy (size-checked only: > 64 MiB) stays in the file list and is `-validate`d by DepotDownloader
      // chunk by chunk, which reads it locally and downloads only chunks that differ; SHA-1-checked copies are done
      const trusted = copied.filter((c) => c.verified === 'sha');
      if (trusted.length !== copied.length) validate = true;
      const done = new Set(trusted.map((c) => c.n));
      toFetch = needed.filter((n) => !done.has(n));
      for (const c of trusted) {
        filesDone++;
        bytesDone += c.n.file.size;
      }
      if (trusted.length) {
        task.update({ filesDone, bytesDone }, true);
        meta = await this.saveMeta(
          addFiles(
            meta,
            trusted.map((c) => toBuildFile(c.n, c.verified)),
          ),
          root,
        );
      }
    }

    // 7–8. download what is left
    const finished = new Set<string>();
    if (toFetch.length) {
      const base = { files: filesDone, bytes: bytesDone };
      try {
        await this.downloadFiles(
          tool,
          auth,
          buildDir,
          manifests,
          meta.listings,
          toFetch,
          validate,
          task,
          base,
          finished,
        );
      } catch (e) {
        // keep what finished before the error / cancel
        const done = toFetch.filter((n) => finished.has(fileKey(n.file.path)));
        const ok = await this.verifyAll(buildDir, done, undefined);
        if (ok.good.length) {
          meta = await this.saveMeta(addFiles(meta, ok.good), root);
          this.notifyBuild(this.store.get(key) as GameBuild);
        }
        throw e;
      }
    }

    // 9. verify
    task.update({ state: 'verifying', message: `verifying ${toFetch.length} files` }, true);
    const res = await this.verifyAll(buildDir, toFetch, task.signal, (i) =>
      task.update({ message: `verifying ${i}/${toFetch.length}` }),
    );
    meta = await this.saveMeta(addFiles(meta, res.good), root);
    const build = this.store.get(key) as GameBuild;
    this.notifyBuild(build);
    if (res.bad.length) {
      const first = res.bad[0];
      throw new DepotJobError(
        `${res.bad.length} of ${toFetch.length} downloaded files failed verification (${first.path}: ${first.reason})`,
      );
    }
    this.log(
      `job ${task.jobId}: build ${key} ${sid} done: ${build.files?.present}/${build.files?.total} files, ${fmtBytes(build.bytesOnDisk ?? 0)} on disk`,
    );
  }

  private async saveMeta(meta: BuildMeta, root: string): Promise<BuildMeta> {
    try {
      await this.store.save(meta, root);
    } catch (e) {
      throw new DepotJobError(errMsg(e));
    }
    this.emitStatus();
    return this.store.meta(meta.key) ?? meta;
  }

  /** `-manifest-only` listing of one depot manifest. */
  /**
   * `-manifest-only` listings of several depot manifests in ONE DepotDownloader run (one Steam login:
   * `-depot A B -manifest X Y`). Listings already known (memory or any build's `.r6-build.json`) are not fetched.
   */
  private async fetchListings(
    tool: string,
    auth: string[],
    wanted: [depot: string, manifest: string][],
    task: DepotTask,
  ): Promise<Map<string, DepotListing>> {
    const out = new Map<string, DepotListing>();
    const missing: [string, string][] = [];
    for (const [depot, manifest] of wanted) {
      const known = this.listingCache.get(`${depot}_${manifest}`) ?? this.cachedListing(depot, manifest);
      if (known) out.set(depot, known);
      else missing.push([depot, manifest]);
    }
    if (!missing.length) return out;
    const tmp = await this.tempDir('manifest');
    try {
      task.update({ message: `reading manifests ${missing.map(([d, m]) => `${d}/${m}`).join(', ')}` });
      const args = [
        '-app',
        SIEGE_APP,
        '-depot',
        ...missing.map(([d]) => d),
        '-manifest',
        ...missing.map(([, m]) => m),
        '-manifest-only',
        '-dir',
        tmp,
        ...auth,
      ];
      const r = await this.run(tool, args, task.signal);
      task.checkCancelled();
      for (const [depot, manifest] of missing) {
        let text: string;
        try {
          text = await fs.promises.readFile(path.join(tmp, `manifest_${depot}_${manifest}.txt`), 'utf8');
        } catch {
          throw this.runError(r, `DepotDownloader wrote no listing for depot ${depot} manifest ${manifest}`);
        }
        const listing = this.d.listing.parse(text);
        if (String(listing.manifestId) !== manifest || String(listing.depotId) !== depot)
          throw new DepotJobError(
            `listing is for ${listing.depotId}/${listing.manifestId}, expected ${depot}/${manifest}`,
          );
        this.listingCache.set(`${depot}_${manifest}`, listing);
        out.set(depot, listing);
      }
      return out;
    } finally {
      await rmQuiet(tmp);
    }
  }

  private cachedListing(depot: string, manifest: string): DepotListing | undefined {
    for (const m of this.store.metas()) {
      const l = m.listings[depot];
      if (l && String(l.manifestId) === manifest) return l;
    }
    return undefined;
  }

  /**
   * Copy needed files that another local build (or the live install) holds with the same SHA-1 and size.
   * Copies go to a temp name in the target folder and are renamed into place after the size (and, ≤ 64 MiB,
   * SHA-1) check. Never hard-links, never writes the source.
   */
  private async reuse(
    key: GameBuildKey,
    needed: Needed[],
    buildDir: string,
    live: LiveInstall | undefined,
    tool: string,
    auth: string[],
    task: DepotTask,
  ): Promise<{ n: Needed; verified: 'sha' | 'size'; live: boolean }[]> {
    type Source = { dir: string; path: string; live: boolean };
    const bySha = new Map<string, Source>();
    const add = (sha: string, size: number, s: Source) => {
      const k = `${sha.toLowerCase()}:${size}`;
      if (!bySha.has(k)) bySha.set(k, s);
    };
    for (const m of this.store.metas()) {
      if (m.key === key) continue;
      const dir = this.store.buildDir(m.key);
      for (const f of m.files) add(f.sha, f.size, { dir, path: f.path, live: false });
    }
    // the live install: its files' SHA-1s come from the listing of its installed manifests
    if (live?.gameDir && live.manifests) {
      const gameDir = live.gameDir;
      const wanted = Object.entries(live.manifests).filter(
        ([depot, manifest]) =>
          DEPOT_RE.test(depot) && MANIFEST_RE.test(manifest) && needed.some((n) => n.depot === depot),
      );
      if (wanted.length)
        try {
          const got = await this.fetchListings(tool, auth, wanted, task);
          for (const l of got.values())
            for (const f of l.files)
              if (!(f.flags & 0x40)) add(f.sha, f.size, { dir: gameDir, path: f.path, live: true });
        } catch (e) {
          if (e instanceof DepotCancelledError || task.signal.aborted)
            throw new DepotCancelledError(task.jobId);
          this.log(`live install listings unavailable: ${errMsg(e)}`);
        }
    }
    const copied: { n: Needed; verified: 'sha' | 'size'; live: boolean }[] = [];
    const candidates = needed.filter((n) => bySha.has(`${n.file.sha.toLowerCase()}:${n.file.size}`));
    if (!candidates.length) return copied;
    task.update({ message: `copying ${candidates.length} identical files from local builds` }, true);
    for (const n of candidates) {
      task.checkCancelled();
      const src = bySha.get(`${n.file.sha.toLowerCase()}:${n.file.size}`) as Source;
      try {
        const from = filePath(src.dir, src.path);
        const to = filePath(buildDir, n.file.path);
        if (path.resolve(from).toLowerCase() === path.resolve(to).toLowerCase()) continue;
        const st = await fs.promises.stat(from);
        if (!st.isFile() || st.size !== n.file.size) continue;
        await fs.promises.mkdir(path.dirname(to), { recursive: true });
        const tmp = `${to}.r6copy`;
        await fs.promises.copyFile(from, tmp);
        const v = await verifyFile(buildDir, { ...n.file, path: `${n.file.path}.r6copy` }, task.signal);
        if (!v.ok) {
          await fs.promises.rm(tmp, { force: true });
          this.log(
            `copy of ${n.file.path} from ${src.live ? 'the install' : 'a build'} rejected: ${v.reason}`,
          );
          continue;
        }
        await fs.promises.rm(to, { force: true });
        await fs.promises.rename(tmp, to);
        copied.push({ n, verified: v.verified, live: src.live });
        task.update({ message: `copied ${copied.length}/${candidates.length} identical files` });
      } catch (e) {
        if (e instanceof DepotCancelledError || task.signal.aborted)
          throw new DepotCancelledError(task.jobId);
        this.log(`copy of ${n.file.path} failed: ${errMsg(e)}`);
      }
    }
    this.log(`job ${task.jobId}: reused ${copied.length}/${candidates.length} identical files`);
    return copied;
  }

  private async downloadFiles(
    tool: string,
    auth: string[],
    buildDir: string,
    manifests: Record<string, string>,
    listings: Record<string, DepotListing>,
    toFetch: Needed[],
    validate: boolean,
    task: DepotTask,
    base: { files: number; bytes: number },
    finished: Set<string>,
  ): Promise<void> {
    await fs.promises.mkdir(buildDir, { recursive: true });
    const sizes = new Map(toFetch.map((n) => [fileKey(n.file.path), n.file.size]));
    const fetchBytes = toFetch.reduce((s, n) => s + n.file.size, 0);
    const rootKey = `${fileKey(buildDir)}/`;
    let doneFiles = 0;
    let doneBytes = 0;
    const tmp = await this.tempDir('filelist');
    try {
      const byDepot = new Map<string, DepotFile[]>();
      for (const n of toFetch) byDepot.set(n.depot, [...(byDepot.get(n.depot) ?? []), n.file]);
      // one run (one Steam login) for every depot, unless a wanted path also exists in another of the run's
      // depots: the file list applies to all depots of a run, so such depots get a run each
      const paths = new Map(
        [...byDepot.keys()].map((d) => [d, new Set((listings[d]?.files ?? []).map((f) => fileKey(f.path)))]),
      );
      const collide = toFetch.some((n) =>
        [...byDepot.keys()].some((d) => d !== n.depot && paths.get(d)?.has(fileKey(n.file.path))),
      );
      const runs: string[][] = collide ? [...byDepot.keys()].map((d) => [d]) : [[...byDepot.keys()]];
      for (const [ri, depots] of runs.entries()) {
        task.checkCancelled();
        const files = depots.flatMap((d) => byDepot.get(d) ?? []);
        const runBytes = files.reduce((s, f) => s + f.size, 0);
        const before = doneBytes;
        const list = path.join(tmp, `filelist_${ri}.txt`);
        await fs.promises.writeFile(list, this.d.listing.toFilelist(files));
        const args = [
          '-app',
          SIEGE_APP,
          '-depot',
          ...depots,
          '-manifest',
          ...depots.map((d) => manifests[d]),
          '-dir',
          buildDir,
          '-filelist',
          list,
          ...auth,
        ];
        const max = this.depotSettings().maxDownloads;
        if (typeof max === 'number' && max > 0) args.push('-max-downloads', String(Math.round(max)));
        if (validate) args.push('-validate');
        const part = runs.length > 1 ? `, ${ri + 1}/${runs.length}` : '';
        task.update(
          { message: `downloading ${files.length} files (depot ${depots.join(', ')}${part})` },
          true,
        );
        const r = await this.run(tool, args, task.signal, (line) => {
          if (line.kind !== 'progress') return;
          let k = fileKey(line.file);
          if (k.startsWith(rootKey)) k = k.slice(rootKey.length);
          const size = sizes.get(k);
          if (size !== undefined && !finished.has(k)) {
            finished.add(k);
            doneFiles++;
            doneBytes += size;
          }
          // DepotDownloader prints a line per finished file with the percentage of this run's bytes: use it to
          // move between finished files
          const est = before + Math.min(runBytes, (Math.max(0, line.percent) / 100) * runBytes);
          task.update({
            filesDone: base.files + doneFiles,
            bytesDone: base.bytes + Math.min(fetchBytes, Math.max(doneBytes, est)),
          });
        });
        task.checkCancelled();
        if (r.error || (r.exitCode !== 0 && r.exitCode !== null))
          throw this.runError(r, `DepotDownloader failed on depot ${depots.join(', ')}`);
      }
    } finally {
      await rmQuiet(tmp);
    }
  }

  private async verifyAll(
    buildDir: string,
    list: Needed[],
    signal: AbortSignal | undefined,
    onStep?: (i: number) => void,
  ): Promise<{ good: BuildFile[]; bad: { path: string; reason: string }[] }> {
    const good: BuildFile[] = [];
    const bad: { path: string; reason: string }[] = [];
    let i = 0;
    for (const n of list) {
      if (signal?.aborted) throw new DepotCancelledError('verify');
      const v = await verifyFile(buildDir, n.file, signal);
      if (v.ok) good.push(toBuildFile(n, v.verified));
      else bad.push({ path: n.file.path, reason: v.reason });
      onStep?.(++i);
    }
    return { good, bad };
  }

  private async run(
    tool: string,
    args: string[],
    signal: AbortSignal,
    onLine?: (line: DepotLine) => void,
  ): Promise<DepotRunResult> {
    this.log(`run DepotDownloader ${args.join(' ')}`);
    let rateLimited = false;
    const r = await this.d.tool.runDepot(tool, args, {
      signal,
      onLine: (line, raw) => {
        if (RATE_LIMIT_RE.test(raw)) rateLimited = true;
        if (line.kind === 'error' || rateLimited) this.log(`DepotDownloader: ${raw}`);
        onLine?.(line);
      },
    });
    if (r.cancelled || signal.aborted) throw new DepotCancelledError('run');
    // Steam throttles logins per account (`Unable to login to Steam3: RateLimitExceeded`): not a bad login
    if (rateLimited)
      return {
        ...r,
        error: {
          kind: 'error',
          code: 'network',
          message:
            'Steam is limiting logins for this account right now (RateLimitExceeded); wait a few minutes',
        },
      };
    if (r.error?.code === 'login') {
      this.loginError = `Steam rejected the remembered login: ${r.error.message}`;
      this.emitStatus();
    }
    return r;
  }

  private runError(r: DepotRunResult, fallback: string): DepotJobError {
    const e = r.error;
    if (!e) return new DepotJobError(`${fallback} (exit code ${r.exitCode ?? 'unknown'})`);
    switch (e.code) {
      case 'login':
        return new DepotJobError(
          `Steam login failed: ${e.message}. Sign in again with the QR code.`,
          'login',
        );
      case 'notAvailable':
      case 'accessDenied':
        return new DepotJobError(`Steam refused the download: ${e.message}`, 'login');
      case 'manifest':
        return new DepotJobError(`Steam does not serve this manifest: ${e.message}`, 'manifest');
      default:
        return new DepotJobError(`${fallback}: ${e.message}`);
    }
  }
}

function toBuildFile(n: Needed, verified: 'sha' | 'size'): BuildFile {
  return { path: n.file.path, size: n.file.size, sha: n.file.sha.toLowerCase(), depot: n.depot, verified };
}

function addFiles(meta: BuildMeta, files: BuildFile[]): BuildMeta {
  const byKey = new Map(meta.files.map((f) => [fileKey(f.path), f]));
  for (const f of files) byKey.set(fileKey(f.path), f);
  meta.files = [...byKey.values()];
  return meta;
}

function checkManifests(m: Record<string, string>): void {
  if (!m || typeof m !== 'object') throw new Error('manifests must be { depot: manifest }');
  for (const [d, id] of Object.entries(m))
    if (!DEPOT_RE.test(d) || typeof id !== 'string' || !MANIFEST_RE.test(id))
      throw new Error(`invalid depot manifest ${d}=${String(id)}`);
}

function sameManifests(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

function fmtManifests(m: Record<string, string>): string {
  return Object.entries(m)
    .map(([d, id]) => `${d}:${id}`)
    .join(', ');
}

export function fmtBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} kB`;
  return `${n} B`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function rmQuiet(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* temp */
  }
}
