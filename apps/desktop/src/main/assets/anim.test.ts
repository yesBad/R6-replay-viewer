import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ANIM_LIBRARY_VERSION } from '@r6/forge';
import { decodeAnimClip } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AnimLibraryDeps,
  AnimLibraryService,
  animLibraryState,
  ensureRoundAnimLibrary,
  readAnimLibraryHeader,
} from './anim';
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
      locomotion: [{ set: 'stand', gait: 'idle', dir: 0, speed: 0, lead: 0, lift: 0, clip: 0 }],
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
    // unit 123: a library without locomotion (Y11S4 before its clip layout was known) is built again
    writeLib(c, { locomotion: [] });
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

  it('unit 92: says why it has no library; serves a cached one when it cannot extract', async () => {
    const c = tmp();
    let fresh = false;
    let fail = false;
    let can = false;
    const d = deps(c, {
      canExtract: async () =>
        can
          ? {
              ok: true as const,
              env: { gameDir: 'G', indexPath: 'I', oodlePath: 'O', cacheDir: c, textureTier: 2 },
            }
          : { ok: false as const, reason: 'game not found' },
      indexFresh: async () => fresh,
      build: async () => {
        if (fail) throw new Error('boom');
        writeLib(c);
        return {};
      },
    });
    const s = new AnimLibraryService(d);
    expect(await s.ensure()).toBe(false);
    expect(s.reason).toBe('cannot extract (game not found)');
    can = true;
    expect(await s.ensure()).toBe(false);
    expect(s.reason).toBe('forge index not built yet');
    fresh = true;
    fail = true;
    expect(await s.ensure()).toBe(false);
    expect(s.reason).toBe('build failed: boom');
    fail = false;
    expect(await s.ensure()).toBe(true);
    expect(s.reason).toBeUndefined();
    can = false;
    expect(await s.ensure()).toBe(true);
  });

  it('unit 123: a build without locomotion fails with the game build and the builder warnings', async () => {
    const c = tmp();
    const envs: unknown[] = [];
    const d = deps(c, {
      gameBuild: async () => '10050079',
      build: async (env) => {
        envs.push(env);
        writeLib(c, {
          locomotion: [],
          clips: [{}],
          warnings: ['locomotion: 0 of 24 clips (clip 0x62D431EAEC: 5925 B in an unknown clip layout)'],
        });
        return {};
      },
    });
    const s = new AnimLibraryService(d);
    expect(await s.ensure()).toBe(false);
    expect(envs[0]).toMatchObject({ gameBuild: '10050079', fingerprint: 'fp1' });
    expect(s.reason).toBe(
      'build failed: library built without locomotion for game build 10050079 (1 clips): ' +
        'locomotion: 0 of 24 clips (clip 0x62D431EAEC: 5925 B in an unknown clip layout)',
    );
    expect(s.describe()).toBe(`unavailable: ${s.reason}`);
    // stale, so built again (up to the failure cap), not served
    for (let i = 0; i < 2; i++) expect(await s.ensure()).toBe(false);
    expect(envs.length).toBe(3);
    expect(await s.ensure()).toBe(false);
    expect(envs.length).toBe(3);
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

describe('ensureRoundAnimLibrary (unit 145)', () => {
  const deps = (own: Record<string, { ready: boolean; reason?: string }>, logs: string[] = []) => ({
    calls: [] as (string | undefined)[],
    logs,
    async buildOf(opts?: { buildKey?: string }) {
      if (opts?.buildKey === 'bad') return null;
      return opts?.buildKey && opts.buildKey !== 'live' ? opts.buildKey : undefined;
    },
    async ensure(this: { calls: (string | undefined)[] }, key: string | undefined) {
      this.calls.push(key);
      return own[key ?? 'live'] ?? { ready: false, reason: 'not built' };
    },
    log(m: string) {
      logs.push(m);
    },
  });

  it('serves a round of another build its own library', async () => {
    const d = deps({ Y9S3: { ready: true }, live: { ready: true } });
    const r = await ensureRoundAnimLibrary({ buildKey: 'Y9S3' }, d, new Set());
    expect(r).toEqual({ ready: true, buildKey: 'Y9S3' });
    expect(d.calls).toEqual(['Y9S3']);
    expect(d.logs).toEqual([]);
  });

  it("falls back to the live install's library with the reason, logged once per build and reason", async () => {
    const logged = new Set<string>();
    const d = deps({ Y9S3: { ready: false, reason: 'build failed: boom' }, live: { ready: true } });
    const r = await ensureRoundAnimLibrary({ buildKey: 'Y9S3' }, d, logged);
    expect(r).toEqual({ ready: true, fallback: 'build failed: boom' });
    expect(d.calls).toEqual(['Y9S3', undefined]);
    await ensureRoundAnimLibrary({ buildKey: 'Y9S3' }, d, logged);
    expect(d.logs).toHaveLength(1);
    expect(d.logs[0]).toMatch(
      /build Y9S3 library unavailable \(build failed: boom\), using the live install's/,
    );
  });

  it('live rounds and malformed keys ask for the live library only', async () => {
    const d = deps({ live: { ready: false, reason: 'forge index not built yet' } });
    expect(await ensureRoundAnimLibrary(undefined, d, new Set())).toEqual({
      ready: false,
      reason: 'forge index not built yet',
    });
    expect(await ensureRoundAnimLibrary({ demand: 't1' }, d, new Set())).toEqual({
      ready: false,
      reason: 'forge index not built yet',
    });
    const bad = await ensureRoundAnimLibrary({ buildKey: 'bad' }, d, new Set());
    expect(bad.fallback).toBe('unknown game build bad');
    expect(d.calls).toEqual([undefined, undefined, undefined]);
  });
});
