/**
 * Switches of the overhead view's draw cost (unit 118), set through `engine.experiment({ capMerge,
 * overheadPrepass })`; `reset` restores the defaults.
 *
 *  - `capMerge`: section caps of the map's merged chunks drawn in a few batch draws over the depth batches'
 *    buffers instead of one draw per cap (./caps.ts).
 *  - `overheadPrepass`: the orthographic overhead camera lays down depth for the opaque chunks of the viewed
 *    floor first (the depth batches on `SLAB_PREPASS_LAYER`, limited by `setDepthSlab`), so the floors under it
 *    are not shaded and then covered (./index.ts, ../engine/map/depthBatch.ts).
 */
export interface OverheadFlags {
  capMerge: boolean;
  overheadPrepass: boolean;
}

/**
 * Both off until real-data timing (spec 46, Chalet R04 and Clubhouse R03) and the image diff (spec 91) are in: see
 * docs/units/118-overhead.md.
 */
export const OVERHEAD_FLAGS: Readonly<OverheadFlags> = { capMerge: false, overheadPrepass: false };
export const overheadFlags: OverheadFlags = { ...OVERHEAD_FLAGS };

/** Apply the switches in an `engine.experiment` call; returns the resulting state. */
export function overheadSwitches(o: Record<string, unknown>): OverheadFlags {
  if (o.reset) Object.assign(overheadFlags, OVERHEAD_FLAGS);
  if (typeof o.capMerge === 'boolean') overheadFlags.capMerge = o.capMerge;
  if (typeof o.overheadPrepass === 'boolean') overheadFlags.overheadPrepass = o.overheadPrepass;
  return { ...overheadFlags };
}
