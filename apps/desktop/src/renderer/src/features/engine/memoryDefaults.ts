/**
 * Integration batch (units 98, 105, 107, 99): defaults that trade a little speed for memory on memory-tight PCs.
 *
 * Two switches hold memory a small machine may not have:
 *   - `mapLoad.worker` (unit 98): the map worker raises the load's peak by 290–770 MB (its heap and the BVHs live
 *     until the main thread takes the result, while the textures upload); after ready, memory is the same;
 *   - `prepassBatch` (unit 105): the batched chunk depth pre-pass holds 83–175 MB of GPU memory and 17–33 MB of
 *     CPU memory per map, which switching it off later does not free.
 *
 * Both start off when the hardware detection put this PC in the low tier (unit 107: integrated and 2 GB GPUs,
 * ≤ 4 GB memory, ≤ 2 cores), or when the machine has 8 GB of RAM or less (unit 99's `LOW_RAM_BYTES`; an
 * integrated GPU's video memory is that RAM). `engine.experiment` switches still override them, and its `reset`
 * restores these defaults, not the full-memory ones.
 */
import type { HardwareTier } from '@r6/shared';
import { LOW_RAM_BYTES } from './engineKeep';
import { prepassBatchFlags, setPrepassBatch } from './map/depthBatch';
import { mapLoadTuning } from './mapTuning';

export interface MemoryDefaultFacts {
  /** Unit 107's tier for this PC (`settings.render.autoQuality.tier`); undefined before / without detection. */
  tier?: HardwareTier;
  /** The machine's RAM (`app:getMemoryInfo`); undefined when unknown. */
  totalBytes?: number;
}

export type MemoryDefaultReason = 'low-tier' | 'low-ram' | null;

export interface MemoryDefaults {
  /** `mapLoad.worker` default. */
  mapWorker: boolean;
  /** `prepassBatch` default. */
  prepassBatch: boolean;
  /** Why they are off (null: the full-memory defaults). */
  reason: MemoryDefaultReason;
}

export const FULL_MEMORY_DEFAULTS: Readonly<MemoryDefaults> = Object.freeze({
  mapWorker: true,
  prepassBatch: true,
  reason: null,
});

const known = (n: number | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** The defaults for these facts (pure). */
export function memoryDefaultsFor(f: MemoryDefaultFacts): MemoryDefaults {
  const reason: MemoryDefaultReason =
    f.tier === 'low' ? 'low-tier' : known(f.totalBytes) && f.totalBytes <= LOW_RAM_BYTES ? 'low-ram' : null;
  return reason ? { mapWorker: false, prepassBatch: false, reason } : { ...FULL_MEMORY_DEFAULTS };
}

/** The defaults in effect (Engine's `experiment` reset restores these) and the facts they came from. */
export const memoryDefaults: { current: MemoryDefaults; facts: MemoryDefaultFacts } = {
  current: { ...FULL_MEMORY_DEFAULTS },
  facts: {},
};

/**
 * New facts (app start: the RAM; later: the hardware detection's tier). Facts not given keep their last value.
 * A switch still at the previous default moves to the new one; one an `engine.experiment` changed is left alone.
 * The map worker is read when a map load starts, the pre-pass batch when a map's batches are built, so a change
 * applies from the next map on.
 */
export function applyMemoryDefaults(f: MemoryDefaultFacts): MemoryDefaults {
  const facts = { ...memoryDefaults.facts };
  if ('tier' in f) facts.tier = f.tier;
  if ('totalBytes' in f) facts.totalBytes = f.totalBytes;
  const prev = memoryDefaults.current;
  const next = memoryDefaultsFor(facts);
  if (mapLoadTuning.worker === prev.mapWorker) mapLoadTuning.worker = next.mapWorker;
  if (prepassBatchFlags.on === prev.prepassBatch) setPrepassBatch(next.prepassBatch);
  memoryDefaults.facts = facts;
  memoryDefaults.current = next;
  return next;
}
