/**
 * CompiledMeshObject payload → DecodedMesh (pure, browser-safe). Layout facts: ./format.ts and
 * docs/research/map3d.md §2 / characters.md §3 (reimplemented from our own measurements).
 */
import type { DecodedMesh, DecodedMeshLod, DecodedSubmesh } from '../contracts';
import {
  type AttribKind,
  attribOffsets,
  CLUSTER_TRIANGLES,
  type CompiledMeshHeader,
  findLayout,
  guessLayout,
  halfTable,
  ISLAND_BOUNDS_BYTES,
  ISLAND_RECORD_BYTES,
  PALETTE_RECORD_BYTES,
  parseMeshHeader,
  type VertexLayout,
} from './format';

export interface DecodeMeshOptions {
  /** Emit at most this many LODs (default: all). LOD0 is always emitted. */
  maxLods?: number;
  /** Keep the degenerate triangles that pad 64-triangle clusters (default false: stripped). */
  keepDegenerate?: boolean;
  /** Convert D3D v to GL v (v' = 1 − v). Default true (matches the DecodedMesh contract). */
  flipV?: boolean;
  /** Skip attribute streams (positions and indices are always decoded). */
  skip?: { normals?: boolean; tangents?: boolean; uvs?: boolean; colors?: boolean; skin?: boolean };
  /** Decode positions-only meshes with a guessed layout for unknown vertex formats (default true). */
  guessUnknown?: boolean;
}

export interface MeshIsland {
  lod: number;
  island: number;
  /** First vertex of the island's range (cumulative LOD0 counts; shared by all LODs). */
  vertexBase: number;
  vertexCount: number;
  /** Added to every u16 index of the island (rec[1]; non-zero only in meshes with > 65,535 vertices). */
  indexOffset: number;
  /** Triangle range in the source index buffer (already multiplied by the cluster size). */
  firstTri: number;
  triCount: number;
  slot: number;
  /** The 9 raw u32 of the island record. */
  raw: number[];
}

export interface DecodedMeshInfo {
  version: number;
  format: number;
  stride: number;
  layout: string;
  /** True when the vertex format is unknown and positions were decoded with a guessed layout. */
  guessed: boolean;
  lodCount: number;
  islandCount: number;
  /** Triangles per island-record unit (64 for clustered meshes, 1 for f2 = 0). */
  clusterSize: number;
  islands: MeshIsland[];
  /** Per LOD0 island: header bounds (f2 ≥ 1). */
  islandBounds?: { center: [number, number, number]; halfExtent: [number, number, number] }[];
  /**
   * Per LOD0 island: the binding bone indices its vertices use (skinned meshes). The vertex joints are
   * already binding indices; the palette is the island's bone set (sorted), not a remap table.
   */
  palettes?: number[][];
  /** 4 or 8 source influences per vertex (skinned meshes). */
  influences?: 4 | 8;
  /** Degenerate triangles removed (cluster padding). */
  degenerateTriangles: number;
  /** Triangles dropped because an index was ≥ vertexCount (expected 0). */
  outOfRangeTriangles: number;
  /** Indices outside their island's vertex range (informational). */
  islandRangeViolations: number;
  /** Triangles in the index buffer that no island references. */
  unreferencedTriangles: number;
  /** Vertices with u8 weight sum == 0 (skinned). */
  zeroWeightVertices: number;
  /** Weighted joints that are not in their island's palette (validation; expected 0). */
  paletteMisses: number;
  warnings: string[];
}

export interface DecodedMeshEx extends DecodedMesh {
  info: DecodedMeshInfo;
  /** 8-influence meshes: all 8 joints (binding bone indices) and normalised weights per vertex. */
  joints8?: Uint16Array;
  weights8?: Float32Array;
}

export class MeshDecodeError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'MeshDecodeError';
  }
}

const INV127 = 1 / 127;

/** Read u8×4 unit vectors (b − 127)/127, renormalised. Writes `comps` (3) floats per vertex. */
function readUnitVectors(
  p: Uint8Array,
  addr: (i: number) => number,
  nv: number,
  out: Float32Array,
  outStride: number,
): void {
  for (let i = 0; i < nv; i++) {
    const o = addr(i);
    let x = (p[o] - 127) * INV127;
    let y = (p[o + 1] - 127) * INV127;
    let z = (p[o + 2] - 127) * INV127;
    const l = Math.sqrt(x * x + y * y + z * z);
    if (l > 1e-6) {
      x /= l;
      y /= l;
      z /= l;
    } else {
      x = 0;
      y = 0;
      z = 1;
    }
    const d = i * outStride;
    out[d] = x;
    out[d + 1] = y;
    out[d + 2] = z;
  }
}

/** Decode a CompiledMeshObject payload. Throws MeshDecodeError on malformed input. */
export function decodeMeshPayload(
  payload: Uint8Array,
  uid: bigint,
  opts: DecodeMeshOptions = {},
): DecodedMeshEx {
  const h = parseMeshHeader(payload);
  if (typeof h === 'string') throw new MeshDecodeError(h);
  let layout: VertexLayout | undefined = findLayout(h.format, h.stride);
  if (!layout && opts.guessUnknown !== false) layout = guessLayout(h.format, h.stride);
  // message = "<format>/<stride>" (the sweep groups unknown layouts by it)
  if (!layout) throw new MeshDecodeError('unknown-layout', `${h.format}/${h.stride}`);
  if (h.ibOffset + h.ibBytes > payload.length) throw new MeshDecodeError('truncated');
  const warnings: string[] = [];
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const nv = h.vertexCount;

  // ── islands ──
  const { islands, clusterSize } = readIslands(dv, h, warnings);
  const lod0 = islands.filter((s) => s.lod === 0);
  const coveredVerts = lod0.reduce((s, x) => s + x.vertexCount, 0);
  if (coveredVerts !== nv) warnings.push(`islands cover ${coveredVerts}/${nv} vertices`);

  // ── attribute addressing ──
  const offs = attribOffsets(layout);
  const addrOf = (kind: AttribKind): ((i: number) => number) | undefined => {
    const a = offs.get(kind);
    if (!a) return undefined;
    const base = h.vbOffset + (h.interleaved ? a.offset : a.offset * nv);
    const step = h.interleaved ? h.stride : a.size;
    return (i) => base + i * step;
  };

  // ── positions ──
  const positions = new Float32Array(nv * 3);
  let handed: Int8Array | undefined;
  const pI16 = addrOf('posI16');
  const pF32 = addrOf('posF32');
  if (pI16) {
    handed = new Int8Array(nv);
    for (let i = 0; i < nv; i++) {
      const o = pI16(i);
      const s = dv.getInt16(o + 6, true);
      const k = s / 32768;
      positions[i * 3] = dv.getInt16(o, true) * k;
      positions[i * 3 + 1] = dv.getInt16(o + 2, true) * k;
      positions[i * 3 + 2] = dv.getInt16(o + 4, true) * k;
      handed[i] = s < 0 ? -1 : 1;
    }
  } else if (pF32) {
    for (let i = 0; i < nv; i++) {
      const o = pF32(i);
      positions[i * 3] = dv.getFloat32(o, true);
      positions[i * 3 + 1] = dv.getFloat32(o + 4, true);
      positions[i * 3 + 2] = dv.getFloat32(o + 8, true);
    }
  }
  const bounds = computeBounds(positions);
  if (!bounds.finite) warnings.push('non-finite positions');

  const skip = opts.skip ?? {};
  const out: DecodedMeshEx = {
    uid,
    vertexCount: nv,
    positions,
    indices: new Uint32Array(0),
    lods: [],
    bounds: { min: bounds.min, max: bounds.max },
    info: {
      version: h.version,
      format: h.format,
      stride: h.stride,
      layout: layout.name,
      guessed: !!layout.guessed,
      lodCount: h.lodCount,
      islandCount: h.islandCount,
      clusterSize,
      islands,
      degenerateTriangles: 0,
      outOfRangeTriangles: 0,
      islandRangeViolations: 0,
      unreferencedTriangles: 0,
      zeroWeightVertices: 0,
      paletteMisses: 0,
      warnings,
    },
  };

  // ── normals / tangents ──
  const nAddr = addrOf('normal');
  if (nAddr && !skip.normals) {
    out.normals = new Float32Array(nv * 3);
    readUnitVectors(payload, nAddr, nv, out.normals, 3);
  }
  const tAddr = addrOf('tangent');
  if (tAddr && !skip.tangents) {
    const t = new Float32Array(nv * 4);
    readUnitVectors(payload, tAddr, nv, t, 4);
    const bAddr = addrOf('binormal');
    let n = out.normals;
    if (bAddr && !n && nAddr) {
      // normals skipped by the caller: still needed for the handedness test
      n = new Float32Array(nv * 3);
      readUnitVectors(payload, nAddr, nv, n, 3);
    }
    if (bAddr && n) {
      // handedness = sign(dot(cross(n, t), b))
      for (let i = 0; i < nv; i++) {
        const o = bAddr(i);
        const bx = payload[o] - 127;
        const by = payload[o + 1] - 127;
        const bz = payload[o + 2] - 127;
        const nx = n[i * 3];
        const ny = n[i * 3 + 1];
        const nz = n[i * 3 + 2];
        const tx = t[i * 4];
        const ty = t[i * 4 + 1];
        const tz = t[i * 4 + 2];
        const cx = ny * tz - nz * ty;
        const cy = nz * tx - nx * tz;
        const cz = nx * ty - ny * tx;
        t[i * 4 + 3] = cx * bx + cy * by + cz * bz < 0 ? -1 : 1;
      }
    } else if (handed) {
      for (let i = 0; i < nv; i++) t[i * 4 + 3] = handed[i];
    } else for (let i = 0; i < nv; i++) t[i * 4 + 3] = 1;
    // The stored sign is relative to GL (flipped) v: cross(n, t)·w follows +v' on 99.5 % of triangles
    // (docs/units/10-mesh.md). Keeping the D3D v mirrors the bitangent.
    if (opts.flipV === false) for (let i = 0; i < nv; i++) t[i * 4 + 3] = -t[i * 4 + 3];
    out.tangents = t;
  }

  // ── UVs ──
  if (!skip.uvs) {
    const half = halfTable();
    const flip = opts.flipV !== false;
    for (const kind of ['uv0', 'uv1'] as const) {
      const a = addrOf(kind);
      if (!a) continue;
      const uv = new Float32Array(nv * 2);
      for (let i = 0; i < nv; i++) {
        const o = a(i);
        uv[i * 2] = half[dv.getUint16(o, true)];
        const v = half[dv.getUint16(o + 2, true)];
        uv[i * 2 + 1] = flip ? 1 - v : v;
      }
      if (kind === 'uv0') out.uv0 = uv;
      else out.uv1 = uv;
    }
  }

  // ── vertex colour ──
  const cAddr = addrOf('color');
  if (cAddr && !skip.colors) {
    const c = new Uint8Array(nv * 4);
    let allWhite = true;
    for (let i = 0; i < nv; i++) {
      const o = cAddr(i);
      c[i * 4] = payload[o];
      c[i * 4 + 1] = payload[o + 1];
      c[i * 4 + 2] = payload[o + 2];
      c[i * 4 + 3] = payload[o + 3];
      if (allWhite && (payload[o] & payload[o + 1] & payload[o + 2] & payload[o + 3]) !== 255)
        allWhite = false;
    }
    if (!allWhite) out.colors = c;
  }

  // ── island bounds / palettes ──
  if (h.boundsOffset >= 0) {
    out.info.islandBounds = [];
    for (let k = 0; k < h.islandCount; k++) {
      const o = h.boundsOffset + k * ISLAND_BOUNDS_BYTES;
      const f = (j: number) => dv.getFloat32(o + j * 4, true);
      out.info.islandBounds.push({ center: [f(0), f(1), f(2)], halfExtent: [f(3), f(4), f(5)] });
    }
  }
  if (offs.has('joints') && !skip.skin) decodeSkin(payload, h, out, addrOf, lod0);

  // ── indices ──
  buildIndices(dv, h, out, islands, opts);
  return out;
}

function readIslands(
  dv: DataView,
  h: CompiledMeshHeader,
  warnings: string[],
): { islands: MeshIsland[]; clusterSize: number } {
  const recs: number[][] = [];
  for (let r = 0; r < h.lodCount * h.islandCount; r++) {
    const rec: number[] = [];
    for (let c = 0; c < 9; c++) rec.push(dv.getUint32(h.tableOffset + r * ISLAND_RECORD_BYTES + c * 4, true));
    recs.push(rec);
  }
  const totalTris = h.ibBytes / 6;
  const units = recs.reduce((s, r) => s + r[4], 0);
  // f2 ≥ 1: rec[3]/rec[4] count 64-triangle clusters; f2 = 0: rec[3] = first index, rec[4] = triangles.
  const clustered = h.version !== 0;
  const clusterSize = clustered ? CLUSTER_TRIANGLES : 1;
  if (units * clusterSize !== totalTris)
    warnings.push(`island triangles ${units}×${clusterSize} ≠ ${totalTris}`);
  const bases: number[] = [];
  let base = 0;
  for (let k = 0; k < h.islandCount; k++) {
    bases.push(base);
    base += recs[k][2];
  }
  const islands: MeshIsland[] = recs.map((rec, r) => {
    const lod = Math.floor(r / h.islandCount);
    const island = r % h.islandCount;
    if (!clustered && rec[3] % 3)
      warnings.push(`island L${lod}/${island} first index ${rec[3]} not a triangle`);
    return {
      lod,
      island,
      vertexBase: bases[island],
      vertexCount: recs[island][2],
      indexOffset: rec[1],
      firstTri: clustered ? rec[3] * clusterSize : Math.floor(rec[3] / 3),
      triCount: rec[4] * clusterSize,
      slot: rec[5],
      raw: rec,
    };
  });
  return { islands, clusterSize };
}

function decodeSkin(
  p: Uint8Array,
  h: CompiledMeshHeader,
  out: DecodedMeshEx,
  addrOf: (k: AttribKind) => ((i: number) => number) | undefined,
  lod0: MeshIsland[],
): void {
  const nv = h.vertexCount;
  const j0 = addrOf('joints');
  const w0 = addrOf('weights');
  if (!j0 || !w0) return;
  const j1 = addrOf('joints1');
  const w1 = addrOf('weights1');
  const eight = !!(j1 && w1);
  const info = out.info;
  info.influences = eight ? 8 : 4;

  // palettes (one 268-byte record per LOD0 island)
  const palettes: number[][] = [];
  const nRec = Math.max(0, Math.floor((p.length - h.paletteOffset) / PALETTE_RECORD_BYTES));
  for (let k = 0; k < Math.min(h.islandCount, nRec); k++) {
    const o = h.paletteOffset + k * PALETTE_RECORD_BYTES;
    const n = p[o + 8];
    const bones: number[] = [];
    for (let b = 0; b < n && 9 + b < PALETTE_RECORD_BYTES; b++) bones.push(p[o + 9 + b]);
    palettes.push(bones);
  }
  if (palettes.length < h.islandCount) info.warnings.push(`palettes ${palettes.length}/${h.islandCount}`);
  info.palettes = palettes;

  // vertex → island bone set (validation only: the stored joints are already binding indices)
  const sets = palettes.map((bones) => {
    const s = new Uint8Array(256);
    for (const b of bones) s[b] = 1;
    return s;
  });
  const pal: (Uint8Array | undefined)[] = new Array(nv);
  for (const s of lod0) {
    const set = palettes[s.island]?.length ? sets[s.island] : undefined;
    for (let i = s.vertexBase; i < Math.min(nv, s.vertexBase + s.vertexCount); i++) pal[i] = set;
  }

  const K = eight ? 8 : 4;
  const allJ = new Uint16Array(nv * K);
  const allW = new Float32Array(nv * K);
  // 4 influences: the source arrays are the result
  const joints = eight ? new Uint16Array(nv * 4) : allJ;
  const weights = eight ? new Float32Array(nv * 4) : allW;
  const lj = new Array<number>(8);
  const lw = new Array<number>(8);
  const order = [0, 1, 2, 3, 4, 5, 6, 7];
  let misses = 0;
  let zero = 0;
  for (let i = 0; i < nv; i++) {
    const set = pal[i];
    const ja = j0(i);
    const wa = w0(i);
    for (let c = 0; c < 4; c++) {
      lj[c] = p[ja + c];
      lw[c] = p[wa + c];
    }
    if (eight && j1 && w1) {
      const jb = j1(i);
      const wb = w1(i);
      for (let c = 0; c < 4; c++) {
        lj[4 + c] = p[jb + c];
        lw[4 + c] = p[wb + c];
      }
    }
    let sum = 0;
    for (let c = 0; c < K; c++) sum += lw[c];
    if (sum === 0) {
      zero++;
      lw[0] = 255;
      sum = 255;
    }
    for (let c = 0; c < K; c++) {
      const j = lj[c];
      if (set && lw[c] > 0 && !set[j]) misses++;
      allJ[i * K + c] = j;
      allW[i * K + c] = lw[c] / sum;
    }
    if (!eight) continue;
    // top-4 influences, renormalised
    for (let c = 0; c < 8; c++) order[c] = c;
    order.sort((a, b) => allW[i * 8 + b] - allW[i * 8 + a]);
    let s4 = 0;
    for (let c = 0; c < 4; c++) s4 += allW[i * 8 + order[c]];
    for (let c = 0; c < 4; c++) {
      const src = i * 8 + order[c];
      joints[i * 4 + c] = allJ[src];
      weights[i * 4 + c] = s4 > 0 ? allW[src] / s4 : c === 0 ? 1 : 0;
    }
  }
  info.paletteMisses = misses;
  info.zeroWeightVertices = zero;
  out.joints = joints;
  out.weights = weights;
  if (eight) {
    out.joints8 = allJ;
    out.weights8 = allW;
  }
}

function buildIndices(
  dv: DataView,
  h: CompiledMeshHeader,
  out: DecodedMeshEx,
  islands: MeshIsland[],
  opts: DecodeMeshOptions,
): void {
  const nv = h.vertexCount;
  const totalTris = h.ibBytes / 6;
  const maxLods = Math.max(1, Math.min(h.lodCount, opts.maxLods ?? h.lodCount));
  const keep = !!opts.keepDegenerate;
  const info = out.info;
  const referenced = new Uint8Array(totalTris);
  // capacity = emitted island ranges (islands may overlap in malformed tables)
  let capacity = 0;
  for (const s of islands) {
    const end = Math.min(totalTris, s.firstTri + s.triCount);
    for (let t = s.firstTri; t < end; t++) referenced[t] = 1;
    if (s.lod < maxLods) capacity += Math.max(0, end - s.firstTri) * 3;
    if (s.firstTri + s.triCount > totalTris)
      info.warnings.push(`island L${s.lod}/${s.island} triangles beyond index buffer`);
  }
  const idx = new Uint32Array(capacity);
  let n = 0;
  const lods: DecodedMeshLod[] = [];
  for (let t = 0; t < totalTris; t++) if (!referenced[t]) info.unreferencedTriangles++;
  for (let l = 0; l < maxLods; l++) {
    const submeshes: DecodedSubmesh[] = [];
    for (const s of islands) {
      if (s.lod !== l) continue;
      const start = n;
      const lo = s.vertexBase;
      const hi = s.vertexBase + s.vertexCount;
      const off = s.indexOffset;
      const end = Math.min(totalTris, s.firstTri + s.triCount);
      for (let t = s.firstTri; t < end; t++) {
        const o = h.ibOffset + t * 6;
        const a = dv.getUint16(o, true) + off;
        const b = dv.getUint16(o + 2, true) + off;
        const c = dv.getUint16(o + 4, true) + off;
        if (a >= nv || b >= nv || c >= nv) {
          info.outOfRangeTriangles++;
          continue;
        }
        if (!keep && (a === b || b === c || a === c)) {
          info.degenerateTriangles++;
          continue;
        }
        if (a < lo || a >= hi || b < lo || b >= hi || c < lo || c >= hi) info.islandRangeViolations++;
        idx[n++] = a;
        idx[n++] = b;
        idx[n++] = c;
      }
      if (n > start) submeshes.push({ start, count: n - start, slot: s.slot });
    }
    lods.push({ submeshes });
  }
  out.indices = n === idx.length ? idx : idx.slice(0, n);
  out.lods = lods;
}

export function computeBounds(positions: Float32Array): {
  min: [number, number, number];
  max: [number, number, number];
  finite: boolean;
} {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let finite = true;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i];
    const y = positions[i + 1];
    const z = positions[i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      finite = false;
      continue;
    }
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  }
  if (min[0] > max[0]) return { min: [0, 0, 0], max: [0, 0, 0], finite };
  return { min, max, finite };
}
