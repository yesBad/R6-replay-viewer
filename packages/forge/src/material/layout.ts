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
}

export function parseShaderDefines(p: Uint8Array): ShaderInfo | undefined {
  if (p.length < 16 || dv(p).getUint32(0, true) !== KIND_SHADER_DEFINES) return undefined;
  return { shaderClass: dv(p).getUint32(4, true), emissive: p[15] === 1 };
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
