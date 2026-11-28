/**
 * Units 39 + 48: character material layers — remap tables, default weapon skins, layered / legacy tint
 * decode, the layered shader port (tint, camo, detail normals), PBR texture bakes and the MaterialLoader
 * resolution order (synthetic records).
 */
import { describe, expect, it } from 'vitest';
import type { TextureData } from '../contracts';
import type { SubFile } from '../core/container';
import type { Forge } from '../core/forge';
import { decodePng } from '../core/png';
import { lin8, srgb8 } from './eye';
import {
  bakeDetailNormals,
  bakeLayered,
  bakeLegacyTint,
  camoUv,
  collectMaterialRemaps,
  colorMaskAt,
  defaultWeaponSkin,
  KIND_MATERIAL,
  KIND_SKIN,
  KIND_SKIN_SET,
  LAYER_HASHES,
  LAYERS_MASKED_HASH,
  type LayerImage,
  type MaterialLayer,
  type MaterialLayers,
  overlay,
  PARAM_TEXTURE_TAG,
  parseLegacyTint,
  parseMaterialLayers,
  parseMaterialRemaps,
  parseShaderParams,
  parseSkin,
  TAG_MATERIAL_REMAP,
} from './layers';
import { encodePngRgb, MaterialLoader, specToOrm } from './materials';
import { KIND } from './records';

class W {
  b: number[] = [];
  private put(n: number, f: (d: DataView) => void) {
    const d = new DataView(new ArrayBuffer(n));
    f(d);
    this.b.push(...new Uint8Array(d.buffer));
    return this;
  }
  u8(...v: number[]) {
    for (const x of v) this.b.push(x & 255);
    return this;
  }
  u16(v: number) {
    return this.put(2, (d) => d.setUint16(0, v, true));
  }
  u32(v: number) {
    return this.put(4, (d) => d.setUint32(0, v >>> 0, true));
  }
  u64(v: bigint) {
    return this.put(8, (d) => d.setBigUint64(0, v, true));
  }
  f32(...v: number[]) {
    for (const x of v) this.put(4, (d) => d.setFloat32(0, x, true));
    return this;
  }
  zeros(n: number) {
    for (let i = 0; i < n; i++) this.b.push(0);
    return this;
  }
  get bytes() {
    return Uint8Array.from(this.b);
  }
}

function fakeForge(subs: { uid: bigint; kind: number; payload: Uint8Array }[]): Forge {
  const files = subs.map(
    (s) => ({ offset: 0, size: s.payload.length, nameLen: 0, name: new Uint8Array(), ...s }) as SubFile,
  );
  const at = new Map(files.map((f, i) => [f.uid, i]));
  const index = {
    forges: [{ name: 'datapc64.forge', size: 1, mtimeMs: 0 }],
    has: (uid: bigint) => at.has(uid),
    locations: (uid: bigint) =>
      at.has(uid)
        ? [{ entry: 0, forge: 0, forgeName: 'datapc64.forge', offset: 0, sub: 0, size: 0, asset: 0 }]
        : [],
    forgeIndexOf: (n: string) => (n.toLowerCase() === 'datapc64.forge' ? 0 : -1),
    d: { assetForge: Uint16Array.of(0) },
  };
  return { gameDir: '', index, reader: { readAsset: () => ({ subs: files }) } } as unknown as Forge;
}

const U = (n: number) => 0x200000000n + BigInt(n);
const remapRecord = (w: W, from: bigint, to: bigint) => w.u32(TAG_MATERIAL_REMAP).u64(from).u64(to).u32(7);
const kindPayload = (kind: number, rest: W = new W()) => new W().u32(kind).u8(...rest.b).bytes;

describe('material remap tables', () => {
  it('finds remap records at any alignment and skips null sources', () => {
    const w = new W().u8(1, 2, 3);
    remapRecord(w, U(1), U(2));
    w.u8(9);
    remapRecord(w, 0n, U(3));
    remapRecord(w, U(4), 0n);
    const r = parseMaterialRemaps(w.bytes);
    expect(r.map((x) => [x.from, x.to, x.at])).toEqual([
      [U(1), U(2), 3],
      [U(4), 0n, 3 + 24 + 1 + 24],
    ]);
  });

  it('merges container tables: first wins, sources and targets must be materials, remaps to 0 counted', () => {
    const c1 = new W();
    remapRecord(c1, U(1), U(2));
    remapRecord(c1, U(3), 0n);
    remapRecord(c1, U(5), U(2)); // source is not a material
    const c2 = new W();
    remapRecord(c2, U(1), U(4)); // already mapped by c1
    remapRecord(c2, U(6), U(7)); // target is not a material
    const mat = (uid: bigint) => ({ uid, kind: KIND_MATERIAL, payload: kindPayload(KIND_MATERIAL) });
    const forge = fakeForge([
      { uid: U(10), kind: KIND.model, payload: c1.bytes },
      { uid: U(11), kind: KIND.model, payload: c2.bytes },
      mat(U(1)),
      mat(U(2)),
      mat(U(3)),
      mat(U(4)),
      mat(U(6)),
      { uid: U(5), kind: KIND.appearance, payload: kindPayload(KIND.appearance) },
      { uid: U(7), kind: KIND.appearance, payload: kindPayload(KIND.appearance) },
    ]);
    const t = collectMaterialRemaps(forge, [U(10), U(11), U(99)]);
    expect([...t.map]).toEqual([[U(1), U(2)]]);
    expect(t.toNone).toBe(1);
  });
});

describe('default weapon skins', () => {
  const skin = (appearance: bigint, shop: bigint, rarity: number) =>
    new W()
      .u32(KIND_SKIN)
      .u32(1)
      .u64(appearance)
      .zeros(84 - 16)
      .u64(shop)
      .zeros(8)
      .u32(rarity).bytes;

  it('parses skin records (default = no shop item, rarity 0)', () => {
    expect(parseSkin(skin(U(1), 0n, 0))).toEqual({
      appearance: U(1),
      shopItem: 0n,
      rarity: 0,
      isDefault: true,
    });
    expect(parseSkin(skin(U(1), U(9), 0))?.isDefault).toBe(false);
    expect(parseSkin(skin(U(1), 0n, 3))?.isDefault).toBe(false);
    expect(parseSkin(new Uint8Array(20))).toBeUndefined();
  });

  it('takes the first set with a default skin, falling back to referenced weapon items', () => {
    const forge = fakeForge([
      // item U(1) references an empty set and a base weapon U(2)
      {
        uid: U(1),
        kind: KIND.itemWeapon,
        payload: kindPayload(KIND.itemWeapon, new W().u64(U(10)).u64(U(2))),
      },
      { uid: U(10), kind: KIND_SKIN_SET, payload: kindPayload(KIND_SKIN_SET) },
      { uid: U(2), kind: KIND.itemWeapon, payload: kindPayload(KIND.itemWeapon, new W().u64(U(11))) },
      { uid: U(11), kind: KIND_SKIN_SET, payload: kindPayload(KIND_SKIN_SET, new W().u64(U(20)).u64(U(21))) },
      { uid: U(20), kind: KIND_SKIN, payload: skin(U(30), U(99), 2) }, // shop skin
      { uid: U(21), kind: KIND_SKIN, payload: skin(U(31), 0n, 0) }, // default
      { uid: U(30), kind: KIND.appearance, payload: kindPayload(KIND.appearance, new W().u64(U(40))) },
      {
        uid: U(31),
        kind: KIND.appearance,
        payload: kindPayload(KIND.appearance, new W().u64(U(41)).u64(U(42))),
      },
      { uid: U(40), kind: KIND_MATERIAL, payload: kindPayload(KIND_MATERIAL) },
      { uid: U(41), kind: KIND_MATERIAL, payload: kindPayload(KIND_MATERIAL) },
      { uid: U(42), kind: KIND_MATERIAL, payload: kindPayload(KIND_MATERIAL) },
    ]);
    expect(defaultWeaponSkin(forge, U(1))).toEqual({
      skin: U(21),
      set: U(11),
      materials: [U(41), U(42)],
      fromItem: U(2),
    });
    expect(defaultWeaponSkin(forge, U(10))).toBeUndefined();
  });
});

// ─────────────── shader params / layers ───────────────

const param = {
  float: (w: W, hash: number, v: number) => w.u32(hash).u32(0).u16(0).u8(0x0a).zeros(5).f32(v),
  color: (w: W, hash: number, c: number[]) =>
    w
      .u32(hash)
      .u32(0)
      .u16(0)
      .u8(0x0d)
      .zeros(5)
      .f32(...c),
  texture: (w: W, hash: number, uid: bigint) =>
    w.u32(hash).u32(PARAM_TEXTURE_TAG).u16(0).u8(0x1c).zeros(5).u64(uid),
};

function layeredPayload(tints: number[][], masked: number | undefined, hashes = LAYER_HASHES): Uint8Array {
  const w = new W().u32(KIND_MATERIAL).zeros(13);
  param.float(w, 0x1234, 3);
  tints.forEach((t, i) => {
    const h = hashes[i];
    param.color(w, h.tint, [...t, 1]);
    param.texture(w, h.albedo, U(100 + i));
    param.float(w, 0x11, 12);
    param.float(w, 0x12, 14);
    param.float(w, 0x13, 0);
    param.float(w, 0x14, 0);
    param.float(w, 0x15, 0);
    param.texture(w, h.normal, U(200 + i));
    param.float(w, 0x16, 16);
  });
  if (masked !== undefined) param.float(w, LAYERS_MASKED_HASH, masked);
  return w.u8(7, 7).bytes;
}

describe('layered material params', () => {
  it('parses named params of every type and resyncs over junk', () => {
    const w = new W().u8(1, 2);
    param.float(w, 0xaa, 0.25);
    w.u8(0xff);
    param.color(w, 0xbb, [0.1, 0.2, 0.3, 1]);
    param.texture(w, 0xcc, U(5));
    const ps = parseShaderParams(w.bytes);
    expect(ps.map((p) => [p.hash, p.type])).toEqual([
      [0xaa, 'float'],
      [0xbb, 'color'],
      [0xcc, 'texture'],
    ]);
    expect(ps[0].value).toBeCloseTo(0.25);
    expect(ps[2].value).toBe(U(5));
  });

  it('parses three layer blocks (tint, albedo, tiling, detail normal) and the mask switch', () => {
    const p = layeredPayload(
      [
        [0.1, 0.1, 0.1],
        [0.5, 0.4, 0.3],
        [0.5, 0.5, 0.5],
      ],
      1,
    );
    const l = parseMaterialLayers(p);
    expect(l?.layers.length).toBe(3);
    expect(l?.masked).toBe(true);
    expect(l?.knownHashes).toBe(true);
    expect(l?.layers[1]).toMatchObject({
      albedo: U(101),
      tile: [12, 14],
      rotation: 0,
      camoGloss: 0,
      camoMetal: 0,
      normal: U(201),
      normalTile: 16,
    });
    expect(l?.layers[1].tint[0]).toBeCloseTo(0.5);
    expect(parseMaterialLayers(layeredPayload([[0.2, 0.2, 0.2]], 0))?.masked).toBe(false);
    const other = [
      { tint: 1, albedo: 2, normal: 3 },
      { tint: 4, albedo: 5, normal: 6 },
      { tint: 7, albedo: 8, normal: 9 },
    ] as unknown as typeof LAYER_HASHES;
    expect(parseMaterialLayers(layeredPayload([[1, 1, 1]], undefined, other))).toMatchObject({
      masked: true,
      knownHashes: false,
    });
    expect(parseMaterialLayers(new W().u32(KIND_MATERIAL).zeros(40).bytes)).toBeUndefined();
  });
});

const img = (w: number, h: number, px: (x: number, y: number) => number[]): LayerImage => {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) rgba.set(px(x, y), (y * w + x) * 4);
  return { rgba, width: w, height: h };
};

describe('layered bake (game shader 0x1397A32F38)', () => {
  const layers = (t: number[][]): MaterialLayer[] =>
    t.map((tint) => ({ tint: tint as [number, number, number], tile: [1, 1] as [number, number] }));
  /** Expected texel: srgb(lerp(d, overlay(camo, d), f) · tint · 2) in linear space. */
  const expected = (albedo: number, camo: number, tint: number, f = 1) => {
    const d = lin8(albedo);
    return srgb8((d + (overlay(lin8(camo), d) - d) * f) * (0.5 + (tint - 0.5) * f) * 2);
  };

  it('is linear-space ×2 tint over an overlay camo; the mid-grey placeholder camo darkens by 2 · 0.216', () => {
    const a = img(4, 2, () => [200, 120, 40, 255]);
    // left half masked R (layer 1), right half unmasked
    const mask = img(4, 2, (x) => (x < 2 ? [255, 0, 0, 255] : [0, 0, 0, 255]));
    const changed = bakeLayered(a, mask, true, layers([[0.5, 0.25, 0.1]]), [undefined]);
    expect(changed).toBeCloseTo(0.5);
    expect([...a.rgba.subarray(0, 3)]).toEqual([
      expected(200, 128, 0.5),
      expected(120, 128, 0.25),
      expected(40, 128, 0.1),
    ]);
    expect([...a.rgba.subarray(12, 15)]).toEqual([200, 120, 40]);
    expect(lin8(128) * 2).toBeCloseTo(0.4316, 3);
  });

  it('a camo of linear 0.5 under a 0.5 tint is neutral (within 0.01 linear)', () => {
    const a = img(2, 2, () => [30, 128, 230, 255]);
    const camo = img(1, 1, () => [188, 188, 188, 255]); // sRGB 188 = linear 0.503
    bakeLayered(a, undefined, false, layers([[0.5, 0.5, 0.5]]), [camo]);
    for (const [c, v] of [30, 128, 230].entries())
      expect(Math.abs(lin8(a.rgba[c]) - lin8(v))).toBeLessThan(0.01);
  });

  it('without a colour mask the albedo alpha picks the layer: round(a · 2) = 2 red, 1 green, 0 none', () => {
    const m = new Float32Array(4);
    expect([...colorMaskAt(undefined, false, 0, 0, 1, m)].slice(0, 3)).toEqual([1, 0, 0]);
    expect([...colorMaskAt(undefined, false, 0, 0, 0.5, m)].slice(0, 3)).toEqual([0, 1, 0]);
    expect([...colorMaskAt(undefined, false, 0, 0, 0.2, m)].slice(0, 3)).toEqual([0, 0, 0]);
    const a = img(3, 1, (x) => [200, 200, 200, [255, 128, 0][x]]);
    bakeLayered(
      a,
      undefined,
      false,
      layers([
        [0.25, 0.25, 0.25],
        [0.75, 0.75, 0.75],
      ]),
      [undefined, undefined],
    );
    expect([a.rgba[0], a.rgba[4], a.rgba[8]]).toEqual([
      expected(200, 128, 0.25),
      expected(200, 128, 0.75),
      200,
    ]);
  });

  it('normalises the mask by max(Σ, 1) and fades the effect by saturate(length(mask))', () => {
    const m = new Float32Array(4);
    const mask = img(1, 1, () => [255, 255, 0, 255]);
    colorMaskAt(mask, true, 0.5, 0.5, 1, m);
    expect(m[0]).toBeCloseTo(0.5);
    expect(m[1]).toBeCloseTo(0.5);
    const a = img(1, 1, () => [200, 200, 200, 255]);
    bakeLayered(
      a,
      mask,
      true,
      layers([
        [0.2, 0.2, 0.2],
        [0.6, 0.6, 0.6],
      ]),
      [undefined, undefined],
    );
    // tint 0.4 (= 0.5 · 0.2 + 0.5 · 0.6) faded by f = |(0.5, 0.5)| = 0.707
    expect(a.rgba[0]).toBe(expected(200, 128, 0.4, Math.SQRT1_2));
  });

  it('rotates the red camo before scaling it, the green and blue ones after (HLSL order)', () => {
    const l: MaterialLayer = { tint: [0.5, 0.5, 0.5], tile: [2, 1], rotation: 90 };
    const [ru, rv] = camoUv(l, 0, 0.75, 0.5);
    const [gu, gv] = camoUv(l, 1, 0.75, 0.5);
    expect([ru, rv].map((x) => +x.toFixed(6))).toEqual([1, 0.75]);
    expect([gu, gv].map((x) => +x.toFixed(6))).toEqual([0.5, 1.5]);
    expect(overlay(0.25, 0.8)).toBeCloseTo(0.4);
    expect(overlay(0.75, 0.8)).toBeCloseTo(0.9);
  });

  it('a textured camo is sampled tiled and overlaid', () => {
    const a = img(2, 1, () => [200, 200, 200, 255]);
    const camo = img(2, 1, (x) => (x ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const l: MaterialLayer[] = [{ tint: [0.5, 0.5, 0.5], tile: [1, 1] }];
    bakeLayered(a, undefined, false, l, [camo]);
    // texel centres sample the camo texel centres: black → overlay 0, white → 1 − 2 · 0 · … = 1
    expect(a.rgba[0]).toBe(0);
    expect(a.rgba[4]).toBe(255);
  });
});

describe('layer detail normals (BlendDetailMap)', () => {
  const red: MaterialLayer[] = [{ tint: [0.5, 0.5, 0.5], tile: [1, 1], normalTile: 4 }];
  const enc = (v: number) => Math.round((v * 0.5 + 0.5) * 255);

  it('on a flat base the result is the detail decoded as 2 · raw − 1', () => {
    const n = img(2, 2, () => [128, 128, 255, 255]);
    const detail = img(4, 4, () => [191, 128, 0, 255]);
    const angle = bakeDetailNormals(n, undefined, false, undefined, red, [detail]);
    const x = (191 / 255) * 2 - 1;
    const y = (128 / 255) * 2 - 1;
    const z = Math.sqrt(1 - x * x - y * y);
    for (const [c, v] of [x, y, z].entries()) expect(Math.abs(n.rgba[c] - enc(v))).toBeLessThanOrEqual(1);
    expect(angle).toBeGreaterThan(25);
  });

  it('reorients the detail onto a tilted base normal (RNM)', () => {
    const n = img(1, 1, () => [enc(0.6), 128, enc(0.8), 255]);
    const detail = img(1, 1, () => [128, 191, 0, 255]);
    bakeDetailNormals(n, undefined, false, undefined, red, [detail]);
    // t = (0.6, 0, 1.8), d = (0, −0.5, 0.866): t · dot(t, d) − d · t.z, normalised ≈ (0.52, 0.5, 0.69)
    for (const [c, v] of [0.5196, 0.5, 0.6928].entries())
      expect(Math.abs(n.rgba[c] - enc(v))).toBeLessThanOrEqual(2);
  });

  it('leaves texels without a detail layer (mask 0, or a flat 0.5 detail) untouched', () => {
    const n = img(2, 1, () => [140, 120, 250, 255]);
    const alpha = img(2, 1, (x) => [0, 0, 0, x ? 255 : 0]);
    const detail = img(1, 1, () => [200, 60, 0, 255]);
    bakeDetailNormals(n, undefined, false, alpha, red, [detail]);
    expect([...n.rgba.subarray(0, 3)]).toEqual([140, 120, 250]); // alpha 0 → no layer
    expect([...n.rgba.subarray(4, 7)]).not.toEqual([140, 120, 250]);
    // a near-flat detail (8-bit 128) moves the base by at most one step
    const flat = img(1, 1, () => [enc(0.6), 128, enc(0.8), 255]);
    bakeDetailNormals(flat, undefined, false, undefined, red, [img(1, 1, () => [128, 128, 0, 255])]);
    for (const [c, v] of [enc(0.6), 128, enc(0.8)].entries())
      expect(Math.abs(flat.rgba[c] - v)).toBeLessThanOrEqual(1);
  });
});

describe('legacy (class 15) tint', () => {
  function legacyPayload(a: number[], b: number[], sentinel = true): Uint8Array {
    const p = new Uint8Array(1351);
    const d = new DataView(p.buffer);
    const put = (o: number, v: number[]) => {
      for (const [k, x] of v.entries()) d.setFloat32(o + 4 * k, x, true);
    };
    d.setUint32(0, KIND_MATERIAL, true);
    put(170, [...a, 1]);
    put(186, [...b, 1]);
    if (sentinel) {
      put(254, [0.95, 0.15, 0.15, 1]);
      put(270, [0.15, 0.95, 0.15, 1]);
    }
    return p;
  }

  it('reads the A/B tint pair only when the layout check colours are present', () => {
    const t = parseLegacyTint(legacyPayload([0.5, 0.5, 0.5], [0.25, 0.3, 0.36]));
    expect(t?.a[0]).toBeCloseTo(0.5);
    expect(t?.b[2]).toBeCloseTo(0.36);
    expect(parseLegacyTint(legacyPayload([0.5, 0.5, 0.5], [0.2, 0.2, 0.2], false))).toBeUndefined();
    expect(parseLegacyTint(new Uint8Array(100))).toBeUndefined();
  });

  it('bakes rgb × lerp(A, B, albedo alpha)', () => {
    const a = img(2, 1, (x) => (x ? [200, 200, 200, 255] : [200, 200, 200, 0]));
    const changed = bakeLegacyTint(a, { a: [0.5, 0.5, 0.5], b: [0.25, 0.3, 0.35] });
    expect(changed).toBe(1);
    expect([...a.rgba.subarray(0, 3)]).toEqual([100, 100, 100]);
    expect([...a.rgba.subarray(4, 7)]).toEqual([50, 60, 70]);
  });
});

describe('PBR texture bakes', () => {
  it('spec (R metal, G gloss, B cavity) → glTF ORM (R occlusion, G roughness, B metal)', () => {
    // roughness = saturate(0.9 − gloss / 1.15): gloss 200 → 0.218, gloss 255 → 0.030, gloss 0 → 0.9
    expect([...specToOrm(Uint8Array.of(255, 200, 90, 17))]).toEqual([90, 56, 255, 255]);
    expect(specToOrm(Uint8Array.of(0, 255, 0, 0))[1]).toBe(8);
    expect(specToOrm(Uint8Array.of(0, 0, 0, 0))[1]).toBe(230);
  });

  it('RGB PNGs keep the colour of texels whose alpha holds a mask (no white composite)', () => {
    const rgba = Uint8Array.of(40, 50, 60, 0, 40, 50, 60, 128);
    const png = decodePng(encodePngRgb(rgba, 2, 1));
    expect([...png.rgba]).toEqual([40, 50, 60, 255, 40, 50, 60, 255]);
  });
});

// ─────────────── loader resolution ───────────────

const tex = (uid: bigint, w: number, px: number[]): TextureData => {
  const data = new Uint8Array(w * w * 4);
  for (let i = 0; i < w * w; i++) data.set(px, i * 4);
  return {
    uid,
    tier: 0,
    format: 'rgba8',
    width: w,
    height: w,
    srgb: true,
    data,
    mips: [{ byteOffset: 0, byteLength: data.length, width: w, height: w }],
  } as TextureData;
};

describe('MaterialLoader resolution', () => {
  const placeholder = U(50);
  const real = U(51);
  const maskTex = U(52);
  const textures = new Map<bigint, TextureData>([
    [placeholder, tex(placeholder, 8, [128, 128, 128, 255])],
    [real, tex(real, 128, [200, 200, 200, 255])],
    [maskTex, tex(maskTex, 128, [255, 0, 0, 255])],
  ]);
  const defs = new Map<bigint, object>([
    [U(1), { uid: U(1), albedo: placeholder, color: [1, 0, 1, 1], alphaMode: 'opaque' }], // ID material
    [U(2), { uid: U(2), albedo: real, color: [1, 1, 1, 1], alphaMode: 'opaque' }], // real
    [U(3), { uid: U(3), color: [0, 1, 0, 1], alphaMode: 'opaque' }], // weapon ID material
    [
      U(4),
      {
        uid: U(4),
        albedo: real,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
        textures: [{ role: 7, map: maskTex }],
      },
    ], // layered
  ]);
  const layered: MaterialLayers = {
    layers: [{ tint: [0.1, 0.1, 0.1], tile: [1, 1], albedo: U(60) }],
    masked: true,
    knownHashes: false,
  };
  const loader = () =>
    new MaterialLoader({} as Forge, 2, {
      readMaterial: async (_f, uid) => defs.get(uid) as never,
      readTextureMap: async (_f, uid) => textures.get(uid),
      readLayers: async (_f, uid) => (uid === U(4) ? layered : undefined),
      resolveSpec: async (_f, spec) => (spec === U(60) ? placeholder : undefined),
    });

  it('follows the part remap table, else a weapon default skin, else the slot material', async () => {
    const l = loader();
    const [viaRemap, viaSkin, idOnly] = await Promise.all([
      l.material(U(1), 'a', { remap: new Map([[U(1), U(2)]]) }),
      l.material(U(3), 'b', { skin: [U(2)] }),
      l.material(U(1), 'c'),
    ]);
    expect(viaRemap?.name).toBe(`a_${U(2).toString(16)}`);
    expect(viaRemap?.baseColorPng).toBeDefined();
    expect(viaSkin?.baseColorPng).toBeDefined();
    expect(idOnly?.baseColorPng).toBeUndefined(); // the 8×8 placeholder is never embedded
    expect(l.sources.get(U(3))).toBe('skin');
    expect(l.stats).toMatchObject({ materials: 2, remapped: 1, skinned: 1, real: 2 });
  });

  it('bakes layer tints through the role-7 mask', async () => {
    const l = loader();
    const m = await l.material(U(4), 'x');
    const png = decodePng(m?.baseColorPng as Uint8Array);
    // linear: 200 → overlay(placeholder 128, ·) · (2 · 0.1)
    const v = srgb8(overlay(lin8(128), lin8(200)) * 0.2);
    expect([...png.rgba.subarray(0, 3)]).toEqual([v, v, v]);
    expect(l.stats.layered).toBe(1);
    expect(m?.normalPng).toBeUndefined(); // no detail normal bound
  });
});
