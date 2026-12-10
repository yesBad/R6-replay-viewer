/**
 * Incremental map culling (unit 106, switch `cullGrid`). The culler (./culling.ts) re-ran its whole pass over
 * every culling cell, instanced group and merged chunk whenever the camera moved, which is every frame while a
 * round plays: real Chalet R04 spent 1.4 ms per frame there (max 10 ms), most of it on chunks and groups that
 * were hidden before and stayed hidden, and on re-picking every visible chunk item's LOD.
 *
 * With the switch on, the pass gives the same result with less work:
 *  - **Cell member lists.** Each culling cell lists its groups and chunks (built once per culler). After the
 *    cell test, only members of visible cells, members with no cell, and what was drawn after the last pass
 *    are visited. A member of a hidden cell fails the same test it would fail in the full pass.
 *  - **Hidden stays hidden.** A visited group or chunk that fails its test and was not drawn after the last
 *    pass is skipped: its state (LOD counts, mesh `count` / `visible`) is already what the pass would write.
 *  - **LOD slack.** Each merged chunk remembers where the camera was when its items' levels were picked and
 *    how far the camera can move before any item's effective distance can cross one of its switch distances
 *    (distance to the camera changes by at most the camera's own move). Until it moves that far, with the same
 *    LOD scale, the levels are the ones it would pick again.
 * `invalidate()` (destruction, shadow-map refresh), the `all` pass and passes with the game's LODs off
 * (`gameK <= 0`, which includes the default overhead / minimap) run the full pass. Ortho passes with
 * `gameLodOrtho` run incrementally: their per-item pick does not depend on the camera position.
 */
import type { ChunkLodRt, ChunkRt, InstancedGroupRt } from './culling';

export const CULL_GRID_DEFAULT = true;
export const CULL_FAST_DIST_DEFAULT = true;
/** `on`: switch `cullGrid`; `fastDist`: switch `cullFastDist` (distances by `Math.sqrt`, see `sqrtLen`). */
export const cullGridFlags = { on: CULL_GRID_DEFAULT, fastDist: CULL_FAST_DIST_DEFAULT };

/**
 * |(x, y, z)| for the culler's per-instance and per-item distances (switch `cullFastDist`). `Math.hypot` is
 * about 10× slower in V8 (50–60 ns a call against 5: it rescales to avoid overflow and underflow, which map
 * distances in metres never reach); the two differ at most in the last bit.
 */
export function sqrtLen(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

/** Members of each culling cell, and those with no (valid) cell, as indices into the culler's arrays. */
export interface CullIndex {
  cellGroups: Int32Array[];
  freeGroups: Int32Array;
  cellChunks: Int32Array[];
  freeChunks: Int32Array;
}

export function buildCullIndex(
  cellCount: number,
  groups: readonly Pick<InstancedGroupRt, 'cell'>[],
  chunks: readonly Pick<ChunkRt, 'cell'>[],
): CullIndex {
  const split = (items: readonly { cell: number }[]) => {
    const per: number[][] = Array.from({ length: cellCount }, () => []);
    const free: number[] = [];
    items.forEach((it, i) => {
      // the culler treats a cell index with no cell like "no cell" (`cells[c]?.visible !== false`)
      if (it.cell >= 0 && it.cell < cellCount) per[it.cell].push(i);
      else free.push(i);
    });
    return { per: per.map((l) => Int32Array.from(l)), free: Int32Array.from(free) };
  };
  const g = split(groups);
  const c = split(chunks);
  return { cellGroups: g.per, freeGroups: g.free, cellChunks: c.per, freeChunks: c.free };
}

/** Slack state of a chunk's per-item LOD pick (fields on `ChunkLodRt`). */
export interface LodSlack {
  /** Camera (root-local) at the last pick; NaN = none. */
  sx: number;
  sy: number;
  sz: number;
  /** LOD scale (`k`) and ortho distance of that pick. */
  sk: number;
  so: number;
  /** Squared camera move (m²) within which no item can change level. */
  slack2: number;
}

/** Margin kept off the slack (m): the effective distances are recomputed in floating point. */
const SLACK_EPS = 1e-6;

/**
 * True when a pick at camera (cx, cy, cz) with scale `k` and ortho distance `o` cannot differ from the last one
 * (`s` from `setLodSlack`).
 */
export function withinLodSlack(
  s: Partial<LodSlack>,
  cx: number,
  cy: number,
  cz: number,
  k: number,
  o: number,
) {
  if (s.sk !== k || s.so !== o || s.slack2 === undefined || !(s.slack2 > 0)) return false;
  const dx = cx - (s.sx as number);
  const dy = cy - (s.sy as number);
  const dz = cz - (s.sz as number);
  return dx * dx + dy * dy + dz * dz < s.slack2;
}

/**
 * After a pick: record the camera and the slack, `margin` being the smallest distance (in effective-distance
 * units per item radius, already converted to metres by the caller) from any item's effective distance to a
 * switch distance whose side decides its level. Ortho picks (o > 0) do not depend on the camera position.
 */
export function setLodSlack(
  s: Partial<LodSlack>,
  cx: number,
  cy: number,
  cz: number,
  k: number,
  o: number,
  marginM: number,
): void {
  s.sx = cx;
  s.sy = cy;
  s.sz = cz;
  s.sk = k;
  s.so = o;
  if (o > 0) {
    s.slack2 = Number.POSITIVE_INFINITY;
    return;
  }
  const m = marginM * (1 - 1e-9) - SLACK_EPS;
  s.slack2 = m > 0 ? m * m : 0;
}

/** No pick yet (`chunkLod` starts every chunk with these, so all chunks share one object shape). */
export const NO_SLACK: Readonly<LodSlack> = {
  sx: Number.NaN,
  sy: Number.NaN,
  sz: Number.NaN,
  sk: Number.NaN,
  so: Number.NaN,
  slack2: 0,
};

/** `ChunkLodRt` with the slack fields (kept on the same object). */
export type ChunkLodSlack = ChunkLodRt & Partial<LodSlack>;
