/**
 * Unit 119 switches (lighting update and lighting GPU cost), a leaf module: the light pool, the clusters and the
 * lighting rig read them; `./lightingCostSwitches.ts` sets them from `engine.experiment`.
 *  - `lightCost` (CPU, exact): the light pool tests the frustum per grid cell, the cluster build is skipped when
 *    its inputs equal the last frame's, cells the range sphere misses per depth slice are not visited, a full
 *    cell keeps its weakest slot, and only changed texels are uploaded (./lightingPool.ts,
 *    ./lightingClusters.ts);
 *  - `skyLate` (GPU): the sky dome is drawn after the opaque world, at the far plane with a depth test, so
 *    covered pixels skip its shader (./lighting.ts).
 * `giGammaSkip` (GPU, the GI probes' `pow` skipped when the volume's gamma is 2) is a uniform
 * (`lightingUniforms.r6GiGammaSkip`, ./lightingShader.ts).
 */
export const LIGHT_COST_DEFAULT = true;
export const SKY_LATE_DEFAULT = true;
export const GI_GAMMA_SKIP_DEFAULT = true;

export const lightCostFlags = { on: LIGHT_COST_DEFAULT, skyLate: SKY_LATE_DEFAULT };
