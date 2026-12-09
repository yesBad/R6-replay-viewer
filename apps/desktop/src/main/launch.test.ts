import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readLaunchOptions, replayFromArgv, replayFromPath } from './launch';

const CWD = path.resolve('/work/dir');
const noFolders = { isMatchFolder: () => false };

describe('replayFromArgv', () => {
  it('packaged: the first argument after the exe', () => {
    const exe = 'C:\\Program Files\\R6 Replay Viewer\\R6ReplayViewer.exe';
    expect(replayFromArgv([exe, 'C:\\x\\R01.rec'], { cwd: CWD, ...noFolders })).toBe(
      path.resolve(CWD, 'C:\\x\\R01.rec'),
    );
  });

  it('dev (process.defaultApp): skips the app path', () => {
    const file = path.resolve('/replays/Match-1/R02.rec');
    expect(replayFromArgv(['electron', '.', file], { cwd: CWD, defaultApp: true, ...noFolders })).toBe(file);
    // the app path itself is never taken as the replay, even when it would qualify
    expect(
      replayFromArgv(['electron', 'odd.rec'], { cwd: CWD, defaultApp: true, isMatchFolder: () => true }),
    ).toBeUndefined();
  });

  it('skips switches Chromium inserts, wherever they are', () => {
    const file = path.resolve('/replays/R03.rec');
    const argv = ['app.exe', '--allow-file-access-from-files', '--inspect=0', file, '--r6-selftest=out.png'];
    expect(replayFromArgv(argv, { cwd: CWD, ...noFolders })).toBe(file);
    expect(
      replayFromArgv(['electron', '--remote-debugging-port=0', '.', '-x', file], {
        cwd: CWD,
        defaultApp: true,
        ...noFolders,
      }),
    ).toBe(file);
  });

  it('resolves a relative path against cwd', () => {
    expect(replayFromArgv(['app.exe', 'Match-1\\R04.REC'], { cwd: CWD, ...noFolders })).toBe(
      path.resolve(CWD, 'Match-1\\R04.REC'),
    );
  });

  it('keeps a path with spaces (one argv entry) intact', () => {
    const file = 'C:\\Users\\Some One\\Documents\\My Games\\Rainbow Six - Siege\\Match-2\\R05.rec';
    expect(replayFromArgv(['app.exe', file], { cwd: CWD, ...noFolders })).toBe(path.resolve(CWD, file));
  });

  it('no file → undefined', () => {
    expect(replayFromArgv(['app.exe'], { cwd: CWD, ...noFolders })).toBeUndefined();
    expect(replayFromArgv([], { cwd: CWD, ...noFolders })).toBeUndefined();
    expect(replayFromArgv(['electron', '.'], { cwd: CWD, defaultApp: true, ...noFolders })).toBeUndefined();
  });

  it('ignores files that are not .rec', () => {
    expect(
      replayFromArgv(['app.exe', 'C:\\x\\notes.txt', 'C:\\x\\R01.rec.bak'], { cwd: CWD }),
    ).toBeUndefined();
    const file = path.resolve('/x/R06.rec');
    expect(replayFromArgv(['app.exe', 'C:\\x\\notes.txt', file], { cwd: CWD, ...noFolders })).toBe(file);
  });

  it('replayFromPath: one path (macOS open-file), including names starting with "-"', () => {
    const file = path.resolve('/replays/-R07.rec');
    expect(replayFromPath(file, { cwd: CWD, ...noFolders })).toBe(file);
    expect(replayFromPath('/replays/readme.txt', { cwd: CWD, ...noFolders })).toBeUndefined();
  });

  it('passes mock library round files through unresolved', () => {
    const mock = 'mock://Match-2026-01-02_18-30-00-0000/R02.rec';
    expect(replayFromArgv(['app.exe', mock], { cwd: CWD, ...noFolders })).toBe(mock);
  });

  describe('match folders (real fs)', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'r6-launch-'));
    const match = path.join(root, 'Match-2026-01-01_00-00-00-1');
    const empty = path.join(root, 'empty');
    mkdirSync(match);
    mkdirSync(empty);
    writeFileSync(path.join(match, 'R01.rec'), '');
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('opens a folder holding .rec files', () => {
      expect(replayFromArgv(['app.exe', match], { cwd: CWD })).toBe(match);
      expect(replayFromArgv(['app.exe', path.basename(match)], { cwd: root })).toBe(match);
    });

    it('ignores folders without .rec files and missing paths', () => {
      expect(replayFromArgv(['app.exe', empty], { cwd: CWD })).toBeUndefined();
      expect(replayFromArgv(['app.exe', path.join(root, 'missing')], { cwd: CWD })).toBeUndefined();
    });
  });
});

describe('readLaunchOptions', () => {
  const ctx = { cwd: CWD, ...noFolders };
  const file = path.resolve('/replays/R01.rec');

  it('a replay in argv opens the player on it', () => {
    expect(readLaunchOptions({}, ['app.exe', file], ctx)).toEqual({
      e2e: false,
      mock: false,
      round: { file },
      screen: 'player',
    });
  });

  it('R6_OPEN_REPLAY wins over argv', () => {
    const o = readLaunchOptions({ R6_OPEN_REPLAY: 'C:\\env.rec' }, ['app.exe', file], ctx);
    expect(o.round).toEqual({ file: 'C:\\env.rec' });
  });

  it('argv replay overrides R6_ROUND and keeps an explicit screen', () => {
    const o = readLaunchOptions({ R6_ROUND: 'mock:3', R6_SCREEN: 'library' }, ['app.exe', file], ctx);
    expect(o.round).toEqual({ file });
    expect(o.screen).toBe('library');
  });

  it('no replay in argv: unchanged behaviour', () => {
    expect(readLaunchOptions({}, ['app.exe'], ctx)).toEqual({ e2e: false, mock: false });
    expect(readLaunchOptions({ R6_ROUND: 'mock:2' }, ['app.exe'], ctx).round).toEqual({ mock: 2 });
  });

  it('selftest with an argv replay renders that replay (not mock data)', () => {
    const o = readLaunchOptions({}, ['app.exe', '--r6-selftest=out.png', file], ctx);
    expect(o.mock).toBe(false);
    expect(o.round).toEqual({ file });
    const m = readLaunchOptions({}, ['app.exe', '--r6-selftest=out.png'], ctx);
    expect(m.mock).toBe(true);
    expect(m.round).toEqual({ mock: 1 });
  });

  it('R6_HW_TIER forces a hardware tier (unit 107); anything else is ignored', () => {
    expect(readLaunchOptions({ R6_HW_TIER: 'low' }, ['app.exe'], ctx).hwTier).toBe('low');
    expect(readLaunchOptions({ R6_HW_TIER: ' Medium ' }, ['app.exe'], ctx).hwTier).toBe('medium');
    expect(readLaunchOptions({ R6_HW_TIER: 'potato' }, ['app.exe'], ctx).hwTier).toBeUndefined();
    expect(readLaunchOptions({}, ['app.exe'], ctx).hwTier).toBeUndefined();
  });
});
