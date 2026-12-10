/**
 * Unit 115: where the destruction state changed while playing, for the minimap's per-tile epochs.
 *
 * Every frame that wrote a state change bumped `destructionEpoch`, which made every cached minimap tile stale:
 * on a real round (a hole or a break every few hundred ms while playing) the tile cache then re-drew a stale tile
 * every `STALE_REFRESH_MS`, each a top-down render of the whole map (60–150 ms on the dev VM). Here a change
 * made while playing is logged as the replay-frame x / y box of what changed (widened by `REGION_MARGIN_M`), and
 * the tactical system re-draws only the tiles it touches. That is only done for small holes (bullets, pellets:
 * radius under `BLAST_MIN`) in an object still standing: what they change stays next to them. A break, a
 * covered or removed surface, a blast hole or a barricade change moves pieces and sun shadows further, so it
 * bumps the global epoch as before, as do seeks, drags, round binds and an overflowing log.
 *
 * Switch: `regionFlags.on` (`engine.experiment({ tileRegions })`, docs/units/115-follow-seek-ui.md).
 */
import { intactVisible, type SubjectState } from './fold';
import { BLAST_MIN } from './runtime';

export const regionFlags = { on: true };

/** Metres added around a changed object's box (fragments, the sun shadow it casts or no longer casts). */
export const REGION_MARGIN_M = 4;
/** Most boxes kept until the minimap reads them; past that the log is dropped and `overflow` counts up. */
export const MAX_REGIONS = 256;

/** Flattened [x0, y0, x1, y1] boxes since the last `takeRegions`, and how often the log overflowed. */
export const destructionRegions = { boxes: [] as number[], overflow: 0 };

/** What `noteRegions` needs from the runtime: the subjects written by the last update, their extent and state. */
export interface RegionSource {
  readonly written: readonly number[];
  readonly objects: readonly { bounds: { min: [number, number, number]; max: [number, number, number] } }[];
  readonly fold: { readonly states: readonly (SubjectState | null | undefined)[] };
}

/** A change whose effect stays within its object's box: the latest hole is small and the object stands. */
function local(st: SubjectState | null | undefined): boolean {
  if (!st || !intactVisible(st)) return false;
  const h = st.holes[st.holes.length - 1];
  return !!h && h.radius < BLAST_MIN;
}

/**
 * Log the boxes of the subjects the last update wrote. False (nothing logged) when any of them is not a local
 * change: the caller bumps the global epoch instead.
 */
export function noteRegions(src: RegionSource, out = destructionRegions): boolean {
  const n = src.objects.length;
  for (const s of src.written) if (s >= n || !local(src.fold.states[s])) return false;
  const m = REGION_MARGIN_M;
  for (const s of src.written) {
    if (out.boxes.length >= MAX_REGIONS * 4) {
      out.boxes.length = 0;
      out.overflow++;
    }
    const b = src.objects[s].bounds;
    out.boxes.push(b.min[0] - m, b.min[1] - m, b.max[0] + m, b.max[1] + m);
  }
  return true;
}

/**
 * Per-tile change counts (tactical/index.ts): `take` moves the logged boxes into the counts of every tile of
 * `tileM` metres they touch and returns the tile epoch part (undefined while no box was ever logged), plus the
 * overflow count for the global epoch.
 */
export class RegionTiles {
  private counts = new Map<string, number>();

  take(
    tileM: number,
    log = destructionRegions,
  ): { tile?: (ix: number, iy: number) => number; overflow: number } {
    const b = log.boxes;
    for (let i = 0; i + 3 < b.length; i += 4) {
      const x0 = Math.floor(b[i] / tileM);
      const y0 = Math.floor(b[i + 1] / tileM);
      const x1 = Math.floor(b[i + 2] / tileM);
      const y1 = Math.floor(b[i + 3] / tileM);
      for (let ix = x0; ix <= x1; ix++)
        for (let iy = y0; iy <= y1; iy++) {
          const k = `${ix},${iy}`;
          this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
        }
    }
    b.length = 0;
    const counts = this.counts;
    return {
      tile: counts.size ? (ix, iy) => counts.get(`${ix},${iy}`) ?? 0 : undefined,
      overflow: log.overflow,
    };
  }
}
