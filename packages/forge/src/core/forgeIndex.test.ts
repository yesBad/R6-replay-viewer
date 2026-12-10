import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildIndex,
  deserializeIndex,
  incompleteForges,
  loadIndex,
  saveIndex,
  serializeIndex,
  staleForges,
} from './forgeIndex';
import { fakeOodle, writeSyntheticForge } from './testForge';
import { walkForge } from './walker';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function game(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-108-idx-'));
  roots.push(root);
  const dir = path.join(root, 'game');
  // the map package: its first asset's TOC is compressed (like the World's asset in Siege X)
  writeSyntheticForge(dir, 'datapc64_pvp04_clubhouse_mod.forge', [
    { uids: [407193663917n, 11n], compressed: true },
    { uids: [12n] },
  ]);
  writeSyntheticForge(dir, 'datapc64.forge', [{ uids: [1n, 2n] }, { uids: [3n], compressed: true }]);
  return dir;
}

function metaOf(bytes: Uint8Array): Record<string, unknown> & { forges: Record<string, unknown>[] } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = dv.getUint32(16, true);
  return JSON.parse(new TextDecoder().decode(bytes.subarray(24, 24 + len)));
}

describe('walkForge (unit 108)', () => {
  it('reports every asset whose TOC does not decode instead of dropping it silently', () => {
    const dir = game();
    const skips: { offset: number; error: string }[] = [];
    const tocs: bigint[][] = [];
    walkForge(path.join(dir, 'datapc64_pvp04_clubhouse_mod.forge'), {
      oodle: fakeOodle({ broken: true }),
      onAsset: (a) => tocs.push(a.toc.map((e) => e.uid)),
      onSkip: (s) => skips.push(s),
    });
    expect(tocs).toEqual([[12n]]);
    expect(skips).toEqual([{ offset: 4096, error: 'Oodle: chunk 0 decompressed 0 of 28' }]);
  });
});

describe('buildIndex: TOCs that do not decode (unit 108)', () => {
  it('records them per forge, with the DLL, and walks those forges again with another DLL', () => {
    const dir = game();
    const lossy = buildIndex(dir, { oodle: fakeOodle({ file: 'C:/x/oo2core_5_win64.dll', broken: true }) });
    // the World's asset is left out, as with an Oodle DLL older than Leviathan
    expect(lossy.has(407193663917n)).toBe(false);
    expect(lossy.has(12n)).toBe(true);
    expect(lossy.has(3n)).toBe(false);
    expect(incompleteForges(lossy).map((f) => [f.name, f.skipped])).toEqual([
      ['datapc64.forge', 1],
      ['datapc64_pvp04_clubhouse_mod.forge', 1],
    ]);
    expect(lossy.forges[1].skipError).toMatch(/^Oodle: chunk 0 decompressed 0 of 28 \(asset at 4096\)$/);
    expect(lossy.d.oodle).toBe('oo2core_5_win64.dll');
    // persisted: a later run with another DLL walks those forges again although they are unchanged
    const file = path.join(dir, '..', 'cache', 'forge-index.bin');
    saveIndex(lossy, file);
    const loaded = loadIndex(file, dir);
    expect(loaded?.d.oodle).toBe('oo2core_5_win64.dll');
    expect(loaded?.forges.map((f) => f.skipped)).toEqual([1, 1]);
    expect(staleForges(loaded!, dir, 'oo2core_9_win64.dll').sort()).toEqual([
      'datapc64.forge',
      'datapc64_pvp04_clubhouse_mod.forge',
    ]);
    // the same DLL (any case) or no DLL would fail the same way: not stale, nothing walked on every open
    expect(staleForges(loaded!, dir, 'OO2CORE_5_win64.dll')).toEqual([]);
    expect(staleForges(loaded!, dir)).toEqual([]);
    const same = fakeOodle({ file: 'C:/y/oo2core_5_win64.dll', broken: true });
    const kept = buildIndex(dir, { oodle: same, previous: loaded });
    expect(same.calls).toBe(0);
    expect(kept.forges.map((f) => [f.skipped, f.skipError])).toEqual(
      loaded!.forges.map((f) => [f.skipped, f.skipError]),
    );
    expect(kept.d.oodle).toBe('oo2core_5_win64.dll');
    const good = fakeOodle();
    const healed = buildIndex(dir, { oodle: good, previous: loaded });
    expect(good.calls).toBe(2); // the two compressed TOCs, nothing reused from the lossy walk
    expect(healed.has(407193663917n)).toBe(true);
    expect(healed.has(3n)).toBe(true);
    expect(incompleteForges(healed)).toEqual([]);
    expect(healed.d.oodle).toBeUndefined();
    expect(staleForges(healed, dir, 'oo2core_5_win64.dll')).toEqual([]);
  });

  it('saves through a temp file of its own thread', () => {
    const dir = game();
    const file = path.join(dir, '..', 'cache', 'forge-index.bin');
    saveIndex(buildIndex(dir, { oodle: fakeOodle() }), file);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['forge-index.bin']);
  });

  it('an index without gaps is written exactly as before (no new keys)', () => {
    const dir = game();
    const idx = buildIndex(dir, { oodle: fakeOodle() });
    const meta = metaOf(serializeIndex(idx));
    expect(Object.keys(meta).sort()).toEqual(['builtAt', 'forges', 'gameDir', 'infoVersion']);
    for (const f of meta.forges)
      expect(Object.keys(f).sort()).toEqual(['mtimeMs', 'name', 'size', 'version']);
    expect(deserializeIndex(serializeIndex(idx)).d.oodle).toBeUndefined();
  });

  it('`rewalk` walks an unchanged forge again; other unchanged forges are reused', () => {
    const dir = game();
    const first = buildIndex(dir, { oodle: fakeOodle() });
    const reuse = fakeOodle();
    buildIndex(dir, { oodle: reuse, previous: first });
    expect(reuse.calls).toBe(0);
    const again = fakeOodle();
    const idx = buildIndex(dir, {
      oodle: again,
      previous: first,
      rewalk: ['DATAPC64_PVP04_CLUBHOUSE_MOD.forge'],
    });
    expect(again.calls).toBe(1); // only the package forge's compressed TOC
    expect(idx.entryCount).toBe(first.entryCount);
  });
});
