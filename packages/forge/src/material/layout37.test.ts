/** Unit 37: anchored material layout, shader flags, layout-based resolution and tint records. */
import { describe, expect, it } from 'vitest';
import {
  KIND_MATERIAL,
  KIND_SHADER_DEFINES,
  KIND_TEXTURE_MAP,
  KIND_TEXTURE_SELECTOR,
  KIND_TEXTURE_SPEC,
  MARK_DETAIL_MAP,
  MARK_PARAMS_TAIL,
  MARK_UV_TRANSFORM,
  parseMaterialLayout,
  parseShaderDefines,
  parseShaderParams,
} from './layout';
import { type ResolveStats, resolveMaterial } from './material';
import { memorySource, type SourceResource } from './source';
import {
  isNeutralTint,
  KIND_TINT_RECORD,
  parseMaterialTints,
  srgbToLinear,
  TINT_NEUTRAL,
  tintFactor,
  tintKey,
} from './tints';

const U = (n: number) => 0x10_0000_0000n + BigInt(n);
const enc = new TextEncoder();

// 1151-byte map layout (layout.ts header): A0 216, uvA 364, uvB 531, detail 614 / 642, tail 790.
const A0 = 216;
const UVA = 364;
interface LayoutOpts {
  shader?: bigint;
  color?: [number, number, number, number];
  /** record offset → spec uid */
  records?: Record<number, bigint>;
  uvA?: number[];
  uvB?: number[];
  detail?: { spec: bigint; tiling: number }[];
  blend?: [number, number, number];
  tints?: number[][];
  emissive?: { color: [number, number, number]; intensity: number; scene?: number; sceneFactor?: number };
}

function layoutMaterial(o: LayoutOpts = {}): Uint8Array {
  const p = new Uint8Array(1151);
  const d = new DataView(p.buffer);
  d.setUint32(0, KIND_MATERIAL, true);
  d.setBigUint64(4, o.shader ?? 0n, true);
  for (const [i, c] of (o.color ?? [1, 1, 1, 1]).entries()) d.setFloat32(12 + i * 4, c, true);
  p[42] = 0x80;
  const slots: Record<number, number> = {
    [A0]: 0,
    [A0 + 28]: 1,
    [A0 + 56]: 2,
    [A0 + 84]: 6,
    [A0 + 112]: 7,
    [UVA + 75]: 0,
    [UVA + 103]: 1,
    [UVA + 131]: 2,
    710: 5,
    738: 5,
  };
  for (const [at, slot] of Object.entries(slots).map(([a, s]) => [Number(a), s])) {
    d.setBigUint64(at, U(9000 + at), true);
    d.setUint32(at + 8, KIND_TEXTURE_SELECTOR, true);
    d.setUint32(at + 16, slot, true);
    d.setBigUint64(at + 20, o.records?.[at] ?? 0n, true);
  }
  const uv = (mark: number, v: number[] = [1, 1, 0, 0]) => {
    d.setUint32(mark, MARK_UV_TRANSFORM, true);
    for (const [i, f] of v.entries()) d.setFloat32(mark + 4 + i * 4, f, true);
  };
  uv(UVA, o.uvA);
  uv(UVA + 167, o.uvB);
  for (const [i, m] of [614, 642].entries()) {
    d.setUint32(m, MARK_DETAIL_MAP, true);
    const det = o.detail?.[i];
    if (det) {
      d.setBigUint64(m + 4, det.spec, true);
      d.setFloat32(m + 12, det.tiling, true);
    }
  }
  const [s, b, k] = o.blend ?? [1, 0, 1];
  d.setFloat32(667, s, true);
  d.setFloat32(671, b, true);
  d.setFloat32(675, k, true);
  d.setUint32(790, MARK_PARAMS_TAIL, true);
  const tints = o.tints ?? [
    [0.73, 0.73, 0.73, 1],
    [0.73, 0.73, 0.73, 1],
  ];
  for (const [t, c] of tints.entries())
    for (const [i, f] of c.entries()) d.setFloat32(822 + t * 16 + i * 4, f, true);
  const e = o.emissive ?? { color: [0.5, 0.5, 0.5], intensity: 1 };
  for (const [i, f] of e.color.entries()) d.setFloat32(A0 - 65 + i * 4, f, true);
  d.setFloat32(A0 - 49, e.intensity, true);
  d.setFloat32(A0 - 53, e.scene ?? 0, true);
  d.setFloat32(A0 - 45, e.sceneFactor ?? 0, true);
  return p;
}

function spec(role: number, map: bigint): Uint8Array {
  const p = new Uint8Array(19);
  const d = new DataView(p.buffer);
  d.setUint32(0, KIND_TEXTURE_SPEC, true);
  d.setUint32(4, role, true);
  d.setBigUint64(11, map, true);
  return p;
}

/** ShaderDefines with feature bytes and optional HLSL text. */
function shaderDefines(
  cls: number,
  flags: { emissive?: boolean; layered?: boolean; tintable?: boolean } = {},
  hlsl = '',
) {
  const text = enc.encode(hlsl);
  const p = new Uint8Array(91 + text.length);
  const d = new DataView(p.buffer);
  d.setUint32(0, KIND_SHADER_DEFINES, true);
  d.setUint32(4, cls, true);
  p[12] = flags.layered ? 1 : 0;
  p[15] = flags.emissive ? 1 : 0;
  p[52] = flags.tintable ? 1 : 0;
  p.set(text, 91);
  return p;
}

function world(): Map<bigint, SourceResource> {
  const m = new Map<bigint, SourceResource>();
  const put = (uid: bigint, kind: number, payload: Uint8Array) => m.set(uid, { kind, payload });
  // TextureMaps only need to exist (resolveSpec checks `has`)
  for (const t of [200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211])
    put(U(t), KIND_TEXTURE_MAP, new Uint8Array(225));
  const specs: [number, number, number][] = [
    [10, 0, 200], // A albedo
    [11, 1, 201], // A normal
    [12, 2, 202], // A spec
    [16, 6, 203], // tint mask (BC4)
    [17, 0, 204], // slot-6 role-0 (RGB tint mask / emissive mask)
    [20, 0, 205], // B albedo
    [21, 1, 206], // B normal
    [22, 2, 207], // B spec
    [15, 5, 208], // A height
    [25, 5, 209], // B height
    [13, 3, 210], // detail normal / emissive map
    [18, 3, 211],
  ];
  for (const [s, role, map] of specs) put(U(s), KIND_TEXTURE_SPEC, spec(role, U(map)));
  put(U(900), KIND_SHADER_DEFINES, shaderDefines(0));
  put(U(901), KIND_SHADER_DEFINES, shaderDefines(0, { tintable: true }));
  put(
    U(902),
    KIND_SHADER_DEFINES,
    shaderDefines(
      0,
      { layered: true, tintable: true },
      '#define DiffuseColor1 UM_CustomParamVector1\n#define Blend_Bias UM_CustomParamVector0.x\n#define Blend_Scale UM_CustomParamVector0.y\nDEFINE_TEXTURE2D(_CustomParamTexture0)',
    ),
  );
  put(U(903), KIND_SHADER_DEFINES, shaderDefines(0, { emissive: true }));
  return m;
}

describe('anchored material layout', () => {
  it('finds the anchors and reads both layers, UV transforms, detail, blend, tints and emissive', () => {
    const p = layoutMaterial({
      records: { [A0]: U(10), [A0 + 28]: U(11), [UVA + 75]: U(20), 710: U(15) },
      uvA: [2, 2, 0.25, 0, 0, 0, 0],
      uvB: [0.5, 0.5],
      detail: [{ spec: U(13), tiling: 5 }],
      blend: [12, 0.3, 0.31],
      tints: [
        [0.25, 0.25, 0.25, 1],
        [0.73, 0.73, 0.73, 1],
      ],
      emissive: { color: [1, 0.5, 0], intensity: 0.0234375, scene: 1, sceneFactor: 0.05 },
    });
    const l = parseMaterialLayout(p);
    expect(l).toBeDefined();
    if (!l) return;
    expect(l.anchors).toEqual({ a0: 216, uvA: 364, uvB: 531, detail: [614, 642], tail: 790 });
    expect(l.layerA.albedo?.spec).toBe(U(10));
    expect(l.layerA.normal?.spec).toBe(U(11));
    expect(l.layerA.spec?.spec).toBe(0n);
    expect(l.layerA.height?.spec).toBe(U(15));
    expect(l.layerB.albedo?.spec).toBe(U(20));
    expect(l.slot6?.slot).toBe(6);
    expect(l.layerA.uv).toMatchObject({ scale: [2, 2], offset: [0.25, 0], rotation: 0 });
    expect(l.layerB.uv.scale).toEqual([0.5, 0.5]);
    expect(l.detailNormals).toEqual([{ spec: U(13), tiling: 5 }]);
    expect(l.blend.sharpness).toBe(12);
    expect(l.blend.bias).toBeCloseTo(0.3);
    expect(l.tints[0][0]).toBe(0.25);
    expect(l.emissive.color).toEqual([1, 0.5, 0]);
    expect(l.emissive.intensity).toBeCloseTo(0.0234375);
    expect(l.emissive.scene).toBe(1); // unit 65: A0−53, the scene-referred weight
    expect(l.emissive.sceneFactor).toBeCloseTo(0.05, 6); // unit 66: A0−45, × the weight = scene-referred share
  });

  it('shifts with the variable header block (all anchors move together)', () => {
    const base = layoutMaterial({ records: { [A0]: U(10) } });
    const p = new Uint8Array(base.length + 69); // the 1220-byte variant
    p.set(base.subarray(0, 120));
    p.set(base.subarray(120), 120 + 69);
    const l = parseMaterialLayout(p);
    expect(l?.anchors.a0).toBe(216 + 69);
    expect(l?.layerA.albedo?.spec).toBe(U(10));
    expect(l?.anchors.tail).toBe(790 + 69);
  });

  it('is undefined without anchors (legacy payloads fall back to the record scan)', () => {
    const p = layoutMaterial();
    new DataView(p.buffer).setUint32(UVA + 167, 0, true);
    expect(parseMaterialLayout(p)).toBeUndefined();
    expect(parseMaterialLayout(new Uint8Array(1151))).toBeUndefined();
  });
});

describe('ShaderDefines flags and custom parameters', () => {
  it('reads the layered / emissive / tintable bytes and the UM_CustomParam defines', () => {
    const s = world().get(U(902));
    const info = s && parseShaderDefines(s.payload);
    expect(info).toMatchObject({ shaderClass: 0, emissive: false, layered: true, tintable: true });
    expect(info?.params).toEqual([
      { name: 'DiffuseColor1', kind: 'vector', index: 1, component: '' },
      { name: 'Blend_Bias', kind: 'vector', index: 0, component: 'x' },
      { name: 'Blend_Scale', kind: 'vector', index: 0, component: 'y' },
    ]);
    expect(parseShaderParams(enc.encode('#define Foo _UM_CustomParamTexture3'))).toEqual([
      { name: 'Foo', kind: 'texture', index: 3, component: '' },
    ]);
  });
});

describe('resolveMaterial on the anchored layout', () => {
  const withMat = (o: LayoutOpts) => {
    const m = world();
    m.set(U(1), { kind: KIND_MATERIAL, payload: layoutMaterial(o) });
    const stats: ResolveStats = { records: 0, emptyRecords: 0, unresolvedSpecs: 0 };
    const def = resolveMaterial(memorySource(m), U(1), stats);
    return { def, stats };
  };

  it('reads slots by position: a layer-B albedo never replaces layer A', () => {
    const { def, stats } = withMat({
      shader: U(900),
      records: { [A0]: U(10), [A0 + 28]: U(11), [A0 + 56]: U(12), [UVA + 75]: U(20) },
    });
    expect(stats.layout).toBe(1);
    expect(def).toMatchObject({ albedo: U(200), normal: U(201), spec: U(202), specPacking: 'r6' });
    // non-layered shader: the B record is reported, not used
    expect(def?.layer2).toBeUndefined();
    expect(def?.uninterpreted).toEqual(['B.albedo:r0']);
    expect(def?.emissive).toBeUndefined();
  });

  it('layered + tintable: second layer, heights, blend, RGB tint mask and default tints', () => {
    const { def } = withMat({
      shader: U(902),
      records: {
        [A0]: U(10),
        [A0 + 28]: U(11),
        [A0 + 56]: U(12),
        [A0 + 84]: U(17),
        [UVA + 75]: U(20),
        [UVA + 103]: U(21),
        [UVA + 131]: U(22),
        710: U(15),
        738: U(25),
      },
      uvB: [0.5, 0.5],
      blend: [2, -0.25, 1],
    });
    expect(def?.shaderFlags).toEqual({ layered: true, emissive: false, tintable: true });
    expect(def?.layer2).toMatchObject({ albedo: U(205), normal: U(206), spec: U(207), height: U(209) });
    expect(def?.layer2?.uv.scale).toEqual([0.5, 0.5]);
    expect(def?.height).toBe(U(208));
    expect(def?.blend).toEqual({ sharpness: 2, bias: -0.25, scale: 1 });
    expect(def?.tintMask).toBe(U(204));
    expect(def?.mask).toBe(U(204));
    expect(def?.defaultTints?.[0][0]).toBeCloseTo(0.73);
    expect(def?.uninterpreted).toBeUndefined();
  });

  it('detail block: role 3 / 1 is a detail normal with its tiling, never an emissive map', () => {
    const { def } = withMat({
      shader: U(900),
      records: { [A0]: U(10) },
      detail: [{ spec: U(13), tiling: 4 }],
    });
    expect(def?.detailNormal).toBe(U(210));
    expect(def?.detailTiling).toBe(4);
    expect(def?.emissive).toBeUndefined();
    expect(def?.hint).toBeUndefined();
  });

  it('emissive shaders: role 3 albedo = emissive map; slot 6 = glow mask; colour and strength', () => {
    const { def } = withMat({
      shader: U(903),
      records: { [A0]: U(13), [A0 + 84]: U(17) },
      emissive: { color: [1, 0.5, 0], intensity: 0.0468, scene: 1, sceneFactor: 0.05 },
    });
    expect(def).toMatchObject({
      emissive: U(210),
      albedo: U(210),
      albedoFromEmissive: true,
      hint: 'emissive',
    });
    expect(def?.emissiveMask).toBe(U(204));
    expect(def?.emissiveColor).toEqual([1, 0.5, 0]);
    expect(def?.emissiveStrength).toBeCloseTo(0.0468);
    expect(def?.emissiveScene).toBe(1);
    expect(def?.emissiveSceneFactor).toBeCloseTo(0.05, 6);
    // role-0 albedo on an emissive shader glows as itself
    const { def: d2 } = withMat({ shader: U(903), records: { [A0]: U(10) } });
    expect(d2).toMatchObject({ albedo: U(200), emissive: U(200), hint: 'emissive' });
    expect(d2?.albedoFromEmissive).toBeUndefined();
  });
});

describe('per-instance tint records', () => {
  function entity(records: { mat: bigint; colors: number[][] }[]): Uint8Array {
    const p = new Uint8Array(64 + records.length * 96);
    const d = new DataView(p.buffer);
    let o = 40;
    for (const r of records) {
      d.setUint16(o, 1, true);
      d.setUint16(o + 2, 0xfbf8, true);
      d.setUint32(o + 8, KIND_TINT_RECORD, true);
      d.setBigUint64(o + 12, r.mat, true);
      for (const [k, c] of r.colors.entries())
        for (const [i, f] of c.entries()) d.setFloat32(o + 20 + k * 16 + i * 4, f, true);
      o += 96;
    }
    return p;
  }
  const N = [TINT_NEUTRAL, TINT_NEUTRAL, TINT_NEUTRAL, 1];

  it('parses material uid → 4 RGBA colours, skipping implausible records', () => {
    const p = entity([
      { mat: U(1), colors: [[0.25, 0.25, 0.25, 1], N, N, N] },
      { mat: U(2), colors: [N, N, N, N] },
      { mat: 5n, colors: [N, N, N, N] }, // not a uid
    ]);
    const t = parseMaterialTints(p);
    expect([...t.keys()]).toEqual([U(1), U(2)]);
    expect(t.get(U(1))?.[0][0]).toBe(0.25);
    expect(isNeutralTint(t.get(U(2)) ?? [])).toBe(true);
    expect(isNeutralTint(t.get(U(1)) ?? [])).toBe(false);
    const bad = entity([{ mat: U(3), colors: [[Number.NaN, 0, 0, 1], N, N, N] }]);
    expect(parseMaterialTints(bad).size).toBe(0);
  });

  it('keys quantise to 8-bit sRGB; neutral maps to ≈ ×1 in linear (modulate 2×)', () => {
    expect(tintKey([[0.25, 0.4, 1, 1]])).toBe(tintKey([[0.2501, 0.4001, 1, 0.5]]));
    expect(tintKey([[0.25, 0.5, 1, 1]])).not.toBe(tintKey([[0.26, 0.5, 1, 1]]));
    expect(srgbToLinear(1)).toBeCloseTo(1);
    expect(srgbToLinear(0.5)).toBeCloseTo(0.214, 3);
    expect(tintFactor([TINT_NEUTRAL, TINT_NEUTRAL, TINT_NEUTRAL])[0]).toBeCloseTo(0.98, 2);
    expect(tintFactor([0, 1, 0.25])).toEqual([0, 2, 0.1018]);
  });
});
