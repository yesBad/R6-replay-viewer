/**
 * Byte layouts of the material chain (map3d.md §1, measured on Y11S3 Clubhouse: 1,680 materials,
 * 3,623 texture specs, 3,623 texture maps). Offsets are relative to the sub-file **payload**, which
 * starts with the kind u32 (payload offset p == research offset `at + 12 + p`). Browser-safe, pure.
 *
 *   Material 0x505A2021 (payload 1151 B for 96 %; 1191/1200/1203/1220/1375/1463 variants share the
 *   header up to ~p132 and then shift):
 *     p4   u64 ShaderDefines uid (0xD01611C7)
 *     p12  4 × f32 base colour RGBA (1,1,1,1 for most)
 *     p30  u8  two-sided (set on fences / leaves / signs; heuristic)
 *     p41  u8  alpha test enable          p42 u8 alpha reference (0..255, default 0x80)
 *     28-byte selector records anywhere after the header:
 *       u64 selectorId, u32 0x3B9A54D9 (TextureSelector), u32 layer, u32 slot, u64 TextureMapSpec uid
 *       (layer 0 = main texture set; layers 1/2 = blend / detail layers; slot ≈ role).
 *     Extra spec refs outside the records (p176 in the 1151 layout, p236 in others) hold the
 *     emissive map (role 3) or an albedo for emissive-shader materials.
 *   ShaderDefines 0xD01611C7: p4 u32 shader class (0 standard, 5 decal, 18 glass, 19 lights …),
 *     p15 u8 emissive.
 *   TextureMapSpec 0x87CE3D94 (19 B): p4 u32 role, p11 u64 TextureMap uid (unaligned).
 *   TextureMap 0x07CA0C90 (225 B): p4 u32 texType (== role), p8 u32 format code, p16 u8 sRGB,
 *     marker 77 7D 69 6F then u32 ?, u32 width, u32 height, u32 depth, u32 mipCount, u32 tierCount,
 *     p105 5 × u64 compiled tier uids (tier k lives in `…textures{k}.forge`; 0 = absent).
 */
import { indexOfBytes, view } from '../core/bytes';

export const KIND_MATERIAL = 0x505a2021;
export const KIND_SHADER_DEFINES = 0xd01611c7;
export const KIND_TEXTURE_SELECTOR = 0x3b9a54d9;
export const KIND_TEXTURE_SPEC = 0x87ce3d94;
export const KIND_TEXTURE_MAP = 0x07ca0c90;
export const KIND_MESH_WRAPPER = 0x7dfeb735;
export const KIND_ENTITY = 0x3adfcf6c;

/** Compiled texture kinds → tier (forge-format.md §4; GUI kinds map to tier 0). */
export const TIER_KINDS: Record<number, number> = {
  [0xd7b5c478]: 0, // CompiledLowResolutionTextureMap
  [0xf9c80707]: 1, // Medium
  [0x59ce4d13]: 2, // High
  [0x9f492d22]: 3, // Ultra
  [0x3876ccdf]: 4, // Future
  [0x9468b9e2]: 0, // CompiledLowResolutionGuiTextureMap
};

/** Texture roles (TextureMapSpec p4 / TextureMap texType). */
export const ROLE = { albedo: 0, normal: 1, spec: 2, detail: 3, mask: 5, mask2: 6 } as const;
export const ROLE_NAMES: Record<number, string> = {
  0: 'albedo',
  1: 'normal',
  2: 'spec',
  3: 'detail',
  5: 'mask',
  6: 'mask2',
  7: 'role7',
};

/** ShaderDefines classes seen on maps (p4). */
export const SHADER_CLASS = { standard: 0, decal: 5, custom: 16, glass: 18, light: 19 } as const;

export const MATERIAL_MIN_PAYLOAD = 132;
const P_SHADER = 4;
const P_COLOR = 12;
const P_TWO_SIDED = 30;
const P_ALPHA_TEST = 41;
const P_ALPHA_REF = 42;
const RECORD_SIZE = 28;

const dv = view;

export interface MaterialHeader {
  shader: bigint;
  /** Raw base colour floats (NaN/inf sanitised to 1, clamped to 0..1). */
  color: [number, number, number, number];
  twoSided: boolean;
  alphaTest: boolean;
  /** Alpha reference 0..255 (meaningful when `alphaTest`). */
  alphaRef: number;
  /** Raw header flag bytes p28..p59 (debugging / future decoding). */
  flags: Uint8Array;
}

/** Parse the common material header; undefined if the payload isn't a material. */
export function parseMaterialHeader(p: Uint8Array): MaterialHeader | undefined {
  if (p.length < MATERIAL_MIN_PAYLOAD) return undefined;
  const d = dv(p);
  if (d.getUint32(0, true) !== KIND_MATERIAL) return undefined;
  const color = [0, 1, 2, 3].map((i) => {
    const v = d.getFloat32(P_COLOR + i * 4, true);
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
  }) as [number, number, number, number];
  return {
    shader: d.getBigUint64(P_SHADER, true),
    color,
    twoSided: p[P_TWO_SIDED] === 1,
    alphaTest: p[P_ALPHA_TEST] === 1,
    alphaRef: p[P_ALPHA_REF],
    flags: p.slice(28, 60),
  };
}

export interface SelectorRecord {
  /** Payload offset of the record (selector uid). */
  at: number;
  selector: bigint;
  layer: number;
  slot: number;
  /** TextureMapSpec uid (0 = empty slot). */
  spec: bigint;
}

/** All 28-byte TextureSelector records (any byte alignment) in a material payload. */
export function findSelectorRecords(p: Uint8Array): SelectorRecord[] {
  const d = dv(p);
  const out: SelectorRecord[] = [];
  for (let o = 8; o + 20 <= p.length; o++) {
    if (p[o] !== 0xd9 || d.getUint32(o, true) !== KIND_TEXTURE_SELECTOR) continue;
    const layer = d.getUint32(o + 4, true);
    const slot = d.getUint32(o + 8, true);
    if (layer > 63 || slot > 63) continue;
    out.push({
      at: o - 8,
      selector: d.getBigUint64(o - 8, true),
      layer,
      slot,
      spec: d.getBigUint64(o + 12, true),
    });
    o += RECORD_SIZE - 9; // skip the rest of this record
  }
  return out;
}

/**
 * Candidate uids outside the selector records (unaligned u64 scan with the same plausibility filter
 * as `ForgeReader.scanRefs`: 2^32 ≤ uid < 2^56). The caller checks them against the index.
 */
export function headerRefCandidates(p: Uint8Array, records: SelectorRecord[]): { at: number; uid: bigint }[] {
  const d = dv(p);
  const covered = new Uint8Array(p.length);
  for (const r of records) covered.fill(1, r.at, Math.min(p.length, r.at + RECORD_SIZE));
  covered.fill(1, 0, P_SHADER + 8); // kind + shader
  const out: { at: number; uid: bigint }[] = [];
  const seen = new Set<bigint>();
  for (let o = 0; o + 8 <= p.length; o++) {
    if (covered[o] || covered[o + 7]) continue;
    const hi = d.getUint32(o + 4, true);
    if (hi === 0 || hi > 0x00ffffff) continue;
    const v = d.getBigUint64(o, true);
    if (seen.has(v)) continue;
    seen.add(v);
    out.push({ at: o, uid: v });
  }
  return out;
}

export interface ShaderInfo {
  shaderClass: number;
  emissive: boolean;
  /**
   * p52: per-instance tint (colour variation) enabled. Set on exactly the shaders whose materials the
   * map entities' tint records (0xAABDCF7C) target (12/12 on Outback; 0 records on shaders without it).
   */
  tintable?: boolean;
  /** p12: second texture set (layer B) blended in (the "DiffuseColor1/Blend_Bias/Blend_Scale" shaders). */
  layered?: boolean;
  /** Raw feature bytes p4..p58 (debugging / statistics). */
  flags?: Uint8Array;
  /**
   * Custom parameters from the embedded HLSL (`#define Name UM_CustomParamVectorN.c` /
   * `UM_CustomParamTextureN`), when the shader carries source text.
   */
  params?: ShaderParam[];
}

export interface ShaderParam {
  name: string;
  kind: 'vector' | 'texture';
  /** UM_CustomParamVector / Texture index. */
  index: number;
  /** Swizzle ('x'…'w', or '' for the whole vector / texture). */
  component: string;
}

const PARAM_RE = /#define\s+(\w+)\s+_?(?:UM)?_CustomParam(Vector|Texture)(\d+)(?:\.([xyzw]+))?/g;

/** `#define` lines of the HLSL text embedded in custom ShaderDefines (class 16 / blend shaders). */
export function parseShaderParams(p: Uint8Array): ShaderParam[] {
  const text = new TextDecoder('latin1').decode(p);
  const out: ShaderParam[] = [];
  for (const m of text.matchAll(PARAM_RE))
    out.push({
      name: m[1],
      kind: m[2] === 'Vector' ? 'vector' : 'texture',
      index: Number(m[3]),
      component: m[4] ?? '',
    });
  return out;
}

export const SHADER_FLAG = { layered: 12, emissive: 15, tintable: 52 } as const;

export function parseShaderDefines(p: Uint8Array): ShaderInfo | undefined {
  if (p.length < 16 || dv(p).getUint32(0, true) !== KIND_SHADER_DEFINES) return undefined;
  const info: ShaderInfo = { shaderClass: dv(p).getUint32(4, true), emissive: p[SHADER_FLAG.emissive] === 1 };
  if (p.length > SHADER_FLAG.tintable) {
    info.tintable = p[SHADER_FLAG.tintable] === 1;
    info.layered = p[SHADER_FLAG.layered] === 1;
    info.flags = p.slice(4, 59);
  }
  if (p.length > 91) {
    const params = parseShaderParams(p);
    if (params.length) info.params = params;
  }
  return info;
}

// ─────────────── structured material layout (Y11S3, 85,423 materials measured) ───────────────
//
// Every material payload (1151 B for map materials; 1164…1771 B variants) is one fixed serialisation
// whose blocks shift as a whole: a header (colour, flags), a variable block before the first texture
// record, then always the same sequence, found through class-id anchors:
//
//   A0 A1 A2   layer A albedo / normal / spec records (28 B each)            A0 = uvA − 148
//   S6 S7      tint mask (greyscale, levels 0 / ½ / 1: mix(tint 1, tint 0, R)), uvA − 64, uvA − 36
//              or the glow mask on emissive shaders; S7 spare (role 7 once)
//   uvA        0x9848465B  layer A UV transform: f32 scaleU, scaleV, offsetU, offsetV, scrollU, scrollV,
//                          rotation (rad), rotationSpeed, pivotU, pivotV; u8 @+44 uv mode
//   B0 B1 B2   layer B albedo / normal / spec records                          uvA + 75 / +103 / +131
//   uvB        0x9848465B  layer B UV transform                                uvA + 167
//   det1 det2  0xC625F4F6  detail normal map: u64 TextureMapSpec @+4, f32 tiling @+12
//   blend      det2 + 25:  f32 sharpness, bias, scale (generic; vary on layered shaders only)
//   M0 M1      role-5 height masks for layer A / B                             det2 + 68 / + 96
//   tail       0x092D606E  default tints 0/1 (RGBA, 0.73 = neutral) @+32 / +48; custom shaders append
//                          their UM_CustomParam data after it
// Header fields relative to A0 (stable across layouts): emissive colour RGB @A0−65 (default 0.5 grey),
// emissive intensity @A0−49, weight @A0−53 (unit 65: 0 / 1, once 0.6; see `emissive.scene`), scene factor
// @A0−45 (unit 66: artist decimals 0 … 1; see `emissive.sceneFactor`).

export const MARK_UV_TRANSFORM = 0x9848465b;
export const MARK_DETAIL_MAP = 0xc625f4f6;
export const MARK_PARAMS_TAIL = 0x092d606e;

export interface UvTransform {
  scale: [number, number];
  offset: [number, number];
  /** Scroll speed (UV units per second). */
  scroll: [number, number];
  /** Rotation (radians) around `pivot`. */
  rotation: number;
  pivot: [number, number];
  /** u8 after the transform: 0 for 98.8 % of materials (uv0); meaning of 1–3 unknown. */
  mode: number;
}

export interface MaterialLayer {
  albedo?: SelectorRecord;
  normal?: SelectorRecord;
  spec?: SelectorRecord;
  /** Role-5 (BC4) height mask of this layer. */
  height?: SelectorRecord;
  uv: UvTransform;
}

export interface MaterialLayout {
  /** Payload offsets of the anchors (debugging). */
  anchors: { a0: number; uvA: number; uvB: number; detail: [number, number]; tail: number };
  layerA: MaterialLayer;
  layerB: MaterialLayer;
  /** Slot-6 record (role-6 tint mask, sometimes a role-0 texture) and the spare slot-7 record. */
  slot6?: SelectorRecord;
  slot7?: SelectorRecord;
  /** Detail normal maps (TextureMapSpec uid + tiling), absent when the spec ref is 0. */
  detailNormals: { spec: bigint; tiling: number }[];
  /** Height-blend parameters (layered shaders): edge sharpness, height bias and scale. */
  blend: { sharpness: number; bias: number; scale: number };
  /** Material default tints 0 and 1 (sRGB RGBA; 0.73 = neutral). */
  tints: [number, number, number, number][];
  /**
   * Emissive colour (sRGB RGB) and intensity (only meaningful on emissive shaders). `scene` (unit 65, A0−53):
   * a 0 / 1 weight; `sceneFactor` (unit 66, A0−45): an artist decimal 0 … 1. The game's map-mesh emissive is
   * (M.x / exposure + M.y) × instance terms × colour (G-buffer PSMain s03401, material record +300): an
   * exposure-compensated M.x and a scene-referred M.y. On the registered frames the scene-referred term is
   * there exactly where weight × sceneFactor > 0 (docs/research/lighting.md § Unit 66).
   */
  emissive: { color: [number, number, number]; intensity: number; scene: number; sceneFactor: number };
}

const finite = (v: number, def: number) => (Number.isFinite(v) && Math.abs(v) < 1e6 ? v : def);

function recordAt(p: Uint8Array, at: number): SelectorRecord | undefined {
  if (at < 0 || at + RECORD_SIZE > p.length) return undefined;
  const d = dv(p);
  if (d.getUint32(at + 8, true) !== KIND_TEXTURE_SELECTOR) return undefined;
  return {
    at,
    selector: d.getBigUint64(at, true),
    layer: d.getUint32(at + 12, true),
    slot: d.getUint32(at + 16, true),
    spec: d.getBigUint64(at + 20, true),
  };
}

function uvTransformAt(p: Uint8Array, mark: number): UvTransform {
  const d = dv(p);
  const f = (o: number, def: number) =>
    mark + o + 4 <= p.length ? finite(d.getFloat32(mark + o, true), def) : def;
  const su = f(4, 1);
  const sv = f(8, 1);
  return {
    scale: [su === 0 ? 1 : su, sv === 0 ? 1 : sv],
    offset: [f(12, 0), f(16, 0)],
    scroll: [f(20, 0), f(24, 0)],
    rotation: f(28, 0),
    pivot: [f(36, 0.5), f(40, 0.5)],
    mode: mark + 44 < p.length ? p[mark + 44] : 0,
  };
}

function findMark(p: Uint8Array, mark: number, from: number, to = p.length - 4): number {
  const d = dv(p);
  const b0 = mark & 0xff;
  for (let o = Math.max(0, from); o <= to; o++) if (p[o] === b0 && d.getUint32(o, true) === mark) return o;
  return -1;
}

/**
 * Parse the anchored layout. Undefined when the anchors are missing (synthetic or foreign payloads):
 * callers then fall back to the record scan (`findSelectorRecords`).
 */
export function parseMaterialLayout(p: Uint8Array): MaterialLayout | undefined {
  if (p.length < MATERIAL_MIN_PAYLOAD || dv(p).getUint32(0, true) !== KIND_MATERIAL) return undefined;
  const uvA = findMark(p, MARK_UV_TRANSFORM, 120);
  if (uvA < 0) return undefined;
  const a0 = uvA - 148;
  const A0 = recordAt(p, a0);
  if (!A0) return undefined;
  const uvB = findMark(p, MARK_UV_TRANSFORM, uvA + 4);
  const det1 = findMark(p, MARK_DETAIL_MAP, uvA + 4);
  const det2 = det1 >= 0 ? findMark(p, MARK_DETAIL_MAP, det1 + 4) : -1;
  if (uvB !== uvA + 167 || det1 < 0 || det2 < 0) return undefined;
  const tail = findMark(p, MARK_PARAMS_TAIL, det2 + 4);
  const d = dv(p);
  const f = (o: number, def: number) =>
    o >= 0 && o + 4 <= p.length ? finite(d.getFloat32(o, true), def) : def;
  const rgba = (o: number): [number, number, number, number] => [
    f(o, 1),
    f(o + 4, 1),
    f(o + 8, 1),
    f(o + 12, 1),
  ];
  const detailNormals: MaterialLayout['detailNormals'] = [];
  for (const m of [det1, det2]) {
    const spec = m + 12 <= p.length ? d.getBigUint64(m + 4, true) : 0n;
    if (spec) detailNormals.push({ spec, tiling: f(m + 12, 1) || 1 });
  }
  return {
    anchors: { a0, uvA, uvB, detail: [det1, det2], tail },
    layerA: {
      albedo: A0,
      normal: recordAt(p, a0 + 28),
      spec: recordAt(p, a0 + 56),
      height: recordAt(p, det2 + 68),
      uv: uvTransformAt(p, uvA),
    },
    layerB: {
      albedo: recordAt(p, uvA + 75),
      normal: recordAt(p, uvA + 103),
      spec: recordAt(p, uvA + 131),
      height: recordAt(p, det2 + 96),
      uv: uvTransformAt(p, uvB),
    },
    slot6: recordAt(p, a0 + 84),
    slot7: recordAt(p, a0 + 112),
    detailNormals,
    blend: { sharpness: f(det2 + 25, 1), bias: f(det2 + 29, 0), scale: f(det2 + 33, 1) },
    tints: tail >= 0 ? [rgba(tail + 32), rgba(tail + 48)] : [],
    emissive: {
      color: [f(a0 - 65, 0.5), f(a0 - 61, 0.5), f(a0 - 57, 0.5)],
      intensity: f(a0 - 49, 1),
      scene: Math.min(1, Math.max(0, f(a0 - 53, 0))),
      sceneFactor: Math.max(0, f(a0 - 45, 0)),
    },
  };
}

export interface TextureSpec {
  role: number;
  map: bigint;
}

export function parseTextureSpec(p: Uint8Array): TextureSpec | undefined {
  if (p.length < 19 || dv(p).getUint32(0, true) !== KIND_TEXTURE_SPEC) return undefined;
  return { role: dv(p).getUint32(4, true), map: dv(p).getBigUint64(11, true) };
}

const DIMS_MARKER = Uint8Array.of(0x77, 0x7d, 0x69, 0x6f);
const P_TIERS = 105;

export interface TextureMapHeader {
  texType: number;
  formatCode: number;
  srgb: boolean;
  /** Full-resolution size from the descriptor (0 if the marker wasn't found). */
  width: number;
  height: number;
  mipCount: number;
  /** Tier uids by tier index (0n = absent). Empty when the payload has another layout. */
  tiers: bigint[];
}

export function parseTextureMapHeader(p: Uint8Array): TextureMapHeader | undefined {
  if (p.length < 20 || dv(p).getUint32(0, true) !== KIND_TEXTURE_MAP) return undefined;
  const d = dv(p);
  const m = indexOfBytes(p, DIMS_MARKER, 20, Math.min(p.length, 120));
  const dimsOk = m >= 0 && m + 24 <= p.length;
  const tiers: bigint[] = [];
  if (p.length >= P_TIERS + 40) for (let k = 0; k < 5; k++) tiers.push(d.getBigUint64(P_TIERS + k * 8, true));
  return {
    texType: d.getUint32(4, true),
    formatCode: d.getUint32(8, true),
    srgb: p[16] === 1,
    width: dimsOk ? d.getUint32(m + 8, true) : 0,
    height: dimsOk ? d.getUint32(m + 12, true) : 0,
    mipCount: dimsOk ? d.getUint32(m + 20, true) : 0,
    tiers,
  };
}
