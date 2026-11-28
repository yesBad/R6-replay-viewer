import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assetState,
  cacheBytesByKind,
  dirBytes,
  fingerprintOf,
  isU64,
  listForgeStats,
  listKeys,
  readIndexHeader,
  removeStamp,
  seedIndexFile,
  staleForgeNames,
  writeStamp,
} from './cache';
import { makeGameDir, writeTestIndex } from './testing';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-19-cache-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ids', () => {
  it('accepts only decimal U64 strings', () => {
    expect(isU64('407193663917')).toBe(true);
    expect(isU64('900000000001')).toBe(true);
    for (const bad of ['', '..', '../x', '1/2', '12a', '1'.repeat(21), 12, undefined, null])
      expect(isU64(bad)).toBe(false);
  });
});

describe('stamps and freshness', () => {
  it('missing → stale (no stamp) → fresh → stale on fingerprint / tier change', () => {
    const cache = path.join(tmp, 'cache');
    const dir = path.join(cache, 'mapscene', '42');
    expect(assetState(cache, 'mapScene', '42', {})).toBe('missing');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
    expect(assetState(cache, 'mapScene', '42', {})).toBe('stale');
    writeStamp(dir, {
      v: 1,
      kind: 'mapScene',
      key: '42',
      jobId: 'j',
      builtAt: '',
      fingerprint: 'A',
      textureTier: 2,
    });
    expect(assetState(cache, 'mapScene', '42', { fingerprint: 'A', textureTier: 2 })).toBe('fresh');
    expect(assetState(cache, 'mapScene', '42', { fingerprint: 'B', textureTier: 2 })).toBe('stale');
    expect(assetState(cache, 'mapScene', '42', { fingerprint: 'A', textureTier: 3 })).toBe('stale');
    // unknown install (no fingerprint) → trust the stamp
    expect(assetState(cache, 'mapScene', '42', {})).toBe('fresh');
    // a builder code version: an older stamp (none, or another version) is stale
    expect(assetState(cache, 'mapScene', '42', { fingerprint: 'A', code: 'v2' })).toBe('stale');
    writeStamp(dir, {
      v: 1,
      kind: 'mapScene',
      key: '42',
      jobId: 'j',
      builtAt: '',
      fingerprint: 'A',
      code: 'v2',
    });
    expect(assetState(cache, 'mapScene', '42', { fingerprint: 'A', code: 'v2' })).toBe('fresh');
    expect(assetState(cache, 'mapScene', '42', { fingerprint: 'A', code: 'v3' })).toBe('stale');
    removeStamp(dir);
    expect(assetState(cache, 'mapScene', '42', { fingerprint: 'A' })).toBe('stale');
  });

  it('sound validity is keyed on soundmap.json', () => {
    const cache = path.join(tmp, 'cache');
    fs.mkdirSync(path.join(cache, 'sound'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'sound', 'media-index.json'), '{}');
    expect(assetState(cache, 'sound', undefined, {})).toBe('missing');
    fs.writeFileSync(path.join(cache, 'sound', 'soundmap.json'), '{}');
    writeStamp(path.join(cache, 'sound'), { v: 1, kind: 'sound', jobId: 'j', builtAt: '' });
    expect(assetState(cache, 'sound', undefined, {})).toBe('fresh');
  });
});

describe('install fingerprint', () => {
  it('lists .forge files only and changes when a forge changes', () => {
    const g = makeGameDir(tmp);
    const a = listForgeStats(g);
    expect(a.map((f) => f.name)).toEqual(['datapc64.forge', 'datapc64_merged_bnk_mesh.forge']);
    const fa = fingerprintOf(a);
    expect(fingerprintOf(listForgeStats(g))).toBe(fa);
    fs.writeFileSync(path.join(g, 'datapc64.forge'), 'patched!');
    expect(fingerprintOf(listForgeStats(g))).not.toBe(fa);
    expect(listForgeStats(path.join(tmp, 'nope'))).toEqual([]);
  });
});

describe('forge index header', () => {
  it('reads entries/forges from a serialized index and detects stale forges', () => {
    const g = makeGameDir(tmp);
    const file = path.join(tmp, 'cache', 'index', 'forge-index.bin');
    writeTestIndex(file, g, 5);
    const h = readIndexHeader(file);
    expect(h).toMatchObject({ version: 2, entries: 5, assets: 1, gameDir: g });
    expect(h?.forges.map((f) => f.name)).toEqual(['datapc64.forge', 'datapc64_merged_bnk_mesh.forge']);
    expect(staleForgeNames(h!, listForgeStats(g))).toEqual([]);
    fs.writeFileSync(path.join(g, 'new.forge'), 'n');
    fs.rmSync(path.join(g, 'datapc64_merged_bnk_mesh.forge'));
    expect(staleForgeNames(h!, listForgeStats(g)).sort()).toEqual([
      'datapc64_merged_bnk_mesh.forge',
      'new.forge',
    ]);
  });

  it('rejects files that are not an index', () => {
    const f = path.join(tmp, 'x.bin');
    fs.writeFileSync(f, Buffer.alloc(100, 7));
    expect(readIndexHeader(f)).toBeUndefined();
    expect(readIndexHeader(path.join(tmp, 'missing.bin'))).toBeUndefined();
  });

  it('seeds the cache index from a dev index without ever modifying the source', () => {
    const g = makeGameDir(tmp);
    const src = path.join(tmp, 'fixtures', 'forge-index.bin');
    writeTestIndex(src, g, 2);
    const before = fs.readFileSync(src);
    const target = path.join(tmp, 'cache', 'index', 'forge-index.bin');
    expect(seedIndexFile(target, src)).toBe(true);
    expect(readIndexHeader(target)?.entries).toBe(2);
    expect(seedIndexFile(target, src)).toBe(false); // already there
    // a rebuild replaces the cache file via tmp + rename (like forge saveIndex)
    const tmpFile = `${target}.tmp`;
    writeTestIndex(tmpFile, g, 9);
    fs.renameSync(tmpFile, target);
    expect(readIndexHeader(target)?.entries).toBe(9);
    expect(fs.readFileSync(src).equals(before)).toBe(true);
    expect(seedIndexFile(path.join(tmp, 'other.bin'), path.join(tmp, 'nope.bin'))).toBe(false);
  });
});

describe('sizes', () => {
  it('sums bytes per cache dir', async () => {
    const cache = path.join(tmp, 'cache');
    fs.mkdirSync(path.join(cache, 'mapscene', '1', 'textures'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'mapscene', '1', 'manifest.json'), 'x'.repeat(10));
    fs.writeFileSync(path.join(cache, 'mapscene', '1', 'textures', 't.bin'), 'x'.repeat(90));
    fs.mkdirSync(path.join(cache, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(cache, 'ui', 'manifest.json'), 'x'.repeat(5));
    expect(await dirBytes(path.join(cache, 'mapscene'))).toBe(100);
    expect(await dirBytes(path.join(cache, 'nope'))).toBe(0);
    const by = await cacheBytesByKind(cache);
    expect(by).toEqual({
      ui: 5,
      mapscene: 100,
      characters: 0,
      gadgets: 0,
      attachments: 0,
      sound: 0,
      index: 0,
    });
    expect(listKeys(cache, 'mapscene')).toEqual(['1']);
    expect(listKeys(cache, 'characters')).toEqual([]);
  });
});
