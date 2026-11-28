/**
 * Breakable group evidence (unit 34): what a breakable group resource (0xADBF7FFE) says beyond its
 * pre-fractured pieces. Layout facts measured on Clubhouse / Villa / Outback (Y11S3), see
 * docs/units/34-destruction-map.md:
 *
 *   payload+4  u32 body count (= pieces + 1: the intact body plus one per piece)
 *   components `u16 seq, u16 0xFBF8, u32 0, u32 class, data…` (class ids below), in order
 *
 * Runtime-cut ("procedural") surfaces are authored as planar meshes inside the group:
 *   0x210BB142  surface header: u32 N = facets (1 = flat; 2 = drywall bent under a roof slope; 10+ =
 *               faceted round objects), then per facet:
 *   0x2F899C17  facet frame: 4×4 f32 (+64 bytes), column-major, group-local (= entity-local) → u, v in
 *               plane, col 2 = normal, translation = a point of the mid-plane
 *   0x273A7978  right after each frame: 2D bounds (minU, minV, maxU, maxV) in the surface's unfolded
 *               (u, v) parameterisation (shared by all facets); later ones describe polygon cells
 *   then, shared by the facets:
 *   0x8D5A7E1D  u32 outline vertex count (4-byte form); a 24-byte form follows the faces (f32[2] =
 *               0.01 on every surface measured: half thickness of a 2 cm slab)
 *   0x6322C5F4  one vertex: f32 u, v, then u, v relative to the outline's centre line, colour 1,1,1,1
 *   0xAF1A5A05  one triangle (10-byte form): u16 i0, i1, i2, u16 3, u16 0
 *   0x33D216F3  half-edge adjacency; 0x58F8ADA7 boundary edges (start, end, outward normal, length)
 * Surface types: refs to 0x2FDE1A62 resources (per-material impact profile: sound 0x1AF9DE1C, particle
 * set 0x37D814C2, decal types 0x4414BA06 → 0x65F6B5B2 whose low 32 bits are the replay decal `type`
 * hashes 0x4D7F5Fxx, physics 0x1ED263F9, decal materials 0xA8BC4BED).
 */
import type { WorldSource } from './source';

/** Component class ids inside breakable groups. */
export const GROUP_CLASS = {
  SURFACE: 0x210bb142,
  SURFACE_FRAME: 0x2f899c17,
  SURFACE_BOUNDS: 0x273a7978,
  SURFACE_COUNT: 0x8d5a7e1d,
  SURFACE_VERTEX: 0x6322c5f4,
  SURFACE_TRIANGLE: 0xaf1a5a05,
} as const;

/** Resource kind of a per-material impact profile referenced by breakable groups. */
export const KIND_SURFACE_TYPE = 0x2fde1a62;

/** One runtime-cut surface of a breakable group, in the group's (= the owning entity's) local frame. */
export interface BreakableSurfaceInfo {
  /** 4×4 column-major: (u, v, n) plane frame → entity-local. */
  frame: number[];
  /** Outline bounds in the plane: minU, minV, maxU, maxV (metres). */
  bounds2d: [number, number, number, number];
  /**
   * Outline vertices (the surface's u32 count: 4 = rectangle, more = shaped outline, e.g. floors around
   * stairs) and 10-byte triangle records, shared by every facet of a bent surface.
   */
  vertices: number;
  triangles: number;
  /** Half thickness from the 24-byte count record, when present. */
  halfThickness?: number;
  /** Facets of the authored surface this one belongs to (absent = 1, a flat surface). */
  facets?: number;
  /** Breakable group uid that holds it. */
  group: bigint;
}

export interface BreakableGroupEvidence {
  uid: bigint;
  /** u32 at payload+4 (pieces + 1 on every group measured). */
  bodies?: number;
  surfaces: BreakableSurfaceInfo[];
  /** Impact profiles (0x2FDE1A62) referenced by the group. */
  surfaceTypes: bigint[];
}

export interface GroupComponent {
  seq: number;
  cls: number;
  /** Offset of the u16 seq. */
  at: number;
  /** Data starts at `at + 12`; ends at the next component (or the payload end). */
  end: number;
}

/** Components `u16 seq, u16 0xFBF8, u32 0, u32 class` of a payload, in order (nested ones included). */
export function groupComponents(p: Uint8Array): GroupComponent[] {
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out: GroupComponent[] = [];
  for (let o = 0; o + 12 <= p.length; o++) {
    if (d.getUint16(o + 2, true) !== 0xfbf8 || d.getUint32(o + 4, true) !== 0) continue;
    out.push({ seq: d.getUint16(o, true), cls: d.getUint32(o + 8, true), at: o, end: p.length });
    o += 11;
  }
  for (let i = 0; i + 1 < out.length; i++) out[i].end = out[i + 1].at;
  return out;
}

function f32(d: DataView, o: number, n: number): number[] | undefined {
  if (o < 0 || o + n * 4 > d.byteLength) return undefined;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = d.getFloat32(o + i * 4, true);
    if (!Number.isFinite(v)) return undefined;
    out.push(v);
  }
  return out;
}

/** Columns 0..2 of the linear part are unit length and mutually orthogonal (tolerance 2 %). */
export function isOrthonormalFrame(m: ArrayLike<number>): boolean {
  const c = [0, 1, 2].map((k) => [m[k * 4], m[k * 4 + 1], m[k * 4 + 2]]);
  for (const v of c) if (Math.abs(Math.hypot(v[0], v[1], v[2]) - 1) > 0.02) return false;
  const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return (
    Math.abs(dot(c[0], c[1])) < 0.02 && Math.abs(dot(c[0], c[2])) < 0.02 && Math.abs(dot(c[1], c[2])) < 0.02
  );
}

/**
 * Runtime-cut surfaces described in a breakable group payload. A surface header (u32 N) is followed by
 * N facets (frame + outline bounds in one unfolded (u, v) parameterisation: bent drywall under roofs,
 * faceted round objects) and then the data they share (vertex count, outline, half thickness). Every
 * facet becomes one planar surface.
 */
export function parseGroupSurfaces(uid: bigint, payload: Uint8Array): BreakableSurfaceInfo[] {
  const d = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const out: BreakableSurfaceInfo[] = [];
  interface Facet {
    frame?: number[];
    bounds2d?: [number, number, number, number];
  }
  let cur: { facets: Facet[]; vertices?: number; triangles: number; halfThickness?: number } | undefined;
  const flush = () => {
    if (cur) {
      for (const f of cur.facets) {
        if (!f.frame || !f.bounds2d) continue;
        const s: BreakableSurfaceInfo = {
          frame: f.frame,
          bounds2d: f.bounds2d,
          vertices: cur.vertices ?? 0,
          triangles: cur.triangles,
          group: uid,
        };
        if (cur.halfThickness !== undefined) s.halfThickness = cur.halfThickness;
        if (cur.facets.length > 1) s.facets = cur.facets.length;
        out.push(s);
      }
    }
    cur = undefined;
  };
  for (const c of groupComponents(payload)) {
    const data = c.at + 12;
    const len = c.end - data;
    switch (c.cls) {
      case GROUP_CLASS.SURFACE:
        flush();
        cur = { facets: [], triangles: 0 };
        break;
      case GROUP_CLASS.SURFACE_FRAME: {
        // a frame after the shared data (or without a header) starts a new one-facet surface
        if (!cur || cur.vertices !== undefined) {
          flush();
          cur = { facets: [], triangles: 0 };
        }
        const m = len >= 64 ? f32(d, data, 16) : undefined;
        cur.facets.push(m && isOrthonormalFrame(m) && Math.abs(m[15] - 1) <= 1e-3 ? { frame: m } : {});
        break;
      }
      case GROUP_CLASS.SURFACE_BOUNDS: {
        // the first record after each frame; later ones describe polygon cells
        const f = cur?.facets[cur.facets.length - 1];
        if (!cur || !f || f.bounds2d || cur.vertices !== undefined || len < 16) break;
        const b = f32(d, data, 4);
        if (b && b[0] < b[2] && b[1] < b[3] && b.every((v) => Math.abs(v) < 1e4))
          f.bounds2d = [b[0], b[1], b[2], b[3]];
        break;
      }
      case GROUP_CLASS.SURFACE_COUNT: {
        if (!cur) break;
        if (len >= 24) {
          const h = f32(d, data, 6)?.[2];
          if (h !== undefined && h > 0 && h < 1) cur.halfThickness = h;
        } else if (len >= 4 && cur.vertices === undefined) {
          cur.vertices = d.getUint32(data, true);
        }
        break;
      }
      case GROUP_CLASS.SURFACE_TRIANGLE:
        if (cur && len === 10) cur.triangles++;
        break;
    }
  }
  flush();
  return out;
}

/** Evidence of one breakable group (surfaces, impact profiles, body count). */
export function parseBreakableGroup(
  src: Pick<WorldSource, 'kindOf'>,
  uid: bigint,
  payload: Uint8Array,
  refs: bigint[],
): BreakableGroupEvidence {
  const d = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const bodies = payload.length >= 8 ? d.getUint32(4, true) : undefined;
  return {
    uid,
    bodies: bodies !== undefined && bodies > 0 && bodies < 100_000 ? bodies : undefined,
    surfaces: parseGroupSurfaces(uid, payload),
    surfaceTypes: refs.filter((u) => src.kindOf(u) === KIND_SURFACE_TYPE),
  };
}
