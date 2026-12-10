/**
 * Replay library service (unit 18), independent of Electron so it can be unit-tested.
 *
 * Sources (merged by matchId; priority game > extra > archive):
 *   game     <replayDir>/Match-*                 (install detection)
 *   extra    settings.core.replayDirs            (a dir of matches, or a single Match-* folder)
 *   archive  settings.library.archiveDir ?? <userData>/archive
 * Summaries come from the parse worker (`summarizeMatch`) and are cached on disk keyed by the
 * folder's .rec size + mtime set. Rounds are parsed in the worker through RoundCache; each parsed
 * round's RoundStats is cached so `getMatch` can return match stats without re-parsing. A chokidar
 * watcher (DissectTmp ignored, debounced) rescans and emits `library:changed`. Archiving copies
 * folders (never moves/deletes game files); auto-archive runs after scans when enabled.
 *
 * Round loads report `library:roundProgress` (unit 32): every `getRound` emits its cache lookup / parse
 * steps (0..0.9) and `transfer` (0.9) before the round is handed to IPC, or `error`. Mock rounds report
 * the same phases, as a simulated parse when `mockParseMs` is set (e2e of the loading screen); in mock
 * mode a file ref `mock://error/…` fails like an unreadable replay.
 *
 * Phase 5 (unit 76, ./format.ts): every summary carries `season`, `code` (first readable round header) and
 * `format`. A match whose summary fails stays listed (`format: 'unsupported'` or the failure in `formatReason`,
 * built from the round headers that still read; not disk-cached so a later scan retries). A round that fails to
 * parse (e.g. a truncated `.rec`) fails alone with a clear message; the match's other rounds still open.
 * `getRound` sets `RoundData.build` from the build resolver (`ctx.use('builds')`); when nothing local serves the
 * round and `settings.depot.autoDownload` is on, it queues the download (core + map) without waiting for it.
 *
 * Cancellation (unit 97): a `getRound` with `opts.handle` is cancelled by `releaseRound(handle)` (the renderer
 * left the round: Back, round switch, unmount). It rejects at once with CancelledError, emits no further progress
 * and no `error`, then `library:roundCancelled`. Its consumer leaves the round cache load, which stops the parse
 * (or cache decode) when no other request waits for it — the launch prefetch and the stats warm-up hold no
 * handle, so they keep their loads. Rounds parse and decode in a WorkerPool (./index.ts), not the shared parse
 * worker, so a cancelled parse ends its own worker and nothing else.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  computeMatchStats,
  computeRoundStats,
  createMockLibrary,
  createMockMatchDetail,
  createMockRound,
  type DeepPartial,
  type DepotDownloadRequest,
  type InstallInfo,
  type IpcEvent,
  type IpcEventMap,
  type MatchDetail,
  type MatchSummary,
  type ReplayBuildNeed,
  type ReplayBuildQuery,
  type RoundData,
  type RoundLoadOptions,
  type RoundLoadProgress,
  type RoundRef,
  type RoundStats,
  type Settings,
} from '@r6/shared';
import { abortableDelay, CancelledError, isCancelled, throwIfAborted } from '../workers/abort';
import { archiveMatchFolder, assertSafeArchiveRoot, isArchiveComplete } from './archive';
import {
  fileSig,
  isRecName,
  listMatchFolders,
  type MatchFolder,
  mapLimit,
  normPath,
  readMatchFolder,
} from './folders';
import { errorText, fallbackSummary, identifySummary, type ReplayIdent, roundErrorMessage } from './format';
import { type ParseProgressStep, RoundCache, type RoundCacheProgress } from './roundCache';
import { SummaryCache } from './summaryCache';
import { LibraryWatcher } from './watcher';

export type MatchSource = MatchSummary['source'];

export interface LibraryDeps {
  mock: boolean;
  /**
   * Auto-archive into `defaultArchiveDir` even without an explicit settings.library.archiveDir.
   * The app passes false (archiving is opt-in: choosing an archive folder turns it on).
   */
  autoArchiveDefault: boolean;
  /** Cache dir (`<userData>/cache`); undefined disables disk caches. */
  dataCache?: string;
  /** Archive dir used when settings.library.archiveDir is unset. */
  defaultArchiveDir: string;
  /** App build id; invalidates disk caches when the app/parser changes. */
  buildId: string;
  getSettings(): Settings;
  updateSettings(patch: DeepPartial<Settings>): Promise<Settings>;
  onSettingsChange?(cb: (next: Settings, prev: Settings) => void): () => void;
  detectInstall(): Promise<InstallInfo>;
  summarize(folder: string, source: MatchSource): Promise<MatchSummary>;
  /** Parse a round (`signal`: nobody waits for it any more, unit 97). */
  parse(file: string, onProgress?: (p: ParseProgressStep) => void, signal?: AbortSignal): Promise<RoundData>;
  /** Decode a round cache file off the main thread (unit 97; RoundCacheOptions.decode). Default: in-thread. */
  decodeCached?(file: string, signal?: AbortSignal): Promise<RoundData>;
  /** A round is likely to be opened soon (a match was opened): e.g. start the parse worker (unit 97). */
  prewarm?(): void;
  emit<E extends IpcEvent>(event: E, payload: IpcEventMap[E]): void;
  log(msg: string): void;
  /** Allow file watching (default true; settings.library.watch still applies). */
  watch?: boolean;
  /** Parse a viewed match's rounds in the background to fill its stats (default true). */
  warmStats?: boolean;
  debounceMs?: number;
  /** Auto-archive skips files modified more recently than this (default 60 s). */
  archiveMinAgeMs?: number;
  /** Minimum delay before retrying files that were still being written (default 5 s). */
  archiveRetryMs?: number;
  /** Manual archiving skips files modified this recently (the game may still be writing; default 5 s). */
  manualArchiveMinAgeMs?: number;
  /** Mock mode: simulate a parse of this many ms with progress for every getRound (default 0 = instant). */
  mockParseMs?: number;
  /** Header `version` + `code` of a round (default: header-only read of the real file). */
  readIdent?(file: string): Promise<ReplayIdent>;
  /** Summary of a match whose `summarize` failed (default: ./format.ts `fallbackSummary`). */
  fallbackSummary?(mf: MatchFolder, source: MatchSource, error: unknown): Promise<MatchSummary>;
  /** Which game build serves a round (unit 76 `ctx.use('builds').resolve`); unset → rounds get no `build`. */
  resolveBuild?(q: ReplayBuildQuery): Promise<ReplayBuildNeed>;
  /** Queue a download of game files (unit 75 `ctx.use('depot').download`), used when `settings.depot.autoDownload`. */
  downloadBuild?(req: DepotDownloadRequest): Promise<{ jobId: string }>;
  /** Resolves when a download job ends (unit 75 `waitFor`); until then the same download is not queued again. */
  waitDownload?(jobId: string): Promise<unknown>;
}

/** Steps of the simulated mock parse (mirrors the parse worker's phases). */
const MOCK_PARSE_STEPS: { phase: RoundLoadProgress['phase']; step?: string }[] = [
  { phase: 'read' },
  { phase: 'container' },
  ...['possession', 'pawns', 'matchEvents', 'weapons', 'devices', 'health', 'loadouts', 'misc'].map(
    (step) => ({ phase: 'decode' as const, step }),
  ),
  { phase: 'assemble' },
];

/** Share of a getRound's progress before the hand-off to the renderer. */
export const ROUND_LOAD_SHARE = 0.9;

/** Message of the CancelledError a cancelled `getRound` rejects with. */
export const ROUND_CANCELLED = 'Round load cancelled';

type ReportRound = (p: Omit<RoundLoadProgress, 'ref'>) => void;

interface Scanned {
  mf: MatchFolder;
  source: MatchSource;
  summary: MatchSummary;
}

const SOURCE_RANK: Record<MatchSource, number> = { game: 0, extra: 1, archive: 2, mock: 3 };

function fingerprint(list: MatchSummary[], folders: Map<string, MatchFolder>): string {
  return list
    .map((m) => `${m.matchId}:${m.source}:${m.archived ? 1 : 0}:${folders.get(m.matchId)?.sig ?? ''}`)
    .join('\n');
}

export class LibraryService {
  private matches: MatchSummary[] | undefined;
  /** matchId → primary folder of the current list. */
  private primary = new Map<string, MatchFolder>();
  /** normPath(.rec) → { matchId, roundIndex } of the current list. */
  private fileIndex = new Map<string, { matchId: string; roundIndex: number }>();
  /** Folders of directly opened rounds (R6_OPEN_REPLAY / file refs) outside the library. */
  private opened = new Map<string, string>();
  private openedSummaries = new Map<string, MatchSummary>();
  private readonly cache: SummaryCache;
  private readonly rounds: RoundCache;
  private readonly watcher: LibraryWatcher;
  private scanChain: Promise<unknown> = Promise.resolve();
  private pendingScan: Promise<MatchSummary[]> | undefined;
  private forceEmit = false;
  /** Manually archived matches with files left for a later pass (still being written). */
  private manualPending = new Set<string>();
  private archiving: Promise<void> | undefined;
  private archiveRetry: ReturnType<typeof setTimeout> | undefined;
  private mockArchived = new Set<string>();
  private interactive = 0;
  private idleWaiters: (() => void)[] = [];
  private warmTarget: string | undefined;
  private warming: Promise<void> | undefined;
  private warmFailed = new Set<string>();
  private unsubscribe: (() => void) | undefined;
  private disposed = false;
  /** `<code>:<scope>:<worldId>` → job id of downloads this service queued that have not ended yet. */
  private downloads = new Map<string, Promise<string>>();
  /** Pending `getRound` requests with a handle (unit 97): handle → its abort controller and ref. */
  private requests = new Map<string, { ac: AbortController; ref: RoundRef | { mock: number } }>();

  constructor(private readonly d: LibraryDeps) {
    const cacheDir = d.mock ? undefined : d.dataCache;
    this.cache = new SummaryCache(
      cacheDir ? path.join(cacheDir, 'library-summaries.json') : undefined,
      d.buildId,
      d.log,
    );
    this.rounds = new RoundCache({
      parse: (f, cb, signal) => d.parse(f, cb, signal),
      decode: d.decodeCached,
      dir: cacheDir ? path.join(cacheDir, 'rounds') : undefined,
      buildId: d.buildId,
      log: d.log,
    });
    this.watcher = new LibraryWatcher(() => void this.requestScan(), {
      debounceMs: d.debounceMs,
      log: d.log,
    });
  }

  /** Start background work: initial scan, watchers, settings subscription. */
  start(): void {
    if (this.d.mock) return;
    this.unsubscribe = this.d.onSettingsChange?.((next, prev) => {
      const rel = (s: Settings) => JSON.stringify([s.core, s.library]);
      if (rel(next) !== rel(prev)) void this.requestScan();
    });
    void this.requestScan().catch((e) => this.d.log(`initial scan failed: ${String(e)}`));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.unsubscribe?.();
    if (this.archiveRetry) clearTimeout(this.archiveRetry);
    this.warmTarget = undefined;
    // scanChain covers the running scan too (pendingScan is cleared once a scan starts).
    await Promise.allSettled([this.scanChain, this.archiving, this.warming]);
    await this.watcher.close();
    await this.cache.flush();
    await this.rounds.idle();
  }

  // ── sources ──

  archiveDir(s = this.d.getSettings()): string {
    return path.resolve(s.library.archiveDir || this.d.defaultArchiveDir);
  }

  private async sources(): Promise<{ dir: string; source: MatchSource }[]> {
    const s = this.d.getSettings();
    const inst = await this.d.detectInstall();
    const out: { dir: string; source: MatchSource }[] = [];
    const seen = new Set<string>();
    const add = (dir: string | undefined, source: MatchSource) => {
      if (!dir) return;
      const n = normPath(dir);
      if (seen.has(n)) return;
      seen.add(n);
      out.push({ dir: path.resolve(dir), source });
    };
    // Dir labels: game > archive > extra (an extra dir that is also the archive counts as the archive).
    add(inst.replayDir, 'game');
    add(this.archiveDir(s), 'archive');
    for (const d of s.core.replayDirs) add(d, 'extra');
    return out;
  }

  // ── scanning ──

  /**
   * Queue a scan (joins a queued-but-not-started one). Emits `library:changed` when the list changed,
   * or always with `forceEmit` (explicit rescans).
   */
  requestScan(forceEmit = false): Promise<MatchSummary[]> {
    if (this.d.mock) return Promise.resolve(this.mockList());
    if (forceEmit) this.forceEmit = true;
    if (this.pendingScan) return this.pendingScan;
    const p = this.scanChain.then(() => {
      this.pendingScan = undefined;
      const force = this.forceEmit;
      this.forceEmit = false;
      return this.doScan(force);
    });
    this.pendingScan = p;
    this.scanChain = p.catch(() => undefined);
    return p;
  }

  private async doScan(forceEmit: boolean): Promise<MatchSummary[]> {
    const t0 = Date.now();
    const sources = await this.sources();
    const found: { mf: MatchFolder; source: MatchSource }[] = [];
    const perSource = await Promise.all(sources.map((src) => listMatchFolders(src.dir)));
    sources.forEach((src, i) => {
      for (const mf of perSource[i]) found.push({ mf, source: src.source });
    });
    let done = 0;
    let summarized = 0;
    const total = found.length;
    const scanned = await mapLimit(found, 4, async ({ mf, source }): Promise<Scanned | undefined> => {
      let summary = this.cache.getSummary(mf.folder, mf.sig);
      if (!summary) {
        summary = await this.summarizeFolder(mf, source);
        if (summary) summarized++;
      }
      this.d.emit('library:scanProgress', { done: ++done, total });
      return summary ? { mf, source, summary } : undefined;
    });
    const prevFp = this.matches ? fingerprint(this.matches, this.primary) : undefined;
    this.applyScan(scanned.filter((x): x is Scanned => !!x));
    this.cache.prune(new Set(found.map((f) => normPath(f.mf.folder))));
    this.cache.scheduleSave();
    const list = this.matches ?? [];
    this.d.log(
      `scan: ${list.length} matches from ${sources.length} dirs (${summarized} summarized, ${Date.now() - t0} ms)`,
    );
    if (forceEmit || (prevFp !== undefined && prevFp !== fingerprint(list, this.primary)))
      this.d.emit('library:changed', list);
    void this.afterScan(sources.map((s) => s.dir));
    return list;
  }

  /**
   * Summary + identity of one match folder. A failing summary is replaced by the fallback (kept in the list, not
   * cached); undefined only when even that fails.
   */
  private async summarizeFolder(mf: MatchFolder, source: MatchSource): Promise<MatchSummary | undefined> {
    let raw: MatchSummary;
    try {
      raw = await this.d.summarize(mf.folder, source);
    } catch (e) {
      try {
        const fb = await (this.d.fallbackSummary ?? fallbackSummary)(mf, source, e);
        this.d.log(`summary failed ${mf.matchId}: ${errorText(e)} (listed as ${fb.format ?? 'full'})`);
        return fb;
      } catch (e2) {
        this.d.log(`skip ${mf.matchId}: ${errorText(e)}; ${errorText(e2)}`);
        return undefined;
      }
    }
    const summary = await identifySummary(raw, this.d.readIdent);
    this.cache.setSummary(mf.folder, mf.sig, summary);
    return summary;
  }

  private applyScan(items: Scanned[]): void {
    const byId = new Map<string, Scanned[]>();
    for (const it of items) {
      const id = it.summary.matchId || it.mf.matchId;
      const arr = byId.get(id) ?? [];
      arr.push(it);
      byId.set(id, arr);
    }
    const list: MatchSummary[] = [];
    const primary = new Map<string, MatchFolder>();
    const fileIndex = new Map<string, { matchId: string; roundIndex: number }>();
    for (const [id, group] of byId) {
      group.sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source]);
      const best = group[0];
      const archiveCopy = group.find((g) => g.source === 'archive');
      const archived = best.source === 'archive' || isArchiveComplete(best.mf, archiveCopy?.mf);
      const m: MatchSummary = { ...best.summary, matchId: id, source: best.source, archived };
      list.push(m);
      primary.set(id, best.mf);
      m.rounds.forEach((r) => {
        fileIndex.set(normPath(r.file), { matchId: id, roundIndex: r.roundIndex });
      });
    }
    list.sort((a, b) => b.startTime - a.startTime || (a.matchId < b.matchId ? 1 : -1));
    this.matches = list;
    this.primary = primary;
    this.fileIndex = fileIndex;
  }

  private async afterScan(dirs: string[]): Promise<void> {
    if (this.disposed) return;
    const s = this.d.getSettings();
    try {
      const existing: string[] = [];
      for (const d of dirs)
        if (
          await fsp
            .stat(d)
            .then((st) => st.isDirectory())
            .catch(() => false)
        )
          existing.push(d);
      await this.watcher.setDirs(s.library.watch && this.d.watch !== false ? existing : []);
    } catch (e) {
      this.d.log(`watch setup failed: ${String(e)}`);
    }
    this.maybeAutoArchive();
  }

  // ── public API ──

  private mockList(): MatchSummary[] {
    return createMockLibrary().map((m) => (this.mockArchived.has(m.matchId) ? { ...m, archived: true } : m));
  }

  async list(): Promise<MatchSummary[]> {
    if (this.d.mock) return this.mockList();
    return this.matches ?? (await this.requestScan());
  }

  /** Scan now and always emit `library:changed` (once). */
  rescan(): Promise<MatchSummary[]> {
    if (this.d.mock) {
      const list = this.mockList();
      this.d.emit('library:changed', list);
      return Promise.resolve(list);
    }
    return this.requestScan(true);
  }

  async addReplayDir(dir: string): Promise<void> {
    if (this.d.mock) {
      const s = this.d.getSettings();
      await this.d.updateSettings({ core: { replayDirs: [...new Set([...s.core.replayDirs, dir])] } });
      this.d.emit('library:changed', this.mockList());
      return;
    }
    const abs = path.resolve(dir);
    const st = await fsp.stat(abs).catch(() => undefined);
    if (!st?.isDirectory()) throw new Error(`Not a folder: ${dir}`);
    const s = this.d.getSettings();
    if (!s.core.replayDirs.some((d) => normPath(d) === normPath(abs)))
      await this.d.updateSettings({ core: { replayDirs: [...s.core.replayDirs, abs] } });
    await this.rescan();
  }

  private findSummary(matchId: string): MatchSummary | undefined {
    return this.matches?.find((m) => m.matchId === matchId) ?? this.openedSummaries.get(matchId);
  }

  private async summaryFor(matchId: string): Promise<MatchSummary | undefined> {
    await this.list();
    const hit = this.findSummary(matchId);
    if (hit) return hit;
    const folder = this.opened.get(matchId);
    if (!folder) return undefined;
    let s: MatchSummary;
    try {
      s = await identifySummary(await this.d.summarize(folder, 'extra'), this.d.readIdent);
    } catch (e) {
      const mf = await readMatchFolder(folder);
      if (!mf) throw e;
      s = await (this.d.fallbackSummary ?? fallbackSummary)(mf, 'extra', e);
    }
    this.openedSummaries.set(matchId, s);
    return s;
  }

  private statsFor(m: MatchSummary): (RoundStats | undefined)[] {
    return m.rounds.map((r) => {
      const mf = this.primary.get(m.matchId);
      const name = path.basename(r.file);
      const f = mf?.files.find((x) => x.name.toLowerCase() === name.toLowerCase());
      const sig = f ? fileSig(f) : `${r.size}:?`;
      return this.cache.getRoundStats(path.dirname(r.file), name, sig);
    });
  }

  /**
   * The match with stats over the rounds parsed so far. A partial result carries `statsRounds`, so the
   * library shows the scoreboard filling in, and a round that cannot be parsed does not hide the rest.
   */
  private detailOf(m: MatchSummary): MatchDetail {
    const stats = this.statsFor(m);
    const have = stats.filter((x): x is RoundStats => !!x);
    const total = m.rounds.length;
    const failed = m.rounds.filter((r, i) => !stats[i] && this.warmFailed.has(normPath(r.file))).length;
    const out: MatchDetail = have.length ? { ...m, stats: computeMatchStats(have) } : { ...m };
    if (total > 0 && have.length < total) out.statsRounds = { parsed: have.length, failed, total };
    return out;
  }

  async getMatch(matchId: string): Promise<MatchDetail | null> {
    if (this.d.mock) {
      const m = createMockMatchDetail(matchId);
      return m ? { ...m, archived: m.archived || this.mockArchived.has(matchId) } : null;
    }
    const m = await this.summaryFor(matchId);
    if (!m) return null;
    const detail = this.detailOf(m);
    if (detail.statsRounds && m.format !== 'unsupported') this.scheduleWarm(matchId);
    // a round of this match is likely next: have the parse worker ready (unit 97)
    this.d.prewarm?.();
    return detail;
  }

  /**
   * Load a round for the player, reporting `library:roundProgress` for `ref` (see the header). `opts.handle`:
   * `releaseRound(handle)` cancels it (unit 97); `opts.signal` does the same for main-process callers.
   */
  async getRound(
    ref: RoundRef | { mock: number },
    opts: RoundLoadOptions & { signal?: AbortSignal } = {},
  ): Promise<RoundData> {
    const handle = typeof opts.handle === 'string' && opts.handle ? opts.handle : undefined;
    let ac: AbortController | undefined;
    if (handle) {
      ac = new AbortController();
      this.requests.get(handle)?.ac.abort(); // a reused handle replaces its older request
      this.requests.set(handle, { ac, ref });
      opts.signal?.addEventListener('abort', () => ac?.abort(), { once: true });
      if (opts.signal?.aborted) ac.abort();
    }
    const signal = ac?.signal ?? opts.signal;
    let last = 0;
    const report: ReportRound = (p) => {
      // a cancelled request says nothing more: the renderer already dropped its load signal
      if (signal?.aborted) return;
      last = Math.max(last, p.progress);
      try {
        this.d.emit('library:roundProgress', { ref, ...p, progress: last });
      } catch {
        /* progress is best-effort */
      }
    };
    report({ phase: 'queued', progress: 0 });
    try {
      throwIfAborted(signal, ROUND_CANCELLED);
      let round = await this.fetchRound(ref, report, signal);
      throwIfAborted(signal, ROUND_CANCELLED);
      if (!this.d.mock && !('mock' in ref) && !('file' in ref && ref.file.startsWith('mock://')))
        round = await this.withBuild(round, report);
      throwIfAborted(signal, ROUND_CANCELLED);
      report({ phase: 'transfer', progress: ROUND_LOAD_SHARE });
      return round;
    } catch (e) {
      if (signal?.aborted || isCancelled(e)) throw new CancelledError(ROUND_CANCELLED);
      const message = errorText(e);
      report({ phase: 'error', progress: last, message });
      throw e;
    } finally {
      if (handle && this.requests.get(handle)?.ac === ac) this.requests.delete(handle);
    }
  }

  /**
   * The renderer no longer waits for the request `handle` (unit 97): cancel it and tell the renderer once its
   * progress events are over. Unknown or finished handles are ignored.
   */
  releaseRound(handle: string): void {
    const r = typeof handle === 'string' ? this.requests.get(handle) : undefined;
    if (!r) return;
    this.requests.delete(handle);
    r.ac.abort();
    try {
      this.d.emit('library:roundCancelled', { ref: r.ref, handle });
    } catch {
      /* best-effort */
    }
  }

  /** Pending requests with a handle (tests). */
  get pendingRequests(): number {
    return this.requests.size;
  }

  /**
   * `round.build`: which game build serves the round. When nothing local does and `settings.depot.autoDownload` is
   * on, the missing files are queued for download (core when the build is absent, then the map) — the round does
   * not wait for them; `build.jobId` is the map job (`depot:progress`).
   */
  private async withBuild(round: RoundData, report: ReportRound): Promise<RoundData> {
    if (!this.d.resolveBuild) return round;
    const h = round.header;
    const q: ReplayBuildQuery = { version: h?.version ?? '' };
    if (h?.code) q.code = h.code;
    const worldId = h?.worldId;
    if (worldId && worldId !== '0') q.worldId = worldId;
    let need: ReplayBuildNeed;
    try {
      need = await this.d.resolveBuild(q);
    } catch (e) {
      this.d.log(`build resolution failed: ${errorText(e)}`);
      return round;
    }
    const auto = this.d.getSettings().depot?.autoDownload === true;
    if (
      !need.available &&
      auto &&
      this.d.downloadBuild &&
      q.code &&
      (need.missing === 'build' || need.missing === 'map')
    ) {
      const what = need.missing === 'build' ? 'core files + map' : 'map files';
      report({
        phase: 'assemble',
        step: 'gameFiles',
        progress: ROUND_LOAD_SHARE * 0.99,
        message: `Game files: downloading build ${q.code} (${what}) in the background`,
      });
      try {
        const common = { code: q.code, ...(need.season ? { season: need.season } : {}) };
        if (need.missing === 'build') await this.queueDownload({ ...common, scope: 'core' });
        const jobId = await this.queueDownload({
          ...common,
          scope: 'map',
          ...(q.worldId ? { worldId: q.worldId } : {}),
        });
        need = { ...need, jobId, reason: `${need.reason ?? 'not available locally'}; downloading` };
        this.d.log(`auto-download build ${q.code} (${what}) for ${round.matchId}: job ${jobId}`);
      } catch (e) {
        need = {
          ...need,
          reason: `${need.reason ?? 'not available locally'}; download not started: ${errorText(e)}`,
        };
        report({
          phase: 'assemble',
          step: 'gameFiles',
          progress: ROUND_LOAD_SHARE * 0.99,
          message: `Game files: download not started (${errorText(e)})`,
        });
      }
    } else if (!need.available) {
      report({
        phase: 'assemble',
        step: 'gameFiles',
        progress: ROUND_LOAD_SHARE * 0.99,
        message: `Game files: ${need.reason ?? `missing ${need.missing ?? 'build'}`}`,
      });
    }
    return { ...round, build: need };
  }

  /** Queue a download once: a request for the same code / scope / map joins the job still in flight. */
  private queueDownload(req: DepotDownloadRequest): Promise<string> {
    const download = this.d.downloadBuild;
    if (!download) return Promise.reject(new Error('downloads unavailable'));
    const key = `${req.code}:${req.scope}:${req.worldId ?? ''}`;
    const known = this.downloads.get(key);
    if (known) return known;
    const job = download(req).then((r) => r.jobId);
    this.downloads.set(key, job);
    const forget = () => {
      if (this.downloads.get(key) === job) this.downloads.delete(key);
    };
    void job.then((jobId) => this.d.waitDownload?.(jobId).then(forget, forget), forget);
    return job;
  }

  private async fetchRound(
    ref: RoundRef | { mock: number },
    report: ReportRound,
    signal?: AbortSignal,
  ): Promise<RoundData> {
    const onCache = (p: RoundCacheProgress) =>
      report({
        phase: p.phase,
        step: p.step,
        progress: p.progress * ROUND_LOAD_SHARE,
        source: p.source,
        bytes: p.bytes,
      });
    if ('mock' in ref) return this.mockRound(() => createMockRound(ref.mock), report, signal);
    if ('file' in ref) {
      if (ref.file.startsWith('mock://') || this.d.mock) {
        const file = ref.file;
        return this.mockRound(
          () => {
            if (/^mock:\/\/error\//i.test(file))
              throw new Error(`Replay could not be read: ${file} (mock parse failure)`);
            const m = /mock:\/\/(.+?)\/R(\d+)\.rec$/.exec(file);
            return createMockRound({ matchId: m?.[1], roundIndex: m ? Number(m[2]) - 1 : 0 });
          },
          report,
          signal,
        );
      }
      const file = await resolveRecFile(ref.file);
      const known = this.fileIndex.get(normPath(file));
      const ids = { matchId: known?.matchId, roundIndex: known?.roundIndex };
      const round = await this.loadRound(file, ids, false, onCache, signal).catch((e: unknown) => {
        if (isCancelled(e)) throw e;
        throw new Error(roundErrorMessage(e, file), { cause: e });
      });
      if (!known && !this.findSummary(round.matchId)) this.opened.set(round.matchId, path.dirname(file));
      return { ...round, ref: { file } };
    }
    if (this.d.mock)
      return this.mockRound(
        () => createMockRound({ matchId: ref.matchId, roundIndex: ref.roundIndex }),
        report,
        signal,
      );
    const m = await this.summaryFor(ref.matchId);
    throwIfAborted(signal, ROUND_CANCELLED);
    if (!m) throw new Error(`Match not found: ${ref.matchId}`);
    const r = m.rounds[ref.roundIndex];
    if (!r) throw new Error(`Round not found: ${ref.matchId} #${ref.roundIndex + 1}`);
    if (m.format === 'unsupported') throw new Error(roundErrorMessage(undefined, r.file, m));
    const round = await this.loadRound(
      r.file,
      { matchId: m.matchId, roundIndex: r.roundIndex },
      false,
      onCache,
      signal,
    ).catch((e: unknown) => {
      if (isCancelled(e)) throw e;
      throw new Error(roundErrorMessage(e, r.file, m), { cause: e });
    });
    return { ...round, ref: { matchId: m.matchId, roundIndex: r.roundIndex } };
  }

  /** A mock round, after a simulated parse with progress when `mockParseMs` is set (cancellable). */
  private async mockRound(
    make: () => RoundData,
    report: ReportRound,
    signal?: AbortSignal,
  ): Promise<RoundData> {
    const ms = this.d.mockParseMs ?? 0;
    const n = MOCK_PARSE_STEPS.length;
    for (let i = 0; i < n && ms > 0; i++) {
      report({ ...MOCK_PARSE_STEPS[i], progress: (i / n) * ROUND_LOAD_SHARE, source: 'mock' });
      await abortableDelay(ms / n, signal);
    }
    throwIfAborted(signal, ROUND_CANCELLED);
    const round = make();
    report({ phase: 'assemble', progress: ROUND_LOAD_SHARE * 0.99, source: 'mock' });
    return round;
  }

  /** Parse (cached) + record the round's stats. */
  private async loadRound(
    file: string,
    ids: { matchId?: string; roundIndex?: number },
    background = false,
    onProgress?: (p: RoundCacheProgress) => void,
    signal?: AbortSignal,
  ): Promise<RoundData> {
    if (!background) this.interactive++;
    try {
      const lr = await this.rounds.get(file, { keep: !background, onProgress, signal });
      const round: RoundData = {
        ...lr.round,
        matchId: ids.matchId ?? lr.round.matchId,
        roundIndex: ids.roundIndex ?? lr.round.roundIndex,
      };
      try {
        this.cache.setRoundStats(
          path.dirname(file),
          path.basename(file),
          fileSig(lr),
          computeRoundStats(round),
        );
        this.cache.scheduleSave();
      } catch (e) {
        this.d.log(`round stats failed: ${String(e)}`);
      }
      return round;
    } finally {
      if (!background && --this.interactive === 0) for (const w of this.idleWaiters.splice(0)) w();
    }
  }

  private waitIdle(): Promise<void> {
    if (this.interactive === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  // ── background stats warm-up (only the most recently viewed match) ──

  private scheduleWarm(matchId: string): void {
    // Only library matches: their stats can be cached (opened folders have no cache entry).
    if (this.d.warmStats === false || this.disposed || !this.primary.has(matchId)) return;
    this.warmTarget = matchId;
    this.warming ??= this.runWarm().finally(() => {
      this.warming = undefined;
    });
  }

  private async runWarm(): Promise<void> {
    const tried = new Set<string>();
    while (this.warmTarget && !this.disposed) {
      const id = this.warmTarget;
      const m = this.findSummary(id);
      const stats = m ? this.statsFor(m) : [];
      const missing = m?.rounds.find((r, i) => {
        const k = normPath(r.file);
        return !stats[i] && !this.warmFailed.has(k) && !tried.has(k);
      });
      if (!m || !missing) {
        if (this.warmTarget === id) this.warmTarget = undefined;
        continue;
      }
      await this.waitIdle();
      if (this.warmTarget !== id) continue;
      tried.add(normPath(missing.file));
      try {
        await this.loadRound(missing.file, { matchId: id, roundIndex: missing.roundIndex }, true);
      } catch (e) {
        this.warmFailed.add(normPath(missing.file));
        this.d.log(`stats warm-up: ${path.basename(missing.file)}: ${String(e).split('\n')[0]}`);
      }
      // after every round, parsed or failed: the library's scoreboard fills in as the rounds come in
      if (!this.disposed) this.d.emit('library:matchUpdated', this.detailOf(m));
    }
  }

  // ── archive ──

  private get manualMinAge(): number {
    return this.d.manualArchiveMinAgeMs ?? 5000;
  }

  private forbiddenArchiveRoots(inst: InstallInfo): (string | undefined)[] {
    return [inst.gameDir, inst.replayDir];
  }

  /** Copy one match into the archive (incremental). Schedules a retry for files still being written. */
  private async copyToArchive(
    m: MatchSummary,
    minAgeMs: number,
  ): Promise<{ copied: boolean; pending: boolean }> {
    const mf = this.primary.get(m.matchId);
    if (!mf || m.source === 'archive') return { copied: false, pending: false };
    const inst = await this.d.detectInstall();
    const root = this.archiveDir();
    assertSafeArchiveRoot(root, this.forbiddenArchiveRoots(inst));
    const r = await archiveMatchFolder(mf.folder, root, {
      minAgeMs,
      forbidden: this.forbiddenArchiveRoots(inst).filter((x): x is string => !!x),
    });
    if (r.copied.length) this.d.log(`archived ${m.matchId}: ${r.copied.length} file(s)`);
    if (r.pending.length) this.scheduleArchiveRetry(minAgeMs);
    return { copied: r.copied.length > 0, pending: r.pending.length > 0 };
  }

  async archiveMatch(matchId: string): Promise<void> {
    if (this.d.mock) {
      if (!createMockLibrary().some((m) => m.matchId === matchId))
        throw new Error(`Match not found: ${matchId}`);
      this.mockArchived.add(matchId);
      this.d.emit('library:changed', this.mockList());
      return;
    }
    const m = (await this.list()).find((x) => x.matchId === matchId);
    if (!m) throw new Error(`Match not found: ${matchId}`);
    if (m.source === 'archive') return;
    const r = await this.copyToArchive(m, this.manualMinAge);
    if (r.pending) this.manualPending.add(matchId);
    else this.manualPending.delete(matchId);
    await this.rescan();
  }

  /** Retry manual archives that left files pending, then rescan (which also resumes auto-archive). */
  private async retryArchives(): Promise<void> {
    for (const id of [...this.manualPending]) {
      if (this.disposed) return;
      const m = this.matches?.find((x) => x.matchId === id);
      if (!m || m.source === 'archive') {
        this.manualPending.delete(id);
        continue;
      }
      try {
        if (!(await this.copyToArchive(m, this.manualMinAge)).pending) this.manualPending.delete(id);
      } catch (e) {
        this.manualPending.delete(id);
        this.d.log(`archive ${id} failed: ${String(e)}`);
      }
    }
    if (!this.disposed) await this.requestScan();
  }

  private autoArchiveEnabled(): boolean {
    const s = this.d.getSettings();
    return !this.d.mock && s.library.archiveEnabled && (!!s.library.archiveDir || this.d.autoArchiveDefault);
  }

  private maybeAutoArchive(): void {
    if (this.archiving || this.disposed || !this.autoArchiveEnabled()) return;
    const todo = (this.matches ?? []).filter((m) => m.source === 'game' && !m.archived);
    if (!todo.length) return;
    const minAge = this.d.archiveMinAgeMs ?? 60_000;
    this.archiving = (async () => {
      let copied = false;
      for (const m of todo) {
        if (this.disposed || !this.autoArchiveEnabled()) break;
        try {
          copied = (await this.copyToArchive(m, minAge)).copied || copied;
        } catch (e) {
          this.d.log(`auto-archive ${m.matchId} failed: ${String(e)}`);
          break; // e.g. disk full / unsafe dir — retry on the next scan
        }
      }
      // A rescan marks the copies archived; only when something was copied (avoids scan loops).
      if (copied && !this.disposed) await this.requestScan();
    })().finally(() => {
      this.archiving = undefined;
    });
  }

  private scheduleArchiveRetry(minAgeMs: number): void {
    if (this.archiveRetry || this.disposed) return;
    this.archiveRetry = setTimeout(
      () => {
        this.archiveRetry = undefined;
        void this.retryArchives().catch((e) => this.d.log(`archive retry failed: ${String(e)}`));
      },
      Math.max(this.d.archiveRetryMs ?? 5000, minAgeMs + 1000),
    );
    this.archiveRetry.unref?.();
  }

  /** Test helpers. */
  get state() {
    return {
      watching: this.watcher.watching,
      archiving: this.archiving,
      warming: this.warming,
      cacheEntries: this.cache.size,
      opened: [...this.opened.keys()],
    };
  }

  watcherReady(): Promise<void> {
    return this.watcher.ready();
  }

  isInLibrary(file: string): boolean {
    return this.fileIndex.has(normPath(file));
  }
}

/** A `.rec` path, or a folder → its first `.rec`. Throws a readable error otherwise. */
export async function resolveRecFile(p: string): Promise<string> {
  const abs = path.resolve(p);
  const st = await fsp.stat(abs).catch(() => undefined);
  if (!st) throw new Error(`Replay not found: ${p}`);
  if (st.isDirectory()) {
    const mf = await readMatchFolder(abs);
    const first = mf?.files[0];
    if (!first) throw new Error(`No .rec files in ${p}`);
    return path.join(abs, first.name);
  }
  if (!isRecName(abs)) throw new Error(`Not a .rec replay: ${p}`);
  return abs;
}
