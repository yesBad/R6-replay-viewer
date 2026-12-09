import { type AutoQualityRecord, defaultSettings, mergeSettings, type Settings } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { autoQualityNote, decide, planAutoQuality, readRecord } from './autoQuality';
import type { HardwareProbe } from './hardwareTier';

const IGPU: HardwareProbe = {
  renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  vendor: 'Google Inc. (Intel)',
  maxTextureSize: 16384,
  cores: 8,
  memoryGB: 8,
};
const P2200: HardwareProbe = {
  ...IGPU,
  renderer: 'ANGLE (NVIDIA, NVIDIA Quadro P2200 (0x00001C31) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  vendor: 'Google Inc. (NVIDIA)',
  cores: 76,
};

/** Settings with a patch applied the way main applies `settings:update` (deep merge; null clears). */
function apply(s: Settings, patch: unknown): Settings {
  return mergeSettings(s, patch);
}
const withRender = (r: Partial<Settings['render']>): Settings =>
  mergeSettings(defaultSettings(), { render: r });

describe('planAutoQuality', () => {
  it('first run on an integrated GPU: Low, 400 m, reduced textures, and a record of it', () => {
    const p = planAutoQuality(defaultSettings(), IGPU, { now: 5 });
    expect(p).toEqual({
      render: {
        quality: 'low',
        maxDrawDistance: 400,
        reducedTextures: true,
        autoQuality: {
          tier: 'low',
          gpu: IGPU.renderer,
          at: 5,
          reasons: ['integrated GPU (Intel)'],
          applied: { quality: 'low', maxDrawDistance: 400, reducedTextures: true },
        },
      },
    });
  });

  it('the reference machine keeps every default (High) and only records the decision', () => {
    const p = planAutoQuality(defaultSettings(), P2200, { now: 1 });
    expect(p).toEqual({
      render: {
        autoQuality: {
          tier: 'high',
          gpu: P2200.renderer,
          at: 1,
          reasons: [],
          applied: { quality: 'high', maxDrawDistance: 600, reducedTextures: false },
        },
      },
    });
    const s = apply(defaultSettings(), p);
    expect(s.render).toMatchObject({ quality: 'high', maxDrawDistance: 600 });
    expect(s.render.reducedTextures).toBeUndefined();
    // and does nothing on the next start
    expect(planAutoQuality(s, P2200)).toBeNull();
  });

  it('never overrides an own choice', () => {
    // picked in Settings
    expect(planAutoQuality(withRender({ quality: 'ultra', qualityChosen: true }), IGPU)).toBeNull();
    expect(planAutoQuality(withRender({ quality: 'high', qualityChosen: true }), IGPU)).toBeNull();
    // a non-default quality from before unit 107: it is marked as chosen, nothing else changes
    expect(planAutoQuality(withRender({ quality: 'medium' }), IGPU)).toEqual({
      render: { qualityChosen: true },
    });
  });

  it('leaves a draw distance or texture setting the user changed', () => {
    const p = planAutoQuality(withRender({ maxDrawDistance: 900, reducedTextures: false }), IGPU, { now: 0 });
    const r = (p as { render: Partial<Settings['render']> }).render;
    expect(r.quality).toBe('low');
    expect(r.maxDrawDistance).toBeUndefined();
    // reducedTextures false is the default value: still ours
    expect(r.reducedTextures).toBe(true);
    // the draw distance is the user's: the record keeps the value the app would own (the default)
    expect(r.autoQuality?.applied).toEqual({ quality: 'low', maxDrawDistance: 600, reducedTextures: true });
  });

  it('a new GPU re-runs the detection, changing only what is still as it set it', () => {
    const first = apply(defaultSettings(), planAutoQuality(defaultSettings(), IGPU, { now: 1 }));
    expect(first.render.quality).toBe('low');
    // the user then raised the draw distance; the PC gets a dedicated GPU
    const edited = apply(first, { render: { maxDrawDistance: 800 } });
    const p = planAutoQuality(edited, P2200, { now: 2 });
    const next = apply(edited, p);
    expect(next.render.quality).toBe('high');
    expect(next.render.maxDrawDistance).toBe(800);
    expect(next.render.reducedTextures).toBe(false);
    expect(next.render.autoQuality).toMatchObject({ tier: 'high', gpu: P2200.renderer });
    // every applied key is rewritten (settings:update deep-merges): the user's 800 m stays theirs
    expect(next.render.autoQuality?.applied).toEqual({
      quality: 'high',
      maxDrawDistance: 400,
      reducedTextures: false,
    });
    expect(planAutoQuality(next, P2200)).toBeNull();
    // back on the integrated GPU: Low and reduced textures again, the draw distance still the user's
    const back = apply(next, planAutoQuality(next, IGPU, { now: 3 }));
    expect(back.render).toMatchObject({ quality: 'low', maxDrawDistance: 800, reducedTextures: true });
  });

  it('switching GPUs back and forth re-applies each tier in full (no stale record keys)', () => {
    let s = defaultSettings();
    for (const [probe, want] of [
      [IGPU, { quality: 'low', maxDrawDistance: 400, reducedTextures: true }],
      [P2200, { quality: 'high', maxDrawDistance: 600, reducedTextures: false }],
      [IGPU, { quality: 'low', maxDrawDistance: 400, reducedTextures: true }],
      [P2200, { quality: 'high', maxDrawDistance: 600, reducedTextures: false }],
    ] as const) {
      s = apply(s, planAutoQuality(s, probe, { now: 1 }));
      expect(s.render).toMatchObject(want);
      expect(s.render.autoQuality?.applied).toEqual(want);
    }
  });

  it('a quality changed since the last decision (without the Settings flag) counts as chosen', () => {
    const first = apply(defaultSettings(), planAutoQuality(defaultSettings(), IGPU, { now: 1 }));
    const edited = apply(first, { render: { quality: 'medium' } });
    expect(planAutoQuality(edited, P2200)).toEqual({ render: { qualityChosen: true } });
  });

  it('a forced tier (R6_HW_TIER) applies even on a fast GPU, and again when it changes', () => {
    const p = planAutoQuality(defaultSettings(), P2200, { forced: 'low', now: 3 });
    const s = apply(defaultSettings(), p);
    expect(s.render).toMatchObject({ quality: 'low', maxDrawDistance: 400, reducedTextures: true });
    expect(s.render.autoQuality).toMatchObject({ tier: 'low', reasons: ['set by R6_HW_TIER'] });
    expect(planAutoQuality(s, P2200, { forced: 'low' })).toBeNull();
    const m = apply(s, planAutoQuality(s, P2200, { forced: 'medium' }));
    // medium on a card with enough memory: the draw distance and full textures come back
    expect(m.render).toMatchObject({ quality: 'medium', maxDrawDistance: 600, reducedTextures: false });
  });

  it('does nothing without a probe (no WebGL 2) unless a tier is forced', () => {
    expect(planAutoQuality(defaultSettings(), null)).toBeNull();
    expect(decide(null, 'medium')?.tier).toBe('medium');
  });

  it('a forced tier gives the same settings on any GPU (low-VRAM exactly on low)', () => {
    for (const probe of [IGPU, P2200, null]) {
      expect(decide(probe, 'medium')?.gpu.lowVram).toBe(false);
      expect(decide(probe, 'low')?.gpu.lowVram).toBe(true);
      const m = apply(defaultSettings(), planAutoQuality(defaultSettings(), probe, { forced: 'medium' }));
      expect(m.render.reducedTextures ?? false).toBe(false);
    }
  });
});

describe('readRecord', () => {
  const good: AutoQualityRecord = {
    tier: 'medium',
    gpu: 'x',
    at: 1,
    reasons: ['4 CPU threads'],
    applied: { quality: 'medium' },
  };
  it('accepts a well-formed record and drops a broken one', () => {
    expect(readRecord(withRender({ autoQuality: good }))).toEqual(good);
    const bad = { ...good, tier: 'potato' } as unknown as AutoQualityRecord;
    expect(readRecord(withRender({ autoQuality: bad }))).toBeUndefined();
    const noApplied = { ...good, applied: undefined } as unknown as AutoQualityRecord;
    expect(readRecord(withRender({ autoQuality: noApplied }))).toBeUndefined();
  });
});

describe('autoQualityNote', () => {
  const rec: AutoQualityRecord = {
    tier: 'low',
    gpu: 'x',
    at: 1,
    reasons: ['integrated GPU (Intel)'],
    applied: { quality: 'low' },
  };
  it('says "chosen" while the quality is the detection\'s, "recommended" after an own pick', () => {
    expect(autoQualityNote(withRender({ quality: 'low', autoQuality: rec }))).toMatchObject({
      kind: 'chosen',
      quality: 'low',
    });
    expect(
      autoQualityNote(withRender({ quality: 'high', qualityChosen: true, autoQuality: rec })),
    ).toMatchObject({
      kind: 'recommended',
      quality: 'low',
    });
    expect(autoQualityNote(withRender({ quality: 'low', qualityChosen: true, autoQuality: rec }))).toBeNull();
    expect(autoQualityNote(defaultSettings())).toBeNull();
  });
});
