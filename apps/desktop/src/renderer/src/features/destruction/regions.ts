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
 *
 * Unit 149 (`regionFlags.bounds`, `engine.experiment({ tileBounds })`, docs/units/149-minimap-stale.md): the box is
 * the change's real reach instead of a fixed 4 m around the object: the object's box, the box its flying pieces
 * sweep to where they land (./motion.ts), swept along the sun's shadow direction by the object's height plus a
 * storey (the light through a hole, the shadow it no longer casts, land that far away), plus `BOUNDS_PAD_M`.
 * Without a shadow-casting sun only the pad is added.
 */
import { intactVisible, type SubjectState } from './fold';
import type { MotionWindow } from './motion';
import { BLAST_MIN } from './runtime';

export const regionFlags = { on: true, bounds: true };

/** Metres added around a changed object's box (fragments, the sun shadow it casts or no longer casts). */
export const REGION_MARGIN_M = 4;
/** Unit 149: metres added around a change's real reach (soft shadow edges, texture filtering). */
export const BOUNDS_PAD_M = 1;
/** Unit 149: drop below an object's base its light / shadow can still reach (a hatch into the room below). */
export const SHADOW_DROP_M = 3;
/** Unit 149: longest shadow sweep (m; a low sun). */
export const MAX_SHADOW_M = 48;

/** Unit 149: what a change can reach besides its object's box (`noteRegions`). */
export interface RegionReach {
  /** Direction towards the sun (replay frame) when it casts shadows, else null (no sweep). */
  sun: readonly [number, number, number] | null;
  /** The box an object's flying pieces sweep (./motion.ts), if any. */
  motion?(o: number): MotionWindow | undefined;
}

/**
 * Unit 149: the replay-frame x / y box a change of an object with box `b` reaches: `b` and its pieces' sweep `w`,
 * swept along the sun's shadow direction, plus `BOUNDS_PAD_M`.
 */
export function reachBox(
  b: { min: readonly number[]; max: readonly number[] },
  w: MotionWindow | undefined,
  sun: readonly [number, number, number] | null,
): [number, number, number, number] {
  let x0 = Math.min(b.min[0], w?.x0 ?? b.min[0]);
  let y0 = Math.min(b.min[1], w?.y0 ?? b.min[1]);
  let x1 = Math.max(b.max[0], w?.x1 ?? b.max[0]);
  let y1 = Math.max(b.max[1], w?.y1 ?? b.max[1]);
  if (sun) {
    // a point h above the ground shades the ground −h · sun.xy / sun.z away
    const h = Math.max(0, b.max[2] - b.min[2]) + SHADOW_DROP_M;
    const z = Math.max(1e-3, sun[2]);
    let dx = (-sun[0] / z) * h;
    let dy = (-sun[1] / z) * h;
    const len = Math.hypot(dx, dy);
    if (len > MAX_SHADOW_M) {
      dx *= MAX_SHADOW_M / len;
      dy *= MAX_SHADOW_M / len;
    }
    x0 = Math.min(x0, x0 + dx);
    x1 = Math.max(x1, x1 + dx);
    y0 = Math.min(y0, y0 + dy);
    y1 = Math.max(y1, y1 + dy);
  }
  const m = BOUNDS_PAD_M;
  return [x0 - m, y0 - m, x1 + m, y1 + m];
}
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
export function noteRegions(src: RegionSource, out = destructionRegions, reach?: RegionReach): boolean {
  const n = src.objects.length;
  for (const s of src.written) if (s >= n || !local(src.fold.states[s])) return false;
  const m = REGION_MARGIN_M;
  for (const s of src.written) {
    if (out.boxes.length >= MAX_REGIONS * 4) {
      out.boxes.length = 0;
      out.overflow++;
    }
    const b = src.objects[s].bounds;
    if (reach) out.boxes.push(...reachBox(b, reach.motion?.(s), reach.sun));
    else out.boxes.push(b.min[0] - m, b.min[1] - m, b.max[0] + m, b.max[1] + m);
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
