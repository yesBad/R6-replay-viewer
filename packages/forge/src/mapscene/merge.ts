/**
 * Static batching: bakes (instance, material slot) parts into world-space chunks, one material per
 * chunk, ≤ `maxVertices` vertices each. Normals use the inverse-transpose, tangents keep handedness,
 * mirrored matrices get their winding reversed, parts without normals get area-weighted ones when any
 * part of the chunk has normals. Each chunk keeps LODs: chunk LOD k = every part's LOD min(k, last).
 */
import type { Box3 } from '@r6/shared';
import { addPoint, emptyBox, finiteBox, type Mat4, normalMatrix } from './math';
import { gameLodFactors, type PackedLod, type PackedMesh, scaledRadius, snorm8 } from './pack';

export interface MergePart {
  mesh: PackedMesh;
  matrix: Mat4;
  det: number;
  slot: number;
  baseLod: number;
  /** The wrapper's LOD selector distances (PlacementInstance.lodDistances). */
  lodDistances?: readonly number[];
}

interface SlotGeometry {
  /** Source vertex index per local vertex. */
  verts: Uint32Array;
  /** Local indices per LOD (from baseLod). */
  lods: Uint32Array[];
  /** LOD distances (from baseLod). */
  maxDistance: (number | undefined)[];
  /** Computed local normals (xyz) when the mesh has none. */
  computedNormals?: Float32Array;
}

const slotCache = new WeakMap<PackedMesh, Map<string, SlotGeometry>>();

function slotGeometry(mesh: PackedMesh, slot: number, baseLod: number): SlotGeometry {
  let per = slotCache.get(mesh);
  if (!per) {
    per = new Map();
    slotCache.set(mesh, per);
  }
  const key = `${slot}|${baseLod}`;
  const hit = per.get(key);
  if (hit) return hit;
  const remap = new Int32Array(mesh.vertexCount).fill(-1);
  const verts: number[] = [];
  const lods: Uint32Array[] = [];
  const maxDistance: (number | undefined)[] = [];
  for (const lod of mesh.lods.slice(Math.min(baseLod, mesh.lods.length - 1))) {
    const src = lod.parts.find((p) => p.slot === slot)?.indices ?? new Uint32Array(0);
    const local = new Uint32Array(src.length);
    for (let i = 0; i < src.length; i++) {
      const v = src[i];
      let l = remap[v];
      if (l < 0) {
        l = verts.length;
        remap[v] = l;
        verts.push(v);
      }
      local[i] = l;
    }
    lods.push(local);
    maxDistance.push(lod.maxDistance);
  }
  const g: SlotGeometry = { verts: Uint32Array.from(verts), lods, maxDistance };
  if (!mesh.normal) g.computedNormals = computeNormals(mesh.position, g.verts, lods[0] ?? new Uint32Array(0));
  per.set(key, g);
  return g;
}

/** Area-weighted vertex normals (local space) for the local vertex list. */
function computeNormals(pos: Float32Array, verts: Uint32Array, tris: Uint32Array): Float32Array {
  const n = new Float32Array(verts.length * 3);
  for (let i = 0; i + 2 < tris.length; i += 3) {
    const a = verts[tris[i]] * 3;
    const b = verts[tris[i + 1]] * 3;
    const c = verts[tris[i + 2]] * 3;
    const ux = pos[b] - pos[a];
    const uy = pos[b + 1] - pos[a + 1];
    const uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a];
    const vy = pos[c + 1] - pos[a + 1];
    const vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const l of [tris[i], tris[i + 1], tris[i + 2]]) {
      n[l * 3] += nx;
      n[l * 3 + 1] += ny;
      n[l * 3 + 2] += nz;
    }
  }
  for (let i = 0; i < verts.length; i++) {
    const l = Math.hypot(n[i * 3], n[i * 3 + 1], n[i * 3 + 2]);
    if (l > 1e-12) {
      n[i * 3] /= l;
      n[i * 3 + 1] /= l;
      n[i * 3 + 2] /= l;
    } else n[i * 3 + 2] = 1;
  }
  return n;
}

class Grow<T extends Float32Array | Int8Array | Uint8Array> {
  data: T;
  length = 0;
  constructor(private readonly make: (n: number) => T) {
    this.data = make(1024);
  }
  reserve(n: number): void {
    if (this.length + n <= this.data.length) return;
    let cap = this.data.length;
    while (cap < this.length + n) cap *= 2;
    const nd = this.make(cap);
    nd.set(this.data.subarray(0, this.length) as never);
    this.data = nd;
  }
  result(): T {
    return this.data.slice(0, this.length) as T;
  }
}

interface ChunkPart {
  base: number;
  lods: Uint32Array[];
  maxDistance: (number | undefined)[];
  flip: boolean;
  /** The game's switch distance per part LOD in metres from the part's centre `c` (absent: no selector). */
  game?: number[];
  c: [number, number, number];
}

class ChunkBuilder {
  vertexCount = 0;
  readonly pos = new Grow((n) => new Float32Array(n));
  readonly nrm = new Grow((n) => new Int8Array(n));
  readonly tan = new Grow((n) => new Int8Array(n));
  readonly uv = new Grow((n) => new Float32Array(n));
  readonly col = new Grow((n) => new Uint8Array(n));
  readonly parts: ChunkPart[] = [];
  readonly bounds: Box3 = emptyBox();

  constructor(
    readonly hasNormal: boolean,
    readonly hasTangent: boolean,
    readonly hasUv: boolean,
    readonly hasColor: boolean,
  ) {}

  add(p: MergePart, g: SlotGeometry): void {
    const { mesh } = p;
    const m = p.matrix;
    const nm = normalMatrix(m);
    const n = g.verts.length;
    const base = this.vertexCount;
    this.pos.reserve(n * 3);
    if (this.hasNormal) this.nrm.reserve(n * 4);
    if (this.hasTangent) this.tan.reserve(n * 4);
    if (this.hasUv) this.uv.reserve(n * 2);
    if (this.hasColor) this.col.reserve(n * 4);
    const hand = p.det < 0 ? -1 : 1;
    for (let i = 0; i < n; i++) {
      const v = g.verts[i];
      const x = mesh.position[v * 3];
      const y = mesh.position[v * 3 + 1];
      const z = mesh.position[v * 3 + 2];
      const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
      const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
      const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
      const pd = this.pos.data;
      pd[this.pos.length++] = wx;
      pd[this.pos.length++] = wy;
      pd[this.pos.length++] = wz;
      addPoint(this.bounds, wx, wy, wz);
      if (this.hasNormal) {
        let nx: number;
        let ny: number;
        let nz: number;
        if (mesh.normal) {
          nx = mesh.normal[v * 4] / 127;
          ny = mesh.normal[v * 4 + 1] / 127;
          nz = mesh.normal[v * 4 + 2] / 127;
        } else {
          const cn = g.computedNormals as Float32Array;
          nx = cn[i * 3];
          ny = cn[i * 3 + 1];
          nz = cn[i * 3 + 2];
        }
        const tx = nm[0] * nx + nm[1] * ny + nm[2] * nz;
        const ty = nm[3] * nx + nm[4] * ny + nm[5] * nz;
        const tz = nm[6] * nx + nm[7] * ny + nm[8] * nz;
        const l = Math.hypot(tx, ty, tz) || 1;
        const nd = this.nrm.data;
        nd[this.nrm.length++] = snorm8(tx / l);
        nd[this.nrm.length++] = snorm8(ty / l);
        nd[this.nrm.length++] = snorm8(tz / l);
        nd[this.nrm.length++] = 0;
      }
      if (this.hasTangent) {
        const td = this.tan.data;
        if (mesh.tangent) {
          const tx0 = mesh.tangent[v * 4] / 127;
          const ty0 = mesh.tangent[v * 4 + 1] / 127;
          const tz0 = mesh.tangent[v * 4 + 2] / 127;
          const tx = m[0] * tx0 + m[4] * ty0 + m[8] * tz0;
          const ty = m[1] * tx0 + m[5] * ty0 + m[9] * tz0;
          const tz = m[2] * tx0 + m[6] * ty0 + m[10] * tz0;
          const l = Math.hypot(tx, ty, tz) || 1;
          td[this.tan.length++] = snorm8(tx / l);
          td[this.tan.length++] = snorm8(ty / l);
          td[this.tan.length++] = snorm8(tz / l);
          td[this.tan.length++] = mesh.tangent[v * 4 + 3] * hand < 0 ? -127 : 127;
        } else {
          td[this.tan.length++] = 127;
          td[this.tan.length++] = 0;
          td[this.tan.length++] = 0;
          td[this.tan.length++] = 127;
        }
      }
      if (this.hasUv) {
        const ud = this.uv.data;
        ud[this.uv.length++] = mesh.uv0 ? mesh.uv0[v * 2] : 0;
        ud[this.uv.length++] = mesh.uv0 ? mesh.uv0[v * 2 + 1] : 0;
      }
      if (this.hasColor) {
        const cd = this.col.data;
        for (let c = 0; c < 4; c++) cd[this.col.length++] = mesh.color ? mesh.color[v * 4 + c] : 255;
      }
    }
    this.vertexCount += n;
    const f = gameLodFactors(mesh, p.lodDistances, p.baseLod);
    const r = scaledRadius(mesh.bounds, m);
    const lb = mesh.bounds;
    const lx = (lb.min[0] + lb.max[0]) / 2;
    const ly = (lb.min[1] + lb.max[1]) / 2;
    const lz = (lb.min[2] + lb.max[2]) / 2;
    const c: [number, number, number] = [
      m[0] * lx + m[4] * ly + m[8] * lz + m[12],
      m[1] * lx + m[5] * ly + m[9] * lz + m[13],
      m[2] * lx + m[6] * ly + m[10] * lz + m[14],
    ];
    this.parts.push({
      base,
      lods: g.lods,
      maxDistance: g.maxDistance,
      flip: p.det < 0,
      game: f?.map((x) => x * r),
      c,
    });
  }

  finish(key: string): PackedMesh {
    const L = Math.max(1, ...this.parts.map((p) => p.lods.length));
    const lods: PackedLod[] = [];
    for (let k = 0; k < L; k++) {
      let total = 0;
      for (const p of this.parts) total += p.lods[Math.min(k, p.lods.length - 1)].length;
      const idx = new Uint32Array(total);
      let at = 0;
      let maxD: number | undefined;
      for (const p of this.parts) {
        const li = Math.min(k, p.lods.length - 1);
        const src = p.lods[li];
        for (let i = 0; i + 2 < src.length; i += 3) {
          idx[at++] = src[i] + p.base;
          idx[at++] = src[p.flip ? i + 2 : i + 1] + p.base;
          idx[at++] = src[p.flip ? i + 1 : i + 2] + p.base;
        }
        if (li < p.lods.length - 1) {
          const d = p.maxDistance[li];
          if (d !== undefined) maxD = Math.max(maxD ?? 0, d);
        }
      }
      if (k === 0 || total > 0)
        lods.push({ parts: [{ slot: 0, indices: idx }], triangles: total / 3, maxDistance: maxD });
    }
    // the game's distances, in chunk radii from the chunk centre: chunk LOD k ends once every part that still
    // has a coarser LOD is past its own switch (part switch distance + its offset from the chunk centre)
    const b = finiteBox(this.bounds);
    const cc = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
    const R = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2;
    let gameLod: number[] | undefined = R > 0 && lods.length === L ? [] : undefined;
    for (let k = 0; gameLod && k < lods.length - 1; k++) {
      let far = 0;
      for (const p of this.parts) {
        const li = Math.min(k, p.lods.length - 1);
        if (li >= p.lods.length - 1) continue;
        const d = p.game?.[li];
        if (d === undefined) {
          gameLod = undefined;
          break;
        }
        far = Math.max(far, d + Math.hypot(p.c[0] - cc[0], p.c[1] - cc[1], p.c[2] - cc[2]));
      }
      if (gameLod) gameLod.push(Math.max(far / R, gameLod[k - 1] ?? 0));
    }
    // keep distances monotonic; the last LOD is unbounded
    let prev = 0;
    for (let k = 0; k < lods.length; k++) {
      if (k === lods.length - 1) lods[k].maxDistance = undefined;
      else {
        const d = Math.max(lods[k].maxDistance ?? prev + 1, prev + 1);
        lods[k].maxDistance = d;
        prev = d;
      }
    }
    return {
      key,
      vertexCount: this.vertexCount,
      position: this.pos.result(),
      normal: this.hasNormal ? this.nrm.result() : undefined,
      tangent: this.hasTangent ? this.tan.result() : undefined,
      uv0: this.hasUv ? this.uv.result() : undefined,
      color: this.hasColor ? this.col.result() : undefined,
      lods,
      bounds: b,
      slotCount: 1,
      ...(gameLod?.length ? { gameLod } : {}),
    };
  }
}

/** Merge parts (all of one material) into chunks of ≤ maxVertices vertices. */
export function mergeParts(parts: MergePart[], maxVertices: number, keyPrefix: string): PackedMesh[] {
  if (!parts.length) return [];
  const hasNormal = parts.some((p) => !!p.mesh.normal);
  const hasTangent = parts.some((p) => !!p.mesh.tangent);
  const hasUv = parts.some((p) => !!p.mesh.uv0);
  const hasColor = parts.some((p) => !!p.mesh.color);
  const out: PackedMesh[] = [];
  let chunk = new ChunkBuilder(hasNormal, hasTangent, hasUv, hasColor);
  for (const p of parts) {
    const g = slotGeometry(p.mesh, p.slot, p.baseLod);
    if (!g.verts.length) continue;
    if (chunk.vertexCount > 0 && chunk.vertexCount + g.verts.length > maxVertices) {
      out.push(chunk.finish(`${keyPrefix}:${out.length}`));
      chunk = new ChunkBuilder(hasNormal, hasTangent, hasUv, hasColor);
    }
    chunk.add(p, g);
  }
  if (chunk.vertexCount > 0) out.push(chunk.finish(`${keyPrefix}:${out.length}`));
  return out;
}
