/**
 * Material 0x505A2021 → MaterialDef: texture refs by role (via TextureSelector records and header
 * spec refs → TextureMapSpec role → TextureMap uid), base colour, alpha mode, double-sided, hint.
 */
import type { MaterialDef } from '../contracts';
import {
  findSelectorRecords,
  headerRefCandidates,
  KIND_MATERIAL,
  KIND_SHADER_DEFINES,
  KIND_TEXTURE_SPEC,
  parseMaterialHeader,
  parseShaderDefines,
  parseTextureSpec,
  ROLE,
  SHADER_CLASS,
  type TextureSpec,
} from './layout';
import type { ResourceSource } from './source';

/** One resolved texture reference of a material. */
export interface MaterialTextureRef {
  role: number;
  /** TextureMap uid (0x07CA0C90). */
  map: bigint;
  /** TextureMapSpec uid (0x87CE3D94). */
  spec: bigint;
  /** 'record' = TextureSelector record (layer/slot set); 'header' = spec ref outside the records. */
  source: 'record' | 'header';
  layer?: number;
  slot?: number;
}

// Additive, local extension of the frozen MaterialDef (contracts.ts): extra optional fields.
declare module '../contracts' {
  interface MaterialDef {
    /** Emissive TextureMap uid (screens, signs, light panels). */
    emissive?: bigint;
    /** Detail TextureMap uid (role 3 in a selector record). */
    detail?: bigint;
    /** ShaderDefines uid (0xD01611C7) and its class (0 standard, 5 decal, 18 glass, 19 lights …). */
    shader?: bigint;
    shaderClass?: number;
    /** True when `albedo` is the emissive map (material has no role-0 texture). */
    albedoFromEmissive?: boolean;
    /** Every resolved texture reference (all layers), for debugging and custom shading. */
    textures?: MaterialTextureRef[];
  }
}

/** Opacity applied to glass (class 18) materials whose colour alpha is 1 — renderers have no glass shader. */
export const GLASS_OPACITY = 0.35;

function resolveSpec(src: ResourceSource, uid: bigint): TextureSpec | undefined {
  const r = src.read(uid, KIND_TEXTURE_SPEC);
  const spec = r && parseTextureSpec(r.payload);
  if (!spec) return undefined;
  if (src.has(spec.map)) return spec;
  return undefined;
}

/** Order: layer-0 records, other record layers (ascending), header refs. */
function pick(
  refs: MaterialTextureRef[],
  role: number,
  from?: 'record' | 'header',
): MaterialTextureRef | undefined {
  let best: MaterialTextureRef | undefined;
  const rank = (r: MaterialTextureRef) => (r.source === 'record' ? (r.layer ?? 0) : 1000);
  for (const r of refs) {
    if (r.role !== role || (from && r.source !== from)) continue;
    if (!best || rank(r) < rank(best)) best = r;
  }
  return best;
}

export interface ResolveStats {
  records: number;
  emptyRecords: number;
  unresolvedSpecs: number;
}

/** Resolve a material uid; undefined when it isn't a (parsable) material. */
export function resolveMaterial(
  src: ResourceSource,
  uid: bigint,
  stats?: ResolveStats,
): MaterialDef | undefined {
  const res = src.read(uid, KIND_MATERIAL);
  if (!res) return undefined;
  const p = res.payload;
  const head = parseMaterialHeader(p);
  if (!head) return undefined;

  const shaderRes = head.shader ? src.read(head.shader, KIND_SHADER_DEFINES) : undefined;
  const shader = shaderRes ? parseShaderDefines(shaderRes.payload) : undefined;

  const refs: MaterialTextureRef[] = [];
  const records = findSelectorRecords(p);
  for (const rec of records) {
    if (stats) stats.records++;
    if (!rec.spec) {
      if (stats) stats.emptyRecords++;
      continue;
    }
    const s = resolveSpec(src, rec.spec);
    if (!s) {
      if (stats) stats.unresolvedSpecs++;
      continue;
    }
    refs.push({
      role: s.role,
      map: s.map,
      spec: rec.spec,
      source: 'record',
      layer: rec.layer,
      slot: rec.slot,
    });
  }
  for (const c of headerRefCandidates(p, records)) {
    // kindOf (cached) as the gate: a kind-filtered read of every candidate would decompress each
    // duplicate location of unrelated resources (meshes, sound…) — 40× slower on a map sweep.
    if (!src.has(c.uid) || src.kindOf(c.uid) !== KIND_TEXTURE_SPEC) continue;
    const s = resolveSpec(src, c.uid);
    if (s) refs.push({ role: s.role, map: s.map, spec: c.uid, source: 'header' });
  }

  const def: MaterialDef = {
    uid,
    color: head.color,
    alphaMode: 'opaque',
    shader: head.shader || undefined,
    shaderClass: shader?.shaderClass,
    textures: refs,
  };
  // Roles. The header spec slot is the emissive map (role 3; role 0 on some emissive-shader
  // materials); role 3 in selector records is the emissive map for emissive shaders, else detail.
  const albedo = pick(refs, ROLE.albedo);
  def.normal = pick(refs, ROLE.normal)?.map;
  def.spec = pick(refs, ROLE.spec)?.map;
  def.mask = (pick(refs, ROLE.mask) ?? pick(refs, ROLE.mask2))?.map;
  const emissive =
    pick(refs, ROLE.detail, 'header') ??
    (shader?.emissive ? (pick(refs, ROLE.detail) ?? pick(refs, ROLE.albedo, 'header')) : undefined);
  def.emissive = emissive?.map;
  if (!shader?.emissive) def.detail = pick(refs, ROLE.detail, 'record')?.map;
  def.albedo = albedo?.map;
  if (!def.albedo && def.emissive) {
    def.albedo = def.emissive;
    def.albedoFromEmissive = true;
  }

  // Alpha / sidedness / hint.
  const cls = shader?.shaderClass;
  if (cls === SHADER_CLASS.decal) {
    def.hint = 'decal';
    def.alphaMode = head.alphaTest ? 'mask' : 'blend';
  } else if (cls === SHADER_CLASS.glass) {
    def.hint = 'glass';
    def.alphaMode = 'blend';
    if (def.color[3] >= 1) def.color = [def.color[0], def.color[1], def.color[2], GLASS_OPACITY];
  } else if (head.alphaTest) {
    def.alphaMode = 'mask';
  }
  if (def.alphaMode === 'mask') def.alphaCutoff = head.alphaRef / 255;
  // Colour-only materials on an emissive shader are LEDs / indicator lights.
  if (!def.hint && (def.emissive || (shader?.emissive && !refs.length))) def.hint = 'emissive';
  else if (!def.hint && cls === SHADER_CLASS.light) def.hint = 'light';
  // Cut-outs (fences, foliage, signs) and glass are thin cards: render both faces. Decals never.
  const cutout = def.alphaMode === 'mask' && def.hint !== 'decal';
  if (head.twoSided || cutout || cls === SHADER_CLASS.glass) def.doubleSided = true;
  return def;
}
