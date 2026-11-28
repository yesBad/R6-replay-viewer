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
 *   detail layers: named shader params {tint colour, layer albedo (usually the neutral 8×8 mid-grey),
 *   tiling, detail normal} (`parseMaterialLayers`). The tints recolour the masked regions (black
 *   uniform, tan gloves…) and are baked into the base colour (`bakeLayerTints`). Legacy class-15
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

/** One detail layer of a layered (class 16) character material, selected by a role-7 mask channel. */
export interface MaterialLayer {
  /** Tint, 8-bit colour-picker value 0..1 (0.5 / 0.502 = neutral). */
  tint: [number, number, number];
  /** Layer albedo TextureMapSpec uid (usually the neutral 8×8 mid-grey placeholder). */
  albedo?: bigint;
  /** Layer albedo UV tiling. */
  tile: [number, number];
  /** Detail normal TextureMapSpec uid and its tiling (not baked). */
  normal?: bigint;
  normalTile?: number;
}

export interface MaterialLayers {
  /** With `masked`, layer i is selected by role-7 mask channel i (R, G, B). */
  layers: MaterialLayer[];
  /**
   * Trailing switch `0x7E59E3AB`: 1 → the role-7 mask selects the layers; 0 → layer 1 covers the
   * whole surface (materials without a mask, whose layer-1 albedo is the base albedo itself, e.g. Ash).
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
 * Layer blocks of a layered material: each is `colour (tint), texture (albedo), f32 tileU, f32 tileV,
 * 3 × f32 (offset / rotation, 0 on every material seen), texture (detail normal), f32 normal tiling`.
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

/**
 * Bake the layer tints into an albedo (sRGB bytes, in place). Per texel, with mask weights w1..w3 =
 * R, G, B / 255 (no mask: w1 = 1) and w0 = 1 − Σw (clamped): factor = w0 + Σ wᵢ · (2·tintᵢ) ·
 * (2·layerAlbedoᵢ(uv·tileᵢ)), so a neutral 128 tint over the mid-grey placeholder leaves the texel
 * unchanged. Pass 0.5 as the layer albedo of a layer that reuses the base albedo. The blend (×2 multiply
 * in display space) is our reading of the data — tinted regions hold neutral ~50 % grey detail and the
 * results match the operators' full-body art — not a decoded shader. Returns the fraction of texels
 * changed by more than 2/255.
 */
export function bakeLayerTints(
  albedo: LayerImage,
  mask: LayerImage | undefined,
  layers: MaterialLayer[],
  layerAlbedo: (LayerImage | number | undefined)[],
): number {
  const { width: w, height: h, rgba } = albedo;
  const f = new Float32Array(3);
  let changed = 0;
  const whole = [1, 0, 0];
  for (let y = 0; y < h; y++) {
    const my = mask ? Math.min(mask.height - 1, Math.floor(((y + 0.5) * mask.height) / h)) : 0;
    for (let x = 0; x < w; x++) {
      let wts = whole;
      if (mask) {
        const mx = Math.min(mask.width - 1, Math.floor(((x + 0.5) * mask.width) / w));
        const mi = (my * mask.width + mx) * 4;
        wts = [mask.rgba[mi] / 255, mask.rgba[mi + 1] / 255, mask.rgba[mi + 2] / 255];
      }
      const sum = wts[0] + wts[1] + wts[2];
      if (sum < 1e-3) continue;
      const norm = sum > 1 ? 1 / sum : 1;
      const w0 = Math.max(0, 1 - sum);
      f[0] = f[1] = f[2] = w0;
      for (let l = 0; l < 3; l++) {
        const wl = wts[l] * norm;
        const layer = layers[l];
        if (!wl) continue;
        if (!layer) {
          f[0] += wl;
          f[1] += wl;
          f[2] += wl;
          continue;
        }
        const la = layerAlbedo[l];
        for (let c = 0; c < 3; c++) {
          let a = NEUTRAL_TINT;
          if (typeof la === 'number') a = la;
          else if (la) {
            const u = ((x + 0.5) / w) * layer.tile[0];
            const v = ((y + 0.5) / h) * layer.tile[1];
            const tx = Math.floor((u - Math.floor(u)) * la.width) % la.width;
            const ty = Math.floor((v - Math.floor(v)) * la.height) % la.height;
            a = la.rgba[(ty * la.width + tx) * 4 + c] / 255;
          }
          f[c] += wl * 2 * layer.tint[c] * 2 * a;
        }
      }
      const o = (y * w + x) * 4;
      let diff = 0;
      for (let c = 0; c < 3; c++) {
        const v = Math.min(255, Math.max(0, Math.round(rgba[o + c] * f[c])));
        diff = Math.max(diff, Math.abs(v - rgba[o + c]));
        rgba[o + c] = v;
      }
      if (diff > 2) changed++;
    }
  }
  return changed / (w * h);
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
