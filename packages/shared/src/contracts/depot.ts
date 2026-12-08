/**
 * Game builds and DepotDownloader (phase 5, units 72–81).
 *
 * The app reads game files from a local install. When none has the files a replay needs (no install, or the
 * install is a different game build than the one the replay was recorded on), it can download the matching
 * build from Steam with DepotDownloader (https://github.com/SteamRE/DepotDownloader, GPL-2.0: we only run its
 * CLI, never copy its code). DepotDownloader is a fallback: it is used only when no local files serve a replay.
 *
 * A game build is identified by the replay header `code` (e.g. 10030685, 10048442: both `Y11S3_Alpha04`, a patch
 * apart) and, on Steam, by the manifest id of the content depot 359551 (the whole game: exe + 285 forges, 53 GB).
 * One season has several builds, so builds are keyed by code / manifest, not by season.
 *
 * Steam does not serve Siege (app 359550) to anonymous accounts ("App 359550 … is not available from this
 * account"), so downloads need a Steam account that holds the free licence. Login is **QR only**
 * (`-qr -remember-password`, scanned with the Steam mobile app): the app never sees a password. After the first
 * QR login DepotDownloader keeps a token for the username, and later runs use `-username <name> -remember-password`.
 *
 * Environment overrides (tests, e2e):
 *   R6_DEPOT_TOOL        path to DepotDownloader.exe (skips the pinned-release download)
 *   R6_DEPOT_BUILDS_DIR  where downloaded builds live (default `<userData>/builds`)
 *   R6_DEPOT_USERNAME    Steam username of an already remembered login (skips the QR step)
 */

import type { U64 } from './common';

/** Season id as the replay header writes it, without the build tag: `Y11S3`. */
export type SeasonId = string;

/** Stable key of a game build: `<code>` when the replay build code is known (`10030685`), else `m<manifest of depot 359551>`. */
export type GameBuildKey = string;

export interface GameBuild {
  key: GameBuildKey;
  season?: SeasonId;
  /** Replay header build `code`(s) this build serves. */
  codes?: number[];
  /** Human label, e.g. "Y11S3 · 10030685 (downloaded)" or "Steam install". */
  label: string;
  source: 'steam' | 'depot' | 'settings' | 'env';
  gameDir: string;
  /** depot id → manifest id (decimal strings). */
  manifests?: Record<string, string>;
  /** Steam build id when known (appmanifest or SteamDB). */
  buildId?: string;
  /** True when every file of the build's last requested scope is present with the listed size. */
  complete: boolean;
  files?: { present: number; total: number };
  bytesOnDisk?: number;
  /** Download scopes that are fully present (`core`, `map:<worldId>`, `all`). */
  scopes?: string[];
}

export interface DepotToolStatus {
  state: 'missing' | 'downloading' | 'ready' | 'error';
  path?: string;
  version?: string;
  progress?: number;
  error?: string;
}

/** Steam login state of DepotDownloader (QR only; never a password). */
export interface DepotLogin {
  state: 'none' | 'pending' | 'remembered' | 'error';
  /** Username DepotDownloader remembered after the QR login. */
  username?: string;
  error?: string;
}

/** A QR login in progress: the renderer draws `modules` (rows of booleans, true = dark) for the Steam app. */
export interface DepotQrPrompt {
  promptId: string;
  /** QR modules without the quiet zone; row-major. Replaced each time Steam rotates the code (~30 s). */
  modules: boolean[][];
  /** Raw challenge URL when DepotDownloader prints one (newer versions); optional. */
  url?: string;
  expiresAt?: number;
}

export type DepotScope = 'core' | 'map' | 'all';

export interface DepotDownloadRequest {
  /** Replay build code to download (resolved to manifests by the build catalog) … */
  code?: number;
  /** … or explicit manifests (depot id → manifest id) … */
  manifests?: Record<string, string>;
  /** … or an existing build to extend. */
  buildKey?: GameBuildKey;
  /** Season, for labels only. */
  season?: SeasonId;
  scope: DepotScope;
  /** Map for `scope: 'map'`. */
  worldId?: U64;
  /** Re-verify files already present (`-validate`). */
  force?: boolean;
}

export type DepotJobState =
  | 'queued'
  | 'tool'
  | 'login'
  | 'manifest'
  | 'downloading'
  | 'verifying'
  | 'done'
  | 'error'
  | 'cancelled';

export interface DepotJob {
  jobId: string;
  buildKey: GameBuildKey;
  season?: SeasonId;
  scope: DepotScope;
  worldId?: U64;
  state: DepotJobState;
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  message?: string;
  error?: string;
  /** With `state: 'error'`: what was missing (`login`: no remembered Steam login; `manifest`: build not in the catalog; `tool`). (unit 75) */
  missing?: ReplayBuildNeed['missing'];
  startedAt?: number;
  updatedAt: number;
}

export interface DepotStatus {
  tool: DepotToolStatus;
  login: DepotLogin;
  builds: GameBuild[];
  jobs: DepotJob[];
  /** Oodle DLL fetched from a free Steam game when none is on this PC (additive, phase 5 integration). */
  oodle?: DepotOodleStatus;
}

/**
 * Oodle fetch: Siege links Oodle statically, so when no `oo2core_*_win64.dll` is found on the PC, the app
 * downloads that one file from a free-to-play Steam game's depot with the remembered Steam login. The DLL
 * stays in the user's app data; it is never bundled or redistributed.
 */
export interface DepotOodleStatus {
  state: 'idle' | 'downloading' | 'done' | 'error';
  /** Fetched DLL on disk (`<userData>/tools/oodle/…`). */
  path?: string;
  /** Where it came from, e.g. "Destiny 2 (app 1085660, depot 1085661)". */
  source?: string;
  error?: string;
  /** Needs the Steam QR login first. */
  needsLogin?: boolean;
}

/** A replay's build identity (from its header). */
export interface ReplayBuildQuery {
  /** Header `version` (`Y11S3_Alpha04`). */
  version: string;
  /** Header `code` (`10030685`). */
  code?: number;
  /** Map, when the question is "can this round's map be built". */
  worldId?: U64;
}

/** Which game files a replay needs and whether they are available locally. */
export interface ReplayBuildNeed {
  version: string;
  code?: number;
  season?: SeasonId;
  /** Build that serves this replay when `available`. */
  buildKey?: GameBuildKey;
  available: boolean;
  /** What is missing when not available. */
  missing?: 'tool' | 'login' | 'build' | 'map' | 'manifest';
  reason?: string;
  /** Download job started for this replay's files (`settings.depot.autoDownload`; follow it with `depot:progress`). */
  jobId?: string;
}

/** How well the parser supports a replay's format. */
export type ReplayFormatSupport = 'full' | 'legacy' | 'unsupported';

declare module './ipc' {
  interface IpcInvokeMap {
    'depot:getStatus': { args: []; result: DepotStatus };
    /** Download (or re-download) the pinned DepotDownloader release. */
    'depot:installTool': { args: []; result: DepotToolStatus };
    'depot:setToolPath': { args: [string | null]; result: DepotToolStatus };
    /** Start a QR login; prompts arrive as `depot:qr` events, the result when the login ends. */
    'depot:login': { args: []; result: DepotLogin };
    'depot:cancelLogin': { args: []; result: void };
    /** Forget the remembered login (deletes DepotDownloader's token for the username). */
    'depot:logout': { args: []; result: DepotLogin };
    'depot:download': { args: [DepotDownloadRequest]; result: { jobId: string } };
    'depot:cancel': { args: [string]; result: void };
    'depot:deleteBuild': { args: [GameBuildKey]; result: void };
    /** Which build serves a replay (header version + code) on map `worldId`. Never starts a download. */
    'depot:resolveReplay': { args: [ReplayBuildQuery]; result: ReplayBuildNeed };
    /** Download the Oodle DLL from a free Steam game (only when none is found; `force` re-downloads). */
    'depot:fetchOodle': { args: [{ force?: boolean }?]; result: DepotOodleStatus };
  }
  interface IpcEventMap {
    'depot:status': DepotStatus;
    'depot:progress': DepotJob;
    'depot:qr': DepotQrPrompt;
  }
}

declare module './ipc' {
  interface InstallInfo {
    /** Season of the install (`Y11S3`), from its newest replay or the build catalog. */
    season?: SeasonId;
    /** Replay build code the install corresponds to (catalog lookup by manifest), when known. */
    code?: number;
    /** depot id → manifest id from appmanifest_359550.acf `InstalledDepots`. */
    manifests?: Record<string, string>;
  }
}

declare module './replay' {
  interface RoundData {
    /**
     * Which game build serves this round's assets (set by the library in main, unit 76). The renderer passes
     * `build.buildKey` to `assets:ensureMapScene` / `assets:ensureCharacters`; when `available` is false the round
     * still plays (tracks, HUD) and the loading screen offers the download (unit 81).
     */
    build?: ReplayBuildNeed;
  }
}

declare module './library' {
  interface MatchSummary {
    /** Season from the header `version` (`Y11S3_Alpha04` → `Y11S3`). */
    season?: SeasonId;
    /** Header build `code` of the first round. */
    code?: number;
    /** Parser support for this replay's format (undefined = full, for caches written before phase 5). */
    format?: ReplayFormatSupport;
    /** Why the format is legacy or unsupported. */
    formatReason?: string;
  }
}

export interface DepotSettings {
  /** DepotDownloader.exe override; undefined = the pinned release under `<userData>/tools`. */
  toolPath?: string;
  /** Where downloaded builds live; undefined = `<userData>/builds`. */
  buildsDir?: string;
  /** Username DepotDownloader remembered after the QR login. */
  username?: string;
  /** Download the files a replay needs when it is opened and nothing local has them (default false). */
  autoDownload: boolean;
  /** DepotDownloader `-max-downloads` (default 8). */
  maxDownloads?: number;
}

export function defaultDepotSettings(): DepotSettings {
  return { autoDownload: false };
}

declare module './settings' {
  interface Settings {
    /** DepotDownloader and downloaded game builds (optional so stores written before phase 5 stay valid). */
    depot?: DepotSettings;
  }
}
