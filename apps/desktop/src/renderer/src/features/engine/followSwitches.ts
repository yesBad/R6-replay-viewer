/**
 * Unit 115 (follow switches, seeks, drags): its `engine.experiment` switches in one place, so `Engine.ts` only
 * forwards the options (docs/units/115-follow-seek-ui.md).
 * - `tilePace`: minimap tiles kept per floor layer, one new tile per refresh (tactical/minimapTiles.ts).
 * - `tileRescale` (boolean, or the stops a tile is rescaled before it is drawn again; off by default): tiles
 *   rescaled to the current adaptation instead of drawn again at every quarter stop.
 * - `vmCache`: the first-person viewmodel keeps the arms and weapons it built (characters/viewmodel.ts).
 * - `tileRegions`: destruction while playing re-draws only the minimap tiles it touches (destruction/regions.ts).
 * `{ reset: true }` restores the defaults.
 */
import { vmCacheFlags } from '../characters/viewmodel';
import { regionFlags } from '../destruction/regions';
import { MAX_NEW_PER_FRAME, RESCALE_STOPS, TILE_TUNING, tileTuning } from '../tactical/minimapTiles';

export function applyFollowExperiment(o: Record<string, unknown>): void {
  if (o.reset) {
    Object.assign(tileTuning, TILE_TUNING);
    vmCacheFlags.on = true;
    regionFlags.on = true;
  }
  if (typeof o.tilePace === 'boolean') {
    tileTuning.layers = o.tilePace;
    tileTuning.maxNew = o.tilePace ? TILE_TUNING.maxNew : MAX_NEW_PER_FRAME;
  }
  if (typeof o.tileRescale === 'boolean') tileTuning.rescaleStops = o.tileRescale ? RESCALE_STOPS : 0;
  else if (typeof o.tileRescale === 'number' && o.tileRescale >= 0) tileTuning.rescaleStops = o.tileRescale;
  if (typeof o.vmCache === 'boolean') vmCacheFlags.on = o.vmCache;
  if (typeof o.tileRegions === 'boolean') regionFlags.on = o.tileRegions;
}

export function followExperimentState(): Record<string, unknown> {
  return {
    tilePace: { layers: tileTuning.layers, maxNew: tileTuning.maxNew },
    tileRescale: tileTuning.rescaleStops,
    vmCache: vmCacheFlags.on,
    tileRegions: regionFlags.on,
  };
}
