/**
 * Building footprint for the overhead's section caps: a 2D mask (replay x / y, 1 m cells) of where the
 * map's buildings stand, so a cap can tell a cut building wall from cut terrain.
 *
 * The map has no terrain flag (terrain, rocks and building shells are all static meshes, and layered
 * materials cover both floors and hillsides), but every building is full of breakable walls, floors,
 * hatches and windows, and the outdoors has almost none. The mask rasterises those elements' bounds,
 * closes the gaps between them (`CLOSE_M`), fills the enclosed rooms and keeps `MARGIN_M` beyond the outer
 * elements, so the outer walls and their foundations lie inside. Props (furniture, barrels, crates) are
 * left out: they stand outdoors as often as indoors.
 */
import type { Box3, MapBreakable } from '@r6/shared';

/** Breakable kinds that only occur in buildings. */
export const FOOTPRINT_KINDS: ReadonlySet<string> = new Set(['wall', 'floor', 'hatch', 'window', 'glass']);
/** Cell size (m). */
export const FOOTPRINT_CELL_M = 1;
/** Gaps up to twice this (m) between building elements are closed (rooms between soft walls, doorways). */
export const CLOSE_M = 4;
/** The footprint reaches this far (m) beyond the outermost building elements. */
export const MARGIN_M = 2;
/** Elements wider than this (m) are not building parts (none on the corpus maps reach it). */
const MAX_ELEMENT_M = 120;
/** Grid side limit (cells): a map spread wider gets coarser cells. */
const MAX_CELLS = 1024;

export interface Footprint {
  /** Replay x / y of the grid's min corner (m). */
  x0: number;
  y0: number;
  /** Cell size (m). */
  cell: number;
  w: number;
  h: number;
  /** w × h, row-major from y0 up: 1 = building. */
  data: Uint8Array;
}

type Element = Pick<MapBreakable, 'kind' | 'bounds'>;

function disc(r: number): [number, number][] {
  const out: [number, number][] = [];
  for (let dy = -r; dy <= r; dy++)
    for (let dx = -r; dx <= r; dx++) if (dx * dx + dy * dy <= r * r) out.push([dx, dy]);
  return out;
}

/** Cells within `r` cells of a set cell (r ≤ 0: a copy). */
function dilate(g: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r <= 0) return g.slice();
  const out = new Uint8Array(w * h);
  const d = disc(r);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (!g[y * w + x]) continue;
      // interior cells (all 4 neighbours set) only spread what their neighbours already spread
      if (
        x > 0 &&
        x < w - 1 &&
        y > 0 &&
        y < h - 1 &&
        g[y * w + x - 1] &&
        g[y * w + x + 1] &&
        g[y * w + x - w] &&
        g[y * w + x + w]
      ) {
        out[y * w + x] = 1;
        continue;
      }
      for (const [dx, dy] of d) {
        const X = x + dx;
        const Y = y + dy;
        if (X >= 0 && Y >= 0 && X < w && Y < h) out[Y * w + X] = 1;
      }
    }
  return out;
}

function invert(g: Uint8Array): Uint8Array {
  const out = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i++) out[i] = g[i] ? 0 : 1;
  return out;
}

/** Set cells plus every cell not reachable from the grid border through unset cells (enclosed holes). */
function fillHoles(g: Uint8Array, w: number, h: number): Uint8Array {
  const outside = new Uint8Array(w * h);
  const stack: number[] = [];
  for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
  while (stack.length) {
    const i = stack.pop() as number;
    if (outside[i] || g[i]) continue;
    outside[i] = 1;
    const x = i % w;
    if (x > 0) stack.push(i - 1);
    if (x < w - 1) stack.push(i + 1);
    if (i >= w) stack.push(i - w);
    if (i < w * (h - 1)) stack.push(i + w);
  }
  return invert(outside);
}

/** Footprint of the buildings in `breakables` (null when the scene lists none: every cap is a building cap). */
export function buildingFootprint(breakables: readonly Element[] | undefined): Footprint | null {
  const boxes: Box3[] = [];
  for (const b of breakables ?? []) {
    if (!FOOTPRINT_KINDS.has(b.kind)) continue;
    const { min, max } = b.bounds;
    if (max[0] - min[0] > MAX_ELEMENT_M || max[1] - min[1] > MAX_ELEMENT_M) continue;
    if (![min[0], min[1], max[0], max[1]].every(Number.isFinite)) continue;
    boxes.push(b.bounds);
  }
  if (!boxes.length) return null;
  let bx0 = Number.POSITIVE_INFINITY;
  let by0 = Number.POSITIVE_INFINITY;
  let bx1 = Number.NEGATIVE_INFINITY;
  let by1 = Number.NEGATIVE_INFINITY;
  for (const b of boxes) {
    bx0 = Math.min(bx0, b.min[0]);
    by0 = Math.min(by0, b.min[1]);
    bx1 = Math.max(bx1, b.max[0]);
    by1 = Math.max(by1, b.max[1]);
  }
  // pad past the closing radius so the border cells are outside (the flood fill starts there)
  const pad = CLOSE_M + MARGIN_M + 2;
  let cell = FOOTPRINT_CELL_M;
  const span = Math.max(bx1 - bx0, by1 - by0) + 2 * pad;
  if (span / cell > MAX_CELLS) cell = span / MAX_CELLS;
  const x0 = Math.floor((bx0 - pad) / cell) * cell;
  const y0 = Math.floor((by0 - pad) / cell) * cell;
  const w = Math.ceil((bx1 + pad - x0) / cell);
  const h = Math.ceil((by1 + pad - y0) / cell);
  const g = new Uint8Array(w * h);
  const clampX = (v: number) => Math.min(w - 1, Math.max(0, v));
  const clampY = (v: number) => Math.min(h - 1, Math.max(0, v));
  for (const b of boxes) {
    const xa = clampX(Math.floor((b.min[0] - x0) / cell));
    const xb = clampX(Math.floor((b.max[0] - x0) / cell));
    const ya = clampY(Math.floor((b.min[1] - y0) / cell));
    const yb = clampY(Math.floor((b.max[1] - y0) / cell));
    for (let y = ya; y <= yb; y++) g.fill(1, y * w + xa, y * w + xb + 1);
  }
  const close = Math.round(CLOSE_M / cell);
  const margin = Math.round(MARGIN_M / cell);
  // close (dilate), fill the enclosed rooms, then erode back to the margin
  const filled = fillHoles(dilate(g, w, h, close), w, h);
  const data = invert(dilate(invert(filled), w, h, close - margin));
  return { x0, y0, cell, w, h, data };
}

/** True when replay (x, y) lies in the footprint (nearest cell). */
export function inFootprint(fp: Footprint, x: number, y: number): boolean {
  const cx = Math.floor((x - fp.x0) / fp.cell);
  const cy = Math.floor((y - fp.y0) / fp.cell);
  if (cx < 0 || cy < 0 || cx >= fp.w || cy >= fp.h) return false;
  return fp.data[cy * fp.w + cx] === 1;
}

/** Radius (m) around a player's path that counts as walked (playable) ground. */
export const WALKED_M = 5;

/**
 * Cells of `fp`'s grid within `WALKED_M` of a player sample whose feet z lies in [zLo, zHi]: the ground
 * this round's players used at that level (a basement's tunnels and yards), which the exterior sheet
 * leaves bright. Samples are taken every `step`.
 */
export function walkedMask(
  fp: Footprint,
  tracks: readonly { pos: ArrayLike<number> }[],
  zLo: number,
  zHi: number,
  step = 3,
): Uint8Array {
  const out = new Uint8Array(fp.w * fp.h);
  const r = Math.max(1, Math.round(WALKED_M / fp.cell));
  const d = disc(r);
  for (const tr of tracks) {
    const n = Math.floor(tr.pos.length / 3);
    let lastCell = -1;
    for (let i = 0; i < n; i += step) {
      const z = tr.pos[i * 3 + 2];
      if (!(z >= zLo && z <= zHi)) continue;
      const cx = Math.floor((tr.pos[i * 3] - fp.x0) / fp.cell);
      const cy = Math.floor((tr.pos[i * 3 + 1] - fp.y0) / fp.cell);
      if (cx < 0 || cy < 0 || cx >= fp.w || cy >= fp.h) continue;
      const cell = cy * fp.w + cx;
      if (cell === lastCell) continue;
      lastCell = cell;
      for (const [dx, dy] of d) {
        const X = cx + dx;
        const Y = cy + dy;
        if (X >= 0 && Y >= 0 && X < fp.w && Y < fp.h) out[Y * fp.w + X] = 1;
      }
    }
  }
  return out;
}
