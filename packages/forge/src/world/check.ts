/**
 * Verification helpers for map placements: replay pawn clouds, footprint alignment (mirroring check),
 * up-facing-area floor histogram and box previews for `renderPreview`. Pure functions (no fs) except
 * `loadCloud`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MapPlacements, PlacementInstance } from '../contracts';
import type { PreviewMesh } from '../core/preview';
import { type Box, linearDet } from './scan';

export interface PawnCloud {
  map: string;
  worldId: string;
  /** xyz triplets (replay frame, feet). */
  points: number[];
  zHist?: Record<string, number>;
}

/** `.fixtures/clouds/<map>.json` whose worldId matches (undefined when absent). */
export function loadCloud(fixturesDir: string, worldId: string): PawnCloud | undefined {
  const dir = path.join(fixturesDir, 'clouds');
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return undefined;
  }
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as PawnCloud;
      if (String(j.worldId) === worldId && Array.isArray(j.points)) return j;
    } catch {
      /* ignore malformed */
    }
  }
  return undefined;
}

/** Drop placeholder samples (a coordinate exactly 0, or far below the map). */
export function cleanCloud(points: ArrayLike<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i + 2 < points.length; i += 3) {
    const x = points[i];
    const y = points[i + 1];
    const z = points[i + 2];
    if (x === 0 || y === 0 || !Number.isFinite(x + y + z) || z < -60) continue;
    out.push(x, y, z);
  }
  return out;
}

/** Instances that describe the playable space (no backdrop, no breakable debris, no scatter). */
export function solidInstances(p: MapPlacements): PlacementInstance[] {
  return p.instances.filter((i) => i.kind !== 'backdrop' && !i.fragment && !i.scatter && i.worldBounds);
}

/**
 * Boxes small enough to describe architecture (floors, walls, furniture): drops terrain plates and
 * building-shell AABBs that cover whole areas and would hide everything in box previews / checks.
 */
export function isArchitectureBox(b: Box, maxExtent = 40, maxHeight = 25): boolean {
  return (
    b.max[0] - b.min[0] <= maxExtent && b.max[1] - b.min[1] <= maxExtent && b.max[2] - b.min[2] <= maxHeight
  );
}

/** 2D grid of world AABBs for point queries. */
export class BoxGrid {
  private cells = new Map<number, number[]>();
  constructor(
    readonly boxes: Box[],
    readonly cell = 2,
  ) {
    boxes.forEach((b, i) => {
      const x0 = Math.floor(b.min[0] / cell);
      const x1 = Math.floor(b.max[0] / cell);
      const y0 = Math.floor(b.min[1] / cell);
      const y1 = Math.floor(b.max[1] / cell);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 40_000) return; // ignore giant boxes
      for (let x = x0; x <= x1; x++)
        for (let y = y0; y <= y1; y++) {
          const k = this.key(x, y);
          const a = this.cells.get(k);
          if (a) a.push(i);
          else this.cells.set(k, [i]);
        }
    });
  }
  private key(x: number, y: number): number {
    return (x + 32768) * 65536 + (y + 32768);
  }
  /** Indices of boxes whose xy footprint contains the point. */
  at(x: number, y: number): number[] {
    const a = this.cells.get(this.key(Math.floor(x / this.cell), Math.floor(y / this.cell)));
    if (!a) return [];
    return a.filter((i) => {
      const b = this.boxes[i];
      return x >= b.min[0] && x <= b.max[0] && y >= b.min[1] && y <= b.max[1];
    });
  }
}

/**
 * Fraction of pawn samples standing on a placement: some world AABB contains the point in xy and
 * its top lies within [z − below, z + above] (feet height).
 */
export function supportScore(grid: BoxGrid, points: ArrayLike<number>, below = 0.6, above = 0.35): number {
  let ok = 0;
  let n = 0;
  for (let i = 0; i + 2 < points.length; i += 3) {
    n++;
    const z = points[i + 2];
    for (const b of grid.at(points[i], points[i + 1])) {
      const top = grid.boxes[b].max[2];
      if (top >= z - below && top <= z + above) {
        ok++;
        break;
      }
    }
  }
  return n ? ok / n : 0;
}

export interface AlignmentReport {
  samples: number;
  /** Support score per hypothesis; mirrors/rotation are about the cloud's xy centre. */
  scores: { identity: number; mirrorX: number; mirrorY: number; rotate180: number; negateX: number };
  /** True when identity beats every mirrored hypothesis by a clear margin. */
  aligned: boolean;
}

/** Mirroring check: does the replay pawn cloud stand on the placement footprint as-is? */
export function footprintAlignment(
  p: MapPlacements,
  cloudPoints: ArrayLike<number>,
  maxSamples = 6000,
): AlignmentReport {
  const pts = cleanCloud(cloudPoints);
  const step = Math.max(1, Math.floor(pts.length / 3 / maxSamples));
  const s: number[] = [];
  for (let i = 0; i + 2 < pts.length; i += 3 * step) s.push(pts[i], pts[i + 1], pts[i + 2]);
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < s.length; i += 3) {
    cx += s[i];
    cy += s[i + 1];
  }
  const n = s.length / 3 || 1;
  cx /= n;
  cy /= n;
  const grid = new BoxGrid(
    solidInstances(p)
      .map((i) => i.worldBounds as Box)
      .filter((b) => isArchitectureBox(b)),
  );
  const map = (fn: (x: number, y: number) => [number, number]) => {
    const o = new Array<number>(s.length);
    for (let i = 0; i < s.length; i += 3) {
      const [x, y] = fn(s[i], s[i + 1]);
      o[i] = x;
      o[i + 1] = y;
      o[i + 2] = s[i + 2];
    }
    return o;
  };
  const scores = {
    identity: supportScore(grid, s),
    mirrorX: supportScore(
      grid,
      map((x, y) => [2 * cx - x, y]),
    ),
    mirrorY: supportScore(
      grid,
      map((x, y) => [x, 2 * cy - y]),
    ),
    rotate180: supportScore(
      grid,
      map((x, y) => [2 * cx - x, 2 * cy - y]),
    ),
    negateX: supportScore(
      grid,
      map((x, y) => [-x, y]),
    ),
  };
  const others = Math.max(scores.mirrorX, scores.mirrorY, scores.rotate180, scores.negateX);
  return {
    samples: s.length / 3,
    scores,
    aligned: scores.identity > 0.5 && scores.identity > others + 0.1 && scores.identity > others * 1.2,
  };
}

/**
 * Up-facing area per height bin from thin world AABBs (floor slabs): boxes thinner than `maxThick` add
 * their xy area at their top. Coarse stand-in for the triangle-based histogram (map3d.md §3).
 */
export function floorHistogramFromBoxes(
  boxes: Box[],
  bin = 0.1,
  maxThick = 0.6,
  minArea = 0.5,
): Map<number, number> {
  const h = new Map<number, number>();
  for (const b of boxes) {
    const t = b.max[2] - b.min[2];
    const a = (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]);
    if (t > maxThick || a < minArea || a > 20_000) continue;
    const k = Math.round(b.max[2] / bin);
    h.set(k, (h.get(k) ?? 0) + a);
  }
  return h;
}

/**
 * Up-facing triangle area per height bin (world-space face normal.z > `minNz`). Front faces wind
 * counter-clockwise: (b−a)×(c−a) agrees with the stored vertex normals for 99.9 % of LOD0 area (400 Villa
 * meshes), so ceilings and slab undersides are excluded. Mirrored matrices (det < 0) flip the winding.
 */
export function addUpFacingArea(
  hist: Map<number, number>,
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  matrix: ArrayLike<number>,
  bin = 0.1,
  minNz = 0.9,
): void {
  const m = matrix;
  const facing = linearDet(m) < 0 ? -1 : 1;
  const P = (i: number): [number, number, number] => {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    return [
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
  };
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = P(indices[t]);
    const b = P(indices[t + 1]);
    const c = P(indices[t + 2]);
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len === 0 || (facing * nz) / len < minNz) continue;
    const k = Math.round((a[2] + b[2] + c[2]) / 3 / bin);
    hist.set(k, (hist.get(k) ?? 0) + len / 2);
  }
}

/** Histogram peaks: local maxima sorted by area (heights in metres). */
export function histogramPeaks(h: Map<number, number>, bin = 0.1, count = 6): { z: number; area: number }[] {
  const keys = [...h.keys()].sort((a, b) => a - b);
  const peaks: { z: number; area: number }[] = [];
  for (const k of keys) {
    const v = h.get(k) ?? 0;
    if (v >= (h.get(k - 1) ?? 0) && v >= (h.get(k + 1) ?? 0) && v > 0)
      peaks.push({ z: +(k * bin).toFixed(2), area: v });
  }
  return peaks.sort((a, b) => b.area - a.area).slice(0, count);
}

const CUBE_POS = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1];
const CUBE_IDX = [
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
];

/** Column-major matrix mapping the unit cube onto `box` in the instance's local frame. */
export function boxInstanceMatrix(m: ArrayLike<number>, box: Box): number[] {
  const s = [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]].map((v) =>
    Math.max(v, 0.02),
  );
  const o = box.min;
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) out[c * 4 + r] = m[c * 4 + r] * s[c];
  for (let r = 0; r < 3; r++) out[12 + r] = m[r] * o[0] + m[4 + r] * o[1] + m[8 + r] * o[2] + m[12 + r];
  out[15] = 1;
  return out;
}

/** One instanced unit-cube PreviewMesh per colour group (local AABB per placement). */
export function placementBoxes(
  instances: PlacementInstance[],
  colorOf: (i: PlacementInstance) => [number, number, number] = kindColor,
): PreviewMesh[] {
  const groups = new Map<string, { color: [number, number, number]; inst: number[][] }>();
  for (const i of instances) {
    const box = i.localBounds ?? { min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1] };
    const color = colorOf(i);
    const key = color.join(',');
    const g = groups.get(key) ?? { color, inst: [] };
    groups.set(key, g);
    g.inst.push(boxInstanceMatrix(i.matrix, box));
  }
  return [...groups.values()].map((g) => ({
    positions: CUBE_POS,
    indices: CUBE_IDX,
    instances: g.inst,
    color: g.color,
  }));
}

export function kindColor(i: PlacementInstance): [number, number, number] {
  if (i.fragment) return [220, 120, 60];
  switch (i.kind) {
    case 'breakable':
      return [230, 170, 70];
    case 'prop':
      return [150, 190, 150];
    case 'backdrop':
      return [90, 110, 140];
    default:
      return [200, 200, 205];
  }
}
