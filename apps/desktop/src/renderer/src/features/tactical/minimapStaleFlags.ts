/**
 * Unit 149 (minimap tile staleness): its `engine.experiment` switches in one place (docs/units/149-minimap-stale.md).
 * - `tileMotion` (on): broken pieces flying, landing or shrinking away in a tile draw it again once they settle
 *   (../destruction/motion.ts, ./minimapMotion.ts).
 * - `tileBounds` (on): a local destruction change re-draws the tiles its real reach touches (its pieces' landing
 *   spots, the sun's shadow sweep) instead of a fixed 4 m around the object (../destruction/regions.ts).
 * - `tileSplit` (on): tiles keep their unlit part (section caps) apart, so their rescale to the main view's
 *   adaptation is exact and no tile is drawn again for a quarter-stop move (./minimapTiles.ts `tilesSplit`).
 * All three change only the minimap. `{ reset: true }` restores the defaults; under e2e, `R6_EXPERIMENT` sets them
 * at launch.
 */
import { invoke } from '../../bridge';
import { motionFlags } from '../destruction/motion';
import { regionFlags } from '../destruction/regions';
import { TILE_TUNING, tileTuning } from './minimapTiles';

export function applyStaleExperiment(o: Record<string, unknown>): void {
  if (o.reset) {
    motionFlags.on = true;
    regionFlags.bounds = true;
    tileTuning.split = TILE_TUNING.split;
  }
  if (typeof o.tileMotion === 'boolean') motionFlags.on = o.tileMotion;
  if (typeof o.tileBounds === 'boolean') regionFlags.bounds = o.tileBounds;
  if (typeof o.tileSplit === 'boolean') tileTuning.split = o.tileSplit;
}

export function staleExperimentState(): Record<string, unknown> {
  return { tileMotion: motionFlags.on, tileBounds: regionFlags.bounds, tileSplit: tileTuning.split };
}

/** Launch options → the switches (e2e only: `R6_EXPERIMENT='{"tileSplit":false}'`). */
export function applyLaunchStale(launch: { e2e?: boolean; experiment?: Record<string, unknown> }): void {
  if (!launch.e2e || !launch.experiment) return;
  const { tileMotion, tileBounds, tileSplit } = launch.experiment;
  applyStaleExperiment({ tileMotion, tileBounds, tileSplit });
}

void invoke('app:getLaunchOptions').then(applyLaunchStale, () => undefined);
