import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILD_META,
  BuildStore,
  buildKeyFor,
  filePath,
  isBuildKey,
  isInside,
  newMeta,
  scopeId,
  toGameBuild,
  verifyFile,
} from '.';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-depot-store-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('build keys and paths', () => {
  it('keys by code, else m<359551 manifest>', () => {
    expect(buildKeyFor(10030685, { '359551': '1' })).toBe('10030685');
    expect(buildKeyFor(undefined, { '359551': '4626296325385318099', '377237': '3' })).toBe(
      'm4626296325385318099',
    );
    expect(buildKeyFor(undefined, { '377237': '3411406870158493012' })).toBe('m377237_3411406870158493012');
    expect(() => buildKeyFor(undefined, {})).toThrow();
  });

  it('accepts only folder-safe keys', () => {
    for (const k of ['10030685', 'm4626296325385318099', 'm377237_34']) expect(isBuildKey(k)).toBe(true);
    for (const k of ['', '..', 'live', 'm', '1/2', '1\\2', 'C:', ' 1', 'm1_', 42])
      expect(isBuildKey(k)).toBe(false);
  });

  it('maps listing paths under the root and rejects escapes', () => {
    expect(filePath('C:\\b', 'Support\\ReadMe\\a.txt')).toBe(
      path.join('C:\\b', 'Support', 'ReadMe', 'a.txt'),
    );
    for (const bad of ['..\\x', 'a\\..\\..\\x', 'C:\\Windows\\x', ''])
      expect(() => filePath('C:\\b', bad)).toThrow();
  });

  it('scope ids', () => {
    expect(scopeId('core')).toBe('core');
    expect(scopeId('map', '123')).toBe('map:123');
    expect(isInside('C:\\a', 'C:\\a\\b')).toBe(true);
    expect(isInside('C:\\a', 'C:\\ab')).toBe(false);
  });
});

describe('BuildStore', () => {
  it('saves, lists and derives scopes / completeness', async () => {
    const store = new BuildStore({ dir: () => root });
    const meta = newMeta('100');
    meta.season = 'Y11S3';
    meta.codes = [100];
    meta.manifests = { '359551': '1' };
    meta.scopeFiles = { core: ['a.forge', 'b.forge'], 'map:7': ['maps\\7.forge'] };
    meta.lastScope = 'core';
    meta.files = [{ path: 'a.forge', size: 3, sha: 'x', depot: '359551', verified: 'size' }];
    fs.mkdirSync(path.join(root, '100'), { recursive: true });
    fs.writeFileSync(path.join(root, '100', 'a.forge'), 'abc');
    let b = await store.save(meta);
    expect(b).toMatchObject({ key: '100', complete: false, files: { present: 1, total: 2 }, scopes: [] });
    expect(b.label).toBe('Y11S3 · 100 (downloaded)');
    meta.files.push({ path: 'B.FORGE', size: 1, sha: 'y', depot: '359551', verified: 'size' });
    fs.writeFileSync(path.join(root, '100', 'B.FORGE'), 'b');
    b = await store.save(meta);
    expect(b).toMatchObject({ complete: true, scopes: ['core'], bytesOnDisk: 4 });
    const again = new BuildStore({ dir: () => root });
    expect(again.list().map((x) => x.key)).toEqual(['100']);
    expect(await again.refresh()).toHaveLength(1);
  });

  it('ignores folders without a readable .r6-build.json or with a mismatched key', async () => {
    fs.mkdirSync(path.join(root, '100'));
    fs.mkdirSync(path.join(root, '200'));
    fs.writeFileSync(path.join(root, '200', BUILD_META), JSON.stringify({ ...newMeta('300') }));
    fs.mkdirSync(path.join(root, 'notakey'));
    fs.writeFileSync(path.join(root, 'notakey', BUILD_META), JSON.stringify(newMeta('notakey')));
    expect(await new BuildStore({ dir: () => root }).refresh()).toEqual([]);
  });

  it('delete refuses a folder overlapping the game install and a junction out of the builds folder', async () => {
    const store = new BuildStore({ dir: () => root });
    await store.save(newMeta('100'));
    await expect(store.delete('100', [path.join(root, '100', 'game')])).rejects.toThrow(/game install/);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-depot-outside-'));
    try {
      fs.writeFileSync(path.join(outside, BUILD_META), JSON.stringify(newMeta('200')));
      fs.symlinkSync(outside, path.join(root, '200'), 'junction');
      await expect(store.delete('200')).rejects.toThrow(/refusing/);
      expect(fs.existsSync(path.join(outside, BUILD_META))).toBe(true);
    } finally {
      fs.rmSync(path.join(root, '200'), { force: true, recursive: false });
      fs.rmSync(outside, { recursive: true, force: true });
    }
    await store.delete('100');
    expect(fs.existsSync(path.join(root, '100'))).toBe(false);
  });

  it('verifyFile checks size, and SHA-1 for small files', async () => {
    fs.writeFileSync(path.join(root, 'f'), 'hello');
    const sha = 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d';
    expect(await verifyFile(root, { path: 'f', size: 5, sha })).toEqual({ ok: true, verified: 'sha' });
    expect(await verifyFile(root, { path: 'f', size: 5, sha: '0'.repeat(40) })).toMatchObject({ ok: false });
    expect(await verifyFile(root, { path: 'f', size: 6, sha })).toMatchObject({ ok: false });
    expect(await verifyFile(root, { path: 'g', size: 5, sha })).toEqual({ ok: false, reason: 'missing' });
  });

  it('toGameBuild without a last scope counts every present file', () => {
    const m = newMeta('m5');
    m.files = [{ path: 'a', size: 1, sha: 'x', depot: '1', verified: 'size' }];
    expect(toGameBuild(m, 'C:\\b\\m5')).toMatchObject({ complete: true, files: { present: 1, total: 1 } });
  });
});
