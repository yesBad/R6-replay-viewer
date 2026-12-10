/** MapScene builder: input provider, options and build report (local to unit 12). */
import type { Box3, FloorInfo } from '@r6/shared';
import type { DecodedMesh, MapPlacements, MaterialDef, TextureData } from '../contracts';
import type { BreakableStats } from './breakables';

export interface ForgeStat {
  size: number;
  mtimeMs: number;
}

/**
 * Everything the builder reads. The default implementation (`forgeSource`) calls units 09–11
 * (`readMapPlacements`, `decodeMesh`, `readMaterial`, `readTextureMap`); tests inject a synthetic one.
 */
export interface MapSceneSource {
  placements(worldId: string): Promise<MapPlacements>;
  mesh(uid: bigint): Promise<DecodedMesh | undefined>;
  material(uid: bigint): Promise<MaterialDef | undefined>;
  /** Best tier ≤ `tierCap` of a TextureMap. */
  texture(uid: bigint, tierCap: number): Promise<TextureData | undefined>;
  /** Forge file name that holds a resource (feeds the cache stamp). */
  forgeOf?(uid: bigint): string | undefined;
  /** Current size + mtime of a forge file; undefined = missing. Without it the scene is not cached. */
  forgeStat?(name: string): ForgeStat | undefined;
  /** Every forge file name of the install (adding/removing forges invalidates the cache). */
  forgeNames?(): string[];
  /** Decoder version: bump when units 09–11 change their output for the same forges (part of the cache key). */
  version?: string;
  gameBuild?: string;
}

export interface MapSceneBuildOptions {
  /** Input provider (default: `forgeSource(ctx.forge)`). */
  source?: MapSceneSource;
  /** Texture tier cap 0..4 (default `ctx.textureTier`, i.e. settings.assets.textureTier). */
  textureTier?: number;
  /** Culling grid cell size in metres (XY) for the playable area (default 32). */
  cellSize?: number;
  /** Backdrop cells are `cellSize × backdropCellFactor` (default 4). */
  backdropCellFactor?: number;
  /** Instances farther than this from the playable bounds are dropped (default 600 m). */
  backdropCullDistance?: number;
  /** Static / prop instances farther than this from the playable bounds become `backdrop` (default 80 m). */
  backdropMargin?: number;
  /** Margin added around the derived playable bounds (default 20 m). */
  playableMargin?: number;
  /** Explicit playable bounds (default: breakables' bounds, else the 5–95 % core of the instances). */
  playableBounds?: Box3;
  /** Merge static / backdrop singletons per cell × material (default true). */
  merge?: boolean;
  /** Groups with `count × vertexCount ≤ budget` are merged too (default 2048). */
  mergeSmallVertexBudget?: number;
  /** Vertex cap of one merged chunk (default 65536 → u16 indices). */
  mergeMaxVertices?: number;
  /** Max LODs kept per mesh (default 4). */
  maxLods?: number;
  /** LOD k is used up to `radius × lodScale × 2^k` metres (default 12). */
  lodScale?: number;
  /** LOD k is used up to at least `minLodDistance × (k + 1)` metres (default 10). */
  minLodDistance?: number;
  /** Write `entityUids` for instanced groups (default true). */
  entityUids?: boolean;
  /** Max bytes per geometry/instance buffer file before spilling into `geometry-<n>.bin` (default 256 MiB). */
  maxBufferBytes?: number;
  /** Floors (default: `@r6/game-data` `mapByWorldId(worldId).floors`). */
  floors?: FloorInfo[];
  /** Write a scene even when nothing could be placed (default false → throws). Empty scenes are never cached. */
  allowEmpty?: boolean;
}

export interface ResolvedBuildOptions {
  textureTier: number;
  cellSize: number;
  backdropCellFactor: number;
  backdropCullDistance: number;
  backdropMargin: number;
  playableMargin: number;
  playableBounds?: Box3;
  merge: boolean;
  mergeSmallVertexBudget: number;
  mergeMaxVertices: number;
  maxLods: number;
  lodScale: number;
  minLodDistance: number;
  entityUids: boolean;
  maxBufferBytes: number;
  floors?: FloorInfo[];
  maxCoordinate: number;
}

/** `v` when it is a finite number, else `fallback` (NaN / Infinity / undefined never reach the builder). */
function num(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function resolveBuildOptions(o: MapSceneBuildOptions, ctxTier: number): ResolvedBuildOptions {
  return {
    textureTier: Math.max(0, Math.min(4, Math.round(num(o.textureTier, num(ctxTier, 2))))),
    cellSize: Math.max(1, num(o.cellSize, 32)),
    backdropCellFactor: Math.max(1, Math.round(num(o.backdropCellFactor, 4))),
    backdropCullDistance: Math.max(0, num(o.backdropCullDistance, 600)),
    backdropMargin: Math.max(0, num(o.backdropMargin, 80)),
    playableMargin: Math.max(0, num(o.playableMargin, 20)),
    playableBounds: o.playableBounds,
    merge: o.merge ?? true,
    mergeSmallVertexBudget: Math.max(0, num(o.mergeSmallVertexBudget, 2048)),
    mergeMaxVertices: Math.max(256, num(o.mergeMaxVertices, 65536)),
    maxLods: Math.max(1, Math.round(num(o.maxLods, 4))),
    lodScale: Math.max(0, num(o.lodScale, 12)),
    minLodDistance: Math.max(0.1, num(o.minLodDistance, 10)),
    entityUids: o.entityUids ?? true,
    maxBufferBytes: Math.max(1 << 16, num(o.maxBufferBytes, 256 * 1024 * 1024)),
    floors: o.floors,
    maxCoordinate: 100_000,
  };
}

/** What happened during a build (written to `cache.json`, printed by the CLI). */
export interface MapSceneBuildReport {
  worldId: string;
  cached: boolean;
  entities: number;
  placed: number;
  invalidMatrices: number;
  unresolvedMeshes: number;
  unresolvedInstances: number;
  emptyMeshes: number;
  /** Meshes whose packed content equals an earlier uid's (shared MapMesh). */
  dedupedMeshes: number;
  uniqueMeshes: number;
  meshVariants: number;
  mirroredInstances: number;
  culledBackdrop: number;
  reclassifiedBackdrop: number;
  backdropLodReduced: number;
  /** Instances dropped because all their materials are engine helper volumes (never drawn). */
  helperInstances: number;
  instancedGroups: number;
  /** Instanced groups that carry the game's LOD switch distances (`lodDistances`). */
  gameLodGroups: number;
  /** Instanced groups whose instances have different LOD selectors (the first one is used). */
  gameLodConflicts: number;
  /** Unit 135: optional World layers the placements refer to, their placement groups and source instances. */
  optionalLayers?: { layers: number; groups: number; instances: number };
  mergedParts: number;
  mergedChunks: number;
  materials: number;
  unresolvedMaterials: number;
  textures: number;
  unresolvedTextures: number;
  droppedTextures: number;
  trimmedTextures: number;
  truncatedMipChains: number;
  degenerateTriangles: number;
  outOfRangeTriangles: number;
  prunedLods: number;
  cells: number;
  playableBounds: Box3;
  /** Breakable objects (`manifest.breakables`) by kind, surfaces and pieces (unit 34). */
  breakables?: BreakableStats;
  /**
   * Unit 69: scene-referred materials (by uid), how many the GI bake measured and how many took the map's
   * median baked / scene-strength `ratio` (`MapMaterial.emissiveSceneBaked`).
   */
  bakedEmissive?: { candidates: number; measured: number; inferred: number; ratio?: number; ms: number };
  forges: string[];
  timingsMs: Record<string, number>;
  warnings: string[];
}
