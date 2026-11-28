/**
 * Decal placement math (pure; replay frame, metres, Z up).
 *
 * A decal is a box on the surface: N = the replay surface normal, V = the replay in-plane tangent when there
 * is one (stretched blood: the shot direction projected on the surface; `scale[1]` runs along it), else a
 * reference axis (world up on walls, +Y on floors and ceilings) turned about N by an angle from the decal's
 * seed — the game randomises the rotation and the replay does not record it. U = V × N, so (U, V, N) is
 * right-handed and the quad's front (+Z of a unit XY quad) faces N.
 * Extent: definition size × replay scale along (U, V). Atlas cell: a seeded variant of the cols × rows grid
 * (the variant is not in the replay either).
 */
import type { Vec3 } from '@r6/shared';

/** Lift off the surface (m) on top of the material's polygon offset (keeps far, grazing views clean). */
export const SURFACE_LIFT = 0.002;

export interface DecalFrame {
  u: Vec3;
  v: Vec3;
  n: Vec3;
  /** Extent along U and V (m). */
  width: number;
  height: number;
  /** Centre (on the surface, lifted by SURFACE_LIFT). */
  center: Vec3;
}

export interface FrameInput {
  pos: Readonly<Vec3>;
  normal: Readonly<Vec3>;
  tangent?: Readonly<Vec3>;
  scale: readonly [number, number];
  seed: number;
}

const dot = (a: Readonly<Vec3>, b: Readonly<Vec3>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Readonly<Vec3>, b: Readonly<Vec3>): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
function norm(a: Vec3): Vec3 {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

/** Seeded in-plane rotation in [0, 2π) (uses the seed's high bits; the variant uses the low ones). */
export function seedAngle(seed: number): number {
  return (((seed >>> 8) & 0xffff) / 0x10000) * Math.PI * 2;
}

/** Reference in-plane axis for a normal: world up projected on walls, +Y on floors / ceilings. */
export function referenceAxis(n: Readonly<Vec3>): Vec3 {
  const r: Vec3 = Math.abs(n[2]) < 0.7 ? [0, 0, 1] : [0, 1, 0];
  const d = dot(r, n);
  return norm([r[0] - d * n[0], r[1] - d * n[1], r[2] - d * n[2]]);
}

/** Orthonormal decal frame and physical extent for a definition `size` (m). */
export function decalFrame(d: FrameInput, size: number, lift = SURFACE_LIFT): DecalFrame {
  const n = norm([d.normal[0], d.normal[1], d.normal[2]]);
  let v: Vec3;
  if (d.tangent) {
    const t = d.tangent;
    const k = dot(t, n);
    v = norm([t[0] - k * n[0], t[1] - k * n[1], t[2] - k * n[2]]);
  } else {
    const r = referenceAxis(n);
    const a = seedAngle(d.seed);
    const w = cross(n, r);
    const c = Math.cos(a);
    const s = Math.sin(a);
    v = norm([r[0] * c + w[0] * s, r[1] * c + w[1] * s, r[2] * c + w[2] * s]);
  }
  const u = norm(cross(v, n));
  return {
    u,
    v,
    n,
    width: Math.max(1e-4, size * d.scale[0]),
    height: Math.max(1e-4, size * d.scale[1]),
    center: [d.pos[0] + n[0] * lift, d.pos[1] + n[1] * lift, d.pos[2] + n[2] * lift],
  };
}

/**
 * Column-major 4×4 for a unit XY quad (PlaneGeometry(1, 1)): columns U·w, V·h, N, centre. Writes into
 * `out` at `offset`.
 */
export function frameMatrix(f: DecalFrame, out: Float32Array | number[], offset = 0): void {
  const { u, v, n, width: w, height: h, center: c } = f;
  out[offset + 0] = u[0] * w;
  out[offset + 1] = u[1] * w;
  out[offset + 2] = u[2] * w;
  out[offset + 3] = 0;
  out[offset + 4] = v[0] * h;
  out[offset + 5] = v[1] * h;
  out[offset + 6] = v[2] * h;
  out[offset + 7] = 0;
  out[offset + 8] = n[0];
  out[offset + 9] = n[1];
  out[offset + 10] = n[2];
  out[offset + 11] = 0;
  out[offset + 12] = c[0];
  out[offset + 13] = c[1];
  out[offset + 14] = c[2];
  out[offset + 15] = 1;
}

/** Atlas cell of a seeded variant: [u0, v0, du, dv] (texture uv space). */
export function atlasCell(atlas: readonly [number, number], seed: number): [number, number, number, number] {
  const cols = Math.max(1, Math.floor(atlas[0]) || 1);
  const rows = Math.max(1, Math.floor(atlas[1]) || 1);
  const k = (seed & 0xff) % (cols * rows);
  return [(k % cols) / cols, Math.floor(k / cols) / rows, 1 / cols, 1 / rows];
}

/** Point on the decal plane at local (x, y) ∈ [−0.5, 0.5]² (no lift). */
export function framePoint(f: DecalFrame, x: number, y: number, lift = 0): Vec3 {
  const { u, v, n, width: w, height: h, center: c } = f;
  return [
    c[0] + u[0] * x * w + v[0] * y * h + n[0] * lift,
    c[1] + u[1] * x * w + v[1] * y * h + n[1] * lift,
    c[2] + u[2] * x * w + v[2] * y * h + n[2] * lift,
  ];
}
