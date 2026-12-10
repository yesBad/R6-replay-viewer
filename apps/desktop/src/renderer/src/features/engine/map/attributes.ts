/**
 * MapScene vertex / index decoding (pure: no GL context needed).
 *
 * - `gpuAttribute` keeps compact on-disk formats that WebGL2 consumes directly (f32, f16 via HALF_FLOAT,
 *   snorm8 / unorm8 normalised), viewing the fetched buffer without copying when aligned.
 * - `decodeFloats` expands any format to Float32 (used for static merging and BVH building).
 * - `analyzeMesh` validates index ranges per LOD/submesh so a bad submesh can never reach a draw call
 *   (out-of-range indices make WebGL drop the draw and log an error).
 */
import { type BufferView, fromHalf, type MapMesh, type VertexAttribute, type VertexFormat } from '@r6/shared';
import * as THREE from 'three';

export class MapFormatError extends Error {
  override name = 'MapFormatError';
}

export const FORMAT_INFO: Record<VertexFormat, { comps: number; bytes: number }> = {
  f32x3: { comps: 3, bytes: 12 },
  f32x2: { comps: 2, bytes: 8 },
  f16x2: { comps: 2, bytes: 4 },
  snorm8x4: { comps: 4, bytes: 4 },
  unorm8x4: { comps: 4, bytes: 4 },
  u8x4: { comps: 4, bytes: 4 },
  u16x4: { comps: 4, bytes: 8 },
};

/** Resolve a view, checking that `need` bytes fit in both the view and its buffer. */
export function viewBuffer(buffers: readonly ArrayBuffer[], v: BufferView, need: number, what: string) {
  const buf = buffers[v.buffer];
  if (!buf) throw new MapFormatError(`${what}: buffer #${v.buffer} missing`);
  if (!Number.isInteger(v.byteOffset) || v.byteOffset < 0 || v.byteOffset + need > buf.byteLength)
    throw new MapFormatError(
      `${what}: ${need} bytes at ${v.byteOffset} exceed buffer #${v.buffer} (${buf.byteLength} bytes)`,
    );
  if (need > v.byteLength) throw new MapFormatError(`${what}: view holds ${v.byteLength} < ${need} bytes`);
  return buf;
}

function aligned(off: number, n: number) {
  return off % n === 0;
}

export function f32At(buf: ArrayBuffer, off: number, len: number): Float32Array {
  return aligned(off, 4) ? new Float32Array(buf, off, len) : new Float32Array(buf.slice(off, off + len * 4));
}
export function u16At(buf: ArrayBuffer, off: number, len: number): Uint16Array {
  return aligned(off, 2) ? new Uint16Array(buf, off, len) : new Uint16Array(buf.slice(off, off + len * 2));
}
export function u32At(buf: ArrayBuffer, off: number, len: number): Uint32Array {
  return aligned(off, 4) ? new Uint32Array(buf, off, len) : new Uint32Array(buf.slice(off, off + len * 4));
}

/**
 * An attribute in its native format as plain data (no GL object: it can cross a worker boundary). `half` =
 * f16 components (THREE.Float16BufferAttribute).
 */
export interface AttributeData {
  array: Float32Array | Uint16Array | Int8Array | Uint8Array;
  itemSize: number;
  normalized: boolean;
  half?: boolean;
}

/** Views (no conversion where WebGL2 can read the format) of one attribute; see `gpuAttribute`. */
export function attributeData(
  buffers: readonly ArrayBuffer[],
  a: VertexAttribute,
  count: number,
  what: string,
): AttributeData {
  const info = FORMAT_INFO[a.format];
  if (!info) throw new MapFormatError(`${what}: unknown format ${String(a.format)}`);
  const buf = viewBuffer(buffers, a.view, count * info.bytes, what);
  const off = a.view.byteOffset;
  switch (a.format) {
    case 'f32x3':
      return { array: f32At(buf, off, count * 3), itemSize: 3, normalized: false };
    case 'f32x2':
      return { array: f32At(buf, off, count * 2), itemSize: 2, normalized: false };
    case 'f16x2':
      return { array: u16At(buf, off, count * 2), itemSize: 2, normalized: false, half: true };
    case 'snorm8x4':
      return { array: new Int8Array(buf, off, count * 4), itemSize: 4, normalized: true };
    case 'unorm8x4':
      return { array: new Uint8Array(buf, off, count * 4), itemSize: 4, normalized: true };
    case 'u8x4':
      return { array: new Uint8Array(buf, off, count * 4), itemSize: 4, normalized: false };
    case 'u16x4':
      return { array: u16At(buf, off, count * 4), itemSize: 4, normalized: false };
  }
}

/** THREE attribute over `AttributeData` (shares the array). */
export function toBufferAttribute(d: AttributeData): THREE.BufferAttribute {
  return d.half
    ? new THREE.Float16BufferAttribute(d.array as Uint16Array, d.itemSize)
    : new THREE.BufferAttribute(d.array, d.itemSize, d.normalized);
}

/** BufferAttribute in the attribute's native format (no conversion where WebGL2 can read it). */
export function gpuAttribute(
  buffers: readonly ArrayBuffer[],
  a: VertexAttribute,
  count: number,
  what: string,
): THREE.BufferAttribute {
  return toBufferAttribute(attributeData(buffers, a, count, what));
}

/** Expand an attribute to `comps` floats per vertex (missing components read as 0). */
export function decodeFloats(
  buffers: readonly ArrayBuffer[],
  a: VertexAttribute,
  count: number,
  comps: number,
  what: string,
): Float32Array {
  const info = FORMAT_INFO[a.format];
  if (!info) throw new MapFormatError(`${what}: unknown format ${String(a.format)}`);
  const buf = viewBuffer(buffers, a.view, count * info.bytes, what);
  const off = a.view.byteOffset;
  const n = info.comps;
  const k = Math.min(n, comps);
  const out = new Float32Array(count * comps);
  const copy = (src: ArrayLike<number>, f: (v: number) => number) => {
    for (let i = 0; i < count; i++) for (let c = 0; c < k; c++) out[i * comps + c] = f(src[i * n + c]);
  };
  switch (a.format) {
    case 'f32x3':
    case 'f32x2':
      copy(f32At(buf, off, count * n), (v) => v);
      break;
    case 'f16x2':
      copy(u16At(buf, off, count * n), fromHalf);
      break;
    case 'snorm8x4':
      copy(new Int8Array(buf, off, count * 4), (v) => Math.max(-1, v / 127));
      break;
    case 'unorm8x4':
      copy(new Uint8Array(buf, off, count * 4), (v) => v / 255);
      break;
    case 'u8x4':
      copy(new Uint8Array(buf, off, count * 4), (v) => v);
      break;
    case 'u16x4':
      copy(u16At(buf, off, count * 4), (v) => v);
      break;
  }
  return out;
}

export function readIndex(buffers: readonly ArrayBuffer[], m: MapMesh): Uint16Array | Uint32Array {
  const bytes = m.index.type === 'u16' ? 2 : 4;
  const n = Math.floor(m.index.view.byteLength / bytes);
  const buf = viewBuffer(buffers, m.index.view, n * bytes, `mesh ${m.id} index`);
  return m.index.type === 'u16'
    ? u16At(buf, m.index.view.byteOffset, n)
    : u32At(buf, m.index.view.byteOffset, n);
}

export interface SubmeshInfo {
  start: number;
  count: number;
  slot: number;
  /** Lowest / highest vertex referenced (for compact copies when merging). */
  minV: number;
  maxV: number;
}

export interface LodInfo {
  submeshes: SubmeshInfo[];
  maxDistance?: number;
  tris: number;
}

export interface MeshAnalysis {
  lods: LodInfo[];
  /** Submeshes dropped for bad ranges / indices. */
  dropped: number;
}

/** Validate LOD/submesh ranges against the index buffer and vertex count. */
export function analyzeMesh(m: MapMesh, index: Uint16Array | Uint32Array): MeshAnalysis {
  let dropped = 0;
  const srcLods = m.lods?.length ? m.lods : [{ submeshes: [{ start: 0, count: index.length, slot: 0 }] }];
  const lods: LodInfo[] = [];
  for (const lod of srcLods) {
    const subs: SubmeshInfo[] = [];
    let tris = 0;
    for (const s of lod.submeshes ?? []) {
      const start = Math.floor(s.start);
      const count = Math.floor(s.count / 3) * 3;
      if (!(start >= 0) || !(count > 0) || start + count > index.length) {
        dropped++;
        continue;
      }
      let minV = Number.POSITIVE_INFINITY;
      let maxV = -1;
      for (let i = start; i < start + count; i++) {
        const v = index[i];
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (maxV >= m.vertexCount) {
        dropped++;
        continue;
      }
      subs.push({ start, count, slot: s.slot ?? 0, minV, maxV });
      tris += count / 3;
    }
    lods.push({ submeshes: subs, maxDistance: lod.maxDistance, tris });
  }
  // Drop trailing empty LODs; an empty LOD0 means the mesh is unusable.
  while (lods.length > 1 && lods[lods.length - 1].submeshes.length === 0) lods.pop();
  return { lods, dropped };
}

/** Flat per-vertex normals accumulated from faces (for meshes without a normal stream). */
export function computeNormals(
  pos: Float32Array,
  index: ArrayLike<number>,
  count = index.length,
): Float32Array {
  const out = new Float32Array(pos.length);
  for (let i = 0; i + 2 < count; i += 3) {
    const a = index[i] * 3;
    const b = index[i + 1] * 3;
    const c = index[i + 2] * 3;
    const ux = pos[b] - pos[a];
    const uy = pos[b + 1] - pos[a + 1];
    const uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a];
    const vy = pos[c + 1] - pos[a + 1];
    const vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const o of [a, b, c]) {
      out[o] += nx;
      out[o + 1] += ny;
      out[o + 2] += nz;
    }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= l;
    out[i + 1] /= l;
    out[i + 2] /= l;
  }
  return out;
}
