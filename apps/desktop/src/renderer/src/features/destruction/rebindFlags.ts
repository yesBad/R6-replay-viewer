import { invoke } from '../../bridge';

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
 *
 * Unit 130 switches (docs/units/130-round-shader-stall.md):
 *  - `destructionMapDepth`: when a map loads, the depth programs of every shadow-caster state its breakable
 *    chunks can take in any round (each chunk solid, holed when it has a procedural object, and plain) are
 *    compiled under the loading screen (./depthWarm.ts); off: per round only, at the next-round warm-up or the
 *    rebind. Read when a map is bound (an A/B of the first load sets it at launch, `R6_EXPERIMENT`).
 *  - `destructionDepthDirect`: the depth stand-ins compile with three's `compile` and a wait for their own
 *    programs; off: through the engine's `compileAsync`, which also queued them for its clipped key (two
 *    depth programs with fog that no shadow pass draws, built during every round change).
 *  - `destructionPace`: the rebind's variants that have no program yet are held in the program gate and compiled
 *    through `compilePrograms` (main key, then clipped key; paced by the engine, ../engine/EngineCompilePace.ts)
 *    (./bindWarm.ts); off: all of them in one `compileAsync` at the bind, as before. Only when they compile changes: a held chunk draws once its program links, as with
 *    the program gate.
 *
 * Unit 134 switch (docs/units/134-hole-edges.md):
 *  - `holeEdges`: holes in runtime-cut surfaces get a jagged outline, the wall's exposed layers around the cut and
 *    soot around blast holes (./edges.ts); off: the unit 35 rim (a light ragged band). A uniform of the same
 *    programs, so switching it compiles nothing.
 */
const DEFAULTS = {
  rebind: true,
  shadowWarm: true,
  mapDepth: true,
  depthDirect: true,
  pace: true,
  edges: true,
};
export const rebindFlags = { ...DEFAULTS };

export function applyRebindExperiment(o: Record<string, unknown>): void {
  if (o.reset) Object.assign(rebindFlags, DEFAULTS);
  if (typeof o.destructionRebind === 'boolean') rebindFlags.rebind = o.destructionRebind;
  if (typeof o.destructionShadowWarm === 'boolean') rebindFlags.shadowWarm = o.destructionShadowWarm;
  if (typeof o.destructionMapDepth === 'boolean') rebindFlags.mapDepth = o.destructionMapDepth;
  if (typeof o.destructionDepthDirect === 'boolean') rebindFlags.depthDirect = o.destructionDepthDirect;
  if (typeof o.destructionPace === 'boolean') rebindFlags.pace = o.destructionPace;
  if (typeof o.holeEdges === 'boolean') rebindFlags.edges = o.holeEdges;
}

export function rebindExperimentState(): Record<string, boolean> {
  return {
    destructionRebind: rebindFlags.rebind,
    destructionShadowWarm: rebindFlags.shadowWarm,
    destructionMapDepth: rebindFlags.mapDepth,
    destructionDepthDirect: rebindFlags.depthDirect,
    destructionPace: rebindFlags.pace,
    holeEdges: rebindFlags.edges,
  };
}

/** Launch options → the unit 110 / 130 switches (e2e A/B of a first load: set before the map binds). */
export function applyLaunchRebind(launch: { e2e?: boolean; experiment?: Record<string, unknown> }): void {
  if (launch.e2e && launch.experiment) applyRebindExperiment(launch.experiment);
}

// the launch options arrive before the player screen (and so the first map load) exists
void invoke('app:getLaunchOptions').then(applyLaunchRebind, () => undefined);
