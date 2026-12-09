import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildIndex } from '../core/forgeIndex';
import { fakeOodle, writeSyntheticForge } from '../core/testForge';
import { KIND } from './kinds';
import { ensureWorldIndexed, parseWorldMissing, WorldNotFoundError, worldPackageForges } from './missing';
import { readWorld } from './placements';
import type { WorldResource, WorldSource } from './source';

const CLUBHOUSE = '407193663917';

describe('WorldNotFoundError (unit 108)', () => {
  it('keeps the first line in plain words and the technical detail on the second', () => {
    const e = new WorldNotFoundError(CLUBHOUSE, 'wrong-kind', {
      kind: 0xb4f9751c,
      forge: 'datapc64_x.forge',
    });
    const [first, second] = e.message.split('\n');
    expect(first).toBe('map world 407193663917 is stored in a format this version of the app cannot read');
    expect(second).toBe('(wrong-kind: type 0xB4F9751C, in datapc64_x.forge)');
    expect(new WorldNotFoundError('1', 'not-indexed').message).toBe('map world 1 is not in these game files');
  });

  it('parses every reason back from text, also behind an RPC prefix and with a stack after it', () => {
    for (const reason of ['not-indexed', 'wrong-kind', 'unreadable'] as const) {
      const e = new WorldNotFoundError(CLUBHOUSE, reason, { cause: 'EBUSY' });
      expect(parseWorldMissing(e.message)).toEqual({ worldId: CLUBHOUSE, reason });
      expect(parseWorldMissing(`Map build failed: ${e.message}\n    at collectEntities`)).toEqual({
        worldId: CLUBHOUSE,
        reason,
      });
    }
    expect(parseWorldMissing('world 407193663917 not found (kind 0xB4F9751B)')).toBeUndefined();
    expect(parseWorldMissing(undefined)).toBeUndefined();
    expect(parseWorldMissing('the map world 1 is not in these game files, apparently')).toBeUndefined();
  });
});

function source(o: { has?: boolean; read?: () => WorldResource | undefined }): WorldSource {
  return {
    has: () => o.has ?? true,
    read: () => o.read?.(),
    kindOf: () => undefined,
    forgeOf: () => 'datapc64_pvp04_clubhouse_mod.forge',
  };
}

describe('readWorld (unit 108)', () => {
  const uid = BigInt(CLUBHOUSE);
  const reasonOf = (src: WorldSource) => {
    try {
      readWorld(src, uid);
    } catch (e) {
      return e instanceof WorldNotFoundError ? [e.reason, e.message.split('\n')[1]] : ['other'];
    }
    return ['read'];
  };

  it('says why the World cannot be read', () => {
    expect(reasonOf(source({ has: false }))).toEqual(['not-indexed', undefined]);
    expect(
      reasonOf(
        source({
          read: () => {
            throw new Error('EBUSY: resource busy\n    at readSync');
          },
        }),
      ),
    ).toEqual(['unreadable', '(unreadable: in datapc64_pvp04_clubhouse_mod.forge, EBUSY: resource busy)']);
    expect(reasonOf(source({ read: () => undefined }))).toEqual([
      'unreadable',
      '(unreadable: in datapc64_pvp04_clubhouse_mod.forge)',
    ]);
    const layer: WorldResource = { kind: KIND.LAYER, payload: new Uint8Array(8), forge: 'datapc64_b.forge' };
    expect(reasonOf(source({ read: () => layer }))).toEqual([
      'wrong-kind',
      `(wrong-kind: type 0x${KIND.LAYER.toString(16).toUpperCase()}, in datapc64_b.forge)`,
    ]);
    const world: WorldResource = { kind: KIND.WORLD, payload: new Uint8Array(8), forge: 'datapc64_b.forge' };
    expect(readWorld(source({ read: () => world }), uid)).toBe(world);
  });
});

describe('worldPackageForges (unit 108)', () => {
  it('finds the map package by the trailer world id, else by its file name', () => {
    const forges = [
      { name: 'datapc64.forge' },
      { name: 'datapc64_pvp04_clubhouse_mod.forge' },
      { name: 'datapc64_pvp04_clubhouse_mod_mesh.forge' },
      { name: 'datapc64_other.forge', packageWorldId: CLUBHOUSE },
    ];
    expect(worldPackageForges(forges, CLUBHOUSE)).toEqual([
      'datapc64_pvp04_clubhouse_mod.forge',
      'datapc64_other.forge',
    ]);
    // the old Clubhouse id: the package forge's trailer names the new world, so it is not the old map's
    const named = [{ name: 'datapc64_pvp04_clubhouse_mod.forge', packageWorldId: CLUBHOUSE }];
    expect(worldPackageForges(named, '837214085')).toEqual([]);
    expect(worldPackageForges(forges, '999')).toEqual([]);
  });
});

describe('ensureWorldIndexed (unit 108)', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  function install(withPackage = true): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-108-world-'));
    roots.push(dir);
    writeSyntheticForge(dir, 'datapc64.forge', [{ uids: [1n] }, { uids: [2n], compressed: true }]);
    if (withPackage)
      writeSyntheticForge(dir, 'datapc64_pvp04_clubhouse_mod.forge', [
        { uids: [BigInt(CLUBHOUSE), 11n], compressed: true },
        { uids: [12n] },
      ]);
    return dir;
  }

  function opener(dir: string, oodle = fakeOodle()) {
    const calls: string[][] = [];
    let index = buildIndex(dir, { oodle: fakeOodle({ broken: true }) });
    return {
      calls,
      get forge() {
        return { index };
      },
      reopen: async (rewalk: string[]) => {
        calls.push(rewalk);
        index = buildIndex(dir, { oodle, previous: index, rewalk });
        return { index };
      },
    };
  }

  it('returns the open forge when the World is indexed', async () => {
    const dir = install();
    const forge = { index: buildIndex(dir, { oodle: fakeOodle() }) };
    const reopen = async () => {
      throw new Error('not expected');
    };
    expect(await ensureWorldIndexed(forge, CLUBHOUSE, reopen)).toBe(forge);
  });

  it('does nothing when the build has no package for the map', async () => {
    const dir = install(false);
    const o = opener(dir);
    const forge = o.forge;
    expect(await ensureWorldIndexed(forge, CLUBHOUSE, o.reopen)).toBe(forge);
    expect(o.calls).toEqual([]);
  });

  it('walks the package again; when that finds resources the index lacked, it walks every forge', async () => {
    const dir = install();
    const o = opener(dir);
    expect(o.forge.index.has(BigInt(CLUBHOUSE))).toBe(false);
    expect(o.forge.index.has(2n)).toBe(false);
    const logs: string[] = [];
    const next = await ensureWorldIndexed(o.forge, CLUBHOUSE, o.reopen, (m) => logs.push(m));
    expect(o.calls).toEqual([
      ['datapc64_pvp04_clubhouse_mod.forge'],
      ['datapc64.forge', 'datapc64_pvp04_clubhouse_mod.forge'],
    ]);
    expect(next.index.has(BigInt(CLUBHOUSE))).toBe(true);
    expect(next.index.has(2n)).toBe(true); // healed in the other forge too
    expect(logs).toEqual([
      'map world 407193663917 is not in the forge index: walking datapc64_pvp04_clubhouse_mod.forge again',
      'the forge index had left out 2 resources of datapc64_pvp04_clubhouse_mod.forge: walking every forge again',
    ]);
  });

  it('stops after the package walk when it finds nothing new (the World is not in the package)', async () => {
    const dir = install();
    const o = opener(dir, fakeOodle({ broken: true }));
    const next = await ensureWorldIndexed(o.forge, CLUBHOUSE, o.reopen);
    expect(o.calls).toEqual([['datapc64_pvp04_clubhouse_mod.forge']]);
    expect(next.index.has(BigInt(CLUBHOUSE))).toBe(false);
  });
});
