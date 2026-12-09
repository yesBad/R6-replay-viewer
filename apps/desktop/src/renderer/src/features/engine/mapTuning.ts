/**
 * Map load switches (A/B through `engine.experiment({ mapLoad: { … } })`; defaults are the shipped
 * behaviour). Read when a load starts, so an experiment takes effect on the next `engine.reloadMap()`.
 */
export interface MapLoadTuning {
  /**
   * Show the map once its main-view programs are linked; the clipped ones (overhead view only) compile in
   * the background afterwards (false: wait for both, as before).
   */
  clipLater: boolean;
  /**
   * `renderer.compileAsync` (destruction variants, other systems' precompiles) builds the main-view programs
   * now and queues the clipped ones like the map's (false: both now, as before).
   */
  clipLaterAll: boolean;
  /** Run three's first-use checks of a program as soon as it is linked, not on its first draw. */
  finishLinked: boolean;
  /** How long after the map is ready the background compile of its clipped programs starts (ms). */
  clipDelayMs: number;
  /**
   * While the loading screen covers the scene and the map is loading, the engine ticks every this many ms
   * instead of every frame (0: every frame, as before).
   */
  holdMs: number;
  /**
   * Coarser levels built per merged chunk from its meshes' own LODs (0: LOD0 only, as before); shown by
   * distance when `cullTuning.chunkLods` is on (map/culling.ts).
   */
  chunkLodLevels: number;
}

export const MAP_LOAD_TUNING: Readonly<MapLoadTuning> = {
  clipLater: true,
  clipLaterAll: true,
  finishLinked: true,
  clipDelayMs: 15_000,
  holdMs: 250,
  chunkLodLevels: 0,
};

export const mapLoadTuning: MapLoadTuning = { ...MAP_LOAD_TUNING };
