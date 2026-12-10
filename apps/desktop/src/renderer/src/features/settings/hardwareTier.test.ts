import { describe, expect, it } from 'vitest';
import {
  classifyGpu,
  gpuName,
  type HardwareProbe,
  hardwareTier,
  LOW_TIER_DRAW_DISTANCE,
  tierSettings,
} from './hardwareTier';

const angle = (vendor: string, name: string, id = '0x00001234') =>
  `ANGLE (${vendor}, ${name} (${id}) Direct3D11 vs_5_0 ps_5_0, D3D11)`;

/** The reference machine (docs/DEVELOPMENT.md): a Quadro P2200 under ANGLE, 76 logical cores. */
const REFERENCE: HardwareProbe = {
  renderer: angle('NVIDIA', 'NVIDIA Quadro P2200', '0x00001C31'),
  vendor: 'Google Inc. (NVIDIA)',
  maxTextureSize: 16384,
  cores: 76,
  memoryGB: 8,
};

describe('gpuName', () => {
  it('takes the GPU out of an ANGLE string', () => {
    expect(gpuName(REFERENCE.renderer)).toBe('NVIDIA Quadro P2200');
    expect(gpuName(angle('Intel', 'Intel(R) UHD Graphics 620'))).toBe('Intel(R) UHD Graphics 620');
    expect(gpuName('Mesa Intel(R) Xe Graphics')).toBe('Mesa Intel(R) Xe Graphics');
  });
});

describe('classifyGpu', () => {
  const cases: [string, string, string, boolean][] = [
    // [renderer, class, tier, lowVram]
    [REFERENCE.renderer, 'discrete', 'high', false],
    [angle('NVIDIA', 'NVIDIA GeForce RTX 3060'), 'discrete', 'high', false],
    [angle('NVIDIA', 'NVIDIA GeForce GTX 1060 6GB'), 'discrete', 'high', false],
    [angle('NVIDIA', 'NVIDIA GeForce GTX 1650'), 'discrete', 'medium', false],
    [angle('NVIDIA', 'NVIDIA GeForce GTX 1050 Ti'), 'discrete', 'medium', false],
    [angle('NVIDIA', 'NVIDIA GeForce GTX 1050'), 'discrete', 'medium', true],
    [angle('NVIDIA', 'NVIDIA GeForce GTX 960M'), 'discrete', 'medium', false],
    [angle('NVIDIA', 'NVIDIA GeForce GT 1030'), 'discrete', 'low', true],
    [angle('NVIDIA', 'NVIDIA GeForce MX450'), 'discrete', 'low', true],
    [angle('NVIDIA', 'NVIDIA GeForce 940MX'), 'discrete', 'low', true],
    [angle('NVIDIA', 'NVIDIA Quadro P620'), 'discrete', 'low', true],
    [angle('NVIDIA', 'NVIDIA T600 Laptop GPU'), 'discrete', 'low', true],
    [angle('NVIDIA', 'NVIDIA Quadro P1000'), 'discrete', 'medium', false],
    [angle('NVIDIA', 'NVIDIA RTX A2000 Laptop GPU'), 'discrete', 'high', false],
    [angle('Intel', 'Intel(R) UHD Graphics 620'), 'integrated', 'low', true],
    [angle('Intel', 'Intel(R) Iris(R) Xe Graphics'), 'integrated', 'low', true],
    [angle('Intel', 'Intel(R) HD Graphics 4000'), 'integrated', 'low', true],
    [angle('Intel', 'Intel(R) Arc(TM) Graphics'), 'integrated', 'medium', true],
    [angle('Intel', 'Intel(R) Arc(TM) 140V GPU (16GB)'), 'integrated', 'medium', true],
    [angle('Intel', 'Intel(R) Arc(TM) A770 Graphics'), 'discrete', 'high', false],
    [angle('Intel', 'Intel(R) Arc(TM) B580 Graphics'), 'discrete', 'high', false],
    [angle('AMD', 'AMD Radeon(TM) Graphics'), 'integrated', 'low', true],
    [angle('AMD', 'AMD Radeon(TM) Vega 8 Graphics'), 'integrated', 'low', true],
    [angle('AMD', 'AMD Radeon RX Vega 11 Graphics'), 'integrated', 'low', true],
    [angle('AMD', 'AMD Radeon(TM) R7 Graphics'), 'integrated', 'low', true],
    [angle('AMD', 'AMD Radeon 760M'), 'integrated', 'low', true],
    [angle('AMD', 'AMD Radeon 780M'), 'integrated', 'medium', true],
    [angle('AMD', 'AMD Radeon(TM) 680M'), 'integrated', 'medium', true],
    [angle('AMD', 'AMD Radeon(TM) 8060S Graphics'), 'integrated', 'high', false],
    [angle('AMD', 'Radeon RX 580 Series'), 'discrete', 'high', false],
    [angle('AMD', 'AMD Radeon RX 6600'), 'discrete', 'high', false],
    [angle('AMD', 'AMD Radeon RX Vega 56'), 'discrete', 'high', false],
    [angle('AMD', 'Radeon RX 550 Series'), 'discrete', 'medium', true],
    [angle('AMD', 'AMD Radeon RX 6500 XT'), 'discrete', 'medium', false],
    [angle('AMD', 'AMD Radeon R7 200 Series'), 'discrete', 'medium', true],
    [
      'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
      'software',
      'low',
      true,
    ],
    [angle('Microsoft', 'Microsoft Basic Render Driver'), 'software', 'low', true],
    ['', 'unknown', 'high', false],
    ['Some Future GPU 9000', 'unknown', 'high', false],
  ];
  it.each(cases)('%s → %s / %s', (renderer, cls, tier, lowVram) => {
    const g = classifyGpu(renderer);
    expect({ cls: g.cls, tier: g.tier, lowVram: g.lowVram }).toEqual({ cls, tier, lowVram });
  });

  it('uses the vendor string when the renderer is vague', () => {
    expect(classifyGpu('Mesa DRI Graphics', 'Intel').cls).toBe('integrated');
  });
});

describe('hardwareTier', () => {
  it('keeps the reference machine (P2200, 76 threads) at high with no reasons', () => {
    expect(hardwareTier(REFERENCE)).toMatchObject({ tier: 'high', reasons: [] });
    expect(tierSettings(hardwareTier(REFERENCE))).toEqual({ quality: 'high' });
  });

  it('an integrated GPU is low, with reduced textures and a shorter draw distance', () => {
    const d = hardwareTier({
      ...REFERENCE,
      renderer: angle('Intel', 'Intel(R) Iris(R) Xe Graphics'),
      cores: 8,
    });
    expect(d.tier).toBe('low');
    expect(d.reasons).toEqual(['integrated GPU (Intel)']);
    expect(tierSettings(d)).toEqual({
      quality: 'low',
      maxDrawDistance: LOW_TIER_DRAW_DISTANCE,
      reducedTextures: true,
    });
  });

  it('caps by CPU threads, memory and texture size, naming what holds it back', () => {
    expect(hardwareTier({ ...REFERENCE, cores: 4 })).toMatchObject({
      tier: 'medium',
      reasons: ['4 CPU threads'],
    });
    expect(hardwareTier({ ...REFERENCE, cores: 2 })).toMatchObject({
      tier: 'low',
      reasons: ['2 CPU threads'],
    });
    expect(hardwareTier({ ...REFERENCE, memoryGB: 4 })).toMatchObject({
      tier: 'low',
      reasons: ['4 GB memory'],
    });
    expect(hardwareTier({ ...REFERENCE, maxTextureSize: 4096 })).toMatchObject({
      tier: 'low',
      reasons: ['4096 px textures'],
    });
    // unknown values do not cap
    expect(hardwareTier({ ...REFERENCE, cores: 0, memoryGB: undefined, maxTextureSize: 0 }).tier).toBe(
      'high',
    );
  });

  it('lists only the limits that set the tier', () => {
    const d = hardwareTier({ ...REFERENCE, renderer: angle('Intel', 'Intel(R) UHD Graphics 620'), cores: 4 });
    expect(d).toMatchObject({ tier: 'low', reasons: ['integrated GPU (Intel)'] });
  });

  it('a medium tier sets only the quality unless the GPU is short of memory', () => {
    const fast = hardwareTier({ ...REFERENCE, renderer: angle('NVIDIA', 'NVIDIA GeForce GTX 1650') });
    expect(tierSettings(fast)).toEqual({ quality: 'medium' });
    const apu = hardwareTier({ ...REFERENCE, renderer: angle('AMD', 'AMD Radeon 780M') });
    expect(tierSettings(apu)).toEqual({ quality: 'medium', reducedTextures: true });
  });
});
