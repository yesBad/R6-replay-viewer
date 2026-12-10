/**
 * Unit 133 (free-camera frame pacing): its `engine.experiment` switches in one place (docs/units/133-frame-pacing.md).
 * - `tileSettle` (boolean, or the settle time in ms; on, 1500 ms): while the main view's adaptation moves, minimap
 *   tiles are rescaled to it and drawn again only once it has held its quarter stop that long
 *   (tactical/minimapTiles.ts).
 * - `clipUseAuto` (on): the minimap tiles draw with the floor's clipping plane to finish the clipped programs
 *   (EngineClipWarm.ts `ClipUse`) only while the overhead view cuts with that plane (`overheadNearCut` off). With
 *   the near-plane cut (the default since unit 46) no view draws the clipped programs, and each such tile render
 *   drew every map instance (no aux cull) and moved every map material to its clipped program and back.
 * `{ reset: true }` restores the defaults. Under e2e, `R6_EXPERIMENT` sets both at launch (`applyLaunchPacing`).
 */
import { invoke } from '../../bridge';
import { TILE_TUNING, tileTuning } from '../tactical/minimapTiles';

export const PACING_DEFAULTS = { clipUseAuto: true } as const;
export const pacingFlags: { clipUseAuto: boolean } = { ...PACING_DEFAULTS };

/** Whether another view's render must finish the clipped programs (`ClipUse`): only for a clipped overhead. */
export function clipWarmNeeded(overheadNearCut: boolean): boolean {
  return !pacingFlags.clipUseAuto || !overheadNearCut;
}

export function applyPacingExperiment(o: Record<string, unknown>): void {
  if (o.reset) {
    Object.assign(pacingFlags, PACING_DEFAULTS);
    tileTuning.settleMs = TILE_TUNING.settleMs;
  }
  if (typeof o.clipUseAuto === 'boolean') pacingFlags.clipUseAuto = o.clipUseAuto;
  if (typeof o.tileSettle === 'boolean') tileTuning.settleMs = o.tileSettle ? TILE_TUNING.settleMs : 0;
  else if (typeof o.tileSettle === 'number' && o.tileSettle >= 0) tileTuning.settleMs = o.tileSettle;
}

export function pacingExperimentState(): Record<string, unknown> {
  return { clipUseAuto: pacingFlags.clipUseAuto, tileSettle: tileTuning.settleMs };
}

/** Launch options → the switches (e2e only: `R6_EXPERIMENT='{"clipUseAuto":false,"tileSettle":false}'`). */
export function applyLaunchPacing(launch: { e2e?: boolean; experiment?: Record<string, unknown> }): void {
  if (!launch.e2e || !launch.experiment) return;
  const { clipUseAuto, tileSettle } = launch.experiment;
  applyPacingExperiment({ clipUseAuto, tileSettle });
}

void invoke('app:getLaunchOptions').then(applyLaunchPacing, () => undefined);
