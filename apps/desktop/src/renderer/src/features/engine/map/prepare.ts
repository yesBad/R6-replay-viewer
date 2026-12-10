/**
 * MapScene geometry preparation (unit 98; pure CPU, no GL objects): everything the loader computes from the
 * manifest and the geometry buffers before it creates three.js objects. Runs on the renderer main thread
 * (time-sliced, `mapLoad: { worker: false }`) or in the map worker (map/mapPrep.worker.ts), and returns plain
 * objects and typed arrays only, so the result crosses the worker boundary by transfer.
 *
 * Steps (the order of the former single-pass loader, mapLoader.ts, so the output is the same): validate meshes
 * (index ranges per LOD / submesh, bounds from the data) → placements → breakable elements (unit 35) → batching
 * plan → instanced groups (per handedness) and their GPU attribute data → merged chunks → piece chunks → ray
 * items (the raycaster's TLAS input) and the BLAS triangles per mesh.
 */
import type { MapBreakable, MapMesh, MapSceneManifest } from '@r6/shared';
import {
  type AttributeData,
  analyzeMesh,
  attributeData,
  computeNormals,
  decodeFloats,
  f32At,
  type LodInfo,
  type MeshAnalysis,
  readIndex,
  viewBuffer,
} from './attributes';
import {
  type Category,
  categoryOf,
  chooseChunking,
  DEFAULT_PLAN,
  type DecodedMesh,
  det3,
  instanceAabb,
  type MergedChunkData,
  type MergeItem,
  type MeshShape,
  mergeItems,
  type PlacementInfo,
  type PlanOptions,
  planBatches,
  splitParts,
  validLodDistances,
} from './batching';
import { type BreakableIndex, buildBreakableIndex, placementIsProcedural } from './batchingBreakables';
import { type SharedVertices, shareChunkVertices } from './chunkShare';
import { type BlasGeometry, type PackedRayItems, packRayItems, type RayItem } from './raycast';

/** Grid cell for piece chunks (m). */
const PIECE_CELL = 32;

export interface PrepInput {
  manifest: Pick<MapSceneManifest, 'meshes' | 'placements' | 'cells' | 'bounds'> & {
    breakables?: MapBreakable[];
  };
  /** Material id → canonical (de-duplicated) id. */
  canon: Map<number, number>;
  /** Canonical material ids drawn with blending (materials.ts `materialInfo().blend`). */
  blend: Set<number>;
  /** Material ids that read as glass for derived breakables (blend, or a glass hint). */
  glass: Set<number>;
  plan?: Partial<PlanOptions>;
  /** Merged draw budget (default 700). */
  mergedDrawBudget?: number;
  /** Per-item LODs in merged chunks (mapLoadTuning.chunkItemLods). */
  chunkItemLods: boolean;
  /** Unit 116: a material's merged chunks share one vertex array (mapLoadTuning.chunkShare, ./chunkShare.ts). */
  chunkShare?: boolean;
  /**
   * Unit 135: placement groups the round does not draw (optional map layers it leaves off, ./roundLayers.ts).
   * They are left out like empty groups, and so are the breakable objects they hold.
   */
  skipPlacements?: number[];
}

/** A mesh drawn through instanced groups: its GPU attributes (native format) and LOD / submesh ranges. */
export interface PreparedMeshGpu {
  id: number;
  attrs: { position: AttributeData; normal: AttributeData; uv?: AttributeData; color?: AttributeData };
  index: Uint16Array | Uint32Array;
  lods: LodInfo[];
  center: [number, number, number];
  half: [number, number, number];
}

/** One instanced group (a placement's instances of one handedness), without its GL objects. */
export interface PreparedGroup {
  placement: number;
  category: Category;
  mesh: number;
  mirrored: boolean;
  count: number;
  /** Canonical material per mesh slot (-1 = fallback). */
  materials: number[];
  matrices: Float32Array;
  spheres: Float32Array;
  minZ: Float32Array;
  sphere: [number, number, number, number];
  groupMinZ: number;
  cell: number;
  /** Object-local bounds (mirrored groups sit under diag(-1,1,1)): sphere (xyz r) and box (min xyz, max xyz). */
  localSphere: [number, number, number, number];
  localBox: [number, number, number, number, number, number];
  lodR?: Float32Array;
  /** The game's LOD switch distances per LOD (Infinity for the last) when the placement has them. */
  lodGame?: number[];
  elems?: Int32Array;
}

export interface PreparedChunk {
  data: MergedChunkData;
  /** Index into `cells` (-1 = none). */
  cell: number;
  pieces: boolean;
  procedural: boolean;
  openEdges?: number;
}

export interface PreparedGeometry {
  meshCount: number;
  placementCount: number;
  instanceCount: number;
  instancedTris: number;
  uniqueTris: number;
  dropped: number;
  duplicateTris: number;
  chunking: { mode: 'manifest' | 'grid' | 'mixed'; cellSize: number; draws: number };
  cells: { min: [number, number, number]; max: [number, number, number]; visible: boolean }[];
  /** Meshes used by instanced groups, by id. */
  gpuMeshes: Map<number, PreparedMeshGpu>;
  groups: PreparedGroup[];
  /** Merged chunks then piece chunks, in draw-creation order. */
  chunks: PreparedChunk[];
  /** Unit 116: shared vertex arrays of the chunks with `data.share` (./chunkShare.ts). */
  shared?: SharedVertices[];
  mergedTris: number;
  pieceChunks: number;
  breakables: {
    index: BreakableIndex;
    elemBox: Float32Array;
    elemVisible: Uint8Array;
    elemInstanced: Uint8Array;
    /** Placement indices of breakable placements. */
    placements: number[];
  };
  ray: { items: PackedRayItems; boxes: Float32Array };
  /** Replay-frame bounds of non-backdrop content (min xyz, max xyz); null when empty. */
  coreBounds: [number, number, number, number, number, number] | null;
  /** Main-thread time of each step (ms), as the loader's `phases`. */
  phases: Record<string, number>;
}

/** Main-thread / worker state kept after `prepareGeometry` for the BLAS triangles (lazy or worker-built). */
export interface PrepState {
  prepared: Map<number, { src: MapMesh; analysis: MeshAnalysis; index: Uint16Array | Uint32Array }>;
  buffers: readonly ArrayBuffer[];
  /** Mesh → slots that are blend in every placement (excluded from rays). */
  blendOnly: Map<number, Set<number>>;
}

export interface PrepHooks {
  /** Yields between items (main thread: a 12 ms slicer; throws AbortError). */
  step?(): Promise<void>;
  onProgress?(phase: 'merge', done: number, total: number): void;
}

/**
 * Unit 135: the manifest with the skipped placement groups emptied (count 0: indices stay, nothing is drawn or
 * raycast) and the breakable objects whose intact visuals all sit in them dropped.
 */
export function withoutPlacements(
  manifest: PrepInput['manifest'],
  skip: readonly number[] | undefined,
): PrepInput['manifest'] {
  if (!skip?.length) return manifest;
  const off = new Set(skip);
  const placements = (manifest.placements ?? []).map((p, i) => (off.has(i) ? { ...p, count: 0 } : p));
  const breakables = manifest.breakables?.filter((b) => {
    const pairs = Array.isArray(b?.intact) ? b.intact : [];
    for (let k = 0; k + 1 < pairs.length; k += 2) if (!off.has(pairs[k])) return true;
    return pairs.length === 0;
  });
  return { ...manifest, placements, ...(manifest.breakables ? { breakables } : {}) };
}

/** Prepare the scene's geometry from the fetched buffers (see the file comment). */
export async function prepareGeometry(
  input: PrepInput,
  buffers: readonly ArrayBuffer[],
  hooks: PrepHooks = {},
): Promise<{ geometry: PreparedGeometry; state: PrepState }> {
  const step = hooks.step ?? (async () => {});
  const { canon } = input;
  const manifest = withoutPlacements(input.manifest, input.skipPlacements);
  const meshes = manifest.meshes ?? [];
  const placementsSrc = manifest.placements ?? [];
  const phases: Record<string, number> = {};
  let tf = performance.now();
  const mark = (name: string) => {
    phases[name] = Math.round(performance.now() - tf);
    tf = performance.now();
  };

  // ── meshes ──
  interface Prepared {
    src: MapMesh;
    shape: MeshShape;
    analysis: MeshAnalysis;
    index: Uint16Array | Uint32Array;
  }
  const prepared = new Map<number, Prepared>();
  let dropped = 0;
  for (const m of meshes) {
    await step();
    try {
      const index = readIndex(buffers, m);
      const analysis = analyzeMesh(m, index);
      dropped += analysis.dropped;
      if (!analysis.lods[0]?.submeshes.length) continue;
      // bounds from the data itself (culling must never trust a stale manifest box)
      const pos =
        m.attributes.position.format === 'f32x3'
          ? f32At(
              viewBuffer(buffers, m.attributes.position.view, m.vertexCount * 12, `mesh ${m.id} position`),
              m.attributes.position.view.byteOffset,
              m.vertexCount * 3,
            )
          : decodeFloats(buffers, m.attributes.position, m.vertexCount, 3, `mesh ${m.id} position`);
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < pos.length; i += 3) {
        for (let a = 0; a < 3; a++) {
          const v = pos[i + a];
          if (v < lo[a]) lo[a] = v;
          if (v > hi[a]) hi[a] = v;
        }
      }
      if (!(lo[0] <= hi[0] && lo[1] <= hi[1] && lo[2] <= hi[2])) continue;
      const center: [number, number, number] = [
        (lo[0] + hi[0]) / 2,
        (lo[1] + hi[1]) / 2,
        (lo[2] + hi[2]) / 2,
      ];
      const half: [number, number, number] = [(hi[0] - lo[0]) / 2, (hi[1] - lo[1]) / 2, (hi[2] - lo[2]) / 2];
      prepared.set(m.id, {
        src: m,
        index,
        analysis,
        shape: { id: m.id, lods: analysis.lods, lod0Tris: analysis.lods[0].tris, center, half },
      });
    } catch (e) {
      dropped++;
      console.warn(`[map] mesh ${m.id} skipped:`, e instanceof Error ? e.message : e);
    }
  }
  mark('meshes');

  // ── placements ──
  const infos: PlacementInfo[] = [];
  let instanceCount = 0;
  let instancedTris = 0;
  for (let pi = 0; pi < placementsSrc.length; pi++) {
    const p = placementsSrc[pi];
    const pm = prepared.get(p.mesh);
    if (!pm || !(p.count > 0)) continue;
    let matrices: Float32Array;
    try {
      const buf = viewBuffer(buffers, p.instances, p.count * 64, `placement ${pi} instances`);
      // own copy: the raycaster keeps these for the map's lifetime, the fetched buffers must not live on
      matrices = f32At(buf, p.instances.byteOffset, p.count * 16).slice();
    } catch (e) {
      console.warn(`[map]`, e instanceof Error ? e.message : e);
      continue;
    }
    const slots = Math.max(1, ...pm.analysis.lods.flatMap((l) => l.submeshes.map((s) => s.slot + 1)));
    const materials = Array.from({ length: slots }, (_, s) => {
      const id = p.materials?.[s];
      return id !== undefined && canon.has(id) ? (canon.get(id) as number) : -1;
    });
    infos.push({
      index: pi,
      mesh: pm.shape,
      matrices,
      count: p.count,
      category: categoryOf(p.kind),
      materials,
      cell: typeof p.cell === 'number' ? p.cell : undefined,
      lodDistances: validLodDistances(p.lodDistances, pm.analysis.lods.length),
    });
    instanceCount += p.count;
    instancedTris += p.count * pm.shape.lod0Tris;
  }

  // ── breakables: objects → elements (unit 35) ──
  const infoByIndex = new Map(infos.map((p) => [p.index, p]));
  const bbox = new Float32Array(6);
  const index = buildBreakableIndex(
    manifest,
    (pg, inst) => {
      const p = infoByIndex.get(pg);
      if (!p || inst >= p.count) return null;
      instanceAabb(p, inst, bbox);
      return {
        min: [bbox[0] - bbox[3], bbox[1] - bbox[4], bbox[2] - bbox[5]],
        max: [bbox[0] + bbox[3], bbox[1] + bbox[4], bbox[2] + bbox[5]],
      };
    },
    (id) => input.glass.has(id),
  );
  const elemCount = index.elemCount;
  const elemBox = new Float32Array(elemCount * 6);
  const elemVisible = new Uint8Array(elemCount);
  const elemInstanced = new Uint8Array(elemCount);
  for (let e = 0; e < elemCount; e++) {
    const p = infoByIndex.get(index.elemPlacement[e]);
    if (p) instanceAabb(p, index.elemInstance[e], elemBox, e * 6);
    elemVisible[e] = index.elemPiece[e] < 0 ? 1 : 0;
  }
  for (let k = infos.length - 1; k >= 0; k--) {
    const p = infos[k];
    const elems = index.byPlacement.get(p.index);
    if (index.fragmentPlacements.has(p.index)) {
      // pieces: only the ones an object references are ever drawn
      if (!elems?.some((e) => e >= 0)) {
        instanceCount -= p.count;
        instancedTris -= p.count * p.mesh.lod0Tris;
        infos.splice(k, 1);
        continue;
      }
      p.fragment = true;
    }
    if (elems?.some((e) => e >= 0)) {
      p.elems = elems;
      p.category = 'breakable';
      p.procedural = placementIsProcedural(index, p.index);
    }
  }

  // ── plan ──
  const plan = planBatches(infos, { ...DEFAULT_PLAN, ...input.plan });

  // cells: manifest cells first (by id), merge-grid cells appended later
  const cells: PreparedGeometry['cells'] = [];
  const cellIndexById = new Map<number, number>();
  for (const c of manifest.cells ?? []) {
    if (!c?.bounds) continue;
    cellIndexById.set(c.id, cells.length);
    cells.push({ min: [...c.bounds.min], max: [...c.bounds.max], visible: true });
  }
  const growCell = (ci: number, min: ArrayLike<number>, max: ArrayLike<number>) => {
    const c = cells[ci];
    if (!c) return;
    for (let a = 0; a < 3; a++) {
      c.min[a] = Math.min(c.min[a], min[a]);
      c.max[a] = Math.max(c.max[a], max[a]);
    }
  };

  // decoded float attributes per mesh (merging, missing normals); cleared after the merge
  const decodedCache = new Map<number, DecodedMesh>();
  const decode = (shape: MeshShape): DecodedMesh => {
    let d = decodedCache.get(shape.id);
    if (d) return d;
    const pm = prepared.get(shape.id) as Prepared;
    const m = pm.src;
    const pos = decodeFloats(buffers, m.attributes.position, m.vertexCount, 3, `mesh ${m.id} position`);
    let nrm: Float32Array | null = null;
    let uv: Float32Array | null = null;
    try {
      if (m.attributes.normal) nrm = decodeFloats(buffers, m.attributes.normal, m.vertexCount, 3, 'normal');
    } catch {
      nrm = null;
    }
    try {
      if (m.attributes.uv0) uv = decodeFloats(buffers, m.attributes.uv0, m.vertexCount, 2, 'uv');
    } catch {
      uv = null;
    }
    let col: Uint8Array | null = null;
    try {
      if (m.attributes.color) {
        const a = attributeData(buffers, m.attributes.color, m.vertexCount, `mesh ${m.id} color`);
        col = a.array instanceof Uint8Array ? a.array.slice() : null;
      }
    } catch {
      col = null;
    }
    d = { pos, nrm: nrm ?? computeNormals(pos, pm.index), uv, col, index: pm.index };
    decodedCache.set(shape.id, d);
    return d;
  };

  // ── instanced groups ──
  const gpuMeshes = new Map<number, PreparedMeshGpu>();
  const gpuMesh = (pm: Prepared): PreparedMeshGpu => {
    let g = gpuMeshes.get(pm.src.id);
    if (g) return g;
    const m = pm.src;
    const position = attributeData(buffers, m.attributes.position, m.vertexCount, `mesh ${m.id} position`);
    let normal: AttributeData | undefined;
    try {
      if (m.attributes.normal)
        normal = attributeData(buffers, m.attributes.normal, m.vertexCount, `mesh ${m.id} normal`);
    } catch {
      /* computed below */
    }
    normal ??= { array: decode(pm.shape).nrm, itemSize: 3, normalized: false };
    let uv: AttributeData | undefined;
    try {
      if (m.attributes.uv0) uv = attributeData(buffers, m.attributes.uv0, m.vertexCount, `mesh ${m.id} uv`);
    } catch {
      /* untextured */
    }
    let color: AttributeData | undefined;
    try {
      // vertex paint (unit 37): layered materials blend layer 2 by it; absent = the shader default
      if (m.attributes.color)
        color = attributeData(buffers, m.attributes.color, m.vertexCount, `mesh ${m.id} color`);
    } catch {
      /* no paint */
    }
    const attrs: PreparedMeshGpu['attrs'] = { position, normal };
    if (uv) attrs.uv = uv;
    if (color) attrs.color = color;
    g = {
      id: m.id,
      attrs,
      index: pm.index,
      lods: pm.analysis.lods,
      center: pm.shape.center,
      half: pm.shape.half,
    };
    gpuMeshes.set(m.id, g);
    return g;
  };

  const groups: PreparedGroup[] = [];
  const box = new Float32Array(6);
  for (const p of plan.instanced) {
    await step();
    const pm = prepared.get(p.mesh.id) as Prepared;
    gpuMesh(pm);
    // split by handedness: mirrored instances render through a mirrored parent so winding stays right
    const pos: number[] = [];
    const neg: number[] = [];
    for (let i = 0; i < p.count; i++) (det3(p.matrices, i * 16) < 0 ? neg : pos).push(i);
    for (const [list, mirrored] of [
      [pos, false],
      [neg, true],
    ] as const) {
      if (!list.length) continue;
      const n = list.length;
      const mats = new Float32Array(n * 16);
      const spheres = new Float32Array(n * 4);
      const minZ = new Float32Array(n);
      const gmin = [Infinity, Infinity, Infinity];
      const gmax = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < n; k++) {
        const i = list[k];
        for (let e = 0; e < 16; e++) mats[k * 16 + e] = p.matrices[i * 16 + e];
        if (mirrored) for (const e of [0, 4, 8, 12]) mats[k * 16 + e] = -mats[k * 16 + e]; // diag(-1,1,1)·M
        instanceAabb(p, i, box);
        spheres[k * 4] = box[0];
        spheres[k * 4 + 1] = box[1];
        spheres[k * 4 + 2] = box[2];
        spheres[k * 4 + 3] = Math.hypot(box[3], box[4], box[5]);
        minZ[k] = box[2] - box[5];
        for (let a = 0; a < 3; a++) {
          gmin[a] = Math.min(gmin[a], box[a] - box[3 + a]);
          gmax[a] = Math.max(gmax[a], box[a] + box[3 + a]);
        }
      }
      const gc = [(gmin[0] + gmax[0]) / 2, (gmin[1] + gmax[1]) / 2, (gmin[2] + gmax[2]) / 2] as const;
      const gr = Math.hypot(gmax[0] - gc[0], gmax[1] - gc[1], gmax[2] - gc[2]);
      const cell = p.cell !== undefined ? (cellIndexById.get(p.cell) ?? -1) : -1;
      if (cell >= 0) growCell(cell, gmin, gmax);
      // the game's LOD distances are in bounding radii: mesh half diagonal × the instance's largest scale
      const ld = p.lodDistances;
      let lodR: Float32Array | undefined;
      if (ld) {
        lodR = new Float32Array(n);
        const hd = Math.hypot(...p.mesh.half);
        for (let k = 0; k < n; k++) {
          const o = list[k] * 16;
          const m = p.matrices;
          lodR[k] =
            hd *
            Math.max(
              Math.hypot(m[o], m[o + 1], m[o + 2]),
              Math.hypot(m[o + 4], m[o + 5], m[o + 6]),
              Math.hypot(m[o + 8], m[o + 9], m[o + 10]),
            );
        }
      }
      const nLods = pm.analysis.lods.length;
      const g: PreparedGroup = {
        placement: p.index,
        category: p.category,
        mesh: p.mesh.id,
        mirrored,
        count: n,
        materials: p.materials,
        matrices: mats,
        spheres,
        minZ,
        sphere: [gc[0], gc[1], gc[2], gr],
        groupMinZ: gmin[2],
        cell,
        // object-local bounds (three sorts transparents by them): mirrored meshes sit under diag(-1,1,1)
        localSphere: [mirrored ? -gc[0] : gc[0], gc[1], gc[2], gr],
        localBox: [
          mirrored ? -gmax[0] : gmin[0],
          gmin[1],
          gmin[2],
          mirrored ? -gmin[0] : gmax[0],
          gmax[1],
          gmax[2],
        ],
      };
      if (lodR) g.lodR = lodR;
      if (ld)
        g.lodGame = pm.analysis.lods.map((_, li) => (li < nLods - 1 ? ld[li] : Number.POSITIVE_INFINITY));
      const pe = p.elems;
      if (pe) {
        g.elems = Int32Array.from(list, (i) => pe[i]);
        for (const e of g.elems) if (e >= 0) elemInstanced[e] = 1;
      }
      groups.push(g);
    }
  }
  mark('instanced');

  // ── merged chunks ──
  const chunking = chooseChunking(plan.merged, input.mergedDrawBudget ?? 700);
  const chunks: PreparedChunk[] = [];
  const gridCells = new Map<number, number>(); // grid cell → index in `cells`
  let mergedTris = 0;
  let done = 0;
  for (const [key, g] of chunking.groups) {
    for (const [part, items] of splitParts(g.items).entries()) {
      await step();
      const meta = { material: g.material, category: g.category, cell: g.cell };
      const data: MergedChunkData = mergeItems(`${key}#${part}`, meta, items, decode, input.chunkItemLods);
      let cell: number;
      if (chunking.mode === 'manifest') cell = cellIndexById.get(g.cell) ?? -1;
      else {
        cell = gridCells.get(g.cell) ?? -1;
        if (cell < 0) {
          cell = cells.length;
          gridCells.set(g.cell, cell);
          cells.push({ min: [...data.min], max: [...data.max], visible: true });
        }
      }
      if (cell >= 0) growCell(cell, data.min, data.max);
      const c: PreparedChunk = { data, cell, pieces: false, procedural: !!g.procedural };
      const oe = chunkOpenEdges(items, meshes);
      if (oe !== undefined) c.openEdges = oe;
      chunks.push(c);
      mergedTris += data.tris;
    }
    hooks.onProgress?.('merge', ++done, chunking.groups.size);
  }
  // unit 116: one vertex array per material's chunks (destruction chunks keep their own: their material changes)
  const shared = input.chunkShare
    ? shareChunkVertices(
        chunks.map((c) => c.data),
        (i) => !chunks[i].procedural && chunks[i].data.category !== 'breakable',
      )
    : [];

  // ── piece chunks: pre-fractured pieces per (material, grid cell), hidden until broken ──
  const pieceGroups = new Map<string, { material: number; items: MergeItem[] }>();
  for (const p of plan.pieces) {
    const pe = p.elems;
    if (!pe) continue;
    for (let i = 0; i < p.count; i++) {
      const e = pe[i];
      if (e < 0) continue;
      const cellKey = `${Math.floor(elemBox[e * 6] / PIECE_CELL)},${Math.floor(elemBox[e * 6 + 1] / PIECE_CELL)}`;
      for (const sub of p.mesh.lods[0].submeshes) {
        const material = p.materials[sub.slot] ?? -1;
        const key = `${material}|${cellKey}`;
        let pg = pieceGroups.get(key);
        if (!pg) {
          pg = { material, items: [] };
          pieceGroups.set(key, pg);
        }
        pg.items.push({ p, inst: i, sub, material });
      }
    }
  }
  let pieceChunks = 0;
  for (const [key, pg] of pieceGroups) {
    for (const [part, items] of splitParts(pg.items).entries()) {
      await step();
      const meta = { material: pg.material, category: 'breakable' as const, cell: -1 };
      const data = mergeItems(`piece:${key}#${part}`, meta, items, decode);
      if (!data.elems || !data.elemIds) continue;
      chunks.push({ data, cell: -1, pieces: true, procedural: false });
      pieceChunks++;
    }
  }
  decodedCache.clear();
  mark('merge');

  // ── raycast items (all instances, independent of batching) ──
  const blendOnly = new Map<number, Set<number>>(); // mesh → slots that are blend in every placement
  {
    const seen = new Map<number, Map<number, boolean>>();
    for (const p of infos) {
      let s = seen.get(p.mesh.id);
      if (!s) {
        s = new Map();
        seen.set(p.mesh.id, s);
      }
      p.materials.forEach((mid, slot) => {
        const isBlend = input.blend.has(mid);
        s.set(slot, (s.get(slot) ?? true) && isBlend);
      });
    }
    for (const [mesh, s] of seen) blendOnly.set(mesh, new Set([...s].filter(([, b]) => b).map(([k]) => k)));
  }
  const rayItems: RayItem[] = [];
  const rayBoxes: number[] = [];
  for (const p of infos) {
    if (p.fragment) continue; // debris never blocks rays
    for (let i = 0; i < p.count; i++) {
      instanceAabb(p, i, box);
      const item: RayItem = { mesh: p.mesh.id, placement: p.index, matrices: p.matrices, offset: i * 16 };
      const e = p.elems?.[i] ?? -1;
      if (e >= 0) item.elem = e;
      rayItems.push(item);
      rayBoxes.push(
        box[0] - box[3],
        box[1] - box[4],
        box[2] - box[5],
        box[0] + box[3],
        box[1] + box[4],
        box[2] + box[5],
      );
    }
  }
  const breakablePlacements = infos.filter((p) => p.category === 'breakable').map((p) => p.index);

  let coreBounds: PreparedGeometry['coreBounds'] = null;
  {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const p of infos) {
      if (p.category === 'backdrop') continue;
      for (let i = 0; i < p.count; i++) {
        instanceAabb(p, i, box);
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], box[a] - box[3 + a]);
          hi[a] = Math.max(hi[a], box[a] + box[3 + a]);
        }
      }
    }
    if (lo[0] <= hi[0] && lo[1] <= hi[1] && lo[2] <= hi[2])
      coreBounds = [lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]];
  }
  let uniqueTris = 0;
  for (const pm of prepared.values()) uniqueTris += pm.shape.lod0Tris;
  mark('rayItems');

  return {
    geometry: {
      meshCount: prepared.size,
      placementCount: infos.length,
      instanceCount,
      instancedTris,
      uniqueTris,
      dropped,
      duplicateTris: plan.duplicateTris,
      chunking: { mode: chunking.mode, cellSize: chunking.cellSize, draws: chunking.draws },
      cells,
      gpuMeshes,
      groups,
      chunks,
      ...(shared.length ? { shared } : {}),
      mergedTris,
      pieceChunks,
      breakables: { index, elemBox, elemVisible, elemInstanced, placements: breakablePlacements },
      ray: { items: packRayItems(rayItems), boxes: Float32Array.from(rayBoxes) },
      coreBounds,
      phases,
    },
    state: { prepared, buffers, blendOnly },
  };
}

/** A mesh's BLAS triangles: LOD0 positions and the indices of its non-blend-only LOD0 submeshes. */
export function blasGeometry(state: PrepState, meshId: number): BlasGeometry | null {
  const pm = state.prepared.get(meshId);
  if (!pm) return null;
  const skip = state.blendOnly.get(meshId) ?? new Set<number>();
  const subs = pm.analysis.lods[0].submeshes.filter((s) => !skip.has(s.slot));
  const n = subs.reduce((a, s) => a + s.count, 0);
  if (!n) return null;
  const idx = new Uint32Array(n);
  let o = 0;
  for (const s of subs) for (let k = s.start; k < s.start + s.count; k++) idx[o++] = pm.index[k];
  const m = pm.src;
  const position = decodeFloats(
    state.buffers,
    m.attributes.position,
    m.vertexCount,
    3,
    `mesh ${m.id} position`,
  );
  return { position, index: idx };
}

/** Unique mesh ids of the ray items, in first-use order. */
export function rayMeshes(items: PackedRayItems): number[] {
  return [...new Set(items.mesh)];
}

/**
 * Triangle-weighted MapMesh.openEdges of a merged chunk's parts (undefined if any part lacks it: scene
 * built before the field existed).
 */
export function chunkOpenEdges(items: readonly MergeItem[], meshes: readonly MapMesh[]): number | undefined {
  let sum = 0;
  let tris = 0;
  for (const it of items) {
    const o = meshes[it.p.mesh.id]?.openEdges;
    if (o === undefined) return undefined;
    const t = it.sub.count / 3;
    sum += o * t;
    tris += t;
  }
  return tris > 0 ? sum / tris : undefined;
}
