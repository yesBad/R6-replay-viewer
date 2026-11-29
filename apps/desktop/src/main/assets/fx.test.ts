import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FX_LIBRARY_VERSION } from '@r6/forge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFxLibrary, type FxLibraryDeps, FxLibraryService, fxLibraryState } from './fx';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-fx-main-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function writeLib(cacheDir: string, over: Record<string, unknown> = {}, atlas = true) {
  const dir = path.join(cacheDir, 'fx');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'library.json'),
    JSON.stringify({
      format: 'r6-fx',
      version: FX_LIBRARY_VERSION,
      textureTier: 2,
      fingerprint: 'fp1',
      atlas: {
        uri: 'atlas.bin',
        width: 2048,
        height: 2048,
        format: 'rgba8',
        cell: 128,
        grid: 16,
        reserved: 16,
        pad: 2,
      },
      sprites: [],
      effects: [],
      ...over,
    }),
  );
  if (atlas) fs.writeFileSync(path.join(dir, 'atlas.bin'), new Uint8Array(16));
}

describe('fxLibraryState', () => {
  it('is missing / stale / fresh against version, fingerprint, tier and the atlas file', () => {
    const c = tmp();
    expect(fxLibraryState(c, {})).toBe('missing');
    writeLib(c);
    expect(fxLibraryState(c, { fingerprint: 'fp1', textureTier: 2 })).toBe('fresh');
    expect(fxLibraryState(c, { fingerprint: 'fp2', textureTier: 2 })).toBe('stale');
    expect(fxLibraryState(c, { fingerprint: 'fp1', textureTier: 3 })).toBe('stale');
    writeLib(c, { version: FX_LIBRARY_VERSION + 1 });
    expect(fxLibraryState(c, { fingerprint: 'fp1', textureTier: 2 })).toBe('stale');
    fs.rmSync(path.join(c, 'fx'), { recursive: true });
    writeLib(c, {}, false);
    expect(fxLibraryState(c, {})).toBe('stale');
    fs.writeFileSync(path.join(c, 'fx', 'library.json'), '{oops');
    expect(fxLibraryState(c, {})).toBe('missing');
  });
});

function deps(cacheDir: string, over: Partial<FxLibraryDeps> = {}): FxLibraryDeps & { logs: string[] } {
  const logs: string[] = [];
  return {
    logs,
    mock: false,
    cacheDir: () => cacheDir,
    canExtract: async () => ({
      ok: true as const,
      env: { gameDir: 'G', indexPath: 'I', oodlePath: 'O', cacheDir, textureTier: 2 },
    }),
    indexFresh: async () => true,
    fingerprint: () => 'fp1',
    build: vi.fn(async () => {
      writeLib(cacheDir);
      return { sprites: 26 };
    }),
    log: (m) => void logs.push(m),
    ...over,
  };
}

describe('FxLibraryService', () => {
  it('builds once when missing, dedupes concurrent calls, then serves the fresh cache', async () => {
    const c = tmp();
    const d = deps(c);
    const s = new FxLibraryService(d);
    const [a, b] = await Promise.all([s.ensure(), s.ensure()]);
    expect(a && b).toBe(true);
    expect(d.build).toHaveBeenCalledTimes(1);
    expect(d.build).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: 'fp1', textureTier: 2 }));
    expect(await s.ensure()).toBe(true);
    expect(d.build).toHaveBeenCalledTimes(1);
    expect(d.logs.some((m) => m.includes('sprite library built'))).toBe(true);
  });

  it('rebuilds a stale library (new install)', async () => {
    const c = tmp();
    writeLib(c, { fingerprint: 'old' });
    const d = deps(c);
    expect(await new FxLibraryService(d).ensure()).toBe(true);
    expect(d.build).toHaveBeenCalledTimes(1);
  });

  it('mock mode writes nothing (the procedural sprites are the mock)', async () => {
    const c = tmp();
    const d = deps(c, { mock: true });
    expect(await new FxLibraryService(d).ensure()).toBe(true);
    expect(d.build).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(c, 'fx'))).toBe(false);
  });

  it('waits for the install and a fresh forge index', async () => {
    const c = tmp();
    const no = deps(c, { canExtract: async () => ({ ok: false as const, reason: 'no install' }) as never });
    expect(await new FxLibraryService(no).ensure()).toBe(false);
    expect(no.build).not.toHaveBeenCalled();
    const stale = deps(c, { indexFresh: async () => false });
    expect(await new FxLibraryService(stale).ensure()).toBe(false);
    expect(stale.build).not.toHaveBeenCalled();
    expect(stale.logs.join('\n')).toContain('deferred');
  });

  it('stops retrying after three failed builds', async () => {
    const c = tmp();
    const build = vi.fn(async () => {
      throw new Error('boom');
    });
    const d = deps(c, { build });
    const s = new FxLibraryService(d);
    for (let i = 0; i < 5; i++) expect(await s.ensure()).toBe(false);
    expect(build).toHaveBeenCalledTimes(3);
    expect(s.lastError).toBe('boom');
  });

  it('createFxLibrary wires the asset service', async () => {
    const c = tmp();
    const build = vi.fn(async () => {
      writeLib(c, { fingerprint: undefined });
      return {};
    });
    const lib = createFxLibrary({
      mock: false,
      cacheDir: () => c,
      service: {
        canExtract: async () => ({
          ok: true as const,
          env: {
            gameDir: path.join(c, 'no-such-install'),
            indexPath: 'I',
            oodlePath: 'O',
            cacheDir: c,
            textureTier: 2,
          },
        }),
        indexInfo: async () => ({ state: 'fresh' }) as never,
      },
      build,
      log: () => {},
    });
    expect(await lib.ensure()).toBe(true);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('resolves muzzles in the worker once per uid; mock or no install: an empty answer (unit 59)', async () => {
    const c = tmp();
    const table = { uid: '9', fire: '8', slots: [] };
    const muzzles = vi.fn(async (_env: unknown, req: { weapons: string[]; barrels: string[] }) => ({
      weapons: Object.fromEntries(req.weapons.map((w) => [w, w === '1' ? table : null])),
      barrels: Object.fromEntries(req.barrels.map((b) => [b, { name: 'Suppressor', slot: 1 }])),
    }));
    const s = new FxLibraryService(deps(c, { muzzles }));
    const a = await s.muzzles({ weapons: ['1', '2', '1', 'x'], barrels: ['5'] });
    expect(a).toEqual({
      weapons: { '1': table, '2': null },
      barrels: { '5': { name: 'Suppressor', slot: 1 } },
    });
    expect(muzzles).toHaveBeenCalledTimes(1);
    expect(muzzles.mock.calls[0][1]).toEqual({ weapons: ['1', '2'], barrels: ['5'] });
    // cached: a repeat asks the worker only for the new uid
    const b = await s.muzzles({ weapons: ['1', '3'], barrels: ['5'] });
    expect(b.weapons).toEqual({ '1': table, '3': null });
    expect(muzzles).toHaveBeenCalledTimes(2);
    expect(muzzles.mock.calls[1][1]).toEqual({ weapons: ['3'], barrels: [] });
    await s.muzzles({ weapons: ['1'], barrels: [] });
    expect(muzzles).toHaveBeenCalledTimes(2);
    // mock, no install, a stale index or a failing worker: nothing (the renderer keeps one flash)
    const mock = vi.fn(async () => ({ weapons: {}, barrels: {} }));
    expect(
      await new FxLibraryService(deps(c, { mock: true, muzzles: mock })).muzzles({
        weapons: ['1'],
        barrels: [],
      }),
    ).toEqual({ weapons: {}, barrels: {} });
    const stale = new FxLibraryService(deps(c, { indexFresh: async () => false, muzzles: mock }));
    expect(await stale.muzzles({ weapons: ['1'], barrels: [] })).toEqual({ weapons: {}, barrels: {} });
    expect(mock).not.toHaveBeenCalled();
    const failing = deps(c, {
      muzzles: async () => {
        throw new Error('boom');
      },
    });
    expect(await new FxLibraryService(failing).muzzles({ weapons: ['1'], barrels: [] })).toEqual({
      weapons: {},
      barrels: {},
    });
    expect(failing.logs.join('\n')).toContain('muzzle lookup failed: boom');
  });
});
