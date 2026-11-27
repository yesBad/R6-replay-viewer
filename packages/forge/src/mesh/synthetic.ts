/**
 * Synthetic CompiledMeshObject payloads (tests / fixtures for downstream units). Mirrors the layout in
 * ./format.ts: planar streams + 64-triangle clusters for version ≥ 1, interleaved + raw counts for 0.
 */
import {
  attribOffsets,
  CLUSTER_TRIANGLES,
  COMPILED_MESH_KIND,
  findLayout,
  floatToHalf,
  ISLAND_BOUNDS_BYTES,
  ISLAND_RECORD_BYTES,
  MESH_HEADER_FIELDS,
  MESH_OBJECT_KIND,
  PALETTE_RECORD_BYTES,
  VERTEX_LAYOUTS,
  type VertexLayout,
} from './format';

export interface SynthVertex {
  pos: [number, number, number];
  normal?: [number, number, number];
  tangent?: [number, number, number];
  /** Handedness: binormal = cross(n, t)·w (float formats) / sign of the int16 scale (format 2). */
  w?: 1 | -1;
  /** D3D v (not flipped). */
  uv0?: [number, number];
  uv1?: [number, number];
  color?: [number, number, number, number];
  /** Binding bone indices (4 or 8). */
  joints?: number[];
  /** u8 weights (4 or 8). */
  weights?: number[];
}

export interface SynthIsland {
  /** Triangles with absolute vertex indices. */
  tris: [number, number, number][];
  slot: number;
}

export interface SynthMeshSpec {
  format: number;
  /** Defaults to the known stride of `format`. */
  stride?: number;
  version: 0 | 1 | 2;
  vertices: SynthVertex[];
  /** Vertex count per island (cumulative ranges; shared by all LODs). */
  islandVertexCounts: number[];
  /** lods[l][k] = island k of LOD l. */
  lods: SynthIsland[][];
  /** u16 index base per island (rec[1]); default 0 (absolute indices). */
  indexOffsets?: number[];
  /** Bone set per island (skinned). */
  palettes?: number[][];
  /** |s| of the int16 positions (format 2). Default 2. */
  int16Scale?: number;
  /** Raw override of the layout (for unknown formats). */
  layout?: VertexLayout;
  /** Extra section sizes f6..f9 (zero-filled). */
  sections?: [number, number, number, number];
  /** Header fields to override (index → value), applied last. */
  fieldOverrides?: Record<number, number>;
}

const u8n = (x: number) => Math.max(0, Math.min(255, Math.round(x * 127 + 127)));

function cross(a: number[], b: number[]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function buildMeshPayload(spec: SynthMeshSpec): Uint8Array {
  const layout =
    spec.layout ??
    (spec.stride !== undefined
      ? findLayout(spec.format, spec.stride)
      : VERTEX_LAYOUTS.find((l) => l.format === spec.format));
  if (!layout) throw new Error(`no layout for format ${spec.format}; pass spec.layout`);
  const stride = spec.stride ?? layout.stride;
  const nv = spec.vertices.length;
  const interleaved = spec.version === 0;
  const offs = attribOffsets(layout);
  const vb = new Uint8Array(nv * stride);
  const vdv = new DataView(vb.buffer);
  const addr = (kind: Parameters<typeof offs.get>[0], i: number) => {
    const a = offs.get(kind);
    if (!a) return -1;
    return interleaved ? i * stride + a.offset : a.offset * nv + i * a.size;
  };
  const scale = spec.int16Scale ?? 2;
  spec.vertices.forEach((v, i) => {
    const w = v.w ?? 1;
    let o = addr('posI16', i);
    if (o >= 0) {
      const s = scale * w;
      for (let c = 0; c < 3; c++)
        vdv.setInt16(o + c * 2, Math.max(-32768, Math.min(32767, Math.round((v.pos[c] * 32768) / s))), true);
      vdv.setInt16(o + 6, s, true);
    }
    o = addr('posF32', i);
    if (o >= 0) for (let c = 0; c < 3; c++) vdv.setFloat32(o + c * 4, v.pos[c], true);
    const n = v.normal ?? [0, 0, 1];
    const t = v.tangent ?? [1, 0, 0];
    o = addr('normal', i);
    if (o >= 0) for (let c = 0; c < 3; c++) vb[o + c] = u8n(n[c]);
    o = addr('tangent', i);
    if (o >= 0) for (let c = 0; c < 3; c++) vb[o + c] = u8n(t[c]);
    o = addr('binormal', i);
    if (o >= 0) {
      const b = cross(n, t).map((x) => x * w);
      for (let c = 0; c < 3; c++) vb[o + c] = u8n(b[c]);
    }
    for (const kind of ['uv0', 'uv1'] as const) {
      o = addr(kind, i);
      const uv = v[kind] ?? [0, 0];
      if (o >= 0) {
        vdv.setUint16(o, floatToHalf(uv[0]), true);
        vdv.setUint16(o + 2, floatToHalf(uv[1]), true);
      }
    }
    o = addr('color', i);
    if (o >= 0) vb.set(v.color ?? [255, 255, 255, 255], o);
    const j = v.joints ?? [0, 0, 0, 0, 0, 0, 0, 0];
    const wt = v.weights ?? [255, 0, 0, 0, 0, 0, 0, 0];
    o = addr('joints', i);
    if (o >= 0) vb.set(j.slice(0, 4), o);
    o = addr('joints1', i);
    if (o >= 0) vb.set(j.slice(4, 8), o);
    o = addr('weights', i);
    if (o >= 0) vb.set(wt.slice(0, 4), o);
    o = addr('weights1', i);
    if (o >= 0) vb.set(wt.slice(4, 8), o);
  });

  // index buffer + island records
  const nIsl = spec.islandVertexCounts.length;
  const nLods = spec.lods.length;
  const offsets = spec.indexOffsets ?? new Array(nIsl).fill(0);
  const tris: number[] = [];
  const recs: number[][] = [];
  spec.lods.forEach((lod) => {
    if (lod.length !== nIsl) throw new Error('every LOD needs one entry per island');
    lod.forEach((isl, k) => {
      const first = tris.length / 3;
      const local = isl.tris.map((tri) => tri.map((x) => x - offsets[k]));
      let count = local.length;
      if (spec.version !== 0) {
        const pad = (CLUSTER_TRIANGLES - (count % CLUSTER_TRIANGLES)) % CLUSTER_TRIANGLES;
        const d = local[0]?.[0] ?? 0;
        for (let p = 0; p < pad; p++) local.push([d, d, d]);
        count = local.length;
      }
      for (const tri of local) tris.push(...tri);
      const g = spec.version === 0 ? 1 : CLUSTER_TRIANGLES;
      recs.push([
        3,
        offsets[k],
        spec.islandVertexCounts[k],
        spec.version === 0 ? first * 3 : first / g,
        count / g,
        isl.slot,
        0,
        0,
        0,
      ]);
    });
  });
  const ib = new Uint8Array(tris.length * 2);
  const idv = new DataView(ib.buffer);
  tris.forEach((x, i) => {
    idv.setUint16(i * 2, x & 0xffff, true);
  });
  const sections = spec.sections ?? [0, 0, 0, 0];

  // island bounds (version ≥ 1)
  const bounds: number[] = [];
  if (spec.version !== 0) {
    let base = 0;
    for (let k = 0; k < nIsl; k++) {
      const mn = [Infinity, Infinity, Infinity];
      const mx = [-Infinity, -Infinity, -Infinity];
      for (let i = base; i < base + spec.islandVertexCounts[k]; i++)
        for (let c = 0; c < 3; c++) {
          mn[c] = Math.min(mn[c], spec.vertices[i].pos[c]);
          mx[c] = Math.max(mx[c], spec.vertices[i].pos[c]);
        }
      bounds.push(...mn.map((x, c) => (x + mx[c]) / 2), ...mn.map((x, c) => (mx[c] - x) / 2), 0, 0);
      base += spec.islandVertexCounts[k];
    }
  }

  const headerAt = 12;
  const vbOffset = headerAt + 4 + MESH_HEADER_FIELDS * 4;
  const tableOffset = vbOffset + vb.length + ib.length + sections.reduce((a, b) => a + b, 0);
  const boundsOffset = tableOffset + recs.length * ISLAND_RECORD_BYTES;
  const paletteOffset = boundsOffset + (spec.version !== 0 ? nIsl * ISLAND_BOUNDS_BYTES : 0);
  const total = paletteOffset + nIsl * PALETTE_RECORD_BYTES + 8;
  const p = new Uint8Array(total);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, MESH_OBJECT_KIND, true);
  dv.setUint32(headerAt, COMPILED_MESH_KIND, true);
  const f = new Array<number>(MESH_HEADER_FIELDS).fill(0);
  f[0] = total - 28;
  f[1] = MESH_HEADER_FIELDS;
  f[2] = spec.version;
  f[3] = stride;
  f[4] = vb.length;
  f[5] = ib.length;
  [f[6], f[7], f[8], f[9]] = sections;
  f[12] = spec.format;
  f[13] = nLods;
  f[14] = nLods > 1 ? 2 : 0xffffffff;
  f[15] = nIsl;
  f[19] = paletteOffset - vbOffset;
  for (const [k, v] of Object.entries(spec.fieldOverrides ?? {})) f[Number(k)] = v;
  f.forEach((v, k) => {
    dv.setUint32(headerAt + 4 + k * 4, v >>> 0, true);
  });
  p.set(vb, vbOffset);
  p.set(ib, vbOffset + vb.length);
  recs.forEach((rec, r) => {
    rec.forEach((v, c) => {
      dv.setUint32(tableOffset + r * ISLAND_RECORD_BYTES + c * 4, v, true);
    });
  });
  bounds.forEach((v, i) => {
    dv.setFloat32(boundsOffset + i * 4, v, true);
  });
  for (let k = 0; k < nIsl; k++) {
    const o = paletteOffset + k * PALETTE_RECORD_BYTES;
    const bones = spec.palettes?.[k] ?? [];
    p[o] = 1;
    p[o + 2] = bones.length;
    p[o + 3] = spec.lods[0][k].slot;
    dv.setUint16(o + 6, spec.islandVertexCounts[k], true);
    p[o + 8] = bones.length;
    p.set(bones, o + 9);
  }
  dv.setUint32(total - 8, 20, true);
  dv.setUint32(total - 4, 7, true);
  return p;
}
