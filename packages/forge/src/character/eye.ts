/**
 * Eye shader 0x557005948D, baked (unit 48). The game's HLSL is in the shader's code record
 * (shaderSource.ts); this is a texel-for-texel port of its pixel body with the refraction left out
 * (`refractedUV = UV`, i.e. the eye seen straight on):
 *
 *   halfUV = (0.75, 0.5)                                    // the eye is the right half of the atlas
 *   d = |(UV − halfUV) · (2, 1)|
 *   irisMask = smoothstep(0, 1, saturate(1 − (d − (IrisUVRadius − 0.035)) / 0.035))
 *   irisUV = 0.5 (UV − halfUV) / IrisUVRadius;  len = |irisUV|
 *   irisUVScaled = lerp(normalize(irisUV) · halfUV, 0, saturate((1 − 2 len) · 0.725))   // PupilScale
 *   limbus = 1 − saturate(|irisUVScaled · LimbusDarkScale|) ^ LimbusPow
 *   map = Sample(_Map_Diffuse1, UV)                          // sRGB texture: rgb linearised, alpha raw
 *   irisColor   = lerp(IrisColorBlack, IrisColorWhite, map.r) · map.a
 *   scleraColor = lerp(ScleraColorBlack, ScleraColorWhite, map.r) · lerp(1, map.a, irisMask)
 *   BaseColor = lerp(scleraColor, irisColor · limbus, irisMask)          // linear, colour params raw
 *   Normal = lerp(flat, _Map_Normal1, irisMask);  Metalness = 0;  Cavity = map.b
 *   Gloss = lerp(ScleraGlossiness, IrisGlossiness, irisMask)
 *   Emissive = matcap(SecondaryEnv, reflect(view, normal) in view space, lod from gloss) · Cavity
 *
 * So the atlas is not colour: R picks between the two sclera / iris colours (veins, iris fibres), A is
 * the iris colour mask (0 in the pupil), B the cavity; G is not read. The renderer adds the matcap
 * (features/characters/materials.ts); the refraction (iris parallax through the cornea, from the BC6H
 * `EyeMidPlaneDisplacement` map) is not reproduced.
 */
import type { LayerImage } from './layers';
import type { EyeParams } from './shaderSource';

/** HLSL constants of the eye shader body. */
export const EYE_HALF_UV: [number, number] = [0.75, 0.5];
export const EYE_LIMBUS_UV_WIDTH = 0.035;
export const EYE_PUPIL_SCALE = 0.725;

export function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(v: number): number {
  const c = Math.min(1, Math.max(0, v));
  return c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
}

const SRGB_LUT = (() => {
  const t = new Float32Array(256);
  for (let i = 0; i < 256; i++) t[i] = srgbToLinear(i / 255);
  return t;
})();

/** sRGB byte → linear. */
export const lin8 = (b: number): number => SRGB_LUT[b];
/** Linear → sRGB byte. */
export const srgb8 = (v: number): number => Math.round(linearToSrgb(v) * 255);

const saturate = (x: number) => Math.min(1, Math.max(0, x));

/** The engine's gloss → roughness (EKSpecularCommon.hlsl, quoted in the eye shader). */
export function glossToRoughness(gloss: number): number {
  return saturate(0.9 - gloss / 1.15);
}

/** Iris weight at a UV (atlas coordinates, top-left origin as in the game). */
export function eyeIrisMask(u: number, v: number, irisUvRadius: number): number {
  const d = Math.hypot((u - EYE_HALF_UV[0]) * 2, v - EYE_HALF_UV[1]);
  const r = (d - (irisUvRadius - EYE_LIMBUS_UV_WIDTH)) / EYE_LIMBUS_UV_WIDTH;
  const m = saturate(1 - r);
  return m * m * (3 - 2 * m);
}

/** Limbus darkening factor at a UV. */
export function eyeLimbus(
  u: number,
  v: number,
  p: Pick<EyeParams, 'irisUvRadius' | 'limbusDarkScale' | 'limbusPow'>,
): number {
  const cx = (0.5 * (u - EYE_HALF_UV[0])) / p.irisUvRadius;
  const cy = (0.5 * (v - EYE_HALF_UV[1])) / p.irisUvRadius;
  const len = Math.hypot(cx, cy);
  if (len < 1e-9) return 1;
  const k = saturate((1 - len * 2) * EYE_PUPIL_SCALE);
  const sx = (cx / len) * EYE_HALF_UV[0] * (1 - k);
  const sy = (cy / len) * EYE_HALF_UV[1] * (1 - k);
  const l = saturate(Math.hypot(sx, sy) * p.limbusDarkScale);
  return 1 - l ** p.limbusPow;
}

export interface EyeBake {
  /** Base colour, sRGB bytes RGBA (alpha 255), atlas size. */
  albedo: LayerImage;
  /** glTF ORM (R cavity, G roughness, B metal 0), linear bytes, atlas size. */
  orm: LayerImage;
  /** Mean iris / sclera base colour (sRGB 0..1) over the eye half, for stats and tests. */
  irisMean: [number, number, number];
  scleraMean: [number, number, number];
}

/** Bake the eye base colour and ORM from the mask atlas (sRGB bytes as decoded) and the material's params. */
export function bakeEye(atlas: LayerImage, p: EyeParams): EyeBake {
  const { width: w, height: h, rgba } = atlas;
  const albedo = new Uint8Array(w * h * 4);
  const orm = new Uint8Array(w * h * 4);
  const iris = [0, 0, 0, 0];
  const sclera = [0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const i = (y * w + x) * 4;
      const r = lin8(rgba[i]);
      const cavity = lin8(rgba[i + 2]);
      const a = rgba[i + 3] / 255;
      const m = eyeIrisMask(u, v, p.irisUvRadius);
      const limbus = m > 0 ? eyeLimbus(u, v, p) : 1;
      const scleraIris = 1 + (a - 1) * m;
      for (let c = 0; c < 3; c++) {
        const irisC = (p.irisBlack[c] + (p.irisWhite[c] - p.irisBlack[c]) * r) * a;
        const scleraC = (p.scleraBlack[c] + (p.scleraWhite[c] - p.scleraBlack[c]) * r) * scleraIris;
        const base = scleraC + (irisC * limbus - scleraC) * m;
        albedo[i + c] = srgb8(base);
      }
      albedo[i + 3] = 255;
      const gloss = p.scleraGloss + (p.irisGloss - p.scleraGloss) * m;
      orm[i] = Math.round(saturate(cavity) * 255);
      orm[i + 1] = Math.round(glossToRoughness(gloss) * 255);
      orm[i + 2] = 0;
      orm[i + 3] = 255;
      if (u >= 0.5) {
        const acc =
          m > 0.99 ? iris : m < 0.01 && Math.hypot((u - 0.75) * 2, v - 0.5) < 0.35 ? sclera : undefined;
        if (acc && (acc !== iris || a > 0.05)) {
          for (let c = 0; c < 3; c++) acc[c] += albedo[i + c] / 255;
          acc[3]++;
        }
      }
    }
  }
  const mean = (s: number[]): [number, number, number] =>
    s[3] ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : [0, 0, 0];
  return {
    albedo: { rgba: albedo, width: w, height: h },
    orm: { rgba: orm, width: w, height: h },
    irisMean: mean(iris),
    scleraMean: mean(sclera),
  };
}

/** Normal map of the eye: the cornea bump only inside the iris (lerp to flat by the iris mask), in place. */
export function maskEyeNormal(normal: LayerImage, irisUvRadius: number): LayerImage {
  const { width: w, height: h, rgba } = normal;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const m = eyeIrisMask((x + 0.5) / w, (y + 0.5) / h, irisUvRadius);
      const i = (y * w + x) * 4;
      rgba[i] = Math.round(128 + (rgba[i] - 128) * m);
      rgba[i + 1] = Math.round(128 + (rgba[i + 1] - 128) * m);
      rgba[i + 2] = Math.round(255 + (rgba[i + 2] - 255) * m);
      rgba[i + 3] = 255;
    }
  return normal;
}
