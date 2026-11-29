/**
 * Unit 69: the scene-referred emissive term, measured in the game's own GI bake (map3d.md § 9.7, unit 69).
 *
 * The baked DDGI probes (lighting.json, unit 38) hold the light every emissive surface gave the bake
 * (lamps aside, the bake has no sun). Near emitters, each irradiance texel of a probe (direction d) is
 * modelled as
 *
 *     E(d) = c0 + c · d + Σ_m L_m · F_m(d),   F_m(d) = Σ over m's triangles facing the probe of ∫ max(0, d·ω) dω
 *
 * and solved per probe by least squares (luminance). L_m is material m's mean radiance in GI units. A probe
 * counts for m when m dominates its emitter columns (share) and the probe's distance atlas shows nothing in
 * front of m (visibility). The median over those probes is the bake's radiance of m.
 *
 * Measured on Outback, Clubhouse, Villa, Fortress and Calypso (unit 69): reflected light is ≤ 2 % of these
 * radiances (albedo × E(n) / π from the same probes), so they are emission.
 *
 * Pure: the probe field is an interface (`giProbeField` adapts the scene's GI atlases), so tests can use an
 * analytic field.
 */
import type { MapGiVolume } from '@r6/shared';
import { halfToFloat } from '../lighting/bc6h';
import { IrradianceReader, octEncode } from '../lighting/sky';

export type V3 = [number, number, number];

/** Active probes of a baked GI field (replay frame). */
export interface ProbeField {
  count: number;
  position(i: number): V3;
  /** Sample directions of probe i (its irradiance texel centres). */
  directions(i: number): readonly V3[];
  /** Irradiance (GI units, RGB) of probe i towards `dir`. */
  irradiance(i: number, dir: V3): V3;
  /** Mean ray distance (m) of probe i towards `dir`. */
  distance(i: number, dir: V3): number;
}

export interface BakeEmitter {
  /** Grouping key (the material uid: tinted variants share it). */
  key: string;
  /** World-space triangles, 9 floats each (counter-clockwise front = the emitting side). */
  tris: Float32Array;
  /** Measure this emitter; the others only enter the model as neighbours. */
  measure: boolean;
}

export interface BakedEmission {
  /** Median mean radiance (GI units, luminance) over the probes that see the emitter. */
  radiance: number;
  probes: number;
  q25: number;
  q75: number;
}

export interface BakeOptions {
  /** Emitter triangles farther than this from a probe are left out of its model (m). */
  maxDistance?: number;
  /** Minimum share of the emitter among the probe's emitter columns (peak form factor). */
  minShare?: number;
  /** Minimum ratio of the probe's mean ray distance towards the emitter to the emitter's distance. */
  minVisibility?: number;
  /** Columns whose peak form factor is below this are dropped (sr). */
  minColumn?: number;
  /** Fewer accepted probes than this: no measurement. */
  minProbes?: number;
}

/**
 * Defaults. Judgement calls (unit 69), chosen on the five maps before looking at any result they decide:
 * 2.6 m ≈ 1.3 probe spacings; share 0.6 keeps one emitter dominant; visibility 0.75 tolerates the
 * distance atlas' mean-of-cone blur; 0.02 sr ≈ a 15 cm² card at 30 cm; 8 probes for a median.
 */
export const BAKE_DEFAULTS: Required<BakeOptions> = {
  maxDistance: 2.6,
  minShare: 0.6,
  minVisibility: 0.75,
  minColumn: 0.02,
  minProbes: 8,
};

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

interface GridTri {
  emitter: number;
  tri: number;
  cx: number;
  cy: number;
  cz: number;
}

const CELL = 3;
const cellKey = (x: number, y: number, z: number) => `${x},${y},${z}`;

function buildGrid(emitters: BakeEmitter[], only?: (e: BakeEmitter) => boolean): Map<string, GridTri[]> {
  const grid = new Map<string, GridTri[]>();
  emitters.forEach((e, ei) => {
    if (only && !only(e)) return;
    const t = e.tris;
    for (let k = 0; k + 9 <= t.length; k += 9) {
      const cx = (t[k] + t[k + 3] + t[k + 6]) / 3;
      const cy = (t[k + 1] + t[k + 4] + t[k + 7]) / 3;
      const cz = (t[k + 2] + t[k + 5] + t[k + 8]) / 3;
      const key = cellKey(Math.floor(cx / CELL), Math.floor(cy / CELL), Math.floor(cz / CELL));
      const g = grid.get(key) ?? [];
      if (!g.length) grid.set(key, g);
      g.push({ emitter: ei, tri: k, cx, cy, cz });
    }
  });
  return grid;
}

function near(grid: Map<string, GridTri[]>, p: V3, r: number, out: GridTri[]): GridTri[] {
  out.length = 0;
  const x0 = Math.floor((p[0] - r) / CELL);
  const x1 = Math.floor((p[0] + r) / CELL);
  const y0 = Math.floor((p[1] - r) / CELL);
  const y1 = Math.floor((p[1] + r) / CELL);
  const z0 = Math.floor((p[2] - r) / CELL);
  const z1 = Math.floor((p[2] + r) / CELL);
  const r2 = r * r;
  for (let i = x0; i <= x1; i++)
    for (let j = y0; j <= y1; j++)
      for (let k = z0; k <= z1; k++) {
        const g = grid.get(cellKey(i, j, k));
        if (!g) continue;
        for (const e of g) {
          const dx = e.cx - p[0];
          const dy = e.cy - p[1];
          const dz = e.cz - p[2];
          if (dx * dx + dy * dy + dz * dz < r2) out.push(e);
        }
      }
  return out;
}

/** Accumulated form-factor weight, F-weighted direction and distance of one emitter seen from a probe. */
interface Acc {
  w: number;
  dx: number;
  dy: number;
  dz: number;
  r: number;
}

let ffStack = new Float64Array(9 * 64);
const ffPiece = new Float64Array(9);
const sq = (x: number, y: number, z: number) => x * x + y * y + z * z;
const flatCache = new WeakMap<readonly V3[], Float64Array>();
/** The directions as one flat array (cached per list: the probe field shares one list per volume). */
function flatDirs(dirs: readonly V3[]): Float64Array {
  const hit = flatCache.get(dirs);
  if (hit) return hit;
  const f = new Float64Array(dirs.length * 3);
  for (let k = 0; k < dirs.length; k++) f.set(dirs[k], k * 3);
  flatCache.set(dirs, f);
  return f;
}

/**
 * Adds one triangle's projected solid angle towards each direction to `out` (subdividing until each piece
 * is small against its distance); only the side the triangle's normal faces emits.
 */
export function triangleFormFactor(
  t: ArrayLike<number>,
  o: number,
  p: V3,
  dirs: readonly V3[],
  out: Float64Array,
  acc: Acc,
): void {
  // Every piece lies in the triangle's plane, so a probe on or behind it gets nothing from any of them.
  {
    const ax = t[o + 3] - t[o];
    const ay = t[o + 4] - t[o + 1];
    const az = t[o + 5] - t[o + 2];
    const bx = t[o + 6] - t[o];
    const by = t[o + 7] - t[o + 1];
    const bz = t[o + 8] - t[o + 2];
    const side =
      (ay * bz - az * by) * (t[o] - p[0]) +
      (az * bx - ax * bz) * (t[o + 1] - p[1]) +
      (ax * by - ay * bx) * (t[o + 2] - p[2]);
    if (!(side < 0)) return;
  }
  const fd = flatDirs(dirs);
  const nd = dirs.length;
  // a flat stack of 9-float triangles (no per-piece allocation: Clubhouse's dense emitters split millions)
  let stack = ffStack;
  for (let c = 0; c < 9; c++) stack[c] = t[o + c];
  let sp = 9;
  const q = ffPiece;
  while (sp) {
    sp -= 9;
    for (let c = 0; c < 9; c++) q[c] = stack[sp + c];
    const cx = (q[0] + q[3] + q[6]) / 3 - p[0];
    const cy = (q[1] + q[4] + q[7]) / 3 - p[1];
    const cz = (q[2] + q[5] + q[8]) / 3 - p[2];
    const d2 = cx * cx + cy * cy + cz * cz;
    const e2 = Math.max(
      sq(q[3] - q[0], q[4] - q[1], q[5] - q[2]),
      sq(q[6] - q[3], q[7] - q[4], q[8] - q[5]),
      sq(q[0] - q[6], q[1] - q[7], q[2] - q[8]),
    );
    // split while the longest edge exceeds a quarter of the distance (squared: e² > d² / 16)
    if (e2 > d2 / 16 && d2 > 0.0004) {
      if (sp + 36 > stack.length) {
        const grown = new Float64Array(stack.length * 2);
        grown.set(stack);
        stack = grown;
        ffStack = grown;
      }
      // four pieces: v0 m01 m20 | m01 v1 m12 | m20 m12 v2 | m01 m12 m20 (the midpoint triangle is popped first)
      for (let c = 0; c < 3; c++) {
        const v0 = q[c];
        const v1 = q[3 + c];
        const v2 = q[6 + c];
        const m01 = (v0 + v1) / 2;
        const m12 = (v1 + v2) / 2;
        const m20 = (v2 + v0) / 2;
        stack[sp + c] = v0;
        stack[sp + 3 + c] = m01;
        stack[sp + 6 + c] = m20;
        stack[sp + 9 + c] = m01;
        stack[sp + 12 + c] = v1;
        stack[sp + 15 + c] = m12;
        stack[sp + 18 + c] = m20;
        stack[sp + 21 + c] = m12;
        stack[sp + 24 + c] = v2;
        stack[sp + 27 + c] = m01;
        stack[sp + 30 + c] = m12;
        stack[sp + 33 + c] = m20;
      }
      sp += 36;
      continue;
    }
    const ax = q[3] - q[0];
    const ay = q[4] - q[1];
    const az = q[5] - q[2];
    const bx = q[6] - q[0];
    const by = q[7] - q[1];
    const bz = q[8] - q[2];
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    const n2 = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (n2 <= 0 || d2 <= 0.0004) continue;
    const dist = Math.sqrt(d2);
    const rx = cx / dist;
    const ry = cy / dist;
    const rz = cz / dist;
    // emitting side: the normal points back at the probe
    const cosE = -(nx * rx + ny * ry + nz * rz) / n2;
    if (cosE <= 0) continue;
    const w = ((n2 / 2) * cosE) / (dist * dist);
    acc.w += w;
    acc.dx += rx * w;
    acc.dy += ry * w;
    acc.dz += rz * w;
    acc.r += w * dist;
    for (let k = 0; k < nd; k++) {
      const c = fd[k * 3] * rx + fd[k * 3 + 1] * ry + fd[k * 3 + 2] * rz;
      if (c > 0) out[k] += w * c;
    }
  }
}

/** Least squares b = argmin |X b − y| (normal equations, Gauss–Jordan); undefined when singular. */
export function leastSquares(X: Float64Array[], y: Float64Array): Float64Array | undefined {
  const m = X.length;
  const n = y.length;
  const A = Array.from({ length: m }, () => new Float64Array(m + 1));
  for (let a = 0; a < m; a++) {
    for (let b = a; b < m; b++) {
      let s = 0;
      for (let i = 0; i < n; i++) s += X[a][i] * X[b][i];
      A[a][b] = s;
      A[b][a] = s;
    }
    let s = 0;
    for (let i = 0; i < n; i++) s += X[a][i] * y[i];
    A[a][m] = s;
  }
  for (let c = 0; c < m; c++) {
    let piv = c;
    for (let i = c + 1; i < m; i++) if (Math.abs(A[i][c]) > Math.abs(A[piv][c])) piv = i;
    [A[c], A[piv]] = [A[piv], A[c]];
    const pv = A[c][c];
    if (!(Math.abs(pv) > 1e-20)) return undefined;
    for (let k = c; k <= m; k++) A[c][k] /= pv;
    for (let i = 0; i < m; i++) {
      if (i === c) continue;
      const f = A[i][c];
      if (f) for (let k = c; k <= m; k++) A[i][k] -= f * A[c][k];
    }
  }
  return Float64Array.from(A, (row) => row[m]);
}

const quantile = (s: number[], f: number) => s[Math.min(s.length - 1, Math.floor(f * s.length))];

/** The bake's mean radiance of every `measure` emitter the probes see well enough (see the file comment). */
export function measureBakedEmission(
  emitters: BakeEmitter[],
  field: ProbeField,
  opts: BakeOptions = {},
): Map<string, BakedEmission> {
  const o = { ...BAKE_DEFAULTS, ...opts };
  const out = new Map<string, BakedEmission>();
  if (!emitters.some((e) => e.measure)) return out;
  const all = buildGrid(emitters);
  const wanted = buildGrid(emitters, (e) => e.measure);
  const samples = new Map<string, number[]>();
  const nearBuf: GridTri[] = [];
  for (let i = 0; i < field.count; i++) {
    const p = field.position(i);
    if (!near(wanted, p, o.maxDistance, nearBuf).length) continue;
    const tris = near(all, p, o.maxDistance, nearBuf);
    const dirs = field.directions(i);
    const cols = new Map<string, { f: Float64Array; acc: Acc; measure: boolean }>();
    for (const g of tris) {
      const e = emitters[g.emitter];
      let c = cols.get(e.key);
      if (!c) {
        c = { f: new Float64Array(dirs.length), acc: { w: 0, dx: 0, dy: 0, dz: 0, r: 0 }, measure: false };
        cols.set(e.key, c);
      }
      c.measure ||= e.measure;
      triangleFormFactor(e.tris, g.tri, p, dirs, c.f, c.acc);
    }
    const peak = (f: Float64Array) => f.reduce((a, b) => Math.max(a, b), 0);
    const kept = [...cols].filter(([, c]) => peak(c.f) > o.minColumn);
    if (!kept.some(([, c]) => c.measure)) continue;
    const X: Float64Array[] = [
      new Float64Array(dirs.length).fill(1),
      Float64Array.from(dirs, (d) => d[0]),
      Float64Array.from(dirs, (d) => d[1]),
      Float64Array.from(dirs, (d) => d[2]),
      ...kept.map(([, c]) => c.f),
    ];
    const y = Float64Array.from(dirs, (d) => {
      const e = field.irradiance(i, d);
      return lum(e[0], e[1], e[2]);
    });
    if (y.length <= X.length) continue;
    const b = leastSquares(X, y);
    if (!b) continue;
    const total = kept.reduce((s, [, c]) => s + peak(c.f), 0);
    kept.forEach(([key, c], k) => {
      if (!c.measure || peak(c.f) / total < o.minShare) return;
      const a = c.acc;
      const dl = Math.hypot(a.dx, a.dy, a.dz);
      if (!(dl > 0) || !(a.w > 0)) return;
      const dir: V3 = [a.dx / dl, a.dy / dl, a.dz / dl];
      const r = a.r / a.w;
      if (field.distance(i, dir) / r < o.minVisibility) return;
      const s = samples.get(key) ?? [];
      if (!s.length) samples.set(key, s);
      s.push(b[4 + k]);
    });
  }
  for (const [key, s] of samples) {
    if (s.length < o.minProbes) continue;
    s.sort((a, b) => a - b);
    out.set(key, {
      radiance: quantile(s, 0.5),
      probes: s.length,
      q25: quantile(s, 0.25),
      q75: quantile(s, 0.75),
    });
  }
  return out;
}

// ─────────────── the scene's GI atlases as a probe field ───────────────

function octDecode(u: number, v: number): V3 {
  let x = u;
  let y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  if (z < 0) {
    x = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1);
    y = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1);
  }
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/** Active probes of the scene's GI volumes (`bin` = the GI buffer the volumes' views point into). */
export function giProbeField(volumes: MapGiVolume[], bin: Uint8Array): ProbeField {
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const half = (o: number) => halfToFloat(dv.getUint16(o, true));
  const probes: { vol: number; index: number; p: V3 }[] = [];
  const readers = volumes.map((v) => new IrradianceReader(bin, v));
  const dirs = volumes.map((v) => {
    const R = v.rotation;
    const inner = v.irradiance.probeTexels - 2;
    const out: V3[] = [];
    for (let ty = 0; ty < inner; ty++)
      for (let tx = 0; tx < inner; tx++) {
        const l = octDecode(((tx + 0.5) / inner) * 2 - 1, ((ty + 0.5) / inner) * 2 - 1);
        out.push([0, 1, 2].map((q) => R[q * 3] * l[0] + R[q * 3 + 1] * l[1] + R[q * 3 + 2] * l[2]) as V3);
      }
    return out;
  });
  volumes.forEach((v, vol) => {
    const R = v.rotation;
    const [nx, ny, nz] = v.counts;
    for (let k = 0; k < nz; k++)
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) {
          const index = (k * ny + j) * nx + i;
          const o = v.probes.byteOffset + index * 8;
          if (o + 8 > bin.byteLength || half(o + 6) !== 0) continue; // state 0 = active
          const l = [i, j, k].map((g, q) => (g - 0.5 * (v.counts[q] - 1) + half(o + q * 2)) * v.spacing[q]);
          const p = [0, 1, 2].map(
            (q) => v.origin[q] + R[q * 3] * l[0] + R[q * 3 + 1] * l[1] + R[q * 3 + 2] * l[2],
          );
          probes.push({ vol, index, p: p as V3 });
        }
  });
  return {
    count: probes.length,
    position: (i) => probes[i].p,
    directions: (i) => dirs[probes[i].vol],
    irradiance: (i, d) => readers[probes[i].vol].irradiance(probes[i].index, d),
    distance: (i, d) => {
      const { vol, index } = probes[i];
      const v = volumes[vol];
      const R = v.rotation;
      const local = [0, 1, 2].map((c) => R[c] * d[0] + R[3 + c] * d[1] + R[6 + c] * d[2]);
      const [u, w] = octEncode(local);
      const T = v.distance.probeTexels;
      const inner = T - 2;
      const fx = Math.min(inner - 1, Math.max(0, Math.floor(((u + 1) / 2) * inner)));
      const fy = Math.min(inner - 1, Math.max(0, Math.floor(((w + 1) / 2) * inner)));
      const x = (index % v.counts[0]) * T + 1 + fx;
      const y = Math.floor(index / v.counts[0]) * T + 1 + fy;
      // RG16F: R = half the mean ray distance
      return 2 * half(v.distance.byteOffset + (y * v.distance.width + x) * 4);
    },
  };
}
