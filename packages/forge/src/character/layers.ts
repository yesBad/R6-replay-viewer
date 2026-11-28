/**
 * Character material layers (unit 39). How an operator's real look is reached from the "ID colour"
 * materials that the mesh bindings list:
 *
 *   Bindings 0x7DFEB735 list *ID materials*: shader class 16 (layered cloth/gear) or 3 (skin) with a
 *   saturated header colour (magenta, pure green, blue…) and only empty TextureSelector records (the
 *   8×8 placeholders unit 13 dropped). They are editor slots, not looks.
 *
 *   Model containers 0x590E73FB of the appearance group carry a **material remap table**: records tagged
 *   `0x73F86CAC` = `{u32 tag, u64 idMaterial, u64 realMaterial, u32 node}` (24 B, after an internal
 *   `NN 00 F8 FB 00 00 00 00` object header). The real material is an ordinary 0x505A2021 with a full
 *   texture set: albedo (role 0, BC3 1–2 k), normal (role 1, BC5), spec (role 2, BC1: R metal,
 *   G gloss, B cavity/AO) and, on class-16 materials, a role-7 RGB **layer mask** that selects three
 *   detail layers: named shader params {tint colour, camo texture (usually the neutral 8×8 mid-grey),
 *   camo tiling / rotation / gloss / metal, detail normal + tiling} (`parseMaterialLayers`). The game's
 *   shader for them is in the data (shaderSource.ts); `bakeLayered` and `bakeDetailNormals` port it
 *   (unit 48: tint ×2 over an overlay camo in linear space, RNM detail normals). Legacy class-15
 *   materials (launch-era operators) have no named params; their tint pair sits at fixed offsets
 *   (`parseLegacyTint`). A remap to 0 exists for parts no binding uses (kept as-is).
 *
 *   Weapons: every weapon binding uses one shared ID material (0x5F82132EC, class 19, no textures). The
 *   look is a **skin**: weapon item 0x1C5C0E2D → skin sets 0x8AA20BD3 (≈194 skins each) → skin
 *   0x0D94BADC `{u32 tag, u32 1, u64 appearance, u64 name, u32 type, u64 self, …, u64 shopItem @84, …,
 *   u32 rarity @end-4}` → appearance 0x7FE5F877 → skin material. Exactly one skin per set has no shop
 *   item and rarity 0: the free **default** finish (measured on 9 operators, 24 sets).
 *
 * Pure parsers + forge lookups; no texture decoding here (see materials.ts).
 */
import type { Forge } from '../core/forge';
import { lin8, srgb8 } from './eye';
import { kindOf, readSub } from './forgeRead';
import { KIND, scanU64Refs } from './records';

/** Record tag of a material remap entry inside a model container. */
export const TAG_MATERIAL_REMAP = 0x73f86cac;
export const KIND_SKIN = 0x0d94badc;
export const KIND_SKIN_SET = 0x8aa20bd3;
export const KIND_MATERIAL = 0x505a2021;

/** Payload offset of the skin's shop-item uid (0 for the default finish). */
const SKIN_SHOP_AT = 84;
const SKIN_MIN_LEN = 96;

const dv = (p: Uint8Array) => new DataView(p.buffer, p.byteOffset, p.byteLength);

export interface MaterialRemap {
  /** ID material listed by the binding. */
  from: bigint;
  /** Real material (0 = none). */
  to: bigint;
  /** Payload offset of the tag. */
  at: number;
}

/** Remap records in a model-container payload (any alignment). */
export function parseMaterialRemaps(payload: Uint8Array): MaterialRemap[] {
  const d = dv(payload);
  const out: MaterialRemap[] = [];
  for (let o = 0; o + 20 <= payload.length; o++) {
    if (payload[o] !== 0xac || d.getUint32(o, true) !== TAG_MATERIAL_REMAP) continue;
    const from = d.getBigUint64(o + 4, true);
    const to = d.getBigUint64(o + 12, true);
    if (from === 0n || from > 0xffffffffffffffn || to > 0xffffffffffffffn) continue;
    out.push({ from, to, at: o });
    o += 19;
  }
  return out;
}

export interface RemapTable {
  /** ID material → real material (first container wins; remaps to 0 are left out). */
  map: Map<bigint, bigint>;
  /** Remap entries pointing at 0. */
  toNone: number;
}

/** Merge the remap tables of a part's model containers (validated: `from` must be a material). */
export function collectMaterialRemaps(forge: Forge, containers: readonly bigint[]): RemapTable {
  const map = new Map<bigint, bigint>();
  let toNone = 0;
  for (const c of containers) {
    const s = readSub(forge, c);
    if (!s || s.kind !== KIND.model) continue;
    for (const r of parseMaterialRemaps(s.payload)) {
      if (map.has(r.from)) continue;
      if (kindOf(forge, r.from) !== KIND_MATERIAL) continue;
      if (r.to === 0n) {
        toNone++;
        continue;
      }
      if (kindOf(forge, r.to) !== KIND_MATERIAL) continue;
      map.set(r.from, r.to);
    }
  }
  return { map, toNone };
}

export interface SkinRecord {
  appearance: bigint;
  shopItem: bigint;
  rarity: number;
  /** Free default finish: no shop item and rarity 0. */
  isDefault: boolean;
}

export function parseSkin(payload: Uint8Array): SkinRecord | undefined {
  if (payload.length < SKIN_MIN_LEN) return undefined;
  const d = dv(payload);
  if (d.getUint32(0, true) !== KIND_SKIN) return undefined;
  const appearance = d.getBigUint64(8, true);
  const shopItem = d.getBigUint64(SKIN_SHOP_AT, true);
  const rarity = d.getUint32(payload.length - 4, true);
  return { appearance, shopItem, rarity, isDefault: shopItem === 0n && rarity === 0 };
}

/** Refs in `payload` whose resource kind is `kind`, in payload order. */
function refsOfKind(forge: Forge, payload: Uint8Array, kind: number, self?: bigint): bigint[] {
  return scanU64Refs(payload, (v) => forge.index.has(v) && kindOf(forge, v) === kind, self);
}

export interface WeaponSkin {
  skin: bigint;
  set: bigint;
  /** Materials of the skin appearance, in record order. */
  materials: bigint[];
  /** Weapon item whose set held the skin (the item itself or a base weapon it references). */
  fromItem: bigint;
}

/**
 * Default finish of a weapon item: the first skin set (payload order) that holds skins → its default
 * skin → appearance materials. Items with empty sets fall back to the weapon items they reference
 * (base / parent weapons), two levels deep.
 */
export function defaultWeaponSkin(forge: Forge, itemUid: bigint, depth = 0): WeaponSkin | undefined {
  const item = readSub(forge, itemUid);
  if (!item) return undefined;
  for (const set of refsOfKind(forge, item.payload, KIND_SKIN_SET, itemUid)) {
    const sp = readSub(forge, set);
    if (!sp) continue;
    for (const sk of refsOfKind(forge, sp.payload, KIND_SKIN, set)) {
      const s = readSub(forge, sk);
      const rec = s && parseSkin(s.payload);
      if (!rec?.isDefault) continue;
      const app = readSub(forge, rec.appearance);
      if (!app || app.kind !== KIND.appearance) continue;
      const materials = refsOfKind(forge, app.payload, KIND_MATERIAL, rec.appearance);
      if (materials.length) return { skin: sk, set, materials, fromItem: itemUid };
    }
  }
  if (depth >= 2) return undefined;
  for (const w of refsOfKind(forge, item.payload, KIND.itemWeapon, itemUid)) {
    const r = defaultWeaponSkin(forge, w, depth + 1);
    if (r) return r;
  }
  return undefined;
}

// ─────────────── layered material parameters ───────────────

/** Type tag of texture-valued shader parameters. */
export const PARAM_TEXTURE_TAG = 0x8c9802ad;
const PARAM_FLOAT = 0x0a;
const PARAM_COLOR = 0x0d;
const PARAM_TEXTURE = 0x1c;
const PARAM_SIZE: Record<number, number> = { [PARAM_FLOAT]: 20, [PARAM_COLOR]: 32, [PARAM_TEXTURE]: 24 };

export interface ShaderParam {
  at: number;
  /** Name hash. */
  hash: number;
  type: 'float' | 'color' | 'texture';
  value: number | [number, number, number, number] | bigint;
}

/**
 * Named shader parameters of a material payload: `{u32 nameHash, u32 tag (0 | 0x8C9802AD for
 * textures), u16 0, u8 type, 5 × 0, value}` with type 0x0A f32, 0x0D 4 × f32 colour, 0x1C u64
 * TextureMapSpec uid. Entries are contiguous; the scan resyncs byte by byte between runs.
 */
export function parseShaderParams(p: Uint8Array): ShaderParam[] {
  const d = dv(p);
  const out: ShaderParam[] = [];
  for (let o = 0; o + 20 <= p.length; ) {
    const type = p[o + 10];
    const size = PARAM_SIZE[type];
    const tag = d.getUint32(o + 4, true);
    const hash = d.getUint32(o, true);
    let ok = !!size && o + size <= p.length && hash !== 0 && d.getUint16(o + 8, true) === 0;
    for (let k = 11; ok && k < 16; k++) if (p[o + k]) ok = false;
    if (ok) ok = type === PARAM_TEXTURE ? tag === PARAM_TEXTURE_TAG : tag === 0;
    if (!ok) {
      o++;
      continue;
    }
    if (type === PARAM_FLOAT) out.push({ at: o, hash, type: 'float', value: d.getFloat32(o + 16, true) });
    else if (type === PARAM_COLOR)
      out.push({
        at: o,
        hash,
        type: 'color',
        value: [0, 1, 2, 3].map((k) => d.getFloat32(o + 16 + k * 4, true)) as [
          number,
          number,
          number,
          number,
        ],
      });
    else out.push({ at: o, hash, type: 'texture', value: d.getBigUint64(o + 16, true) });
    o += size;
  }
  return out;
}

/**
 * One detail layer of a layered (class 16) character material, selected by a colour-mask channel
 * (names from the shader's code record: `MaskRed_Color`, `MaskRed_Camo_Texture`, …).
 */
export interface MaterialLayer {
  /** `MaskX_Color`: tint, raw shader value (0.5 = neutral; the shader multiplies by 2). */
  tint: [number, number, number];
  /** `MaskX_Camo_Texture` TextureMapSpec uid (usually the neutral 8×8 mid-grey placeholder). */
  albedo?: bigint;
  /** `MaskX_Camo_UV_Factor`, `_V`: camo tiling. */
  tile: [number, number];
  /** `MaskX_Camo_UV_Rot`: camo rotation in degrees. */
  rotation?: number;
  /** `MaskX_Camo_Gloss` / `_Metal`: camo alpha × these are added to gloss / metalness. */
  camoGloss?: number;
  camoMetal?: number;
  /** `MaskX_Detail` TextureMapSpec uid (detail normal) and `MaskX_Detail_UV_Factor`. */
  normal?: bigint;
  normalTile?: number;
}

export interface MaterialLayers {
  /** With `masked`, layer i is selected by role-7 mask channel i (R, G, B). */
  layers: MaterialLayer[];
  /**
   * Trailing switch `0x7E59E3AB` (`HasColorMask`): 1 → the role-7 mask selects the layers; 0 → the
   * albedo alpha does (`round(a · 2)`: 2 red, 1 green, 0 none; `colorMaskAt`).
   */
  masked: boolean;
  /** All three layer blocks carried the name hashes measured on Y11 operators. */
  knownHashes: boolean;
  /** Legacy (class 15) tint pair, when the material has no layer blocks (`parseLegacyTint`). */
  legacy?: LegacyTint;
}

/** Name hashes of the layer blocks (Y11S3 class-16 character shader), layer 1..3. */
export const LAYER_HASHES = [
  { tint: 0xb89d11a6, albedo: 0x5cc18d4a, normal: 0x26b0a71d },
  { tint: 0xda050c32, albedo: 0x88579d79, normal: 0xd1b0685d },
  { tint: 0x5a5f42a7, albedo: 0x9f0fceaf, normal: 0x515555d8 },
] as const;
export const LAYERS_MASKED_HASH = 0x7e59e3ab;

/**
 * Layer blocks of a layered material: each is `colour (tint), texture (camo), f32 tileU, f32 tileV,
 * f32 rotation, f32 camo gloss, f32 camo metal, texture (detail normal), f32 detail tiling`.
 * Parsed by position (colour followed by a texture opens a block) so unknown hash sets still parse.
 */
export function parseMaterialLayers(p: Uint8Array): MaterialLayers | undefined {
  const ps = parseShaderParams(p);
  const layers: MaterialLayer[] = [];
  let known = true;
  for (let i = 0; i + 1 < ps.length && layers.length < 3; i++) {
    const c = ps[i];
    if (c.type !== 'color' || ps[i + 1].type !== 'texture') continue;
    const block = ps.slice(i, i + 9);
    const floats = block.filter((x) => x.type === 'float').map((x) => x.value as number);
    const tex = block.filter((x) => x.type === 'texture');
    const col = c.value as [number, number, number, number];
    const h = LAYER_HASHES[layers.length];
    if (c.hash !== h.tint || block[1].hash !== h.albedo) known = false;
    layers.push({
      tint: [col[0], col[1], col[2]],
      albedo: tex[0]?.value as bigint | undefined,
      tile: [floats[0] ?? 1, floats[1] ?? 1],
      rotation: floats[2],
      camoGloss: floats[3],
      camoMetal: floats[4],
      normal: tex[1]?.value as bigint | undefined,
      normalTile: floats[5],
    });
    i += 8;
  }
  if (!layers.length) return undefined;
  const en = ps.find((x) => x.hash === LAYERS_MASKED_HASH && x.type === 'float');
  return {
    layers,
    masked: en ? (en.value as number) !== 0 : true,
    knownHashes: known && layers.length === 3,
  };
}

/** Neutral tint (8-bit 128). */
export const NEUTRAL_TINT = 0.5;

export interface LayerImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

const saturate = (x: number) => Math.min(1, Math.max(0, x));

/** RGBA image with float or byte texels (`scale` maps a stored value to 0..1). */
interface Texels {
  data: ArrayLike<number>;
  width: number;
  height: number;
  scale: number;
}

const texels = (img: LayerImage): Texels => ({
  data: img.rgba,
  width: img.width,
  height: img.height,
  scale: 1 / 255,
});

/** An sRGB image as linear float texels (alpha kept raw), as a GPU sampler of an sRGB texture returns them. */
function linearTexels(img: LayerImage): Texels {
  const data = new Float32Array(img.rgba.length);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = lin8(img.rgba[i]);
    data[i + 1] = lin8(img.rgba[i + 1]);
    data[i + 2] = lin8(img.rgba[i + 2]);
    data[i + 3] = img.rgba[i + 3] / 255;
  }
  return { data, width: img.width, height: img.height, scale: 1 };
}

/** Bilinear sample (texel centres at (i + 0.5) / size) with wrap or clamp addressing, into `out`. */
function sample(t: Texels, u: number, v: number, wrap: boolean, out: Float32Array): Float32Array {
  const { width: w, height: h, data } = t;
  const x = u * w - 0.5;
  const y = v * h - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const ax = (k: number) => (wrap ? ((k % w) + w) % w : k < 0 ? 0 : k >= w ? w - 1 : k);
  const ay = (k: number) => (wrap ? ((k % h) + h) % h : k < 0 ? 0 : k >= h ? h - 1 : k);
  const r0 = ay(y0) * w;
  const r1 = ay(y0 + 1) * w;
  const c0 = ax(x0);
  const c1 = ax(x0 + 1);
  const a = (r0 + c0) * 4;
  const b = (r0 + c1) * 4;
  const c = (r1 + c0) * 4;
  const d = (r1 + c1) * 4;
  for (let k = 0; k < 4; k++) {
    const top = data[a + k] + (data[b + k] - data[a + k]) * fx;
    const bot = data[c + k] + (data[d + k] - data[c + k]) * fx;
    out[k] = (top + (bot - top) * fy) * t.scale;
  }
  return out;
}

/** Bilinear sample of a byte image (0..1 per channel) into `out`. */
export function sampleBilinear(
  img: LayerImage,
  u: number,
  v: number,
  wrap: boolean,
  out: Float32Array,
): Float32Array {
  return sample(texels(img), u, v, wrap, out);
}

/**
 * Colour mask of the layered shader at one texel, normalised as the HLSL does, into `m` (R, G, B weights).
 * `hasColorMask`: the `_Map_ColorMask` texture (role 7) ÷ max(Σ, 1). Otherwise the albedo alpha picks one
 * layer, `round(a · 2)`: 2 → red, 1 → green, 0 → none.
 */
export function colorMaskAt(
  mask: LayerImage | undefined,
  hasColorMask: boolean,
  u: number,
  v: number,
  alpha: number,
  m: Float32Array,
): Float32Array {
  if (hasColorMask) {
    if (!mask) {
      m[0] = m[1] = m[2] = 0;
      return m;
    }
    sampleBilinear(mask, u, v, false, m);
    const s = Math.max(m[0] + m[1] + m[2], 1);
    m[0] /= s;
    m[1] /= s;
    m[2] /= s;
    return m;
  }
  const idx = Math.round(alpha * 2);
  m[0] = idx === 2 ? 1 : 0;
  m[1] = idx === 1 ? 1 : 0;
  m[2] = 0;
  return m;
}

/** `BlendOverlayf(base, blend)` of the layered shader. */
export const overlay = (base: number, blend: number): number =>
  base < 0.5 ? 2 * base * blend : 1 - 2 * (1 - base) * (1 - blend);

/**
 * Camo UV of layer `l` (0 red, 1 green, 2 blue) as the HLSL computes it: rotation by `UV_Rot` degrees
 * about (0.5, 0.5) with `mul(float2x2(c, −s, s, c), p)`; the red layer rotates and then scales by
 * (`UV_Factor`, `UV_Factor_V`), green and blue scale and then rotate.
 */
export function camoUv(layer: MaterialLayer, l: number, u: number, v: number): [number, number] {
  const rot = ((layer.rotation ?? 0) * Math.PI) / 180;
  const [su, sv] = layer.tile;
  const rotate = (x: number, y: number): [number, number] => {
    if (!rot) return [x, y];
    const c = Math.cos(rot);
    const s = Math.sin(rot);
    const dx = x - 0.5;
    const dy = y - 0.5;
    return [c * dx - s * dy + 0.5, s * dx + c * dy + 0.5];
  };
  if (l === 0) {
    const [x, y] = rotate(u, v);
    return [x * su, y * sv];
  }
  return rotate(u * su, v * sv);
}

/** Camo texture of a layer: decoded sRGB bytes, or the sRGB value of a flat placeholder. */
export type CamoSource = LayerImage | number | undefined;

/**
 * Layered (class 16) base colour, in place, ported from the game's shader 0x1397A32F38 (its code record,
 * docs/research/characters.md §4):
 *
 *   ColorMask (colorMaskAt);  f = saturate(length(ColorMask.rgb))
 *   tint = lerp(0.5, Σ MaskX_Color · ColorMask.x, f)
 *   camo = Σ Sample(MaskX_Camo_Texture, camoUv) · ColorMask.x
 *   Base = lerp(diffuse, BlendOverlayf(camo, diffuse), f) · tint · 2
 *
 * in linear space: the albedo and camo maps are sRGB textures (the sampler returns linear values), the
 * colours are raw parameters and the mask is linear. `albedo` holds sRGB bytes (with `hasColorMask` false
 * its alpha is the layer index); the mask is sampled bilinearly at the albedo's texel centres. A missing
 * camo source counts as the 8-bit mid-grey placeholder. Returns the fraction of texels changed by more
 * than 2/255.
 */
export function bakeLayered(
  albedo: LayerImage,
  mask: LayerImage | undefined,
  hasColorMask: boolean,
  layers: readonly MaterialLayer[],
  camo: readonly CamoSource[],
): number {
  const { width: w, height: h, rgba } = albedo;
  const m = new Float32Array(4);
  const s = new Float32Array(4);
  const tint = new Float32Array(3);
  const cam = new Float32Array(3);
  // flat camo (a value, a 1×1 image or none = mid grey) → one linear colour; textures → linear texels
  const flat = (c: CamoSource): number[] | undefined => {
    if (c === undefined) return [lin8(128), lin8(128), lin8(128)];
    if (typeof c === 'number') return Array(3).fill(lin8(Math.round(saturate(c) * 255)));
    return c.width * c.height === 1 ? [lin8(c.rgba[0]), lin8(c.rgba[1]), lin8(c.rgba[2])] : undefined;
  };
  const camoFlat = camo.map(flat);
  const mid = flat(undefined) as number[];
  const camoT = camo.map((c, i) =>
    c && typeof c === 'object' && !camoFlat[i] ? linearTexels(c) : undefined,
  );
  let changed = 0;
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const o = (y * w + x) * 4;
      colorMaskAt(mask, hasColorMask, u, v, rgba[o + 3] / 255, m);
      const f = saturate(Math.hypot(m[0], m[1], m[2]));
      if (f < 1e-4) continue;
      tint[0] = tint[1] = tint[2] = 0;
      cam[0] = cam[1] = cam[2] = 0;
      for (let l = 0; l < 3; l++) {
        const wl = m[l];
        const layer = layers[l];
        if (!wl || !layer) continue;
        for (let c = 0; c < 3; c++) tint[c] += layer.tint[c] * wl;
        const t = camoT[l];
        if (t) {
          const [cu, cv] = camoUv(layer, l, u, v);
          sample(t, cu, cv, true, s);
          for (let c = 0; c < 3; c++) cam[c] += s[c] * wl;
        } else {
          const k = camoFlat[l] ?? mid;
          for (let c = 0; c < 3; c++) cam[c] += k[c] * wl;
        }
      }
      let diff = 0;
      for (let c = 0; c < 3; c++) {
        const d = lin8(rgba[o + c]);
        const t = 0.5 + (tint[c] - 0.5) * f;
        const out = srgb8((d + (overlay(cam[c], d) - d) * f) * t * 2);
        diff = Math.max(diff, Math.abs(out - rgba[o + c]));
        rgba[o + c] = out;
      }
      if (diff > 2) changed++;
    }
  }
  return changed / (w * h);
}

/**
 * Layer detail normals, in place, ported from the same shader:
 *
 *   detail = lerp(lerp(lerp(0.5, Sample(MaskRed_Detail, UV · MaskRed_Detail_UV_Factor).rg, m.r), …green, m.g), …blue, m.b)
 *   BlendDetailMap(n, detail): t = n + (0, 0, 1);  d.xy = 1 − 2 · detail, d.z = sqrt(1 − saturate(|d.xy|²))
 *                              n' = normalize(t · dot(t, d) − d · t.z)
 *
 * i.e. reoriented normal mapping (the xy negation is part of that formulation: on a flat base the result
 * is the detail decoded as 2 · raw − 1). `normal` holds the base normal as bytes (xyz · 0.5 + 0.5, the
 * glTF encoding). `alpha` is the albedo (its alpha is the layer index when `hasColorMask` is false).
 * Details wrap; the mask clamps. Returns the mean angle (degrees) the detail turned the normals by, over
 * all texels.
 */
export function bakeDetailNormals(
  normal: LayerImage,
  mask: LayerImage | undefined,
  hasColorMask: boolean,
  alpha: LayerImage | undefined,
  layers: readonly MaterialLayer[],
  details: readonly (LayerImage | undefined)[],
): number {
  const { width: w, height: h, rgba } = normal;
  const m = new Float32Array(4);
  const s = new Float32Array(4);
  const detT = details.map((d) => (d ? texels(d) : undefined));
  const alphaT = alpha && texels(alpha);
  let sum = 0;
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const o = (y * w + x) * 4;
      const a = alphaT ? sample(alphaT, u, v, false, s)[3] : 1;
      colorMaskAt(mask, hasColorMask, u, v, a, m);
      let dx = 0.5;
      let dy = 0.5;
      for (let l = 0; l < 3; l++) {
        const wl = m[l];
        const t = detT[l];
        if (!wl || !t) continue;
        const k = layers[l]?.normalTile ?? 1;
        sample(t, u * k, v * k, true, s);
        dx += (s[0] - dx) * wl;
        dy += (s[1] - dy) * wl;
      }
      if (Math.abs(dx - 0.5) < 1e-4 && Math.abs(dy - 0.5) < 1e-4) continue;
      let nx = (rgba[o] / 255) * 2 - 1;
      let ny = (rgba[o + 1] / 255) * 2 - 1;
      let nz = (rgba[o + 2] / 255) * 2 - 1;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl;
      ny /= nl;
      nz /= nl;
      const tz = nz + 1;
      const ux = 1 - 2 * dx;
      const uy = 1 - 2 * dy;
      const uz = Math.sqrt(1 - saturate(ux * ux + uy * uy));
      const dot = nx * ux + ny * uy + tz * uz;
      let rx = nx * dot - ux * tz;
      let ry = ny * dot - uy * tz;
      let rz = tz * dot - uz * tz;
      const rl = Math.hypot(rx, ry, rz) || 1;
      rx /= rl;
      ry /= rl;
      rz /= rl;
      sum += (Math.acos(Math.min(1, Math.max(-1, rx * nx + ry * ny + rz * nz))) * 180) / Math.PI;
      rgba[o] = Math.round((rx * 0.5 + 0.5) * 255);
      rgba[o + 1] = Math.round((ry * 0.5 + 0.5) * 255);
      rgba[o + 2] = Math.round((rz * 0.5 + 0.5) * 255);
    }
  }
  return sum / (w * h);
}

/**
 * Tint pair of a legacy (class 15, launch-era) character material: no named shader params, a fixed
 * layout (1351 bytes on every one measured) with two colours, A at payload offset 170 and B at 186
 * (f32 RGBA, alpha 1), and constant editor colours (0.95, 0.15, 0.15, 1) at 254 and (0.15, 0.95, 0.15, 1)
 * at 270 that we use as a layout check. The albedo alpha selects between them (`bakeLegacyTint`).
 * Measured: Mute's suit B = (0.25, 0.30, 0.36) navy (his art is navy); every Blitz material A = B = 0.5.
 */
export interface LegacyTint {
  a: [number, number, number];
  b: [number, number, number];
}

const LEGACY_A = 170;
const LEGACY_B = 186;
const LEGACY_CHECK = [
  { at: 254, v: [0.95, 0.15, 0.15, 1] },
  { at: 270, v: [0.15, 0.95, 0.15, 1] },
] as const;

export function parseLegacyTint(p: Uint8Array): LegacyTint | undefined {
  if (p.length < 290) return undefined;
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const f = (o: number) => d.getFloat32(o, true);
  for (const c of LEGACY_CHECK)
    for (let k = 0; k < 4; k++) if (Math.abs(f(c.at + 4 * k) - c.v[k]) > 1e-3) return undefined;
  const col = (o: number): [number, number, number] | undefined => {
    const v: [number, number, number] = [f(o), f(o + 4), f(o + 8)];
    return Math.abs(f(o + 12) - 1) < 1e-3 && v.every((x) => x >= 0 && x <= 1) ? v : undefined;
  };
  const a = col(LEGACY_A);
  const b = col(LEGACY_B);
  return a && b ? { a, b } : undefined;
}

/**
 * Bake a legacy tint into an albedo (sRGB bytes, in place): rgb × lerp(A, B, albedo alpha). A plain
 * multiply (not the ×2 of the layered materials): Blitz's materials all carry A = B = 0.5 and his art is
 * near-black, Mute's suit (alpha 1) carries navy B and his art is dark navy. Our reading of the data, not a
 * decoded shader. Returns the fraction of texels changed by more than 2/255.
 */
export function bakeLegacyTint(albedo: LayerImage, tint: LegacyTint): number {
  const { rgba, width, height } = albedo;
  let changed = 0;
  for (let i = 0; i < width * height * 4; i += 4) {
    const t = rgba[i + 3] / 255;
    let diff = 0;
    for (let c = 0; c < 3; c++) {
      const v = Math.round(rgba[i + c] * (tint.a[c] + (tint.b[c] - tint.a[c]) * t));
      diff = Math.max(diff, Math.abs(v - rgba[i + c]));
      rgba[i + c] = v;
    }
    if (diff > 2) changed++;
  }
  return changed / (width * height);
}
