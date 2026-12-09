import { afterEach, describe, expect, it } from 'vitest';
import { LOW_RAM_BYTES } from './engineKeep';
import { prepassBatchFlags, setPrepassBatch } from './map/depthBatch';
import { MAP_LOAD_TUNING, mapLoadTuning } from './mapTuning';
import {
  applyMemoryDefaults,
  awaitMemoryFacts,
  FULL_MEMORY_DEFAULTS,
  memoryDefaults,
  memoryDefaultsFor,
  memoryFactsSettled,
  pinMemorySwitch,
  unpinMemorySwitches,
} from './memoryDefaults';

const GIB = 1024 ** 3;

afterEach(() => {
  unpinMemorySwitches();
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

  it('leaves a switch an experiment set alone, even when it equals the default', () => {
    // engine.experiment({ mapLoad: { worker: true } }) on a small machine, before its RAM figure arrives
    mapLoadTuning.worker = true;
    pinMemorySwitch('mapWorker');
    applyMemoryDefaults({ totalBytes: 8 * GIB });
    expect(mapLoadTuning.worker).toBe(true);
    expect(prepassBatchFlags.on).toBe(false);
    setPrepassBatch(true);
    pinMemorySwitch('prepassBatch');
    applyMemoryDefaults({ totalBytes: 6 * GIB });
    expect(prepassBatchFlags.on).toBe(true);
    // reset: the machine's defaults again
    unpinMemorySwitches();
    applyMemoryDefaults({});
    expect(mapLoadTuning.worker).toBe(false);
    expect(prepassBatchFlags.on).toBe(false);
  });

  it('lets a map load wait for facts on their way, and not at all without', async () => {
    let settled = false;
    await memoryFactsSettled().then(() => {
      settled = true;
    });
    expect(settled).toBe(true);
    let answer: (f: { totalBytes: number }) => void = () => {};
    const done = awaitMemoryFacts(new Promise((r) => (answer = r)));
    const wait = memoryFactsSettled(5_000);
    expect(mapLoadTuning.worker).toBe(true);
    answer({ totalBytes: 7.8 * GIB });
    await wait;
    expect(mapLoadTuning.worker).toBe(false);
    await done;
    // a failed request settles too, leaving the defaults
    await awaitMemoryFacts(Promise.reject(new Error('no bridge')));
    expect(memoryDefaults.current.reason).toBe('low-ram');
  });

  it('gives up waiting after the timeout', async () => {
    void awaitMemoryFacts(new Promise(() => {}));
    const t0 = Date.now();
    await memoryFactsSettled(30);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});
