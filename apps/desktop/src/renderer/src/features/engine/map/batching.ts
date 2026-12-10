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
import type { ChunkShareRef } from './chunkShare';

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
  /** The game's LOD switch distances (MapPlacementGroup.lodDistances), in bounding radii. */
  lodDistances?: number[];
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

/**
 * A placement's LOD switch distances when they fit the mesh as loaded (`lods` LODs: one distance per LOD but
 * the last, positive and increasing); extra entries for LODs the loader dropped are cut off.
 */
export function validLodDistances(ld: readonly number[] | undefined, lods: number): number[] | undefined {
  if (!Array.isArray(ld) || lods < 2 || ld.length < lods - 1) return undefined;
  const out = ld.slice(0, lods - 1);
  return out.every((d, i) => Number.isFinite(d) && d > 0 && d >= (out[i - 1] ?? 0)) ? out : undefined;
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
  /** Per-item LODs (`mergeItems` with `itemLods`): absent when no item has the game's LOD distances. */
  lod?: ChunkLodData;
  /**
   * Unit 116 (./chunkShare.ts): the chunk's vertices live in a shared group's arrays (its own arrays are views of
   * its range; `index` and `lod` are rebased onto the group's vertices).
   */
  share?: ChunkShareRef;
}

/**
 * Per-item LODs of a merged chunk. Items with the game's LOD distances (`PlacementInfo.lodDistances`) keep
 * every LOD of their submesh; each frame the culler picks a level per item and rebuilds the chunk's index
 * from `fixed` (the other items, always LOD0) followed by each LOD item's chosen range of `ranges`. The
 * chunk's own `index` (LOD0, unchanged layout) stays the index whenever the per-item levels are off.
 */
export interface ChunkLodData {
  /** LOD0 indices of the items without LODs, in chunk order. */
  fixed: Uint16Array | Uint32Array;
  /** Every LOD of every LOD item, rebased to the chunk's vertices. */
  ranges: Uint16Array | Uint32Array;
  /** Per LOD item × level (`levels` per item): start and count in `ranges` (count 0 = no such level). */
  start: Uint32Array;
  count: Uint32Array;
  levels: number;
  /** Per LOD item: bounds centre (xyz) and bounding radius (mesh half diagonal × largest scale). */
  sphere: Float32Array;
  /** Per LOD item × (levels − 1): switch distance in radii (Infinity past the item's last LOD). */
  dist: Float32Array;
  items: number;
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

/** Levels kept per item at most (the builder keeps up to 4 LODs). */
const ITEM_LEVELS = 4;

/** An item's submeshes of its slot at each LOD (LOD0 = its own submesh), when it takes part in per-item LODs. */
function itemLevels(it: MergeItem): SubmeshInfo[][] | null {
  const ld = it.p.lodDistances;
  const lods = it.p.mesh.lods;
  if (!ld || lods.length < 2 || it.p.elems) return null;
  const out: SubmeshInfo[][] = [[it.sub]];
  for (let k = 1; k < Math.min(lods.length, ITEM_LEVELS); k++)
    out.push(lods[k].submeshes.filter((s) => s.slot === it.sub.slot));
  return out;
}

/**
 * Bake items (mesh-local submesh ranges × instance matrices) into one vertex/index buffer. With `itemLods`,
 * items carrying the game's LOD distances also keep their coarser LODs (`lod`, see ChunkLodData): vertex
 * ranges those need beyond LOD0's are appended after all LOD0 vertices, so the LOD0 buffers are unchanged.
 */
export function mergeItems(
  key: string,
  meta: { material: number; category: Category; cell: number },
  items: MergeItem[],
  decode: (mesh: MeshShape) => DecodedMesh,
  itemLods = false,
): MergedChunkData {
  let nv = 0;
  let ni = 0;
  for (const it of items) {
    nv += it.sub.maxV - it.sub.minV + 1;
    ni += it.sub.count;
  }
  // per-item LODs: the levels of each LOD item and the extra vertex ranges they need
  const lvls = itemLods && !items.some((it) => it.p.elems) ? items.map(itemLevels) : [];
  // per item: coarser submesh → its vertex base (− its minV) in the chunk. Per item, not per submesh: every
  // instance of a mesh shares the submesh objects, and each instance has its own vertices
  const extraBase: Map<SubmeshInfo, number>[] = [];
  const extraList: { it: MergeItem; minV: number; maxV: number; at: number }[] = [];
  let nvAll = nv;
  {
    let vb = 0;
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      const lv = lvls[j];
      if (lv) {
        const bases = new Map<SubmeshInfo, number>();
        extraBase[j] = bases;
        const byRange = new Map<string, number>();
        for (let k = 1; k < lv.length; k++)
          for (const s of lv[k]) {
            if (s.minV >= it.sub.minV && s.maxV <= it.sub.maxV) {
              bases.set(s, vb - it.sub.minV);
              continue;
            }
            const rk = `${s.minV}:${s.maxV}`;
            let at = byRange.get(rk);
            if (at === undefined) {
              at = nvAll;
              byRange.set(rk, at);
              extraList.push({ it, minV: s.minV, maxV: s.maxV, at });
              nvAll += s.maxV - s.minV + 1;
            }
            bases.set(s, at - s.minV);
          }
      }
      vb += it.sub.maxV - it.sub.minV + 1;
    }
  }
  if (!lvls.some(Boolean)) nvAll = nv;
  const lodNv = nvAll;
  nv = nvAll;
  const positions = new Float32Array(nv * 3);
  const normals = new Int8Array(nv * 4);
  const uvs = new Float32Array(nv * 2);
  const colors = items.some((it) => decode(it.p.mesh).col) ? new Uint8Array(nv * 4).fill(255) : undefined;
  const index = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const placements = new Set<number>();
  let maxElem = -1;
  for (const it of items) maxElem = Math.max(maxElem, it.p.elems?.[it.inst] ?? -1);
  const anyElem = maxElem >= 0;
  const elems = anyElem ? (maxElem + 1 > 65535 ? new Float32Array(nv) : new Uint16Array(nv)) : undefined;
  const elemIds = anyElem ? new Set<number>() : undefined;
  let vb = 0;
  let ib = 0;
  for (const it of items) {
    const d = decode(it.p.mesh);
    placements.add(it.p.index);
    const { minV, maxV } = it.sub;
    const det = writeVertices(it, d, minV, maxV, vb, positions, normals, uvs, colors, min, max);
    if (elems && elemIds) {
      const e = it.p.elems?.[it.inst] ?? -1;
      if (e >= 0) {
        elems.fill(e + 1, vb, vb + maxV - minV + 1);
        elemIds.add(e);
      }
    }
    const base = vb - minV;
    const src = d.index;
    const end = it.sub.start + it.sub.count;
    if (det < 0) {
      for (let k = it.sub.start; k < end; k += 3) {
        index[ib++] = src[k] + base;
        index[ib++] = src[k + 2] + base;
        index[ib++] = src[k + 1] + base;
      }
    } else {
      for (let k = it.sub.start; k < end; k++) index[ib++] = src[k] + base;
    }
    vb += maxV - minV + 1;
  }
  // coarser LODs' vertices (after every LOD0 vertex) and the per-item index ranges
  let lod: ChunkLodData | undefined;
  if (lvls.some(Boolean)) {
    for (const e of extraList) {
      const d = decode(e.it.p.mesh);
      writeVertices(e.it, d, e.minV, e.maxV, e.at, positions, normals, uvs, colors);
    }
    const lodItems: number[] = [];
    let nFixed = 0;
    let nRanges = 0;
    for (let j = 0; j < items.length; j++) {
      const lv = lvls[j];
      if (!lv) nFixed += items[j].sub.count;
      else {
        lodItems.push(j);
        for (const subs of lv) for (const sb of subs) nRanges += sb.count;
      }
    }
    const Idx = lodNv > 65535 ? Uint32Array : Uint16Array;
    const fixed = new Idx(nFixed);
    const ranges = new Idx(nRanges);
    const L = ITEM_LEVELS;
    const start = new Uint32Array(lodItems.length * L);
    const count = new Uint32Array(lodItems.length * L);
    const sphere = new Float32Array(lodItems.length * 4);
    const dist = new Float32Array(lodItems.length * (L - 1)).fill(Number.POSITIVE_INFINITY);
    const box = new Float32Array(6);
    let fo = 0;
    let ro = 0;
    let vb0 = 0;
    let li = 0;
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      const lv = lvls[j];
      const base0 = vb0 - it.sub.minV;
      vb0 += it.sub.maxV - it.sub.minV + 1;
      const src = decode(it.p.mesh).index;
      const flip = det3(it.p.matrices, it.inst * 16) < 0;
      if (!lv) {
        fo = copyIndices(src, it.sub, base0, flip, fixed, fo);
        continue;
      }
      for (let k = 0; k < lv.length; k++) {
        start[li * L + k] = ro;
        for (const sb of lv[k])
          ro = copyIndices(src, sb, k === 0 ? base0 : (extraBase[j].get(sb) ?? 0), flip, ranges, ro);
        count[li * L + k] = ro - start[li * L + k];
      }
      instanceAabb(it.p, it.inst, box);
      sphere.set([box[0], box[1], box[2], lodRadius(it.p, it.inst)], li * 4);
      const ld = it.p.lodDistances as number[];
      for (let k = 0; k < lv.length - 1; k++) dist[li * (L - 1) + k] = ld[k] ?? Number.POSITIVE_INFINITY;
      li++;
    }
    lod = { fixed, ranges, start, count, levels: L, sphere, dist, items: lodItems.length };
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
    ...(lod ? { lod } : {}),
  };
}

/**
 * Transform vertices [minV, maxV] of item `it` (decoded mesh `d`) into the chunk buffers at vertex `at`
 * (`min` / `max`: grown by the positions when given). Returns the item's determinant (< 0: mirrored).
 */
function writeVertices(
  it: MergeItem,
  d: DecodedMesh,
  minV: number,
  maxV: number,
  at: number,
  positions: Float32Array,
  normals: Int8Array,
  uvs: Float32Array,
  colors: Uint8Array | undefined,
  min?: [number, number, number],
  max?: [number, number, number],
): number {
  const m = it.p.matrices;
  const b = it.inst * 16;
  const nm = _nm;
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
  const det = a00 * nm[0] + a01 * nm[1] + a02 * nm[2];
  const sgn = det < 0 ? -1 : 1;
  for (let v = minV; v <= maxV; v++) {
    const s = v * 3;
    const x = d.pos[s];
    const y = d.pos[s + 1];
    const z = d.pos[s + 2];
    const o = at + v - minV;
    const px = a00 * x + a01 * y + a02 * z + m[b + 12];
    const py = a10 * x + a11 * y + a12 * z + m[b + 13];
    const pz = a20 * x + a21 * y + a22 * z + m[b + 14];
    positions[o * 3] = px;
    positions[o * 3 + 1] = py;
    positions[o * 3 + 2] = pz;
    if (min && max) {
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
  return det;
}
const _nm = new Float64Array(9);

/** Copy submesh `sb`'s indices (+ `base`; winding reversed for mirrored items) into `out` at `o`; new o. */
function copyIndices(
  src: Uint16Array | Uint32Array,
  sb: SubmeshInfo,
  base: number,
  flip: boolean,
  out: Uint16Array | Uint32Array,
  o: number,
): number {
  const end = sb.start + sb.count;
  if (flip)
    for (let k = sb.start; k < end; k += 3) {
      out[o++] = src[k] + base;
      out[o++] = src[k + 2] + base;
      out[o++] = src[k + 1] + base;
    }
  else for (let k = sb.start; k < end; k++) out[o++] = src[k] + base;
  return o;
}

/** Bounding radius for the game's LOD distances: mesh half diagonal × the instance's largest axis scale. */
export function lodRadius(p: PlacementInfo, i: number): number {
  const m = p.matrices;
  const o = i * 16;
  return (
    Math.hypot(...p.mesh.half) *
    Math.max(
      Math.hypot(m[o], m[o + 1], m[o + 2]),
      Math.hypot(m[o + 4], m[o + 5], m[o + 6]),
      Math.hypot(m[o + 8], m[o + 9], m[o + 10]),
    )
  );
}
