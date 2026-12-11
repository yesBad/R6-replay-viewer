/**
 * Memory unit: switches for the RAM / VRAM savings, all on by default. Off reproduces the previous
 * behaviour, for A/B measurements and screenshot diffs (`engine.experiment({ memory: { … } })`, or
 * `R6_EXPERIMENT='{"memory":{…}}'` at launch for the load-time ones, applied before the first map load).
 * Flags take effect on the next load of the data they govern (map, GI, characters).
 */
import { invoke } from '../../bridge';

export interface MemoryFlags {
  /** One GPU texture per distinct character / weapon image across every GLB (content-keyed). */
  shareCharacterTextures: boolean;
  /** Close the decoded character images (ImageBitmaps) once their texture is on the GPU. */
  releaseCharacterImages: boolean;
  /** Drop the GLTF parser of cached character GLBs (it holds the whole GLB binary) after load. */
  releaseGltfBuffers: boolean;
  /** Drop the CPU copies of the GI atlases (irradiance, distance, probe data) after upload. */
  releaseGiCpu: boolean;
  /** Opaque character / gadget albedos as BC1 (encoded in workers at load; needs S3TC sRGB). */
  compressCharacterTextures: boolean;
  /** Also BC1 for their normal and metallic-roughness / occlusion maps (off: see INTEGRATION.md). */
  compressCharacterDataMaps: boolean;
  /** Drop the GLBs (and their textures) of operators not in the current round. */
  evictRoundCharacters: boolean;
  /**
   * Unit 146: when an engine is disposed, remove its renderer's `dispose` listeners from the objects that outlive
   * it (./disposeLedger.ts), so they no longer keep the disposed engine reachable. Read at dispose.
   */
  releaseRendererListeners: boolean;
}

export const MEMORY_DEFAULTS: Readonly<MemoryFlags> = Object.freeze({
  shareCharacterTextures: true,
  releaseCharacterImages: true,
  releaseGltfBuffers: true,
  releaseGiCpu: true,
  compressCharacterTextures: true,
  compressCharacterDataMaps: false,
  evictRoundCharacters: true,
  releaseRendererListeners: true,
});

export const memoryFlags: MemoryFlags = { ...MEMORY_DEFAULTS };

/** Apply a partial set (unknown keys ignored); `reset` restores the defaults. Returns the current flags. */
export function setMemoryFlags(o: Partial<MemoryFlags> & { reset?: boolean }): MemoryFlags {
  if (o.reset) Object.assign(memoryFlags, MEMORY_DEFAULTS);
  for (const k of Object.keys(MEMORY_DEFAULTS) as (keyof MemoryFlags)[])
    if (typeof o[k] === 'boolean') memoryFlags[k] = o[k] as boolean;
  return { ...memoryFlags };
}

/**
 * Set from the launch options before the engine starts: e2e runs with `R6_EXPERIMENT='{"trackGl":true}'`
 * track GL allocations (`engine.memory`).
 */
export const memoryRuntime = {
  trackGl: false,
  /** WEBGL_compressed_texture_s3tc(_srgb) on the engine's context (set when the engine starts). */
  s3tcSrgb: false,
};

/** Launch options → memory runtime (GL tally in e2e runs) and any `experiment.memory` flags. */
export function applyLaunchMemory(launch: { e2e: boolean; experiment?: Record<string, unknown> }): void {
  // opt-in (the wrappers add a lookup per texture / buffer bind): frame-cost specs run without them
  memoryRuntime.trackGl = launch.e2e && launch.experiment?.trackGl === true;
  const m = launch.experiment?.memory;
  if (m && typeof m === 'object') setMemoryFlags(m as Partial<MemoryFlags>);
}

// The launch options arrive before the player screen (and so the engine) exists: App renders nothing
// until its own, later request for them resolves.
void invoke('app:getLaunchOptions').then(applyLaunchMemory, () => undefined);
