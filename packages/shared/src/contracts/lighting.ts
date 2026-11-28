/**
 * Map lighting (phase 4, unit 38). Additive: a new `lighting.json` file next to a MapScene's
 * `manifest.json`, referenced by the optional `MapSceneManifest.lighting`. Scenes built before unit 38
 * have no `lighting` field; readers fall back to an estimated sun and sky.
 *
 * What the forge holds (docs/research/lighting.md):
 *  - local lights: point and spot lights with colour, luminous power (lumens), range, cones and an
 *    artist clip box;
 *  - baked GI: DDGI probe volumes (octahedral irradiance BC6H 8×8 per probe incl. a 1-texel border,
 *    octahedral mean/mean² distance RG16F 16×16 incl. border, per-probe offset + state RGBA16F).
 *
 * Everything is in the replay frame (metres, Z up). Ids are decimal-string u64 (see common.ts).
 */
import type { U64, Vec3 } from './common';

/** `MapSceneManifest.lighting`: where the lighting of a scene lives. */
export interface MapLightingRef {
  /** Manifest-relative uri of the `MapLighting` JSON (normally `lighting.json`). */
  uri: string;
  /** `MapLighting.version` of the file. */
  version: number;
  lights: number;
  giVolumes: number;
}

/** A byte range inside one of `MapLighting.buffers`. */
export interface MapLightingView {
  buffer: number;
  byteOffset: number;
  byteLength: number;
}

export interface MapLight {
  /** Entity uid in the map's world. */
  uid: U64;
  type: 'point' | 'spot';
  pos: Vec3;
  /** Unit direction a spot points to (the entity's local +Y). */
  dir?: Vec3;
  /** Linear RGB, max component normally 1. */
  color: Vec3;
  /** Luminous power in lumens (the forge value). */
  lumens: number;
  /** Attenuation range in metres (light reaches zero at this distance). */
  range: number;
  /** Emitter radius in metres (soft falloff near the source, specular highlight size). */
  sourceRadius: number;
  /** Spot cone half-angles in radians (inner = full intensity, outer = zero). */
  innerCone?: number;
  outerCone?: number;
  /**
   * Artist clip box: the light does not reach outside it (stops leaks through walls). World-space
   * AABB of the entity's local box.
   */
  clip?: { min: Vec3; max: Vec3 };
  /**
   * Lights the game only uses for the GI bake (huge power, e.g. 137,325 lm window fills): their light
   * is already in the probes; a renderer with GI must not add them again.
   */
  bakeOnly?: boolean;
  /** Raw fields kept for research (byte offsets relative to the light component). */
  raw?: { mode: number; flag: number; fade?: number };
}

/**
 * One DDGI probe volume. Probe (i, j, k), i < counts[0] etc., sits at
 * `origin + rotation · ((ijk − (counts − 1) / 2 + offset) · spacing)`, where `offset` (in spacing units)
 * and `state` (0 = active, 1 = inactive) come from the probe data texel.
 *
 * Atlases are 2D, row-major, row 0 first: probe (i, j, k) owns the tile at column i, row
 * `k · counts[1] + j`. Inside a tile, texel (x, y) with interior coordinates u, v ∈ [−1, 1] (x → u,
 * y → v) stores direction `octDecode(u, v)` with the standard octahedral map in the volume's local
 * frame (+Z = centre of the tile, −Z = corners). Tiles have a 1-texel border (RTXGI layout).
 */
export interface MapGiVolume {
  /** Volume entity uid. */
  uid: U64;
  /** GI blob uid (kind 0xDA9D16FF, `*_bnk_gidata.forge`). */
  blob: U64;
  counts: [number, number, number];
  spacing: Vec3;
  /** Grid centre (replay frame). */
  origin: Vec3;
  /** Local → replay rotation, row-major 3×3 (columns are the local axes). */
  rotation: [number, number, number, number, number, number, number, number, number];
  /** Irradiance atlas: BC6H unsigned blocks (4×4 texels, 16 bytes), `width × height` texels. */
  irradiance: MapLightingView & {
    format: 'bc6h-uf16';
    width: number;
    height: number;
    /** Texels per probe side including the border (8). */
    probeTexels: number;
  };
  /** Distance atlas: RG16F, half the mean ray distance and half the mean squared distance. */
  distance: MapLightingView & { format: 'rg16f'; width: number; height: number; probeTexels: number };
  /** Per-probe RGBA16F: xyz offset in spacing units, w state. `counts[0] × counts[1]·counts[2]` texels. */
  probes: MapLightingView & { format: 'rgba16f'; width: number; height: number };
  /** Bake parameters read from the volume entity (RTXGI meaning, best guess). */
  params: {
    /** Irradiance stored as E^(1/gamma). */
    irradianceGamma: number;
    normalBias: number;
    viewBias: number;
    distanceExponent?: number;
    hysteresis?: number;
  };
  /**
   * Per-probe irradiance summary for CPU use (exposure, ambient of objects without GI): RGBA16F, 3 texels
   * per probe in probe order: E(+Z), E(−Z), mean E of the four horizontal directions (rgb; GI units).
   */
  summary?: MapLightingView & { format: 'rgba16f'; texelsPerProbe: 3 };
  /** Rough active-probe stats for reports. */
  stats?: { active: number; inactive: number };
}

/**
 * Sky / sun estimate derived from the baked GI (the map forges hold no sun or sky entity): the top probe
 * layer of the coarsest exterior volume, looking up / down and around the horizon.
 */
export interface MapSkyEstimate {
  /** Sun azimuth in radians in the replay frame (0 = +X, π/2 = +Y): brightest side of the sky. */
  sunAzimuth: number;
  /** Brightest / dimmest low-sky irradiance ratio (≈ 1 overcast, > 3 a clear sun). */
  asymmetry: number;
  /** Mean irradiance (linear RGB, GI units = 2π · stored^gamma) looking straight up / down. */
  up: Vec3;
  down: Vec3;
  /** Volume the estimate comes from. */
  volume: U64;
}

export interface MapLighting {
  format: 'r6-lighting';
  version: number;
  worldId: U64;
  frame: 'replay-zup';
  builtAt: string;
  /** Manifest-relative binary files. */
  buffers: { uri: string; byteLength: number }[];
  lights: MapLight[];
  gi: MapGiVolume[];
  /** Sun / sky estimate from the GI (absent without an exterior volume). */
  sky?: MapSkyEstimate;
  /** What was looked for and not found (e.g. no sun entity in the map forges). */
  notes?: string[];
}

declare module './mapscene' {
  interface MapSceneManifest {
    /** Lighting (unit 38); absent in scenes built without it. */
    lighting?: MapLightingRef;
  }
}
