import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DECAL_LIBRARY_VERSION } from '../../../../../packages/forge/src/decal/library';
import { type DecalLibraryDeps, DecalLibraryService, decalLibraryState, readLibraryHeader } from './decals';
import { MOCK_DECAL_DEFS, writeMockDecalLibrary } from './decalsMock';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-decals-main-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function writeLib(cacheDir: string, over: Record<string, unknown> = {}) {
  fs.mkdirSync(path.join(cacheDir, 'decals'), { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, 'decals', 'library.json'),
    JSON.stringify({
      format: 'r6-decals',
      version: DECAL_LIBRARY_VERSION,
      textureTier: 2,
      fingerprint: 'fp1',
      defs: [],
      ...over,
    }),
  );
}

describe('decalLibraryState', () => {
  it('is missing / stale / fresh against version, fingerprint, tier and mock-ness', () => {
    const c = tmp();
    expect(decalLibraryState(c, {})).toBe('missing');
    writeLib(c);
    expect(decalLibraryState(c, { fingerprint: 'fp1', textureTier: 2 })).toBe('fresh');
    expect(decalLibraryState(c, { fingerprint: 'fp2', textureTier: 2 })).toBe('stale');
    expect(decalLibraryState(c, { fingerprint: 'fp1', textureTier: 3 })).toBe('stale');
    expect(decalLibraryState(c, { mock: true })).toBe('stale');
    writeLib(c, { version: DECAL_LIBRARY_VERSION + 1 });
    expect(decalLibraryState(c, { fingerprint: 'fp1', textureTier: 2 })).toBe('stale');
    fs.writeFileSync(path.join(c, 'decals', 'library.json'), '{oops');
    expect(decalLibraryState(c, {})).toBe('missing');
  });
});

function deps(cacheDir: string, over: Partial<DecalLibraryDeps> = {}): DecalLibraryDeps & { logs: string[] } {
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
      return { defs: 1 };
    }),
    log: (m) => void logs.push(m),
    ...over,
  };
}

describe('DecalLibraryService', () => {
  it('builds once when missing, dedupes concurrent calls, then serves the fresh cache', async () => {
    const c = tmp();
    const d = deps(c);
    const s = new DecalLibraryService(d);
    const [a, b] = await Promise.all([s.ensure(), s.ensure()]);
    expect(a && b).toBe(true);
    expect(d.build).toHaveBeenCalledTimes(1);
    expect(d.build).toHaveBeenCalledWith(expect.objectContaining({ fingerprint: 'fp1', textureTier: 2 }));
    expect(await s.ensure()).toBe(true);
    expect(d.build).toHaveBeenCalledTimes(1);
  });

  it('waits for a fresh index and gives up after repeated failures', async () => {
    const c = tmp();
    let fresh = false;
    const d = deps(c, {
      indexFresh: async () => fresh,
      build: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const s = new DecalLibraryService(d);
    expect(await s.ensure()).toBe(false);
    expect(d.build).not.toHaveBeenCalled();
    fresh = true;
    for (let i = 0; i < 5; i++) expect(await s.ensure()).toBe(false);
    expect(d.build).toHaveBeenCalledTimes(3);
    expect(s.lastError).toBe('boom');
  });

  it('does nothing without an install', async () => {
    const d = deps(tmp(), { canExtract: async () => ({ ok: false as const, reason: 'no game' }) });
    expect(await new DecalLibraryService(d).ensure()).toBe(false);
    expect(d.build).not.toHaveBeenCalled();
  });

  it('writes the procedural library under R6_MOCK', async () => {
    const c = tmp();
    const d = deps(c, { mock: true });
    expect(await new DecalLibraryService(d).ensure()).toBe(true);
    expect(d.build).not.toHaveBeenCalled();
    const lib = readLibraryHeader(c);
    expect(lib?.mock).toBe(true);
    expect(lib?.defs.map((x) => x.uid)).toContain(MOCK_DECAL_DEFS.blood);
  });
});

describe('writeMockDecalLibrary', () => {
  it('writes textures whose mip chains match their payloads', () => {
    const c = tmp();
    const lib = writeMockDecalLibrary(c);
    for (const t of lib.textures) {
      const bytes = fs.statSync(path.join(c, 'decals', t.uri)).size;
      const last = t.mips[t.mips.length - 1];
      expect(last.byteOffset + last.byteLength).toBe(bytes);
      expect(last.width).toBe(1);
      expect(t.mips[0]).toMatchObject({ byteOffset: 0, width: 128, byteLength: 128 * 128 * 4 });
    }
    expect(lib.defs.every((d) => d.material !== undefined && d.material < lib.materials.length)).toBe(true);
  });
});
