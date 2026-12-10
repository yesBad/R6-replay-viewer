/**
 * Replay library domain (unit 18): wires LibraryService (./service.ts) to IPC, the parse worker,
 * settings and install detection. Mock mode (R6_MOCK) serves the shared mock library as before.
 *
 * R6_OPEN_REPLAY / R6_ROUND=<file>: the launch round is prefetched (parsed in the worker) at startup so
 * the player's `library:getRound({ file })` joins the in-flight parse; a folder path opens its first
 * round, and a round outside the library still gets `library:getMatch` (its folder is summarised).
 *
 * Every `library:getRound` reports `library:roundProgress` (unit 32; see service.ts) and sets `RoundData.build`
 * from `ctx.use('builds')` (unit 76). R6_MOCK_PARSE_MS
 * (mock mode only) makes mock round loads take that long, with progress, for loading-screen e2e.
 *
 * Unit 97: round parses and round cache decodes run in their own WorkerPool (`rounds`, ../workers/pool.ts), so
 * `library:releaseRound(handle)` can stop an abandoned parse by ending its worker; match summaries keep the
 * shared parse worker. Opening a match (`library:getMatch`) starts a pool worker ahead of the round.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MatchSummary, RoundData } from '@r6/shared';
import { app } from 'electron';
import type { MainContext } from '../context';
import { flushOnQuit } from '../settings/quit';
import createParseWorker from '../workers/parse.worker?nodeWorker';
import { WorkerPool } from '../workers/pool';
import { LibraryService } from './service';

export { archiveMatchFolder, assertSafeArchiveRoot, isArchiveComplete } from './archive';
export { listMatchFolders, readMatchFolder } from './folders';
export { RoundCache } from './roundCache';
export { type LibraryDeps, LibraryService, resolveRecFile } from './service';
export { SummaryCache } from './summaryCache';
export { LibraryWatcher, watchIgnored } from './watcher';

declare module '../context' {
  interface MainServices {
    /** Full library service (unit 18). */
    libraryService: LibraryService;
  }
}

/** App version + main-bundle mtime: changes whenever the app (and its parser) is rebuilt. */
function buildId(): string {
  let version = '0';
  try {
    version = app.getVersion();
  } catch {
    /* tests */
  }
  let stamp = '';
  try {
    stamp = String(Math.floor(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs));
  } catch {
    /* bundled in an archive without stat */
  }
  return `${version}+${stamp}`;
}

export function registerLibrary(ctx: MainContext): void {
  // unit 124: every player / team name that passes through the library is scrubbed from logs and reports
  const learn = <T>(payload: T): T => {
    try {
      ctx.use('logs').learn(payload);
    } catch {
      /* no log service (tests) */
    }
    return payload;
  };
  const store = ctx.mock ? undefined : ctx.use('settingsStore');
  // unit 97: one worker per round parse / cache decode, so a cancelled one is stopped without side effects
  const rounds = new WorkerPool('rounds', (options) => {
    const w = createParseWorker(options);
    w.unref(); // never keeps the app alive
    return w;
  });
  const service = new LibraryService({
    mock: ctx.mock,
    // Opt-in: auto-archive (≈75 MB per match) only runs once the user picked settings.library.archiveDir;
    // `archiveEnabled` (default false) is the on/off switch; both are needed (turning the toggle on
    // asks for a folder and sets both). Manual archiveMatch uses <userData>/archive.
    autoArchiveDefault: false,
    dataCache: ctx.paths.dataCache,
    defaultArchiveDir: path.join(ctx.paths.userData, 'archive'),
    buildId: buildId(),
    getSettings: () => ctx.use('settings').get(),
    updateSettings: (p) => ctx.use('settings').update(p),
    onSettingsChange: store ? (cb) => store.onChange(cb) : undefined,
    detectInstall: () => ctx.use('install').detect(),
    summarize: (folder, source) =>
      ctx.workers.parse.call<MatchSummary>('summarizeMatch', [folder, source]).then(learn),
    parse: (file, onProgress, signal) =>
      rounds
        .call<RoundData>('parseRound', [file], {
          onProgress: onProgress as ((p: unknown) => void) | undefined,
          signal,
        })
        .then(learn),
    decodeCached: (file, signal) => rounds.call<RoundData>('decodeRoundFile', [file], { signal }).then(learn),
    prewarm: () => rounds.warm(),
    emit: (e, p) => ctx.emit(e, learn(p)),
    log: (m) => ctx.log('library', m),
    // e2e of the loading screen (unit 32): a mock round load that takes this long, with progress
    mockParseMs: ctx.mock ? Number(process.env.R6_MOCK_PARSE_MS) || 0 : 0,
    // Phase 5 (unit 76): which build serves a round; downloads only as a fallback (settings.depot.autoDownload).
    resolveBuild: async (q) => (await ctx.use('builds').resolve(q)).need,
    downloadBuild: (req) => ctx.use('depot').download(req),
    waitDownload: (jobId) => ctx.use('depot').waitFor(jobId),
  });

  ctx.provide('library', { getRound: (ref) => service.getRound(ref).then(learn) });
  ctx.provide('libraryService', service);
  ctx.handle('library', {
    'library:list': () => service.list().then(learn),
    'library:getMatch': (matchId) => service.getMatch(matchId).then(learn),
    'library:getRound': (ref, opts) => service.getRound(ref, opts ?? {}).then(learn),
    'library:releaseRound': (handle) => service.releaseRound(handle),
    'library:rescan': async () => {
      await service.rescan();
    },
    'library:addReplayDir': (dir) => service.addReplayDir(dir),
    'library:archiveMatch': (matchId) => service.archiveMatch(matchId),
  });

  service.start();
  const launch = ctx.launch.round;
  if (!ctx.mock && launch && 'file' in launch && !launch.file.startsWith('mock://')) {
    ctx.log('library', `open replay: ${launch.file}`);
    void service.getRound(launch).catch((e) => ctx.log('library', `open replay failed: ${String(e)}`));
  }
  if (!ctx.mock) flushOnQuit(() => service.dispose());
  app.on('before-quit', () => void rounds.terminate());
}
