import { crc32 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { KIND_TEXTURE_SPEC } from '../material/layout';
import { type FxSubFile, KIND_EFFECT } from './effect';
import {
  CURVE_CLASSES,
  effectSetLight,
  effectSetMeshMaps,
  KIND_EFFECT_SET,
  KIND_ENTITY,
  KIND_MATERIAL,
  KIND_MESH_BINDING,
  KIND_RESPONSE_TABLE,
  KIND_SURFACE_RESPONSE,
  parseEffectSet,
  responseImpactEffect,
} from './effectSet';
import {
  effectSetPayload,
  lightEntityPayload,
  recordSource,
  refsPayload,
  responsePayload,
  responseTablePayload,
  textureSpecPayload,
} from './fixture';
import { FX_IMPACT_EFFECTS, impactFamilyOf } from './sprites';

const SET = 0x50_0000_0001n;
const BARE_SET = 0x50_0000_0002n;
const LIGHT = 0x3a_0000_0001n;
const PARAMS = [
  { name: 'Light Color', value: [2, 1, 0.5, 1] },
  { name: 'Light Radius', value: [5] },
  { name: 'Light Intensity', value: [18] },
];
const CURVES = [
  { cls: CURVE_CLASSES.gate, ticks: [0, 120], values: [1, 0] },
  { cls: CURVE_CLASSES.shaped, ticks: [0, 12, 120], values: [0.5, 1, 0] },
];

const lightRecords = () =>
  new Map<bigint, FxSubFile>([
    [
      SET,
      {
        kind: KIND_EFFECT_SET,
        payload: effectSetPayload({ params: PARAMS, curves: CURVES, refs: [LIGHT], undeclared: 0xdeadbeef }),
      },
    ],
    [BARE_SET, { kind: KIND_EFFECT_SET, payload: effectSetPayload({ refs: [LIGHT] }) }],
    [
      LIGHT,
      { kind: KIND_ENTITY, payload: lightEntityPayload({ color: [1, 0.5, 0.25], lumens: 137325, range: 8 }) },
    ],
  ]);

describe('effect sets (unit 52)', () => {
  it('reads declared parameters by their CRC32 names and keyed curves in 1/120 s ticks', () => {
    const info = parseEffectSet(effectSetPayload({ params: PARAMS, curves: CURVES, undeclared: 0xdeadbeef }));
    expect(info.params.map((p) => [p.name, p.type, p.value])).toEqual([
      ['Light Color', 0x0d, [2, 1, 0.5, 1]],
      ['Light Radius', 0x0a, [5]],
      ['Light Intensity', 0x0a, [18]],
    ]);
    expect(info.params[0].hash).toBe(crc32('Light Color'));
    // values of undeclared hashes are not parameters
    expect(info.params.some((p) => p.hash === 0xdeadbeef)).toBe(false);
    expect(info.curves.map((c) => [c.cls, c.t, c.v])).toEqual([
      [CURVE_CLASSES.gate, [0, 1], [1, 0]],
      [CURVE_CLASSES.shaped, [0, 0.1, 1], [0.5, 1, 0]],
    ]);
  });

  it('rejects curves whose keys do not start at 0 or do not increase', () => {
    const bad = parseEffectSet(
      effectSetPayload({
        curves: [
          { cls: CURVE_CLASSES.shaped, ticks: [5, 10], values: [1, 0] },
          { cls: CURVE_CLASSES.gate, ticks: [0, 10, 10], values: [1, 1, 0] },
        ],
      }),
    );
    expect(bad.curves).toEqual([]);
  });

  it('animates the referenced light entity with the set parameters (shaped curve first)', () => {
    const l = effectSetLight(recordSource(lightRecords()), SET, 'frag');
    expect(l).toMatchObject({
      role: 'frag',
      set: SET.toString(),
      entity: LIGHT.toString(),
      color: [1, 0.5, 0.25],
      radius: 5,
      lumens: 137325,
      entityColor: [1, 0.5, 0.25],
      params: { 'Light Radius': 5, 'Light Intensity': 18 },
      curve: { t: [0, 0.1, 1], v: [0.5, 1, 0] },
    });
    expect(l?.curves.map((c) => c.cls)).toEqual(['9c95630f', 'b99ea01c']);
    // unit 59: the lamp convention, Φ / 4π × lum(colour as stored) × Light Intensity
    expect(l?.colorRaw).toEqual([2, 1, 0.5]);
    expect(l?.multiplier).toBe(18);
    expect(l?.candela).toBeCloseTo((137325 / (4 * Math.PI)) * (0.2126 * 2 + 0.7152 + 0.0722 * 0.5) * 18, 3);
  });

  it('falls back to the entity colour and range; undefined without a set or a light', () => {
    const src = recordSource(lightRecords());
    const bare = effectSetLight(src, BARE_SET, 'muzzle');
    expect(bare?.color).toEqual([1, 0.5, 0.25]);
    expect(bare?.radius).toBe(8);
    expect(bare?.curve).toBeUndefined();
    expect(bare?.multiplier).toBe(1);
    expect(bare?.candela).toBeCloseTo((137325 / (4 * Math.PI)) * (0.2126 + 0.7152 * 0.5 + 0.0722 * 0.25), 3);
    expect(effectSetLight(src, 0x50_0000_0009n, 'x')).toBeUndefined();
    expect(effectSetLight(src, LIGHT, 'x')).toBeUndefined(); // not a set
  });
});

describe('surface responses (unit 52)', () => {
  const RESP = 0x2f_0000_0001n;
  const TABLE = 0x37_0000_0001n;
  const FX_SET = 0x50_0000_0010n;
  const FX_ENT = 0x3a_0000_0010n;
  const WOOD = FX_IMPACT_EFFECTS.wood;
  const records = new Map<bigint, FxSubFile>([
    [RESP, { kind: KIND_SURFACE_RESPONSE, payload: responsePayload(TABLE) }],
    [TABLE, { kind: KIND_RESPONSE_TABLE, payload: responseTablePayload(FX_SET) }],
    [FX_SET, { kind: KIND_EFFECT_SET, payload: refsPayload(KIND_EFFECT_SET, [FX_ENT]) }],
    [FX_ENT, { kind: KIND_ENTITY, payload: refsPayload(KIND_ENTITY, [WOOD]) }],
    [WOOD, { kind: KIND_EFFECT, payload: refsPayload(KIND_EFFECT, []) }],
  ]);

  it('follows response → table slot 0 → effect set → FX entity → effect', () => {
    const memo = new Map<bigint, bigint | undefined>();
    const src = recordSource(records);
    const fx = responseImpactEffect(src, responsePayload(TABLE), memo);
    expect(fx).toBe(WOOD);
    expect(impactFamilyOf(WOOD)).toBe('wood');
    expect(memo.get(TABLE)).toBe(WOOD);
    // a second response on the same table is answered from the memo
    let reads = 0;
    const counting = {
      has: src.has,
      read: (u: bigint, k?: number) => {
        reads++;
        return src.read(u, k);
      },
    };
    expect(responseImpactEffect(counting, responsePayload(TABLE), memo)).toBe(WOOD);
    expect(reads).toBe(0);
  });

  it('is undefined when a link is missing', () => {
    const src = recordSource(records);
    expect(responseImpactEffect(src, responsePayload(0x37_0000_0099n))).toBeUndefined();
    expect(responseImpactEffect(src, new Uint8Array(12))).toBeUndefined();
    const noEffect = new Map(records);
    noEffect.delete(WOOD);
    expect(responseImpactEffect(recordSource(noEffect), responsePayload(TABLE))).toBeUndefined();
  });

  it('names the families of the decal survey', () => {
    expect(impactFamilyOf(FX_IMPACT_EFFECTS.metal)).toBe('metal');
    expect(impactFamilyOf(27330808890n)).toBe('wood');
    expect(impactFamilyOf(1n)).toBeUndefined();
  });
});

describe('effect-set meshes (unit 52)', () => {
  it('lists the texture maps of the materials its mesh bindings use', () => {
    const MSET = 0x50_0000_0020n;
    const BINDING = 0x7d_0000_0001n;
    const MESH = 0xab_0000_0001n;
    const MAT = 0x50_5a00_0001n;
    const SPEC = 0x87_0000_0001n;
    const MAP = 0x77_0000_0001n;
    const src = recordSource(
      new Map<bigint, FxSubFile>([
        [MSET, { kind: KIND_EFFECT_SET, payload: refsPayload(KIND_EFFECT_SET, [BINDING]) }],
        [BINDING, { kind: KIND_MESH_BINDING, payload: refsPayload(KIND_MESH_BINDING, [MESH, MAT]) }],
        [MESH, { kind: 0xabeb2dfb, payload: new Uint8Array(16) }],
        [MAT, { kind: KIND_MATERIAL, payload: refsPayload(KIND_MATERIAL, [SPEC]) }],
        [SPEC, { kind: KIND_TEXTURE_SPEC, payload: textureSpecPayload(0, MAP) }],
      ]),
    );
    expect(effectSetMeshMaps(src, MSET)).toEqual([MAP]);
    expect(effectSetMeshMaps(src, BINDING)).toEqual([]);
  });
});
