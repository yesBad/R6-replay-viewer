/**
 * FROZEN MapScene cache format (written by @r6/forge `buildMapScene`, read by the renderer engine).
 *
 * Directory: `<cacheDir>/mapscene/<worldId>/`
 *   manifest.json   — MapSceneManifest (this file's types)
 *   *.bin           — binary buffers referenced by `buffers[i].uri` (relative to the manifest)
 *   textures/*.bin  — raw texture payloads (BCn blocks or RGBA8), one file per texture
 *
 * Coordinates: replay world frame (metres, Z up). The renderer applies `worldToThree`.
 * Instance matrices: 16 × f32 per instance, mesh-local → world, in three.js `Matrix4.elements`
 * order (column-major; translation at [12],[13],[14]) — identical to the raw entity matrix bytes.
 *
 * Version bumps are additive; readers must ignore unknown fields.
 */
import type { U64 } from './common';
import type { FloorInfo } from './maps';

export type Box3 = { min: [number, number, number]; max: [number, number, number] };

export interface BufferView {
  buffer: number; // index into manifest.buffers
  byteOffset: number;
  byteLength: number;
}

export interface MapBuffer {
  uri: string; // relative to manifest.json
  byteLength: number;
}

export type VertexFormat = 'f32x3' | 'f32x2' | 'f16x2' | 'snorm8x4' | 'unorm8x4' | 'u8x4' | 'u16x4';

export interface VertexAttribute {
  view: BufferView;
  format: VertexFormat;
}

export interface MapSubmesh {
  /** Offset into the index buffer, in indices. */
  start: number;
  /** Number of indices (multiple of 3). */
  count: number;
  /** Material slot (resolved through the placement's `materials`). */
  slot: number;
}

export interface MapMeshLod {
  submeshes: MapSubmesh[];
  /** Suggested max view distance in metres for this LOD (undefined = last LOD). */
  maxDistance?: number;
}

export interface MapMesh {
  id: number;
  uid?: U64;
  vertexCount: number;
  attributes: {
    position: VertexAttribute; // f32x3 (mesh-local, metres)
    normal?: VertexAttribute; // snorm8x4 or f32x3
    tangent?: VertexAttribute; // snorm8x4
    /**
     * f32x2 or f16x2. D3D / glTF convention: v = 0 is the first texel row of the texture payload.
     * Textures are uploaded unflipped (BCn CompressedTextures can't be flipped), so the writer stores
     * the source's D3D v (DecodedMesh's GL-flipped v' is converted back: v = 1 - v', tangent w negated).
     */
    uv0?: VertexAttribute;
    color?: VertexAttribute; // unorm8x4
  };
  index: { view: BufferView; type: 'u16' | 'u32' };
  /** lods[0] = full detail. */
  lods: MapMeshLod[];
  bounds: Box3;
  /**
   * Fraction (0..1) of lods[0]'s edges, after welding coincident positions, used by only one triangle:
   * about 0 for closed solids (walls, props), high for open surfaces (leaf cards, tree canopies, planes).
   * Absent in scenes built before it existed.
   */
  openEdges?: number;
}

export type TextureFormat = 'bc1' | 'bc3' | 'bc4' | 'bc5' | 'bc7' | 'rgba8' | 'rgba16f';

export interface MapTextureMip {
  byteOffset: number;
  byteLength: number;
  width: number;
  height: number;
}

export interface MapTexture {
  id: number;
  uid?: U64;
  uri: string; // relative to manifest, e.g. "textures/123.bin"
  format: TextureFormat;
  width: number;
  height: number;
  srgb: boolean;
  mips: MapTextureMip[];
  role?: 'albedo' | 'normal' | 'spec' | 'mask' | 'detail' | 'emissive' | 'other';
}

export interface MapMaterial {
  id: number;
  uid?: U64;
  albedo?: number; // texture id
  normal?: number; // texture id (BC5: XY only, reconstruct Z)
  spec?: number;
  /**
   * Tint mask (unit 37; single channel R, levels 0 / ½ / 1): the main-layer tint is
   * mix(`tints[1]`, `tints[0]`, R).
   */
  mask?: number;
  /**
   * Base colour multiplier / fallback colour when there's no albedo (linear RGBA 0..1). Alpha is the
   * opacity for alphaMode 'blend' (glass: 0.35).
   */
  color: [number, number, number, number];
  alphaMode: 'opaque' | 'mask' | 'blend';
  alphaCutoff?: number;
  doubleSided?: boolean;
  /** Free-form hint for shading (e.g. "glass", "foliage", "decal", "emissive", "light"). */
  hint?: string;
  /** Emissive map (texture id), shown as emissive × emissiveColor. */
  emissive?: number;
  /** Linear RGB emissive multiplier; default [1, 1, 1] with an emissive map, none without. */
  emissiveColor?: [number, number, number];
  /** Detail map (texture id); tiling scale unknown. */
  detail?: number;
  /** Depth write; default `alphaMode !== 'blend'`. False for decals. */
  depthWrite?: boolean;
  /** Polygon offset [factor, units] (three.js polygonOffsetFactor/Units); decals pull towards the camera. */
  polygonOffset?: [number, number];

  // ── unit 37 (map materials). All optional; absent = the behaviour above. ──
  /**
   * Meaning of `spec` channels. 'r6': R metalness, G gloss (roughness = 1 − G), B specular reflectance
   * (F0 = 0.08 · B; 0.5 = the usual 4 %). Absent: G read as gloss only.
   */
  specPacking?: 'r6';
  /** UV transform of the main layer (albedo, normal, spec, mask, emissive, height); absent = identity. */
  uv?: MapUvTransform;
  /** Main-layer height map (texture id, BC4 R) used by the layer blend. */
  height?: number;
  /** Main-layer height is the albedo alpha (no height map; BC3 / BC7 albedo). */
  heightInAlpha?: boolean;
  /** Second texture layer, painted over the main one by vertex colour alpha (weight 1 − a). */
  layer2?: MapMaterialLayer;
  /** Height-blend parameters for `layer2`. */
  blend?: MapLayerBlend;
  /**
   * Linear RGB albedo multipliers: `tints[0]` where `mask` = 1, `tints[1]` where it is 0 (blended between;
   * without a `mask`, `tints[0]` everywhere); `tints[2]` multiplies the `layer2` albedo. Per-instance colour variation is baked into
   * material variants (one MapMaterial per distinct tint set).
   */
  tints?: [number, number, number][];
  /** Emissive mask (texture id, R channel): where the emissive map glows. */
  emissiveMask?: number;
  /** Multiplier of `emissive` × `emissiveColor` (default 1). */
  emissiveIntensity?: number;
  /**
   * Unit 65: the material's emissive strength as stored (header A0 − 49, 6·2ⁿ / 1024 steps, uncapped) and
   * its header weight A0 − 53 (0 / 1, rarely between). The game's emissive term has an exposure-compensated
   * part and a scene-referred part (× the exposure). The weight looks like the share of the scene-referred
   * part, but registered frames show it does not select the mode alone
   * (docs/research/lighting.md § Unit 65). Renderers that read the strength ignore `emissiveIntensity`
   * (unit 37's display-referred estimate).
   */
  emissiveStrength?: number;
  emissiveScene?: number;
  /**
   * Unit 66: the scene-referred emissive strength, strength × weight (A0 − 53) × the header scene factor
   * A0 − 45. The game's term is (M.x / exposure + M.y) × instance terms × colour: `emissiveStrength` scales
   * the exposure-compensated M.x and this scales the scene-referred M.y (× the exposure), each up to one
   * constant (docs/research/lighting.md § Unit 66). Absent = 0: exposure-compensated only.
   */
  emissiveSceneStrength?: number;
  /**
   * Unit 69: the scene-referred term measured in the map's own GI bake: the median radiance (GI units,
   * luminance) the baked DDGI probes received from this material, per unit of luminance of linear
   * `emissiveColor` × the mean emissive texture (× glow mask) over its area. Present only on materials
   * with `emissiveSceneStrength` that the bake's probes see; 0 = the bake shows no emission. Renderers
   * that read it draw the scene-referred part as this × the exposure per GI unit, in place of
   * `emissiveSceneStrength` × a fitted constant (docs/research/map3d.md § 9.7, unit 69).
   */
  emissiveSceneBaked?: number;
  /** Detail normal map (texture id, BC5) tiled `detailNormalScale` times over the main-layer UV. */
  detailNormal?: number;
  detailNormalScale?: number;
}

/** uv' = uv · scale + offset (applied to mesh UV0). */
export interface MapUvTransform {
  scale: [number, number];
  offset: [number, number];
}

/** Second texture layer of a layered (vertex-painted) material. Texture ids. */
export interface MapMaterialLayer {
  albedo?: number;
  normal?: number;
  spec?: number;
  /** Height map (BC4 R). */
  height?: number;
  /** Height is the albedo alpha. */
  heightInAlpha?: boolean;
  uv?: MapUvTransform;
}

/**
 * Layer weight (unit 37 estimate): p = 1 − a (a = vertex colour alpha), t = p + ((hB − hA) · scale + bias) ·
 * 4p(1 − p), w = saturate((t − 0.5) · max(sharpness, 1) + 0.5); h = layer heights (0.5 without one).
 */
export interface MapLayerBlend {
  sharpness: number;
  bias: number;
  scale: number;
}

export interface MapPlacementGroup {
  mesh: number; // mesh id
  /** Material id per mesh slot. */
  materials: number[];
  /** 16 × f32 per instance (see header comment). */
  instances: BufferView;
  count: number;
  kind: 'static' | 'breakable' | 'prop' | 'backdrop';
  breakableGroup?: number;
  /** Entity uids (parallel to instances) — optional, for debugging/picking. */
  entityUids?: U64[];
  bounds: Box3; // world-space bounds of all instances
  cell?: number;
  /**
   * The game's LOD switch distances (from the wrapper's LOD selector): LOD k of the mesh is drawn while the
   * camera is within `lodDistances[k]` × the instance's bounding radius (mesh bounds half diagonal × its
   * largest axis scale) of the instance's bounds centre; the last LOD has no entry. Merged chunks (identity
   * instances) carry distances that keep every part at or finer than its own LOD. Absent: no selector.
   */
  lodDistances?: number[];
  /**
   * Unit 135: the optional World layers (indices into `MapSceneManifest.layers`) that hold these instances. The
   * game draws them only in rounds that switch one of those layers on (`layerSources`). Absent: a main layer
   * holds them, always drawn.
   */
  layers?: number[];
}

/** Unit 135: an optional World layer that holds placements (forge `world/layers.ts`). */
export interface MapLayer {
  /** Layer resource uid. */
  uid: U64;
  /** The tag that switches the layer on (a mode, setting or playlist lists it; or header `additionaltags`). */
  tag: U64;
}

export interface MapCell {
  id: number;
  bounds: Box3;
  groups: number[]; // indices into placements
}

export interface MapSceneManifest {
  format: 'r6-mapscene';
  version: 1;
  worldId: U64;
  mapKey?: string;
  name?: string;
  builtAt: string;
  source: { gameBuild?: string; stamp: string; textureTier: number };
  frame: 'replay-zup';
  bounds: Box3;
  buffers: MapBuffer[];
  meshes: MapMesh[];
  materials: MapMaterial[];
  textures: MapTexture[];
  placements: MapPlacementGroup[];
  cells?: MapCell[];
  floors?: FloorInfo[];
  /** Unit 135: the optional World layers placements refer to (`MapPlacementGroup.layers`). */
  layers?: MapLayer[];
  /**
   * Unit 135: game mode, game-mode setting and playlist uids (header `gamemodeid`, `gmsetting`,
   * `playlistcategory`) the builder knows → the `layers` each switches on. A round whose game mode is not listed
   * draws every layer.
   */
  layerSources?: Record<U64, number[]>;
  stats: { meshes: number; instances: number; triangles: number; textures: number; textureBytes: number };
}

/**
 * Phases a map scene build job reports through `assets:progress` (`ExtractionProgress.phase`), in the order
 * the forge build runs them (`packages/forge/src/mapscene/{builder,index}.ts`, `lighting/hook.ts`). A
 * finished job reports `cached` (fresh cache hit) or `done`. The loading screen gives each phase a share of
 * the build stage (unit 96); `packages/forge/src/mapscene/phases.test.ts` fails when the build reports a
 * phase missing here, and the loading screen's own test fails when a phase here has no share.
 */
export const MAP_SCENE_BUILD_PHASES = [
  'placements',
  'meshes',
  'materials',
  'textures',
  'pack',
  'lighting',
  'emissive-bake',
  'validate',
] as const;
export type MapSceneBuildPhase = (typeof MAP_SCENE_BUILD_PHASES)[number];
