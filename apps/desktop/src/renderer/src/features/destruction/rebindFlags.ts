/**
 * Unit 110 switches (`engine.experiment`, docs/units/110-round-destruction.md): the round change's destruction
 * rebind.
 *  - `destructionRebind`: a rebind resets only the map objects an earlier round wrote, zeroes only the hole
 *    tiles it stamped and uploads only those state records (runtime.ts `bindRound`); off: every object, the
 *    whole atlas and both state textures, as before.
 *  - `destructionShadowWarm`: the shadow-pass depth programs of the breakable chunks are compiled ahead, with
 *    the next round's warm-up and at the rebind; the rebind's static shadow refresh waits (at most 3 s) for the
 *    ones still linking (./depthWarm.ts); off: the refresh compiles them inside the shadow pass, as before.
 * All are exact: the same state, the same programs, less work; only the shadow refresh after a rebind can come
 * a few frames later.
 */
const DEFAULTS = { rebind: true, shadowWarm: true };
export const rebindFlags = { ...DEFAULTS };

export function applyRebindExperiment(o: Record<string, unknown>): void {
  if (o.reset) Object.assign(rebindFlags, DEFAULTS);
  if (typeof o.destructionRebind === 'boolean') rebindFlags.rebind = o.destructionRebind;
  if (typeof o.destructionShadowWarm === 'boolean') rebindFlags.shadowWarm = o.destructionShadowWarm;
}

export function rebindExperimentState(): Record<string, boolean> {
  return {
    destructionRebind: rebindFlags.rebind,
    destructionShadowWarm: rebindFlags.shadowWarm,
  };
}
