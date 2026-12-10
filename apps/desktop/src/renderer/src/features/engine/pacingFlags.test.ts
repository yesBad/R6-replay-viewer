import { afterEach, describe, expect, it } from 'vitest';
import { TILE_TUNING, tileTuning } from '../tactical/minimapTiles';
import {
  applyLaunchPacing,
  applyPacingExperiment,
  clipWarmNeeded,
  PACING_DEFAULTS,
  pacingExperimentState,
  pacingFlags,
} from './pacingFlags';

describe('unit 133 switches', () => {
  afterEach(() => applyPacingExperiment({ reset: true }));

  it('defaults: tiles settle, clipped warm-up draws only for a clipped overhead', () => {
    expect(PACING_DEFAULTS).toEqual({ clipUseAuto: true });
    expect(tileTuning.settleMs).toBe(TILE_TUNING.settleMs);
    expect(pacingExperimentState()).toEqual({ clipUseAuto: true, tileSettle: TILE_TUNING.settleMs });
  });

  it('clipWarmNeeded: never while the overhead cuts with its near plane, always with the switch off', () => {
    expect(clipWarmNeeded(true)).toBe(false);
    expect(clipWarmNeeded(false)).toBe(true);
    applyPacingExperiment({ clipUseAuto: false });
    expect(pacingFlags.clipUseAuto).toBe(false);
    expect(clipWarmNeeded(true)).toBe(true);
  });

  it('tileSettle takes a boolean or the settle time; reset restores both', () => {
    applyPacingExperiment({ tileSettle: false });
    expect(tileTuning.settleMs).toBe(0);
    applyPacingExperiment({ tileSettle: 800 });
    expect(tileTuning.settleMs).toBe(800);
    applyPacingExperiment({ tileSettle: true, clipUseAuto: false });
    expect(tileTuning.settleMs).toBe(TILE_TUNING.settleMs);
    applyPacingExperiment({ reset: true });
    expect(pacingFlags.clipUseAuto).toBe(true);
    applyPacingExperiment({ tileSettle: -1 });
    expect(tileTuning.settleMs).toBe(TILE_TUNING.settleMs);
  });

  it('R6_EXPERIMENT sets the switches at launch under e2e only', () => {
    applyLaunchPacing({ e2e: false, experiment: { clipUseAuto: false, tileSettle: false } });
    expect(pacingFlags.clipUseAuto).toBe(true);
    expect(tileTuning.settleMs).toBe(TILE_TUNING.settleMs);
    applyLaunchPacing({ e2e: true, experiment: { trackGl: true } });
    expect(pacingFlags.clipUseAuto).toBe(true);
    expect(tileTuning.settleMs).toBe(TILE_TUNING.settleMs);
    applyLaunchPacing({ e2e: true, experiment: { clipUseAuto: false, tileSettle: false } });
    expect(pacingFlags.clipUseAuto).toBe(false);
    expect(tileTuning.settleMs).toBe(0);
  });
});
