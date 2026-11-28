import { describe, expect, it } from 'vitest';
import { chainBytes, FormatReport, levelBytes, TEXTURE_FORMATS } from './formats';
import {
  findSelectorRecords,
  KIND_MATERIAL,
  KIND_SHADER_DEFINES,
  KIND_TEXTURE_MAP,
  KIND_TEXTURE_SELECTOR,
  KIND_TEXTURE_SPEC,
  parseMaterialHeader,
  parseTextureMapHeader,
} from './layout';
import { GLASS_OPACITY, resolveMaterial } from './material';
import { memorySource, type SourceResource } from './source';
import { decodeTextureData, resolveTextureMap, surfaceLevels } from './texture';

// ── synthetic record builders (layouts from ./layout.ts) ──
const U = (n: number) => 0x10_0000_0000n + BigInt(n); // plausible uids (2^32 ≤ uid < 2^56)
const LOW_TIER_KIND = 0xd7b5c478;
const TIER_KIND = [0xd7b5c478, 0xf9c80707, 0x59ce4d13, 0x9f492d22, 0x3876ccdf];

interface MatOpts {
  shader?: bigint;
  color?: [number, number, number, number];
  twoSided?: boolean;
  alphaTest?: boolean;
  alphaRef?: number;
  records?: { at: number; layer: number; slot: number; spec: bigint }[];
  header?: { at: number; uid: bigint }[];
  length?: number;
}

function material(o: MatOpts): Uint8Array {
  const p = new Uint8Array(o.length ?? 1151);
  const d = new DataView(p.buffer);
  d.setUint32(0, KIND_MATERIAL, true);
  d.setBigUint64(4, o.shader ?? 0n, true);
  for (const [i, c] of (o.color ?? [1, 1, 1, 1]).entries()) d.setFloat32(12 + i * 4, c, true);
  p[30] = o.twoSided ? 1 : 0;
  p[41] = o.alphaTest ? 1 : 0;
  p[42] = o.alphaRef ?? 0x80;
  for (const r of o.records ?? []) {
    d.setBigUint64(r.at, U(9000 + r.at), true);
    d.setUint32(r.at + 8, KIND_TEXTURE_SELECTOR, true);
    d.setUint32(r.at + 12, r.layer, true);
    d.setUint32(r.at + 16, r.slot, true);
    d.setBigUint64(r.at + 20, r.spec, true);
  }
  for (const h of o.header ?? []) d.setBigUint64(h.at, h.uid, true);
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

function shaderDefines(cls: number, emissive = false): Uint8Array {
  const p = new Uint8Array(91);
  const d = new DataView(p.buffer);
  d.setUint32(0, KIND_SHADER_DEFINES, true);
  d.setUint32(4, cls, true);
  p[15] = emissive ? 1 : 0;
  return p;
}

function textureMap(texType: number, fmt: number, srgb: boolean, size: number, tiers: bigint[]): Uint8Array {
  const p = new Uint8Array(225);
  const d = new DataView(p.buffer);
  d.setUint32(0, KIND_TEXTURE_MAP, true);
  d.setUint32(4, texType, true);
  d.setUint32(8, fmt, true);
  p[16] = srgb ? 1 : 0;
  p.set([0x77, 0x7d, 0x69, 0x6f], 57);
  d.setUint32(65, size, true);
  d.setUint32(69, size, true);
  d.setUint32(73, 1, true);
  d.setUint32(77, Math.log2(size) + 1, true);
  d.setUint32(81, 5, true);
  for (const [k, t] of tiers.entries()) d.setBigUint64(105 + k * 8, t, true);
  return p;
}

/** Compiled payload whose level L bytes are all `L + 1` (to check concatenation order). */
function compiled(fmt: number, raw: number, shift: number, levels: number, bpb = 16, type = 1): Uint8Array {
  const parts: number[] = [];
  for (let l = 0; l < levels; l++) {
    const s = Math.max(1, raw >> (shift + l));
    const n = Math.max(1, Math.ceil(s / 4)) ** 2 * bpb;
    for (let i = 0; i < n; i++) parts.push(shift + l + 1);
  }
  const data = Uint8Array.from(parts);
  const p = new Uint8Array(12 + data.length + 48);
  const d = new DataView(p.buffer);
  p.set([0x3d, 0x4b, 0x0c, 0xc3], 0);
  d.setUint32(4, data.length + 4, true);
  d.setUint32(8, 7, true);
  p.set(data, 12);
  const tr = 12 + data.length;
  d.setUint32(tr, raw, true);
  d.setUint32(tr + 4, raw, true);
  d.setUint32(tr + 16, shift, true);
  d.setUint32(tr + 32, fmt, true);
  d.setUint32(tr + 44, type, true);
  return p;
}

function world(): Map<bigint, SourceResource> {
  const m = new Map<bigint, SourceResource>();
  const put = (uid: bigint, kind: number, payload: Uint8Array) => m.set(uid, { kind, payload });
  // Normal map 1024²: t0 128²…1 (8 levels, shift 3), t1 256², t2 512², t4 1024² (BC5, code 6).
  put(U(101), LOW_TIER_KIND, compiled(6, 1024, 3, 8));
  put(U(102), TIER_KIND[1], compiled(6, 1024, 2, 1));
  put(U(103), TIER_KIND[2], compiled(6, 1024, 1, 1));
  put(U(105), TIER_KIND[4], compiled(6, 1024, 0, 1));
  put(U(100), KIND_TEXTURE_MAP, textureMap(1, 6, false, 1024, [U(101), U(102), U(103), 0n, U(105)]));
  // Albedo 512² BC1: t0 64²… (shift 3), t1 holds 2 levels (256², 128²), t3 512² — t2 absent.
  put(U(201), LOW_TIER_KIND, compiled(2, 512, 3, 7, 8, 0));
  put(U(202), TIER_KIND[1], compiled(2, 512, 1, 2, 8, 0));
  put(U(204), TIER_KIND[3], compiled(2, 512, 0, 1, 8, 0));
  put(U(200), KIND_TEXTURE_MAP, textureMap(0, 2, true, 512, [U(201), U(202), 0n, U(204), 0n]));
  // Spec in unknown format code 7.
  put(U(301), LOW_TIER_KIND, compiled(7, 64, 0, 1, 16, 2));
  put(U(300), KIND_TEXTURE_MAP, textureMap(2, 7, false, 64, [U(301), 0n, 0n, 0n, 0n]));
  // Mask (BC4) and emissive (BC1) maps.
  put(U(501), LOW_TIER_KIND, compiled(14, 64, 0, 7, 8, 5));
  put(U(500), KIND_TEXTURE_MAP, textureMap(5, 14, false, 64, [U(501), 0n, 0n, 0n, 0n]));
  put(U(601), LOW_TIER_KIND, compiled(2, 64, 0, 7, 8, 3));
  put(U(600), KIND_TEXTURE_MAP, textureMap(3, 2, false, 64, [U(601), 0n, 0n, 0n, 0n]));
  // Specs.
  put(U(10), KIND_TEXTURE_SPEC, spec(0, U(200)));
  put(U(11), KIND_TEXTURE_SPEC, spec(1, U(100)));
  put(U(12), KIND_TEXTURE_SPEC, spec(2, U(300)));
  put(U(15), KIND_TEXTURE_SPEC, spec(5, U(500)));
  put(U(13), KIND_TEXTURE_SPEC, spec(3, U(600)));
  put(U(14), KIND_TEXTURE_SPEC, spec(0, U(100))); // layer-2 "albedo" that must lose to layer 0
  // Shaders.
  put(U(900), KIND_SHADER_DEFINES, shaderDefines(0));
  put(U(905), KIND_SHADER_DEFINES, shaderDefines(5));
  put(U(918), KIND_SHADER_DEFINES, shaderDefines(18));
  put(U(920), KIND_SHADER_DEFINES, shaderDefines(0, true));
  return m;
}

describe('material layout parsers', () => {
  it('finds 28-byte selector records at any alignment', () => {
    const p = material({
      records: [
        { at: 216, layer: 0, slot: 0, spec: U(10) },
        { at: 439, layer: 2, slot: 1, spec: 0n },
      ],
    });
    const recs = findSelectorRecords(p);
    expect(recs.map((r) => [r.at, r.layer, r.slot, r.spec])).toEqual([
      [216, 0, 0, U(10)],
      [439, 2, 1, 0n],
    ]);
  });

  it('parses the material header and the TextureMap header', () => {
    const h = parseMaterialHeader(
      material({ color: [0.5, 2, Number.NaN, 1], alphaTest: true, alphaRef: 32 }),
    );
    expect(h?.color).toEqual([0.5, 1, 1, 1]);
    expect(h?.alphaTest).toBe(true);
    expect(h?.alphaRef).toBe(32);
    expect(parseMaterialHeader(new Uint8Array(1151))).toBeUndefined();
    const t = parseTextureMapHeader(textureMap(0, 5, true, 2048, [U(1), 0n, U(3), 0n, 0n]));
    expect(t).toMatchObject({
      texType: 0,
      formatCode: 5,
      srgb: true,
      width: 2048,
      height: 2048,
      mipCount: 12,
    });
    expect(t?.tiers).toEqual([U(1), 0n, U(3), 0n, 0n]);
  });
});

describe('resolveMaterial', () => {
  const withMat = (o: MatOpts) => {
    const m = world();
    m.set(U(1), { kind: KIND_MATERIAL, payload: material(o) });
    return resolveMaterial(memorySource(m), U(1));
  };

  it('maps texture refs by spec role (not slot) and prefers layer 0', () => {
    const def = withMat({
      shader: U(900),
      records: [
        { at: 216, layer: 0, slot: 1, spec: U(11) }, // normal in slot 1
        { at: 244, layer: 0, slot: 0, spec: U(10) }, // albedo
        { at: 272, layer: 0, slot: 2, spec: U(12) },
        { at: 300, layer: 2, slot: 0, spec: U(14) }, // layer-2 albedo (loses)
        { at: 328, layer: 0, slot: 5, spec: U(15) },
        { at: 356, layer: 0, slot: 7, spec: 0n },
      ],
    });
    expect(def).toBeDefined();
    expect(def?.albedo).toBe(U(200));
    expect(def?.normal).toBe(U(100));
    expect(def?.spec).toBe(U(300));
    expect(def?.mask).toBe(U(500));
    expect(def?.alphaMode).toBe('opaque');
    expect(def?.doubleSided).toBeUndefined();
    expect(def?.textures).toHaveLength(5);
    expect(def?.shaderClass).toBe(0);
  });

  it('alpha test → mask with cutoff; two-sided flag', () => {
    const def = withMat({
      alphaTest: true,
      alphaRef: 0x20,
      records: [{ at: 216, layer: 0, slot: 0, spec: U(10) }],
    });
    expect(def?.alphaMode).toBe('mask');
    expect(def?.alphaCutoff).toBeCloseTo(0x20 / 255);
    expect(def?.doubleSided).toBe(true);
    expect(withMat({ twoSided: true })?.doubleSided).toBe(true);
  });

  it('decal and glass shader classes', () => {
    const decal = withMat({ shader: U(905), records: [{ at: 216, layer: 0, slot: 0, spec: U(10) }] });
    expect(decal).toMatchObject({ hint: 'decal', alphaMode: 'blend' });
    expect(decal?.doubleSided).toBeUndefined();
    const glass = withMat({ shader: U(918), color: [0.9, 0.95, 1, 1] });
    expect(glass).toMatchObject({ hint: 'glass', alphaMode: 'blend', doubleSided: true });
    expect(glass?.color[3]).toBe(GLASS_OPACITY);
  });

  it('header spec ref = emissive map, used as albedo fallback', () => {
    const def = withMat({ shader: U(920), header: [{ at: 176, uid: U(13) }] });
    expect(def?.emissive).toBe(U(600));
    expect(def?.albedo).toBe(U(600));
    expect(def?.albedoFromEmissive).toBe(true);
    expect(def?.hint).toBe('emissive');
    const led = withMat({ shader: U(920), color: [0.62, 0.13, 0.13, 1] });
    expect(led?.albedo).toBeUndefined();
    expect(led?.hint).toBe('emissive');
    expect(led?.color[0]).toBeCloseTo(0.62);
  });

  it('returns undefined for non-materials and missing uids', () => {
    const m = world();
    m.set(U(1), { kind: KIND_MATERIAL, payload: new Uint8Array(40) });
    expect(resolveMaterial(memorySource(m), U(1))).toBeUndefined();
    expect(resolveMaterial(memorySource(m), U(424242))).toBeUndefined();
    expect(resolveMaterial(memorySource(m), U(10))).toBeUndefined(); // a spec, not a material
  });
});

describe('resolveTextureMap', () => {
  const src = memorySource(world());

  it('assembles the full chain from all tiers ≤ cap', () => {
    const t = resolveTextureMap(src, U(100), 4);
    expect(t).toMatchObject({ format: 'bc5', width: 1024, height: 1024, tier: 4, srgb: false });
    expect(t?.mips.map((m) => m.width)).toEqual([1024, 512, 256, 128, 64, 32, 16, 8, 4, 2, 1]);
    // level L bytes were filled with L+1 → concatenation order is level order
    for (const [i, m] of (t?.mips ?? []).entries()) {
      expect(t?.data[m.byteOffset]).toBe(i + 1);
      expect(t?.data[m.byteOffset + m.byteLength - 1]).toBe(i + 1);
    }
    expect(t?.data.length).toBe(chainBytes({ layout: 'block', bytes: 16 }, 1024, 1024));
  });

  it('respects the tier cap', () => {
    expect(resolveTextureMap(src, U(100), 2)).toMatchObject({ width: 512, tier: 2 });
    expect(resolveTextureMap(src, U(100), 2)?.mips).toHaveLength(10);
    expect(resolveTextureMap(src, U(100), 3)).toMatchObject({ width: 512, tier: 2 });
    const t0 = resolveTextureMap(src, U(100), 0);
    expect(t0).toMatchObject({ width: 128, tier: 0 });
    expect(t0?.mips).toHaveLength(8);
  });

  it('handles tiers holding several levels and missing tiers', () => {
    const t = resolveTextureMap(src, U(200), 4);
    expect(t).toMatchObject({ format: 'bc1', width: 512, tier: 3, srgb: true });
    expect(t?.mips.map((m) => m.width)).toEqual([512, 256, 128, 64, 32, 16, 8, 4, 2, 1]);
    expect(resolveTextureMap(src, U(200), 2)).toMatchObject({ width: 256, tier: 1 });
  });

  it('reports unknown format codes instead of returning garbage', () => {
    const report = new FormatReport();
    expect(resolveTextureMap(src, U(300), 4, { report })).toBeUndefined();
    expect(report.unknown.get(7)?.count).toBe(1);
    expect(report.summary()).toContain('7×1');
  });

  it('accepts a compiled tier uid directly', () => {
    const t = resolveTextureMap(src, U(501), 4, { role: 5 });
    expect(t).toMatchObject({ format: 'bc4', width: 64, srgb: false });
    expect(t?.mips).toHaveLength(7);
  });

  it('keeps face 0 of single-mip cube/array payloads', () => {
    const info = { layout: 'block' as const, bytes: 16 };
    const one = levelBytes(info, 64, 64);
    const r = surfaceLevels(
      { data: new Uint8Array(one * 6), rawWidth: 64, rawHeight: 64, mipShift: 0 },
      info,
    );
    expect(r.levels).toHaveLength(1);
    expect(r.note).toContain('×6');
  });

  it('decodes BC5 as a normal map with rebuilt Z', async () => {
    const m = world();
    // BC5 block with both channels at the midpoint (128,128) → flat normal (0,0,1)
    const blk = new Uint8Array(16);
    blk[0] = blk[1] = 128;
    blk[8] = blk[9] = 128;
    const p = compiled(6, 4, 0, 1);
    p.set(blk, 12);
    m.set(U(7), { kind: LOW_TIER_KIND, payload: p });
    const t = resolveTextureMap(memorySource(m), U(7), 0);
    const img = await decodeTextureData(t as NonNullable<typeof t>);
    expect(img?.width).toBe(4);
    expect(img?.rgba[2]).toBeGreaterThan(240);
  });

  it('returns format code 0 (stored BGRA) as RGBA', async () => {
    const m = world();
    const p = compiled(0, 2, 0, 1); // 2×2 × 4 B/px = 16 bytes (one "block")
    p.set([10, 20, 30, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 12);
    m.set(U(8), { kind: LOW_TIER_KIND, payload: p });
    const t = resolveTextureMap(memorySource(m), U(8), 0);
    expect(t).toMatchObject({ format: 'rgba8', width: 2, height: 2 });
    expect(Array.from(t?.data.subarray(0, 8) ?? [])).toEqual([30, 20, 10, 255, 3, 2, 1, 4]);
    const img = await decodeTextureData(t as NonNullable<typeof t>);
    expect(Array.from(img?.rgba.subarray(8) ?? [])).toEqual([7, 6, 5, 8, 11, 10, 9, 12]);
    // the source payload is not modified
    expect(Array.from(p.subarray(12, 16))).toEqual([10, 20, 30, 255]);
  });
});

describe('format table', () => {
  it('covers every measured code and flags unknowns', () => {
    const codes = Object.keys(TEXTURE_FORMATS).map(Number);
    expect(codes).toEqual([0, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17]);
    expect(TEXTURE_FORMATS[6].format).toBe('bc5');
    expect(TEXTURE_FORMATS[16].format).toBe('bc7');
    expect(TEXTURE_FORMATS[7].format).toBeUndefined();
    expect(levelBytes(TEXTURE_FORMATS[2], 256, 256)).toBe(32768);
    expect(chainBytes(TEXTURE_FORMATS[2], 256, 256)).toBe(43704); // measured tier-0 size
    expect(chainBytes(TEXTURE_FORMATS[0], 16, 16)).toBe(1364);
  });
});
