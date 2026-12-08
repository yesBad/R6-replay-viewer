/**
 * Siege install discovery (read-only). Order (first valid game dir wins):
 *   1. settings.core.gameDir            source 'settings'
 *   2. R6_GAME_DIR                      source 'env'
 *   3. Steam: every library in libraryfolders.vdf of every Steam root (registry + default roots),
 *      libraries that list app 359550 first; dir from appmanifest_359550.acf `installdir`.  'steam'
 *   4. Ubisoft Connect: Installs\635 InstallDir, the Uplay uninstall entry, <launcher>\games\…,
 *      the launcher's default path.                                                   'ubisoft'
 *   5. the default Steam path                                                         'default'
 * A dir is a Siege install when it holds `datapc64.forge` or `RainbowSix.exe`.
 * Registry access goes through `reg.exe query` (Windows only); every OS dependency is injectable.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { InstallInfo } from '@r6/shared';
import { normPath } from '../library/folders';
import { readDefaultFov } from './ini';
import { parseAppManifest, steamLibrariesFromVdf } from './vdf';

export const STEAM_APP_ID = '359550';
export const UBISOFT_INSTALL_ID = '635';
export const SIEGE_FOLDER = "Tom Clancy's Rainbow Six Siege";
export const DEFAULT_STEAM_ROOTS = ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'];
export const DEFAULT_UBISOFT_LAUNCHER = 'C:\\Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher';

export type InstallSource = NonNullable<InstallInfo['source']>;

export interface InstallCandidate {
  dir: string;
  source: InstallSource;
  /** Where the candidate came from (registry key, vdf…), for diagnostics. */
  via: string;
  buildId?: string;
  /** appmanifest `InstalledDepots`: depot id → manifest id. */
  manifests?: Record<string, string>;
  /** appmanifest `LastUpdated` (epoch seconds). */
  lastUpdated?: number;
}

export interface DiscoveryEnv {
  /** Read a registry string value; undefined when missing (always undefined off Windows). */
  regValue(key: string, name: string): Promise<string | undefined>;
  exists(p: string): boolean;
  readText(p: string): string | undefined;
}

function existsReal(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function readTextReal(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/** Parse `reg query <key> /v <name>` output → the value's data. */
export function parseRegQuery(stdout: string, name: string): string | undefined {
  const ln = name.toLowerCase();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s+(.+?)\s{4}(REG_[A-Z_]+)(?:\s{4}(.*))?$/.exec(line);
    if (!m || m[1].toLowerCase() !== ln) continue;
    let v = (m[3] ?? '').trim();
    if (m[2] === 'REG_EXPAND_SZ') v = v.replace(/%([^%]+)%/g, (all, k: string) => process.env[k] ?? all);
    return v || undefined;
  }
  return undefined;
}

export function regQueryValue(key: string, name: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', key, '/v', name],
      { windowsHide: true, timeout: 5000, encoding: 'utf8' },
      (err, stdout) => resolve(err ? undefined : parseRegQuery(String(stdout), name)),
    );
  });
}

export const realDiscoveryEnv: DiscoveryEnv = {
  regValue: regQueryValue,
  exists: existsReal,
  readText: readTextReal,
};

/** Normalised path for comparisons (shared with the library: resolved, lower case on win32). */
export const normDir = normPath;

export function isGameDir(
  dir: string | undefined,
  env: Pick<DiscoveryEnv, 'exists'> = realDiscoveryEnv,
): boolean {
  if (!dir) return false;
  return env.exists(path.join(dir, 'datapc64.forge')) || env.exists(path.join(dir, 'RainbowSix.exe'));
}

function dedupe(paths: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!p) continue;
    const n = normDir(p);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(path.resolve(p));
  }
  return out;
}

export async function steamRoots(env: DiscoveryEnv): Promise<string[]> {
  const reg = await Promise.all([
    env.regValue('HKCU\\Software\\Valve\\Steam', 'SteamPath'),
    env.regValue('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'),
    env.regValue('HKLM\\SOFTWARE\\Valve\\Steam', 'InstallPath'),
  ]);
  return dedupe([...reg, ...DEFAULT_STEAM_ROOTS]).filter((r) => env.exists(r));
}

/** Siege candidates in every Steam library of the given roots (libraries listing 359550 first). */
export function steamCandidatesFromRoots(roots: string[], env: DiscoveryEnv): InstallCandidate[] {
  const libs: { path: string; hasApp: boolean; via: string }[] = [];
  for (const root of roots) {
    libs.push({ path: root, hasApp: false, via: `steam root ${root}` });
    for (const vdf of [
      path.join(root, 'steamapps', 'libraryfolders.vdf'),
      path.join(root, 'config', 'libraryfolders.vdf'),
    ]) {
      const text = env.readText(vdf);
      if (!text) continue;
      for (const lib of steamLibrariesFromVdf(text))
        libs.push({ path: lib.path, hasApp: lib.apps.includes(STEAM_APP_ID), via: vdf });
    }
  }
  // Libraries that declare the app first; stable otherwise. Dedupe keeping the best entry.
  libs.sort((a, b) => Number(b.hasApp) - Number(a.hasApp));
  const seen = new Set<string>();
  const out: InstallCandidate[] = [];
  for (const lib of libs) {
    const n = normDir(lib.path);
    if (seen.has(n)) continue;
    seen.add(n);
    const steamapps = path.join(lib.path, 'steamapps');
    const manifest = env.readText(path.join(steamapps, `appmanifest_${STEAM_APP_ID}.acf`));
    const m = manifest ? parseAppManifest(manifest) : {};
    const dir = path.join(steamapps, 'common', m.installDir || SIEGE_FOLDER);
    out.push({
      dir,
      source: 'steam',
      via: lib.via,
      buildId: m.buildId,
      manifests: m.installedDepots,
      lastUpdated: m.lastUpdated,
    });
  }
  return out;
}

export async function ubisoftCandidates(env: DiscoveryEnv): Promise<InstallCandidate[]> {
  const keys: [string, string][] = [
    [`HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher\\Installs\\${UBISOFT_INSTALL_ID}`, 'InstallDir'],
    [`HKLM\\SOFTWARE\\Ubisoft\\Launcher\\Installs\\${UBISOFT_INSTALL_ID}`, 'InstallDir'],
    [
      `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Uplay Install ${UBISOFT_INSTALL_ID}`,
      'InstallLocation',
    ],
    [
      `HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Uplay Install ${UBISOFT_INSTALL_ID}`,
      'InstallLocation',
    ],
  ];
  const vals = await Promise.all(keys.map(([k, n]) => env.regValue(k, n)));
  const launcher = await env.regValue('HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher', 'InstallDir');
  const out: InstallCandidate[] = [];
  vals.forEach((v, i) => {
    if (v) out.push({ dir: v, source: 'ubisoft', via: keys[i][0] });
  });
  for (const l of dedupe([launcher, DEFAULT_UBISOFT_LAUNCHER]))
    out.push({ dir: path.join(l, 'games', SIEGE_FOLDER), source: 'ubisoft', via: `launcher ${l}` });
  return out;
}

export interface DiscoverOptions {
  settingsDir?: string;
  envDir?: string;
  defaultDir: string;
  env?: DiscoveryEnv;
  /** Override the Steam roots (tests); default: registry + default roots. */
  steamRoots?: string[];
}

export interface DiscoveryResult {
  info: InstallInfo;
  /** Steam build id when the install came from (or matches) a Steam library. */
  buildId?: string;
  /** Depot id → manifest id of the install (appmanifest `InstalledDepots`), when it is a Steam install. */
  manifests?: Record<string, string>;
  /** appmanifest `LastUpdated` (epoch seconds). */
  lastUpdated?: number;
  tried: InstallCandidate[];
}

export async function discoverInstall(o: DiscoverOptions): Promise<DiscoveryResult> {
  const env = o.env ?? realDiscoveryEnv;
  const tried: InstallCandidate[] = [];
  const steamFor = async () => steamCandidatesFromRoots(o.steamRoots ?? (await steamRoots(env)), env);
  const stages: (() => Promise<InstallCandidate[]>)[] = [
    async () =>
      o.settingsDir ? [{ dir: o.settingsDir, source: 'settings', via: 'settings.core.gameDir' }] : [],
    async () => (o.envDir ? [{ dir: o.envDir, source: 'env', via: 'R6_GAME_DIR' }] : []),
    steamFor,
    () => ubisoftCandidates(env),
    async () => [{ dir: o.defaultDir, source: 'default', via: 'default path' }],
  ];
  let steamCache: InstallCandidate[] | undefined;
  for (const stage of stages) {
    const cands = await stage();
    if (stage === steamFor) steamCache = cands;
    for (const c of cands) {
      tried.push(c);
      if (!isGameDir(c.dir, env)) continue;
      const dir = path.resolve(c.dir);
      const replayDir = path.join(dir, 'MatchReplay');
      // A settings/env dir that is also a Steam install still gets its build id and depot manifests:
      // from the Steam libraries, else from `<library>/steamapps/appmanifest_359550.acf` next to the dir.
      let steam: Pick<InstallCandidate, 'buildId' | 'manifests' | 'lastUpdated'> = c;
      if (!steam.buildId && !steam.manifests && c.source !== 'ubisoft') {
        steamCache ??= await steamFor();
        steam = steamCache.find((s) => normDir(s.dir) === normDir(dir)) ?? appManifestNear(dir, env) ?? {};
      }
      const { buildId, manifests, lastUpdated } = steam;
      return {
        info: {
          gameDir: dir,
          replayDir: env.exists(replayDir) ? replayDir : undefined,
          source: c.source,
          exists: true,
        },
        buildId,
        ...(manifests ? { manifests } : {}),
        ...(lastUpdated !== undefined ? { lastUpdated } : {}),
        tried,
      };
    }
  }
  return { info: { exists: false }, tried };
}

/**
 * The app manifest of a dir laid out like a Steam library (`<lib>/steamapps/common/<dir>` with
 * `<lib>/steamapps/appmanifest_359550.acf`), when its `installdir` names that dir.
 */
export function appManifestNear(
  dir: string,
  env: Pick<DiscoveryEnv, 'readText'> = realDiscoveryEnv,
): Pick<InstallCandidate, 'buildId' | 'manifests' | 'lastUpdated'> | undefined {
  const common = path.dirname(path.resolve(dir));
  if (path.basename(common).toLowerCase() !== 'common') return undefined;
  const text = env.readText(path.join(path.dirname(common), `appmanifest_${STEAM_APP_ID}.acf`));
  if (!text) return undefined;
  const m = parseAppManifest(text);
  if (m.appId !== STEAM_APP_ID) return undefined;
  if (m.installDir && m.installDir.toLowerCase() !== path.basename(dir).toLowerCase()) return undefined;
  return { buildId: m.buildId, manifests: m.installedDepots, lastUpdated: m.lastUpdated };
}

// ── GameSettings.ini (FOV) ──

export interface GameSettingsHit {
  path: string;
  fov: number;
  mtimeMs: number;
}

/** Candidate Documents folders (Electron's documents path first, then common fallbacks). */
export function documentsCandidates(
  primary: string | undefined,
  e: NodeJS.ProcessEnv = process.env,
): string[] {
  const home = e.USERPROFILE || e.HOME;
  return dedupe([
    primary,
    home && path.join(home, 'Documents'),
    e.OneDrive && path.join(e.OneDrive, 'Documents'),
    home && path.join(home, 'OneDrive', 'Documents'),
  ]);
}

/**
 * Newest `<docs>/My Games/Rainbow Six - Siege/<profile>/GameSettings.ini` with a valid DefaultFOV.
 * Read-only; synchronous (a handful of tiny files) so the import lands before the first settings read.
 */
export function findGameSettings(documentsDirs: string[]): GameSettingsHit | undefined {
  let best: GameSettingsHit | undefined;
  for (const docs of documentsDirs) {
    const root = path.join(docs, 'My Games', 'Rainbow Six - Siege');
    let profiles: string[];
    try {
      profiles = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const p of profiles) {
      const file = path.join(root, p, 'GameSettings.ini');
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || (best && st.mtimeMs <= best.mtimeMs)) continue;
        const fov = readDefaultFov(fs.readFileSync(file, 'utf8'));
        if (fov !== undefined) best = { path: file, fov, mtimeMs: st.mtimeMs };
      } catch {
        /* not a profile dir */
      }
    }
  }
  return best;
}
