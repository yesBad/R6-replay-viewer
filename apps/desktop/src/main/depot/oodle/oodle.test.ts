import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DepotJobError } from '../queue';
import { type FetchAppFiles, fetchedOodle, fetchOodleDll, OODLE_FILELIST, OodleFetcher, oodleDir } from '.';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-oodle-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A fake DepotDownloader run that writes the depot's DLL where Destiny 2 keeps it. */
const writes =
  (name = 'oo2core_9_win64.dll', body = 'MZfake'): FetchAppFiles =>
  async (o) => {
    expect(fs.readFileSync(o.filelist, 'utf8')).toBe(OODLE_FILELIST);
    const dir = path.join(o.dir, 'bin', 'x64');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  };
const ok = () => ({ ok: true });
const log = () => {};

describe('Oodle filelist', () => {
  it('matches oo2core DLLs in any folder, nothing else', () => {
    const re = new RegExp(OODLE_FILELIST.trim().slice('regex:'.length), 'i');
    expect(re.test('bin\\x64\\oo2core_9_win64.dll')).toBe(true);
    expect(re.test('oo2core_8_win64.dll')).toBe(true);
    expect(re.test('bin/oo2core_6_win64.dll')).toBe(true);
    expect(re.test('bin\\x64\\oo2core_9_win64.dll.bak')).toBe(false);
    expect(re.test('bin\\x64\\xoo2core_9_win64.dll')).toBe(false);
    expect(re.test('oo2net_9_win64.dll')).toBe(false);
  });
});

describe('fetchOodleDll', () => {
  it('keeps the DLL in <userData>/tools/oodle with its source, and removes the staging folder', async () => {
    const got = await fetchOodleDll(
      { userData: root, fetchAppFiles: writes(), inspect: ok, log },
      new AbortController().signal,
    );
    expect(got.path).toBe(path.join(oodleDir(root), 'oo2core_9_win64.dll'));
    expect(got.source).toContain('Destiny 2');
    expect(fs.readdirSync(oodleDir(root)).sort()).toEqual(['oo2core_9_win64.dll', 'oodle.json']);
    expect(fetchedOodle(root)).toEqual({ path: got.path, source: got.source });
  });

  it('rejects a DLL that fails the PE check and says why', async () => {
    await expect(
      fetchOodleDll(
        {
          userData: root,
          fetchAppFiles: writes(),
          inspect: () => ({ ok: false, error: 'not a 64-bit DLL' }),
          log,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/not usable \(not a 64-bit DLL\)/);
    expect(fetchedOodle(root)).toBeUndefined();
    expect(fs.readdirSync(oodleDir(root))).toEqual([]);
  });

  it('tries the next source after a failed one, but stops on a login error', async () => {
    const sources = [
      { app: 1, depot: 2, label: 'First' },
      { app: 3, depot: 4, label: 'Second' },
    ];
    const calls: number[] = [];
    const flaky: FetchAppFiles = async (o) => {
      calls.push(o.app);
      if (o.app === 1) throw new Error('depot not available');
      await writes('oo2core_8_win64.dll')(o);
    };
    const got = await fetchOodleDll(
      { userData: root, fetchAppFiles: flaky, inspect: ok, log, sources },
      new AbortController().signal,
    );
    expect(calls).toEqual([1, 3]);
    expect(got.source).toContain('Second');

    const login: FetchAppFiles = async () => {
      throw new DepotJobError('sign in first', 'login');
    };
    calls.length = 0;
    await expect(
      fetchOodleDll(
        { userData: root, fetchAppFiles: login, inspect: ok, log, sources },
        new AbortController().signal,
      ),
    ).rejects.toThrow('sign in first');
  });
});

describe('OodleFetcher', () => {
  const fetcher = (o: {
    found?: boolean;
    login?: boolean;
    fetchAppFiles?: FetchAppFiles;
    setOodlePath?: (p: string) => Promise<unknown>;
  }) =>
    new OodleFetcher({
      userData: root,
      mock: false,
      fetchAppFiles: o.fetchAppFiles ?? writes(),
      hasLogin: () => o.login ?? true,
      inspect: ok,
      assets: () => ({
        resolveOodle: async () => ({
          ok: !!o.found,
          path: o.found ? 'C:\\Games\\x\\oo2core_9_win64.dll' : undefined,
        }),
        setOodlePath: o.setOodlePath ?? (async () => undefined),
      }),
      onChange: () => {},
      log,
    });

  it('does nothing when a DLL is already found on the PC', async () => {
    const run = vi.fn(writes());
    const f = fetcher({ found: true, fetchAppFiles: run });
    expect(await f.fetch()).toEqual({ state: 'idle' });
    await f.auto();
    expect(run).not.toHaveBeenCalled();
  });

  it('needs a login and says so; auto() never prompts', async () => {
    const run = vi.fn(writes());
    const f = fetcher({ login: false, fetchAppFiles: run });
    await f.auto();
    expect(run).not.toHaveBeenCalled();
    expect(f.status()).toEqual({ state: 'idle' });
    const s = await f.fetch();
    expect(s).toMatchObject({ state: 'error', needsLogin: true });
    expect(run).not.toHaveBeenCalled();
  });

  it('downloads, registers the DLL with the asset service, and reuses it later without downloading', async () => {
    const set = vi.fn(async (_p: string) => undefined);
    const run = vi.fn(writes());
    const f = fetcher({ fetchAppFiles: run, setOodlePath: set });
    const [a, b] = await Promise.all([f.fetch(), f.fetch()]); // one run for concurrent callers
    expect(run).toHaveBeenCalledTimes(1);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ state: 'done', path: path.join(oodleDir(root), 'oo2core_9_win64.dll') });
    expect(set).toHaveBeenCalledWith(a.path);

    const again = fetcher({ fetchAppFiles: run, setOodlePath: set });
    expect(again.status()).toMatchObject({ state: 'done', path: a.path });
    await again.fetch();
    expect(run).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('reports a DLL the asset service refuses to load', async () => {
    const f = fetcher({
      setOodlePath: async () => {
        throw new Error('Not a usable Oodle DLL (load failed)');
      },
    });
    expect(await f.fetch()).toMatchObject({ state: 'error', error: expect.stringMatching(/load failed/) });
  });
});
