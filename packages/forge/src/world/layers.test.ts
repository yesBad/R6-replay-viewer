import { describe, expect, it } from 'vitest';
import { KIND } from './kinds';
import {
  entityLayers,
  GAME_MODE_KIND,
  GM_SETTING_KIND,
  LAYER_RECORD,
  layerSources,
  PLAYLIST_KIND,
  referencedTags,
  TAG_KIND,
  worldLayerRefs,
} from './layers';
import { buildPlacements } from './placements';
import { memoryWorldSource } from './source';

/** Little-endian bytes. */
function bytes(parts: (['u16' | 'u32', number] | ['u64', bigint] | ['zeros', number])[]): Uint8Array {
  const out: number[] = [];
  for (const [t, v] of parts) {
    if (t === 'zeros') for (let i = 0; i < (v as number); i++) out.push(0);
    else {
      const n = t === 'u16' ? 2 : t === 'u32' ? 4 : 8;
      const b = new Uint8Array(n);
      const d = new DataView(b.buffer);
      if (t === 'u16') d.setUint16(0, v as number, true);
      else if (t === 'u32') d.setUint32(0, v as number, true);
      else d.setBigUint64(0, v as bigint, true);
      out.push(...b);
    }
  }
  return Uint8Array.from(out);
}

const U = {
  world: 0x5ecea239adn,
  main: 0x5eed78c08bn,
  opt1: 0x5eed78c135n,
  opt2: 0x5eed78c136n,
  untagged: 0x5eed78c137n,
  nested: 0x5eed78c138n,
  t1: 0x5f00000101n,
  t2: 0x5f00000102n,
  t3: 0x5f00000103n,
  tMissing: 0x5f00000199n,
  e1: 0x5ecea23a01n,
  e2: 0x5ecea23a02n,
  e3: 0x5ecea23a03n,
  e4: 0x5ecea23a04n,
  e5: 0x5ecea23a05n,
  e6: 0x5ecea23a06n,
  g1: 0x5ecea23a10n,
  mode: 0x5f00000201n,
  modeData: 0x5f00000202n,
  setting: 0x5f00000301n,
  playlist: 0x5f00000401n,
  wr: 0x5edc4a9d53n,
  mesh: 0x5edc4a9d59n,
  mat: 0x5de0bf6dacn,
};

/** World layer record: `u16 index, u16 0xFBF8, u32 0, u32 class, u64 layer[, u64 tag]`. */
const record = (i: number, cls: number, layer: bigint, tag?: bigint) =>
  bytes([
    ['u16', i],
    ['u16', 0xfbf8],
    ['u32', 0],
    ['u32', cls],
    ['u64', layer],
    ...(tag !== undefined ? ([['u64', tag]] as ['u64', bigint][]) : []),
  ]);

const cat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) {
    out.set(x, o);
    o += x.length;
  }
  return out;
};

const layer = (uids: bigint[]) =>
  bytes([['u32', KIND.LAYER], ['u32', uids.length], ...uids.map((u) => ['u64', u] as ['u64', bigint])]);

/** Resource referencing `refs` (kind first, then the uids). */
const refsOf = (kind: number, refs: bigint[]) =>
  bytes([['u32', kind], ['zeros', 5], ...refs.map((u) => ['u64', u] as ['u64', bigint])]);

/** Entity at the origin with one visual pointer (same layout as world.test.ts). */
function entity(kind: number, x: number, wrapper?: bigint, children: bigint[] = []): Uint8Array {
  const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
  const head = new Uint8Array(4 + 64);
  const d = new DataView(head.buffer);
  d.setUint32(0, kind, true);
  for (let i = 0; i < 16; i++) d.setFloat32(4 + i * 4, m[i], true);
  const body = wrapper
    ? bytes([
        ['zeros', 9],
        ['u64', 0x5ecea33170n],
        ['u32', 0xc5ea802b],
        ['u16', 1],
        ['u64', wrapper],
        ['zeros', 12],
      ])
    : bytes([['zeros', 9]]);
  const kids = children.length
    ? bytes([
        ['u32', 0xd547fe5d],
        ['u16', 1],
        ['u32', children.length],
        ...children.map((u) => ['u64', u] as ['u64', bigint]),
      ])
    : new Uint8Array(0);
  return cat(head, body, kids, bytes([['zeros', 12]]));
}

function wrapper(): Uint8Array {
  return bytes([
    ['u32', KIND.WRAPPER],
    ['u32', 4],
    ['zeros', 13],
    ['u64', U.mesh],
    ['u32', 1],
    ['u64', U.mat],
    ['u32', 2],
    ['u32', 2],
    ['u32', 0],
    ['u32', 0xfbf80000],
    ['u32', 0],
  ]);
}

function world() {
  const r: [bigint, { kind: number; payload: Uint8Array }][] = [];
  const add = (uid: bigint, kind: number, payload: Uint8Array) => r.push([uid, { kind, payload }]);
  add(
    U.world,
    KIND.WORLD,
    cat(
      bytes([
        ['u32', KIND.WORLD],
        ['zeros', 9],
      ]),
      record(0, LAYER_RECORD.MAIN, U.main),
      record(1, LAYER_RECORD.OPTIONAL, U.opt1, U.t1),
      record(2, LAYER_RECORD.OPTIONAL, U.opt2, U.t2),
      // an optional record whose tag this install does not index: a main layer
      record(3, LAYER_RECORD.OPTIONAL, U.untagged, U.tMissing),
      bytes([['zeros', 8]]),
    ),
  );
  for (const t of [U.t1, U.t2, U.t3]) add(t, TAG_KIND, bytes([['u32', TAG_KIND]]));
  add(U.main, KIND.LAYER, layer([U.e1]));
  // e1 in a main and an optional layer (always); e2 only optional; the nested layer's e5 inherits opt1
  add(U.opt1, KIND.LAYER, layer([U.e1, U.e2, U.e4, U.nested]));
  add(U.nested, KIND.LAYER, layer([U.e5]));
  // a group entity: its child e3 inherits opt2; e4 sits in both optional layers
  add(U.opt2, KIND.LAYER, layer([U.g1, U.e4]));
  add(U.untagged, KIND.LAYER, layer([U.e6]));
  add(U.g1, KIND.GROUP_ENTITY, entity(KIND.GROUP_ENTITY, 0, undefined, [U.e3]));
  for (const [e, x] of [
    [U.e1, 1],
    [U.e2, 2],
    [U.e3, 3],
    [U.e4, 4],
    [U.e5, 5],
    [U.e6, 6],
  ] as const)
    add(e, KIND.ENTITY, entity(KIND.ENTITY, x, U.wr));
  add(U.wr, KIND.WRAPPER, wrapper());
  add(U.mesh, KIND.MESH, new Uint8Array(4));
  add(U.mat, KIND.MATERIAL, new Uint8Array(4));
  // a mode lists t1 directly; its setting reaches t2 through a data resource; the playlist lists a world, the
  // mode and t3 (only its own tags count)
  add(U.modeData, 0x1234, refsOf(0x1234, [U.t2]));
  add(U.mode, GAME_MODE_KIND, refsOf(GAME_MODE_KIND, [U.t1]));
  add(U.setting, GM_SETTING_KIND, refsOf(GM_SETTING_KIND, [U.modeData]));
  add(U.playlist, PLAYLIST_KIND, refsOf(PLAYLIST_KIND, [U.world, U.mode, U.t3]));
  return memoryWorldSource(r);
}

describe('world layers (unit 135)', () => {
  it('reads the layer records: class, tag; an unindexed tag stays a main layer', () => {
    const src = world();
    const refs = worldLayerRefs(src, src.read(U.world)!, U.world);
    expect(refs).toEqual([
      { uid: U.main, optional: false },
      { uid: U.opt1, optional: true, tag: U.t1 },
      { uid: U.opt2, optional: true, tag: U.t2 },
      { uid: U.untagged, optional: false },
    ]);
  });

  it('maps entities to the optional layers that hold them when no main layer does', () => {
    const refs = [
      { uid: 1n, optional: false },
      { uid: 2n, optional: true, tag: 20n },
      { uid: 3n, optional: true, tag: 30n },
    ];
    const layers = new Map<bigint, bigint[]>([
      [1n, [10n]],
      [2n, [10n, 11n, 13n, 4n]],
      [3n, [12n, 13n]],
      [4n, [14n, 2n]], // nested, and a cycle back to its parent
    ]);
    const groups = new Map<bigint, bigint[]>([[12n, [15n]]]);
    const m = entityLayers(refs, layers, groups);
    expect(Object.fromEntries([...m].map(([k, v]) => [String(k), v]))).toEqual({
      '11': [1],
      '13': [1, 2],
      '14': [1],
      '12': [2],
      '15': [2],
    });
  });

  it('collects the tags a mode, a setting and a playlist switch on', () => {
    const src = world();
    expect([...referencedTags(src, U.mode, 1)]).toEqual([U.t1]);
    expect([...referencedTags(src, U.setting, 1)]).toEqual([U.t2]);
    expect([...referencedTags(src, U.setting, 0)]).toEqual([]);
    // depth 0: never through the listed world or mode
    expect([...referencedTags(src, U.playlist, 0)]).toEqual([U.t3]);
    const layers = [{ tag: U.t2 }, { tag: U.t1 }];
    expect(
      layerSources(src, layers, [
        { uid: U.mode, kind: GAME_MODE_KIND },
        { uid: U.setting, kind: GM_SETTING_KIND },
        { uid: U.playlist, kind: PLAYLIST_KIND },
      ]),
    ).toEqual({ [String(U.mode)]: [1], [String(U.setting)]: [0], [String(U.playlist)]: [] });
  });

  it('tags placements with their optional layers', () => {
    const p = buildPlacements(world(), String(U.world));
    const byX = new Map(p.instances.map((i) => [Math.round(i.matrix[12]), i.layers]));
    expect(p.worldLayers?.map((l) => l.uid)).toEqual([U.opt1, U.opt2]);
    const o1 = 0;
    const o2 = 1;
    expect(byX.get(1)).toBeUndefined(); // also in the main layer
    expect(byX.get(2)).toEqual([o1]);
    expect(byX.get(3)).toEqual([o2]); // group child
    expect(byX.get(4)).toEqual([o1, o2]);
    expect(byX.get(5)).toEqual([o1]); // nested layer
    expect(byX.get(6)).toBeUndefined(); // untagged record: main
    expect(p.instances).toHaveLength(6);
  });
});
