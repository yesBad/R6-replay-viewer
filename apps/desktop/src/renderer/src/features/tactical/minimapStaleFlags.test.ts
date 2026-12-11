import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../bridge', () => ({ invoke: () => Promise.reject(new Error('no bridge')) }));

import { motionFlags } from '../destruction/motion';
import { regionFlags } from '../destruction/regions';
import { applyLaunchStale, applyStaleExperiment, staleExperimentState } from './minimapStaleFlags';
import { tileTuning } from './minimapTiles';

describe('unit 149 switches', () => {
  afterEach(() => applyStaleExperiment({ reset: true }));

  it('all on by default; set and reset', () => {
    expect(staleExperimentState()).toEqual({ tileMotion: true, tileBounds: true, tileSplit: true });
    applyStaleExperiment({ tileMotion: false, tileBounds: false, tileSplit: false });
    expect(motionFlags.on).toBe(false);
    expect(regionFlags.bounds).toBe(false);
    expect(tileTuning.split).toBe(false);
    applyStaleExperiment({ tileSplit: 'x' }); // not a boolean: unchanged
    expect(tileTuning.split).toBe(false);
    applyStaleExperiment({ reset: true });
    expect(staleExperimentState()).toEqual({ tileMotion: true, tileBounds: true, tileSplit: true });
  });

  it('launch options apply under e2e only', () => {
    applyLaunchStale({ e2e: false, experiment: { tileSplit: false } });
    expect(tileTuning.split).toBe(true);
    applyLaunchStale({ e2e: true, experiment: { tileSplit: false } });
    expect(tileTuning.split).toBe(false);
  });
});
