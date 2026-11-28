/**
 * MaterialDef (unit 11) → MapMaterial. Shading hints become explicit render state so the renderer
 * doesn't have to interpret them:
 *   decal            → single-sided, no depth write, polygon offset, blended (unless alpha-tested)
 *   glass            → blended at colour alpha 0.35 (unless the material sets its own alpha < 1)
 *   albedoFromEmissive → the emissive map doubles as albedo
 * The optional MaterialDef fields unit 11 adds (`emissive`, `detail`, `albedoFromEmissive`) are read
 * defensively, so this works against both the current contract and the extended one.
 * Material uids come from the placement (unit 09's per-instance overrides), never from the mesh
 * wrapper's placeholder ("OVERRIDE ME") materials.
 */
import type { MapMaterial, MapTexture } from '@r6/shared';
import type { MaterialDef } from '../contracts';

/** Optional MaterialDef fields from unit 11 (absent from the current contract). */
interface MaterialDefExtra {
  /** ShaderDefines class (unit 11). */
  shaderClass?: unknown;
  /** TextureMap uid (or, defensively, a linear RGB colour). */
  emissive?: unknown;
  emissiveColor?: unknown;
  detail?: unknown;
  albedoFromEmissive?: unknown;
}

export const GLASS_ALPHA = 0.35;
export const DECAL_POLYGON_OFFSET: [number, number] = [-1, -4];

/** Material texture slots; each is also the MapTexture role of the texture it points at. */
export type TextureKey = 'albedo' | 'normal' | 'spec' | 'mask' | 'emissive' | 'detail';
export const TEXTURE_KEYS: TextureKey[] = ['albedo', 'normal', 'spec', 'mask', 'emissive', 'detail'];
const ALPHA_MODES: MapMaterial['alphaMode'][] = ['opaque', 'mask', 'blend'];

function texUid(v: unknown): bigint | undefined {
  return typeof v === 'bigint' && v !== 0n ? v : undefined;
}

/** Texture uids a material references, with the slot (= role) each one is used in. */
export function materialTextures(def: MaterialDef): [TextureKey & MapTexture['role'], bigint][] {
  const x = def as MaterialDef & MaterialDefExtra;
  const out: [TextureKey, bigint][] = [];
  for (const k of TEXTURE_KEYS) {
    const u = texUid(x[k]);
    if (u !== undefined) out.push([k, u]);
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

export function toMapMaterial(
  id: number,
  uid: bigint,
  def: MaterialDef,
  textureId: (uid: bigint) => number | undefined,
): MapMaterial {
  const x = def as MaterialDef & MaterialDefExtra;
  const mm: MapMaterial = {
    id,
    uid: uid.toString(),
    color: cleanColor(def.color),
    alphaMode: ALPHA_MODES.includes(def.alphaMode) ? def.alphaMode : 'opaque',
  };
  for (const [k, u] of materialTextures(def)) {
    const t = textureId(u);
    if (t !== undefined) mm[k] = t;
  }
  if (x.albedoFromEmissive === true && mm.emissive !== undefined) mm.albedo = mm.emissive;
  const ec = rgb(x.emissiveColor) ?? rgb(x.emissive);
  if (ec) mm.emissiveColor = ec;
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
