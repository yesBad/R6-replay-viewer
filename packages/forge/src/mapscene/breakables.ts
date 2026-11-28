/**
 * Breakable objects of a MapScene (unit 34): `MapSceneManifest.breakables` from the placement walker's
 * `BreakableInfo` (world/placements.ts) and the instances that survived the build.
 *
 * Every breakable is one world entity with a breakable group (0xADBF7FFE). Its intact visual and its
 * pre-fractured pieces are ordinary placement instances; the builder groups them across entities (pieces
 * in `fragment: true` groups) and hands each object its final [placementGroup, instanceIndex] pairs.
 *
 * Kinds come from what the data says, in this order (docs/units/34-destruction-map.md has the numbers;
 * `rule` names in the build report):
 *   - runtime-cut surfaces authored in the group (`BreakableInfo.surfaces`, largest = main):
 *     glass visual → `window` (upright) / `glass`; main surface not on a piece: flat → `floor` (floor
 *     tops, ceilings, coverings), upright without pieces → `wall` (soft-wall faces, baseboards); main
 *     surface on a piece, flat, square 1.5–2.5 m → `hatch` (two 1.97 m boards); else panels of furniture
 *     → `prop` (≤ 2.5 m) / `other`
 *   - no authored surface, by the visual's oriented box: glass visuals (≥ half the LOD0 triangles on
 *     `hint: 'glass'` materials) → `window` (upright pane ≥ 0.3 m) / `glass`; thin upright slab ≥ 2 m
 *     tall and ≥ 1 m wide → `wall` (stud frames, wooden panels); thin flat pieceless slab ≥ 1 m → `floor`
 *     (mats); ≤ 2.5 m → `prop`; else `other`
 *   - `barricade` never: doorway / window barricades are runtime gadgets (replay misc barricades with
 *     their own asset uids), no map entity carries one.
 * `procedural` = the object is cut at runtime: it has authored surfaces, or a breakable group without
 * any pre-fractured piece.
 */
import type {
  Box3,
  BreakableKind,
  MapBreakable,
  MapBreakableSurface,
  MapMaterial,
  MapSceneManifest,
  Vec3,
} from '@r6/shared';
import type { MapPlacements, PlacementInstance } from '../contracts';
import type { BreakableSurfaceInfo } from '../world/breakables';
import { emptyBox, finiteBox, unionInto } from './math';
import type { PackedMesh } from './pack';

/** One placed instance of a breakable object (intact visual or piece). */
export interface BreakableMember {
  /** Mesh-local → world (for map breakables: the owning entity's matrix). */
  matrix: ArrayLike<number>;
  /** Mesh-local bounds. */
  local: Box3;
  /** World AABB. */
  aabb: Box3;
  /** LOD0 triangles, and how many use glass-hinted materials. */
  triangles: number;
  glassTriangles: number;
  /** Final [placementGroup, instanceIndex]. */
  pair: [number, number];
}

/** One breakable object as the builder sees it after packing. */
export interface BreakableObject {
  /** Source key (`PlacementInstance.breakableGroup` / `MapPlacements.breakables` index). */
  key: number;
  entityUid: bigint;
  intact: BreakableMember[];
  /** In piece order. */
  fragments: BreakableMember[];
  /** Runtime-cut surfaces (entity-local frame). */
  surfaces?: BreakableSurfaceInfo[];
  surfaceTypes?: bigint[];
  /** The source walked the object's groups and found no pre-fractured piece in any of them. */
  pieceless: boolean;
}

export interface BreakableStats {
  objects: number;
  byKind: Record<BreakableKind, number>;
  procedural: number;
  withPieces: number;
  fragmentInstances: number;
  /** Surfaces from the groups' authored frames vs derived from the intact visual's oriented box. */
  authoredSurfaces: number;
  derivedSurfaces: number;
  /** Authored surfaces whose thickness came from the group (24-byte count record) vs the intact visual. */
  thicknessFromGroup: number;
  thicknessFromVisual: number;
  /** Surfaces realised by a pre-fractured piece (`MapBreakableSurface.piece`). */
  surfacesOnPieces: number;
  /** Objects dropped because none of their instances survived the build. */
  dropped: number;
  /** Classification rule → objects (debug aid). */
  rules: Record<string, number>;
}

export const BREAKABLE_KINDS: readonly BreakableKind[] = [
  'wall',
  'floor',
  'hatch',
  'barricade',
  'window',
  'glass',
  'prop',
  'other',
];

/** LOD0 triangles of a packed mesh, total and on glass-hinted materials (per-instance material ids). */
export function glassTriangles(
  mesh: Pick<PackedMesh, 'lods'>,
  materialIds: readonly number[],
  materials: readonly Pick<MapMaterial, 'hint'>[],
): { triangles: number; glass: number } {
  let triangles = 0;
  let glass = 0;
  for (const part of mesh.lods[0]?.parts ?? []) {
    const n = Math.floor(part.indices.length / 3);
    triangles += n;
    const m = materials[materialIds[part.slot] ?? -1];
    if (m?.hint?.toLowerCase() === 'glass') glass += n;
  }
  return { triangles, glass };
}

// ───────────── small vector helpers (column-major 4×4) ─────────────

const col = (m: ArrayLike<number>, c: number): Vec3 => [m[c * 4], m[c * 4 + 1], m[c * 4 + 2]];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const norm = (a: Vec3): Vec3 => {
  const l = len(a);
  return l > 0 ? scale(a, 1 / l) : [0, 0, 0];
};
const linear = (m: ArrayLike<number>, v: Vec3): Vec3 => [
  m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
  m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
  m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
];
const point = (m: ArrayLike<number>, v: Vec3): Vec3 => {
  const l = linear(m, v);
  return [l[0] + m[12], l[1] + m[13], l[2] + m[14]];
};
const round = (v: number, d = 1e4) => Math.round(v * d) / d + 0; // + 0: no -0 in the manifest
const roundV = (v: Vec3): Vec3 => [round(v[0]), round(v[1]), round(v[2])];

function corners(b: Box3): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < 8; i++)
    out.push([i & 1 ? b.max[0] : b.min[0], i & 2 ? b.max[1] : b.min[1], i & 4 ? b.max[2] : b.min[2]]);
  return out;
}

/** World-space corners of every member's local box. */
function memberCorners(members: readonly BreakableMember[]): Vec3[] {
  const out: Vec3[] = [];
  for (const m of members) for (const c of corners(m.local)) out.push(point(m.matrix, c));
  return out;
}

/** Oriented box of members along the unit axes of the first member's matrix (world metres). */
export interface OrientedBox {
  axes: [Vec3, Vec3, Vec3];
  /** Extent along each axis. */
  dims: Vec3;
  center: Vec3;
}

export function orientedBox(members: readonly BreakableMember[]): OrientedBox | undefined {
  if (!members.length) return undefined;
  const m = members[0].matrix;
  const axes = [norm(col(m, 0)), norm(col(m, 1)), norm(col(m, 2))] as [Vec3, Vec3, Vec3];
  if (axes.some((a) => len(a) === 0)) return undefined;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of memberCorners(members))
    for (let k = 0; k < 3; k++) {
      const d = dot(p, axes[k]);
      lo[k] = Math.min(lo[k], d);
      hi[k] = Math.max(hi[k], d);
    }
  if (!Number.isFinite(lo[0])) return undefined;
  const dims: Vec3 = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  const mid = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2);
  const center: Vec3 = [0, 0, 0];
  for (let k = 0; k < 3; k++) for (let r = 0; r < 3; r++) center[r] += axes[k][r] * mid[k];
  return { axes, dims, center };
}

/** Extent of the members' corners along unit `n`. */
function extentAlong(members: readonly BreakableMember[], n: Vec3): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of memberCorners(members)) {
    const d = dot(p, n);
    lo = Math.min(lo, d);
    hi = Math.max(hi, d);
  }
  return hi - lo;
}

/**
 * Canonical in-plane axes for a plane with unit normal `n`: for upright planes `u` is horizontal and
 * `v = n × u` points up, so `size` reads (width, height).
 */
function planeAxes(n: Vec3, uHint: Vec3): { u: Vec3; v: Vec3 } {
  let u = norm(uHint);
  if (Math.abs(n[2]) < 0.5) {
    const h = norm(cross([0, 0, 1], n)); // horizontal, in plane
    if (len(h) > 0) u = h;
  }
  let v = cross(n, u);
  if (Math.abs(n[2]) < 0.5 && v[2] < 0) {
    u = scale(u, -1);
    v = scale(v, -1);
  }
  return { u, v };
}

/** Extent of world points along a unit axis. */
function span(points: Vec3[], a: Vec3): number {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of points) {
    const d = dot(p, a);
    lo = Math.min(lo, d);
    hi = Math.max(hi, d);
  }
  return hi - lo;
}

/** An authored surface (group frame + outline bounds) in world space. */
export function surfaceToWorld(
  s: BreakableSurfaceInfo,
  entity: ArrayLike<number>,
  visual: readonly BreakableMember[],
): { surface: MapBreakableSurface; thicknessFrom: 'group' | 'visual' | 'none' } {
  const f = s.frame;
  const [u0, v0, u1, v1] = s.bounds2d;
  const local = point(f, [(u0 + u1) / 2, (v0 + v1) / 2, 0]);
  const center = point(entity, local);
  const uw = linear(entity, linear(f, [1, 0, 0]));
  const vw = linear(entity, linear(f, [0, 1, 0]));
  const nw = linear(entity, linear(f, [0, 0, 1]));
  let n = norm(cross(uw, vw));
  if (dot(n, nw) < 0) n = scale(n, -1);
  // outline corners in world space → extents along the canonical axes
  const pts: Vec3[] = [
    [u0, v0],
    [u1, v0],
    [u0, v1],
    [u1, v1],
  ].map(([a, b]) => point(entity, point(f, [a, b, 0])));
  const { u, v } = planeAxes(n, uw);
  let thickness = 0;
  let thicknessFrom: 'group' | 'visual' | 'none' = 'none';
  if (s.halfThickness !== undefined) {
    thickness = 2 * s.halfThickness * len(nw);
    thicknessFrom = 'group';
  } else if (visual.length) {
    const t = extentAlong(visual, n);
    if (t > 0 && t <= 0.6) {
      thickness = t;
      thicknessFrom = 'visual';
    }
  }
  const surface: MapBreakableSurface = {
    center: roundV(center),
    normal: roundV(n),
    size: [round(span(pts, u)), round(span(pts, v))],
    thickness: round(thickness),
    u: roundV(u),
  };
  if (s.vertices > 4 && (s.facets ?? 1) === 1) surface.outlineVertices = s.vertices;
  return { surface, thicknessFrom };
}

/** Surface from a thin oriented box (the intact visual of a pieceless object). */
function surfaceFromBox(b: OrientedBox): MapBreakableSurface | undefined {
  const order = [0, 1, 2].sort((x, y) => b.dims[x] - b.dims[y]);
  const [k, mid, big] = order;
  const t = b.dims[k];
  if (!(t <= 0.35 && t <= 0.25 * b.dims[mid] && b.dims[mid] >= 0.2)) return undefined;
  const n = b.axes[k];
  const { u, v } = planeAxes(n, b.axes[big]);
  const pts: Vec3[] = [];
  for (const sa of [-0.5, 0.5])
    for (const sb of [-0.5, 0.5]) {
      const p: Vec3 = [...b.center];
      for (let r = 0; r < 3; r++)
        p[r] += b.axes[mid][r] * sa * b.dims[mid] + b.axes[big][r] * sb * b.dims[big];
      pts.push(p);
    }
  return {
    center: roundV(b.center),
    normal: roundV(n),
    size: [round(span(pts, u)), round(span(pts, v))],
    thickness: round(t),
    u: roundV(u),
  };
}

/** A piece whose oriented box is the surface's slab (same centre within 5 cm, extents within 5 %). */
function pieceOf(s: MapBreakableSurface, pieces: readonly BreakableMember[]): number | undefined {
  if (!s.u) return undefined;
  const u = s.u;
  const v = cross(s.normal, u);
  for (let i = 0; i < pieces.length; i++) {
    const pts = memberCorners([pieces[i]]);
    const c: Vec3 = [0, 0, 0];
    for (const p of pts) for (let r = 0; r < 3; r++) c[r] += p[r] / pts.length;
    const d: Vec3 = [c[0] - s.center[0], c[1] - s.center[1], c[2] - s.center[2]];
    if (len(d) > 0.05) continue;
    const su = span(pts, u);
    const sv = span(pts, v);
    const sn = span(pts, s.normal);
    if (
      Math.abs(su - s.size[0]) <= 0.05 * s.size[0] &&
      Math.abs(sv - s.size[1]) <= 0.05 * s.size[1] &&
      sn <= Math.max(0.1, 3 * s.thickness)
    )
      return i;
  }
  return undefined;
}

export interface Classified {
  kind: BreakableKind;
  procedural: boolean;
  surfaces: MapBreakableSurface[];
  rule: string;
}

const isUpright = (n: Vec3) => Math.abs(n[2]) < 0.3;
const isFlat = (n: Vec3) => Math.abs(n[2]) > 0.9;

/** Kind, procedural flag and world surfaces of one object (see the module comment for the rules). */
export function classifyBreakable(
  o: BreakableObject,
  stats?: Pick<BreakableStats, 'thicknessFromGroup' | 'thicknessFromVisual' | 'surfacesOnPieces'>,
): Classified {
  const visual = o.intact.length ? o.intact : o.fragments;
  const box = orientedBox(visual);
  const tri = visual.reduce((a, m) => a + m.triangles, 0);
  const glassTri = visual.reduce((a, m) => a + m.glassTriangles, 0);
  const glass = tri > 0 && glassTri * 2 >= tri;
  const pieces = o.fragments.length;
  const entity = visual[0]?.matrix;

  const authored: MapBreakableSurface[] = [];
  if (entity)
    for (const s of o.surfaces ?? []) {
      const w = surfaceToWorld(s, entity, o.intact);
      if (stats && w.thicknessFrom === 'group') stats.thicknessFromGroup++;
      if (stats && w.thicknessFrom === 'visual') stats.thicknessFromVisual++;
      const piece = pieceOf(w.surface, o.fragments);
      if (piece !== undefined) {
        w.surface.piece = piece;
        if (stats) stats.surfacesOnPieces++;
      }
      authored.push(w.surface);
    }
  // largest first
  authored.sort((a, b) => b.size[0] * b.size[1] - a.size[0] * a.size[1]);

  const big = box ? Math.max(...box.dims) : 0;
  if (authored.length) {
    const main = authored[0];
    const n = main.normal;
    const surfaces = authored;
    if (glass)
      return isUpright(n)
        ? { kind: 'window', procedural: true, surfaces, rule: 'surface:glass-pane' }
        : { kind: 'glass', procedural: true, surfaces, rule: 'surface:glass' };
    const [sMax, sMin] = [Math.max(...main.size), Math.min(...main.size)];
    if (main.piece === undefined) {
      // the intact visual is the cut surface: drywall faces and baseboards (never pre-fractured; the
      // studs are separate breakables), floor tops, ceilings and coverings
      if (isFlat(n) && (pieces === 0 || sMin >= 1))
        return { kind: 'floor', procedural: true, surfaces, rule: 'surface:flat' };
      if (isUpright(n) && pieces === 0)
        return { kind: 'wall', procedural: true, surfaces, rule: 'surface:upright' };
    } else if (isFlat(n) && sMin >= HATCH_BOARD_MIN && sMax <= HATCH_BOARD_MAX && sMin >= 0.8 * sMax) {
      // two square 1.97 m boards (pieces) in a 2.18 m frame on every hatch measured
      return { kind: 'hatch', procedural: true, surfaces, rule: 'surface:hatch' };
    }
    // panels of furniture (desks, lockers, shelves, frames)
    if (big <= PROP_MAX) return { kind: 'prop', procedural: true, surfaces, rule: 'surface:panels' };
    return { kind: 'other', procedural: true, surfaces, rule: 'surface:panels-large' };
  }

  const procedural = o.pieceless;
  const derived = procedural && box ? surfaceFromBox(box) : undefined;
  const surfaces = derived ? [derived] : [];
  const tag = procedural ? 'pieceless' : 'pieces';
  // thin slab of the visual (also for objects with pieces: kinds only)
  const slab = box ? surfaceFromBox(box) : undefined;
  if (glass) {
    if (slab && isUpright(slab.normal) && Math.min(...slab.size) >= 0.3)
      return { kind: 'window', procedural, surfaces, rule: `${tag}:glass-pane` };
    return { kind: 'glass', procedural, surfaces, rule: `${tag}:glass` };
  }
  if (slab && isUpright(slab.normal) && slab.size[1] >= WALL_MIN_HEIGHT && slab.size[0] >= 1)
    return { kind: 'wall', procedural, surfaces, rule: `${tag}:upright-slab` };
  if (slab && isFlat(slab.normal) && procedural && Math.min(...slab.size) >= 1)
    return { kind: 'floor', procedural, surfaces, rule: `${tag}:flat-slab` };
  if (box && big <= PROP_MAX) return { kind: 'prop', procedural, surfaces, rule: `${tag}:prop` };
  return { kind: 'other', procedural, surfaces, rule: `${tag}:large` };
}

/** Hatch boards measure 1.97 × 1.97 m (frame 2.18 m) on every map measured. */
const HATCH_BOARD_MIN = 1.5;
const HATCH_BOARD_MAX = 2.5;
/** Stud frames of soft walls are ≥ 3.0 m tall; anything upright below 2 m is furniture. */
const WALL_MIN_HEIGHT = 2;
/** Furniture-sized objects (desks, lockers, bushes, shelving ≤ 2.5 m); bigger non-slab objects are `other`. */
const PROP_MAX = 2.5;

export function emptyBreakableStats(): BreakableStats {
  return {
    objects: 0,
    byKind: Object.fromEntries(BREAKABLE_KINDS.map((k) => [k, 0])) as Record<BreakableKind, number>,
    procedural: 0,
    withPieces: 0,
    fragmentInstances: 0,
    authoredSurfaces: 0,
    derivedSurfaces: 0,
    thicknessFromGroup: 0,
    thicknessFromVisual: 0,
    surfacesOnPieces: 0,
    dropped: 0,
    rules: {},
  };
}

/** `MapSceneManifest.breakables` (ids = array order) from the builder's objects. */
export function buildBreakables(objects: readonly BreakableObject[]): {
  breakables: MapBreakable[];
  stats: BreakableStats;
  /** Object key → breakable id (dropped objects are absent). */
  idByKey: Map<number, number>;
} {
  const stats = emptyBreakableStats();
  const breakables: MapBreakable[] = [];
  const idByKey = new Map<number, number>();
  for (const o of objects) {
    if (!o.intact.length && !o.fragments.length) {
      stats.dropped++;
      continue;
    }
    const c = classifyBreakable(o, stats);
    const bounds = emptyBox();
    for (const m of o.intact.length ? o.intact : o.fragments) unionInto(bounds, m.aabb);
    const b: MapBreakable = {
      id: breakables.length,
      entityUid: o.entityUid.toString(),
      kind: c.kind,
      procedural: c.procedural,
      intact: o.intact.flatMap((m) => m.pair),
      bounds: finiteBox(bounds),
    };
    if (o.fragments.length) b.fragments = o.fragments.flatMap((m) => m.pair);
    if (c.surfaces.length) b.surface = c.surfaces[0];
    if (c.surfaces.length > 1) b.surfaces = c.surfaces;
    if (o.surfaceTypes?.length) b.surfaceTypes = o.surfaceTypes.map((t) => t.toString());
    idByKey.set(o.key, b.id);
    breakables.push(b);
    stats.objects++;
    stats.byKind[c.kind]++;
    if (c.procedural) stats.procedural++;
    if (o.fragments.length) stats.withPieces++;
    stats.fragmentInstances += o.fragments.length;
    if (c.rule.startsWith('surface:')) stats.authoredSurfaces += c.surfaces.length;
    else stats.derivedSurfaces += c.surfaces.length;
    stats.rules[c.rule] = (stats.rules[c.rule] ?? 0) + 1;
  }
  return { breakables, stats, idByKey };
}

// ───────────── validation (called by validate.ts) ─────────────

const isU64 = (u: unknown) => typeof u === 'string' && /^\d+$/.test(u);
const isVec3 = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);

function checkSurface(
  s: MapBreakableSurface | undefined,
  w: string,
  pieces: number,
  err: (m: string) => void,
) {
  if (!s || typeof s !== 'object') return err(`${w}: missing`);
  if (!isVec3(s.center)) err(`${w}.center invalid`);
  if (!isVec3(s.normal) || Math.abs(len(s.normal) - 1) > 0.01) err(`${w}.normal not a unit vector`);
  if (!Array.isArray(s.size) || s.size.length !== 2 || !s.size.every((x) => Number.isFinite(x) && x >= 0))
    err(`${w}.size invalid`);
  if (!(Number.isFinite(s.thickness) && s.thickness >= 0)) err(`${w}.thickness invalid`);
  if (s.u !== undefined) {
    if (!isVec3(s.u) || Math.abs(len(s.u) - 1) > 0.01) err(`${w}.u not a unit vector`);
    else if (isVec3(s.normal) && Math.abs(dot(s.u, s.normal)) > 0.01) err(`${w}.u not in the plane`);
  }
  if (s.piece !== undefined && !(Number.isInteger(s.piece) && s.piece >= 0 && s.piece < pieces))
    err(`${w}.piece ${s.piece} outside ${pieces} pieces`);
  if (s.outlineVertices !== undefined && !(Number.isInteger(s.outlineVertices) && s.outlineVertices >= 3))
    err(`${w}.outlineVertices ${s.outlineVertices}`);
}

/**
 * `manifest.breakables` and `fragment` groups: ids, kinds, surfaces, and the pair invariant — every pair
 * names an existing instance of a `breakable` placement (`fragment` groups for pieces, others for intact
 * visuals), no instance belongs to two objects, and every fragment instance belongs to one.
 */
export function validateBreakables(
  m: Pick<MapSceneManifest, 'placements' | 'breakables'>,
  err: (msg: string) => void,
  warn: (msg: string) => void,
): void {
  m.placements.forEach((p, pi) => {
    if (p.fragment === undefined) return;
    if (typeof p.fragment !== 'boolean') err(`placement ${pi}: fragment not a boolean`);
    else if (p.fragment && p.kind !== 'breakable') err(`placement ${pi}: fragment on ${p.kind}`);
  });
  const list = m.breakables;
  if (list === undefined) {
    if (m.placements.some((p) => p.fragment)) warn('fragment groups without a breakables table');
    return;
  }
  if (!Array.isArray(list)) {
    err('breakables is not an array');
    return;
  }
  const owner = new Map<string, number>();
  const seenUid = new Set<string>();
  list.forEach((b, bi) => {
    const w = `breakable ${bi}`;
    if (b.id !== bi) err(`${w}: id ${b.id} ≠ index`);
    if (!isU64(b.entityUid)) err(`${w}: entityUid not U64`);
    else if (seenUid.has(b.entityUid)) warn(`${w}: entityUid ${b.entityUid} listed twice`);
    else seenUid.add(b.entityUid);
    if (!BREAKABLE_KINDS.includes(b.kind)) err(`${w}: kind ${b.kind}`);
    if (typeof b.procedural !== 'boolean') err(`${w}: procedural not a boolean`);
    if (
      !Array.isArray(b.bounds?.min) ||
      !Array.isArray(b.bounds?.max) ||
      !isVec3(b.bounds.min) ||
      !isVec3(b.bounds.max)
    )
      err(`${w}: bounds invalid`);
    const pairs = (arr: unknown, what: 'intact' | 'fragments') => {
      if (!Array.isArray(arr) || arr.length % 2) return err(`${w}.${what}: not flattened pairs`);
      for (let k = 0; k < arr.length; k += 2) {
        const [g, i] = [arr[k], arr[k + 1]];
        const p = Number.isInteger(g) ? m.placements[g] : undefined;
        if (!p || !Number.isInteger(i) || i < 0 || i >= p.count) {
          err(`${w}.${what}: pair [${g}, ${i}] names no instance`);
          continue;
        }
        if (p.kind !== 'breakable') err(`${w}.${what}: placement ${g} is ${p.kind}`);
        if ((what === 'fragments') !== (p.fragment === true))
          err(`${w}.${what}: placement ${g} ${p.fragment ? 'is' : 'is not'} a fragment group`);
        const key = `${g}:${i}`;
        const o = owner.get(key);
        if (o !== undefined) err(`${w}.${what}: instance [${g}, ${i}] already belongs to breakable ${o}`);
        else owner.set(key, bi);
      }
    };
    pairs(b.intact, 'intact');
    if (b.fragments !== undefined) pairs(b.fragments, 'fragments');
    if (!b.intact?.length && !b.fragments?.length) err(`${w}: no instances`);
    const pieces = (b.fragments?.length ?? 0) / 2;
    if (b.surface !== undefined) checkSurface(b.surface, `${w}.surface`, pieces, err);
    if (b.surfaces !== undefined) {
      if (!Array.isArray(b.surfaces) || !b.surfaces.length) err(`${w}.surfaces empty`);
      else {
        for (const [si, s] of b.surfaces.entries()) checkSurface(s, `${w}.surfaces[${si}]`, pieces, err);
        if (JSON.stringify(b.surfaces[0]) !== JSON.stringify(b.surface)) err(`${w}: surfaces[0] ≠ surface`);
      }
    }
    if (b.surfaceTypes !== undefined && (!Array.isArray(b.surfaceTypes) || !b.surfaceTypes.every(isU64)))
      err(`${w}: surfaceTypes not U64`);
  });
  m.placements.forEach((p, pi) => {
    if (p.breakableGroup !== undefined && (!Number.isInteger(p.breakableGroup) || !list[p.breakableGroup]))
      err(`placement ${pi}: breakableGroup ${p.breakableGroup} not in breakables`);
    if (p.kind !== 'breakable') return;
    let orphans = 0;
    for (let i = 0; i < p.count; i++) if (!owner.has(`${pi}:${i}`)) orphans++;
    if (orphans && p.fragment) err(`placement ${pi}: ${orphans} fragment instances belong to no breakable`);
    else if (orphans) warn(`placement ${pi}: ${orphans} breakable instances belong to no breakable`);
  });
}

/** A placed instance as the builder holds it (structural, so the builder's own type fits). */
export interface PlacedInstance {
  src: PlacementInstance;
  mesh: Pick<PackedMesh, 'lods' | 'bounds'>;
  matrix: ArrayLike<number>;
  aabb: Box3;
  materials: number[];
}

/**
 * Breakable objects from the final placement groups. `groups[i]` = the instances of manifest placement
 * `i` in instance order (undefined for groups without breakables, e.g. merged chunks). Objects come from
 * `placements.breakables` when the source has it (keys = its indices), else from the instances'
 * `breakableGroup` values (legacy / synthetic sources: no surfaces; `fragment` instances are pieces).
 */
export function collectBreakableObjects(
  placements: Pick<MapPlacements, 'instances' | 'breakables'>,
  groups: readonly (readonly PlacedInstance[] | undefined)[],
  materials: readonly Pick<MapMaterial, 'hint'>[],
): BreakableObject[] {
  const placed = new Map<PlacementInstance, BreakableMember>();
  for (let gi = 0; gi < groups.length; gi++) {
    const insts = groups[gi] ?? [];
    for (let ii = 0; ii < insts.length; ii++) {
      const it = insts[ii];
      const g = glassTriangles(it.mesh, it.materials, materials);
      placed.set(it.src, {
        matrix: it.matrix,
        local: it.mesh.bounds,
        aabb: it.aabb,
        triangles: g.triangles,
        glassTriangles: g.glass,
        pair: [gi, ii],
      });
    }
  }
  const members = (idx: readonly number[]) =>
    idx.map((i) => placed.get(placements.instances[i])).filter((m): m is BreakableMember => !!m);
  if (placements.breakables) {
    return placements.breakables.map((b, key) => ({
      key,
      entityUid: b.entityUid,
      intact: members(b.intact),
      fragments: members(b.fragments),
      surfaces: b.surfaces,
      surfaceTypes: b.surfaceTypes,
      pieceless: b.fragments.length === 0,
    }));
  }
  const byKey = new Map<number, BreakableObject>();
  for (const src of placements.instances) {
    const m = placed.get(src);
    if (!m || src.kind !== 'breakable' || src.breakableGroup === undefined) continue;
    let o = byKey.get(src.breakableGroup);
    if (!o) {
      o = { key: src.breakableGroup, entityUid: src.entityUid, intact: [], fragments: [], pieceless: true };
      byKey.set(src.breakableGroup, o);
    }
    if (src.fragment) {
      o.fragments.push(m);
      o.pieceless = false;
    } else o.intact.push(m);
  }
  return [...byKey.values()].sort((a, b) => a.key - b.key);
}
