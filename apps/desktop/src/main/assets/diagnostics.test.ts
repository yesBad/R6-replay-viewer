import { describe, expect, it } from 'vitest';
import { type DiagnosticsInput, formatDiagnostics, redactUserPaths } from './diagnostics';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');

function input(over: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  return {
    appVersion: '0.2.0-beta.5',
    platform: 'win32 x64',
    query: { worldId: '407193663917', version: 'Y11S3_Alpha04', code: 10030685 },
    install: {
      exists: true,
      source: 'steam',
      gameDir: 'D:\\SteamLibrary\\steamapps\\common\\Siege',
      buildId: '20811012',
      version: 'Y11S3_Alpha04',
    },
    installIdentity: { code: 10030685, season: 'Y11S3', codeFrom: 'replay', manifests: { '377237': '123' } },
    need: { version: 'Y11S3_Alpha04', available: true, buildKey: 'live', reason: 'the installed game' },
    assets: {
      buildKey: 'live',
      label: 'Y11S3 (build 10030685)',
      gameDir: 'D:\\SteamLibrary\\steamapps\\common\\Siege',
      forges: { count: 412, bytes: 92.4 * 1024 ** 3 },
      oodle: { file: 'oo2core_5_win64.dll', version: 5, source: 'steam', ok: true },
      index: {
        state: 'fresh',
        path: 'C:\\Users\\Alice Smith\\AppData\\Roaming\\r6\\index\\forge-index.bin',
        entries: 4_512_345,
        builtAt: '2026-12-01T12:00:00.000Z',
        forges: 412,
        incomplete: { forges: 9, tables: 1234, oodle: 'oo2core_5_win64.dll', error: 'Oodle: chunk 0 …' },
      },
      world: {
        worldId: '407193663917',
        inIndex: false,
        packageForges: ['datapc64_pvp04_clubhouse_mod.forge'],
        precheck: 'proceed (package)',
        cache: 'missing',
        job: { state: 'failed', error: 'Clubhouse is missing from the game file index' },
      },
      builds: [
        { key: 'live', label: 'Y11S3' },
        { key: 'y11s2-10011111', label: 'Y11S2', scopes: ['map'], complete: false },
      ],
    },
    now: NOW,
    ...over,
  };
}

describe('diagnostics report (unit 108)', () => {
  it('names the builds, the index and whether the World is in it', () => {
    const text = formatDiagnostics(input());
    expect(text.split('\n')).toEqual([
      'R6 Replay Viewer diagnostics (2026-12-09T12:00:00.000Z)',
      'App: 0.2.0-beta.5 · win32 x64',
      'Replay: Y11S3_Alpha04 · code 10030685 · Clubhouse (world 407193663917)',
      'Replay build: available as live · the installed game',
      'Assets read from: live · Y11S3 (build 10030685)',
      'Game install: steam · Steam build id 20811012 · depots 377237:123 · season Y11S3 · code 10030685 (from replay) · newest replay Y11S3_Alpha04',
      'Game folder: D:\\SteamLibrary\\steamapps\\common\\Siege',
      'Forge files: 412 (92.4 GB)',
      'Other builds: y11s2-10011111 (Y11S2 · map · partial)',
      'Oodle: oo2core_5_win64.dll · v5 · steam · ok',
      'Forge index: fresh · built 2026-12-01T12:00:00.000Z (8 days ago) · 4,512,345 entries · 412 forges',
      'Forge index gaps: 1234 tables in 9 forges could not be read · with oo2core_5_win64.dll · Oodle: chunk 0 …',
      'World in index: no · package datapc64_pvp04_clubhouse_mod.forge',
      'Pre-check: proceed (package)',
      'Map scene: cache missing · last job failed: Clubhouse is missing from the game file index',
    ]);
  });

  it('unit 123: names the last job whose reads failed and the animation library state', () => {
    const base = input();
    const text = formatDiagnostics({
      ...base,
      assets: {
        ...base.assets,
        readFailures: {
          job: 'attachments 123,456',
          message: '12 assets (first since the index opened: datapc64.forge asset 7: Oodle: chunk 0 …)',
          at: NOW - 30_000,
        },
      },
      animLibrary:
        'unavailable: build failed: library built without locomotion for game build 10030685 (0 clips)',
    }).split('\n');
    const at = text.indexOf(
      'Forge index gaps: 1234 tables in 9 forges could not be read · with oo2core_5_win64.dll · Oodle: chunk 0 …',
    );
    expect(text.slice(at + 1, at + 3)).toEqual([
      'Forge read errors: attachments 123,456, 30 s ago: 12 assets (first since the index opened: datapc64.forge asset 7: Oodle: chunk 0 …)',
      'Animation library: unavailable: build failed: library built without locomotion for game build 10030685 (0 clips)',
    ]);
  });

  it('says what is missing for a replay whose build is not on the PC', () => {
    const text = formatDiagnostics(
      input({
        need: { version: 'Y11S2_Alpha01', available: false, missing: 'login', reason: 'needs Y11S2' },
        assets: {
          label: 'the game install',
          error: 'Game folder not found',
          builds: [],
          oodle: { ok: false, error: 'no Oodle DLL found' },
        },
        install: { exists: false },
      }),
    );
    expect(text).toContain('Replay build: not on this PC (missing: login) · needs Y11S2');
    expect(text).toContain('Assets read from: the game install · error: Game folder not found');
    expect(text).toContain('Game install: not found');
    expect(text).toContain('Other builds: none');
    expect(text).toContain('Oodle: not usable: no Oodle DLL found');
    expect(text).not.toContain('Forge index');
  });

  it('removes the Windows user name from every path', () => {
    const home = 'C:\\Users\\Alice Smith';
    const text = [
      'C:\\Users\\Alice Smith\\AppData\\Roaming\\r6\\index',
      'c:/users/alice smith/AppData/Local/Temp/x',
      'D:\\Users\\bob\\Games',
      'C:\\Users\\Public\\Documents',
      '/home/carol/.config',
      '/Users/dave/Library',
    ].join('\n');
    expect(redactUserPaths(text, home).split('\n')).toEqual([
      '%USERPROFILE%\\AppData\\Roaming\\r6\\index',
      '%USERPROFILE%/AppData/Local/Temp/x',
      'D:\\Users\\<user>\\Games',
      'C:\\Users\\Public\\Documents',
      '/home/<user>/.config',
      '/Users/<user>/Library',
    ]);
    // public folders stay in either slash style
    expect(redactUserPaths('C:/Users/Public/Games/Siege\nC:/Users/Default/x', home)).toBe(
      'C:/Users/Public/Games/Siege\nC:/Users/Default/x',
    );
    // the account name anywhere else (a game folder, OneDrive) goes too, as a whole word only
    expect(
      redactUserPaths(
        'Game folder: D:\\Games-asmith\\Siege\nOneDrive - ASmith\\x\nasmithson',
        home,
        'asmith',
      ),
    ).toBe('Game folder: D:\\Games-<user>\\Siege\nOneDrive - <user>\\x\nasmithson');
    expect(redactUserPaths('win32 x64', home, 'ab')).toBe('win32 x64'); // too short to tell from words
    // without a home folder, any user folder still goes
    expect(redactUserPaths('C:\\Users\\Alice Smith\\x', undefined)).toBe('C:\\Users\\<user>\\x');
    const report = redactUserPaths(formatDiagnostics(input()), home);
    expect(report).not.toMatch(/alice/i);
  });
});

describe('diagnostics report (unit 124)', () => {
  it('adds build identity, GPU, quality, switches, fallbacks, the self-test and recent errors', () => {
    const base = input();
    const text = formatDiagnostics({
      ...base,
      query: {
        ...base.query,
        client: {
          gpu: {
            renderer: 'ANGLE (Vendor, Mock GPU Direct3D11 vs_5_0 ps_5_0, D3D11)',
            version: 'WebGL 2.0',
            limits: { MAX_TEXTURE_SIZE: 16384, MAX_SAMPLES: 8 },
            extensions: { EXT_color_buffer_float: true, EXT_disjoint_timer_query_webgl2: false },
          },
          quality: 'high (3D 100 %)',
          switches: ['render.shadows=false'],
          fallbacks: [
            {
              area: 'weapons',
              item: 'rifle (third person)',
              fallback: 'proxy gun',
              reason: 'operator export has no weapon models',
              firstAt: NOW,
              lastAt: NOW,
              count: 3,
            },
          ],
        },
      },
      identity: { status: 'newer', lines: ['content manifest 1 is not in the build catalog'] },
      gpuDriver: 'driver 31.0.1',
      selfTest: {
        at: NOW - 60_000,
        ms: 2500,
        checks: [
          { id: 'index', label: 'Forge index', state: 'pass', ms: 3, detail: 'fresh' },
          {
            id: 'oodle:datapc64.forge',
            label: 'Oodle datapc64.forge',
            state: 'fail',
            ms: 12,
            detail: 'Oodle: chunk 0',
          },
        ],
      },
      logDir: '%USERPROFILE%\\AppData\\Roaming\\R6 Replay Viewer\\logs',
      recentErrors: ['2026-12-09T11:59:00.000Z ERROR [assets] boom\n    at x'],
    }).split('\n');
    const at = text.indexOf('Build identity: NEWER THAN THE APP KNOWS');
    expect(at).toBeGreaterThan(0);
    expect(text.slice(at)).toEqual([
      'Build identity: NEWER THAN THE APP KNOWS',
      '  - content manifest 1 is not in the build catalog',
      'GPU: ANGLE (Vendor, Mock GPU Direct3D11 vs_5_0 ps_5_0, D3D11) · WebGL 2.0 · driver 31.0.1',
      'GPU limits: MAX_TEXTURE_SIZE 16384 · MAX_SAMPLES 8',
      'GPU extensions missing: EXT_disjoint_timer_query_webgl2',
      'Quality: high (3D 100 %)',
      'Changed switches: render.shadows=false',
      'Fallbacks: 1 (3 times)',
      '  - weapons: rifle (third person) → proxy gun ×3 (operator export has no weapon models)',
      'Check game files: 1 pass · 1 FAIL · 2.5 s · 60 s ago',
      '  - PASS Forge index (3 ms): fresh',
      '  - FAIL Oodle datapc64.forge (12 ms): Oodle: chunk 0',
      'Logs: %USERPROFILE%\\AppData\\Roaming\\R6 Replay Viewer\\logs',
      'Recent warnings and errors: 1',
      '  2026-12-09T11:59:00.000Z ERROR [assets] boom',
    ]);
  });

  it('without renderer data the report reads as before; empty sections say none', () => {
    expect(formatDiagnostics(input())).not.toMatch(/Fallbacks|GPU|Recent warnings/);
    const text = formatDiagnostics(
      input({ query: { client: { fallbacks: [], switches: [] } }, recentErrors: [] }),
    );
    expect(text).toContain('Fallbacks: none');
    expect(text).toContain('Changed switches: none (all defaults)');
    expect(text).toContain('Recent warnings and errors: none');
  });
});
