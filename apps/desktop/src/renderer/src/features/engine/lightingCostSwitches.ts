/**
 * Unit 119 `engine.experiment` switches (lighting update and lighting GPU cost), kept out of Engine.ts:
 *  - `lightCost` (./lightingPool.ts, ./lightingClusters.ts): the light pool and cluster build do the same
 *    work for less CPU (grid frustum test, reuse when nothing changed, per-slice cell cut, changed-texel upload);
 *  - `giGammaSkip` (./lightingShader.ts `r6GiGammaSkip`): GI volumes stored at gamma 2 skip the per-probe `pow`;
 *  - `skyLate` (./lighting.ts): the sky dome drawn after the opaque world with a depth test.
 * `reset` restores the defaults. Returns the switches' state for the experiment result.
 */
import {
  GI_GAMMA_SKIP_DEFAULT,
  LIGHT_COST_DEFAULT,
  lightCostFlags,
  SKY_LATE_DEFAULT,
} from './lightingCostFlags';
import { lightingUniforms } from './lightingShader';

export function lightCostSwitches(o: Record<string, unknown>): Record<string, unknown> {
  if (o.reset) {
    lightCostFlags.on = LIGHT_COST_DEFAULT;
    lightCostFlags.skyLate = SKY_LATE_DEFAULT;
    lightingUniforms.r6GiGammaSkip.value = GI_GAMMA_SKIP_DEFAULT ? 1 : 0;
  }
  if (typeof o.lightCost === 'boolean') lightCostFlags.on = o.lightCost;
  if (typeof o.skyLate === 'boolean') lightCostFlags.skyLate = o.skyLate;
  if (typeof o.giGammaSkip === 'boolean') lightingUniforms.r6GiGammaSkip.value = o.giGammaSkip ? 1 : 0;
  return {
    lightCost: lightCostFlags.on,
    skyLate: lightCostFlags.skyLate,
    giGammaSkip: lightingUniforms.r6GiGammaSkip.value > 0.5,
  };
}
