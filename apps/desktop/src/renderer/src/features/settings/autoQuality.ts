/**
 * Unit 107: Settings › Graphics defaults chosen for this PC.
 *
 * When the stored settings arrive (data/index.ts, before anything loads a map with them), the renderer reads
 * the GPU from a throw-away WebGL 2 context (`probeHardware`), puts the PC in a tier (./hardwareTier.ts) and
 * applies that tier's settings — once, on the first run, and again only when the GPU changes. It never
 * overrides a choice: after the user picks a render quality in Settings (`render.qualityChosen`) it does
 * nothing, and a setting whose value differs from what it last set (`autoQuality.applied`) is the user's.
 * Without a record (first run, or an install from before unit 107) it only replaces values still at their
 * defaults. Under e2e and mock it runs only with a forced tier (R6_HW_TIER).
 */
import {
  type AutoQualityRecord,
  type DeepPartial,
  defaultSettings,
  type HardwareTier,
  type LaunchOptions,
  type Settings,
} from '@r6/shared';
import { invoke } from '../../bridge';
import {
  classifyGpu,
  type HardwareProbe,
  hardwareTier,
  type TierDecision,
  tierSettings,
} from './hardwareTier';

const TIERS: readonly HardwareTier[] = ['low', 'medium', 'high'];
const QUALITIES: readonly Settings['render']['quality'][] = ['low', 'medium', 'high', 'ultra'];

/** A stored record, if it is well-formed (the settings file can be edited by hand). */
export function readRecord(s: Settings): AutoQualityRecord | undefined {
  const r = s.render?.autoQuality as Partial<AutoQualityRecord> | undefined;
  if (!r || typeof r !== 'object') return undefined;
  if (!TIERS.includes(r.tier as HardwareTier) || typeof r.gpu !== 'string') return undefined;
  const a = r.applied as Partial<AutoQualityRecord['applied']> | undefined;
  if (!a || !QUALITIES.includes(a.quality as Settings['render']['quality'])) return undefined;
  return {
    tier: r.tier as HardwareTier,
    gpu: r.gpu,
    at: typeof r.at === 'number' ? r.at : 0,
    reasons: Array.isArray(r.reasons) ? r.reasons.filter((x): x is string => typeof x === 'string') : [],
    applied: {
      quality: a.quality as Settings['render']['quality'],
      ...(typeof a.maxDrawDistance === 'number' ? { maxDrawDistance: a.maxDrawDistance } : {}),
      ...(typeof a.reducedTextures === 'boolean' ? { reducedTextures: a.reducedTextures } : {}),
    },
  };
}

/**
 * The tier decision for a probe, or for a forced tier (R6_HW_TIER: the same on every machine, so the GPU
 * counts as low-VRAM exactly on low).
 */
export function decide(probe: HardwareProbe | null, forced?: HardwareTier): TierDecision | null {
  if (forced) {
    const gpu = classifyGpu(probe?.renderer ?? '', probe?.vendor ?? '');
    return {
      tier: forced,
      gpu: { ...gpu, tier: forced, lowVram: forced === 'low' },
      reasons: ['set by R6_HW_TIER'],
    };
  }
  return probe ? hardwareTier(probe) : null;
}

/**
 * The settings patch for this PC, or null when there is nothing to do: the user chose a quality, the
 * decision for this GPU is already stored, or there is no probe. Pure (unit-tested).
 */
export function planAutoQuality(
  s: Settings,
  probe: HardwareProbe | null,
  opts: { forced?: HardwareTier; now?: number } = {},
): DeepPartial<Settings> | null {
  if (s.render?.qualityChosen === true) return null;
  const gpu = probe?.renderer ?? '';
  const rec = readRecord(s);
  if (rec && rec.gpu === gpu && (!opts.forced || rec.tier === opts.forced)) return null;
  const d = decide(probe, opts.forced);
  if (!d) return null;
  const want = tierSettings(d);
  const def = defaultSettings().render;
  const r = s.render;
  // what each field holds while it is still ours: the value we set last time, else the default
  const ours = {
    quality: rec ? rec.applied.quality : def.quality,
    maxDrawDistance: rec?.applied.maxDrawDistance ?? def.maxDrawDistance,
    reducedTextures: rec?.applied.reducedTextures ?? false,
  };
  const patch: Partial<Settings['render']> = {};
  // a quality other than ours is the user's: picked before any record (an install from before unit 107) or
  // changed since the last decision without the Settings flag (hand-edited). It stays, and so does the rest.
  if (r.quality !== ours.quality) return { render: { qualityChosen: true } };
  if (r.quality !== want.quality) patch.quality = want.quality;
  // Every `applied` key is written (settings:update deep-merges, so a key left out would keep the previous
  // decision's value). A field the user changed keeps its previous "ours" value there: it still differs from
  // the setting, so it stays the user's next time too.
  const applied: AutoQualityRecord['applied'] = {
    quality: want.quality,
    maxDrawDistance: ours.maxDrawDistance,
    reducedTextures: ours.reducedTextures,
  };
  const wantDist = want.maxDrawDistance ?? def.maxDrawDistance;
  if (r.maxDrawDistance === ours.maxDrawDistance) {
    applied.maxDrawDistance = wantDist;
    if (r.maxDrawDistance !== wantDist) patch.maxDrawDistance = wantDist;
  }
  const curReduced = r.reducedTextures === true;
  const wantReduced = want.reducedTextures === true;
  if (curReduced === ours.reducedTextures) {
    applied.reducedTextures = wantReduced;
    if (curReduced !== wantReduced) patch.reducedTextures = wantReduced;
  }
  const record: AutoQualityRecord = {
    tier: d.tier,
    gpu,
    at: opts.now ?? Date.now(),
    reasons: d.reasons,
    applied,
  };
  return { render: { ...patch, autoQuality: record } };
}

/** Read the GPU and the PC from a throw-away WebGL 2 context (null without WebGL 2). */
export function probeHardware(): HardwareProbe | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    // the same adapter request as the engine's renderer (Engine.ts), so it names the GPU the 3D view uses
    gl = canvas.getContext('webgl2', {
      powerPreference: 'high-performance',
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) return null;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const renderer = str(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    const vendor = str(gl.getParameter(ext ? ext.UNMASKED_VENDOR_WEBGL : gl.VENDOR));
    const maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
    const nav = navigator as Navigator & { deviceMemory?: number };
    return {
      renderer,
      vendor,
      maxTextureSize,
      cores: nav.hardwareConcurrency || 0,
      memoryGB: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined,
    };
  } catch {
    return null;
  } finally {
    try {
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // the context goes with the canvas anyway
    }
  }
}

let probed: HardwareProbe | null = null;
/** The probe of this session (the GPU does not change while the app runs); a failed probe is tried again. */
function sessionProbe(): HardwareProbe | null {
  probed ??= probeHardware();
  return probed;
}

/**
 * Apply the hardware defaults to freshly loaded settings (data/index.ts). Returns the settings to use: the
 * updated ones when something changed, else `s`. Never throws.
 */
export async function withAutoQuality(s: Settings, launch?: LaunchOptions): Promise<Settings> {
  try {
    const lo = launch ?? (await invoke('app:getLaunchOptions'));
    if ((lo.e2e || lo.mock) && !lo.hwTier) return s;
    if (s.render?.qualityChosen === true) return s;
    const patch = planAutoQuality(s, sessionProbe(), { forced: lo.hwTier });
    if (!patch) return s;
    const next = await invoke('settings:update', patch);
    const rec = readRecord(next);
    if (rec)
      console.info(`[settings] graphics for this PC: ${rec.tier} (${rec.reasons.join(', ') || 'no limits'})`);
    return next;
  } catch (e) {
    console.warn('[settings] hardware detection skipped', e);
    return s;
  }
}

/** Run the detection again now (Settings › Graphics › Restore defaults). */
export async function redetectQuality(s: Settings): Promise<Settings> {
  return withAutoQuality(s);
}

/** What Settings › Graphics and the first run say about the choice, or null when nothing applies. */
export function autoQualityNote(
  s: Settings,
): { kind: 'chosen' | 'recommended'; quality: Settings['render']['quality']; reasons: string[] } | null {
  const rec = readRecord(s);
  if (!rec) return null;
  if (s.render.qualityChosen !== true && s.render.quality === rec.applied.quality)
    return { kind: 'chosen', quality: rec.applied.quality, reasons: rec.reasons };
  if (s.render.qualityChosen === true && s.render.quality !== rec.applied.quality && rec.tier !== 'high')
    return { kind: 'recommended', quality: rec.applied.quality, reasons: rec.reasons };
  return null;
}
