/**
 * Per-instance material tints ("colour variation"), unit 37.
 *
 * Map entities carry one inline record per tinted material, inside the entity payload (no sub-file):
 *   u16 seq, u16 0xFBF8, u32 0, u32 0xAABDCF7C, u64 material uid, 4 × RGBA f32 (sRGB colour picks)
 * Outback: 8,548 records on 275 materials (all on tintable shaders, ShaderDefines p52), 5,069 not
 * neutral, 1,633 distinct (material, colours) combinations. Neutral = 0.73 grey (186/255), the value
 * every material stores as its default tint.
 *
 * Shading model (map3d.md, unit 37 section): tint k multiplies the main-layer albedo where tint-mask
 * channel k is set (no mask: tint 0 everywhere) by 2 × linear(tint), so neutral 0.73 ≈ ×0.98.
 */
import { view } from '../core/bytes';

export const KIND_TINT_RECORD = 0xaabdcf7c;
/** Bytes from the class id to the end of the record. */
export const TINT_RECORD_BYTES = 4 + 8 + 64;
export const TINT_COUNT = 4;
/** Neutral tint (sRGB): the default of every tint slot. */
export const TINT_NEUTRAL = 0.73;

export type Rgba = [number, number, number, number];
/** The four tint colours of one material on one instance (sRGB RGBA). */
export type TintSet = Rgba[];

// Additive, local extension of the forge PlacementInstance (contracts.ts).
declare module '../contracts' {
  interface PlacementInstance {
    /** Per-material tints of this entity (material uid → 4 sRGB RGBA colours); unit 37. */
    tints?: Map<bigint, TintSet>;
  }
}

const plausible = (v: number) => Number.isFinite(v) && v >= 0 && v <= 4;

/**
 * Tint records of an entity payload (scan from `from`, any alignment). Material uids are checked for
 * plausibility only (2^32 ≤ uid < 2^56); colours must be finite and within 0..4.
 */
export function parseMaterialTints(payload: Uint8Array, from = 0): Map<bigint, TintSet> {
  const d = view(payload);
  const out = new Map<bigint, TintSet>();
  for (let o = Math.max(0, from); o + TINT_RECORD_BYTES <= payload.length; o++) {
    if (payload[o] !== 0x7c || d.getUint32(o, true) !== KIND_TINT_RECORD) continue;
    const mat = d.getBigUint64(o + 4, true);
    if (mat < 0x1_0000_0000n || mat >= 1n << 56n) continue;
    const set: TintSet = [];
    let ok = true;
    for (let k = 0; k < TINT_COUNT && ok; k++) {
      const c = [0, 1, 2, 3].map((i) => d.getFloat32(o + 12 + k * 16 + i * 4, true));
      ok = c.every(plausible);
      set.push(c as Rgba);
    }
    if (!ok) continue;
    out.set(mat, set);
    o += TINT_RECORD_BYTES - 1;
  }
  return out;
}

/** True when every tint is the neutral grey (to 1/255). */
export function isNeutralTint(set: readonly Rgba[]): boolean {
  return set.every((c) => c.slice(0, 3).every((v) => Math.abs(v - TINT_NEUTRAL) < 0.5 / 255 + 1e-6));
}

/** Dedupe key: the colours quantised to 8 bits (the game's colour picks are 8-bit sRGB). */
export function tintKey(set: readonly Rgba[]): string {
  return set
    .map((c) =>
      c
        .slice(0, 3)
        .map((v) => Math.round(Math.max(0, v) * 255).toString(16))
        .join('.'),
    )
    .join('|');
}

export function srgbToLinear(v: number): number {
  const c = Math.max(0, v);
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Linear RGB albedo multiplier of a tint colour (2 × linear: neutral 0.73 → ≈0.98). */
export function tintFactor(c: readonly number[]): [number, number, number] {
  const f = (v: number) => Math.round(2 * srgbToLinear(v) * 1e4) / 1e4;
  return [f(c[0]), f(c[1]), f(c[2])];
}
