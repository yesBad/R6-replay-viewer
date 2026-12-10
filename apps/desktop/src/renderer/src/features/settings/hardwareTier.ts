/**
 * Unit 107: hardware tier from what the renderer can see of the PC (pure, unit-tested).
 *
 * Inputs: the WebGL unmasked renderer string (`WEBGL_debug_renderer_info`; under ANGLE it reads like
 * `ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)`), the GPU's
 * `MAX_TEXTURE_SIZE`, `navigator.hardwareConcurrency` and `navigator.deviceMemory` (GB, capped at 8 by the
 * browser). WebGL has no VRAM figure, so video memory is inferred from the GPU class: integrated GPUs share
 * system memory, and a few entry discrete cards have 2 GB.
 *
 * Tiers (what each sets: `tierSettings`):
 *   high   — today's defaults (Render quality High): any discrete GPU not listed below, and an unknown one.
 *   medium — Render quality Medium: entry discrete cards (GTX 750 … 1650 and their mobile parts, RX 460 /
 *            550 / 560 / 6400 / 6500, Quadro P1000 / T1000), the fast integrated GPUs (Radeon 680M / 780M /
 *            880M / 890M, Intel Arc integrated), and any PC with 4 or fewer logical cores.
 *   low    — Render quality Low and a 400 m draw distance: other integrated GPUs (Intel HD / UHD / Iris,
 *            Radeon Vega and "Radeon Graphics" APUs), the weakest discrete chips (GT, MX, GeForce 9xxM, Quadro
 *            P400–P620 / T400 / T600), software renderers, 2 or fewer logical cores, 4 GB of memory or less,
 *            and GPUs whose largest texture is under 8192 px.
 * Low-VRAM devices (integrated, software, the 2 GB cards) below high also get Reduced texture memory.
 */
import type { HardwareTier, Settings } from '@r6/shared';

export interface HardwareProbe {
  /** Unmasked WebGL renderer string ('' when the extension is unavailable). */
  renderer: string;
  /** Unmasked WebGL vendor string ('' when unavailable). */
  vendor: string;
  /** gl.MAX_TEXTURE_SIZE (0 when unknown). */
  maxTextureSize: number;
  /** navigator.hardwareConcurrency (logical cores; 0 when unknown). */
  cores: number;
  /** navigator.deviceMemory in GB (quantised, at most 8); undefined when unavailable. */
  memoryGB?: number;
}

/** What kind of GPU the renderer string names. */
export type GpuClass = 'software' | 'integrated' | 'discrete' | 'unknown';

export interface GpuInfo {
  cls: GpuClass;
  /** The tier the GPU alone supports. */
  tier: HardwareTier;
  /** Shares system memory or has 2 GB or less. */
  lowVram: boolean;
  /** Short label for the reasons. */
  label: string;
}

export interface TierDecision {
  tier: HardwareTier;
  gpu: GpuInfo;
  /** What holds the PC at this tier (empty on high). */
  reasons: string[];
}

/** Settings a tier applies. */
export interface TierSettings {
  quality: Settings['render']['quality'];
  maxDrawDistance?: number;
  reducedTextures?: boolean;
}

/** Draw distance (m) the low tier sets (the slider's default is 600). */
export const LOW_TIER_DRAW_DISTANCE = 400;

const SOFTWARE = /swiftshader|basic render driver|llvmpipe|softpipe|software rasteri[sz]er/;
/** "Radeon", "Radeon(TM)" or "Radeon (TM)" followed by spaces. */
const RADEON = String.raw`radeon\s*(?:\(tm\))?\s*`;
const AMD_FAST_APU = new RegExp(`${RADEON}(?:680|780|880|890)m\\b`);
const AMD_STRONG_APU = new RegExp(`${RADEON}80[56]0s\\b`);
const AMD_APU = new RegExp(
  `${RADEON}graphics\\b|\\bvega\\s?(?:[1-9]|1[01])\\b|${RADEON}\\d{3}m\\b|${RADEON}r[2-7] graphics`,
);
const AMD_ENTRY = new RegExp(
  `\\brx\\s?(?:460|550x?|560x?|640|6300m?|6400|6500\\s?(?:xt|m)?)\\b|\\br[57] \\d{3}x?\\b|${RADEON}[56][2-4]\\dx?\\b`,
);
const AMD_2GB = new RegExp(`\\brx\\s?(?:460|550)\\b|\\br[57] \\d{3}x?\\b|${RADEON}[56][2-4]\\dx?\\b`);
const NV_LOW =
  /\bgt\s?\d{3,4}\b|\bmx\s?\d{3}\b|geforce \d{3}mx?\b|quadro (?:p[456]\d0|k\d+)\b|\bt[46]00\b|\bnvs\b/;
const NV_ENTRY = /\bgtx\s?(?:7[5-9]0|9[56]0|10[35]0|16[35]0)\b|\bgtx\s?\d{3,4}m\b|quadro p1000\b|\bt1000\b/;
const NV_2GB = /\bgtx\s?(?:7[5-9]0|9[56]0)\b|\bgtx\s?1050\b(?!\s*ti)/;

/** The GPU name inside an ANGLE renderer string ("ANGLE (Vendor, <name> (0x…) Direct3D11 …)"), else the input. */
export function gpuName(renderer: string): string {
  const s = renderer.trim();
  const m = /^ANGLE \([^,]*,\s*(.+?)\s*(?:\(0x[0-9a-f]+\)|Direct3D|OpenGL|Vulkan|,|\)$)/i.exec(s);
  return (m?.[1] ?? s).trim();
}

/** Classify a GPU from its renderer string (and the vendor string, when the renderer is vague). */
export function classifyGpu(renderer: string, vendor = ''): GpuInfo {
  const r = renderer.toLowerCase();
  const all = `${r} ${vendor.toLowerCase()}`;
  if (!r.trim()) return { cls: 'unknown', tier: 'high', lowVram: false, label: 'unknown GPU' };
  if (SOFTWARE.test(all)) return { cls: 'software', tier: 'low', lowVram: true, label: 'software rendering' };

  if (/nvidia|geforce|quadro|\brtx\b|\bgtx\b/.test(r)) {
    if (NV_LOW.test(r)) return { cls: 'discrete', tier: 'low', lowVram: true, label: 'entry GPU' };
    if (NV_ENTRY.test(r))
      return { cls: 'discrete', tier: 'medium', lowVram: NV_2GB.test(r), label: 'entry GPU' };
    return { cls: 'discrete', tier: 'high', lowVram: false, label: 'NVIDIA GPU' };
  }
  if (/\bamd\b|radeon|\bati\b/.test(r)) {
    if (AMD_STRONG_APU.test(r))
      return { cls: 'integrated', tier: 'high', lowVram: false, label: 'Radeon 8000S' };
    if (AMD_FAST_APU.test(r))
      return { cls: 'integrated', tier: 'medium', lowVram: true, label: 'integrated GPU (Radeon)' };
    if (AMD_APU.test(r))
      return { cls: 'integrated', tier: 'low', lowVram: true, label: 'integrated GPU (Radeon)' };
    if (AMD_ENTRY.test(r))
      return { cls: 'discrete', tier: 'medium', lowVram: AMD_2GB.test(r), label: 'entry GPU' };
    return { cls: 'discrete', tier: 'high', lowVram: false, label: 'AMD GPU' };
  }
  if (/\bintel\b/.test(all)) {
    // discrete Arc: A310 … A770 (and mobile A370M …), B570 / B580
    if (/\barc\b.*\b[ab]\d{3}m?\b/.test(r))
      return { cls: 'discrete', tier: 'high', lowVram: false, label: 'Intel Arc' };
    // integrated Arc (Meteor Lake "Arc Graphics", Lunar Lake "Arc 130V / 140V")
    if (/\barc\b/.test(r))
      return { cls: 'integrated', tier: 'medium', lowVram: true, label: 'integrated GPU (Intel Arc)' };
    return { cls: 'integrated', tier: 'low', lowVram: true, label: 'integrated GPU (Intel)' };
  }
  if (/adreno|mali|powervr|qualcomm/.test(all))
    return { cls: 'integrated', tier: 'low', lowVram: true, label: 'integrated GPU' };
  return { cls: 'unknown', tier: 'high', lowVram: false, label: 'unknown GPU' };
}

const RANK: Record<HardwareTier, number> = { low: 0, medium: 1, high: 2 };

/** Tier for a probe: the GPU's tier, capped by cores, memory and texture size. */
export function hardwareTier(p: HardwareProbe): TierDecision {
  const gpu = classifyGpu(p.renderer, p.vendor);
  const limits: [HardwareTier, string][] = [[gpu.tier, gpu.label]];
  if (p.maxTextureSize > 0 && p.maxTextureSize < 8192)
    limits.push(['low', `${p.maxTextureSize} px textures`]);
  if (p.cores > 0 && p.cores <= 2) limits.push(['low', `${p.cores} CPU threads`]);
  else if (p.cores > 0 && p.cores <= 4) limits.push(['medium', `${p.cores} CPU threads`]);
  if (p.memoryGB !== undefined && p.memoryGB > 0 && p.memoryGB <= 4)
    limits.push(['low', `${p.memoryGB} GB memory`]);
  let tier: HardwareTier = 'high';
  for (const [t] of limits) if (RANK[t] < RANK[tier]) tier = t;
  // the limits that set the tier
  const reasons = tier === 'high' ? [] : limits.filter(([t]) => t === tier).map(([, why]) => why);
  return { tier, gpu, reasons };
}

/** The settings a tier applies. High is today's defaults; low also draws less far. */
export function tierSettings(d: Pick<TierDecision, 'tier' | 'gpu'>): TierSettings {
  const reduced = d.gpu.lowVram && d.tier !== 'high' ? { reducedTextures: true } : {};
  if (d.tier === 'low') return { quality: 'low', maxDrawDistance: LOW_TIER_DRAW_DISTANCE, ...reduced };
  if (d.tier === 'medium') return { quality: 'medium', ...reduced };
  return { quality: 'high' };
}

/** Display names of the render qualities. */
export const QUALITY_LABEL: Record<Settings['render']['quality'], string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  ultra: 'Ultra',
};
