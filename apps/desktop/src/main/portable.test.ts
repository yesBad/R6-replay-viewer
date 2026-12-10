import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyDataRoot, canWriteDir, PORTABLE_DIR_NAME, resolveDataRoot } from './portable';

const base = {
  env: {} as Record<string, string | undefined>,
  execPath: path.join('C:', 'Apps', 'R6', 'R6ReplayViewer.exe'),
  isPackaged: true,
  exists: () => false,
  writable: () => true,
};

describe('resolveDataRoot (unit 125)', () => {
  it('the portable exe keeps its data next to the exe the user started, not in its temp unpack folder', () => {
    const r = resolveDataRoot({
      ...base,
      execPath: path.join('C:', 'Temp', '3NGpj', 'R6ReplayViewer.exe'),
      env: { PORTABLE_EXECUTABLE_DIR: path.join('D:', 'Stick') },
    });
    expect(r).toEqual({ mode: 'portable', dir: path.join('D:', 'Stick', PORTABLE_DIR_NAME) });
  });

  it('the zip build opts in by the folder next to its exe; without it the default folder', () => {
    const dir = path.join('C:', 'Apps', 'R6', PORTABLE_DIR_NAME);
    expect(resolveDataRoot({ ...base, exists: (p) => p === dir })).toEqual({ mode: 'portable', dir });
    expect(resolveDataRoot(base)).toEqual({ mode: 'default' });
  });

  it('R6_USER_DATA_DIR wins; development builds use the default folder', () => {
    const env = { R6_USER_DATA_DIR: 'x', PORTABLE_EXECUTABLE_DIR: 'y' };
    expect(resolveDataRoot({ ...base, env })).toEqual({ mode: 'env', dir: path.resolve('x') });
    expect(resolveDataRoot({ ...base, isPackaged: false, env: { PORTABLE_EXECUTABLE_DIR: 'y' } })).toEqual({
      mode: 'default',
    });
  });

  it('falls back to the default folder, with a reason, when the folder next to the exe cannot be written', () => {
    const r = resolveDataRoot({ ...base, env: { PORTABLE_EXECUTABLE_DIR: 'R:' }, writable: () => false });
    expect(r.mode).toBe('default');
    expect(r.dir).toBeUndefined();
    expect(r.fallback).toMatch(/cannot be written/);
  });
});

describe('applyDataRoot (unit 125)', () => {
  it('points userData, session data, crash dumps, logs and the temp folder into the portable folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-125-'));
    try {
      const set: Record<string, string> = {};
      const env: Record<string, string | undefined> = { TEMP: 'old', TMP: 'old' };
      applyDataRoot(
        {
          setPath: (n, v) => {
            set[n] = v;
          },
        },
        { mode: 'portable', dir },
        env,
      );
      expect(set).toEqual({
        userData: dir,
        sessionData: dir,
        crashDumps: path.join(dir, 'Crashpad'),
        logs: path.join(dir, 'logs'),
      });
      expect(env.TEMP).toBe(path.join(dir, 'temp'));
      expect(env.TMP).toBe(path.join(dir, 'temp'));
      expect(fs.statSync(path.join(dir, 'temp')).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R6_USER_DATA_DIR only moves userData (as before); the default changes nothing', () => {
    const set: Record<string, string> = {};
    const env: Record<string, string | undefined> = { TEMP: 'old' };
    applyDataRoot(
      {
        setPath: (n, v) => {
          set[n] = v;
        },
      },
      { mode: 'env', dir: 'X' },
      env,
    );
    expect(set).toEqual({ userData: 'X' });
    expect(env.TEMP).toBe('old');
    const none: Record<string, string> = {};
    applyDataRoot(
      {
        setPath: (n, v) => {
          none[n] = v;
        },
      },
      { mode: 'default' },
      env,
    );
    expect(none).toEqual({});
  });

  it('canWriteDir creates the folder and leaves no probe file', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-125-'));
    try {
      const dir = path.join(root, 'a', 'b');
      expect(canWriteDir(dir)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
