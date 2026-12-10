/**
 * Hole masks for procedural (runtime-cut) surfaces (unit 35; pure, no GL).
 *
 * Every surface that has holes gets a tile in one RG8 atlas, addressed in the surface plane:
 *  - R: a signed distance band around the union of hole discs, `0.5 + 0.5 · (r − d) / band`, so R > 0.5 is
 *    inside a hole, R = 0 is at least `band` metres away from every hole edge. Bilinear filtering keeps
 *    edges smooth at any texel size and the shader turns R back into metres to add a ragged, splintered
 *    edge and the exposed rim (fragment shader, shader.ts).
 *  - G: the radius of the largest hole touching the texel (0..1 = 0..0.5 m), which scales the raggedness
 *    (bullet holes are clean-ish, breach holes are torn).
 * Holes are cylinders through the surface along its normal. Tiles have a 1-texel border; the shader clamps
 * its lookup to the tile interior.
 *
 * The CPU copy also answers raycasts ("is this hit point inside a hole?") and coverage ("is the surface
 * gone?").
 */
import type { Box3, MapBreakable, Vec3 } from '@r6/shared';

/** In-plane frame of a surface: s along `u`, t along `v`, both from `origin` (metres). */
export interface SurfaceFrame {
  origin: Vec3;
  u: Vec3;
  v: Vec3;
  n: Vec3;
  /** Extent along u / v (metres) and across (thickness). */
  width: number;
  height: number;
  thickness: number;
}

export interface Tile {
  x: number;
  y: number;
  /** Size in texels, border included. */
  w: number;
  h: number;
  /** Metres per texel. */
  texel: number;
  /** Distance band (metres) encoded in R. */
  band: number;
  frame: SurfaceFrame;
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function norm(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

/**
 * Surface frame from the map scene's surface plane (when given) and the object bounds: the normal is the
 * surface normal, else the thinnest bounds axis. Walls get u horizontal and v up; floors u along +X.
 * The extent is the bounds projected onto the plane, so the tile covers all the object's geometry.
 */
export function surfaceFrame(bounds: Box3, surface?: MapBreakable['surface']): SurfaceFrame {
  const ext = [0, 1, 2].map((a) => bounds.max[a] - bounds.min[a]);
  let n: Vec3;
  if (surface?.normal && Math.hypot(...surface.normal) > 0.5) n = norm(surface.normal);
  else {
    let a = 0;
    for (let k = 1; k < 3; k++) if (ext[k] < ext[a]) a = k;
    n = [0, 0, 0];
    n[a] = 1;
  }
  let u: Vec3;
  if (Math.abs(n[2]) < 0.7) u = norm(cross([0, 0, 1], n));
  else {
    const x: Vec3 = [1, 0, 0];
    const d = dot(x, n);
    u = norm([x[0] - n[0] * d, x[1] - n[1] * d, x[2] - n[2] * d]);
  }
  const v = norm(cross(n, u));
  const c: Vec3 = surface?.center ?? [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];
  let s0 = Infinity;
  let s1 = -Infinity;
  let t0 = Infinity;
  let t1 = -Infinity;
  let n0 = Infinity;
  let n1 = -Infinity;
  for (let k = 0; k < 8; k++) {
    const p: Vec3 = [
      k & 1 ? bounds.max[0] : bounds.min[0],
      k & 2 ? bounds.max[1] : bounds.min[1],
      k & 4 ? bounds.max[2] : bounds.min[2],
    ];
    const r = sub(p, c);
    const s = dot(r, u);
    const t = dot(r, v);
    const q = dot(r, n);
    s0 = Math.min(s0, s);
    s1 = Math.max(s1, s);
    t0 = Math.min(t0, t);
    t1 = Math.max(t1, t);
    n0 = Math.min(n0, q);
    n1 = Math.max(n1, q);
  }
  if (!Number.isFinite(s0) && surface) {
    s0 = -surface.size[0] / 2;
    s1 = surface.size[0] / 2;
    t0 = -surface.size[1] / 2;
    t1 = surface.size[1] / 2;
  }
  const origin: Vec3 = [
    c[0] + u[0] * s0 + v[0] * t0,
    c[1] + u[1] * s0 + v[1] * t0,
    c[2] + u[2] * s0 + v[2] * t0,
  ];
  const thickness =
    surface?.thickness && surface.thickness > 0
      ? surface.thickness
      : Math.max(0.01, Number.isFinite(n1) ? n1 - n0 : 0.1);
  return { origin, u, v, n, width: Math.max(0.01, s1 - s0), height: Math.max(0.01, t1 - t0), thickness };
}

/** Surface coordinates (metres) of a world point. */
export function toSurface(f: SurfaceFrame, p: Vec3): [number, number] {
  const r = sub(p, f.origin);
  return [dot(r, f.u), dot(r, f.v)];
}

/** Whether one disc covers the whole surface rectangle (all four corners inside). */
export function discCovers(f: SurfaceFrame, pos: Vec3, radius: number): boolean {
  const [s, t] = toSurface(f, pos);
  for (const [cs, ct] of [
    [0, 0],
    [f.width, 0],
    [0, f.height],
    [f.width, f.height],
  ])
    if (Math.hypot(cs - s, ct - t) > radius) return false;
  return true;
}

/** Texel size for a surface: ~200 texels along its longest side, 1.5…8 cm. */
export function texelFor(f: SurfaceFrame): number {
  return Math.min(0.08, Math.max(0.015, Math.max(f.width, f.height) / 200));
}

/** Unit 134: band per metre of the largest hole radius of the round on that surface (room for big chunks). */
export const BAND_PER_RADIUS = 0.2;

/**
 * Distance band: wide enough for the wall thickness seen at an angle through a hole and the ragged edge. Unit 134:
 * `maxRadius` (the largest hole the round cuts in the surface) widens it for the jagged outline of big holes.
 */
export function bandFor(f: SurfaceFrame, texel: number, maxRadius = 0): number {
  return Math.min(0.4, Math.max(0.06, f.thickness * 1.25, texel * 2.5, BAND_PER_RADIUS * maxRadius));
}

/** Texel multipliers `HoleAtlas.plan` tries, finest first. */
export const PLAN_SCALES = [1, 1.25, 1.5, 2, 2.5, 3, 4, 6, 8];

/** Hole radius at which the ragged amplitude saturates (G = 1). */
export const G_RADIUS = 0.5;

export class HoleAtlas {
  readonly size: number;
  /** RG8, row-major, y = 0 first (uploaded unflipped). Allocated on first use. */
  data: Uint8Array | null = null;
  private tiles = new Map<number, Tile>();
  /** Shelf packer state. */
  private shelfY = 0;
  private shelfH = 0;
  private cursorX = 0;
  /** Changed regions since the last `takeDirty()` ([x, y, w, h]). */
  private dirty: [number, number, number, number][] = [];
  /** Tiles that could not be allocated (atlas full). */
  overflow = 0;
  /** Texel multiplier the last `plan()` settled on (1 = full resolution). */
  planScale = 1;
  /** After `plan()`, tiles are fixed: `ensure` only returns planned tiles. */
  private planned = false;

  constructor(size = 2048) {
    this.size = size;
  }

  tile(obj: number): Tile | undefined {
    return this.tiles.get(obj);
  }

  get tileCount(): number {
    return this.tiles.size;
  }

  /**
   * Reset the atlas and allocate a tile for every listed object up front (the round's hole-bearing
   * surfaces), so tile sizes never depend on the order holes appear in, i.e. on the seek path. One texel
   * multiplier for all, the smallest of PLAN_SCALES at which everything fits (tallest tiles packed first);
   * what does not fit even at the coarsest is counted in `overflow` and gets no holes.
   *
   * `zeroed` (unit 110): the caller has cleared every tile it stamped, so the data is all zero already: it is
   * neither cleared nor marked dirty again (a 2048² clear and full upload per round change otherwise).
   */
  plan(entries: readonly { obj: number; frame: SurfaceFrame; maxRadius?: number }[], zeroed = false): void {
    this.tiles.clear();
    this.shelfY = 0;
    this.shelfH = 0;
    this.cursorX = 0;
    this.overflow = 0;
    this.planScale = 1;
    this.planned = true;
    if (this.data && !zeroed) {
      this.data.fill(0);
      this.dirty = [[0, 0, this.size, this.size]];
    }
    if (!entries.length) return;
    let best: { scale: number; placed: [number, Tile][] } | null = null;
    for (const scale of PLAN_SCALES) {
      const sized = entries.map((e) => {
        const texel = texelFor(e.frame) * scale;
        const w = Math.ceil(e.frame.width / texel) + 3;
        const h = Math.ceil(e.frame.height / texel) + 3;
        return { ...e, texel, w, h };
      });
      const order = sized.map((_, i) => i).sort((a, b) => sized[b].h - sized[a].h || a - b);
      this.shelfY = 0;
      this.shelfH = 0;
      this.cursorX = 0;
      const placed: [number, Tile][] = [];
      for (const i of order) {
        const { obj, frame, texel, w, h, maxRadius } = sized[i];
        const at = this.place(w, h);
        const band = bandFor(frame, texel, maxRadius);
        if (at) placed.push([obj, { x: at[0], y: at[1], w, h, texel, band, frame }]);
      }
      if (!best || placed.length > best.placed.length) best = { scale, placed };
      if (placed.length === entries.length) break;
    }
    if (!best) return;
    for (const [obj, t] of best.placed) this.tiles.set(obj, t);
    this.planScale = best.scale;
    this.overflow = entries.length - best.placed.length;
    if (!this.data && best.placed.length) this.data = new Uint8Array(this.size * this.size * 2);
  }

  /** Get or allocate the tile of an object (null when the atlas is full even at the coarsest texel). */
  ensure(obj: number, frame: SurfaceFrame): Tile | null {
    const have = this.tiles.get(obj);
    if (have || this.planned) return have ?? null;
    let texel = texelFor(frame);
    for (let attempt = 0; attempt < 4; attempt++, texel *= 2) {
      // never clamp: a tile smaller than the surface would alias it; a coarser texel is tried instead
      const w = Math.ceil(frame.width / texel) + 3;
      const h = Math.ceil(frame.height / texel) + 3;
      const at = this.place(w, h);
      if (!at) continue;
      if (!this.data) this.data = new Uint8Array(this.size * this.size * 2);
      const t: Tile = { x: at[0], y: at[1], w, h, texel, band: bandFor(frame, texel), frame };
      this.tiles.set(obj, t);
      return t;
    }
    this.overflow++;
    return null;
  }

  private place(w: number, h: number): [number, number] | null {
    if (w > this.size || h > this.size) return null;
    if (this.cursorX + w > this.size) {
      this.shelfY += this.shelfH;
      this.shelfH = 0;
      this.cursorX = 0;
    }
    if (this.shelfY + h > this.size) return null;
    const at: [number, number] = [this.cursorX, this.shelfY];
    this.cursorX += w;
    this.shelfH = Math.max(this.shelfH, h);
    return at;
  }

  /** Texel coordinates (continuous; texel centres at +0.5) of a surface point inside its tile. */
  private texelOf(t: Tile, s: number, q: number): [number, number] {
    return [t.x + 1 + s / t.texel, t.y + 1 + q / t.texel];
  }

  clear(t: Tile): void {
    if (!this.data) return;
    for (let y = t.y; y < t.y + t.h; y++)
      this.data.fill(0, (y * this.size + t.x) * 2, (y * this.size + t.x + t.w) * 2);
    this.dirty.push([t.x, t.y, t.w, t.h]);
  }

  /** Rasterize one hole (world centre, radius in metres) into a tile, max-combined. */
  stamp(t: Tile, pos: Vec3, radius: number): void {
    const data = this.data;
    if (!data) return;
    const [s, q] = toSurface(t.frame, pos);
    const [cx, cy] = this.texelOf(t, s, q);
    const reach = (radius + t.band) / t.texel + 1;
    const x0 = Math.max(t.x, Math.floor(cx - reach));
    const x1 = Math.min(t.x + t.w - 1, Math.ceil(cx + reach));
    const y0 = Math.max(t.y, Math.floor(cy - reach));
    const y1 = Math.min(t.y + t.h - 1, Math.ceil(cy + reach));
    if (x0 > x1 || y0 > y1) return;
    const g = Math.round(Math.min(1, radius / G_RADIUS) * 255);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) * t.texel;
        const f = 0.5 + (0.5 * (radius - d)) / t.band;
        if (f <= 0) continue;
        const r = Math.round(Math.min(1, f) * 255);
        const o = (y * this.size + x) * 2;
        if (r > data[o]) data[o] = r;
        if (g > data[o + 1]) data[o + 1] = g;
      }
    }
    this.dirty.push([x0, y0, x1 - x0 + 1, y1 - y0 + 1]);
  }

  /** Bilinear R/G (0..1) at a world point (what the shader reads, minus the ragged-edge noise). */
  sample(t: Tile, p: Vec3): [number, number] {
    const data = this.data;
    if (!data) return [0, 0];
    const [s, q] = toSurface(t.frame, p);
    const [fx, fy] = this.texelOf(t, s, q);
    const lx = Math.min(t.x + t.w - 1.5, Math.max(t.x + 0.5, fx)) - 0.5;
    const ly = Math.min(t.y + t.h - 1.5, Math.max(t.y + 0.5, fy)) - 0.5;
    const ix = Math.floor(lx);
    const iy = Math.floor(ly);
    const ax = lx - ix;
    const ay = ly - iy;
    const at = (x: number, y: number, c: number) => data[(y * this.size + x) * 2 + c] / 255;
    const out: [number, number] = [0, 0];
    for (let c = 0; c < 2; c++) {
      const a = at(ix, iy, c) * (1 - ax) + at(ix + 1, iy, c) * ax;
      const b = at(ix, iy + 1, c) * (1 - ax) + at(ix + 1, iy + 1, c) * ax;
      out[c] = a * (1 - ay) + b * ay;
    }
    return out;
  }

  /** Whether a world point lies inside a hole (R > 0.5). */
  open(t: Tile, p: Vec3): boolean {
    return this.sample(t, p)[0] > 0.5;
  }

  /** Fraction of the tile interior (the surface rectangle) that is cut away. */
  coverage(t: Tile): number {
    const data = this.data;
    if (!data) return 0;
    let n = 0;
    let cut = 0;
    for (let y = t.y + 1; y < t.y + t.h - 2; y++) {
      for (let x = t.x + 1; x < t.x + t.w - 2; x++) {
        n++;
        if (data[(y * this.size + x) * 2] > 127) cut++;
      }
    }
    return n ? cut / n : 0;
  }

  /** Changed rectangles since the last call. */
  takeDirty(): [number, number, number, number][] {
    const d = this.dirty;
    this.dirty = [];
    return d;
  }
}
