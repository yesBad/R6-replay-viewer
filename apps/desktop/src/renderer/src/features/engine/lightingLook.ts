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
 *
 * Checked and not changed: the game's world resolve applies the SSAO to the GI, the clustered lamps and the
 * sun specular (strength `SSAOProvider[4].x`) and to the sun diffuse (`[4].y`), i.e. to nearly all light, as
 * the viewer's composite does; both strengths are CPU constants (docs/research/lighting.md § Look parity).
 */

export interface LookFlags {
  meter: boolean;
  diffuseEnergy: boolean;
}

export const LOOK_DEFAULTS: Readonly<LookFlags> = Object.freeze({
  meter: false,
  diffuseEnergy: true,
});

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
