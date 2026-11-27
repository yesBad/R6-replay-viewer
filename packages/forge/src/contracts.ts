/**
 * Inter-unit contracts inside @r6/forge (FROZEN shapes; additive changes only).
 * Producers → consumers:
 *   world (09)   → MapPlacements      → mapscene (12)
 *   mesh (10)    → DecodedMesh        → mapscene (12), character (13)
 *   material (11)→ MaterialDef/TextureData → mapscene (12), character (13)
 *   sound/media (14) → MediaIndex     → codecs (15), wwise (16), soundmap (17), r6snd handler
 *   sound/wwise (16) → WwiseBank/Voice → soundmap (17)
 */
import type { ExtractionProgress, JobKind, MapTexture } from '@r6/shared';
import type { Forge } from './core/forge';

// ─────────────── jobs ───────────────

export interface JobContext {
  forge: Forge;
  /** Asset cache dir (see @r6/shared assets.ts for the frozen layout). */
  cacheDir: string;
  jobId: string;
  kind: JobKind;
  key?: string;
  force?: boolean;
  /** Max texture tier (0..4) for maps/characters. */
  textureTier: number;
  signal?: AbortSignal;
  progress(p: Omit<ExtractionProgress, 'jobId' | 'kind' | 'key' | 'state'>): void;
  log(msg: string): void;
}

// ─────────────── world / placements (unit 09) ───────────────

export interface PlacementInstance {
  /** Entity uid (0x3ADFCF6C). */
  entityUid: bigint;
  /** 16 floats, column-major (three.js Matrix4.elements order), mesh-local → world (replay frame). */
  matrix: Float32Array;
  /** Mesh (CompiledMeshObject 0xABEB2DFB) uid. */
  meshUid: bigint;
  /** Material uid per mesh slot (0x505A2021). */
  materialUids: bigint[];
  kind: 'static' | 'breakable' | 'prop' | 'backdrop';
  breakableGroup?: number;
}

export interface MapPlacements {
  worldId: string;
  worldUid: bigint;
  packageName?: string;
  /** Forges that contributed (map forge + shared merged forges). */
  forges: string[];
  instances: PlacementInstance[];
  bounds: { min: [number, number, number]; max: [number, number, number] };
  stats: { entities: number; placed: number; unresolved: number; breakableGroups: number };
}

// ─────────────── meshes (unit 10) ───────────────

export interface DecodedSubmesh {
  /** First index (in indices) and count. */
  start: number;
  count: number;
  /** Material slot. */
  slot: number;
}

export interface DecodedMeshLod {
  submeshes: DecodedSubmesh[];
}

export interface DecodedMesh {
  uid: bigint;
  vertexCount: number;
  positions: Float32Array; // xyz, mesh-local metres
  normals?: Float32Array; // xyz
  tangents?: Float32Array; // xyzw
  uv0?: Float32Array; // uv (V already flipped for GL: v' = 1 - v when the source stores D3D v)
  uv1?: Float32Array;
  colors?: Uint8Array; // rgba8
  joints?: Uint16Array; // 4 per vertex (skinned)
  weights?: Float32Array; // 4 per vertex
  indices: Uint32Array;
  lods: DecodedMeshLod[];
  bounds: { min: [number, number, number]; max: [number, number, number] };
  /** Skinned meshes: bone palette (bone hash per joint index). */
  bonePalette?: number[];
}

// ─────────────── materials & textures (unit 11) ───────────────

export interface TextureData {
  uid: bigint;
  /** Chosen tier (0..4). */
  tier: number;
  format: MapTexture['format'];
  width: number;
  height: number;
  srgb: boolean;
  /** Raw payload (BCn blocks / rgba8) for all mips, largest first. */
  data: Uint8Array;
  mips: { byteOffset: number; byteLength: number; width: number; height: number }[];
}

export interface MaterialDef {
  uid: bigint;
  albedo?: bigint; // TextureMap uid
  normal?: bigint;
  spec?: bigint;
  mask?: bigint;
  color: [number, number, number, number];
  alphaMode: 'opaque' | 'mask' | 'blend';
  alphaCutoff?: number;
  doubleSided?: boolean;
  hint?: string;
}

// ─────────────── sound (units 14–17) ───────────────

export interface MediaIndexEntry {
  id: number;
  hash32?: number;
  kind: 'vorbis' | 'pcm' | 'plug';
  source: 'inmemory' | 'prefetch' | 'stream';
  forge: string;
  /** Resource uid that holds the media (bank or RIFF/PLUG resource). */
  resourceUid: string;
  /** Byte range inside the resource payload. */
  offset: number;
  length: number;
  channels: number;
  rate: number;
  samples?: number;
  bankId?: number;
}

export interface MediaIndex {
  version: 1;
  builtAt: string;
  banks: { id: number; uid: string; forge: string; name?: string; size: number }[];
  media: MediaIndexEntry[];
  stats: { banks: number; inMemory: number; riff: number; streamedResolved: number; streamedTotal: number };
}

export interface WwiseVoice {
  mediaId: number;
  source: 'inmemory' | 'prefetch' | 'stream' | 'plugin';
  pluginId?: number;
  gainDb: number;
  pitchCents: number;
  lpf?: number;
  loop: boolean;
  delayMs: number;
  /** Container path for debugging. */
  path?: number[];
}

export interface WwiseBank {
  id: number;
  version: number;
  name?: string;
  /** HIRC objects by id (parsed lazily by unit 16). */
  objects: Map<number, { type: number; offset: number; size: number }>;
  events: number[];
  bytes: Uint8Array;
}
