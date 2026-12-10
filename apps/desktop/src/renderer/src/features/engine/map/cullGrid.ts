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
import type * as THREE from 'three';
import type { ChunkLodRt, ChunkRt, InstancedGroupRt } from './culling';

export const CULL_GRID_DEFAULT = true;
export const CULL_FAST_DIST_DEFAULT = true;
/** Unit 117 switches, on by default (exact: the cull check compares them against the full pass). */
export const CULL_BINS_DEFAULT = true;
export const CULL_INSIDE_DEFAULT = true;
/**
 * `on`: switch `cullGrid`; `fastDist`: switch `cullFastDist` (distances by `Math.sqrt`, see `sqrtLen`);
 * `bins`: switch `cullBins` (chunk bins, chunks outside the view left for other views, see `ChunkBins`);
 * `inside`: switch `cullInside` (no per-instance frustum test in a group wholly inside it, see `groupReach`).
 */
export const cullGridFlags = {
  on: CULL_GRID_DEFAULT,
  fastDist: CULL_FAST_DIST_DEFAULT,
  bins: CULL_BINS_DEFAULT,
  inside: CULL_INSIDE_DEFAULT,
};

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

/**
 * Unit 117: the merged chunks in spatial bins of their own, built from the chunks' bounding spheres (whatever
 * cell the chunks were cut by: Chalet's chunks all sit in one map-wide cell). Each bin keeps the box around its
 * members' spheres; a bin whose box lies outside the view's frustum holds no chunk the view can draw. Chunks
 * much larger than a bin, or far outside the span of most chunk centres, go to the last bin, whose box is never
 * tested (each is tested on its own).
 */
export interface ChunkBins {
  /** Bins, the large-chunk bin last. */
  count: number;
  /** Bin edge (m, root-local XY). */
  size: number;
  /** Per bin: min x, y, z, max x, y, z of its members' sphere boxes (the last bin: unused). */
  box: Float64Array;
  /** Members of bin b: `items[start[b]]` to `items[start[b + 1] - 1]` (chunk indices). */
  start: Int32Array;
  items: Int32Array;
  /** Bin of each chunk. */
  binOf: Int32Array;
}

/** Chunks per bin aimed for, and the bin edge's range (m). */
const BIN_TARGET = 8;
const BIN_MIN_M = 4;
const BIN_MAX_M = 64;
/** A chunk whose radius exceeds this many bin edges goes to the large-chunk bin. */
const BIN_LARGE = 1.5;
/** Share of chunk centres left out of the grid's span on each side, and the most bins along an axis. */
const BIN_TRIM = 0.02;
const BIN_MAX_N = 64;

export function buildChunkBins(spheres: readonly (readonly number[])[]): ChunkBins {
  const n = spheres.length;
  const finite = (s: readonly number[]) =>
    Number.isFinite(s[0]) && Number.isFinite(s[1]) && Number.isFinite(s[2]) && Number.isFinite(s[3]);
  // the grid spans the 2nd to 98th percentile of the centres: a few far chunks (backdrop rings) would stretch
  // it into coarse bins; chunks outside it go to the large-chunk bin
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = spheres[i];
    if (!finite(s)) continue;
    xs.push(s[0]);
    ys.push(s[1]);
  }
  xs.sort((a, b) => a - b);
  ys.sort((a, b) => a - b);
  const q = (a: number[], f: number) =>
    a[Math.min(a.length - 1, Math.max(0, Math.floor(f * (a.length - 1))))];
  const x0 = xs.length ? q(xs, BIN_TRIM) : 0;
  const y0 = ys.length ? q(ys, BIN_TRIM) : 0;
  const x1 = xs.length ? q(xs, 1 - BIN_TRIM) : 0;
  const y1 = ys.length ? q(ys, 1 - BIN_TRIM) : 0;
  const w = Math.max(x1 - x0, 1);
  const h = Math.max(y1 - y0, 1);
  const want = Math.max(1, n / BIN_TARGET);
  const size = Math.max(
    Math.min(BIN_MAX_M, Math.max(BIN_MIN_M, Math.sqrt((w * h) / want))),
    Math.max(w, h) / BIN_MAX_N,
  );
  const nx = Math.max(1, Math.ceil(w / size));
  const ny = Math.max(1, Math.ceil(h / size));
  const large = nx * ny;
  const count = large + 1;
  const binOf = new Int32Array(n);
  const per = new Int32Array(count);
  for (let i = 0; i < n; i++) {
    const s = spheres[i];
    let b = large;
    if (finite(s) && s[3] <= BIN_LARGE * size) {
      const bx = Math.floor((s[0] - x0) / size);
      const by = Math.floor((s[1] - y0) / size);
      // the edge row / column also takes centres just past the trimmed span
      if (bx >= -1 && bx <= nx && by >= -1 && by <= ny)
        b = Math.min(ny - 1, Math.max(0, by)) * nx + Math.min(nx - 1, Math.max(0, bx));
    }
    binOf[i] = b;
    per[b]++;
  }
  const start = new Int32Array(count + 1);
  for (let b = 0; b < count; b++) start[b + 1] = start[b] + per[b];
  const fill = start.slice(0, count);
  const items = new Int32Array(n);
  for (let i = 0; i < n; i++) items[fill[binOf[i]]++] = i;
  const box = new Float64Array(count * 6);
  for (let b = 0; b < count; b++) {
    box.fill(Number.POSITIVE_INFINITY, b * 6, b * 6 + 3);
    box.fill(Number.NEGATIVE_INFINITY, b * 6 + 3, b * 6 + 6);
  }
  for (let i = 0; i < n; i++) {
    const b = binOf[i];
    if (b === large) continue;
    const s = spheres[i];
    const o = b * 6;
    for (let a = 0; a < 3; a++) {
      box[o + a] = Math.min(box[o + a], s[a] - s[3]);
      box[o + 3 + a] = Math.max(box[o + 3 + a], s[a] + s[3]);
    }
  }
  return { count, size, box, start, items, binOf };
}

/**
 * Margin (m) by which a sphere or box must lie outside a frustum plane before the culler leaves it to other
 * views: three's own test (world space, the same sphere) must agree, whatever the rounding.
 */
export const OUTSIDE_EPS = 1e-3;

/** True when the box (min x, y, z, max x, y, z at `o`) lies more than `OUTSIDE_EPS` outside one of the planes. */
export function boxOutside(planes: readonly THREE.Plane[], box: Float64Array, o: number): boolean {
  for (let k = 0; k < 6; k++) {
    const p = planes[k];
    const n = p.normal;
    // the box corner furthest along the plane normal
    const x = n.x > 0 ? box[o + 3] : box[o];
    const y = n.y > 0 ? box[o + 4] : box[o + 1];
    const z = n.z > 0 ? box[o + 5] : box[o + 2];
    if (n.x * x + n.y * y + n.z * z + p.constant < -OUTSIDE_EPS) return true;
  }
  return false;
}

/**
 * Per instanced group: the largest `|instance centre − group centre| − instance radius` (unit 117). A group
 * whose centre lies at least that far inside every frustum plane has every instance sphere inside the frustum,
 * so the per-instance frustum test (`sphere outside a plane`) cannot fail and is skipped.
 */
export function groupReach(sphere: readonly number[], spheres: Float32Array, count: number): number {
  let m = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < count; i++) {
    const dx = spheres[i * 4] - sphere[0];
    const dy = spheres[i * 4 + 1] - sphere[1];
    const dz = spheres[i * 4 + 2] - sphere[2];
    const v = Math.sqrt(dx * dx + dy * dy + dz * dz) - spheres[i * 4 + 3];
    // NaN in the data: never skip the test
    if (Number.isNaN(v)) return Number.POSITIVE_INFINITY;
    if (v > m) m = v;
  }
  return m;
}

/** Margin (m) kept on top of `groupReach` (the plane distances are recomputed per instance in floating point). */
export const INSIDE_EPS = 1e-6;
