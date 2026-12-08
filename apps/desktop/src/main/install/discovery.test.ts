import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_GAME_DIR, scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SettingsStore } from '../settings/store';
import {
  appManifestNear,
  type DiscoveryEnv,
  discoverInstall,
  findGameSettings,
  isGameDir,
  parseRegQuery,
  realDiscoveryEnv,
  STEAM_APP_ID,
  steamCandidatesFromRoots,
  ubisoftCandidates,
} from './discovery';
import { importFovOnce, replayDirInfo } from './gameInfo';

const vdfPath = (p: string) => p.replace(/\\/g, '\\\\');

let root: string;
const mk = (...p: string[]) => {
  const d = path.join(root, ...p);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const touch = (file: string, text = '') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** Real fs, fake registry. */
function fakeEnv(reg: Record<string, string> = {}): DiscoveryEnv {
  return {
    ...realDiscoveryEnv,
    regValue: async (key, name) => reg[`${key}|${name}`.toLowerCase()],
  };
}

beforeAll(() => {
  root = scratchDir(`18/discovery-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('reg query parsing', () => {
  it('extracts REG_SZ / REG_EXPAND_SZ values and ignores others', () => {
    const out = [
      '',
      'HKEY_CURRENT_USER\\Software\\Valve\\Steam',
      '    SteamPath    REG_SZ    c:/program files (x86)/steam',
      '    BetaName    REG_SZ    ',
      '    Home    REG_EXPAND_SZ    %R6_TEST_HOME%\\x',
      '',
    ].join('\r\n');
    process.env.R6_TEST_HOME = 'Z:\\home';
    expect(parseRegQuery(out, 'SteamPath')).toBe('c:/program files (x86)/steam');
    expect(parseRegQuery(out, 'steampath')).toBe('c:/program files (x86)/steam');
    expect(parseRegQuery(out, 'BetaName')).toBeUndefined();
    expect(parseRegQuery(out, 'Home')).toBe('Z:\\home\\x');
    expect(parseRegQuery(out, 'Missing')).toBeUndefined();
  });
});

describe('install discovery (temp dirs)', () => {
  it('finds Siege in a secondary Steam library via libraryfolders.vdf + appmanifest', () => {
    const steam = mk('steamA');
    const lib2 = mk('libB');
    touch(
      path.join(steam, 'steamapps', 'libraryfolders.vdf'),
      `"libraryfolders"\n{\n "0" { "path" "${vdfPath(steam)}" "apps" { "570" "1" } }\n "1" { "path" "${vdfPath(lib2)}" "apps" { "${STEAM_APP_ID}" "2" } }\n}\n`,
    );
    touch(
      path.join(lib2, 'steamapps', `appmanifest_${STEAM_APP_ID}.acf`),
      '"AppState" { "appid" "359550" "installdir" "R6 Custom Dir" "buildid" "123" }',
    );
    const game = mk('libB', 'steamapps', 'common', 'R6 Custom Dir');
    touch(path.join(game, 'datapc64.forge'));
    const c = steamCandidatesFromRoots([steam], fakeEnv());
    // The library that lists app 359550 comes first.
    expect(c[0]).toMatchObject({ dir: game, source: 'steam', buildId: '123' });
    expect(c.map((x) => x.dir)).toContain(
      path.join(steam, 'steamapps', 'common', "Tom Clancy's Rainbow Six Siege"),
    );
  });

  it('applies the order settings → env → steam → ubisoft → default', async () => {
    const steam = path.join(root, 'steamA');
    const steamGame = path.join(root, 'libB', 'steamapps', 'common', 'R6 Custom Dir');
    const settingsGame = mk('settingsGame');
    touch(path.join(settingsGame, 'RainbowSix.exe'));
    const envGame = mk('envGame');
    touch(path.join(envGame, 'datapc64.forge'));
    const ubiGame = mk('ubi', 'games', "Tom Clancy's Rainbow Six Siege");
    touch(path.join(ubiGame, 'datapc64.forge'));
    const env = fakeEnv({
      [`HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher\\Installs\\635|InstallDir`.toLowerCase()]: ubiGame,
    });
    const base = { env, steamRoots: [steam], defaultDir: path.join(root, 'nope') };

    let r = await discoverInstall({ ...base, settingsDir: settingsGame, envDir: envGame });
    expect(r.info).toMatchObject({ exists: true, gameDir: settingsGame, source: 'settings' });

    r = await discoverInstall({ ...base, settingsDir: path.join(root, 'missing'), envDir: envGame });
    expect(r.info).toMatchObject({ gameDir: envGame, source: 'env' });

    r = await discoverInstall(base);
    expect(r.info).toMatchObject({ gameDir: steamGame, source: 'steam' });
    expect(r.buildId).toBe('123');
    expect(r.info.replayDir).toBeUndefined();
    fs.mkdirSync(path.join(steamGame, 'MatchReplay'), { recursive: true });
    r = await discoverInstall(base);
    expect(r.info.replayDir).toBe(path.join(steamGame, 'MatchReplay'));

    r = await discoverInstall({ ...base, steamRoots: [] });
    expect(r.info).toMatchObject({ gameDir: ubiGame, source: 'ubisoft' });

    r = await discoverInstall({ ...base, steamRoots: [], env: fakeEnv(), defaultDir: envGame });
    expect(r.info).toMatchObject({ gameDir: envGame, source: 'default' });

    r = await discoverInstall({ ...base, steamRoots: [], env: fakeEnv() });
    expect(r.info).toEqual({ exists: false });
    expect(r.tried.length).toBeGreaterThanOrEqual(2);
  });

  it('settings dir that is a Steam install still reports the build id', async () => {
    const steamGame = path.join(root, 'libB', 'steamapps', 'common', 'R6 Custom Dir');
    const r = await discoverInstall({
      env: fakeEnv(),
      steamRoots: [path.join(root, 'steamA')],
      defaultDir: path.join(root, 'nope'),
      settingsDir: steamGame,
    });
    expect(r.info.source).toBe('settings');
    expect(r.buildId).toBe('123');
  });

  it('an env dir laid out like a Steam library gets the depot manifests of its appmanifest', async () => {
    const lib = mk('fakeLib');
    const game = mk('fakeLib', 'steamapps', 'common', "Tom Clancy's Rainbow Six Siege");
    touch(path.join(game, 'datapc64.forge'));
    touch(
      path.join(lib, 'steamapps', `appmanifest_${STEAM_APP_ID}.acf`),
      `"AppState" { "appid" "359550" "installdir" "Tom Clancy's Rainbow Six Siege" "buildid" "777"
        "LastUpdated" "1764111153"
        "InstalledDepots" { "359551" { "manifest" "4626296325385318099" "size" "1" } } }`,
    );
    const r = await discoverInstall({
      env: fakeEnv(),
      steamRoots: [],
      defaultDir: path.join(root, 'nope'),
      envDir: game,
    });
    expect(r.info).toMatchObject({ exists: true, gameDir: game, source: 'env' });
    expect(r.buildId).toBe('777');
    expect(r.manifests).toEqual({ '359551': '4626296325385318099' });
    expect(r.lastUpdated).toBe(1764111153);
    expect(appManifestNear(path.join(root, 'envGame'))).toBeUndefined();
  });

  it('builds Ubisoft candidates from the registry and the launcher dir', async () => {
    const c = await ubisoftCandidates(
      fakeEnv({ [`HKLM\\SOFTWARE\\WOW6432Node\\Ubisoft\\Launcher|InstallDir`.toLowerCase()]: 'X:\\Ubi\\' }),
    );
    expect(c.map((x) => x.dir)).toContain(path.join('X:\\Ubi', 'games', "Tom Clancy's Rainbow Six Siege"));
    expect(c.every((x) => x.source === 'ubisoft')).toBe(true);
  });

  it('counts match folders and tolerates unreadable rounds', async () => {
    const rd = mk('replays');
    mk('replays', 'Match-2026-01-01_00-00-00-1');
    touch(path.join(rd, 'Match-2026-01-02_00-00-00-1', 'Match-2026-01-02_00-00-00-1-R01.rec'), 'not a rec');
    mk('replays', 'DissectTmp');
    // Same rules as the library scan: the empty match folder and DissectTmp do not count.
    expect(await replayDirInfo(rd)).toEqual({ count: 1 });
    expect(await replayDirInfo(path.join(root, 'missing'))).toEqual({ count: 0 });
  });
});

describe('GameSettings.ini FOV import', () => {
  it('finds the newest profile GameSettings.ini with a valid DefaultFOV', () => {
    const docs = mk('docs');
    const base = path.join(docs, 'My Games', 'Rainbow Six - Siege');
    touch(path.join(base, 'old-profile', 'GameSettings.ini'), '[DISPLAY_SETTINGS]\nDefaultFOV=70\n');
    touch(path.join(base, 'Benchmark', 'Benchmark-1.ini'), 'x');
    const newer = path.join(base, 'new-profile', 'GameSettings.ini');
    touch(newer, '[DISPLAY_SETTINGS]\nDefaultFOV=90.000000\n');
    const t = Date.now() / 1000;
    fs.utimesSync(path.join(base, 'old-profile', 'GameSettings.ini'), t - 100, t - 100);
    fs.utimesSync(newer, t, t);
    expect(findGameSettings([path.join(root, 'nodocs'), docs])).toMatchObject({ path: newer, fov: 90 });
    expect(findGameSettings([path.join(root, 'nodocs')])).toBeUndefined();
  });

  it('imports once on first run, never over a user-changed FOV', async () => {
    const file = path.join(mk('fov1'), 'settings.json');
    const store = new SettingsStore({ file });
    expect(store.firstRun).toBe(true);
    expect(await importFovOnce(store, undefined)).toBe('notFound');
    expect(store.getMeta().fovImport).toBeUndefined();
    const hit = { path: 'X:/GameSettings.ini', fov: 90, mtimeMs: 0 };
    expect(await importFovOnce(store, hit)).toBe('imported');
    expect(store.get().camera.fovDeg).toBe(90);
    // Persisted with the meta flag: a restart does not import again.
    await store.update({ camera: { fovDeg: 75 } });
    const again = new SettingsStore({ file });
    expect(again.firstRun).toBe(false);
    expect(again.get().camera.fovDeg).toBe(75);
    expect(await importFovOnce(again, { ...hit, fov: 84 })).toBe('done');
    expect(again.get().camera.fovDeg).toBe(75);

    const store2 = new SettingsStore({ file: path.join(mk('fov2'), 'settings.json') });
    await store2.update({ camera: { fovDeg: 100 } });
    expect(await importFovOnce(store2, hit)).toBe('skipped');
    expect(store2.get().camera.fovDeg).toBe(100);
    await Promise.all([store.flush(), again.flush(), store2.flush()]);
  });
});

// needs a real Steam install of the game (not a downloaded build pointed at by R6_GAME_DIR)
describe.skipIf(!testEnv().real || !fs.existsSync(DEFAULT_GAME_DIR))('real install (R6_REAL=1)', () => {
  it('discovers the Steam install with replays, version and build id', async () => {
    const r = await discoverInstall({ defaultDir: DEFAULT_GAME_DIR });
    expect(r.info.exists).toBe(true);
    expect(isGameDir(r.info.gameDir)).toBe(true);
    expect(r.info.source).toBe('steam');
    expect(r.buildId).toMatch(/^\d+$/);
    expect(r.info.replayDir).toBeTruthy();
    const rd = await replayDirInfo(r.info.replayDir as string);
    expect(rd.count).toBeGreaterThanOrEqual(5);
    expect(rd.version).toMatch(/^Y\d+S\d/);
    console.log(
      `[18] install ${r.info.source} build ${r.buildId}, ${rd.count} matches, version ${rd.version}`,
    );
  });

  it('reads DefaultFOV from the real GameSettings.ini (read-only)', () => {
    const home = process.env.USERPROFILE ?? '';
    const hit = findGameSettings([path.join(home, 'Documents')]);
    if (!hit) return; // game never launched on this profile
    expect(hit.fov).toBeGreaterThanOrEqual(30);
    expect(hit.fov).toBeLessThanOrEqual(150);
    console.log(`[18] GameSettings.ini DefaultFOV ${hit.fov}`);
  });
});
