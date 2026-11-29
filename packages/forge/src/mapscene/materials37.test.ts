/** Unit 37: MaterialDef (anchored layout) → MapMaterial fields, colour space, tint variants. */
import { describe, expect, it } from 'vitest';
import type { MaterialDef } from '../contracts';
import { TINT_NEUTRAL } from '../material/tints';
import {
  EMISSIVE_REFERENCE,
  isTintable,
  MAP_MATERIAL_VERSION,
  materialTextures,
  TEXTURE_KEYS,
  tintedVariant,
  toMapMaterial,
} from './materials';

const N = [TINT_NEUTRAL, TINT_NEUTRAL, TINT_NEUTRAL, 1] as [number, number, number, number];
const ids = new Map<bigint, number>([
  [1n, 10],
  [2n, 11],
  [3n, 12],
  [4n, 13],
  [5n, 14],
  [6n, 15],
  [7n, 16],
  [8n, 17],
  [9n, 18],
  [10n, 19],
]);
const tid = (u: bigint) => ids.get(u);

function layered(extra: Partial<MaterialDef> = {}): MaterialDef {
  return {
    uid: 0x55n,
    color: [0.5, 0.5, 0.5, 1],
    alphaMode: 'opaque',
    albedo: 1n,
    normal: 2n,
    spec: 3n,
    mask: 4n,
    tintMask: 4n,
    specPacking: 'r6',
    shaderFlags: { layered: true, emissive: false, tintable: true },
    uv: { scale: [2, 2], offset: [0, 0], scroll: [0, 0], rotation: 0, pivot: [0, 0], mode: 0 },
    height: 5n,
    layer2: {
      albedo: 6n,
      normal: 7n,
      spec: 8n,
      height: 9n,
      uv: { scale: [0.5, 0.5], offset: [0, 0], scroll: [0, 0], rotation: 0, pivot: [0, 0], mode: 0 },
    },
    blend: { sharpness: 2, bias: -0.25, scale: 1 },
    defaultTints: [N, N],
    ...extra,
  };
}

describe('toMapMaterial (unit 37 fields)', () => {
  it('writes layers, UV transforms, blend, spec packing and converts the sRGB colour to linear', () => {
    const mm = toMapMaterial(3, 0x55n, layered(), tid);
    expect(mm).toMatchObject({
      albedo: 10,
      normal: 11,
      spec: 12,
      mask: 13,
      height: 14,
      specPacking: 'r6',
      uv: { scale: [2, 2], offset: [0, 0] },
      layer2: { albedo: 15, normal: 16, spec: 17, height: 18, uv: { scale: [0.5, 0.5], offset: [0, 0] } },
      blend: { sharpness: 2, bias: -0.25, scale: 1 },
    });
    expect(mm.color[0]).toBeCloseTo(0.214, 3);
    expect(mm.color[3]).toBe(1);
    // neutral default tints are omitted
    expect(mm.tints).toBeUndefined();
    expect(MAP_MATERIAL_VERSION).toBeGreaterThanOrEqual(2);
  });

  it('legacy defs (no specPacking) keep their colour and get none of the new fields', () => {
    const mm = toMapMaterial(
      1,
      1n,
      { uid: 1n, color: [0.5, 0.5, 0.5, 1], alphaMode: 'opaque', albedo: 1n },
      tid,
    );
    expect(mm.color).toEqual([0.5, 0.5, 0.5, 1]);
    expect(mm.specPacking).toBeUndefined();
    expect(mm.layer2).toBeUndefined();
  });

  it('emissive: linear colour, intensity = strength / reference, glow mask', () => {
    const mm = toMapMaterial(
      2,
      2n,
      {
        uid: 2n,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
        albedo: 1n,
        emissive: 1n,
        emissiveMask: 10n,
        emissiveColor: [1, 0.5, 0],
        emissiveStrength: EMISSIVE_REFERENCE * 2,
        emissiveScene: 1,
        emissiveSceneFactor: 0.05,
        specPacking: 'r6',
        hint: 'emissive',
      },
      tid,
    );
    expect(mm.emissive).toBe(10);
    expect(mm.emissiveMask).toBe(19);
    expect(mm.emissiveColor?.[0]).toBe(1);
    expect(mm.emissiveColor?.[1]).toBeCloseTo(0.214, 3);
    expect(mm.emissiveIntensity).toBe(2);
    // unit 65: the strength as stored and its exposure mode
    expect(mm.emissiveStrength).toBeCloseTo(EMISSIVE_REFERENCE * 2, 6);
    expect(mm.emissiveScene).toBe(1);
    // unit 66: scene-referred strength = strength × weight × scene factor (A0−45)
    expect(mm.emissiveSceneStrength).toBeCloseTo(EMISSIVE_REFERENCE * 2 * 0.05, 8);
    // weight 1 with a zero scene factor (the Calypso pool) stays exposure-compensated
    const pool = toMapMaterial(
      3,
      3n,
      {
        uid: 3n,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
        emissiveStrength: 1.14,
        emissiveScene: 1,
        emissiveSceneFactor: 0,
      },
      tid,
    );
    expect(pool.emissiveScene).toBe(1);
    expect(pool.emissiveSceneStrength).toBeUndefined();
    // a scene factor without the weight (weight 0: the garage tube) is not scene-referred either
    const tube = toMapMaterial(
      5,
      5n,
      {
        uid: 5n,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
        emissiveStrength: 0.75,
        emissiveScene: 0,
        emissiveSceneFactor: 0.01,
      },
      tid,
    );
    expect(tube.emissiveSceneStrength).toBeUndefined();
    const bright = toMapMaterial(
      2,
      2n,
      { uid: 2n, color: [1, 1, 1, 1], alphaMode: 'opaque', emissiveStrength: 24 },
      tid,
    );
    expect(bright.emissiveIntensity).toBe(16);
    expect(bright.emissiveStrength).toBe(24); // uncapped
    expect(bright.emissiveScene).toBeUndefined();
  });

  it('detail normal carries its tiling', () => {
    const mm = toMapMaterial(4, 4n, { ...layered(), detailNormal: 10n, detailTiling: 5 }, tid);
    expect(mm.detailNormal).toBe(19);
    expect(mm.detailNormalScale).toBe(5);
  });

  it('lists every texture with a MapTexture role (layer 2 included); TEXTURE_KEYS covers the new fields', () => {
    const roles = materialTextures({ ...layered(), detailNormal: 10n, emissiveMask: 1n });
    expect(roles).toContainEqual(['albedo', 6n]);
    expect(roles).toContainEqual(['other', 5n]);
    expect(roles).toContainEqual(['normal', 10n]);
    expect(roles).toContainEqual(['mask', 4n]);
    for (const k of ['height', 'emissiveMask', 'detailNormal']) expect(TEXTURE_KEYS).toContain(k);
  });

  it('header blend codes 4 and 10 blend an opaque card (unit 53); other codes and alpha modes stay', () => {
    const card = (blendCode: number, alphaMode: MaterialDef['alphaMode'] = 'opaque') =>
      toMapMaterial(
        4,
        4n,
        { uid: 4n, color: [1, 1, 1, 1], alphaMode, albedo: 1n, blendCode } as MaterialDef,
        tid,
      ).alphaMode;
    expect(card(4)).toBe('blend');
    expect(card(10)).toBe('blend');
    expect(card(6)).toBe('opaque');
    expect(card(4, 'mask')).toBe('mask');
    expect(MAP_MATERIAL_VERSION).toBeGreaterThanOrEqual(3);
  });
});

describe('tint variants', () => {
  const set = [[0.25, 0.25, 0.25, 1], N, [0, 0, 0, 1], N] as [number, number, number, number][];

  it('bakes an instance tint set into a variant (modulate 2× in linear)', () => {
    const def = layered();
    const base = toMapMaterial(3, 0x55n, def, tid);
    const v = tintedVariant(base, def, set, tid);
    expect(v?.tints).toHaveLength(3);
    expect(v?.tints?.[0][0]).toBeCloseTo(2 * 0.0508, 3);
    expect(v?.tints?.[1][0]).toBeCloseTo(0.98, 2);
    expect(v?.tints?.[2]).toEqual([0, 0, 0]);
    expect(v?.layer2).toEqual(base.layer2);
    // neutral set or non-tintable shader → no variant
    expect(tintedVariant(base, def, [N, N, N, N], tid)).toBeUndefined();
    const plain = { ...def, shaderFlags: { layered: true, emissive: false, tintable: false } };
    expect(isTintable(plain)).toBe(false);
    expect(tintedVariant(toMapMaterial(3, 0x55n, plain, tid), plain, set, tid)).toBeUndefined();
  });
});
