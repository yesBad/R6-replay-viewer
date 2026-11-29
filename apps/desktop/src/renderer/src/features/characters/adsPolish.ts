/**
 * Unit 56 (ads-polish) switches, all on by default. The e2e turns them off for before / after shots in one
 * run (`characters.adsPolish` hook); nothing else reads them.
 *   drawYield   the weapon's draw clip yields to the aimed pose by the replay ADS ramp (the replay zooms in
 *               while the draw would still run, so the game was already aiming)
 *   hipFallback a hip pair that maps the placeholder to itself takes the hip from the reload's first frame
 *   vmFov       the viewmodel is drawn at the game's 50° narrowed by the replay zoom (unit 26: a fixed 62°),
 *               so a magnified sight is as large on screen as in the game
 *   aimCentre   aimed, the weapon's aim point is put on the view axis sideways as well as vertically
 *   adsZoom     the ADS weight follows the replay zoom ((1 − zoom) / (1 − aimed zoom)) instead of unit 22's
 *               150 ms ramp that lagged it
 *   reticle     reticle masks keep their thin lines when minified, read at a fixed display brightness and
 *               put the sight's aim node (not the quad centre) on the sight axis
 */
export interface AdsPolishFlags {
  drawYield: boolean;
  hipFallback: boolean;
  vmFov: boolean;
  aimCentre: boolean;
  adsZoom: boolean;
  reticle: boolean;
}

export const adsPolish: AdsPolishFlags = {
  drawYield: true,
  hipFallback: true,
  vmFov: true,
  aimCentre: true,
  adsZoom: true,
  reticle: true,
};

/**
 * Unit 56 tuning read at draw time (NaN = the default), for the e2e calibration shots:
 *   reticleIntensity  the reticle's linear HDR value (× its colour) with `adsPolish.reticle` on
 *                     (`RETICLE_DISPLAY_INTENSITY` in optics/reticle.ts)
 *   vmFovBase         the viewmodel FOV at the hip, narrowed by the zoom (`GAME_VM_FOV` in viewmodel.ts)
 */
export const adsTuning = { reticleIntensity: Number.NaN, vmFovBase: Number.NaN };

/**
 * `characters.adsPolish(flags?)`: set some or all switches (true / false for all) and, for the e2e
 * calibration, `reticleIntensity` (NaN = the default); returns them.
 */
export function adsPolishHook(
  flags?: (Partial<AdsPolishFlags> & Partial<typeof adsTuning>) | boolean,
): AdsPolishFlags & typeof adsTuning {
  if (typeof flags === 'boolean')
    for (const k of Object.keys(adsPolish) as (keyof AdsPolishFlags)[]) adsPolish[k] = flags;
  else if (flags) {
    const { reticleIntensity, vmFovBase, ...rest } = flags;
    Object.assign(adsPolish, rest);
    if (reticleIntensity !== undefined) adsTuning.reticleIntensity = reticleIntensity;
    if (vmFovBase !== undefined) adsTuning.vmFovBase = vmFovBase;
  }
  return { ...adsPolish, ...adsTuning };
}
