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
   * Unit 94: with `clipLater`, compile the clipped programs with the scene gate's sweep, while the loading
   * screen is still up (a warm-up it waits for), instead of `clipDelayMs` after the map shows. Only while
   * `engine.experiment({ sceneWarm })` is on (false: `clipDelayMs` later, as before).
   */
  clipDuringLoad: boolean;
  /**
   * While the loading screen covers the scene and the map is loading, the engine ticks every this many ms
   * instead of every frame (0: every frame, as before).
   */
  holdMs: number;
  /**
   * Merged chunks keep the LODs of the items that carry the game's LOD distances, so the culler can draw each
   * item at its own LOD (map/batching.ts ChunkLodData; drawn only while `engine.experiment({ gameLod })` > 0).
   * Costs the coarser LODs' vertices and a CPU copy of the chunks' indices (false: LOD0 only, as before).
   */
  chunkItemLods: boolean;
  /**
   * Unit 116: the merged chunks of one material share one vertex array (map/chunkShare.ts), so the ones three
   * draws back to back can go out in one multi-draw (`engine.experiment({ chunkMultiDraw })`). Same vertices and
   * triangles; 16-bit chunk indices of groups past 65,535 vertices become 32-bit (false: every chunk its own
   * vertex buffers, as before).
   */
  chunkShare: boolean;
  /**
   * Unit 98: fetch the geometry buffers, merge the static chunks and build every raycast BVH in the map
   * worker (map/mapPrep.worker.ts) while the main thread loads the textures; the BVHs are complete when the map
   * is shown (false: all of it on the main thread, BVHs built lazily after the reveal, as before).
   */
  worker: boolean;
  /** Texture fetch / build / upload jobs in flight during a map load. */
  textureConcurrency: number;
  /**
   * Unit 135: draw only the map layers the round loads: main layers, and the optional layers its game mode,
   * game-mode settings, playlist or `additionaltags` switch on (map/roundLayers.ts). Leaves out other modes'
   * objective props and set dressing the game never shows, such as the closed panels over Chalet's breakable
   * windows (false: every layer, as before).
   */
  roundLayers: boolean;
  /** Test aid (unit 98): `stats.digest`, a hash of the built map and seeded rays (map/mapDigest.ts). */
  digest: boolean;
}

export const MAP_LOAD_TUNING: Readonly<MapLoadTuning> = {
  clipLater: true,
  clipLaterAll: true,
  finishLinked: true,
  clipDelayMs: 15_000,
  clipDuringLoad: true,
  holdMs: 250,
  chunkItemLods: true,
  chunkShare: true,
  worker: true,
  textureConcurrency: 12,
  roundLayers: true,
  digest: false,
};

export const mapLoadTuning: MapLoadTuning = { ...MAP_LOAD_TUNING };
