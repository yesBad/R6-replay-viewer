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
  /**
   * Linear RGB as stored, max component normally 1. The engine scales it by the power as is (unit 47:
   * dim colours such as (0.12, 0.02, 0.03) at 1,000 lm exist, and the GI bake matches unnormalised
   * colours), so a saturated colour emits less luminous flux than `lumens`.
   */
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
   * Room fills (huge power, e.g. 137,325 lm; one per room, clip box = the room). They are not in the GI
   * bake (unit 47) and are not drawn as realtime lamps; the viewer adds them to its relit probes,
   * exposure-compensated (unit 62, docs/research/lighting.md § Room fills).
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
 * Sky / sun estimate derived from the baked GI: the top probe layer of the coarsest exterior volume,
 * looking up / down and around the horizon. Since version 2 `MapLighting.environment.sun` holds the
 * map's own sun; the estimate remains for the sky irradiance and as a fallback.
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

/** The world's sun (unit 47), from its sky-settings resource. */
export interface MapSun {
  /** Compass azimuth as stored (degrees); the replay-frame azimuth is 90° − this. */
  azimuthDeg: number;
  elevationDeg: number;
  /** Unit vector towards the sun (replay frame). */
  direction: Vec3;
  /**
   * Sun colour at the ground, linear RGB (reddened with low elevation). Same units as the sky SH
   * (≈ GI units): read as the sun's irradiance at normal incidence.
   */
  color: Vec3;
  /** Sun colour above the atmosphere (same red as `color`). */
  baseColor?: Vec3;
  /** Unknown fields kept for research: f32 at payload offsets 24, 28, 32, 60, 64, 68. */
  raw?: number[];
}

/** Tone curve of the world's post settings (unit 47). */
export interface MapToneCurve {
  /** Operator code (6 on every PvP map). */
  type: number;
  /**
   * Hable / Uncharted 2 filmic parameters: f(x) = (x(ax + cb) + de) / (x(ax + b) + df) − e/f, output
   * f(x) / f(w). Clubhouse and Chalet use Hable's published set; most maps share a much flatter one.
   */
  hable: { a: number; b: number; c: number; d: number; e: number; f: number; w: number };
  /**
   * The component's other floats: f32 #0, #1, #9..#17 (meaning unknown). Unit 57: the game's SDR
   * colour-correction shaders do not use the Hable curve either (it has a fixed curve, see
   * docs/research/lighting.md § Display chain); #0 (500) is likely the HDR-output peak in nits.
   */
  raw: number[];
}

/**
 * Auto-exposure block of the world's post settings (unit 57): the tone component's tail, in the order the
 * game's exposure shader (`AutoExposure` constant buffer, docs/research/lighting.md § Auto-exposure) reads
 * it. The shader meters EV = log2(5464 · Y) over the HDR frame (mean log luminance, EV100), adds
 * `compensation` lerped between whole EVs, clamps to [`minEv`, `maxEv`], and sets the exposure to
 * key · 5464 / 2^EV'. It then moves log2 exposure with a damped spring (ω = 6 / T), T = `adaptTimes[0]`
 * while the exposure falls and `adaptTimes[1]` while it rises; T ≤ 0 snaps.
 */
export interface MapExposure {
  /** Compensation in EV added to the metered EV, one entry per whole EV100 from −10 to 21 (32 entries). */
  compensation: number[];
  /** EV100 range of the compensated exposure. */
  minEv: number;
  maxEv: number;
  /** Adaptation times (s): [exposure falling (scene brighter), exposure rising (scene darker)]; 0 = instant. */
  adaptTimes: [number, number];
  /**
   * The value after the times, read as the shader's exposure key (0.75 on most maps, 0.6 on Villa, Kanal,
   * Lair and three others, 1 on Calypso): the one constant the shader takes from the CPU that the block
   * does not otherwise fill, and it matches the Villa / Calypso offset of the game frames. Relative: the
   * absolute factor is fitted (unit 57).
   */
  key: number;
  /**
   * Values not decoded: the flag byte before the block (1 on every map), the float before the 32 entries
   * (0 on every PvP map), and the third value after the range (5 … 14 on most maps; the manual-EV slot?).
   */
  raw: number[];
}

/** Colour-grading LUT (unit 47). */
export interface MapColorLut {
  /** TextureMap uid. */
  uid: U64;
  /** Cube size: 16. */
  size: 16;
  /**
   * RGBA8 strip 256×16 in `MapLighting.buffers`: texel (r + 16·g, b) holds the graded colour of input
   * (r, g, b)/15. Applied to display-referred (sRGB-encoded) colour after the tone curve.
   */
  data: MapLightingView & { format: 'rgba8'; width: 256; height: 16 };
}

/**
 * Sky panorama of the world's sky dome (unit 53): the HDR texture of the sky-settings dome component's
 * material. Shared dome mesh (a full sphere, standard lat-long UVs); the texture holds the upper
 * hemisphere only: row 0 (`v` = 0) is the horizon, the last row the zenith, `v` = elevation / 90°. The
 * first two rows are black on every map (a border, not sky); nothing covers the lower hemisphere (the
 * renderer fades to a ground colour there). Every map's panorama has its sun at `u` = 0.5; the dome turns so
 * that column faces the compass azimuth `rotationDeg` (it matches the data sun within ~4° on 6 of 8 maps
 * checked): compass(u) = rotationDeg + 360° · (u − 0.5), `u` growing clockwise seen from above.
 */
export interface MapSkyPanorama {
  /** TextureMap uid of the panorama, and the dome material uid. */
  uid: U64;
  material: U64;
  /** Compass azimuth (deg) of the panorama's centre column (material f32 @162). */
  rotationDeg: number;
  /**
   * Radiance multiplier (material f32 @166): texel × intensity ≈ GI units. Over 7 maps with a sky, the
   * panorama's upward irradiance × intensity is 0.5–4.8× the sky SH (median 1.8×) across a 400× range of
   * intensities (0.0005 Oregon … 0.2 Border).
   */
  intensity: number;
  /** The material's other floats kept for research: f32 @170, @174 (unknown). */
  raw?: number[];
  /** BC6H unsigned blocks, one mip, in `MapLighting.buffers[data.buffer]` (its own file). */
  data: MapLightingView & { format: 'bc6h-uf16'; width: number; height: number };
}

/**
 * Environment settings of the world (unit 47): the sky-settings and post-settings resources its GI
 * manager entity names. Every field is optional; readers keep their estimates for missing ones.
 */
export interface MapEnvironment {
  /** Entity naming the settings, and the two resources. */
  entity: U64;
  skySettings: U64;
  postSettings: U64;
  sun?: MapSun;
  /**
   * Sky ambient, 3-band SH in Unity packing: SHAr, SHAg, SHAb (L1 xyz + L0), SHBr, SHBg, SHBb, SHC.rgb
   * (27 floats). Evaluating at a normal n (replay frame) gives irradiance / π.
   */
  skySH?: number[];
  /** Haze colour (artists' 8-bit picks / 255, i.e. sRGB-encoded) and the component's other floats. */
  haze?: { color: Vec3; raw: number[] };
  tone?: MapToneCurve;
  /** Auto-exposure settings (lighting v4, unit 57). */
  exposure?: MapExposure;
  lut?: MapColorLut;
  /** Sky panorama (lighting v3, unit 53). */
  sky?: MapSkyPanorama;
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
  /** Sun, sky ambient, haze, tone curve and grading from the world's settings (version ≥ 2). */
  environment?: MapEnvironment;
  /** What was looked for and not found (e.g. no sun entity in the map forges). */
  notes?: string[];
}

declare module './mapscene' {
  interface MapSceneManifest {
    /** Lighting (unit 38); absent in scenes built without it. */
    lighting?: MapLightingRef;
  }
}
