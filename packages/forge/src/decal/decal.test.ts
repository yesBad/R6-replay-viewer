import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decalDefUid } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import type { MaterialDef, TextureData } from '../contracts';
import { decalDefUidOf, KIND_DECAL_DEF, parseDecalDef } from './def';
import {
  buildDecalLibrary,
  collectDecalDefs,
  DECAL_LIBRARY_VERSION,
  type DecalBuildSource,
  type DecalSubFile,
  decalMaterialTextures,
  readDecalLibrary,
  writeDecalLibraryDir,
} from './library';

const hex = (s: string) =>
  Uint8Array.from(s.replace(/\s+/g, '').match(/../g) ?? [], (b) => Number.parseInt(b, 16));
const pad70 = (head: string) => {
  const out = new Uint8Array(70);
  out.set(hex(head));
  return out;
};

// Real payload prefixes (Y11S3): a bullet-impact definition, the blood definition and the timed decal.
const IMPACT = pad70('b2b5f665 d3647f4d 02000000 00000000 8fc2753d 00000000 cdcccc3d 02000000 02000000');
const BLOOD = (() => {
  const p = pad70('b2b5f665 4deb1cf5 03000000 00000000 0000803f 9a99193e 0000803f 02000000 02000000');
  p[49] = 1;
  return p;
})();
const TIMED = (() => {
  const p = pad70(
    'b2b5f665 a5ea9f72 5d000000 04000000 9a99993e 00000000 0000803f 01000000 01000000 01 0000803e 0000a03f 0000003f',
  );
  p[69] = 1;
  return p;
})();

describe('parseDecalDef', () => {
  it('reads material, size, depth, atlas and flags', () => {
    const d = parseDecalDef(0x024d7f5f52n, IMPACT);
    expect(d).toMatchObject({ material: 0x024d7f64d3n, flags: 0, cols: 2, rows: 2, tinted: false });
    expect(d?.size).toBeCloseTo(0.06, 5);
    expect(d?.depth).toBeCloseTo(0.1, 5);
    expect(d?.fade).toBeUndefined();
  });

  it('flags the tinted blood family', () => {
    const d = parseDecalDef(0x03f51ceb4cn, BLOOD);
    expect(d).toMatchObject({ material: 0x03f51ceb4dn, size: 1, tinted: true });
    expect(d?.jitter).toBeCloseTo(0.15, 5);
  });

  it('reads the timed block', () => {
    const d = parseDecalDef(0x5d1f866913n, TIMED);
    expect(d).toMatchObject({ material: 0x5d729feaa5n, flags: 4, cols: 1, rows: 1, tinted: false });
    expect(d?.fade).toEqual({ in: 0.25, hold: 1.25, out: 0.5 });
  });

  it('rejects other kinds, short payloads and sanitises garbage', () => {
    expect(parseDecalDef(1n, new Uint8Array(70))).toBeUndefined();
    expect(parseDecalDef(1n, IMPACT.subarray(0, 40))).toBeUndefined();
    const bad = IMPACT.slice();
    new DataView(bad.buffer).setFloat32(16, Number.NaN, true);
    new DataView(bad.buffer).setUint32(28, 9999, true);
    expect(parseDecalDef(1n, bad)).toMatchObject({ size: 0, rows: 1, cols: 2 });
  });

  it('builds the definition uid from a replay entry (k high, type low)', () => {
    expect(decalDefUidOf(2, 0x4d7f5f52)).toBe(0x024d7f5f52n);
    expect(decalDefUidOf(88, 0x63841728)).toBe(0x5863841728n);
    expect(decalDefUid(2, '4D7F5F52')).toBe(0x024d7f5f52n.toString());
    expect(decalDefUid(3, 'F51CEB4C')).toBe(0x03f51ceb4cn.toString());
    expect(decalDefUid(-1, '00')).toBeUndefined();
    expect(decalDefUid(2, 'xyz')).toBeUndefined();
  });
});

// ── synthetic source ──

function rgbaTexture(uid: bigint, w: number): TextureData {
  const mips = [];
  let off = 0;
  for (let s = w; s >= 1; s >>= 1) {
    mips.push({ byteOffset: off, byteLength: s * s * 4, width: s, height: s });
    off += s * s * 4;
  }
  return { uid, tier: 0, format: 'rgba8', width: w, height: w, srgb: true, data: new Uint8Array(off), mips };
}

function source(): DecalBuildSource & { reads: bigint[] } {
  const defs = new Map<bigint, Uint8Array>([
    [0x024d7f5f52n, IMPACT],
    [0x03f51ceb4cn, BLOOD],
    [0x5d1f866913n, TIMED],
  ]);
  // a second impact definition sharing the asset of the first (found by expansion only)
  const other = IMPACT.slice();
  new DataView(other.buffer).setBigUint64(4, 0x024d7f64e3n, true);
  defs.set(0x024d7f5f53n, other);
  const sub = (uid: bigint): DecalSubFile | undefined => {
    const p = defs.get(uid);
    return p ? { uid, kind: KIND_DECAL_DEF, payload: p } : undefined;
  };
  const materials = new Map<bigint, MaterialDef>([
    [
      0x024d7f64d3n,
      {
        uid: 0x024d7f64d3n,
        albedo: 10n,
        normal: 11n,
        color: [1, 1, 1, 1],
        alphaMode: 'blend',
        hint: 'decal',
      },
    ],
    // shares textures with the first material (dedupe)
    [
      0x024d7f64e3n,
      { uid: 0x024d7f64e3n, albedo: 10n, color: [1, 1, 1, 1], alphaMode: 'mask', alphaCutoff: 0.5 },
    ],
    [
      0x03f51ceb4dn,
      { uid: 0x03f51ceb4dn, albedo: 20n, normal: 99n, color: [1, 1, 1, 1], alphaMode: 'blend' },
    ],
    [0x5d729feaa5n, { uid: 0x5d729feaa5n, detail: 30n, color: [0.34, 0.85, 1, 1], alphaMode: 'blend' }],
  ]);
  const reads: bigint[] = [];
  return {
    reads,
    read: sub,
    siblings: (uid) =>
      uid === 0x024d7f5f52n
        ? [
            sub(0x024d7f5f52n),
            sub(0x024d7f5f53n),
            { uid: 5n, kind: 0x1234, payload: new Uint8Array(4) },
          ].filter((x): x is DecalSubFile => !!x)
        : [],
    material: async (uid) => materials.get(uid),
    texture: async (uid) => {
      reads.push(uid);
      return uid === 99n ? undefined : rgbaTexture(uid, uid === 20n ? 1024 : 64);
    },
  };
}

describe('collectDecalDefs', () => {
  it('expands seeds to every definition of their assets, sorted, without duplicates', () => {
    const src = source();
    const all = collectDecalDefs(src, [0x5d1f866913n, 0x024d7f5f52n, 0x024d7f5f52n, 0x777n]);
    expect(all.map((d) => d.uid)).toEqual([0x024d7f5f52n, 0x024d7f5f53n, 0x5d1f866913n]);
    expect(collectDecalDefs(src, [0x024d7f5f52n], false).map((d) => d.uid)).toEqual([0x024d7f5f52n]);
  });
});

describe('decalMaterialTextures', () => {
  it('uses the role-3 texture as mask only without albedo', () => {
    expect(
      decalMaterialTextures({
        uid: 1n,
        albedo: 1n,
        detail: 3n,
        normal: 2n,
        color: [1, 1, 1, 1],
        alphaMode: 'blend',
      }),
    ).toEqual([
      ['albedo', 1n],
      ['normal', 2n],
    ]);
    expect(decalMaterialTextures({ uid: 1n, detail: 3n, color: [1, 1, 1, 1], alphaMode: 'blend' })).toEqual([
      ['mask', 3n],
    ]);
  });
});

describe('buildDecalLibrary', () => {
  it('resolves definitions → materials → textures (deduped, tier-capped)', async () => {
    const src = source();
    const written: string[] = [];
    const lib = await buildDecalLibrary(
      src,
      { write: (uri) => void written.push(uri) },
      { textureTier: 1, seeds: [0x024d7f5f52n, 0x03f51ceb4cn, 0x5d1f866913n], fingerprint: 'fp' },
    );
    expect(lib).toMatchObject({
      format: 'r6-decals',
      version: DECAL_LIBRARY_VERSION,
      textureTier: 1,
      fingerprint: 'fp',
    });
    expect(lib.defs.map((d) => d.uid)).toEqual(
      [0x024d7f5f52n, 0x024d7f5f53n, 0x03f51ceb4cn, 0x5d1f866913n].map(String),
    );
    expect(lib.stats).toMatchObject({
      defs: 4,
      textured: 4,
      materials: 4,
      textures: 4,
      unresolvedTextures: 1,
    });
    // texture 10 is shared by two materials: read once
    expect(src.reads.filter((u) => u === 10n)).toHaveLength(1);
    expect(written).toEqual(['textures/0.bin', 'textures/1.bin', 'textures/2.bin', 'textures/3.bin']);
    const blood = lib.defs[2];
    expect(blood).toMatchObject({ tinted: true, atlas: [2, 2], size: 1 });
    const bloodMat = lib.materials[blood.material as number];
    expect(bloodMat.normal).toBeUndefined(); // texture 99 failed
    expect(lib.textures[bloodMat.albedo as number].width).toBe(512); // tier 1 cap
    const timed = lib.defs[3];
    expect(timed.fade).toEqual({ in: 0.25, hold: 1.25, out: 0.5 });
    const tm = lib.materials[timed.material as number];
    expect(tm.mask).toBeDefined();
    expect(tm.albedo).toBeUndefined();
    expect(lib.textures[tm.mask as number].role).toBe('mask');
    expect(lib.materials[lib.defs[1].material as number]).toMatchObject({
      alphaMode: 'mask',
      alphaCutoff: 0.5,
    });
  });

  it('honours the abort signal', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      buildDecalLibrary(source(), { write: () => {} }, { textureTier: 2, signal: ac.signal }),
    ).rejects.toThrow();
  });
});

describe('writeDecalLibraryDir', () => {
  it('publishes textures and library.json, replacing an older library', async () => {
    const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-decal-'));
    try {
      fs.mkdirSync(path.join(cache, 'decals'), { recursive: true });
      fs.writeFileSync(path.join(cache, 'decals', 'stale.txt'), 'x');
      const lib = await writeDecalLibraryDir(source(), cache, { textureTier: 2, seeds: [0x024d7f5f52n] });
      expect(fs.existsSync(path.join(cache, 'decals', 'stale.txt'))).toBe(false);
      expect(fs.statSync(path.join(cache, 'decals', 'textures', '0.bin')).size).toBe(
        lib.textures[0].mips.reduce((s, m) => s + m.byteLength, 0),
      );
      expect(readDecalLibrary(cache)?.defs.length).toBe(2);
      expect(fs.readdirSync(cache).filter((n) => n.startsWith('decals.'))).toEqual([]);
    } finally {
      fs.rmSync(cache, { recursive: true, force: true });
    }
  });
});
