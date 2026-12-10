/**
 * Shared vertex buffers for the merged chunks of one material (unit 116, `mapLoadTuning.chunkShare`).
 *
 * A material's merged chunks (one per culling cell, or the spatial split of a heavy material on a 'mixed' map)
 * each had their own vertex buffers, so every chunk was its own draw with its own vertex array. Here the chunks
 * of one material and attribute layout are copied into one set of vertex arrays (positions, normals, uvs, vertex
 * paint), one after the other; each chunk's arrays become views of its range and its indices (LOD0, and the
 * per-item LOD ranges) are rebased onto the shared vertices. The chunks keep their own index buffers and draw
 * exactly as before (same vertices, same triangles, same order); what changes is that they now share one vertex
 * array, so ./chunkSubmit.ts can draw the chunks of a material that three draws back to back in one multi-draw.
 *
 * The shared arrays replace the chunks' own vertex arrays (no vertex memory added); the indices of a group past
 * 65,535 vertices become 32-bit (`widenedBytes`). Pure CPU, no three.js: runs in the map worker (./prepare.ts).
 */
import type { MergedChunkData } from './batching';

/** A chunk's place in its shared vertex group (MergedChunkData.share). */
export interface ChunkShareRef {
  /** Index into PreparedGeometry.shared. */
  group: number;
  /** First vertex of the chunk in the group, and its vertex count. */
  vbase: number;
  nv: number;
}

/** One group's shared vertex arrays (the chunks' `positions` … are views of them). */
export interface SharedVertices {
  positions: Float32Array;
  normals: Int8Array;
  uvs: Float32Array;
  colors?: Uint8Array;
  vertices: number;
  members: number;
  /** Index bytes the group adds: 16-bit chunk indices (LOD0 and per-item LOD ranges) that became 32-bit. */
  widenedBytes: number;
}

/** Vertex cap per shared group (a new group starts past it): 4 M vertices, 112 MB of attributes at most. */
export const MAX_SHARED_VERTICES = 1 << 22;

function rebase(src: Uint16Array | Uint32Array, base: number, wide: boolean): Uint16Array | Uint32Array {
  const out = wide ? new Uint32Array(src.length) : new Uint16Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i] + base;
  return out;
}

/**
 * Group the eligible chunks by (material, vertex paint) in chunk order, at most `maxVerts` vertices a group, and
 * move every group of two chunks or more into shared arrays (the chunks' data is rewritten in place: views,
 * rebased indices, `share`). Returns the groups (`share.group` indexes it).
 */
export function shareChunkVertices(
  datas: readonly MergedChunkData[],
  eligible: (i: number) => boolean,
  maxVerts = MAX_SHARED_VERTICES,
): SharedVertices[] {
  const open = new Map<string, { members: number[]; nv: number }>();
  const groups: { members: number[]; nv: number }[] = [];
  for (let i = 0; i < datas.length; i++) {
    const d = datas[i];
    if (!eligible(i) || d.elems) continue;
    const nv = d.positions.length / 3;
    const key = `${d.material}|${d.colors ? 1 : 0}`;
    let g = open.get(key);
    if (g && g.nv + nv > maxVerts) g = undefined;
    if (!g) {
      g = { members: [], nv: 0 };
      open.set(key, g);
      groups.push(g);
    }
    g.members.push(i);
    g.nv += nv;
  }
  const out: SharedVertices[] = [];
  for (const g of groups) {
    if (g.members.length < 2) continue;
    const nv = g.nv;
    const first = datas[g.members[0]];
    const s: SharedVertices = {
      positions: new Float32Array(nv * 3),
      normals: new Int8Array(nv * 4),
      uvs: new Float32Array(nv * 2),
      vertices: nv,
      members: g.members.length,
      widenedBytes: 0,
    };
    if (first.colors) s.colors = new Uint8Array(nv * 4);
    const wide = nv > 65535;
    const group = out.length;
    let vb = 0;
    for (const i of g.members) {
      const d = datas[i];
      const n = d.positions.length / 3;
      s.positions.set(d.positions, vb * 3);
      s.normals.set(d.normals, vb * 4);
      s.uvs.set(d.uvs, vb * 2);
      if (s.colors && d.colors) s.colors.set(d.colors, vb * 4);
      d.positions = s.positions.subarray(vb * 3, (vb + n) * 3);
      d.normals = s.normals.subarray(vb * 4, (vb + n) * 4);
      d.uvs = s.uvs.subarray(vb * 2, (vb + n) * 2);
      if (s.colors) d.colors = s.colors.subarray(vb * 4, (vb + n) * 4);
      if (wide && d.index instanceof Uint16Array)
        s.widenedBytes += (d.index.length + (d.lod ? d.lod.fixed.length + d.lod.ranges.length : 0)) * 2;
      d.index = rebase(d.index, vb, wide);
      if (d.lod)
        d.lod = { ...d.lod, fixed: rebase(d.lod.fixed, vb, wide), ranges: rebase(d.lod.ranges, vb, wide) };
      d.share = { group, vbase: vb, nv: n };
      vb += n;
    }
    out.push(s);
  }
  return out;
}
