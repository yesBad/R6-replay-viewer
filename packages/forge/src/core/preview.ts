/**
 * Software z-buffer rasterizer for visual checks (mesh / map / character units): renders triangle soups
 * (Z-up world) to an RGBA image from a top, side, front or perspective view with flat Lambert shading.
 * Not fast — fine for ≤ a few million triangles at 1–2 k px.
 */
import { writePng } from './png';

export type PreviewView = 'top' | 'side' | 'front' | 'persp';

export interface PreviewMesh {
  /** xyz per vertex (world, Z up). */
  positions: Float32Array | number[];
  /** Triangle indices (3 per tri). If omitted, positions are a triangle list. */
  indices?: Uint32Array | Uint16Array | number[];
  /** Optional 4×4 column-major transforms; the mesh is drawn once per matrix. */
  instances?: Float32Array[] | number[][];
  /** RGB 0..255 base colour. */
  color?: [number, number, number];
}

export interface PreviewOptions {
  view?: PreviewView;
  width?: number;
  height?: number;
  background?: [number, number, number];
  /** Clip: only draw triangles whose centroid z is within [zMin, zMax] (top view floor slices). */
  zMin?: number;
  zMax?: number;
  /** Explicit bounds; default = fit all geometry. */
  bounds?: { min: [number, number, number]; max: [number, number, number] };
  /** Colour by height in top view. */
  heightTint?: boolean;
  /** Draw small markers (world xyz) as red squares. */
  markers?: [number, number, number][];
}

export interface PreviewImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

type V3 = [number, number, number];

function xform(m: ArrayLike<number> | undefined, x: number, y: number, z: number): V3 {
  if (!m) return [x, y, z];
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function forEachTri(
  meshes: PreviewMesh[],
  cb: (a: V3, b: V3, c: V3, color: [number, number, number]) => void,
) {
  for (const mesh of meshes) {
    const p = mesh.positions;
    const idx = mesh.indices;
    const n = idx ? idx.length : p.length / 3;
    const mats: (ArrayLike<number> | undefined)[] = mesh.instances?.length ? mesh.instances : [undefined];
    const color = mesh.color ?? [200, 200, 200];
    for (const m of mats) {
      for (let i = 0; i + 2 < n; i += 3) {
        const i0 = idx ? idx[i] : i;
        const i1 = idx ? idx[i + 1] : i + 1;
        const i2 = idx ? idx[i + 2] : i + 2;
        cb(
          xform(m, p[i0 * 3], p[i0 * 3 + 1], p[i0 * 3 + 2]),
          xform(m, p[i1 * 3], p[i1 * 3 + 1], p[i1 * 3 + 2]),
          xform(m, p[i2 * 3], p[i2 * 3 + 1], p[i2 * 3 + 2]),
          color,
        );
      }
    }
  }
}

export function renderPreview(meshes: PreviewMesh[], opts: PreviewOptions = {}): PreviewImage {
  const W = opts.width ?? 1024;
  const H = opts.height ?? 1024;
  const view = opts.view ?? 'top';
  const zMin = opts.zMin ?? -Infinity;
  const zMax = opts.zMax ?? Infinity;
  const inClip = (a: V3, b: V3, c: V3) => {
    const cz = (a[2] + b[2] + c[2]) / 3;
    return cz >= zMin && cz <= zMax;
  };

  // bounds
  let min: V3 = [Infinity, Infinity, Infinity];
  let max: V3 = [-Infinity, -Infinity, -Infinity];
  if (opts.bounds) {
    min = [...opts.bounds.min];
    max = [...opts.bounds.max];
  } else {
    forEachTri(meshes, (a, b, c) => {
      if (!inClip(a, b, c)) return;
      for (const v of [a, b, c])
        for (let k = 0; k < 3; k++) {
          if (v[k] < min[k]) min[k] = v[k];
          if (v[k] > max[k]) max[k] = v[k];
        }
    });
    if (!Number.isFinite(min[0])) {
      min = [-1, -1, -1];
      max = [1, 1, 1];
    }
  }
  const center: V3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const ext = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1e-3) * 0.55;

  // camera: returns [sx, sy, depth] (depth smaller = closer)
  let project: (v: V3) => V3;
  let light: V3;
  if (view === 'top') {
    project = (v) => [((v[0] - center[0]) / ext) * 0.5 + 0.5, 0.5 - ((v[1] - center[1]) / ext) * 0.5, -v[2]];
    light = [0.3, 0.4, 1];
  } else if (view === 'side') {
    project = (v) => [((v[0] - center[0]) / ext) * 0.5 + 0.5, 0.5 - ((v[2] - center[2]) / ext) * 0.5, v[1]];
    light = [0.3, -1, 0.5];
  } else if (view === 'front') {
    project = (v) => [((v[1] - center[1]) / ext) * 0.5 + 0.5, 0.5 - ((v[2] - center[2]) / ext) * 0.5, -v[0]];
    light = [1, 0.3, 0.5];
  } else {
    // perspective from the south-west, above
    const eye: V3 = [center[0] - ext * 1.6, center[1] - ext * 2.0, center[2] + ext * 1.4];
    const f: V3 = [center[0] - eye[0], center[1] - eye[1], center[2] - eye[2]];
    const fl = Math.hypot(...f);
    const fw: V3 = [f[0] / fl, f[1] / fl, f[2] / fl];
    const r0: V3 = [fw[1], -fw[0], 0];
    const rl = Math.hypot(...r0);
    const rt: V3 = [r0[0] / rl, r0[1] / rl, 0];
    const up: V3 = [
      rt[1] * fw[2] - rt[2] * fw[1],
      rt[2] * fw[0] - rt[0] * fw[2],
      rt[0] * fw[1] - rt[1] * fw[0],
    ];
    const focal = 1.4;
    project = (v) => {
      const d: V3 = [v[0] - eye[0], v[1] - eye[1], v[2] - eye[2]];
      const z = d[0] * fw[0] + d[1] * fw[1] + d[2] * fw[2];
      const x = d[0] * rt[0] + d[1] * rt[1] + d[2] * rt[2];
      const y = d[0] * up[0] + d[1] * up[1] + d[2] * up[2];
      const zz = Math.max(z, 1e-3);
      return [0.5 + ((x / zz) * focal) / 2, 0.5 - ((y / zz) * focal * (W / H)) / 2, z];
    };
    light = [0.4, -0.5, 0.8];
  }
  const ll = Math.hypot(...light);
  light = [light[0] / ll, light[1] / ll, light[2] / ll];

  const rgba = new Uint8Array(W * H * 4);
  const bg = opts.background ?? [24, 26, 32];
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = bg[0];
    rgba[i * 4 + 1] = bg[1];
    rgba[i * 4 + 2] = bg[2];
    rgba[i * 4 + 3] = 255;
  }
  const zbuf = new Float32Array(W * H).fill(Infinity);
  const zRange = Math.max(1e-3, max[2] - min[2]);

  forEachTri(meshes, (a, b, c, color) => {
    if (!inClip(a, b, c)) return;
    // face normal (world)
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    const shade = 0.25 + 0.75 * Math.abs(nx * light[0] + ny * light[1] + nz * light[2]);
    let col = color;
    if (opts.heightTint && view === 'top') {
      const h = ((a[2] + b[2] + c[2]) / 3 - min[2]) / zRange;
      col = [
        Math.round(60 + 195 * h),
        Math.round(120 + 100 * (1 - Math.abs(h - 0.5) * 2)),
        Math.round(255 - 195 * h),
      ];
    }
    const pa = project(a);
    const pb = project(b);
    const pc = project(c);
    const x0 = pa[0] * W;
    const y0 = pa[1] * H;
    const x1 = pb[0] * W;
    const y1 = pb[1] * H;
    const x2 = pc[0] * W;
    const y2 = pc[1] * H;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) return;
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (Math.abs(area) < 1e-9) {
      // degenerate in screen space (e.g. vertical wall in top view): plot the edge
      const steps = Math.ceil(
        Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(x2 - x0), Math.abs(y2 - y0), 1),
      );
      for (let s = 0; s <= steps; s++) {
        for (const [ex, ey, ez] of [
          [x0 + ((x1 - x0) * s) / steps, y0 + ((y1 - y0) * s) / steps, Math.min(pa[2], pb[2])],
          [x0 + ((x2 - x0) * s) / steps, y0 + ((y2 - y0) * s) / steps, Math.min(pa[2], pc[2])],
        ]) {
          const px = Math.round(ex);
          const py = Math.round(ey);
          if (px < 0 || py < 0 || px >= W || py >= H) continue;
          const o = py * W + px;
          if (ez < zbuf[o]) {
            zbuf[o] = ez;
            rgba[o * 4] = col[0] * shade;
            rgba[o * 4 + 1] = col[1] * shade;
            rgba[o * 4 + 2] = col[2] * shade;
          }
        }
      }
      return;
    }
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const sx = px + 0.5;
        const sy = py + 0.5;
        const w0 = ((x1 - sx) * (y2 - sy) - (x2 - sx) * (y1 - sy)) / area;
        const w1 = ((x2 - sx) * (y0 - sy) - (x0 - sx) * (y2 - sy)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * pa[2] + w1 * pb[2] + w2 * pc[2];
        const o = py * W + px;
        if (z >= zbuf[o]) continue;
        zbuf[o] = z;
        rgba[o * 4] = col[0] * shade;
        rgba[o * 4 + 1] = col[1] * shade;
        rgba[o * 4 + 2] = col[2] * shade;
      }
    }
  });

  for (const m of opts.markers ?? []) {
    const p = project(m);
    const cx = Math.round(p[0] * W);
    const cy = Math.round(p[1] * H);
    for (let dy = -3; dy <= 3; dy++)
      for (let dx = -3; dx <= 3; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const o = (y * W + x) * 4;
        rgba[o] = 255;
        rgba[o + 1] = 40;
        rgba[o + 2] = 40;
      }
  }
  return { rgba, width: W, height: H };
}

export function writePreview(file: string, meshes: PreviewMesh[], opts: PreviewOptions = {}): PreviewImage {
  const img = renderPreview(meshes, opts);
  writePng(file, img.rgba, img.width, img.height);
  return img;
}
