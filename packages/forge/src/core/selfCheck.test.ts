/**
 * Unit 124: "Check game files" on synthetic forges (core/testForge.ts): an index built with a working fake Oodle,
 * read with the same one (pass) or a broken one (fail, with the error).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Forge } from './forge';
import { buildIndex, type ForgeIndex } from './forgeIndex';
import { ForgeReader, type Resource } from './reader';
import { checkForgeBlock, checkSoundBank, checkWorld, mainForges } from './selfCheck';
import { fakeOodle, writeSyntheticForge } from './testForge';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function game(forges: Record<string, bigint[][]>): ForgeIndex {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-124-check-'));
  roots.push(dir);
  for (const [name, assets] of Object.entries(forges))
    writeSyntheticForge(
      dir,
      name,
      assets.map((uids) => ({ uids, compressed: true })),
    );
  return buildIndex(dir, { oodle: fakeOodle() });
}

const forgeOf = (index: ForgeIndex, broken: boolean) =>
  ({ index, reader: new ForgeReader(index, fakeOodle({ broken })) }) as unknown as Forge;

describe('self check (unit 124)', () => {
  it('picks one forge per family, in order', () => {
    const names = [
      'datapc64_pvp09_bank.forge',
      'datapc64_merged_soundmedia_en.forge',
      'datapc64.forge',
      'datapc64_ondemand.forge',
      'datapc64_merged_soundbank.forge',
      'datapc64_pvp04_clubhouse.forge',
    ].map((name) => ({ name }));
    expect(mainForges({ forges: names } as never)).toEqual([
      'datapc64.forge',
      'datapc64_ondemand.forge',
      'datapc64_merged_soundbank.forge',
      'datapc64_merged_soundmedia_en.forge',
      'datapc64_pvp09_bank.forge',
    ]);
    // with the index data: only forges the index holds an asset of (no media forge here)
    const held = names.map((n, i) => (n.name.includes('soundmedia') ? -1 : i)).filter((i) => i >= 0);
    expect(mainForges({ forges: names, d: { assetForge: held } } as never)).not.toContain(
      'datapc64_merged_soundmedia_en.forge',
    );
  });

  it('decompresses the first block of a forge, and names the Oodle error when it fails', () => {
    const index = game({ 'datapc64.forge': [[0x10n, 0x11n], [0x12n]], 'other.forge': [[0x20n]] });
    const ok = checkForgeBlock(forgeOf(index, false), 'datapc64.forge');
    expect(ok.state).toBe('pass');
    expect(ok.detail).toMatch(/^asset 0: \d+ sub-files, 0\.0 KB$/);
    const bad = checkForgeBlock(forgeOf(index, true), 'datapc64.forge');
    expect(bad.state).toBe('fail');
    expect(bad.detail).toMatch(/^asset 0: Oodle: chunk 0 decompressed 0 of \d+$/);
    expect(checkForgeBlock(forgeOf(index, false), 'missing.forge')).toEqual({
      state: 'fail',
      detail: 'missing.forge is not in the forge index',
    });
  });

  it('a World: the first indexed candidate, its kind checked, a read error reported', () => {
    const world = { kind: 0xb4f9751b, payload: new Uint8Array(2048), location: { forgeName: 'x.forge' } };
    const fake = (read: () => Resource | undefined) => ({ has: (u: unknown) => u === '2', read }) as never;
    const candidates = [
      { label: 'A', worldId: '1' },
      { label: 'B', worldId: '2' },
    ];
    expect(
      checkWorld(
        fake(() => world as never),
        candidates,
      ),
    ).toEqual({
      state: 'pass',
      detail: 'B World 2: 2.0 KB in x.forge',
    });
    expect(
      checkWorld(
        fake(() => ({ ...world, kind: 5 }) as never),
        candidates,
      ).detail,
    ).toBe('B: kind 0x5, not a World');
    expect(
      checkWorld(
        fake(() => {
          throw new Error('Oodle: chunk 3 decompressed 0 of 9\n at');
        }),
        candidates,
      ),
    ).toEqual({ state: 'fail', detail: 'B: Oodle: chunk 3 decompressed 0 of 9' });
    expect(checkWorld({ has: () => false, read: () => undefined } as never, candidates).state).toBe('fail');
  });

  it('a sound bank without a bank header fails with its size', () => {
    const r = { payload: new Uint8Array(64), location: { forgeName: 's.forge' } };
    expect(checkSoundBank({ read: () => r as never }, { uid: '9', name: 'Weapons' })).toEqual({
      state: 'fail',
      detail: 'Weapons: no BKHD in 0.1 KB',
    });
    expect(checkSoundBank({ read: () => undefined }, { uid: '9' }).detail).toBe(
      'bank 9: not found in the index',
    );
  });
});
