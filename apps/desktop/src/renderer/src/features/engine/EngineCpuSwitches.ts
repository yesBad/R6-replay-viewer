/**
 * Unit 106 `engine.experiment` switches (uniform uploads, culling, periodic scans), kept out of Engine.ts:
 *  - `lightUniformCache` (./EngineUniformCache.ts): array uniforms sent only when they change;
 *  - `cullGrid` (./map/cullGrid.ts): the map culler walks its cells' member lists and updates only what changed;
 *  - `cullFastDist` (./map/cullGrid.ts): the culler's distances by `Math.sqrt` instead of `Math.hypot`;
 *  - `scanEvents` (./sceneScans.ts): the lighting hook scan and the instancing-variant rescan run when the scene
 *    changed instead of every 100 / 500 ms.
 * Unit 117 (./map/cullGrid.ts): `cullBins` (chunk bins; chunks outside the view finished only for other views) and
 * `cullInside` (no per-instance frustum test in groups wholly inside it).
 * `reset` restores the defaults. Returns the switches' state for the experiment result.
 */

import { LIGHT_UNIFORM_CACHE_DEFAULT, uniformCacheFlags } from './EngineUniformCache';
import {
  CULL_BINS_DEFAULT,
  CULL_FAST_DIST_DEFAULT,
  CULL_GRID_DEFAULT,
  CULL_INSIDE_DEFAULT,
  cullGridFlags,
} from './map/cullGrid';
import { SCAN_EVENTS_DEFAULT, scanFlags } from './sceneScans';

export function cpuSwitches(o: Record<string, unknown>): Record<string, unknown> {
  if (o.reset) {
    uniformCacheFlags.on = LIGHT_UNIFORM_CACHE_DEFAULT;
    cullGridFlags.on = CULL_GRID_DEFAULT;
    cullGridFlags.fastDist = CULL_FAST_DIST_DEFAULT;
    cullGridFlags.bins = CULL_BINS_DEFAULT;
    cullGridFlags.inside = CULL_INSIDE_DEFAULT;
    scanFlags.events = SCAN_EVENTS_DEFAULT;
  }
  if (typeof o.lightUniformCache === 'boolean') uniformCacheFlags.on = o.lightUniformCache;
  if (typeof o.cullGrid === 'boolean') cullGridFlags.on = o.cullGrid;
  if (typeof o.cullFastDist === 'boolean') cullGridFlags.fastDist = o.cullFastDist;
  if (typeof o.cullBins === 'boolean') cullGridFlags.bins = o.cullBins;
  if (typeof o.cullInside === 'boolean') cullGridFlags.inside = o.cullInside;
  if (typeof o.scanEvents === 'boolean') scanFlags.events = o.scanEvents;
  return {
    lightUniformCache: uniformCacheFlags.on,
    cullGrid: cullGridFlags.on,
    cullFastDist: cullGridFlags.fastDist,
    cullBins: cullGridFlags.bins,
    cullInside: cullGridFlags.inside,
    scanEvents: scanFlags.events,
  };
}
