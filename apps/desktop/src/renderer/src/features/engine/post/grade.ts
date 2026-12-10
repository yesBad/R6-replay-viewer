/**
 * Unit 132: bloom weight, white balance and the game's direct specular, as CPU references of what the post
 * chain and the lighting shader run (docs/units/132-bloom-grade.md).
 *
 * - Bloom. Unit 38 keeps everything above an exposed level of 1 (soft knee) and adds the blurred result × 0.06
 *   on top of the frame, so a sunlit wall (exposed 1–4) blooms and a large bright area is lifted as a whole. The
 *   game (docs/research/lighting.md § Bloom) has no threshold and adds no energy where the frame is flat:
 *   - bright pass (compute s00301, `MaskColors`): B = x · I · saturate(k · x)^p per channel (and a screen-edge
 *     fade in alpha), then the `BloomFilter` Gaussians;
 *   - composite (s02320, cb7 of the same form): x' = max(x · (1 − I · B.a · saturate(k · x)^p) + B, x), i.e. a
 *     pixel gains only what the blur brings beyond the share it gave away.
 *   Look switch `gameBloom` runs that form with `BLOOM_CURVE` (k, I and p are CPU constants of the game; see the
 *   unit doc for the choice) and the viewer's down / up chain normalised to unit energy (`bloomChainGain`).
 * - White balance. A von Kries adaptation (Bradford cone space) in linear sRGB from a Planckian white at `kelvin`
 *   to the one at `WB_REF_K` (6504 K): the identity at 6504 K, a shift along the blackbody locus otherwise. Look
 *   switch `whiteBalance` applies `WB_KELVIN` on the exposed HDR colour before the display curve.
 * - Specular. The game's world resolve lights the sun and the lamps with a normalised Blinn-Phong lobe,
 *   (n + 2) / 8 · N·H^n · F0 with n = 2 / α⁴ − 2, without Fresnel or a visibility term (docs/research/lighting.md
 *   § Look parity). `gameSpecular` (here: the BRDF, i.e. / π in three's units) is what look switch
 *   `gameSpecular` runs in place of three's GGX · Smith · Schlick.
 */

/**
 * Look switch `gameBloom`: weight w = saturate(scale · x)^power per channel of the exposed colour, and the composite
 * adds intensity · max(B − x · w, 0). scale 1 / 16: only light the display curve puts in its top 6 %
 * (x / (0.977 x + 1.466) ≥ 0.94 at x = 16) reaches full weight. The game's constants are CPU-side; intensity 0.25
 * is fitted to the halo around the Clubhouse garage window in the registered hub frame (unit 132: ring 1–4 px
 * around the brightest 0.5 % at 0.31 × the source, game 0.31; intensity 1 gives 0.52).
 */
export const BLOOM_CURVE = { scale: 1 / 16, power: 2, intensity: 0.25 };

/** Unit 38's prefilter weight (soft knee 0.5 · threshold), as BLOOM_PRE_FRAG computes it. */
export function bloomWeightKnee(l: number, threshold = 1): number {
  const knee = threshold * 0.5;
  let soft = Math.min(2 * knee, Math.max(0, l - threshold + knee));
  soft = (soft * soft) / (4 * knee + 1e-4);
  return Math.max(soft, l - threshold) / Math.max(l, 1e-4);
}

/** The game-shaped weight (`gameBloom`). */
export function bloomWeightCurve(
  l: number,
  scale = BLOOM_CURVE.scale,
  power = BLOOM_CURVE.power,
  intensity = 1,
): number {
  return intensity * Math.min(1, Math.max(0, l * scale)) ** power;
}

/**
 * Energy of the viewer's bloom chain (prefilter, `levels` box downsamples, tent upsamples adding `scatter` × the
 * smaller level) relative to the prefiltered image: 1 + s + s² + … (each level keeps the mean). `gameBloom`
 * divides by it so the blur spreads the extracted light without adding to it.
 */
export function bloomChainGain(scatter: number, levels: number): number {
  let g = 0;
  for (let i = 0; i < levels; i++) g += scatter ** i;
  return g;
}

/**
 * The game's bloom composite on one channel, max(x · (1 − I · w(x)) + I · B, x) = x + I · max(B − x · w(x), 0),
 * with B the unit-energy blur of x · w (the bright pass) and I the intensity (the game's cb7.y = reg2.y).
 */
export function gameBloomComposite(x: number, blurred: number, intensity = BLOOM_CURVE.intensity): number {
  return (
    x + intensity * Math.max(blurred - x * bloomWeightCurve(x, BLOOM_CURVE.scale, BLOOM_CURVE.power, 1), 0)
  );
}

/** Reference white of the white balance (the sRGB / D65 display white's correlated colour temperature). */
export const WB_REF_K = 6504;
/** Look switch `whiteBalance`: the scene white the camera neutralises (fitted, see the unit doc). */
export const WB_KELVIN = 5400;

/** CIE 1931 xy of a blackbody at `t` kelvin (Kim et al. 2002 cubic fit, 1667 … 25000 K). */
export function planckXy(t: number): [number, number] {
  const T = Math.min(25000, Math.max(1667, t));
  const i = 1e3 / T;
  const x =
    T <= 4000
      ? -0.2661239 * i ** 3 - 0.2343589 * i ** 2 + 0.8776956 * i + 0.17991
      : -3.0258469 * i ** 3 + 2.1070379 * i ** 2 + 0.2226347 * i + 0.24039;
  const y =
    T <= 2222
      ? -1.1063814 * x ** 3 - 1.3481102 * x ** 2 + 2.18555832 * x - 0.20219683
      : T <= 4000
        ? -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867
        : 3.081758 * x ** 3 - 5.8733867 * x ** 2 + 3.75112997 * x - 0.37001483;
  return [x, y];
}

type M3 = number[]; // row-major 3×3

const SRGB_TO_XYZ: M3 = [
  0.4124564, 0.3575761, 0.1804375, 0.2126729, 0.7151522, 0.072175, 0.0193339, 0.119192, 0.9503041,
];
const XYZ_TO_SRGB: M3 = [
  3.2404542, -1.5371385, -0.4985314, -0.969266, 1.8760108, 0.041556, 0.0556434, -0.2040259, 1.0572252,
];
const BRADFORD: M3 = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
const BRADFORD_INV: M3 = [
  0.9869929, -0.1470543, 0.1599627, 0.4323053, 0.5183603, 0.0492912, -0.0085287, 0.0400428, 0.9684867,
];

export function mul3(a: M3, b: M3): M3 {
  const o: M3 = new Array(9).fill(0);
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) o[r * 3 + c] += a[r * 3 + k] * b[k * 3 + c];
  return o;
}

export function apply3(m: M3, v: readonly number[]): [number, number, number] {
  return [0, 1, 2].map((r) => m[r * 3] * v[0] + m[r * 3 + 1] * v[1] + m[r * 3 + 2] * v[2]) as [
    number,
    number,
    number,
  ];
}

const xyToXYZ = ([x, y]: [number, number]): number[] => [x / y, 1, (1 - x - y) / y];

/**
 * Linear-sRGB matrix (row-major) that maps the Planckian white at `kelvin` to the one at `ref` (Bradford von
 * Kries); luminance of greys is kept. The identity at kelvin = ref.
 */
export function whiteBalanceMatrix(kelvin: number, ref = WB_REF_K): M3 {
  const src = apply3(BRADFORD, xyToXYZ(planckXy(kelvin)));
  const dst = apply3(BRADFORD, xyToXYZ(planckXy(ref)));
  const d: M3 = [dst[0] / src[0], 0, 0, 0, dst[1] / src[1], 0, 0, 0, dst[2] / src[2]];
  return mul3(XYZ_TO_SRGB, mul3(BRADFORD_INV, mul3(d, mul3(BRADFORD, SRGB_TO_XYZ))));
}

/** Correlated colour temperature (McCamy) of a linear-sRGB colour, for the unit's measurements and tests. */
export function cctOf(rgb: readonly number[]): number {
  const [X, Y, Z] = apply3(SRGB_TO_XYZ, rgb);
  const s = X + Y + Z;
  const n = (X / s - 0.332) / (0.1858 - Y / s);
  return 449 * n ** 3 + 3525 * n ** 2 + 6823.3 * n + 5520.33;
}

/**
 * The game's direct specular BRDF (normalised Blinn-Phong, no Fresnel or visibility), in three's units (/ π,
 * as its Lambert term): F0 · (n + 2) / (8π) · N·H^n, n = 2 / α⁴ − 2 with α the material roughness (≥ 0.045 as
 * three clamps it for punctual lights).
 */
export function gameSpecular(f0: number, roughness: number, nDotH: number): number {
  const a = Math.max(roughness, 0.045);
  const n = Math.max(0, 2 / a ** 4 - 2);
  return ((f0 * (n + 2)) / (8 * Math.PI)) * Math.max(0, nDotH) ** n;
}
