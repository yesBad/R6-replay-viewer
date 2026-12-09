/**
 * Buffer packing for the MapScene: aligned multi-file buffer streams (`geometry.bin`, `instances.bin`,
 * spill files `geometry-<n>.bin`), DecodedMesh → PackedMesh (cleaned LODs, compact vertex formats,
 * content hash for dedupe) and PackedMesh → MapMesh emission (shared vertex views per content, one
 * index view per variant: mirrored winding / backdrop base LOD).
 */
import { createHash } from 'node:crypto';
import { type Box3, type BufferView, fromHalf, type MapMesh, type MapMeshLod, toHalf } from '@r6/shared';
import type { DecodedMesh } from '../contracts';
import { addPoint, boxRadius, emptyBox, finiteBox } from './math';

export function u8(a: ArrayBufferView): Uint8Array {
  return new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
}

// ─────────────── buffers ───────────────

export interface PackedBuffer {
  uri: string;
  chunks: Uint8Array[];
  length: number;
}

/**
 * Named append-only streams over manifest buffers. `geometry` is buffer 0 and `instances` buffer 1
 * (same as the mock); a stream that outgrows `maxBytes` continues in a new buffer `<stream>-<n>.bin`.
 * Chunks are referenced, not copied — never mutate an array after pushing it.
 */
export class BufferSet {
  readonly buffers: PackedBuffer[] = [];
  private current = new Map<string, number>();
  private spills = new Map<string, number>();

  constructor(
    private readonly maxBytes: number,
    streams: string[] = ['geometry', 'instances'],
  ) {
    for (const s of streams) this.open(s);
  }

  private open(stream: string): number {
    const n = this.spills.get(stream) ?? 0;
    this.spills.set(stream, n + 1);
    const index = this.buffers.length;
    this.buffers.push({ uri: n === 0 ? `${stream}.bin` : `${stream}-${n}.bin`, chunks: [], length: 0 });
    this.current.set(stream, index);
    return index;
  }

  push(stream: string, bytes: Uint8Array, align = 4): BufferView {
    let bi = this.current.get(stream) ?? this.open(stream);
    let b = this.buffers[bi];
    let pad = (align - (b.length % align)) % align;
    if (b.length > 0 && b.length + pad + bytes.length > this.maxBytes) {
      bi = this.open(stream);
      b = this.buffers[bi];
      pad = 0;
    }
    if (pad) {
      b.chunks.push(new Uint8Array(pad));
      b.length += pad;
    }
    const byteOffset = b.length;
    if (bytes.length) b.chunks.push(bytes);
    b.length += bytes.length;
    return { buffer: bi, byteOffset, byteLength: bytes.length };
  }
}

// ─────────────── packed meshes ───────────────

export interface PackedPart {
  slot: number;
  indices: Uint32Array;
}

export interface PackedLod {
  /** At most one part per slot (islands with the same slot are concatenated). */
  parts: PackedPart[];
  triangles: number;
  maxDistance?: number;
  /** Index of the decoded (game) LOD this one came from (LODs too close to the previous are pruned). */
  src?: number;
}

export interface PackedMesh {
  /** Content hash (dedupe key) or `merged:<n>`. */
  key: string;
  uid?: bigint;
  vertexCount: number;
  position: Float32Array;
  /** snorm8x4 (xyz, 0). */
  normal?: Int8Array;
  /** snorm8x4 (xyz, handedness ±127). */
  tangent?: Int8Array;
  uv0?: Float32Array;
  color?: Uint8Array;
  lods: PackedLod[];
  bounds: Box3;
  slotCount: number;
  /** Vertex views once emitted (shared by every variant of this content). */
  views?: MapMesh['attributes'];
  /** Merged chunks: the game's LOD switch distances per chunk LOD (see `MapPlacementGroup.lodDistances`). */
  gameLod?: number[];
}

export interface PackOptions {
  maxLods: number;
  lodScale: number;
  minLodDistance: number;
}

export interface PackStats {
  degenerate: number;
  outOfRange: number;
  prunedLods: number;
}

export function snorm8(v: number): number {
  return Math.max(-127, Math.min(127, Math.round(v * 127)));
}

function packNormals(src: Float32Array, n: number): Int8Array {
  const out = new Int8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const x = src[i * 3];
    const y = src[i * 3 + 1];
    const z = src[i * 3 + 2];
    const l = Math.hypot(x, y, z);
    if (l > 1e-8 && Number.isFinite(l)) {
      out[i * 4] = snorm8(x / l);
      out[i * 4 + 1] = snorm8(y / l);
      out[i * 4 + 2] = snorm8(z / l);
    } else out[i * 4 + 2] = 127;
  }
  return out;
}

/**
 * UV convention. DecodedMesh.uv0 is GL-flipped (v' = 1 - v, contract), but MapScene textures are raw
 * BCn / RGBA8 uploaded unflipped (a CompressedTexture can't be flipped on upload), so the MapScene
 * stores the source's D3D v (= glTF v): v = 1 - v'. Flipping v reverses dP/dv, so tangent w (the
 * bitangent sign) is negated with it.
 */
export const UNFLIP_V = true;

/** Tangents → snorm8x4; `negateW` mirrors the bitangent (see UNFLIP_V). */
function packTangents(src: Float32Array, n: number, negateW: boolean): Int8Array {
  const out = new Int8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const x = src[i * 4];
    const y = src[i * 4 + 1];
    const z = src[i * 4 + 2];
    const w = src[i * 4 + 3];
    const l = Math.hypot(x, y, z);
    if (l > 1e-8 && Number.isFinite(l)) {
      out[i * 4] = snorm8(x / l);
      out[i * 4 + 1] = snorm8(y / l);
      out[i * 4 + 2] = snorm8(z / l);
    } else out[i * 4] = 127;
    out[i * 4 + 3] = w < 0 !== negateW ? -127 : 127;
  }
  return out;
}

/** LOD k is shown up to max(minDist·(k+1), radius·scale·2^k) metres; the last LOD has no limit. */
export function assignLodDistances(lods: PackedLod[], bounds: Box3, o: PackOptions): void {
  const r = boxRadius(bounds);
  let prev = 0;
  for (let k = 0; k < lods.length; k++) {
    if (k === lods.length - 1) {
      lods[k].maxDistance = undefined;
      break;
    }
    let d = Math.max(o.minLodDistance * (k + 1), r * o.lodScale * 2 ** k);
    d = Math.max(d, prev + 1);
    d = Math.round(d * 10) / 10;
    lods[k].maxDistance = d;
    prev = d;
  }
}

/**
 * The game's LOD switch distances for the LODs of `pm` from `baseLod` (MapPlacementGroup.lodDistances):
 * entry k ends LOD k, in bounding radii, taken from the wrapper's LOD selector (`sel`, one distance per
 * authored LOD). A kept LOD ends where the last authored LOD before the next kept one ends (pruned LODs are
 * folded into the LOD before them). Undefined when the selector does not cover the mesh or has no distance.
 */
export function gameLodFactors(
  pm: PackedMesh,
  sel: readonly number[] | undefined,
  baseLod: number,
): number[] | undefined {
  const lods = pm.lods.slice(Math.min(baseLod, pm.lods.length - 1));
  if (lods.length < 2 || !sel?.length) return undefined;
  const out: number[] = [];
  for (let k = 0; k < lods.length - 1; k++) {
    const next = lods[k + 1].src;
    if (next === undefined || next < 1 || next > sel.length) return undefined;
    const d = sel[next - 1];
    if (!(d > 0)) return undefined;
    out.push(Math.max(d, out[k - 1] ?? 0));
  }
  return out;
}

/** Bounding radius of a mesh-local box under `m` (half diagonal × the largest axis scale). */
export function scaledRadius(b: Box3, m: ArrayLike<number>): number {
  const s = Math.max(
    Math.hypot(m[0], m[1], m[2]),
    Math.hypot(m[4], m[5], m[6]),
    Math.hypot(m[8], m[9], m[10]),
  );
  return (Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2) * s;
}

/** Filter one index range into triangles: drops degenerates and out-of-range indices. */
function cleanTriangles(
  idx: Uint32Array,
  start: number,
  count: number,
  vertexCount: number,
  out: number[],
  stats: PackStats,
): void {
  const s = Math.max(0, Math.floor(start));
  const end = Math.min(idx.length, s + Math.max(0, Math.floor(count)));
  for (let i = s; i + 3 <= end; i += 3) {
    const a = idx[i];
    const b = idx[i + 1];
    const c = idx[i + 2];
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount) {
      stats.outOfRange++;
      continue;
    }
    if (a === b || b === c || a === c) {
      stats.degenerate++;
      continue;
    }
    out.push(a, b, c);
  }
}

/**
 * DecodedMesh (unit 10) → PackedMesh: validates vertex arrays, merges same-slot islands per LOD,
 * strips degenerate / out-of-range triangles, prunes LODs that are empty or barely simpler (≥ 90 % of
 * the previous kept LOD), caps the LOD count, assigns LOD distances and hashes the content.
 * Returns undefined when nothing drawable is left.
 */
export function packDecodedMesh(m: DecodedMesh, o: PackOptions, stats: PackStats): PackedMesh | undefined {
  const vc = m.vertexCount;
  if (!Number.isInteger(vc) || vc <= 0 || !m.positions || m.positions.length < vc * 3) return undefined;
  const position = new Float32Array(vc * 3);
  const bounds = emptyBox();
  for (let i = 0; i < vc * 3; i += 3) {
    const x = m.positions[i];
    const y = m.positions[i + 1];
    const z = m.positions[i + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
    position[i] = x;
    position[i + 1] = y;
    position[i + 2] = z;
    addPoint(bounds, x, y, z);
  }
  const srcLods = m.lods?.length ? m.lods : [{ submeshes: [{ start: 0, count: m.indices.length, slot: 0 }] }];
  const lods: PackedLod[] = [];
  let slotCount = 0;
  for (const [src, lod] of srcLods.entries()) {
    const bySlot = new Map<number, number[]>();
    for (const sm of lod.submeshes) {
      const slot = Math.max(0, Math.floor(sm.slot ?? 0));
      let arr = bySlot.get(slot);
      if (!arr) {
        arr = [];
        bySlot.set(slot, arr);
      }
      cleanTriangles(m.indices, sm.start, sm.count, vc, arr, stats);
    }
    const parts: PackedPart[] = [];
    let triangles = 0;
    for (const [slot, arr] of [...bySlot.entries()].sort((a, b) => a[0] - b[0])) {
      if (!arr.length) continue;
      parts.push({ slot, indices: Uint32Array.from(arr) });
      triangles += arr.length / 3;
    }
    const prev = lods[lods.length - 1];
    if (!triangles || (prev && triangles >= prev.triangles * 0.9)) {
      if (lods.length) stats.prunedLods++;
      continue;
    }
    lods.push({ parts, triangles, src });
  }
  if (!lods.length) return undefined;
  if (lods.length > o.maxLods) {
    stats.prunedLods += lods.length - o.maxLods;
    lods.length = o.maxLods;
  }
  for (const l of lods) for (const p of l.parts) slotCount = Math.max(slotCount, p.slot + 1);
  const pm: PackedMesh = {
    key: '',
    uid: m.uid,
    vertexCount: vc,
    position,
    normal: m.normals && m.normals.length >= vc * 3 ? packNormals(m.normals, vc) : undefined,
    tangent: m.tangents && m.tangents.length >= vc * 4 ? packTangents(m.tangents, vc, UNFLIP_V) : undefined,
    uv0: m.uv0 && m.uv0.length >= vc * 2 ? sanitizeUv(m.uv0.subarray(0, vc * 2), UNFLIP_V) : undefined,
    color: m.colors && m.colors.length >= vc * 4 ? m.colors.slice(0, vc * 4) : undefined,
    lods,
    bounds: finiteBox(bounds),
    slotCount,
  };
  assignLodDistances(pm.lods, pm.bounds, o);
  pm.key = contentKey(pm);
  return pm;
}

/** Non-finite → 0; `unflipV`: v = 1 - v' (see UNFLIP_V). */
function sanitizeUv(uv: Float32Array, unflipV: boolean): Float32Array {
  const out = new Float32Array(uv.length);
  for (let i = 0; i < uv.length; i++) {
    const x = Number.isFinite(uv[i]) ? uv[i] : 0;
    out[i] = unflipV && i & 1 ? 1 - x : x;
  }
  return out;
}

export function contentKey(pm: PackedMesh): string {
  const h = createHash('sha1');
  const head = new Uint32Array([pm.vertexCount, pm.lods.length, pm.normal ? 1 : 0, pm.tangent ? 1 : 0]);
  h.update(u8(head));
  h.update(u8(pm.position));
  if (pm.normal) h.update(u8(pm.normal));
  if (pm.tangent) h.update(u8(pm.tangent));
  h.update(pm.uv0 ? u8(pm.uv0) : Uint8Array.of(0));
  h.update(pm.color ? pm.color : Uint8Array.of(0));
  for (const l of pm.lods) {
    h.update(u8(new Uint32Array([l.parts.length])));
    for (const p of l.parts) {
      h.update(u8(new Uint32Array([p.slot, p.indices.length])));
      h.update(u8(p.indices));
    }
  }
  return h.digest('hex');
}

/** True when every value survives a float → half → float round trip (lossless f16x2). */
export function halfExact(values: Float32Array): boolean {
  for (let i = 0; i < values.length; i++) if (fromHalf(toHalf(values[i])) !== values[i]) return false;
  return true;
}

export function toHalfArray(values: Float32Array): Uint16Array {
  const out = new Uint16Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = toHalf(values[i]);
  return out;
}

/** Write the vertex streams of a packed mesh once; variants reuse the views. */
export function emitVertexViews(bs: BufferSet, pm: PackedMesh): MapMesh['attributes'] {
  if (pm.views) return pm.views;
  const attrs: MapMesh['attributes'] = {
    position: { view: bs.push('geometry', u8(pm.position), 4), format: 'f32x3' },
  };
  if (pm.normal) attrs.normal = { view: bs.push('geometry', u8(pm.normal), 4), format: 'snorm8x4' };
  if (pm.tangent) attrs.tangent = { view: bs.push('geometry', u8(pm.tangent), 4), format: 'snorm8x4' };
  if (pm.uv0) {
    attrs.uv0 = halfExact(pm.uv0)
      ? { view: bs.push('geometry', u8(toHalfArray(pm.uv0)), 4), format: 'f16x2' }
      : { view: bs.push('geometry', u8(pm.uv0), 4), format: 'f32x2' };
  }
  if (pm.color) attrs.color = { view: bs.push('geometry', pm.color, 4), format: 'unorm8x4' };
  pm.views = attrs;
  return attrs;
}

/**
 * Fraction of welded edges used by exactly one triangle (MapMesh.openEdges). Vertices split for
 * normals / UVs are welded by position (0.1 mm grid), so seams do not count as open; degenerate
 * triangles are skipped. 0 for no triangles.
 */
export function openEdgeFraction(position: Float32Array, indices: ArrayLike<number>[]): number {
  const weld = new Map<string, number>();
  const ids = new Int32Array(position.length / 3).fill(-1);
  const wid = (v: number): number => {
    let w = ids[v];
    if (w >= 0) return w;
    const k = `${Math.round(position[v * 3] * 1e4)},${Math.round(position[v * 3 + 1] * 1e4)},${Math.round(position[v * 3 + 2] * 1e4)}`;
    w = weld.get(k) ?? weld.size;
    weld.set(k, w);
    ids[v] = w;
    return w;
  };
  const edges = new Map<number, number>();
  const n = ids.length + 1; // welded ids < n: x·n + y is exact while n² < 2^53
  const edge = (x: number, y: number) => {
    const k = x < y ? x * n + y : y * n + x;
    edges.set(k, (edges.get(k) ?? 0) + 1);
  };
  for (const idx of indices)
    for (let i = 0; i + 2 < idx.length; i += 3) {
      const a = wid(idx[i]);
      const b = wid(idx[i + 1]);
      const c = wid(idx[i + 2]);
      if (a === b || b === c || a === c) continue;
      edge(a, b);
      edge(b, c);
      edge(c, a);
    }
  if (!edges.size) return 0;
  let open = 0;
  for (const n of edges.values()) if (n === 1) open++;
  return open / edges.size;
}

export function lodTriangles(mesh: MapMesh, lod = 0): number {
  return (mesh.lods[lod]?.submeshes ?? []).reduce((s, sm) => s + sm.count / 3, 0);
}

/**
 * Emit a MapMesh for `pm` starting at LOD `baseLod`; `flip` reverses the winding (for instances whose
 * matrix mirrors, so front faces stay front faces under three.js FrontSide culling).
 */
export function emitMeshVariant(
  bs: BufferSet,
  pm: PackedMesh,
  id: number,
  baseLod: number,
  flip: boolean,
): MapMesh {
  const attributes = emitVertexViews(bs, pm);
  const lods = pm.lods.slice(Math.min(baseLod, pm.lods.length - 1));
  const total = lods.reduce((s, l) => s + l.parts.reduce((t, p) => t + p.indices.length, 0), 0);
  const wide = pm.vertexCount > 65536;
  const idx = wide ? new Uint32Array(total) : new Uint16Array(total);
  const outLods: MapMeshLod[] = [];
  let at = 0;
  for (const l of lods) {
    const submeshes = [];
    for (const p of l.parts) {
      const start = at;
      const src = p.indices;
      if (flip) {
        for (let i = 0; i < src.length; i += 3) {
          idx[at++] = src[i];
          idx[at++] = src[i + 2];
          idx[at++] = src[i + 1];
        }
      } else {
        idx.set(src, at);
        at += src.length;
      }
      submeshes.push({ start, count: src.length, slot: p.slot });
    }
    const out: MapMeshLod = { submeshes };
    if (l.maxDistance !== undefined) out.maxDistance = l.maxDistance;
    outLods.push(out);
  }
  delete outLods[outLods.length - 1].maxDistance;
  const mesh: MapMesh = {
    id,
    vertexCount: pm.vertexCount,
    attributes,
    index: { view: bs.push('geometry', u8(idx), 4), type: wide ? 'u32' : 'u16' },
    lods: outLods,
    bounds: { min: [...pm.bounds.min], max: [...pm.bounds.max] },
  };
  if (pm.uid !== undefined) mesh.uid = pm.uid.toString();
  mesh.openEdges =
    Math.round(
      openEdgeFraction(
        pm.position,
        lods[0].parts.map((p) => p.indices),
      ) * 1000,
    ) / 1000;
  return mesh;
}
