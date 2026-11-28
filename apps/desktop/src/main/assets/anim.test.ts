import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ANIM_LIBRARY_VERSION } from '../../../../../packages/forge/src/animation/library';
import { decodeAnimClip } from '../../../../../packages/shared/src/contracts/animation';
import { type AnimLibraryDeps, AnimLibraryService, animLibraryState, readAnimLibraryHeader } from './anim';
import { writeMockAnimLibrary } from './animMock';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-anims-main-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function writeLib(cacheDir: string, over: Record<string, unknown> = {}) {
  fs.mkdirSync(path.join(cacheDir, 'anims'), { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'anims', 'clips.bin'), new Uint8Array(4));
  fs.writeFileSync(
    path.join(cacheDir, 'anims', 'library.json'),
    JSON.stringify({
      format: 'r6-anims',
      version: ANIM_LIBRARY_VERSION,
      fingerprint: 'fp1',
      bin: 'clips.bin',
      clips: [],
      melee: [],
      ...over,
    }),
  );
}

describe('animLibraryState', () => {
  it('is missing / stale / fresh against version, fingerprint, mock-ness and the clip file', () => {
    const c = tmp();
    expect(animLibraryState(c, {})).toBe('missing');
    writeLib(c);
    expect(animLibraryState(c, { fingerprint: 'fp1' })).toBe('fresh');
    expect(animLibraryState(c, { fingerprint: 'fp2' })).toBe('stale');
    expect(animLibraryState(c, { mock: true })).toBe('stale');
    writeLib(c, { version: ANIM_LIBRARY_VERSION + 1 });
    expect(animLibraryState(c, { fingerprint: 'fp1' })).toBe('stale');
    writeLib(c, { bin: 'gone.bin' });
    expect(animLibraryState(c, { fingerprint: 'fp1' })).toBe('missing');
    fs.writeFileSync(path.join(c, 'anims', 'library.json'), '{oops');
    expect(animLibraryState(c, {})).toBe('missing');
  });
});

function deps(
  cacheDir: string,
  over: Partial<AnimLibraryDeps> = {},
): AnimLibraryDeps & { logs: string[]; builds: number } {
  const logs: string[] = [];
  const d = {
    logs,
    builds: 0,
    mock: false,
    cacheDir: () => cacheDir,
    canExtract: async () => ({
      ok: true as const,
      env: { gameDir: 'G', indexPath: 'I', oodlePath: 'O', cacheDir, textureTier: 2 },
    }),
    indexFresh: async () => true,
    fingerprint: () => 'fp1',
    build: async () => {
      d.builds++;
      writeLib(cacheDir);
      return { clips: 0 };
    },
    log: (m: string) => logs.push(m),
    ...over,
  };
  return d as AnimLibraryDeps & { logs: string[]; builds: number };
}

describe('AnimLibraryService', () => {
  it('builds once, then finds the library fresh; dedupes concurrent ensures', async () => {
    const c = tmp();
    const d = deps(c);
    const s = new AnimLibraryService(d);
    const [a, b] = await Promise.all([s.ensure(), s.ensure()]);
    expect(a && b).toBe(true);
    expect(d.builds).toBe(1);
    expect(await s.ensure()).toBe(true);
    expect(d.builds).toBe(1);
    expect(readAnimLibraryHeader(c)?.fingerprint).toBe('fp1');
  });

  it('defers while the index is stale and gives up after three failures', async () => {
    const c = tmp();
    let fresh = false;
    const d = deps(c, {
      indexFresh: async () => fresh,
      build: async () => {
        throw new Error('boom');
      },
    });
    const s = new AnimLibraryService(d);
    expect(await s.ensure()).toBe(false);
    expect(d.logs.some((l) => l.includes('deferred'))).toBe(true);
    fresh = true;
    for (let i = 0; i < 3; i++) expect(await s.ensure()).toBe(false);
    expect(s.lastError).toBe('boom');
    const n = d.logs.length;
    expect(await s.ensure()).toBe(false);
    expect(d.logs.length).toBe(n); // no further attempt
  });

  it('writes the procedural library under R6_MOCK (decodable clips, impact phase)', async () => {
    const c = tmp();
    const s = new AnimLibraryService(deps(c, { mock: true }));
    expect(await s.ensure()).toBe(true);
    expect(animLibraryState(c, { mock: true })).toBe('fresh');
    const lib = readAnimLibraryHeader(c);
    expect(lib?.mock).toBe(true);
    expect(lib?.melee.map((m) => `${m.kind}.${m.posture}.${m.outcome}`)).toEqual([
      'knife.stand.hit',
      'knife.stand.miss',
    ]);
    const bin = fs.readFileSync(path.join(c, 'anims', 'clips.bin'));
    for (const info of lib?.clips ?? []) {
      const clip = decodeAnimClip(new Uint8Array(bin.buffer, bin.byteOffset + info.offset, info.length));
      expect(clip?.tracks.length).toBe(6);
      expect(info.phases[1]).toBeCloseTo(0.2333, 3);
    }
    // a second write replaces the library atomically
    writeMockAnimLibrary(c);
    expect(readAnimLibraryHeader(c)?.clips.length).toBe(2);
  });
});
