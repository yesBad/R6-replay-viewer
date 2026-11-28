/**
 * Conformed geometry for large decals (blood, trails, pools: 0.5–1.6 m). A flat quad that size overhangs
 * edges and steps; the game projects decals onto the surfaces inside their box. Here a grid of rays is cast
 * along −N through the decal box (`depth` from the definition) against the map: vertices land on the
 * surface, triangles whose vertices missed or straddle a step are dropped, so the decal follows the surface
 * and is cut at edges. Pure (the raycast is injected).
 */
import type { Vec3 } from '@r6/shared';
import { type DecalFrame, framePoint } from './frame';

/** Decals whose larger extent is at least this (m) are conformed; smaller ones stay flat quads. */
export const CONFORM_MIN_EXTENT = 0.35;
/** Target grid cell size (m) and the per-axis cell limits. */
export const CONFORM_CELL = 0.1;
export const CONFORM_MAX_CELLS = 14;

export type RaycastFn = (origin: Vec3, dir: Vec3, far: number) => { distance: number; point: Vec3 } | null;

export interface ConformedGeometry {
  /** xyz per vertex (replay frame). */
  positions: Float32Array;
  /** Local quad uv per vertex (0..1, before the atlas cell). */
  uvs: Float32Array;
  indices: Uint32Array;
  rays: number;
  hits: number;
  triangles: number;
  /** Triangles dropped (miss or step). */
  dropped: number;
}

export function conformCells(extent: number): number {
  return Math.max(2, Math.min(CONFORM_MAX_CELLS, Math.ceil(extent / CONFORM_CELL)));
}

/**
 * Resumable grid cast (`step` until done, within a frame budget). `depth` = definition projection depth
 * (m); rays start `probe` above the plane and reach `probe + reach` below it. Hits more than `occluder`
 * above the plane (something in front of the surface) count as misses.
 */
export class ConformJob {
  readonly nu: number;
  readonly nv: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly probe: number;
  private readonly far: number;
  private readonly maxStep: number;
  private readonly dir: Vec3;
  private readonly off: Float32Array;
  private readonly positions: Float32Array;
  private readonly uvs: Float32Array;
  private k = 0;
  private hits = 0;

  constructor(
    readonly f: DecalFrame,
    depth: number,
    readonly lift: number,
  ) {
    this.nu = conformCells(f.width);
    this.nv = conformCells(f.height);
    this.cols = this.nu + 1;
    this.rows = this.nv + 1;
    const half = Math.max(0.05, Math.min(0.5, depth * 0.5));
    this.probe = Math.min(0.25, half);
    this.far = this.probe + half;
    this.maxStep = Math.max(0.04, 0.6 * Math.max(f.width / this.nu, f.height / this.nv));
    this.dir = [-f.n[0], -f.n[1], -f.n[2]];
    const n = this.cols * this.rows;
    this.off = new Float32Array(n).fill(Number.NaN); // signed depth below the plane
    this.positions = new Float32Array(n * 3);
    this.uvs = new Float32Array(n * 2);
  }

  get rays(): number {
    return this.cols * this.rows;
  }

  get done(): boolean {
    return this.k >= this.rays;
  }

  /** Cast rays until finished or `deadline` (performance.now() ms) passes; true when finished. */
  step(
    raycast: RaycastFn,
    deadline = Number.POSITIVE_INFINITY,
    now: () => number = () => performance.now(),
  ): boolean {
    const { f, cols, nu, nv, probe, far, dir, lift } = this;
    while (this.k < this.rays) {
      if ((this.k & 7) === 0 && now() > deadline) return false;
      const k = this.k++;
      const i = k % cols;
      const j = Math.floor(k / cols);
      const x = i / nu - 0.5;
      const y = j / nv - 0.5;
      this.uvs[k * 2] = x + 0.5;
      this.uvs[k * 2 + 1] = y + 0.5;
      const h = raycast(framePoint(f, x, y, probe), dir, far);
      if (!h) continue;
      const below = h.distance - probe;
      if (below < -0.03) continue;
      this.off[k] = below;
      this.positions[k * 3] = h.point[0] + f.n[0] * lift;
      this.positions[k * 3 + 1] = h.point[1] + f.n[1] * lift;
      this.positions[k * 3 + 2] = h.point[2] + f.n[2] * lift;
      this.hits++;
    }
    return true;
  }

  /** Triangles over the cast grid (call when done); null when nothing usable was hit. */
  result(): ConformedGeometry | null {
    if (!this.hits) return null;
    const { off, cols, nu, nv, maxStep } = this;
    const idx: number[] = [];
    let dropped = 0;
    const ok = (a: number, b: number, c: number) => {
      const da = off[a];
      const db = off[b];
      const dc = off[c];
      if (Number.isNaN(da) || Number.isNaN(db) || Number.isNaN(dc)) return false;
      return Math.max(da, db, dc) - Math.min(da, db, dc) <= maxStep;
    };
    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const a = j * cols + i;
        const b = a + 1;
        const c = a + cols;
        const d = c + 1;
        // counter-clockwise seen from +N (x along U, y along V)
        if (ok(a, b, d)) idx.push(a, b, d);
        else dropped++;
        if (ok(a, d, c)) idx.push(a, d, c);
        else dropped++;
      }
    }
    if (!idx.length) return null;
    return {
      positions: this.positions,
      uvs: this.uvs,
      indices: Uint32Array.from(idx),
      rays: this.rays,
      hits: this.hits,
      triangles: idx.length / 3,
      dropped,
    };
  }
}

/** Cast the whole grid at once (tests / tools). */
export function conformDecal(
  f: DecalFrame,
  depth: number,
  raycast: RaycastFn,
  lift: number,
): ConformedGeometry | null {
  const job = new ConformJob(f, depth, lift);
  job.step(raycast);
  return job.result();
}
