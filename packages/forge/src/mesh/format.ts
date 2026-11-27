/**
 * CompiledMeshObject (0xABEB2DFB) → CompiledMesh (0xFC9E1595) header + vertex layouts. Browser-safe, pure.
 *
 * Payload layout (offsets relative to the sub-file payload; `m` = offset of the CompiledMesh magic, 12):
 *   m+0   u32 0xFC9E1595
 *   m+4   20 × u32 header f0..f19
 *           f0  bytes after f2 (payload.length − 28)    f1  20 (header size in u32)
 *           f2  version: 0 = interleaved vertices + raw triangle counts,
 *                        1 = planar streams + 64-triangle clusters (f8: 44 B, f9: 256 B per cluster),
 *                        2 = (1) + per-LOD vertex data (f6 = 2·nLods B/vertex, f7 skinned-only blob)
 *           f3  vertex stride          f4  vertex bytes      f5  index bytes (u16)
 *           f6..f9 four more section sizes (in this order after the index buffer)
 *           f12 vertex format id       f13 LOD count         f14 2 or −1        f15 islands per LOD
 *           f17/f18 f32 (radius-like)  f19 offset of the island palette table, relative to the vertex buffer
 *   m+84  vertex buffer (f4 bytes), index buffer (f5), sections f6..f9
 *         island table: f13·f15 × 9 u32 [3, 0, vertexCount, firstTri/g, triCount/g, materialSlot, ?, 0, 0]
 *           (g = 64 for f2 ≥ 1, 1 for f2 = 0); LOD-major; vertex ranges are the cumulative LOD0 counts and
 *           are shared by every LOD; indices are absolute.
 *         f2 ≥ 1: f15 × 32 B island bounds (f32 centre xyz, half-extent xyz, 2 × f32 ?)
 *         m+84+f19: f15 × 268 B island palettes
 *           [u8 flag, u8 0, u8 boneCount, u8 slot, u16 ?, u16 vertexCount, u8 boneCount, u8 bones[256], pad]
 *         trailing 8 bytes (u32 20, u32 7)
 *
 * Vertex formats found in the install (see docs/units/10-mesh.md for counts):
 *   2  stride 24  int16 xyz·s/32768 (s = int16 w; sign(s) = tangent handedness), normal, tangent, colour, uv0
 *   1  stride 36  f32 xyz, normal, tangent, binormal, uv0, joints×4, weights×4
 *   10 stride 40  f32 xyz, normal, tangent, binormal, uv0, uv1, joints×4, weights×4
 *   8  stride 44  f32 xyz, normal, tangent, binormal, uv0, joints×8, weights×8
 *   9  stride 92  f32 xyz + 80 B unknown (3 meshes, interleaved)
 * Normals/tangents/binormals are u8×4, (b − 127)/127; UVs are half2 (D3D v); weights u8 summing to ≈255.
 */

export const MESH_OBJECT_KIND = 0xabeb2dfb;
export const COMPILED_MESH_KIND = 0xfc9e1595;
export const MESH_HEADER_FIELDS = 20;
export const ISLAND_RECORD_BYTES = 36;
export const ISLAND_BOUNDS_BYTES = 32;
export const PALETTE_RECORD_BYTES = 268;
export const CLUSTER_TRIANGLES = 64;

export type AttribKind =
  | 'posI16'
  | 'posF32'
  | 'normal'
  | 'tangent'
  | 'binormal'
  | 'color'
  | 'uv0'
  | 'uv1'
  | 'joints'
  | 'joints1'
  | 'weights'
  | 'weights1'
  | 'unknown';

export interface VertexAttrib {
  kind: AttribKind;
  /** Bytes per vertex. */
  size: number;
}

export interface VertexLayout {
  /** Header f12. */
  format: number;
  stride: number;
  name: string;
  attribs: VertexAttrib[];
  /** True when the layout was guessed for an unknown format (positions only). */
  guessed?: boolean;
}

const A = (kind: AttribKind, size = 4): VertexAttrib => ({ kind, size });

export const VERTEX_LAYOUTS: readonly VertexLayout[] = [
  {
    format: 2,
    stride: 24,
    name: 'static-i16',
    attribs: [A('posI16', 8), A('normal'), A('tangent'), A('color'), A('uv0')],
  },
  {
    format: 1,
    stride: 36,
    name: 'skin4',
    attribs: [A('posF32', 12), A('normal'), A('tangent'), A('binormal'), A('uv0'), A('joints'), A('weights')],
  },
  {
    format: 10,
    stride: 40,
    name: 'skin4-uv1',
    attribs: [
      A('posF32', 12),
      A('normal'),
      A('tangent'),
      A('binormal'),
      A('uv0'),
      A('uv1'),
      A('joints'),
      A('weights'),
    ],
  },
  {
    format: 8,
    stride: 44,
    name: 'skin8',
    attribs: [
      A('posF32', 12),
      A('normal'),
      A('tangent'),
      A('binormal'),
      A('uv0'),
      A('joints'),
      A('joints1'),
      A('weights'),
      A('weights1'),
    ],
  },
  { format: 9, stride: 92, name: 'f32-92', attribs: [A('posF32', 12), A('unknown', 80)] },
];

/** Known layout for (format, stride), or undefined. */
export function findLayout(format: number, stride: number): VertexLayout | undefined {
  return VERTEX_LAYOUTS.find((l) => l.format === format && l.stride === stride);
}

/** Positions-only fallback for unknown formats (int16 for the 24/28 B families, else f32). */
export function guessLayout(format: number, stride: number): VertexLayout | undefined {
  if (stride < 8 || stride > 256 || stride % 4) return undefined;
  const i16 = stride === 24 || stride === 28;
  const pos = i16 ? A('posI16', 8) : A('posF32', 12);
  if (stride < pos.size) return undefined;
  const rest = stride - pos.size;
  return {
    format,
    stride,
    name: `guess-${i16 ? 'i16' : 'f32'}-${stride}`,
    attribs: rest ? [pos, A('unknown', rest)] : [pos],
    guessed: true,
  };
}

/** Byte offset of each attribute inside a vertex (interleaved) / multiplier of nv (planar). */
export function attribOffsets(layout: VertexLayout): Map<AttribKind, { offset: number; size: number }> {
  const out = new Map<AttribKind, { offset: number; size: number }>();
  let o = 0;
  for (const a of layout.attribs) {
    if (!out.has(a.kind)) out.set(a.kind, { offset: o, size: a.size });
    o += a.size;
  }
  return out;
}

export interface CompiledMeshHeader {
  /** Payload offset of the CompiledMesh magic (normally 12). */
  at: number;
  /** f0..f19 raw. */
  fields: number[];
  version: number;
  stride: number;
  format: number;
  vertexCount: number;
  vbOffset: number;
  vbBytes: number;
  ibOffset: number;
  ibBytes: number;
  /** f6..f9. */
  sections: number[];
  lodCount: number;
  islandCount: number;
  /** Offset of the island table (payload). */
  tableOffset: number;
  /** Offset of the island bounds (payload) or −1 when absent (f2 = 0). */
  boundsOffset: number;
  /** Offset of the 268-byte palette records (payload). */
  paletteOffset: number;
  interleaved: boolean;
}

export type HeaderError =
  | 'too-small'
  | 'no-magic'
  | 'bad-stride'
  | 'bad-vertex-bytes'
  | 'bad-index-bytes'
  | 'bad-counts'
  | 'truncated';

/** Parse the CompiledMesh header; returns an error code instead of throwing. */
export function parseMeshHeader(payload: Uint8Array): CompiledMeshHeader | HeaderError {
  if (payload.length < 12 + 4 + MESH_HEADER_FIELDS * 4) return 'too-small';
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  let at = -1;
  for (let o = 0; o + 4 <= Math.min(payload.length, 64); o += 4)
    if (dv.getUint32(o, true) === COMPILED_MESH_KIND) {
      at = o;
      break;
    }
  if (at < 0) return 'no-magic';
  if (at + 4 + MESH_HEADER_FIELDS * 4 > payload.length) return 'too-small';
  const fields: number[] = [];
  for (let k = 0; k < MESH_HEADER_FIELDS; k++) fields.push(dv.getUint32(at + 4 + k * 4, true));
  const version = fields[2];
  const stride = fields[3];
  const vbBytes = fields[4];
  const ibBytes = fields[5];
  if (!stride || stride > 1024) return 'bad-stride';
  if (vbBytes % stride) return 'bad-vertex-bytes';
  if (ibBytes % 6) return 'bad-index-bytes';
  const lodCount = fields[13];
  const islandCount = fields[15];
  if (!lodCount || !islandCount || lodCount > 64 || islandCount > 4096) return 'bad-counts';
  const vbOffset = at + 4 + MESH_HEADER_FIELDS * 4;
  const sections = fields.slice(6, 10);
  const tableOffset = vbOffset + vbBytes + ibBytes + sections.reduce((s, x) => s + x, 0);
  if (tableOffset + lodCount * islandCount * ISLAND_RECORD_BYTES > payload.length) return 'truncated';
  const afterTable = tableOffset + lodCount * islandCount * ISLAND_RECORD_BYTES;
  const paletteOffset = vbOffset + fields[19];
  const boundsOffset =
    version >= 1 && afterTable + islandCount * ISLAND_BOUNDS_BYTES <= payload.length ? afterTable : -1;
  return {
    at,
    fields,
    version,
    stride,
    format: fields[12],
    vertexCount: vbBytes / stride,
    vbOffset,
    vbBytes,
    ibOffset: vbOffset + vbBytes,
    ibBytes,
    sections,
    lodCount,
    islandCount,
    tableOffset,
    boundsOffset,
    paletteOffset,
    interleaved: version === 0,
  };
}

// ─────────────── half floats ───────────────

let HALF: Float32Array | undefined;

/** IEEE 754 binary16 → number (table-driven). */
export function halfToFloat(h: number): number {
  HALF ??= buildHalfTable();
  return HALF[h & 0xffff];
}

function buildHalfTable(): Float32Array {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const m = h & 0x3ff;
    if (e === 0) t[h] = s * m * 2 ** -24;
    else if (e === 31) t[h] = m ? Number.NaN : s * Number.POSITIVE_INFINITY;
    else t[h] = s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return t;
}

export function halfTable(): Float32Array {
  HALF ??= buildHalfTable();
  return HALF;
}

/** number → binary16 (round-to-nearest; for tests/synthetic buffers). */
export function floatToHalf(v: number): number {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = v;
  const x = u[0];
  const sign = (x >>> 16) & 0x8000;
  const e = ((x >>> 23) & 0xff) - 127 + 15;
  let m = x & 0x7fffff;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    m = (m | 0x800000) >> (1 - e);
    return sign | ((m + 0x1000) >> 13);
  }
  // round half up; a mantissa carry correctly bumps the exponent
  return (sign | (e << 10) | (m >> 13)) + ((m >> 12) & 1);
}
