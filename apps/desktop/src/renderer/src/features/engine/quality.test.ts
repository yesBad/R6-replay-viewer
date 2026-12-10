import { defaultSettings, mergeSettings } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { QUALITY, qualityOf, shadowsOn } from './quality';

describe('quality presets', () => {
  it('High and Ultra are unchanged by unit 107 (reference look)', () => {
    expect(QUALITY.high).toEqual({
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
    });
    expect(QUALITY.ultra).toEqual({
      dpr: 2,
      shadowMapSize: 4096,
      anisotropy: 16,
      lodBias: 1.5,
      ao: 1,
      gi: 2,
      giDistTexels: 16,
      lights: 24,
      post: { enabled: true, msaa: 4, bloom: true, ssao: 1 },
    });
    expect(QUALITY.medium.post).toEqual({ enabled: true, msaa: 4, bloom: true, ssao: 0 });
  });

  it('Low keeps the post chain (exposure, tone curve, LUT) without its costly passes', () => {
    const low = QUALITY.low;
    expect(low.post).toEqual({ enabled: true, msaa: 0, bloom: false, ssao: 0, fxaa: true });
    expect(low.shadowMapSize).toBe(1024);
    expect(low.gi).toBe(2);
    expect(low.lights).toBe(4);
    expect(low.charLod).toBeLessThan(1);
    expect(low.minimapInterval).toBeGreaterThan(33);
    // only Low carries the unit 107 extras
    for (const q of ['medium', 'high', 'ultra'] as const) {
      expect(QUALITY[q].charLod).toBeUndefined();
      expect(QUALITY[q].minimapInterval).toBeUndefined();
      expect(QUALITY[q].post.fxaa).toBeUndefined();
    }
  });

  it('every preset is cheaper or equal to the one above', () => {
    const order = ['low', 'medium', 'high', 'ultra'] as const;
    for (let i = 1; i < order.length; i++) {
      const a = QUALITY[order[i - 1]];
      const b = QUALITY[order[i]];
      expect(a.dpr).toBeLessThanOrEqual(b.dpr);
      expect(a.shadowMapSize).toBeLessThanOrEqual(b.shadowMapSize);
      expect(a.lights).toBeLessThanOrEqual(b.lights);
      expect(a.post.msaa).toBeLessThanOrEqual(b.post.msaa);
      expect(a.post.ssao).toBeLessThanOrEqual(b.post.ssao);
    }
  });

  it('shadows follow the toggle and the preset', () => {
    const low = mergeSettings(defaultSettings(), { render: { quality: 'low' } });
    expect(qualityOf(low)).toBe(QUALITY.low);
    expect(shadowsOn(low)).toBe(true);
    expect(shadowsOn(mergeSettings(low, { render: { shadows: false } }))).toBe(false);
  });
});
