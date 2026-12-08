import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCacheRel, buildCacheUrl, cacheUrl, characterUrl, mapSceneUrl } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCacheDir,
  listBuildCacheKeys,
  MissingBuildFilesError,
  missingScopes,
  normalizeBuildKey,
  perBuild,
  relocateManifests,
  requiredScopes,
  sameDir,
} from './builds';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});
function tmp(): string {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-77-b-'));
  roots.push(r);
  return r;
}

describe('build keys and cache dirs', () => {
  it('omitted / live is the live install; other keys must be plain identifiers', () => {
    expect(normalizeBuildKey(undefined)).toBeUndefined();
    expect(normalizeBuildKey('')).toBeUndefined();
    expect(normalizeBuildKey('live')).toBeUndefined();
    expect(normalizeBuildKey('10030685')).toBe('10030685');
    expect(normalizeBuildKey('m4626296325385318099')).toBe('m4626296325385318099');
    for (const bad of ['..', '.', 'a/b', 'a\\b', '../x', 'C:', ' 1', 'x'.repeat(65), 5])
      expect(() => normalizeBuildKey(bad)).toThrow(/bad game build key/);
  });

  it('live keeps <cacheDir>; other builds live under <cacheDir>/builds/<key>', () => {
    expect(buildCacheDir('C:/c', undefined)).toBe('C:/c');
    expect(buildCacheDir('C:/c', '10030685')).toBe(path.join('C:/c', 'builds', '10030685'));
    expect(buildCacheRel(undefined, 'mapscene/1/manifest.json')).toBe('mapscene/1/manifest.json');
    expect(buildCacheRel('live', 'mapscene/1/manifest.json')).toBe('mapscene/1/manifest.json');
    expect(buildCacheRel('10030685', 'mapscene/1/manifest.json')).toBe(
      'builds/10030685/mapscene/1/manifest.json',
    );
    expect(buildCacheUrl(undefined, 'mapscene/1/manifest.json')).toBe(mapSceneUrl('1'));
    expect(buildCacheUrl('live', 'characters/2/manifest.json')).toBe(characterUrl('2'));
    expect(buildCacheUrl('10030685', 'x.json')).toBe(cacheUrl('builds/10030685/x.json'));
  });

  it('lists build cache folders, ignoring anything that is not a key', () => {
    const c = tmp();
    for (const d of ['10030685', 'm123', 'live', '.tmp'])
      fs.mkdirSync(path.join(c, 'builds', d), { recursive: true });
    fs.writeFileSync(path.join(c, 'builds', 'file.txt'), '');
    expect(listBuildCacheKeys(c).sort()).toEqual(['10030685', 'm123']);
    expect(listBuildCacheKeys(path.join(c, 'none'))).toEqual([]);
  });

  it('sameDir ignores trailing separators (and case on Windows)', () => {
    const d = tmp();
    expect(sameDir(d, `${d}${path.sep}`)).toBe(true);
    expect(sameDir(d, path.join(d, 'x'))).toBe(false);
    expect(sameDir(undefined, d)).toBe(false);
    if (process.platform === 'win32') expect(sameDir(d.toUpperCase(), d)).toBe(true);
  });

  it('perBuild makes one instance per build', () => {
    let n = 0;
    const get = perBuild((k) => ({ k, n: ++n }));
    expect(get(undefined)).toBe(get(undefined));
    expect(get('1')).toBe(get('1'));
    expect(get('1')).not.toBe(get(undefined));
    expect(n).toBe(2);
  });
});

describe('partial builds', () => {
  it('maps need core + their map; other kinds need core; the index nothing', () => {
    expect(requiredScopes('mapScene', '42')).toEqual(['core', 'map:42']);
    expect(requiredScopes('characters', '1,2')).toEqual(['core']);
    expect(requiredScopes('index')).toEqual([]);
    expect(missingScopes({ complete: false, scopes: ['core'] }, 'mapScene', '42')).toEqual(['map:42']);
    expect(missingScopes({ complete: false, scopes: ['map:42'] }, 'mapScene', '42')).toEqual(['core']);
    expect(missingScopes({ complete: false, scopes: ['all'] }, 'mapScene', '42')).toEqual([]);
    expect(missingScopes({ complete: true }, 'ui')).toEqual([]); // scopes unknown: assume everything
    expect(new MissingBuildFilesError('1', ['core', 'map:42'], 'map 42').message).toBe(
      'game build 1 does not have the files for map 42: download scope core and scope map:42',
    );
  });
});

describe('relocateManifests', () => {
  it('rewrites live-layout r6asset URLs in the JSON files of a dir, once', () => {
    const d = tmp();
    const live = { body: { url: characterUrl('7', 'body.glb') }, rel: 'body.glb', other: 'https://x/y' };
    fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(live));
    fs.writeFileSync(path.join(d, 'model.glb'), 'r6asset://cache/characters/7/body.glb');
    fs.writeFileSync(path.join(d, '.r6-stamp.json'), '{"x":"r6asset://cache/a"}');
    expect(relocateManifests(d, '10030685')).toBe(1);
    const m = JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8'));
    expect(m).toEqual({
      body: { url: 'r6asset://cache/builds/10030685/characters/7/body.glb' },
      rel: 'body.glb',
      other: 'https://x/y',
    });
    expect(relocateManifests(d, '10030685')).toBe(0); // already relocated
    expect(fs.readFileSync(path.join(d, 'model.glb'), 'utf8')).toBe('r6asset://cache/characters/7/body.glb');
    expect(relocateManifests(path.join(d, 'missing'), '1')).toBe(0);
  });
});
