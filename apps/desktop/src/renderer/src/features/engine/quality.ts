/** Render quality presets (Settings.render.quality). */
import type { Settings } from '@r6/shared';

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
}

export const QUALITY: Record<Settings['render']['quality'], QualityPreset> = {
  low: { dpr: 1, shadowMapSize: 0, anisotropy: 2, lodBias: 0.6, maxTextureSize: 512, ao: 0.6 },
  medium: { dpr: 1, shadowMapSize: 2048, anisotropy: 4, lodBias: 0.85, maxTextureSize: 1024, ao: 0.8 },
  high: { dpr: 1.5, shadowMapSize: 4096, anisotropy: 8, lodBias: 1, maxTextureSize: 2048, ao: 1 },
  ultra: { dpr: 2, shadowMapSize: 4096, anisotropy: 16, lodBias: 1.5, ao: 1 },
};

export function qualityOf(s: Settings): QualityPreset {
  return QUALITY[s.render?.quality] ?? QUALITY.high;
}

/** Shadows are on when the setting allows and the preset has a shadow map. */
export function shadowsOn(s: Settings): boolean {
  return !!s.render?.shadows && qualityOf(s).shadowMapSize > 0;
}
