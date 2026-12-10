/**
 * Look-parity switches (2026-12, spec 86-look-parity; docs/research/lighting.md § Look parity). Each is a
 * change to the shading or the post chain, read from the game's shaders, switched for A/B with
 * `engine.experiment({ look: { <key>: boolean } })` (`reset` restores the defaults below). They change no
 * cached data.
 *
 * - `meter`: the exposure meter weights every pixel the same, as the game's histogram pass does when its
 *   weight mask is off (compute s00477: weight 1 unless `AutoExposure` reg34.w ≠ 0), and clamps each pixel's
 *   luminance to the histogram's EV100 range −10 … 21 in game units. Off: unit 38's centre-weighted meter
 *   with the top of the frame (sky) counting half. **Off by default**: the exposure key (unit 60,
 *   `GAME_EXPO_KEY_LOG2`) was fitted with the centre-weighted meter, and the uniform one moves views inside
 *   a map's EV range by 0 … −0.42 EV (spec 86), so it needs that refit first; and whether the game runs with
 *   its weight mask on (the `LocalExposure` pass draws one) is not known.
 * - `diffuseEnergy`: diffuse = light × albedo · (1 − metal) (/ π), without three's energy loss on it (direct
 *   × (1 − F_Schlick), indirect × (1 − single − multiple scattering)), as the game's world resolve forms it
 *   (s02505 / s02551: diffuse colour `albedo − albedo · metal`, no Fresnel or multiscatter factor; the DDGI
 *   variant × 1/π). Off: three's `RE_Direct_Physical` / `RE_IndirectSpecular_Physical` split.
 * - `hubKey`: the exposure key factor raised by `HUB_KEY_EV`, fitted on the four registered hub-video frames
 *   (docs/research/lighting.md § Level). They sit 0.6 … 1.25 EV above the viewer at unit 60's key
 *   (`GAME_EXPO_KEY_LOG2`, fitted on the UI map art), on every frame and nearly every region, and they follow
 *   each map's minimum-EV clamp; Fortress' frame meters at its range's edge, where only the key moves the level,
 *   so the gap is not a radiance scale. Off: unit 60's key (`engine.tune({ expoKey })` still overrides the base).
 *
 * - `gameBloom` (unit 132): the game's bloom form. Bright pass x · saturate(x / 16)² per channel (compute s00301:
 *   x · I · saturate(k · x)^p, no threshold) instead of unit 38's soft knee at 1 that let lit walls and floors
 *   bloom; composite x + I · max(B − x · w(x), 0) = max(x · (1 − I · w) + I · B, x) with the chain at unit energy
 *   (s02320) instead of adding 0.06 × the chain, so flat bright areas are not lifted; I = 0.25 fitted to the
 *   garage window's halo (post/grade.ts, docs/units/132-bloom-grade.md).
 * - `whiteBalance` (unit 132): a Bradford white balance from a 5400 K Planckian white to 6504 K on the exposed HDR
 *   colour before the display curve, fitted on the four registered in-engine frames (`engine.tune({ wbKelvin })`).
 * - `gameSpecular` (unit 132): sun and lamp specular as the game's world resolve forms it, normalised Blinn-Phong
 *   F0 · (n + 2) / 8 · N·H^n without Fresnel or visibility, instead of three's GGX · Smith · Schlick, whose Fresnel
 *   reaches 1 at grazing angles (a low sun glares off floors 10–25× brighter than F0).
 *
 * Checked and not changed: the game's world resolve applies the SSAO to the GI, the clustered lamps and the
 * sun specular (strength `SSAOProvider[4].x`) and to the sun diffuse (`[4].y`), i.e. to nearly all light, as
 * the viewer's composite does; both strengths are CPU constants (docs/research/lighting.md § Look parity).
 */

export interface LookFlags {
  meter: boolean;
  diffuseEnergy: boolean;
  hubKey: boolean;
  gameBloom: boolean;
  whiteBalance: boolean;
  gameSpecular: boolean;
}

export const LOOK_DEFAULTS: Readonly<LookFlags> = Object.freeze({
  meter: false,
  diffuseEnergy: true,
  hubKey: true,
  gameBloom: true,
  whiteBalance: true,
  gameSpecular: true,
});

/**
 * EV added to the exposure key factor by `hubKey`: the mean of the four registered hub frames' frame-wide
 * log2(game / viewer) of exposed luminance at unit 60's key (+0.92 / +1.24 / +0.96 / +0.60).
 */
export const HUB_KEY_EV = 0.93;

/** log2 of the key factor in use: `base` (the tune's `expoKey`) plus `HUB_KEY_EV` while `hubKey` is on. */
export function lookKeyLog2(base: number): number {
  return base + (lookFlags.hubKey ? HUB_KEY_EV : 0);
}

/** The live switches (read by the post chain and the lighting shader every frame). */
export const lookFlags: LookFlags = { ...LOOK_DEFAULTS };

/** Apply the known boolean keys of `o` (others ignored); `null` restores the defaults. Returns a copy. */
export function setLookFlags(o: Partial<Record<keyof LookFlags, unknown>> | null): LookFlags {
  if (!o) Object.assign(lookFlags, LOOK_DEFAULTS);
  else
    for (const k of Object.keys(LOOK_DEFAULTS) as (keyof LookFlags)[])
      if (typeof o[k] === 'boolean') lookFlags[k] = o[k] as boolean;
  return { ...lookFlags };
}
