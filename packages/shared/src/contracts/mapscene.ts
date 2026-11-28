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
  stats: { meshes: number; instances: number; triangles: number; textures: number; textureBytes: number };
}
