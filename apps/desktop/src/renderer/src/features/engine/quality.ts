/**
 * Render quality presets (Settings.render.quality). Unit 107 rebuilt Low for low-end PCs (integrated GPUs):
 * it keeps the post chain (the game's exposure, tone curve and grading LUT, so the look stays the game's, and
 * Target 60 fps works) without MSAA, SSAO or bloom, with an edge-smoothing pass instead, a small static sun
 * shadow map, lower character LODs and a slower minimap. Medium, High and Ultra are unchanged.
 */
import type { Settings } from '@r6/shared';

export interface PostPreset {
  /** HDR target + post chain; false = direct render with renderer tone mapping (cheapest). */
  enabled: boolean;
  /** MSAA samples of the HDR target (0 = none). */
  msaa: number;
  bloom: boolean;
  /** Screen-space AO: 0 = off, 0.5 = half resolution, 1 = full resolution. */
  ssao: 0 | 0.5 | 1;
  /** Unit 107: edge smoothing after the composite (without MSAA; at full render scale). */
  fxaa?: boolean;
}

export interface QualityPreset {
  /** Device-pixel-ratio cap. */
  dpr: number;
  /** Sun shadow map size (0 = no shadows). */
  shadowMapSize: number;
  anisotropy: number;
  /** Multiplies LOD switch distances. */
  lodBias: number;
  /** Longest texture side kept (mips above are skipped); undefined = all. */
  maxTextureSize?: number;
  /** AO approximation strength. */
  ao: number;
  /** Baked GI: 0 = off, 1 = irradiance only (leaks through walls), 2 = with probe visibility. */
  gi: 0 | 1 | 2;
  /** Probe distance atlas texels (2 only): 8 = resampled (¼ memory), 16 = native. */
  giDistTexels: 8 | 16;
  /** Local light pool size (nearest N map lights per frame). */
  lights: number;
  /**
   * Unit 107: scale on a character's projected height before its LOD is picked (characters/lod.ts; below 1 =
   * lower levels sooner). Undefined = 1.
   */
  charLod?: number;
  /** Unit 107: minimap refresh interval (ms). Undefined = the engine's default (EngineProfile.ts). */
  minimapInterval?: number;
  post: PostPreset;
}

export const QUALITY: Record<Settings['render']['quality'], QualityPreset> = {
  low: {
    dpr: 1,
    // unit 107: a small sun shadow map, rendered only when something changes (load, destruction): without
    // one the sun reaches interiors (faded by the probes) and the sun bounce relight is off
    shadowMapSize: 1024,
    anisotropy: 2,
    lodBias: 0.6,
    maxTextureSize: 512,
    ao: 0.6,
    // visibility stays on: without it the 1 m interior probes next to exterior walls leak sky light that
    // is ~400× the interior level, which interior exposure turns white
    gi: 2,
    giDistTexels: 8,
    lights: 4,
    charLod: 0.6,
    minimapInterval: 100,
    // unit 107: the chain without its costly passes (MSAA ×4 was 4–5 ms of GPU on the reference card,
    // SSAO ~1 ms); before, low drew straight to the canvas with ACES and no auto-exposure or grading
    post: { enabled: true, msaa: 0, bloom: false, ssao: 0, fxaa: true },
  },
  medium: {
    dpr: 1,
    shadowMapSize: 2048,
    anisotropy: 4,
    lodBias: 0.85,
    maxTextureSize: 1024,
    ao: 0.8,
    gi: 2,
    giDistTexels: 8,
    lights: 8,
    post: { enabled: true, msaa: 4, bloom: true, ssao: 0 },
  },
  high: {
    dpr: 1.5,
    shadowMapSize: 4096,
    anisotropy: 8,
    lodBias: 1,
    maxTextureSize: 2048,
    ao: 1,
    gi: 2,
    giDistTexels: 8,
    lights: 16,
    post: { enabled: true, msaa: 4, bloom: true, ssao: 0.5 },
  },
  ultra: {
    dpr: 2,
    shadowMapSize: 4096,
    anisotropy: 16,
    lodBias: 1.5,
    ao: 1,
    gi: 2,
    giDistTexels: 16,
    lights: 24,
    post: { enabled: true, msaa: 4, bloom: true, ssao: 1 },
  },
};

export function qualityOf(s: Settings): QualityPreset {
  return QUALITY[s.render?.quality] ?? QUALITY.high;
}

export function shadowsOn(s: Settings): boolean {
  return !!s.render?.shadows && qualityOf(s).shadowMapSize > 0;
}
