/**
 * MaterialDef (unit 11, extended by unit 37) → MapMaterial. Shading hints become explicit render state
 * so the renderer doesn't have to interpret them:
 *   decal            → single-sided, no depth write, polygon offset, blended (unless alpha-tested)
 *   glass            → blended at colour alpha 0.35 (unless the material sets its own alpha < 1)
 *   albedoFromEmissive → the emissive map doubles as albedo
 * Unit 37 adds the surface description of the anchored material layout (material/layout.ts): the spec
 * pack meaning, main-layer UV transform, the second (vertex-painted) layer with its height blend, tint
 * mask + tints (material defaults or a per-instance tint set → `tintedVariant`), emissive mask /
 * colour / intensity and the detail normal map. Colours are stored as sRGB picks and converted to the
 * contract's linear RGB here.
 * The optional MaterialDef fields are read defensively, so this works against both the frozen contract
 * and the extended one.
 * Material uids come from the placement (unit 09's per-instance overrides), never from the mesh
 * wrapper's placeholder ("OVERRIDE ME") materials.
 */
import type { MapMaterial, MapTexture, MapUvTransform } from '@r6/shared';
import type { MaterialDef } from '../contracts';
import { isNeutralTint, srgbToLinear, type TintSet, tintFactor, tintKey } from '../material/tints';

/**
 * Version of the MaterialDef → MapMaterial mapping (unit 37). Caches built by an older mapping lack
 * layers / tints / UV transforms and must be rebuilt: fold it into the MapScene build version. 3: header
 * blend codes (unit 53). 5: scene-referred emissive strength (unit 66). 6: baked scene emission (unit 69).
 */
export const MAP_MATERIAL_VERSION = 6;

/** Optional MaterialDef fields from units 11 / 37 (absent from the frozen contract). */
interface MaterialDefExtra {
  /** ShaderDefines class (unit 11). */
  shaderClass?: unknown;
  /** TextureMap uid (or, defensively, a linear RGB colour). */
  emissive?: unknown;
  /** sRGB RGB (unit 37) */
  emissiveColor?: unknown;
  emissiveStrength?: unknown;
  /** Unit 65: the emissive header weight A0−53 (MapMaterial.emissiveScene). */
  emissiveScene?: unknown;
  /** Unit 66: the emissive header scene factor A0−45 (× strength × weight = MapMaterial.emissiveSceneStrength). */
  emissiveSceneFactor?: unknown;
  emissiveMask?: unknown;
  detail?: unknown;
  detailNormal?: unknown;
  detailTiling?: unknown;
  albedoFromEmissive?: unknown;
  height?: unknown;
  heightInAlpha?: unknown;
  uv?: unknown;
  layer2?: unknown;
  blend?: unknown;
  defaultTints?: unknown;
  shaderFlags?: unknown;
  specPacking?: unknown;
  /** Raw material header byte 33 (mapscene source, unit 53): see `BLENDED_CODES`. */
  blendCode?: unknown;
}

/**
 * Header blend codes that make an otherwise opaque material alpha-blended (unit 53). Byte 33 is 0 on
 * every ordinary surface (989 of 1,169 Villa materials) and set only on see-through cards: 4 on
 * Villa's distant-hill / haze strips (albedo alpha = hill silhouette and haze; rendered opaque they were
 * the white slabs over the outer terrain, casting 100 m shadows under the 4° sun), light-glow cards, some
 * decals and one glass; 10 on a glow card sharing a code-4 card's texture. Read from where the codes
 * occur on three maps (Villa, Outback, Calypso), not a decoded enum. Code 1 (glass) is blended by its
 * shader class already; code 6 (Calypso's gradient light cards, alpha 1, black = no light) looks
 * additive and is left opaque (no additive mode in the contract).
 */
export const BLENDED_CODES: ReadonlySet<number> = new Set([4, 10]);

export const GLASS_ALPHA = 0.35;
export const DECAL_POLYGON_OFFSET: [number, number] = [-1, -4];
/**
 * Emissive strength that maps to intensity 1: 24/1024, the most common value on lit screens and signs.
 * Stored strengths are 6·2^k/1024 (0.0059 … 24); intensity = strength / reference, capped at 16 (light
 * fixtures saturate under tone mapping anyway). The absolute scale is an estimate (unit 37 report).
 */
export const EMISSIVE_REFERENCE = 24 / 1024;
export const EMISSIVE_MAX_INTENSITY = 16;

/** Top-level MapMaterial texture fields (all texture ids). */
export type TextureKey =
  | 'albedo'
  | 'normal'
  | 'spec'
  | 'mask'
  | 'emissive'
  | 'detail'
  | 'height'
  | 'emissiveMask'
  | 'detailNormal';
export const TEXTURE_KEYS: TextureKey[] = [
  'albedo',
  'normal',
  'spec',
  'mask',
  'emissive',
  'detail',
  'height',
  'emissiveMask',
  'detailNormal',
];
/** MapTexture role of each texture field. */
const KEY_ROLE: Record<TextureKey, NonNullable<MapTexture['role']>> = {
  albedo: 'albedo',
  normal: 'normal',
  spec: 'spec',
  mask: 'mask',
  emissive: 'emissive',
  detail: 'detail',
  height: 'other',
  emissiveMask: 'mask',
  detailNormal: 'normal',
};
const LAYER_KEYS = ['albedo', 'normal', 'spec', 'height'] as const;
const ALPHA_MODES: MapMaterial['alphaMode'][] = ['opaque', 'mask', 'blend'];

function texUid(v: unknown): bigint | undefined {
  return typeof v === 'bigint' && v !== 0n ? v : undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Texture uids a material references, with the MapTexture role each one is used in. */
export function materialTextures(def: MaterialDef): [NonNullable<MapTexture['role']>, bigint][] {
  const x = def as MaterialDef & MaterialDefExtra;
  const out: [NonNullable<MapTexture['role']>, bigint][] = [];
  for (const k of TEXTURE_KEYS) {
    const u = texUid(x[k]);
    if (u !== undefined) out.push([KEY_ROLE[k], u]);
  }
  if (isObj(x.layer2))
    for (const k of LAYER_KEYS) {
      const u = texUid(x.layer2[k]);
      if (u !== undefined) out.push([KEY_ROLE[k], u]);
    }
  return out;
}

/**
 * Shader classes used only by engine helper volumes: always untextured, on closed double-faced meshes
 * (room / zone volumes about 10 cm above walkable floors, tall zone boxes). Found on every corpus map
 * by the first-person accuracy harness (scripts/accuracy): drawn, they show as white boxes over the
 * floors and block lines of sight that players actually shot through.
 */
export const HELPER_SHADER_CLASSES: ReadonlySet<number> = new Set([7, 21]);

/**
 * True for materials of geometry the game never draws: an untextured helper-class shader, or an
 * untextured standard (class 0) material in pure debug red (closed blocker volumes in doorways and
 * windows). Emissive, glass, decal and light materials are never helpers.
 */
export function isHelperMaterial(def: MaterialDef): boolean {
  if (materialTextures(def).length) return false;
  const x = def as MaterialDef & MaterialDefExtra;
  if (def.hint || x.emissiveColor !== undefined || x.emissive !== undefined) return false;
  const cls = typeof x.shaderClass === 'number' ? x.shaderClass : undefined;
  if (cls !== undefined && HELPER_SHADER_CLASSES.has(cls)) return true;
  const c = cleanColor(def.color);
  return cls === 0 && c[0] === 1 && c[1] === 0 && c[2] === 0;
}

export function cleanColor(c: unknown): [number, number, number, number] {
  return Array.isArray(c) && c.length >= 4 && c.slice(0, 4).every((v) => Number.isFinite(v))
    ? [c[0], c[1], c[2], c[3]]
    : [1, 1, 1, 1];
}

function rgb(v: unknown): [number, number, number] | undefined {
  return Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every((n) => Number.isFinite(n) && n >= 0)
    ? [v[0], v[1], v[2]]
    : undefined;
}

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const linear3 = (c: [number, number, number]): [number, number, number] => [
  round4(srgbToLinear(c[0])),
  round4(srgbToLinear(c[1])),
  round4(srgbToLinear(c[2])),
];

function pair(v: unknown, def: number): [number, number] {
  return Array.isArray(v) && v.length >= 2 && Number.isFinite(v[0]) && Number.isFinite(v[1])
    ? [v[0], v[1]]
    : [def, def];
}

/** UvTransform (layout.ts) → contract transform; undefined for identity / garbage. */
function uvTransform(v: unknown): MapUvTransform | undefined {
  if (!isObj(v)) return undefined;
  const scale = pair(v.scale, 1);
  const offset = pair(v.offset, 0);
  if (scale[0] === 1 && scale[1] === 1 && offset[0] === 0 && offset[1] === 0) return undefined;
  return { scale, offset };
}

function tintSet(v: unknown): TintSet | undefined {
  return Array.isArray(v) && v.length && v.every((c) => Array.isArray(c) && c.length >= 3)
    ? (v as TintSet)
    : undefined;
}

/** Tint multipliers (tint 0 / 1 for the main layer by the mask, tint 2 for layer 2); undefined when neutral. */
function tintFactors(set: TintSet | undefined): [number, number, number][] | undefined {
  if (!set?.length) return undefined;
  const used = set.slice(0, 3);
  if (isNeutralTint(used)) return undefined;
  return used.map((c) => tintFactor(c));
}

/** True when instance tints apply to this material (tintable shader, or shader flags unknown). */
export function isTintable(def: MaterialDef): boolean {
  const f = (def as MaterialDef & MaterialDefExtra).shaderFlags;
  return !isObj(f) || f.tintable !== false;
}

export function toMapMaterial(
  id: number,
  uid: bigint,
  def: MaterialDef,
  textureId: (uid: bigint) => number | undefined,
  /** Per-instance tint set (sRGB RGBA × 4) replacing the material defaults. */
  tints?: TintSet,
): MapMaterial {
  const x = def as MaterialDef & MaterialDefExtra;
  const unit37 = x.specPacking === 'r6';
  const c = cleanColor(def.color);
  const mm: MapMaterial = {
    id,
    uid: uid.toString(),
    // unit-37 materials store sRGB picks; legacy defs are passed through unchanged
    color: unit37 ? [...linear3([c[0], c[1], c[2]]), c[3]] : c,
    alphaMode: ALPHA_MODES.includes(def.alphaMode) ? def.alphaMode : 'opaque',
  };
  if (mm.alphaMode === 'opaque' && typeof x.blendCode === 'number' && BLENDED_CODES.has(x.blendCode))
    mm.alphaMode = 'blend';
  for (const k of TEXTURE_KEYS) {
    const u = texUid(x[k]);
    const t = u !== undefined ? textureId(u) : undefined;
    if (t !== undefined) mm[k] = t;
  }
  if (x.albedoFromEmissive === true && mm.emissive !== undefined) mm.albedo = mm.emissive;
  const ec = rgb(x.emissiveColor) ?? rgb(x.emissive);
  if (ec) mm.emissiveColor = unit37 ? linear3(ec) : ec;
  if (typeof x.emissiveStrength === 'number' && Number.isFinite(x.emissiveStrength)) {
    mm.emissiveIntensity = round4(
      Math.min(EMISSIVE_MAX_INTENSITY, Math.max(0, x.emissiveStrength / EMISSIVE_REFERENCE)),
    );
    // unit 65: the strength as stored and the header weight A0−53 (the renderer applies K and the exposure)
    mm.emissiveStrength = Number(Math.max(0, x.emissiveStrength).toPrecision(6));
    if (typeof x.emissiveScene === 'number' && Number.isFinite(x.emissiveScene))
      mm.emissiveScene = round4(Math.min(1, Math.max(0, x.emissiveScene)));
    // unit 66: the scene-referred share is weight × scene factor (A0−45); absent where it is 0
    const f = x.emissiveSceneFactor;
    const scene =
      (mm.emissiveScene ?? 0) * (typeof f === 'number' && Number.isFinite(f) ? Math.max(0, f) : 0);
    if (scene > 0) mm.emissiveSceneStrength = Number((mm.emissiveStrength * scene).toPrecision(6));
  }
  if (mm.detailNormal !== undefined) {
    const s = typeof x.detailTiling === 'number' && x.detailTiling > 0 ? x.detailTiling : 1;
    mm.detailNormalScale = s;
  }
  if (unit37) {
    if (mm.spec !== undefined) mm.specPacking = 'r6';
    const uv = uvTransform(x.uv);
    if (uv) mm.uv = uv;
    if (isObj(x.layer2)) {
      const l = x.layer2;
      const layer: NonNullable<MapMaterial['layer2']> = {};
      for (const k of LAYER_KEYS) {
        const u = texUid(l[k]);
        const t = u !== undefined ? textureId(u) : undefined;
        if (t !== undefined) layer[k] = t;
      }
      const luv = uvTransform(l.uv);
      if (luv) layer.uv = luv;
      if (l.heightInAlpha === true && layer.height === undefined && layer.albedo !== undefined)
        layer.heightInAlpha = true;
      if (layer.albedo !== undefined || layer.normal !== undefined || layer.spec !== undefined) {
        mm.layer2 = layer;
        if (x.heightInAlpha === true && mm.height === undefined && mm.albedo !== undefined)
          mm.heightInAlpha = true;
        const b: Record<string, unknown> = isObj(x.blend) ? x.blend : {};
        const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? round4(v) : d);
        mm.blend = { sharpness: n(b.sharpness, 1), bias: n(b.bias, 0), scale: n(b.scale, 1) };
      } else delete mm.height;
    } else delete mm.height;
    if (isTintable(def)) {
      const f = tintFactors(tints ?? tintSet(x.defaultTints));
      if (f) mm.tints = f;
    }
  }
  if (def.alphaCutoff !== undefined && Number.isFinite(def.alphaCutoff))
    mm.alphaCutoff = Math.max(0, Math.min(1, def.alphaCutoff));
  if (def.doubleSided) mm.doubleSided = true;
  if (typeof def.hint === 'string' && def.hint) mm.hint = def.hint;
  switch (mm.hint?.toLowerCase()) {
    case 'decal':
      delete mm.doubleSided;
      mm.depthWrite = false;
      mm.polygonOffset = [...DECAL_POLYGON_OFFSET];
      if (mm.alphaMode === 'opaque') mm.alphaMode = 'blend';
      break;
    case 'glass':
      mm.alphaMode = 'blend';
      if (mm.color[3] >= 1) mm.color[3] = GLASS_ALPHA;
      break;
  }
  return mm;
}

/**
 * Variant of `base` (built by `toMapMaterial` from `def`) for one instance's tint set; undefined when
 * the tints change nothing (shader not tintable, or neutral and equal to the base). The caller assigns
 * the id and dedupes by `${base.id}|${tintKey(set)}`.
 */
export function tintedVariant(
  base: MapMaterial,
  def: MaterialDef,
  set: TintSet,
  textureId: (uid: bigint) => number | undefined,
): MapMaterial | undefined {
  if (!isTintable(def) || (def as MaterialDef & MaterialDefExtra).specPacking !== 'r6') return undefined;
  const v = toMapMaterial(base.id, BigInt(base.uid ?? '0'), def, textureId, set);
  if (JSON.stringify(v.tints) === JSON.stringify(base.tints)) return undefined;
  return v;
}

export { tintKey };
