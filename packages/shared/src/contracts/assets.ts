/**
 * Extracted-asset contracts. Assets are extracted on the user's machine into the asset cache dir
 * (default `<userData>/assets`) and served to the renderer via the `r6asset://` protocol.
 *
 * On-disk layout under the cache dir (frozen):
 *   ui/manifest.json                     AssetManifest
 *   ui/operators/<uid>_<tier>.png        operator icon / portrait tiers (uid = roleimage/roleportrait)
 *   ui/fonts/<file>                      extracted fonts (.ttf/.otf)
 *   ui/icons/<IconKey>.png               known HUD icons
 *   ui/mapart/<worldId>.png              map art / thumbnails
 *   mapscene/<worldId>/manifest.json     MapSceneManifest (+ geometry.bin, instances.bin, textures/*.bin)
 *   characters/<heroName>/manifest.json  CharacterAsset (+ *.glb)
 *   gadgets/<assetUid>/manifest.json     GadgetAsset (+ model.glb) — additive, unit 36 (gadget.ts)
 *   sound/…                            sound index / soundmap (served by r6snd://)
 *   index/forge-index.bin                persistent forge index
 */
import type { U64 } from './common';

export type AssetKind = 'ui' | 'mapscene' | 'characters' | 'sound' | 'index' | 'gadgets' | 'attachments';

export type IconKey =
  | 'headshot'
  | 'kill'
  | 'dbno'
  | 'death'
  | 'defuser'
  | 'defuserPlanted'
  | 'attack'
  | 'defense'
  | 'roundWin.elimination'
  | 'roundWin.time'
  | 'roundWin.objective'
  | 'roundLoss.elimination'
  | 'roundLoss.time'
  | 'roundLoss.objective'
  | 'drone'
  | 'camera'
  | 'gadget'
  | 'reinforce'
  | 'score'
  | 'assist'
  | 'ping'
  | 'teamkill'
  | 'suicide';

export interface FontEntry {
  family: string; // e.g. "ScoutCond"
  weight: number; // 400, 700…
  style: 'normal' | 'italic';
  file: string; // path relative to the cache dir, e.g. "ui/fonts/ScoutCond-Bold.otf"
  url: string; // r6asset URL
}

export interface ImageEntry {
  url: string;
  w: number;
  h: number;
}

export interface AssetManifest {
  version: 1;
  builtAt: string;
  gameBuild?: string;
  fonts: FontEntry[];
  /** keyed by roleimage / roleportrait uid; tiers smallest → largest */
  operators: Record<U64, { tiers: ImageEntry[] }>;
  icons: Partial<Record<IconKey, ImageEntry>>;
  mapArt: Record<U64, ImageEntry>;
}

/** `gadgets` (additive, unit 36): key = comma-separated spawn resource uids (decimal). `attachments` (unit 55): comma-separated loadout attachment uids. */
export type JobKind = 'index' | 'ui' | 'mapScene' | 'characters' | 'sound' | 'gadgets' | 'attachments';

export type JobPhase = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

export interface JobState {
  state: 'idle' | JobPhase;
  progress?: number; // 0..1
  message?: string;
  error?: string;
  updatedAt?: string;
  /** Job behind this state (for `assets:cancelJob`), when one is queued/running or just finished. */
  jobId?: string;
}

export interface JobRequest {
  kind: JobKind;
  /** worldId for mapScene, heroName list (comma separated) for characters. */
  key?: string;
  force?: boolean;
  /** Game build to read (phase 5, unit 77); omitted = the live install. */
  buildKey?: string;
}

export interface ExtractionProgress {
  jobId: string;
  kind: JobKind;
  key?: string;
  state: JobPhase;
  phase: string; // free-form sub-phase, e.g. "fonts", "operators", "meshes"
  done: number;
  total: number;
  message?: string;
  /** Game build the job reads (phase 5, unit 77); omitted = the live install. */
  buildKey?: string;
}

export interface OodleCandidate {
  path: string;
  version?: number; // 6, 8, 9…
  size?: number;
  source: 'settings' | 'env' | 'steam' | 'manual';
  ok?: boolean;
}

export interface AssetStatus {
  gameDir?: string;
  oodle: {
    path?: string;
    found: boolean;
    source?: OodleCandidate['source'];
    /** Oodle core version from the file name (oo2core_<v>_win64.dll). */
    version?: number;
    /** Validated by loading the DLL. */
    ok?: boolean;
    /** Why no usable DLL is available (also set when the configured path failed validation). */
    error?: string;
  };
  index: JobState & { entries?: number };
  ui: JobState;
  sound: JobState;
  mapScenes: Record<U64, JobState>;
  characters: Record<U64, JobState>;
  cacheDir: string;
  cacheBytes?: number;
  /** Bytes per cache sub-dir (ui, mapscene, characters, sound, index). */
  cacheByKind?: Partial<Record<AssetKind, number>>;
  /**
   * Queued + running jobs, running first. One serial queue for every game build: entries of a non-live build
   * carry `buildKey` (phase 5).
   */
  queue?: ExtractionProgress[];
  /**
   * Phase 5 (unit 77): state of every game build other than the live install, by build key. The other fields
   * (except `queue`) stay the live install's. A build whose files folder is gone but whose cache remains is
   * listed with `orphan: true`; `assets:clearCache('all', { buildKey })` then removes its whole cache folder.
   */
  builds?: Record<string, AssetBuildStatus>;
}

/** Asset state of one non-live game build (unit 77), cached under `<cacheDir>/builds/<buildKey>/`. */
export interface AssetBuildStatus {
  buildKey: string;
  label?: string;
  gameDir?: string;
  /** Why this build's assets cannot be extracted right now (folder missing, no forges, …). */
  error?: string;
  /** Cache folder of a build that no longer exists. */
  orphan?: boolean;
  /** Download scopes present (`core`, `map:<worldId>`, `all`), from the build. */
  scopes?: string[];
  /** Number of `.forge` files in the build folder. */
  forges?: number;
  /** Cache dir of this build (absolute). */
  cacheDir: string;
  cacheBytes?: number;
  index: JobState & { entries?: number };
  ui: JobState;
  sound: JobState;
  mapScenes: Record<U64, JobState>;
  characters: Record<U64, JobState>;
  gadgets?: Record<U64, JobState>;
  attachments?: Record<U64, JobState>;
}

export interface MapSceneRef {
  worldId: U64;
  manifestUrl: string;
}

export interface CharacterRef {
  heroName: U64;
  manifestUrl: string;
}

/** `assets:ensureAnimLibrary` (unit 92): the animation library (unit 45) after the main process ensured it. */
export interface AnimLibraryEnsure {
  /** A fresh library is in the cache (`animLibraryUrl()`). */
  ready: boolean;
  /** Why not: cannot extract, forge index not built, the build failed (its message). */
  reason?: string;
  /**
   * Unit 145: the game build whose library is ready (`buildCacheUrl(buildKey, 'anims/…')`); omitted = the live
   * install's (`animLibraryUrl()`). A request for another build answers with that build's own library when it
   * exists, else with the live install's and `fallback`.
   */
  buildKey?: string;
  /** Unit 145: the requested build's own library is unavailable, for this reason; the live install's is served. */
  fallback?: string;
}

// ─────────────── r6asset:// URL builders (frozen) ───────────────

export const R6ASSET_SCHEME = 'r6asset';
export const R6SND_SCHEME = 'r6snd';

/** URL for a file in the asset cache dir (path uses forward slashes). */
export function cacheUrl(relPath: string): string {
  return `${R6ASSET_SCHEME}://cache/${relPath.split('/').map(encodeURIComponent).join('/')}`;
}
/** URL for an allow-listed file inside the game install (videos only). */
export function gameFileUrl(relPath: string): string {
  return `${R6ASSET_SCHEME}://game/${relPath.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')}`;
}
export function operatorImageUrl(uid: U64, tier: number): string {
  return cacheUrl(`ui/operators/${uid}_${tier}.png`);
}
export function iconUrl(key: IconKey): string {
  return cacheUrl(`ui/icons/${key}.png`);
}
export function mapArtUrl(worldId: U64): string {
  return cacheUrl(`ui/mapart/${worldId}.png`);
}
export function mapSceneUrl(worldId: U64, file = 'manifest.json'): string {
  return cacheUrl(`mapscene/${worldId}/${file}`);
}
export function characterUrl(heroName: U64, file = 'manifest.json'): string {
  return cacheUrl(`characters/${heroName}/${file}`);
}

/** Build key of the detected install (phase 5 convention). */
export const LIVE_BUILD_KEY = 'live';

/**
 * Cache-relative path of a file of game build `buildKey` (unit 77): the live install (omitted / `live`) keeps the
 * frozen layout above; every other build lives under `builds/<buildKey>/` with the same layout inside.
 */
export function buildCacheRel(buildKey: string | undefined, relPath: string): string {
  return !buildKey || buildKey === LIVE_BUILD_KEY ? relPath : `builds/${buildKey}/${relPath}`;
}
/** r6asset URL of a cache file of game build `buildKey` (= `cacheUrl` for the live install). */
export function buildCacheUrl(buildKey: string | undefined, relPath: string): string {
  return cacheUrl(buildCacheRel(buildKey, relPath));
}

/**
 * Which game build an asset request reads (phase 5). Omitted = the live install (the `install:detect` game dir),
 * so callers written before phase 5 keep their behaviour. Unit 77 keys caches and forge indexes per build.
 */
export interface AssetBuildOptions {
  buildKey?: string;
  /**
   * Demand token (unit 97): the renderer's player session that waits for this asset. Every job the request
   * waits for is held by the token until `assets:releaseDemand(token)`; a job whose every holder released it
   * is dropped (queued) or yields to newer demand (running). Omitted = a holder that never releases.
   */
  demand?: string;
}

/**
 * `assets:diagnostics` (unit 108): a plain-text report about the game files a map is built from, for support
 * requests. Every field is optional; give what the screen knows about the round.
 */
export interface AssetDiagnosticsQuery {
  worldId?: U64;
  /** Build the assets were read from (`RoundData.build.buildKey` when available; omitted = the live install). */
  buildKey?: string;
  /** The replay header's `version` and build `code`. */
  version?: string;
  code?: number;
  /** Also put the text on the clipboard. */
  copy?: boolean;
}

export interface AssetDiagnostics {
  /**
   * The report. The Windows user folder is redacted in paths (`C:/Users/<user>/…`); it holds no player, account
   * or Steam names.
   */
  text: string;
  /** The text is on the clipboard. */
  copied?: boolean;
}
