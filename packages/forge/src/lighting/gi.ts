/**
 * Baked GI: DDGI probe volumes (RTXGI layout; docs/research/lighting.md).
 *
 *  - A GI manager entity lists `u32 0x45D40DE0, u64 volumeEntity, u64 blob` per volume.
 *  - The volume entity (0x3ADFCF6C) has the volume component 0xF385E96C; inside it the tag 0xC624543E
 *    is followed (+6) by the probe spacing (3 × f32) and the bake parameters; its AABB component
 *    0x6B2336E6 is the grid extent in the entity's local frame. Grid centre = matrix · AABB centre.
 *  - The blob (kind 0xDA9D16FF, in `*_bnk_gidata.forge`) is
 *      `u32 kind, u32 s1, A[s1], u32 s2, B[s2], u32 s3, C[s3], trailer[48]`
 *    with A = irradiance atlas (BC6H UF16, 8×8 texels per probe incl. border), B = distance atlas (RG16F,
 *    16×16 per probe incl. border), C = probe data (RGBA16F: offset xyz in spacing units, state w).
 *    The trailer ends with `f32 nx, ny, nz, u32 irradianceTexels, u32 distanceTexels`. Atlases hold
 *    `layers ≥ nz` planes of `nx × ny` probe tiles (single-plane volumes store two); only the first nz
 *    planes are probes.
 */
import type { MapGiVolume } from '@r6/shared';
import { readMatrix } from '../world/scan';
import { halfToFloat } from './bc6h';
import { AABB_COMPONENT, findComponent } from './lights';

export const GI_BLOB_KIND = 0xda9d16ff;
export const GI_VOLUME_LINK = 0x45d40de0;
export const GI_VOLUME_COMPONENT = 0xf385e96c;
export const GI_SPACING_TAG = 0xc624543e;
const TRAILER = 48;

const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const finite = (v: number) => Number.isFinite(v);

export interface GiLink {
  volume: bigint;
  blob: bigint;
}

/** `(volume entity, blob)` pairs listed by a GI manager entity payload. */
export function parseGiLinks(payload: Uint8Array): GiLink[] {
  const d = dv(payload);
  const out: GiLink[] = [];
  for (let o = 0; o + 20 <= payload.length; o++) {
    if (d.getUint32(o, true) !== GI_VOLUME_LINK) continue;
    const volume = d.getBigUint64(o + 4, true);
    const blob = d.getBigUint64(o + 12, true);
    if (volume !== 0n && blob !== 0n) out.push({ volume, blob });
  }
  return out;
}

export interface GiVolumeEntity {
  matrix: Float32Array;
  spacing: [number, number, number];
  /** Local grid extent. */
  aabb: { min: [number, number, number]; max: [number, number, number] };
  params: MapGiVolume['params'];
}

/** Parse a GI volume entity; undefined when the component / spacing / AABB is missing. */
export function parseGiVolumeEntity(payload: Uint8Array): GiVolumeEntity | undefined {
  const matrix = readMatrix(payload);
  const comp = findComponent(payload, GI_VOLUME_COMPONENT);
  if (!matrix || comp < 0) return undefined;
  const d = dv(payload);
  let tag = -1;
  for (let o = comp; o + 4 <= payload.length; o++)
    if (d.getUint32(o, true) === GI_SPACING_TAG) {
      tag = o;
      break;
    }
  const box = findComponent(payload, AABB_COMPONENT, comp);
  if (box < 0 || box + 24 > payload.length) return undefined;
  const b = [0, 1, 2, 3, 4, 5].map((i) => d.getFloat32(box + i * 4, true));
  if (!b.every(finite)) return undefined;
  const f = (k: number) =>
    tag >= 0 && tag + k + 4 <= payload.length ? d.getFloat32(tag + k, true) : Number.NaN;
  const spacing = [f(6), f(10), f(14)] as [number, number, number];
  const gamma = f(60);
  const params: MapGiVolume['params'] = {
    irradianceGamma: finite(gamma) && gamma >= 1 && gamma <= 10 ? gamma : 5,
    normalBias: sane(f(31), 0, 2, 0.1),
    viewBias: sane(f(35), 0, 2, 0.1),
  };
  const exp = f(56);
  if (finite(exp) && exp > 1 && exp < 1000) params.distanceExponent = exp;
  const hyst = f(44);
  if (finite(hyst) && hyst > 0 && hyst < 1) params.hysteresis = Math.round(hyst * 1e4) / 1e4;
  return {
    matrix,
    spacing,
    aabb: { min: [b[0], b[1], b[2]], max: [b[3], b[4], b[5]] },
    params,
  };
}

function sane(v: number, lo: number, hi: number, dflt: number): number {
  return finite(v) && v >= lo && v <= hi ? Math.round(v * 1e5) / 1e5 : dflt;
}

export interface GiBlob {
  counts: [number, number, number];
  irradianceTexels: number;
  distanceTexels: number;
  /** Probe planes stored in the atlases (≥ counts[2]). */
  layers: number;
  /** First `nz` planes of each section (views into the blob payload). */
  irradiance: Uint8Array;
  distance: Uint8Array;
  probes: Uint8Array;
}

/** Parse a GI blob payload (starting with the kind). Throws on inconsistent sizes. */
export function parseGiBlob(p: Uint8Array): GiBlob {
  const d = dv(p);
  if (p.length < 16 + TRAILER) throw new Error('gi blob: too short');
  if (d.getUint32(0, true) !== GI_BLOB_KIND) throw new Error('gi blob: wrong kind');
  const s1 = d.getUint32(4, true);
  const aAt = 8;
  if (aAt + s1 + 4 > p.length) throw new Error('gi blob: section A overflows');
  const s2 = d.getUint32(aAt + s1, true);
  const bAt = aAt + s1 + 4;
  if (bAt + s2 + 4 > p.length) throw new Error('gi blob: section B overflows');
  const s3 = d.getUint32(bAt + s2, true);
  const cAt = bAt + s2 + 4;
  if (cAt + s3 + TRAILER !== p.length)
    throw new Error(`gi blob: ${p.length - cAt - s3} trailer bytes (want ${TRAILER})`);
  const counts = [p.length - 20, p.length - 16, p.length - 12].map((o) =>
    Math.round(d.getFloat32(o, true)),
  ) as [number, number, number];
  const it = d.getUint32(p.length - 8, true);
  const dt = d.getUint32(p.length - 4, true);
  const [nx, ny, nz] = counts;
  if (!(nx > 0 && ny > 0 && nz > 0) || nx * ny * nz > 1 << 22)
    throw new Error(`gi blob: bad counts ${counts}`);
  if (it % 4 !== 0 || it < 4 || dt < 4) throw new Error(`gi blob: bad probe texels ${it}/${dt}`);
  const plane = nx * ny;
  const aPlane = plane * (it / 4) * (it / 4) * 16;
  const bPlane = plane * dt * dt * 4;
  const cPlane = plane * 8;
  if (s1 % aPlane || s2 % bPlane || s3 % cPlane)
    throw new Error('gi blob: section sizes are not whole planes');
  const layers = s1 / aPlane;
  if (layers < nz || s2 / bPlane !== layers || s3 / cPlane !== layers)
    throw new Error(`gi blob: ${layers} planes for ${nz} layers`);
  return {
    counts,
    irradianceTexels: it,
    distanceTexels: dt,
    layers,
    irradiance: p.subarray(aAt, aAt + aPlane * nz),
    distance: p.subarray(bAt, bAt + bPlane * nz),
    probes: p.subarray(cAt, cAt + cPlane * nz),
  };
}

/** Active / inactive probe counts of a probe-data section (RGBA16F, w = state). */
export function probeStates(probes: Uint8Array): { active: number; inactive: number } {
  const d = dv(probes);
  let active = 0;
  let inactive = 0;
  for (let o = 6; o + 2 <= probes.length; o += 8) {
    if (halfToFloat(d.getUint16(o, true)) === 0) active++;
    else inactive++;
  }
  return { active, inactive };
}

/** Grid centre (replay frame) and local → replay rotation (row-major 3×3) of a volume entity. */
export function volumeFrame(v: GiVolumeEntity): {
  origin: [number, number, number];
  rotation: MapGiVolume['rotation'];
} {
  const m = v.matrix;
  const c = [0, 1, 2].map((i) => (v.aabb.min[i] + v.aabb.max[i]) / 2);
  const origin = [0, 1, 2].map((a) => c[0] * m[a] + c[1] * m[4 + a] + c[2] * m[8 + a] + m[12 + a]) as [
    number,
    number,
    number,
  ];
  // columns of the rotation are the (normalised) local axes
  const axes = [0, 4, 8].map((k) => {
    const l = Math.hypot(m[k], m[k + 1], m[k + 2]) || 1;
    return [m[k] / l, m[k + 1] / l, m[k + 2] / l];
  });
  const r = [
    axes[0][0],
    axes[1][0],
    axes[2][0],
    axes[0][1],
    axes[1][1],
    axes[2][1],
    axes[0][2],
    axes[1][2],
    axes[2][2],
  ] as MapGiVolume['rotation'];
  return { origin, rotation: r };
}

/** Spacing from the entity, falling back to extent / counts when the stored value is unusable. */
export function volumeSpacing(v: GiVolumeEntity, counts: [number, number, number]): [number, number, number] {
  return [0, 1, 2].map((i) => {
    const s = v.spacing[i];
    if (finite(s) && s > 0.05 && s < 100) return s;
    return Math.max(0.05, (v.aabb.max[i] - v.aabb.min[i]) / counts[i]);
  }) as [number, number, number];
}
