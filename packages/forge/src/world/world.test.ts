import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MapPlacements } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import {
  addUpFacingArea,
  BoxGrid,
  boxInstanceMatrix,
  cleanCloud,
  floorHistogramFromBoxes,
  footprintAlignment,
  histogramPeaks,
  loadCloud,
  placementBoxes,
  solidInstances,
  supportScore,
} from './check';
import {
  buildPlacements,
  catalogueMapForges,
  MAP_PLACEMENTS_VERSION,
  mapCodeName,
  memoryWorldSource,
  readExact,
  readMapPlacements,
  visiblePlacements,
} from './index';
import { COMPONENT, KIND } from './kinds';
import {
  inlineWrappers,
  isPlacementMatrix,
  parseMaterialSwaps,
  parseScatterLists,
  scanUids,
  transformBox,
} from './scan';

/** Little-endian byte builder. */
class Bytes {
  private a: number[] = [];
  get length(): number {
    return this.a.length;
  }
  u8(...v: number[]): this {
    this.a.push(...v);
    return this;
  }
  u16(v: number): this {
    return this.u8(v & 0xff, (v >>> 8) & 0xff);
  }
  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return this.u8(...b);
  }
  u64(v: bigint): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    return this.u8(...b);
  }
  f32(...v: number[]): this {
    for (const x of v) {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setFloat32(0, x, true);
      this.u8(...b);
    }
    return this;
  }
  zeros(n: number): this {
    for (let i = 0; i < n; i++) this.a.push(0);
    return this;
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.a);
  }
}

/** Column-major matrix: rotation about Z by `deg`, translation t. */
function mat(deg: number, t: [number, number, number]): number[] {
  const c = Math.cos((deg * Math.PI) / 180);
  const s = Math.sin((deg * Math.PI) / 180);
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
}

function entity(kind: number, m: number[], body: (b: Bytes) => void): Uint8Array {
  const b = new Bytes().u32(kind).f32(...m);
  b.u8(3, 1).u64(0x5ecea239b0n); // owner (layer-like, not in the source)
  b.u32(0).u32(0xfbf80000).u32(0).u32(0xf385e96c).zeros(9);
  body(b);
  b.zeros(12);
  return b.bytes();
}

/** Visual pointer: `u64 subId, u32 class 0xC5EA802B, 01 00, u64 target`. */
function pointer(b: Bytes, target: bigint, cls = 0xc5ea802b): void {
  b.u64(0x5ecea33170n).u32(cls).u8(1, 0).u64(target).zeros(12);
}

function wrapperBody(
  b: Bytes,
  mesh: bigint,
  mats: bigint[],
  box?: [number, number, number, number, number, number],
) {
  b.u32(KIND.WRAPPER).u32(4).zeros(13).u64(mesh).u32(mats.length);
  for (const m of mats) b.u64(m);
  b.u32(2).u32(2).u32(0).u32(0xfbf80000).u32(0);
  if (box) b.u32(COMPONENT.AABB).f32(...box, 0, 1);
}

function wrapper(
  mesh: bigint,
  mats: bigint[],
  box?: [number, number, number, number, number, number],
): Uint8Array {
  const b = new Bytes();
  wrapperBody(b, mesh, mats, box);
  return b.bytes();
}

const U = {
  world: 0x5ecea239adn,
  layer1: 0x5eed78c08bn,
  layer2: 0x5eed78c135n,
  missingLayer: 0x5eed78c082n,
  e1: 0x5ecea239b2n,
  e2: 0x8002805eed78c081n, // flagged prefab-instance uid
  g1: 0x5ecea3077cn,
  e4: 0x5ecea308a2n,
  e3: 0x5ecea23a10n,
  ebad: 0x5ecea23a11n,
  e5: 0x5ecea23a12n,
  e6: 0x5ecea23a13n,
  wr1: 0x5edc4a9d53n,
  wr2: 0x16c4615en, // small uid (< 2^32)
  wr3: 0x5f0d128c74n,
  wr4: 0x5edc4a9d60n,
  wrMissing: 0x5edc4a9d61n,
  vl: 0x108c3379fn,
  bg: 0x108c33798n,
  m1: 0x5edc4a9d59n,
  m2: 0x5398521c0n,
  m3: 0x71676191bn,
  m4: 0x716761920n,
  m5: 0x5f0d128c77n,
  m6: 0x5edc4a9d66n,
  mat1: 0x5de0bf6dacn,
  mat2: 0x5e122b9010n,
  mat3: 0x1a8163d02n,
};

const E1_M = mat(90, [10, 20, 1]);

function syntheticWorld() {
  const r: [bigint, { kind: number; payload: Uint8Array; forge?: string }][] = [];
  const add = (uid: bigint, kind: number, payload: Uint8Array, forge = 'datapc64_pvp99_test_mod.forge') =>
    r.push([uid, { kind, payload, forge }]);
  const kindHeader = (kind: number) => new Bytes().u32(kind);

  // World: layer records (0x25CEE2BE + u64) incl. a missing one, plus noise
  const w = kindHeader(KIND.WORLD).u64(U.world).zeros(9);
  for (const l of [U.missingLayer, U.layer1])
    w.u32(0xdcf21d87)
      .u64(U.world + 3n)
      .u32(0x25cee2be)
      .u64(l)
      .zeros(12);
  w.f32(1, 2, 3).u32(7).zeros(8);
  add(U.world, KIND.WORLD, w.bytes());
  const layer = (uids: bigint[]) => {
    const b = kindHeader(KIND.LAYER).u32(uids.length);
    for (const u of uids) b.u64(u);
    return b.bytes();
  };
  add(U.layer1, KIND.LAYER, layer([U.e1, U.e2, U.g1, 0x5ecea2ffffn /* absent */, U.layer2, U.e1]));
  add(U.layer2, KIND.LAYER, layer([U.e3, U.ebad, U.e5, U.e6]));

  add(
    U.e1,
    KIND.ENTITY,
    entity(KIND.ENTITY, E1_M, (b) => pointer(b, U.wr1)),
  );
  // breakable entity: intact visual via visual list (small uids) + breakable group with 2 pieces
  add(
    U.e2,
    KIND.ENTITY,
    entity(KIND.ENTITY, mat(0, [5, 5, 0]), (b) => {
      pointer(b, U.vl);
      pointer(b, U.bg, 0x8941b0c0);
    }),
  );
  add(
    U.vl,
    KIND.VISUAL_LIST,
    new Bytes().u32(KIND.VISUAL_LIST).u32(0).u32(1).u64(U.wr2).bytes(),
    'datapc64_pvp19_tower.forge',
  );
  const bg = new Bytes().u32(KIND.BREAKABLE).u32(2).zeros(40).f32(0.1, 0.2, 0.3).zeros(20);
  bg.u64(0x3bddd7ea57n);
  wrapperBody(bg, U.m3, [U.mat3], [-0.5, -0.5, 0, 0, 0.5, 1]);
  bg.zeros(60).f32(0.4, 0.5).zeros(10).u64(0x3bddd7ea59n);
  wrapperBody(bg, U.m4, [U.mat3], [0, -0.5, 0, 0.5, 0.5, 1]);
  bg.zeros(30);
  add(U.bg, KIND.BREAKABLE, bg.bytes(), 'datapc64_pvp19_tower.forge');
  add(
    U.wr2,
    KIND.WRAPPER,
    wrapper(U.m2, [U.mat3], [-0.5, -0.5, 0, 0.5, 0.5, 1]),
    'datapc64_pvp19_tower.forge',
  );

  // group entity with one child (scatter list owner)
  const g = new Bytes().u32(KIND.GROUP_ENTITY).f32(...mat(0, [0, 0, 0]));
  g.u8(3, 1)
    .u64(0x5ecea239b0n)
    .zeros(20)
    .u32(0xd547fe5d)
    .u8(1, 0)
    .u64(0x5ecea30891n)
    .u32(1)
    .u64(U.e4)
    .zeros(16);
  add(U.g1, KIND.GROUP_ENTITY, g.bytes());
  add(
    U.e4,
    KIND.ENTITY,
    entity(KIND.ENTITY, mat(0, [-3, -3, 0]), (b) => {
      // scatter list with two 144-byte items
      b.u32(COMPONENT.SCATTER)
        .u64(U.wr3)
        .u8(0)
        .u32(2 * 144);
      for (const t of [
        [1, 2, 0.5],
        [3, 4, 0.5],
      ] as [number, number, number][])
        b.f32(...mat(30, t))
          .f32(...mat(0, [0, 0, 0]))
          .u32(0xffbab9c4)
          .u32(0)
          .f32(16)
          .u32(0xffff);
      // a list with an unknown 36-byte layout → skipped
      b.u32(COMPONENT.SCATTER).u64(U.wr3).u8(0).u32(72).zeros(72);
    }),
  );
  add(U.wr3, KIND.WRAPPER, wrapper(U.m5, [U.mat1], [-1, -1, -0.1, 1, 1, 0.2]));

  add(
    U.e3,
    KIND.ENTITY,
    entity(KIND.ENTITY, mat(0, [1000, 0, 0]), (b) => pointer(b, U.wr1)),
  );
  const bad = mat(0, [0, 0, 0]);
  bad[15] = 0;
  add(
    U.ebad,
    KIND.ENTITY,
    entity(KIND.ENTITY, bad, (b) => pointer(b, U.wr1)),
  );
  add(
    U.e5,
    KIND.ENTITY,
    entity(KIND.ENTITY, mat(0, [2, 2, 0]), (b) => pointer(b, U.wrMissing)),
  );
  add(
    U.e6,
    KIND.ENTITY,
    entity(KIND.ENTITY, mat(0, [8, 8, 0]), (b) => {
      // material swap list: mat1 → mat3 (applied), mat2 → a mesh uid (ignored: not a material)
      b.u32(2);
      for (const [i, from, to] of [
        [1, U.mat1, U.mat3],
        [2, U.mat2, U.m1],
      ] as [number, bigint, bigint][])
        b.u16(i).u16(0xfbf8).u32(0).u32(COMPONENT.MATERIAL_SWAP).u64(from).u64(to);
      b.u32(0);
      pointer(b, U.wr4);
    }),
  );

  add(U.wr1, KIND.WRAPPER, wrapper(U.m1, [U.mat1, U.mat2], [0, 0, 0, 12, 5, 0.25]));
  add(U.wr4, KIND.WRAPPER, wrapper(U.m6, [U.mat1], [-0.15, -0.15, 0, 0.15, 0.15, 0.3]));
  add(U.wrMissing, KIND.WRAPPER, wrapper(0x5edc4a9d99n /* absent mesh */, [U.mat1]));
  for (const m of [U.m1, U.m2, U.m3, U.m4, U.m5, U.m6])
    add(m, KIND.MESH, new Bytes().u32(KIND.MESH).zeros(8).bytes(), 'datapc64_merged_bnk_mesh.forge');
  for (const m of [U.mat1, U.mat2]) add(m, KIND.MATERIAL, new Bytes().u32(KIND.MATERIAL).zeros(8).bytes());
  // a prefab material from another map's forge (only reachable as a material uid)
  add(
    U.mat3,
    KIND.MATERIAL,
    new Bytes().u32(KIND.MATERIAL).zeros(8).bytes(),
    'datapc64_pvp16_house_mod.forge',
  );
  return memoryWorldSource(r);
}

describe('world scan helpers', () => {
  it('finds plain, flagged and small uids; rejects other high bytes', () => {
    const src = memoryWorldSource(
      [0x5ecea239adn, 0x8002805eed78c081n, 0x16c4615en, 0x0100005ecea239adn].map((u) => [
        u,
        { kind: 1, payload: new Uint8Array(0) },
      ]),
    );
    const b = new Bytes()
      .u8(7)
      .u64(0x5ecea239adn)
      .u64(0x8002805eed78c081n)
      .u64(0x16c4615en)
      .u64(0x0100005ecea239adn);
    const refs = scanUids(src, b.bytes());
    expect(refs.map((r) => r.uid)).toEqual([0x5ecea239adn, 0x8002805eed78c081n, 0x16c4615en]);
    expect(refs[0].at).toBe(1);
    expect(scanUids(src, b.bytes(), { small: false }).map((r) => r.uid)).not.toContain(0x16c4615en);
  });

  it('validates placement matrices and transforms boxes', () => {
    expect(isPlacementMatrix(E1_M)).toBe(true);
    const bad = [...E1_M];
    bad[3] = 0.5;
    expect(isPlacementMatrix(bad)).toBe(false);
    const wb = transformBox(E1_M, { min: [0, 0, 0], max: [2, 1, 1] });
    expect(wb.min[0]).toBeCloseTo(9);
    expect(wb.max[0]).toBeCloseTo(10);
    expect(wb.min[1]).toBeCloseTo(20);
    expect(wb.max[1]).toBeCloseTo(22);
    expect(wb.min[2]).toBeCloseTo(1);
  });
});

describe('buildPlacements (synthetic world)', () => {
  const src = syntheticWorld();
  const p = buildPlacements(src, U.world.toString(), { packageName: 'PVP99_Test_MOD', fragments: true });

  it('walks World → layers (nested, flagged uids) → entities and group children', () => {
    expect(p.worldUid).toBe(U.world);
    expect(p.packageName).toBe('PVP99_Test_MOD');
    expect(p.detail?.layers).toBe(2);
    expect(p.stats.entities).toBe(8); // e1 e2 g1 e3 ebad e5 e6 + child e4
    expect(p.detail?.groupEntities).toBe(1);
    expect(p.detail?.badMatrix).toBe(1);
    expect(p.stats.unresolved).toBe(1); // wrapper with an absent mesh
    expect(p.instances).toHaveLength(8);
    expect(p.stats.placed).toBe(8);
    expect(p.forges[0]).toBe('datapc64_pvp99_test_mod.forge');
    expect(p.forges).toContain('datapc64_pvp19_tower.forge');
    expect(p.forges).toContain('datapc64_merged_bnk_mesh.forge');
    expect(p.forges).toContain('datapc64_pvp16_house_mod.forge'); // material-only forge
    expect(new Set(p.forges).size).toBe(p.forges.length);
    expect(MAP_PLACEMENTS_VERSION).toBeGreaterThanOrEqual(2);
  });

  it('gives every instance its own matrix, material and bounds objects', () => {
    const [a, b] = p.instances.filter((x) => x.wrapperUid === U.wr1);
    expect(a.materialUids).toEqual(b.materialUids);
    expect(a.materialUids).not.toBe(b.materialUids);
    expect(a.localBounds).not.toBe(b.localBounds);
    const e2 = p.instances.filter((x) => x.entityUid === U.e2);
    expect(e2[0].matrix).not.toBe(e2[1].matrix);
    e2[0].matrix[12] = 99;
    expect(e2[1].matrix[12]).toBe(5);
  });

  it('places wrapper visuals with the entity matrix, materials and bounds', () => {
    const i = p.instances.find((x) => x.entityUid === U.e1);
    expect(i?.meshUid).toBe(U.m1);
    expect(i?.wrapperUid).toBe(U.wr1);
    expect(i?.materialUids).toEqual([U.mat1, U.mat2]);
    expect([...(i?.matrix ?? [])].map((v) => +v.toFixed(5))).toEqual(E1_M.map((v) => +v.toFixed(5)));
    expect(i?.kind).toBe('static');
    expect(i?.localBounds?.max).toEqual([12, 5, 0.25]);
    expect(i?.worldBounds?.min[0]).toBeCloseTo(5);
    expect(i?.worldBounds?.max[1]).toBeCloseTo(32);
    expect(i?.mirrored).toBeUndefined();
    expect(i?.wrapperMaterialUids).toBeUndefined();
  });

  it('applies entity material swaps (0x73F86CAC) per instance', () => {
    const i = p.instances.find((x) => x.entityUid === U.e6);
    expect(i?.meshUid).toBe(U.m6);
    expect(i?.materialUids).toEqual([U.mat3]);
    expect(i?.wrapperMaterialUids).toEqual([U.mat1]);
    // the shared wrapper is untouched for other entities
    expect(p.instances.find((x) => x.entityUid === U.e4)?.materialUids).toEqual([U.mat1]);
    expect(p.detail?.materialSwapped).toBe(1);
    const swaps = parseMaterialSwaps(src, src.read(U.e6)?.payload as Uint8Array, 68);
    expect([...swaps]).toEqual([[U.mat1, U.mat3]]);
  });

  it('breakables: intact visual from the visual list, fragments from the group', () => {
    const b = p.instances.filter((x) => x.entityUid === U.e2);
    expect(b).toHaveLength(3);
    expect(b.every((x) => x.kind === 'breakable' && x.breakableGroup === 0)).toBe(true);
    const intact = b.filter((x) => !x.fragment);
    expect(intact.map((x) => x.meshUid)).toEqual([U.m2]);
    expect(b.filter((x) => x.fragment).map((x) => x.meshUid)).toEqual([U.m3, U.m4]);
    expect(b.filter((x) => x.fragment)[1].localBounds?.max).toEqual([0.5, 0.5, 1]);
    expect(p.breakables?.[0].entityUid).toBe(U.e2);
    expect(p.breakables?.[0].groupUids).toEqual([U.bg]);
    expect(p.breakables?.[0].fragments).toHaveLength(2);
    expect(p.stats.breakableGroups).toBe(1);
    expect(p.detail?.piecelessBreakableGroups).toBe(0);
    expect(p.detail?.fragments).toBe(2);
    expect(visiblePlacements(p)).toHaveLength(6);
  });

  it('scatter lists, props and backdrop', () => {
    const sc = p.instances.filter((x) => x.scatter);
    expect(sc).toHaveLength(2);
    expect(sc[1].matrix[12]).toBeCloseTo(3);
    expect(sc[1].matrix[13]).toBeCloseTo(4);
    expect(sc.every((x) => x.kind === 'prop' && x.meshUid === U.m5)).toBe(true);
    expect(p.detail?.skippedScatterLists).toBe(1);
    expect(p.instances.find((x) => x.entityUid === U.e6)?.kind).toBe('prop');
    const far = p.instances.find((x) => x.entityUid === U.e3);
    expect(far?.kind).toBe('backdrop');
    expect(p.bounds.max[0]).toBeLessThan(100);
    expect(p.boundsAll?.max[0]).toBeGreaterThan(1000);
    expect(p.detail?.byKind).toEqual({ static: 1, breakable: 1, prop: 3, backdrop: 1 });
  });

  it('fragments are opt-in; options drop scatter; unknown worlds throw', () => {
    const d = buildPlacements(src, U.world.toString());
    expect(d.instances).toHaveLength(6);
    expect(d.instances.some((x) => x.fragment)).toBe(false);
    expect(d.breakables?.[0].intact).toHaveLength(1);
    expect(d.breakables?.[0].fragments).toHaveLength(0);
    expect(d.stats.breakableGroups).toBe(1);
    const q = buildPlacements(src, U.world.toString(), { scatter: false });
    expect(q.instances).toHaveLength(4);
    expect(q.instances.some((x) => x.fragment || x.scatter)).toBe(false);
    expect(() => buildPlacements(src, '123', {})).toThrow(/map world 123 is not in these game files/);
  });

  it('inline wrappers and scatter parsing are layout-checked', () => {
    const bg = src.read(U.bg)?.payload as Uint8Array;
    expect(inlineWrappers(src, bg).map((w) => w.mesh)).toEqual([U.m3, U.m4]);
    const e4 = src.read(U.e4)?.payload as Uint8Array;
    const sc = parseScatterLists(src, e4, 68);
    expect(sc.lists).toHaveLength(1);
    expect(sc.lists[0].matrices).toHaveLength(2);
    expect(sc.skipped).toBe(1);
  });

  it('a piece without an AABB does not take the next piece bounds', () => {
    const b = new Bytes().u32(KIND.BREAKABLE).zeros(8);
    wrapperBody(b, U.m3, [U.mat3]); // no AABB component
    b.zeros(24);
    wrapperBody(b, U.m4, [U.mat3], [0, 0, 0, 1, 1, 1]);
    const pieces = inlineWrappers(src, b.bytes());
    expect(pieces.map((w) => w.mesh)).toEqual([U.m3, U.m4]);
    expect(pieces[0].localBounds).toBeUndefined();
    expect(pieces[1].localBounds?.max).toEqual([1, 1, 1]);
  });

  it('a 144-multiple list with a non-matrix item is another layout (skipped)', () => {
    const b = new Bytes().u32(KIND.ENTITY).zeros(64);
    b.u32(COMPONENT.SCATTER)
      .u64(U.wr3)
      .u8(0)
      .u32(2 * 144);
    b.f32(...mat(0, [1, 1, 0])).zeros(80);
    b.f32(1, 2, 3, 4).zeros(128); // 8 × 36-byte items would look like this
    const sc = parseScatterLists(src, b.bytes(), 68);
    expect(sc.lists).toHaveLength(0);
    expect(sc.skipped).toBe(1);
  });
});

describe('map forge catalogue', () => {
  it('groups package descriptors by worldid with code names', () => {
    const forge = {
      index: {
        forges: [
          {
            name: 'datapc64_pvp20_italy_mod.forge',
            size: 10,
            packageName: 'PVP20_Italy_MOD',
            packageWorldId: '409325881472',
          },
          { name: 'datapc64.forge', size: 99 },
          {
            name: 'datapc64_pvp04_clubhouse_mod.forge',
            size: 20,
            packageName: 'PVP04_ClubHouse_MOD',
            packageWorldId: '407193663917',
          },
          {
            name: 'datapc64_r6_menuworld_playgo.forge',
            size: 5,
            packageName: 'R6_MenuWorld_playgo',
            packageWorldId: '2603388353',
          },
          // a second forge of one world whose first forge carried no package name
          { name: 'datapc64_pvp30_lair_extra.forge', size: 1, packageWorldId: '500000000001' },
          {
            name: 'datapc64_pvp30_lair_mod.forge',
            size: 2,
            packageName: 'PVP30_Lair_MOD',
            packageWorldId: '500000000001',
          },
        ],
      },
    } as unknown as Forge;
    const c = catalogueMapForges(forge);
    expect(c.map((m) => m.codeName)).toEqual(['clubhouse', 'italy', 'lair', 'menuworld']);
    expect(c[0]).toMatchObject({
      worldId: '407193663917',
      pvp: true,
      bytes: 20,
      forges: ['datapc64_pvp04_clubhouse_mod.forge'],
    });
    expect(c[2]).toMatchObject({ packageName: 'PVP30_Lair_MOD', pvp: true, bytes: 3 });
    expect(c[3].pvp).toBe(false);
    expect(mapCodeName('PVP22_Morocco_V2_MOD')).toBe('morocco');
    expect(mapCodeName('ONB01_Tutorial_MOD_playgo')).toBe('tutorial');
    expect(mapCodeName(undefined)).toBeUndefined();
  });

  it('readExact recovers from a wrong sub-file (u16 sub index overflow)', () => {
    const right = { uid: 5n, kind: 7, payload: Uint8Array.of(1) };
    const wrong = { uid: 6n, kind: 8, payload: Uint8Array.of(2) };
    const forge = {
      read: (uid: bigint) =>
        uid === 5n || uid === 6n
          ? { ...wrong, location: { forgeName: 'big.forge' }, siblings: [wrong, right] }
          : undefined,
    } as unknown as Forge;
    expect(readExact(forge, 5n)).toEqual({ kind: 7, payload: Uint8Array.of(1), forge: 'big.forge' });
    expect(readExact(forge, 6n)?.kind).toBe(8);
    expect(readExact(forge, 9n)).toBeUndefined();
  });
});

describe('placement checks', () => {
  /** An L-shaped two-storey footprint: floor slabs as thin boxes. */
  function lShape(): MapPlacements {
    const slab = (x0: number, y0: number, x1: number, y1: number, z: number) => ({
      entityUid: 1n,
      matrix: Float32Array.from(mat(0, [0, 0, 0])),
      meshUid: 2n,
      materialUids: [],
      kind: 'static' as const,
      localBounds: { min: [x0, y0, z - 0.2], max: [x1, y1, z] } as {
        min: [number, number, number];
        max: [number, number, number];
      },
      worldBounds: { min: [x0, y0, z - 0.2], max: [x1, y1, z] } as {
        min: [number, number, number];
        max: [number, number, number];
      },
    });
    const instances = [];
    for (let x = 0; x < 30; x += 5) instances.push(slab(x, 0, x + 5, 5, 0));
    for (let y = 5; y < 30; y += 5) instances.push(slab(0, y, 5, y + 5, 0));
    instances.push(slab(0, 0, 10, 10, 3.5));
    return {
      worldId: '1',
      worldUid: 1n,
      forges: [],
      instances,
      bounds: { min: [0, 0, -0.2], max: [30, 30, 3.5] },
      stats: { entities: 1, placed: instances.length, unresolved: 0, breakableGroups: 0 },
    };
  }

  it('footprint alignment prefers the unmirrored cloud', () => {
    const p = lShape();
    const pts: number[] = [];
    for (let i = 0; i < 400; i++) {
      const t = (i * 37) % 100;
      if (i % 2) pts.push(1 + (t / 100) * 28, 2.5, 0.05);
      else pts.push(2.5, 6 + (t / 100) * 23, 0.05);
    }
    pts.push(0, 5, 0); // placeholder sample, dropped
    const a = footprintAlignment(p, pts);
    expect(a.samples).toBe(400);
    expect(a.scores.identity).toBeGreaterThan(0.95);
    expect(a.scores.mirrorX).toBeLessThan(0.7);
    expect(a.aligned).toBe(true);
    expect(cleanCloud([0, 1, 2, 3, 4, 5, 3, 4, -80])).toEqual([3, 4, 5]);
  });

  it('support score and floor histogram', () => {
    const p = lShape();
    const grid = new BoxGrid(p.instances.map((i) => i.worldBounds as never));
    expect(supportScore(grid, [2, 2, 3.5, 2, 2, 1.8])).toBe(0.5);
    const h = floorHistogramFromBoxes(p.instances.map((i) => i.worldBounds as never));
    const peaks = histogramPeaks(h);
    expect(peaks[0].z).toBe(0);
    expect(peaks[0].area).toBeCloseTo(275);
    expect(peaks[1]).toEqual({ z: 3.5, area: 100 });
  });

  it('up-facing area counts counter-clockwise floors, not ceilings; mirroring flips the winding', () => {
    // two triangles at z = 2: CCW seen from above (floor), CW (ceiling / slab underside)
    const pos = [0, 0, 2, 1, 0, 2, 0, 1, 2];
    const h = new Map<number, number>();
    addUpFacingArea(h, pos, [0, 1, 2], mat(0, [0, 0, 0]));
    addUpFacingArea(h, pos, [0, 2, 1], mat(0, [0, 0, 0]));
    expect([...h]).toEqual([[20, 0.5]]);
    // x → −x reverses the world-space winding, but the local floor is still the floor
    const mirror = mat(0, [0, 0, 0]);
    mirror[0] = -1;
    const floor = new Map<number, number>();
    addUpFacingArea(floor, pos, [0, 1, 2], mirror);
    expect([...floor]).toEqual([[20, 0.5]]);
    const ceiling = new Map<number, number>();
    addUpFacingArea(ceiling, pos, [0, 2, 1], mirror);
    expect(ceiling.size).toBe(0);
  });

  it('box previews map the unit cube onto the local AABB', () => {
    const m = boxInstanceMatrix(mat(90, [10, 0, 0]), { min: [1, 0, 0], max: [3, 1, 2] });
    // corner (1,1,1) of the unit cube → local (3,1,2) → rotated 90° → (-1, 3, 2) + t
    const x = m[0] + m[4] + m[8] + m[12];
    const y = m[1] + m[5] + m[9] + m[13];
    const z = m[2] + m[6] + m[10] + m[14];
    expect([x, y, z].map((v) => +v.toFixed(5))).toEqual([9, 3, 2]);
    const meshes = placementBoxes(lShape().instances);
    expect(meshes).toHaveLength(1);
    expect(meshes[0].instances).toHaveLength(12);
  });
});

const env = testEnv();
describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real maps (R6_REAL=1)', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({ gameDir: env.gameDir, indexPath: env.forgeIndex, oodlePath: env.oodleDll });
  }, 120_000);
  afterAll(() => forge?.close());

  const PLACEHOLDER_MATERIAL = 0x1fec94b339n; // "Override Me Flag" (green) wrapper default

  it('catalogues the map forges', () => {
    const c = catalogueMapForges(forge);
    expect(c.length).toBeGreaterThan(20);
    expect(c.find((m) => m.worldId === '407193663917')?.codeName).toBe('clubhouse');
    expect(c.find((m) => m.worldId === '409325881472')?.codeName).toBe('italy');
  });

  it('Clubhouse: ≥ 23k placements, swaps resolve the placeholder, footprint matches the pawn cloud', async () => {
    const all = await readMapPlacements(forge, '407193663917', { fragments: true });
    expect(all.instances.length).toBeGreaterThanOrEqual(23_000);
    expect(all.breakables?.every((b) => b.intact.length > 0)).toBe(true);
    expect(all.detail?.piecelessBreakableGroups).toBeGreaterThan(0);
    const p = await readMapPlacements(forge, '407193663917');
    expect(p.packageName).toBe('PVP04_ClubHouse_MOD');
    expect(p.instances.length).toBe(all.instances.length - (all.detail?.fragments ?? 0));
    expect(p.instances.some((i) => i.fragment)).toBe(false);
    expect(p.stats.unresolved).toBeLessThan(p.instances.length * 0.01);
    expect(p.detail?.badMatrix).toBe(0);
    expect(p.breakables?.length).toBeGreaterThan(100);
    expect(p.detail?.materialSwapped).toBeGreaterThan(100);
    // prefabs come from other maps' forges (House, Oregon …) and the mesh banks
    expect(p.forges[0]).toBe('datapc64_pvp04_clubhouse_mod.forge');
    expect(p.forges.length).toBeGreaterThan(2);
    expect(p.forges.some((f) => /bnk_mesh/i.test(f))).toBe(true);
    const wrapperPlaceholders = p.instances.filter((i) =>
      (i.wrapperMaterialUids ?? i.materialUids).includes(PLACEHOLDER_MATERIAL),
    );
    expect(wrapperPlaceholders.length).toBeGreaterThan(0);
    expect(p.instances.filter((i) => i.materialUids.includes(PLACEHOLDER_MATERIAL))).toHaveLength(0);
    const cloud = loadCloud(env.fixturesDir, p.worldId);
    if (cloud) {
      const a = footprintAlignment(p, cloud.points);
      expect(a.aligned).toBe(true);
      expect(a.scores.identity).toBeGreaterThan(0.85);
    }
  }, 180_000);

  it('Villa: floor-height peak ≈ 14.5 m, footprint matches the pawn cloud', async () => {
    const p = await readMapPlacements(forge, '409325881472');
    expect(p.instances.length).toBeGreaterThan(15_000);
    expect(p.stats.unresolved).toBeLessThan(p.instances.length * 0.01);
    const peaks = histogramPeaks(
      floorHistogramFromBoxes(solidInstances(p).map((i) => i.worldBounds as never)),
    );
    expect(peaks.some((x) => x.z >= 14.3 && x.z <= 14.8)).toBe(true);
    const cloud = loadCloud(env.fixturesDir, p.worldId);
    if (cloud) expect(footprintAlignment(p, cloud.points).aligned).toBe(true);
  }, 180_000);
});
