/**
 * Batching plan (pure CPU, no GL): which placements render as hardware instances and which are baked
 * into per-material merged chunks, plus the merge itself.
 *
 * Draw calls, not triangles, bound WebGL frame time at map scale (Clubhouse: 23k instances of 4.3k
 * meshes, 474 materials). So:
 *  - repeated props → one InstancedMesh per (placement, LOD, submesh), CPU-culled per instance;
 *  - unique / rarely repeated architecture → merged per (material, category, culling cell), with the
 *    cell size chosen adaptively so the merged draw count stays within budget;
 *  - tiny repeated meshes are merged too (duplicating them is cheaper than a draw call).
 */
import type { MapPlacementGroup } from '@r6/shared';
import type { LodInfo, SubmeshInfo } from './attributes';

export type Category = 'main' | 'breakable' | 'backdrop';

export function categoryOf(kind: MapPlacementGroup['kind']): Category {
  return kind === 'breakable' ? 'breakable' : kind === 'backdrop' ? 'backdrop' : 'main';
}

export interface MeshShape {
  id: number;
  lods: LodInfo[];
  lod0Tris: number;
  /** Local bounds centre and half extents. */
  center: [number, number, number];
  half: [number, number, number];
}

export interface PlacementInfo {
  index: number;
  mesh: MeshShape;
  /** count × 16 floats, column-major mesh-local → replay world. */
  matrices: Float32Array;
  count: number;
  category: Category;
  /** Canonical (de-duplicated) material id per mesh slot; -1 = fallback. */
  materials: number[];
  /** Manifest culling cell id, when given. */
  cell?: number;
  /** Per-instance breakable element id (-1 = ordinary geometry); see batchingBreakables.ts. */
  elems?: Int32Array;
  /** Pre-fractured pieces: merged into their own (hidden until broken) piece chunks, never instanced. */
  fragment?: boolean;
  /** Holds a procedural (hole-cut) breakable: always merged (holes are cut in the merged shader path). */
  procedural?: boolean;
}

export interface PlanOptions {
  /** Max instanced submesh draws before small groups get merged instead. */
  instancedDrawBudget: number;
  /** Max extra triangles created by merging repeated meshes. */
  maxDuplicateTris: number;
  /** Groups at least this large always stay instanced. */
  alwaysInstance: number;
  /** count × tris at or below this is merged regardless (cheaper than a draw) — single-LOD meshes only. */
  tinyTris: number;
  /**
   * Singletons with at least this many LOD0 triangles are drawn in place (count-1 instances) instead of
   * being copied into a merged chunk — e.g. unit 12's pre-merged static chunks (identity instances).
   */
  directTris: number;
}

export const DEFAULT_PLAN: PlanOptions = {
  instancedDrawBudget: 900,
  maxDuplicateTris: 3_000_000,
  alwaysInstance: 48,
  tinyTris: 768,
  directTris: 4096,
};

export interface BatchPlan {
  instanced: PlacementInfo[];
  merged: PlacementInfo[];
  /** Fragment placements (piece chunks). */
  pieces: PlacementInfo[];
  instancedDraws: number;
  duplicateTris: number;
}

/** Estimated draws for an instanced group: LOD0 submeshes, ×2 when it has LODs (near/far split). */
function drawsOf(p: PlacementInfo): number {
  const subs = p.mesh.lods[0]?.submeshes.length ?? 0;
  return subs * (p.mesh.lods.length > 1 ? 2 : 1);
}

export function planBatches(placements: PlacementInfo[], opts: PlanOptions = DEFAULT_PLAN): BatchPlan {
  const merged: PlacementInfo[] = [];
  const pieces: PlacementInfo[] = [];
  let candidates: PlacementInfo[] = [];
  let duplicateTris = 0;
  for (const p of placements) {
    if (!p.mesh.lods[0]?.submeshes.length || p.count <= 0) continue;
    const tris = p.mesh.lod0Tris;
    if (p.fragment) {
      pieces.push(p);
      continue;
    }
    if (p.procedural) {
      merged.push(p);
      duplicateTris += (p.count - 1) * tris;
      continue;
    }
    if (p.count === 1) {
      if (tris >= opts.directTris || p.mesh.lods.length > 1) candidates.push(p);
      else merged.push(p);
    } else if (p.mesh.lods.length === 1 && p.count * tris <= opts.tinyTris && p.count < opts.alwaysInstance) {
      merged.push(p);
      duplicateTris += (p.count - 1) * tris;
    } else candidates.push(p);
  }
  let draws = candidates.reduce((s, p) => s + drawsOf(p), 0);
  if (draws > opts.instancedDrawBudget) {
    // merge the cheapest-to-duplicate groups first
    const order = [...candidates].sort((a, b) => a.count * a.mesh.lod0Tris - b.count * b.mesh.lod0Tris);
    const demoted = new Set<PlacementInfo>();
    for (const p of order) {
      if (draws <= opts.instancedDrawBudget) break;
      if (p.count >= opts.alwaysInstance) continue;
      const extra = (p.count - 1) * p.mesh.lod0Tris;
      if (duplicateTris + extra > opts.maxDuplicateTris) continue;
      demoted.add(p);
      duplicateTris += extra;
      draws -= drawsOf(p);
    }
    merged.push(...demoted);
    candidates = candidates.filter((p) => !demoted.has(p));
  }
  return { instanced: candidates, merged, pieces, instancedDraws: draws, duplicateTris };
}

// ── instance bounds ──

/** World AABB centre (3) + half extents (3) of instance i. */
export function instanceAabb(p: PlacementInfo, i: number, out: Float32Array, o = 0): void {
  const m = p.matrices;
  const b = i * 16;
  const [cx, cy, cz] = p.mesh.center;
  const [hx, hy, hz] = p.mesh.half;
  for (let a = 0; a < 3; a++) {
    out[o + a] = m[b + a] * cx + m[b + 4 + a] * cy + m[b + 8 + a] * cz + m[b + 12 + a];
    out[o + 3 + a] = Math.abs(m[b + a]) * hx + Math.abs(m[b + 4 + a]) * hy + Math.abs(m[b + 8 + a]) * hz;
  }
}

export function det3(m: Float32Array, b: number): number {
  return (
    m[b] * (m[b + 5] * m[b + 10] - m[b + 9] * m[b + 6]) -
    m[b + 4] * (m[b + 1] * m[b + 10] - m[b + 9] * m[b + 2]) +
    m[b + 8] * (m[b + 1] * m[b + 6] - m[b + 5] * m[b + 2])
  );
}

// ── chunking ──

export interface MergeItem {
  p: PlacementInfo;
  inst: number;
  sub: SubmeshInfo;
  material: number;
}

const CELL_SIZES = [24, 48, 96, 192, 384, Number.POSITIVE_INFINITY];

export function cellIndex(x: number, y: number, size: number): number {
  if (!Number.isFinite(size)) return 0;
  const cx = Math.floor(x / size) + 4096;
  const cy = Math.floor(y / size) + 4096;
  return cx * 8192 + cy;
}

/** Grid used to split the heaviest materials when no uniform partition fits the budget ('mixed'). */
const SPLIT_SIZE = 48;

export interface Chunking {
  /**
   * 'manifest' = chunks follow the manifest's culling cells; 'grid' = adaptive XY grid; 'mixed' = one
   * chunk per (material, category) except the heaviest, which are split on a SPLIT_SIZE grid.
   */
  mode: 'manifest' | 'grid' | 'mixed';
  cellSize: number;
  draws: number;
  /** Chunk key → items. `cell` is the manifest cell id (manifest mode) or a grid index (0 = unsplit). */
  groups: Map<
    string,
    { material: number; category: Category; cell: number; items: MergeItem[]; procedural?: boolean }
  >;
}

/**
 * Collect merge items and choose the chunk partition: the manifest's cells when every merged placement
 * has one and the (material, category, cell) count fits the budget, else the smallest grid size that fits.
 * When only one chunk per (material, category) fits (hundreds of materials), the triangle-heaviest of
 * them are still split spatially while the total stays within the budget, so most merged triangles
 * remain cullable.
 */
export function chooseChunking(merged: PlacementInfo[], drawBudget: number): Chunking {
  const items: { item: MergeItem; x: number; y: number }[] = [];
  const box = new Float32Array(6);
  for (const p of merged) {
    for (let i = 0; i < p.count; i++) {
      instanceAabb(p, i, box);
      for (const sub of p.mesh.lods[0].submeshes) {
        items.push({
          item: { p, inst: i, sub, material: p.materials[sub.slot] ?? -1 },
          x: box[0], // instance AABB centre
          y: box[1],
        });
      }
    }
  }
  const keyOf = (it: MergeItem, cell: number) =>
    `${it.material}|${it.p.category}${it.p.procedural ? 'P' : ''}|${cell}`;
  let mode: Chunking['mode'] = 'grid';
  let size = CELL_SIZES[CELL_SIZES.length - 1];
  let draws = 0;
  let cellOf = (_it: MergeItem, x: number, y: number) => cellIndex(x, y, size);
  const manifestCells = merged.length > 0 && merged.every((p) => p.cell !== undefined);
  const manifestKeys = manifestCells
    ? new Set(items.map(({ item }) => keyOf(item, item.p.cell as number)))
    : null;
  if (manifestKeys && manifestKeys.size <= drawBudget) {
    mode = 'manifest';
    size = Number.NaN;
    draws = manifestKeys.size;
    cellOf = (it) => it.p.cell as number;
  } else {
    for (const s of CELL_SIZES) {
      const keys = new Set<string>();
      for (const { item, x, y } of items) keys.add(keyOf(item, cellIndex(x, y, s)));
      size = s;
      draws = keys.size;
      if (keys.size <= drawBudget) break;
    }
    if (!Number.isFinite(size) && draws < drawBudget) {
      const baseOf = (it: MergeItem) => `${it.material}|${it.p.category}${it.p.procedural ? 'P' : ''}`;
      const tris = new Map<string, number>();
      const cellsOf = new Map<string, Set<number>>();
      for (const { item, x, y } of items) {
        const k = baseOf(item);
        tris.set(k, (tris.get(k) ?? 0) + item.sub.count / 3);
        let set = cellsOf.get(k);
        if (!set) {
          set = new Set();
          cellsOf.set(k, set);
        }
        set.add(cellIndex(x, y, SPLIT_SIZE));
      }
      const split = new Set<string>();
      const heaviest = [...tris.keys()].sort((a, b) => (tris.get(b) ?? 0) - (tris.get(a) ?? 0));
      for (const k of heaviest) {
        const extra = (cellsOf.get(k)?.size ?? 1) - 1;
        if (extra > 0 && draws + extra <= drawBudget) {
          split.add(k);
          draws += extra;
        }
      }
      if (split.size) {
        mode = 'mixed';
        size = SPLIT_SIZE;
        cellOf = (it, x, y) => (split.has(baseOf(it)) ? cellIndex(x, y, SPLIT_SIZE) : 0);
      }
    }
  }
  const groups: Chunking['groups'] = new Map();
  for (const { item, x, y } of items) {
    const cell = cellOf(item, x, y);
    const key = keyOf(item, cell);
    let g = groups.get(key);
    if (!g) {
      g = { material: item.material, category: item.p.category, cell, items: [] };
      if (item.p.procedural) g.procedural = true;
      groups.set(key, g);
    }
    g.items.push(item);
  }
  return { mode, cellSize: size, draws, groups };
}

// ── merge ──

export interface DecodedMesh {
  pos: Float32Array; // 3 / vertex
  nrm: Float32Array; // 3 / vertex
  uv: Float32Array | null; // 2 / vertex
  /** Vertex paint (unit 37: layer-2 blend weights), unorm 4 / vertex. */
  col?: Uint8Array | null;
  index: Uint16Array | Uint32Array;
}

export interface MergedChunkData {
  key: string;
  material: number;
  category: Category;
  cell: number;
  positions: Float32Array;
  normals: Int8Array; // 4 / vertex (snorm)
  uvs: Float32Array;
  /** Vertex paint (unorm 4 / vertex) when any merged mesh has it; 255 elsewhere. */
  colors?: Uint8Array;
  index: Uint16Array | Uint32Array;
  min: [number, number, number];
  max: [number, number, number];
  tris: number;
  placements: number[];
  /** Per-vertex breakable element id + 1 (0 = ordinary geometry), when the chunk holds breakables. */
  elems?: Uint16Array | Float32Array;
  /** Element ids in the chunk (ascending, unique). */
  elemIds?: number[];
  /** Coarser levels from the meshes' own LODs (`mergeItems` with `lodLevels`), finest first. */
  lods?: MergedLod[];
}

/** Vertex cap per merged part (keeps single buffers reasonable). */
export const MAX_CHUNK_VERTICES = 1 << 21;

/** Split a chunk's items into parts of at most `maxVerts` vertices. */
export function splitParts(items: MergeItem[], maxVerts = MAX_CHUNK_VERTICES): MergeItem[][] {
  const parts: MergeItem[][] = [];
  let cur: MergeItem[] = [];
  let n = 0;
  for (const it of items) {
    const v = it.sub.maxV - it.sub.minV + 1;
    if (cur.length && n + v > maxVerts) {
      parts.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(it);
    n += v;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/** A coarser level of a merged chunk: its own index buffer over the chunk's (shared) vertex buffers. */
export interface MergedLod {
  index: Uint16Array | Uint32Array;
  tris: number;
  /**
   * Effective distance (m, as the culler's LOD distances) from which every item of the chunk would show this
   * level or a coarser one in the game: the largest previous-level `maxDistance` among the items that have it.
   */
  distance: number;
}

/** Fewer than this share of the previous level's triangles, or the level is not kept. */
const LOD_KEEP = 0.85;

/** Vertex range of an item drawn at some level (the slot's submeshes of that LOD). */
interface Range {
  it: MergeItem;
  subs: SubmeshInfo[];
}

/** Submeshes of `it`'s slot at `level` (its last LOD when it has fewer); null = the LOD0 submesh itself. */
function subsAt(it: MergeItem, level: number): SubmeshInfo[] | null {
  const lods = it.p.mesh.lods;
  const k = Math.min(level, lods.length - 1);
  if (k === 0) return null;
  return lods[k].submeshes.filter((s) => s.slot === it.sub.slot);
}

/**
 * Bake items (mesh-local submesh ranges × instance matrices) into one vertex/index buffer.
 * `lodLevels` > 0 also builds up to that many coarser levels from the meshes' own LODs (index buffers over
 * extra vertices appended after LOD0's; the LOD0 layout is unchanged): `lods`, empty when no level saves
 * enough triangles. Not for breakables (their per-vertex element ids cover LOD0 only).
 */
export function mergeItems(
  key: string,
  meta: { material: number; category: Category; cell: number },
  items: MergeItem[],
  decode: (mesh: MeshShape) => DecodedMesh,
  lodLevels = 0,
): MergedChunkData {
  let nv = 0;
  let ni = 0;
  for (const it of items) {
    nv += it.sub.maxV - it.sub.minV + 1;
    ni += it.sub.count;
  }
  let maxElem = -1;
  for (const it of items) maxElem = Math.max(maxElem, it.p.elems?.[it.inst] ?? -1);
  const anyElem = maxElem >= 0;
  // coarser levels: which source ranges each draws, and the extra vertices they need
  const levels: { ranges: Range[]; ni: number; distance: number }[] = [];
  let prevTris = ni / 3;
  let prevDist = 0;
  for (let level = 1; level <= (anyElem ? 0 : lodLevels); level++) {
    let any = false;
    let li = 0;
    let dist = prevDist;
    const ranges: Range[] = [];
    for (const it of items) {
      const lods = it.p.mesh.lods;
      if (lods.length > level) {
        any = true;
        dist = Math.max(dist, lods[level - 1].maxDistance ?? Number.POSITIVE_INFINITY);
      }
      const subs = subsAt(it, level);
      if (!subs) {
        li += it.sub.count;
        ranges.push({ it, subs: [it.sub] });
      } else {
        for (const s of subs) li += s.count;
        ranges.push({ it, subs });
      }
    }
    if (!any || !Number.isFinite(dist) || li / 3 > prevTris * LOD_KEEP) break;
    levels.push({ ranges, ni: li, distance: dist });
    prevTris = li / 3;
    prevDist = dist;
  }
  // vertex ranges of the coarser levels not already in the buffer (LOD0 submeshes are; equal ranges once)
  const extra = new Map<MergeItem, Map<string, number>>(); // item → "minV:maxV" → base vertex
  const extraList: { it: MergeItem; minV: number; maxV: number }[] = [];
  let nvAll = nv;
  for (const lv of levels)
    for (const r of lv.ranges)
      for (const s of r.subs) {
        if (s === r.it.sub) continue;
        let m = extra.get(r.it);
        if (!m) {
          m = new Map();
          extra.set(r.it, m);
        }
        const k = `${s.minV}:${s.maxV}`;
        if (m.has(k)) continue;
        m.set(k, nvAll);
        extraList.push({ it: r.it, minV: s.minV, maxV: s.maxV });
        nvAll += s.maxV - s.minV + 1;
      }
  const positions = new Float32Array(nvAll * 3);
  const normals = new Int8Array(nvAll * 4);
  const uvs = new Float32Array(nvAll * 2);
  const colors = items.some((it) => decode(it.p.mesh).col) ? new Uint8Array(nvAll * 4).fill(255) : undefined;
  const index = nvAll > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const placements = new Set<number>();
  const elems = anyElem ? (maxElem + 1 > 65535 ? new Float32Array(nv) : new Uint16Array(nv)) : undefined;
  const elemIds = anyElem ? new Set<number>() : undefined;
  const nm = new Float64Array(9);
  /** Item's transform: cofactors into `nm`, returns det. */
  const prepare = (it: MergeItem): number => {
    const m = it.p.matrices;
    const b = it.inst * 16;
    // cofactor matrix (= det · inverse-transpose) → normal transform, sign-corrected for mirrors
    const a00 = m[b];
    const a01 = m[b + 4];
    const a02 = m[b + 8];
    const a10 = m[b + 1];
    const a11 = m[b + 5];
    const a12 = m[b + 9];
    const a20 = m[b + 2];
    const a21 = m[b + 6];
    const a22 = m[b + 10];
    nm[0] = a11 * a22 - a12 * a21;
    nm[1] = a12 * a20 - a10 * a22;
    nm[2] = a10 * a21 - a11 * a20;
    nm[3] = a02 * a21 - a01 * a22;
    nm[4] = a00 * a22 - a02 * a20;
    nm[5] = a01 * a20 - a00 * a21;
    nm[6] = a01 * a12 - a02 * a11;
    nm[7] = a02 * a10 - a00 * a12;
    nm[8] = a00 * a11 - a01 * a10;
    return a00 * nm[0] + a01 * nm[1] + a02 * nm[2];
  };
  /** Transform mesh vertices [minV, maxV] of `it` into the buffers at `vb` (`bounds`: grow min / max). */
  const writeVerts = (
    it: MergeItem,
    det: number,
    minV: number,
    maxV: number,
    vb: number,
    bounds: boolean,
  ) => {
    const d = decode(it.p.mesh);
    const m = it.p.matrices;
    const b = it.inst * 16;
    const a00 = m[b];
    const a01 = m[b + 4];
    const a02 = m[b + 8];
    const a10 = m[b + 1];
    const a11 = m[b + 5];
    const a12 = m[b + 9];
    const a20 = m[b + 2];
    const a21 = m[b + 6];
    const a22 = m[b + 10];
    const sgn = det < 0 ? -1 : 1;
    for (let v = minV; v <= maxV; v++) {
      const s = v * 3;
      const x = d.pos[s];
      const y = d.pos[s + 1];
      const z = d.pos[s + 2];
      const o = vb + v - minV;
      const px = a00 * x + a01 * y + a02 * z + m[b + 12];
      const py = a10 * x + a11 * y + a12 * z + m[b + 13];
      const pz = a20 * x + a21 * y + a22 * z + m[b + 14];
      positions[o * 3] = px;
      positions[o * 3 + 1] = py;
      positions[o * 3 + 2] = pz;
      if (bounds) {
        if (px < min[0]) min[0] = px;
        if (py < min[1]) min[1] = py;
        if (pz < min[2]) min[2] = pz;
        if (px > max[0]) max[0] = px;
        if (py > max[1]) max[1] = py;
        if (pz > max[2]) max[2] = pz;
      }
      const nx = d.nrm[s];
      const ny = d.nrm[s + 1];
      const nz = d.nrm[s + 2];
      // n' = sign(det) · C·n, with nm[r*3 + c] = cofactor C_rc
      let tx = (nm[0] * nx + nm[1] * ny + nm[2] * nz) * sgn;
      let ty = (nm[3] * nx + nm[4] * ny + nm[5] * nz) * sgn;
      let tz = (nm[6] * nx + nm[7] * ny + nm[8] * nz) * sgn;
      const l = Math.hypot(tx, ty, tz) || 1;
      tx /= l;
      ty /= l;
      tz /= l;
      normals[o * 4] = Math.round(tx * 127);
      normals[o * 4 + 1] = Math.round(ty * 127);
      normals[o * 4 + 2] = Math.round(tz * 127);
      if (d.uv) {
        uvs[o * 2] = d.uv[v * 2];
        uvs[o * 2 + 1] = d.uv[v * 2 + 1];
      }
      if (colors && d.col) for (let c = 0; c < 4; c++) colors[o * 4 + c] = d.col[v * 4 + c];
    }
  };
  /** Indices of submesh `sub` (vertices at `base` + v − sub's range start) into `out` at `ib`; new ib. */
  const writeIndex = (
    it: MergeItem,
    det: number,
    sub: SubmeshInfo,
    base: number,
    out: Uint16Array | Uint32Array,
    ib: number,
  ) => {
    const src = decode(it.p.mesh).index;
    const end = sub.start + sub.count;
    if (det < 0) {
      for (let k = sub.start; k < end; k += 3) {
        out[ib++] = src[k] + base;
        out[ib++] = src[k + 2] + base;
        out[ib++] = src[k + 1] + base;
      }
    } else {
      for (let k = sub.start; k < end; k++) out[ib++] = src[k] + base;
    }
    return ib;
  };
  let vb = 0;
  let ib = 0;
  const lod0Base = new Map<MergeItem, number>();
  for (const it of items) {
    placements.add(it.p.index);
    const det = prepare(it);
    const { minV, maxV } = it.sub;
    writeVerts(it, det, minV, maxV, vb, true);
    if (elems && elemIds) {
      const e = it.p.elems?.[it.inst] ?? -1;
      if (e >= 0) {
        elems.fill(e + 1, vb, vb + maxV - minV + 1);
        elemIds.add(e);
      }
    }
    lod0Base.set(it, vb);
    ib = writeIndex(it, det, it.sub, vb - minV, index, ib);
    vb += maxV - minV + 1;
  }
  const lods: MergedLod[] = [];
  if (levels.length) {
    for (const e of extraList)
      writeVerts(
        e.it,
        prepare(e.it),
        e.minV,
        e.maxV,
        extra.get(e.it)?.get(`${e.minV}:${e.maxV}`) ?? 0,
        false,
      );
    for (const lv of levels) {
      const out = nvAll > 65535 ? new Uint32Array(lv.ni) : new Uint16Array(lv.ni);
      let o = 0;
      for (const r of lv.ranges) {
        const det = prepare(r.it);
        for (const s of r.subs) {
          const base =
            s === r.it.sub
              ? (lod0Base.get(r.it) ?? 0) - s.minV
              : (extra.get(r.it)?.get(`${s.minV}:${s.maxV}`) ?? 0) - s.minV;
          o = writeIndex(r.it, det, s, base, out, o);
        }
      }
      lods.push({ index: out, tris: lv.ni / 3, distance: lv.distance });
    }
  }
  return {
    key,
    ...meta,
    positions,
    normals,
    uvs,
    colors,
    index,
    min,
    max,
    tris: ni / 3,
    placements: [...placements],
    ...(elems && elemIds ? { elems, elemIds: [...elemIds].sort((a, b) => a - b) } : {}),
    ...(lods.length ? { lods } : {}),
  };
}
