/**
 * Material 0x505A2021 → MaterialDef: texture refs by role, base colour, alpha mode, double-sided, hint,
 * and (unit 37) the full surface description of the anchored layout (layout.ts): two texture layers with
 * their UV transforms and height maps, tint mask + default tints, detail normal, blend parameters and
 * emissive colour / strength.
 *
 * Anchored payloads (all 85,423 Y11S3 materials) are read by position: the slot decides the use and the
 * TextureMapSpec role only disambiguates (role 3 in the albedo slot = emissive map on emissive shaders).
 * Payloads without the anchors (synthetic tests, unknown variants) use the legacy record scan.
 */
import type { MaterialDef } from '../contracts';
import { formatInfo } from './formats';
import {
  findSelectorRecords,
  headerRefCandidates,
  KIND_MATERIAL,
  KIND_SHADER_DEFINES,
  KIND_TEXTURE_MAP,
  KIND_TEXTURE_SPEC,
  type MaterialLayout,
  parseMaterialHeader,
  parseMaterialLayout,
  parseShaderDefines,
  parseTextureMapHeader,
  parseTextureSpec,
  ROLE,
  type SelectorRecord,
  SHADER_CLASS,
  type ShaderInfo,
  type TextureSpec,
  type UvTransform,
} from './layout';
import type { ResourceSource } from './source';

/** One resolved texture reference of a material. */
export interface MaterialTextureRef {
  role: number;
  /** TextureMap uid (0x07CA0C90). */
  map: bigint;
  /** TextureMapSpec uid (0x87CE3D94). */
  spec: bigint;
  /**
   * 'record' = TextureSelector record (layer/slot set); 'header' = spec ref outside the records;
   * 'detail' = detail-map block (0xC625F4F6).
   */
  source: 'record' | 'header' | 'detail';
  layer?: number;
  slot?: number;
  /** Layout position ('A.albedo', 'B.normal', 'slot6', 'detail0' …) when the layout was parsed. */
  use?: string;
}

/** Second texture set of a layered material (TextureMap uids). */
export interface MaterialLayerDef {
  albedo?: bigint;
  normal?: bigint;
  spec?: bigint;
  /** Role-5 height map. */
  height?: bigint;
  /** No height map, but the albedo has an alpha channel (BC3 / BC7): alpha is the height. */
  heightInAlpha?: boolean;
  uv: UvTransform;
}

// Additive, local extension of the frozen MaterialDef (contracts.ts): extra optional fields.
declare module '../contracts' {
  interface MaterialDef {
    /** Emissive TextureMap uid (screens, signs, light panels). */
    emissive?: bigint;
    /** Detail TextureMap uid (colour detail; role 0 in the detail block). */
    detail?: bigint;
    /** ShaderDefines uid (0xD01611C7) and its class (0 standard, 5 decal, 18 glass, 19 lights …). */
    shader?: bigint;
    shaderClass?: number;
    /** True when `albedo` is the emissive map (material has no role-0 texture). */
    albedoFromEmissive?: boolean;
    /** Every resolved texture reference (all layers), for debugging and custom shading. */
    textures?: MaterialTextureRef[];
    // ── unit 37 (anchored layout) ──
    /** Shader feature flags (ShaderDefines p12 / p15 / p52). */
    shaderFlags?: { layered: boolean; emissive: boolean; tintable: boolean };
    /** Main-layer (A) UV transform (absent = identity). */
    uv?: UvTransform;
    /** Main-layer height map (role 5, BC4) of layered materials. */
    height?: bigint;
    /** Main-layer height = albedo alpha (layered materials without a height map, BC3 / BC7 albedo). */
    heightInAlpha?: boolean;
    /** Second texture layer (layered shaders), weighted by vertex alpha and the height maps. */
    layer2?: MaterialLayerDef;
    /** Height-blend parameters of layered shaders. */
    blend?: MaterialLayout['blend'];
    /** Tint mask (slot 6; single channel, levels 0 / ½ / 1): 1 → tint 0, 0 → tint 1. */
    tintMask?: bigint;
    /** Material default tints (sRGB RGBA, 0.73 = neutral); instances override them (tints.ts). */
    defaultTints?: [number, number, number, number][];
    /** Emissive mask (slot 6 of emissive shaders): where the albedo glows. */
    emissiveMask?: bigint;
    /** Emissive colour (sRGB RGB as stored) and raw strength (emissive shaders only). */
    emissiveColor?: [number, number, number];
    emissiveStrength?: number;
    /** Emissive header weight (unit 65, A0−53): 0 / 1, rarely between. */
    emissiveScene?: number;
    /** Emissive header scene factor (unit 66, A0−45): × the weight, the scene-referred share (lighting.md). */
    emissiveSceneFactor?: number;
    /** Detail normal map (BC5) and its tiling relative to the main-layer UV. */
    detailNormal?: bigint;
    detailTiling?: number;
    /** Spec pack meaning: 'r6' = R metalness, G gloss, B specular reflectance. */
    specPacking?: 'r6';
    /** Layout positions that hold a texture this resolver doesn't use (statistics). */
    uninterpreted?: string[];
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
  /** Materials read through the anchored layout / the legacy record scan. */
  layout?: number;
  legacy?: number;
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
  const byAt = new Map<number, MaterialTextureRef>();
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
    const ref: MaterialTextureRef = {
      role: s.role,
      map: s.map,
      spec: rec.spec,
      source: 'record',
      layer: rec.layer,
      slot: rec.slot,
    };
    refs.push(ref);
    byAt.set(rec.at, ref);
  }

  const def: MaterialDef = {
    uid,
    color: head.color,
    alphaMode: 'opaque',
    shader: head.shader || undefined,
    shaderClass: shader?.shaderClass,
    textures: refs,
  };
  const layout = parseMaterialLayout(p);
  if (layout) {
    if (stats) stats.layout = (stats.layout ?? 0) + 1;
    applyLayout(src, def, layout, shader, byAt, refs);
    // custom shaders keep their textures as UM_CustomParamTexture refs after the tail: when the layout
    // slots leave albedo / normal / spec empty, take them from the refs outside the records
    if (!def.emissive && (!def.albedo || !def.normal || !def.spec)) {
      const detail = new Set(layout.detailNormals.map((d) => d.spec));
      const extra: MaterialTextureRef[] = [];
      for (const c of headerRefCandidates(p, records)) {
        if (detail.has(c.uid) || !src.has(c.uid) || src.kindOf(c.uid) !== KIND_TEXTURE_SPEC) continue;
        const s = resolveSpec(src, c.uid);
        if (s) extra.push({ role: s.role, map: s.map, spec: c.uid, source: 'header', use: 'tail' });
      }
      refs.push(...extra);
      def.albedo ??= extra.find((r) => r.role === ROLE.albedo)?.map;
      def.normal ??= extra.find((r) => r.role === ROLE.normal)?.map;
      def.spec ??= extra.find((r) => r.role === ROLE.spec)?.map;
      // a role-3 ref outside the records is the emissive map (as in the legacy header slot)
      def.emissive ??= extra.find((r) => r.role === ROLE.detail)?.map;
      if (def.emissive && shader?.emissive) {
        def.emissiveColor ??= layout.emissive.color;
        def.emissiveStrength ??= layout.emissive.intensity;
        def.emissiveScene ??= layout.emissive.scene;
        def.emissiveSceneFactor ??= layout.emissive.sceneFactor;
      }
    }
  } else {
    if (stats) stats.legacy = (stats.legacy ?? 0) + 1;
    applyLegacy(src, def, p, records, shader, refs);
  }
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

const isIdentityUv = (t: UvTransform) =>
  t.scale[0] === 1 && t.scale[1] === 1 && !t.offset[0] && !t.offset[1] && !t.rotation;

/** True when the TextureMap's format carries alpha (BC3, BC7, RGBA). */
function hasAlpha(src: ResourceSource, map: bigint): boolean {
  const r = src.read(map, KIND_TEXTURE_MAP);
  const h = r && parseTextureMapHeader(r.payload);
  const f = h ? formatInfo(h.formatCode)?.format : undefined;
  return f === 'bc3' || f === 'bc7' || f === 'rgba8';
}

/** Position-based reading (layout.ts header comment). */
function applyLayout(
  src: ResourceSource,
  def: MaterialDef,
  l: MaterialLayout,
  shader: ShaderInfo | undefined,
  byAt: Map<number, MaterialTextureRef>,
  refs: MaterialTextureRef[],
): void {
  const unused: string[] = [];
  const at = (rec: SelectorRecord | undefined, use: string, roles: readonly number[]) => {
    const r = rec && byAt.get(rec.at);
    if (!r) return undefined;
    r.use = use;
    if (roles.includes(r.role)) return r;
    unused.push(`${use}:r${r.role}`);
    return undefined;
  };
  const emissiveShader = shader?.emissive === true;
  const tintable = shader?.tintable === true;
  const layered = shader?.layered === true;
  if (shader?.tintable !== undefined) def.shaderFlags = { layered, emissive: emissiveShader, tintable };
  def.specPacking = 'r6';

  // layer A
  const a0 = at(l.layerA.albedo, 'A.albedo', [ROLE.albedo, ROLE.detail]);
  if (a0?.role === ROLE.detail && emissiveShader) def.emissive = a0.map;
  else if (a0) def.albedo = a0.map;
  def.normal = at(l.layerA.normal, 'A.normal', [ROLE.normal, ROLE.detail])?.map;
  def.spec = at(l.layerA.spec, 'A.spec', [ROLE.spec])?.map;
  if (!isIdentityUv(l.layerA.uv)) def.uv = l.layerA.uv;

  // a few custom-shader materials keep their only colour map in the B albedo record (the record's own
  // layer field says layer 0): with layer A's colour slot empty, it is the main albedo
  let bMain: MaterialTextureRef | undefined;
  if (!a0 && !def.emissive) {
    const b = l.layerB.albedo && byAt.get(l.layerB.albedo.at);
    if (b && (b.role === ROLE.albedo || b.role === ROLE.detail)) {
      bMain = b;
      b.use = 'B.albedo→A';
      if (b.role === ROLE.detail && emissiveShader) def.emissive = b.map;
      else def.albedo = b.map;
      if (!def.normal && !def.spec) {
        if (isIdentityUv(l.layerB.uv)) delete def.uv;
        else def.uv = l.layerB.uv;
      }
    }
  }

  // slot 6: tint mask on tintable shaders (BC4 role 6 or greyscale BC1 role 0: mix(tint 1, tint 0, R));
  // on emissive shaders that aren't tintable, the glow mask
  const s6 = at(l.slot6, 'slot6', [ROLE.mask2, ROLE.albedo]);
  if (s6) {
    if (tintable || !shader) def.tintMask = s6.map;
    else if (emissiveShader) def.emissiveMask = s6.map;
    else unused.push(`slot6:r${s6.role}`);
  }
  const s7 = l.slot7 && byAt.get(l.slot7.at);
  if (s7) {
    s7.use = 'slot7';
    unused.push(`slot7:r${s7.role}`);
  }
  if (def.tintMask) def.mask = def.tintMask;
  if (l.tints.length) def.defaultTints = l.tints;

  // emissive shaders: the albedo glows (masked by slot 6), colour × strength from the header block
  if (emissiveShader) {
    if (!def.emissive && def.albedo) def.emissive = def.albedo;
    def.emissiveColor = l.emissive.color;
    def.emissiveStrength = l.emissive.intensity;
    def.emissiveScene = l.emissive.scene;
    def.emissiveSceneFactor = l.emissive.sceneFactor;
  }

  // layer B + heights (layered shaders only; the other shaders leave these records empty on maps)
  if (layered) {
    const hA = at(l.layerA.height, 'A.height', [ROLE.mask]);
    const b0 = bMain ? undefined : at(l.layerB.albedo, 'B.albedo', [ROLE.albedo, ROLE.detail]);
    const b1 = at(l.layerB.normal, 'B.normal', [ROLE.normal]);
    const b2 = at(l.layerB.spec, 'B.spec', [ROLE.spec]);
    const hB = at(l.layerB.height, 'B.height', [ROLE.mask]);
    if (b0 || b1 || b2) {
      def.layer2 = { albedo: b0?.map, normal: b1?.map, spec: b2?.map, height: hB?.map, uv: l.layerB.uv };
      if (!hB && b0 && hasAlpha(src, b0.map)) def.layer2.heightInAlpha = true;
      def.blend = l.blend;
      if (hA) def.height = hA.map;
      else if (def.albedo && hasAlpha(src, def.albedo)) def.heightInAlpha = true;
    }
  } else {
    for (const [rec, use] of [
      [l.layerA.height, 'A.height'],
      [l.layerB.albedo, 'B.albedo'],
      [l.layerB.normal, 'B.normal'],
      [l.layerB.spec, 'B.spec'],
      [l.layerB.height, 'B.height'],
    ] as const) {
      const r = rec && byAt.get(rec.at);
      if (r && r !== bMain) {
        r.use = use;
        unused.push(`${use}:r${r.role}`);
      }
    }
  }

  // detail block: role 1/3 = detail normal (BC5), role 0 = colour detail
  for (const [i, d] of l.detailNormals.entries()) {
    const s = resolveSpec(src, d.spec);
    if (!s) continue;
    refs.push({ role: s.role, map: s.map, spec: d.spec, source: 'detail', use: `detail${i}` });
    if (i > 0) {
      unused.push(`detail${i}:r${s.role}`);
      continue;
    }
    if (s.role === ROLE.normal || s.role === ROLE.detail) {
      def.detailNormal = s.map;
      def.detailTiling = d.tiling;
    } else if (s.role === ROLE.albedo) def.detail = s.map;
    else unused.push(`detail0:r${s.role}`);
  }
  if (unused.length) def.uninterpreted = unused;
}

/** Record scan + header refs (payloads without the layout anchors). */
function applyLegacy(
  src: ResourceSource,
  def: MaterialDef,
  p: Uint8Array,
  records: SelectorRecord[],
  shader: ShaderInfo | undefined,
  refs: MaterialTextureRef[],
): void {
  for (const c of headerRefCandidates(p, records)) {
    // kindOf (cached) as the gate: a kind-filtered read of every candidate would decompress each
    // duplicate location of unrelated resources (meshes, sound…) — 40× slower on a map sweep.
    if (!src.has(c.uid) || src.kindOf(c.uid) !== KIND_TEXTURE_SPEC) continue;
    const s = resolveSpec(src, c.uid);
    if (s) refs.push({ role: s.role, map: s.map, spec: c.uid, source: 'header' });
  }
  // Roles. The header spec slot is the emissive map (role 3; role 0 on some emissive-shader
  // materials); role 3 in selector records is the emissive map for emissive shaders, else detail.
  def.normal = pick(refs, ROLE.normal)?.map;
  def.spec = pick(refs, ROLE.spec)?.map;
  def.mask = (pick(refs, ROLE.mask) ?? pick(refs, ROLE.mask2))?.map;
  const emissive =
    pick(refs, ROLE.detail, 'header') ??
    (shader?.emissive ? (pick(refs, ROLE.detail) ?? pick(refs, ROLE.albedo, 'header')) : undefined);
  def.emissive = emissive?.map;
  if (!shader?.emissive) def.detail = pick(refs, ROLE.detail, 'record')?.map;
  def.albedo = pick(refs, ROLE.albedo)?.map;
}
