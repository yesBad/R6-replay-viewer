import { afterEach, describe, expect, it } from 'vitest';
import { LOW_RAM_BYTES } from './engineKeep';
import { prepassBatchFlags, setPrepassBatch } from './map/depthBatch';
import { MAP_LOAD_TUNING, mapLoadTuning } from './mapTuning';
import {
  applyMemoryDefaults,
  FULL_MEMORY_DEFAULTS,
  memoryDefaults,
  memoryDefaultsFor,
} from './memoryDefaults';

const GIB = 1024 ** 3;

afterEach(() => {
  memoryDefaults.current = { ...FULL_MEMORY_DEFAULTS };
  memoryDefaults.facts = {};
  Object.assign(mapLoadTuning, MAP_LOAD_TUNING);
  setPrepassBatch(true);
});

describe('memory defaults', () => {
  it('keeps the worker and the pre-pass batch on a roomy or unknown machine', () => {
    expect(memoryDefaultsFor({})).toEqual(FULL_MEMORY_DEFAULTS);
    expect(memoryDefaultsFor({ tier: 'high', totalBytes: 32 * GIB })).toEqual(FULL_MEMORY_DEFAULTS);
    expect(memoryDefaultsFor({ tier: 'medium', totalBytes: 16 * GIB })).toEqual(FULL_MEMORY_DEFAULTS);
    expect(memoryDefaultsFor({ totalBytes: 0 })).toEqual(FULL_MEMORY_DEFAULTS);
    expect(memoryDefaultsFor({ totalBytes: Number.NaN })).toEqual(FULL_MEMORY_DEFAULTS);
  });

  it('turns both off on the low tier or with 8 GB of RAM or less', () => {
    expect(memoryDefaultsFor({ tier: 'low', totalBytes: 32 * GIB })).toEqual({
      mapWorker: false,
      prepassBatch: false,
      reason: 'low-tier',
    });
    // an 8 GB machine reports a little under 8 GiB
    expect(memoryDefaultsFor({ tier: 'high', totalBytes: 7.8 * GIB }).reason).toBe('low-ram');
    expect(memoryDefaultsFor({ totalBytes: LOW_RAM_BYTES }).reason).toBe('low-ram');
    expect(memoryDefaultsFor({ totalBytes: 12 * GIB }).reason).toBeNull();
  });

  it('applies to switches still at their default, merging facts as they arrive', () => {
    expect(mapLoadTuning.worker).toBe(true);
    expect(prepassBatchFlags.on).toBe(true);
    applyMemoryDefaults({ totalBytes: 64 * GIB });
    expect(mapLoadTuning.worker).toBe(true);
    // the detection says low later: both off, the RAM is remembered
    applyMemoryDefaults({ tier: 'low' });
    expect(memoryDefaults.facts).toEqual({ tier: 'low', totalBytes: 64 * GIB });
    expect(mapLoadTuning.worker).toBe(false);
    expect(prepassBatchFlags.on).toBe(false);
    // a different GPU: back on
    applyMemoryDefaults({ tier: 'high' });
    expect(mapLoadTuning.worker).toBe(true);
    expect(prepassBatchFlags.on).toBe(true);
  });

  it('leaves a switch an experiment changed alone', () => {
    mapLoadTuning.worker = false; // engine.experiment({ mapLoad: { worker: false } }) on a roomy machine
    applyMemoryDefaults({ totalBytes: 8 * GIB });
    expect(mapLoadTuning.worker).toBe(false);
    expect(prepassBatchFlags.on).toBe(false);
    setPrepassBatch(true); // experiment: on, on a small machine
    applyMemoryDefaults({ totalBytes: 6 * GIB });
    expect(prepassBatchFlags.on).toBe(true);
  });
});
