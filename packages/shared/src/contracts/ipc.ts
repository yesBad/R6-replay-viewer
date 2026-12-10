/**
 * Typed IPC contract between Electron main and the renderer. The preload bridge is generic
 * (`window.r6.invoke(channel, ...args)` / `window.r6.on(event, cb)`), gated by IPC_CHANNEL_PATTERN,
 * so adding channels never requires preload edits. Main registers handlers per domain typed as
 * `IpcHandlers<'library'>` etc. Units may add channels via declaration merging on these interfaces.
 */

import type {
  AnimLibraryEnsure,
  AssetBuildOptions,
  AssetDiagnostics,
  AssetDiagnosticsQuery,
  AssetManifest,
  AssetStatus,
  CharacterRef,
  ExtractionProgress,
  JobRequest,
  MapSceneRef,
  OodleCandidate,
} from './assets';
import type { CameraMode } from './camera';
import type { DeepPartial, MatchId, RoundRef, U64 } from './common';
import type {
  MatchDetail,
  MatchSummary,
  RoundLoadCancelled,
  RoundLoadOptions,
  RoundLoadProgress,
} from './library';
import type { RoundData } from './replay';
import type { HardwareTier, Settings } from './settings';
import type { SoundCatalogPage, SoundCatalogQuery, SoundMap, SoundTagPatch } from './sound';

export type ScreenId = 'library' | 'player' | 'settings' | 'firstRun' | 'soundlab';

export interface LaunchOptions {
  screen?: ScreenId;
  /** Round to open on launch (R6_ROUND=mock:<seed> → {mock:seed}; R6_OPEN_REPLAY=<file> → {file}). */
  round?: RoundRef | { mock: number };
  view?: CameraMode;
  seek?: number;
  paused?: boolean;
  e2e: boolean;
  mock: boolean;
  /** e2e: engine switches applied before the first load (R6_EXPERIMENT=<json>, e.g. {"memory":{…}}). */
  experiment?: Record<string, unknown>;
  /**
   * Unit 107: hardware tier forced by R6_HW_TIER (low / medium / high) instead of the detected one. The
   * only way the detection runs under e2e or mock.
   */
  hwTier?: HardwareTier;
}

export interface AppInfo {
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  userData: string;
  isPackaged: boolean;
  /**
   * Unit 125: where the data folder comes from: `portable` (a folder next to the portable exe), `env`
   * (R6_USER_DATA_DIR) or `default` (the Windows profile).
   */
  dataMode?: 'portable' | 'env' | 'default';
  /** Unit 125: why a portable build uses the default folder (its own could not be written). */
  dataFallback?: string;
}

/** Unit 99: physical memory of the machine (main process `os.totalmem` / `os.freemem`). */
export interface SystemMemoryInfo {
  totalBytes: number;
  /** Memory available to programs now (bytes). */
  freeBytes: number;
}

export interface InstallInfo {
  gameDir?: string;
  replayDir?: string;
  source?: 'settings' | 'steam' | 'ubisoft' | 'env' | 'default';
  exists: boolean;
  /** DefaultFOV from GameSettings.ini when found. */
  defaultFov?: number;
  gameSettingsPath?: string;
  /** Game version from the newest replay header (e.g. `Y11S3_Alpha04`). */
  version?: string;
  /** Steam build id (appmanifest_359550.acf) when the install is a Steam one. */
  buildId?: string;
  /** Number of `Match-*` folders in `replayDir`. */
  replayCount?: number;
  /** Game-relative paths (forward slashes) of the menu hub clips in the install (`videos/ui/*.webm`). */
  hubVideos?: string[];
}

export interface OpenDialogOptions {
  title?: string;
  directory?: boolean;
  filters?: { name: string; extensions: string[] }[];
  defaultPath?: string;
}

export interface IpcInvokeMap {
  'app:getLaunchOptions': { args: []; result: LaunchOptions };
  'app:getInfo': { args: []; result: AppInfo };
  'app:getMemoryInfo': { args: []; result: SystemMemoryInfo };
  'app:showOpenDialog': { args: [OpenDialogOptions]; result: string[] | null };
  'app:openExternal': { args: [string]; result: void };
  'app:openPath': { args: [string]; result: void };
  'install:detect': { args: []; result: InstallInfo };
  'library:list': { args: []; result: MatchSummary[] };
  'library:getMatch': { args: [MatchId]; result: MatchDetail | null };
  /** `opts.handle` (unit 97): `library:releaseRound(handle)` cancels this request. */
  'library:getRound': { args: [RoundRef | { mock: number }, RoundLoadOptions?]; result: RoundData };
  /** Unit 97: the renderer no longer waits for the `library:getRound` with this handle (unknown handles: no-op). */
  'library:releaseRound': { args: [string]; result: void };
  'library:rescan': { args: []; result: void };
  'library:addReplayDir': { args: [string]; result: void };
  'library:archiveMatch': { args: [MatchId]; result: void };
  'settings:get': { args: []; result: Settings };
  'settings:update': { args: [DeepPartial<Settings>]; result: Settings };
  'assets:getStatus': { args: []; result: AssetStatus };
  'assets:getManifest': { args: []; result: AssetManifest | null };
  'assets:findOodle': { args: []; result: OodleCandidate[] };
  'assets:setOodlePath': { args: [string | null]; result: AssetStatus };
  'assets:startJob': { args: [JobRequest]; result: { jobId: string } };
  'assets:cancelJob': { args: [string]; result: void };
  /** Unit 97: the player session `token` (`AssetBuildOptions.demand`) no longer waits for its asset jobs. */
  'assets:releaseDemand': { args: [string]; result: void };
  /** Resolves when the MapScene for worldId is available (building it if needed); null if impossible. */
  'assets:ensureMapScene': { args: [U64, AssetBuildOptions?]; result: MapSceneRef | null };
  /** Resolves when character assets for the given heroName uids are available. */
  'assets:ensureCharacters': { args: [U64[], AssetBuildOptions?]; result: Record<U64, CharacterRef | null> };
  /**
   * Resolves when the animation library is in the cache, building it if needed (it joins the build that
   * `assets:ensureCharacters` starts); the loading screen waits for it (unit 92). Unit 145: `opts.buildKey` asks
   * for that game build's library (the live install's when it has none, with `fallback`).
   */
  'assets:ensureAnimLibrary': { args: [AssetBuildOptions?]; result: AnimLibraryEnsure };
  'assets:getSoundMap': { args: []; result: SoundMap | null };
  /** Unit 108: a redacted plain-text report on the game files behind a map (optionally copied to the clipboard). */
  'assets:diagnostics': { args: [AssetDiagnosticsQuery]; result: AssetDiagnostics };
  /**
   * `opts.buildKey` (phase 5, unit 77): clear that build's cache (`<cacheDir>/builds/<key>/…`); default = the live
   * install. `all` on a build that no longer exists removes its whole cache folder, forge index included.
   */
  'assets:clearCache': {
    args: ['ui' | 'mapscene' | 'characters' | 'sound' | 'all', AssetBuildOptions?];
    result: void;
  };
  'sound:catalog': { args: [SoundCatalogQuery]; result: SoundCatalogPage };
  'sound:saveTags': { args: [SoundTagPatch]; result: void };
}

export interface IpcEventMap {
  /**
   * The OS asked the running app to open a replay (double-click / "Open with" on a `.rec` while it runs,
   * macOS `open-file`). Main also sets it as `app:getLaunchOptions().round`, so a renderer that has not
   * loaded its launch options yet opens it from there.
   */
  'app:openReplay': RoundRef;
  'library:changed': MatchSummary[];
  'library:scanProgress': { done: number; total: number };
  /** A match detail gained data (e.g. stats after its rounds were parsed in the background). */
  'library:matchUpdated': MatchDetail;
  /** Progress of an interactive `library:getRound` (cache hits, parse worker steps, transfer; unit 32). */
  'library:roundProgress': RoundLoadProgress;
  /** Unit 97: a `library:getRound` was cancelled by `library:releaseRound` (after its last progress event). */
  'library:roundCancelled': RoundLoadCancelled;
  'settings:changed': Settings;
  'assets:progress': ExtractionProgress;
  'assets:status': AssetStatus;
}

export type IpcChannel = keyof IpcInvokeMap;
export type IpcEvent = keyof IpcEventMap;
export type IpcDomain = 'app' | 'install' | 'library' | 'settings' | 'assets' | 'sound' | 'depot';
export const IPC_CHANNEL_PATTERN = /^(app|install|library|settings|assets|sound|depot):[A-Za-z]+$/;

export type ChannelsOf<D extends IpcDomain> = Extract<IpcChannel, `${D}:${string}`>;
export type IpcArgs<C extends IpcChannel> = IpcInvokeMap[C]['args'];
export type IpcResult<C extends IpcChannel> = IpcInvokeMap[C]['result'];

/** Handler object a main-process domain module must implement. */
export type IpcHandlers<D extends IpcDomain> = {
  [C in ChannelsOf<D>]: (...args: IpcArgs<C>) => Promise<IpcResult<C>> | IpcResult<C>;
};

/**
 * Unit 145: what the main process answers in place of a rejection when a request was cancelled (an `AbortError`,
 * e.g. a released `library:getRound`): Electron logs every rejected handler as "Error occurred in handler", and a
 * cancellation is no error. The preload's `invoke` turns it back into the same rejection as before (and the
 * renderer's `invoke`, bridge.ts, for a bridge that does not).
 */
export interface IpcCancelled {
  r6Cancelled: string;
}

export function isIpcCancelled(v: unknown): v is IpcCancelled {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as Partial<IpcCancelled>).r6Cancelled === 'string' &&
    Object.keys(v).length === 1
  );
}

/** Shape of `window.r6` exposed by the preload. */
export interface R6Bridge {
  invoke<C extends IpcChannel>(channel: C, ...args: IpcArgs<C>): Promise<IpcResult<C>>;
  on<E extends IpcEvent>(event: E, cb: (payload: IpcEventMap[E]) => void): () => void;
}
