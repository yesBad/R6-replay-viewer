/**
 * Unit 77: refs of a non-live game build carry `builds/<key>/…` paths; the r6asset:// handler resolves them
 * under the cache dir exactly like the live install's (same `host === 'cache'` + `safeJoin` path as
 * ./index.ts). End to end: URL builder → URL parsing → safeJoin → serveFile.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCacheUrl, characterUrl, mapSceneUrl } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCacheDir } from '../assets/builds';
import { safeJoin, serveFile } from './serveFile';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** What the r6asset handler does with a `cache` URL (./index.ts). */
function resolveCacheUrl(cacheDir: string, url: string): string | undefined {
  const u = new URL(url);
  if (u.host !== 'cache') return undefined;
  return safeJoin(cacheDir, u.pathname.replace(/^\/+/, ''));
}

describe('r6asset:// URLs per build', () => {
  it('serves a build file from <cacheDir>/builds/<key>/… and the live file from the frozen path', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-77-proto-'));
    roots.push(cacheDir);
    const W = '407193663917';
    const files = {
      live: path.join(cacheDir, 'mapscene', W, 'manifest.json'),
      old: path.join(buildCacheDir(cacheDir, '10030685'), 'mapscene', W, 'manifest.json'),
      m: path.join(buildCacheDir(cacheDir, 'm4626296325385318099'), 'characters', '7', 'body.glb'),
    };
    for (const [k, f] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `${k}-bytes`);
    }

    const liveUrl = buildCacheUrl(undefined, `mapscene/${W}/manifest.json`);
    expect(liveUrl).toBe(mapSceneUrl(W));
    expect(resolveCacheUrl(cacheDir, liveUrl)).toBe(files.live);

    const oldUrl = buildCacheUrl('10030685', `mapscene/${W}/manifest.json`);
    expect(oldUrl).toBe(`r6asset://cache/builds/10030685/mapscene/${W}/manifest.json`);
    expect(resolveCacheUrl(cacheDir, oldUrl)).toBe(files.old);

    // a relocated character manifest's part URL (see relocateManifests)
    const partUrl = characterUrl('7', 'body.glb').replace(
      'r6asset://cache/',
      'r6asset://cache/builds/m4626296325385318099/',
    );
    expect(resolveCacheUrl(cacheDir, partUrl)).toBe(files.m);

    for (const [k, url] of [
      ['live', liveUrl],
      ['old', oldUrl],
      ['m', partUrl],
    ] as const) {
      const file = resolveCacheUrl(cacheDir, url);
      expect(file).toBeDefined();
      const res = await serveFile(new Request(url), file as string);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(`${k}-bytes`);
    }
  });

  it('never escapes the cache dir through a build segment', () => {
    const cacheDir = path.resolve('C:/cache');
    // encoded separators reach safeJoin decoded, and it refuses them
    expect(resolveCacheUrl(cacheDir, 'r6asset://cache/builds/..%2F..%2F..%2Fsecret.txt')).toBeUndefined();
    expect(resolveCacheUrl(cacheDir, 'r6asset://cache/builds/x%5C..%5C..%5C..%5Csecret.txt')).toBeUndefined();
    // (encoded) dot segments are normalised by URL parsing, clamped at the root: still inside the cache dir
    expect(resolveCacheUrl(cacheDir, 'r6asset://cache/builds/%2E%2E/%2E%2E/%2E%2E/secret.txt')).toBe(
      path.join(cacheDir, 'secret.txt'),
    );
    expect(resolveCacheUrl(cacheDir, 'r6asset://cache/builds/1/../../mapscene/x')).toBe(
      path.join(cacheDir, 'mapscene', 'x'),
    );
  });
});
