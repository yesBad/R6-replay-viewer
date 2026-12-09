/**
 * MapScene → three.js (unit 24).
 *
 * Pipeline: parallel fetch (buffers + used textures, bounded concurrency) → validate meshes (index
 * ranges per LOD/submesh) → de-duplicate materials → batching plan (instanced vs per-material merged,
 * adaptive culling cells) → GPU objects → raycast structure (instance AABB tree + per-mesh MeshBVH).
 *
 * The returned group lives in the REPLAY frame (add it under ctx.world). Per frame, call
 * `handle.culler.update(...)` after the camera has been positioned (the map system does this).
 *
 * Conventions: UVs are used as stored with flipY = false textures (v = 0 = first row of texture data,
 * D3D/glTF — unit 12). Instance matrices are column-major mesh → replay world.
 *
 * Breakables (unit 35): every breakable object's visual instances and pre-fractured pieces become
 * **elements** with their own id (map/batchingBreakables.ts). Merged breakable chunks carry a per-vertex
 * element id; the chunks a round touches render with destruction variants of their materials
 * (features/destruction/shader.ts; the others keep the plain material, at no cost), so one object can be
 * hidden, cut or swapped for its pieces from a state texture; instanced breakables are
 * hidden per instance by the culler. Pieces go into their own piece chunks, hidden until something
 * breaks. The handle's `destruction` (also `root.userData.breakables`) is what the destruction system
 * drives.
 */
import type { MapMaterial, MapMesh, MapSceneManifest } from '@r6/shared';
import * as THREE from 'three';
import { DestructionGpu, ELEM_MODE } from '../destruction/shader';
import {
  analyzeMesh,
  computeNormals,
  decodeFloats,
  f32At,
  gpuAttribute,
  type MeshAnalysis,
  readIndex,
  viewBuffer,
} from './map/attributes';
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
} from './map/batching';
import { type BreakableIndex, buildBreakableIndex, placementIsProcedural } from './map/batchingBreakables';
import {
  type CellRt,
  type ChunkRt,
  chunkLod,
  type InstancedGroupRt,
  type LodRt,
  MapCuller,
} from './map/culling';
import { addPrepass } from './map/foliagePrepass';
import {
  buildMapMaterial,
  fallbackMaterial,
  materialInfo,
  materialKey,
  materialTextureIds,
} from './map/materials';
import { MapRaycaster, type RayItem } from './map/raycast';
import {
  type BuiltTexture,
  buildMapTexture,
  detectTextureCaps,
  releaseAfterUpload,
  type TextureCaps,
  type TexturePath,
} from './map/textures';
import { mapLoadTuning } from './mapTuning';
import { skipTopMips } from './textureBudget';

export interface MapLoadOptions {
  baseUrl: string;
  renderer: THREE.WebGLRenderer;
  showBreakables?: boolean;
  signal?: AbortSignal;
  /** Byte source for manifest-relative uris (default: fetch(baseUrl + uri)). */
  fetchBytes?(uri: string, signal?: AbortSignal): Promise<ArrayBuffer>;
  /** Max in-flight texture fetch/decodes (default 12). */
  concurrency?: number;
  /** Anisotropic filtering level (clamped to the GPU max; default 8). */
  anisotropy?: number;
  /** Skip mips larger than this many pixels on their longest side (default: keep all). */
  maxTextureSize?: number;
  /** Unit 107: top mip levels to skip on top of `maxTextureSize` (Reduced texture memory; ./textureBudget.ts). */
  mipSkip?: number;
  /** Decode BCn on the CPU even when the GPU supports it (fallback verification). */
  forceCpuTextures?: boolean;
  /** MSAA is on (alpha-to-coverage for cut-outs; default true). */
  msaa?: boolean;
  /** Merged draw budget (default 700) and instancing plan overrides. */
  mergedDrawBudget?: number;
  plan?: Partial<PlanOptions>;
  /** Upload textures during the load (default true; avoids a first-frame upload stall). */
  uploadTextures?: boolean;
  /** AO approximation strength (quality preset; default 1). */
  aoStrength?: number;
  onProgress?(p: { phase: string; done: number; total: number }): void;
}

export interface MapLoadResult {
  root: THREE.Group;
  meshCount: number;
  instanceCount: number;
  dispose(): void;
}

export interface MapSceneStats {
  meshes: number;
  placements: number;
  instances: number;
  /** LOD0 triangles over all instances. */
  instancedTris: number;
  uniqueTris: number;
  materials: number;
  materialsDeduped: number;
  textures: Record<TexturePath | 'failed', number>;
  textureBytes: number;
  instancedGroups: number;
  instancedMeshes: number;
  mergedChunks: number;
  mergedTris: number;
  duplicateTris: number;
  chunking: { mode: 'manifest' | 'grid' | 'mixed'; cellSize: number; draws: number };
  droppedSubmeshes: number;
  cells: number;
  loadMs: number;
  phases: Record<string, number>;
  breakables: {
    source: BreakableIndex['source'];
    objects: number;
    procedural: number;
    elements: number;
    pieces: number;
    /** Intact elements drawn from merged chunks (shader path) / instanced groups (culler path). */
    mergedElements: number;
    instancedElements: number;
    destructionChunks: number;
    pieceChunks: number;
    issues: BreakableIndex['issues'];
  };
}

/** Runtime view of the map's breakables (driven by features/destruction). */
export interface MapBreakables {
  index: BreakableIndex;
  gpu: DestructionGpu;
  /** Per element: world AABB centre (3) + half extents (3). */
  elemBox: Float32Array;
  /** Per element: 1 = drawn (culler + raycast view of the state). */
  visible: Uint8Array;
  /** Elements drawn through the culler (instanced groups): no holes or debris motion there. */
  instanced: Uint8Array;
  /**
   * Merged chunks holding elements (`pieces`: piece chunks, hidden until something breaks). `base` is
   * the plain map material: intact chunks draw with it until a round touches one of their objects.
   */
  chunks: { rt: ChunkRt; elems: number[]; pieces: boolean; base: THREE.Material; procedural: boolean }[];
  culler: MapCuller;
  raycaster: MapRaycaster;
}

/** Loaded scene with its runtime (culling, raycasts, toggles). */
export interface MapSceneHandle extends MapLoadResult {
  manifest: MapSceneManifest;
  stats: MapSceneStats;
  culler: MapCuller;
  raycaster: MapRaycaster;
  /** Placement indices of breakables (raycasts skip them while hidden). */
  breakables: number[];
  /** Replay-frame bounds of non-backdrop content (lighting / shadow fit). */
  coreBounds: THREE.Box3;
  empty: boolean;
  /** Breakable objects / elements and their GPU state (unit 35). */
  destruction: MapBreakables;
}

/** Extra bounds around piece chunks for debris flight (m): sideways, and down to the floor below. */
const PIECE_REACH = { side: 5, down: 8 };
/** Grid cell for piece chunks (m). */
const PIECE_CELL = 32;

const yieldNow = () => new Promise<void>((r) => setTimeout(r, 0));

/** Yields to the event loop when more than `ms` passed since the last yield. */
function slicer(ms: number, signal?: AbortSignal) {
  let t = performance.now();
  return async () => {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (performance.now() - t < ms) return;
    await yieldNow();
    t = performance.now();
  };
}

/**
 * `onUpload` callback: drop the CPU copy of a static vertex/index attribute once it is on the GPU (the
 * map system reloads the whole scene after a context loss, so nothing re-uploads these).
 */
function releaseArray(this: THREE.BufferAttribute): void {
  (this as unknown as { array: ArrayLike<number> | null }).array = null;
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const it = items[next++];
      await fn(it);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
}

interface PreparedMesh {
  src: MapMesh;
  shape: MeshShape;
  analysis: MeshAnalysis;
  index: Uint16Array | Uint32Array;
  /** GPU attributes, created on first instanced use. */
  attrs?: Record<string, THREE.BufferAttribute>;
  /** Geometries per [lod][submesh] (shared attributes, own draw range). */
  geoms?: THREE.BufferGeometry[][];
}

function capMips<T extends { mips: { width: number; height: number }[] }>(t: T, cap?: number): T {
  if (!cap || t.mips.length < 2) return t;
  let k = 0;
  while (k < t.mips.length - 1 && Math.max(t.mips[k].width, t.mips[k].height) > cap) k++;
  if (k === 0) return t;
  const mips = t.mips.slice(k);
  return { ...t, mips, width: mips[0].width, height: mips[0].height };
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

/** Load a MapScene into a new Group (replay frame; add it under ctx.world). */
export async function loadMapSceneGroup(
  manifest: MapSceneManifest,
  opts: MapLoadOptions,
): Promise<MapSceneHandle> {
  const t0 = performance.now();
  const phases: Record<string, number> = {};
  const mark = (name: string, since: number) => {
    phases[name] = Math.round(performance.now() - since);
    return performance.now();
  };
  const { renderer, signal } = opts;
  const fetchBytes =
    opts.fetchBytes ??
    (async (uri: string, s?: AbortSignal) => {
      const res = await fetch(opts.baseUrl + uri, { signal: s });
      if (!res.ok) throw new Error(`fetch ${uri}: ${res.status}`);
      return res.arrayBuffer();
    });
  const step = slicer(12, signal);
  const progress = (phase: string, done: number, total: number) => opts.onProgress?.({ phase, done, total });
  if (manifest?.format !== 'r6-mapscene') throw new Error(`not an r6-mapscene manifest`);
  const meshes = manifest.meshes ?? [];
  const placementsSrc = manifest.placements ?? [];
  const materialsSrc = manifest.materials ?? [];
  const texturesSrc = manifest.textures ?? [];

  // ── materials (dedupe) + used textures ──
  const canon = new Map<number, number>(); // material id → canonical id
  const byKey = new Map<string, number>();
  const matById = new Map<number, MapMaterial>();
  for (const m of materialsSrc) {
    matById.set(m.id, m);
    const k = materialKey(m);
    const c = byKey.get(k);
    if (c === undefined) {
      byKey.set(k, m.id);
      canon.set(m.id, m.id);
    } else canon.set(m.id, c);
  }
  const usedTex = new Set<number>();
  for (const id of new Set(canon.values())) {
    const m = matById.get(id) as MapMaterial;
    // every texture the material reads (unit 37: layer 2, height, tint / emissive masks, detail normal)
    for (const t of materialTextureIds(m)) usedTex.add(t);
  }

  // ── parallel fetch: buffers + textures ──
  let tf = performance.now();
  const caps: TextureCaps = detectTextureCaps(renderer);
  const texStats: MapSceneStats['textures'] = { gpu: 0, 'cpu-wasm': 0, 'cpu-ts': 0, raw: 0, failed: 0 };
  const textures = new Map<number, THREE.Texture>();
  const materials = new Map<number, THREE.MeshStandardMaterial>();
  const fallback = fallbackMaterial();
  const root = new THREE.Group();
  root.name = 'mapscene';
  root.userData.mapScene = true;
  /** Set once disposed: texture decodes still in flight dispose their result instead of keeping it. */
  let dead = false;
  let gpu: DestructionGpu | null = null;
  /** Free everything built so far (unload / abort / failure). */
  const disposeAll = () => {
    dead = true;
    const geoms = new Set<THREE.BufferGeometry>();
    root.traverse((ob) => {
      const mesh = ob as THREE.Mesh;
      if (mesh.isMesh) geoms.add(mesh.geometry);
      // the instanceMatrix GPU buffer is only freed through the InstancedMesh 'dispose' event
      if ((ob as THREE.InstancedMesh).isInstancedMesh) (ob as THREE.InstancedMesh).dispose();
    });
    for (const g of geoms) g.dispose();
    for (const m of materials.values()) m.dispose();
    for (const t of textures.values()) t.dispose();
    fallback.dispose();
    gpu?.dispose();
    root.clear();
  };
  let textureBytes = 0;
  const texList = texturesSrc.filter((t) => usedTex.has(t.id));
  let texDone = 0;
  const canUpload = opts.uploadTextures !== false && typeof renderer.initTexture === 'function';
  const texturesP = pool(texList, opts.concurrency ?? 12, async (t) => {
    let built: BuiltTexture | null = null;
    try {
      const bytes = await fetchBytes(t.uri, signal);
      built = await buildMapTexture(skipTopMips(capMips(t, opts.maxTextureSize), opts.mipSkip ?? 0), bytes, {
        caps,
        anisotropy: opts.anisotropy ?? 8,
        forceCpu: opts.forceCpuTextures,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      console.warn(`[map] texture ${t.id} (${t.format}) failed:`, e);
    }
    if (built && (dead || signal?.aborted)) {
      built.texture.dispose(); // load already torn down while this one was decoding
      return;
    }
    if (built) {
      textures.set(t.id, built.texture);
      texStats[built.path]++;
      textureBytes += built.bytes;
      if (canUpload) {
        releaseAfterUpload(built.texture);
        renderer.initTexture(built.texture);
      }
    } else texStats.failed++;
    progress('textures', ++texDone, texList.length);
  });
  texturesP.catch(() => undefined); // awaited below; avoid an early unhandled rejection on abort
  try {
    const buffers = await Promise.all((manifest.buffers ?? []).map((b) => fetchBytes(b.uri, signal)));
    tf = mark('fetchBuffers', tf);

    // ── meshes ──
    const prepared = new Map<number, PreparedMesh>();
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
        const half: [number, number, number] = [
          (hi[0] - lo[0]) / 2,
          (hi[1] - lo[1]) / 2,
          (hi[2] - lo[2]) / 2,
        ];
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
    tf = mark('meshes', tf);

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
      (id) => {
        const m = matById.get(id);
        return !!m && (m.alphaMode === 'blend' || (m.hint ?? '').toLowerCase().includes('glass'));
      },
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
    gpu = new DestructionGpu(elemCount, index.objects.length);
    for (let e = 0; e < elemCount; e++)
      gpu.setElem(e, elemVisible[e] ? ELEM_MODE.rest : ELEM_MODE.hidden, index.elemObject[e]);
    gpu.flush();
    const destructionGpu = gpu;
    const destructionChunks: MapBreakables['chunks'] = [];
    // ── wait for textures, build materials ──
    await texturesP;
    tf = mark('textures', tf);
    const msaa = opts.msaa ?? true;
    const matInfo = new Map<number, ReturnType<typeof materialInfo>>();
    for (const id of new Set(canon.values())) {
      const m = matById.get(id) as MapMaterial;
      materials.set(
        id,
        buildMapMaterial(m, {
          texture: (t) => (t === undefined ? null : (textures.get(t) ?? null)),
          msaa,
          aoStrength: opts.aoStrength,
        }),
      );
      matInfo.set(id, materialInfo(m));
    }
    const materialFor = (id: number) => materials.get(id) ?? fallback;
    const infoFor = (id: number) => matInfo.get(id) ?? { castShadow: true, renderOrder: 0, blend: false };

    // ── plan ──
    const plan = planBatches(infos, { ...DEFAULT_PLAN, ...opts.plan });

    // cells: manifest cells first (by id), merge-grid cells appended later
    const cells: CellRt[] = [];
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
      const pm = prepared.get(shape.id) as PreparedMesh;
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
          const a = gpuAttribute(buffers, m.attributes.color, m.vertexCount, `mesh ${m.id} color`);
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
    const groups: InstancedGroupRt[] = [];
    let instancedMeshes = 0;
    const box = new Float32Array(6);
    const gpuMesh = (pm: PreparedMesh): THREE.BufferGeometry[][] => {
      if (pm.geoms) return pm.geoms;
      const m = pm.src;
      const attrs: Record<string, THREE.BufferAttribute> = {};
      attrs.position = gpuAttribute(buffers, m.attributes.position, m.vertexCount, `mesh ${m.id} position`);
      try {
        if (m.attributes.normal)
          attrs.normal = gpuAttribute(buffers, m.attributes.normal, m.vertexCount, `mesh ${m.id} normal`);
      } catch {
        /* computed below */
      }
      if (!attrs.normal) attrs.normal = new THREE.BufferAttribute(decode(pm.shape).nrm, 3);
      try {
        if (m.attributes.uv0)
          attrs.uv = gpuAttribute(buffers, m.attributes.uv0, m.vertexCount, `mesh ${m.id} uv`);
      } catch {
        /* untextured */
      }
      try {
        // vertex paint (unit 37): layered materials blend layer 2 by it; absent = the shader default
        if (m.attributes.color)
          attrs.color = gpuAttribute(buffers, m.attributes.color, m.vertexCount, `mesh ${m.id} color`);
      } catch {
        /* no paint */
      }
      const index = new THREE.BufferAttribute(pm.index, 1);
      // GPU-only after upload (the raycaster decodes its own copy from the fetched buffers)
      for (const a of [...Object.values(attrs), index]) a.onUpload(releaseArray);
      const sphere = new THREE.Sphere(new THREE.Vector3(...pm.shape.center), Math.hypot(...pm.shape.half));
      pm.attrs = attrs;
      pm.geoms = pm.analysis.lods.map((lod) =>
        lod.submeshes.map((s) => {
          const g = new THREE.BufferGeometry();
          for (const [k, a] of Object.entries(attrs)) g.setAttribute(k, a);
          g.setIndex(index);
          g.setDrawRange(s.start, s.count);
          g.boundingSphere = sphere;
          return g;
        }),
      );
      return pm.geoms;
    };

    for (const p of plan.instanced) {
      await step();
      const pm = prepared.get(p.mesh.id) as PreparedMesh;
      const geoms = gpuMesh(pm);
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
        // object-local bounds (three sorts transparents by them): mirrored meshes sit under diag(-1,1,1)
        const localSphere = new THREE.Sphere(new THREE.Vector3(mirrored ? -gc[0] : gc[0], gc[1], gc[2]), gr);
        const localBox = new THREE.Box3(
          new THREE.Vector3(mirrored ? -gmax[0] : gmin[0], gmin[1], gmin[2]),
          new THREE.Vector3(mirrored ? -gmin[0] : gmax[0], gmax[1], gmax[2]),
        );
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
        const lods: LodRt[] = pm.analysis.lods.map((lod, li) => {
          const attr = new THREE.InstancedBufferAttribute(new Float32Array(n * 16), 16);
          attr.setUsage(THREE.DynamicDrawUsage);
          const meshesOut = lod.submeshes.map((s, si) => {
            const matId = p.materials[s.slot] ?? -1;
            // count 0: skip allocating an identity-filled instanceMatrix that the shared `attr` replaces
            const im = new THREE.InstancedMesh(geoms[li][si], materialFor(matId), 0);
            im.instanceMatrix = attr;
            im.count = 0;
            im.visible = false;
            im.frustumCulled = false;
            im.boundingSphere = localSphere;
            im.boundingBox = localBox;
            const info = infoFor(matId);
            im.castShadow = info.castShadow;
            im.receiveShadow = true;
            im.renderOrder = info.renderOrder;
            im.raycast = () => {};
            if (mirrored) {
              im.matrixAutoUpdate = false;
              im.matrix.makeScale(-1, 1, 1);
            }
            im.name = `inst:p${p.index}:l${li}:s${si}`;
            im.userData = {
              placement: p.index,
              kind: placementsSrc[p.index].kind,
              lod: li,
              openEdges: meshes[p.mesh.id]?.openEdges,
            };
            root.add(im);
            // the main view's depth pre-pass child (./map/foliagePrepass.ts; by default cut-out cards only here)
            if (p.category !== 'breakable') addPrepass(im);
            instancedMeshes++;
            return im;
          });
          const maxDistance =
            li < pm.analysis.lods.length - 1
              ? (lod.maxDistance ?? Number.POSITIVE_INFINITY)
              : Number.POSITIVE_INFINITY;
          const rt: LodRt = { maxDistance, attr, meshes: meshesOut, count: 0, sig: 0, tris: lod.tris };
          if (ld) rt.game = li < pm.analysis.lods.length - 1 ? ld[li] : Number.POSITIVE_INFINITY;
          return rt;
        });
        const g: InstancedGroupRt = {
          placement: p.index,
          category: p.category,
          count: n,
          matrices: mats,
          spheres,
          minZ,
          sphere: [gc[0], gc[1], gc[2], gr],
          groupMinZ: gmin[2],
          lods,
          cell,
        };
        if (lodR) g.lodR = lodR;
        const pe = p.elems;
        if (pe) {
          g.elems = Int32Array.from(list, (i) => pe[i]);
          g.elemVisible = elemVisible;
          for (const e of g.elems) if (e >= 0) elemInstanced[e] = 1;
        }
        groups.push(g);
      }
    }
    tf = mark('instanced', tf);

    // ── merged chunks ──
    const chunking = chooseChunking(plan.merged, opts.mergedDrawBudget ?? 700);
    const chunks: ChunkRt[] = [];
    const gridCells = new Map<number, number>(); // grid cell → index in `cells`
    let mergedTris = 0;
    let done = 0;
    for (const [key, g] of chunking.groups) {
      for (const [part, items] of splitParts(g.items).entries()) {
        await step();
        const meta = { material: g.material, category: g.category, cell: g.cell };
        const data: MergedChunkData = mergeItems(
          `${key}#${part}`,
          meta,
          items,
          decode,
          mapLoadTuning.chunkItemLods,
        );
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(data.normals, 4, true));
        geom.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
        if (data.colors) geom.setAttribute('color', new THREE.BufferAttribute(data.colors, 4, true));
        if (data.elems) geom.setAttribute('r6Elem', new THREE.BufferAttribute(data.elems, 1));
        geom.setIndex(new THREE.BufferAttribute(data.index, 1));
        for (const a of Object.values(geom.attributes) as THREE.BufferAttribute[]) a.onUpload(releaseArray);
        geom.index?.onUpload(releaseArray);
        geom.boundingBox = new THREE.Box3(new THREE.Vector3(...data.min), new THREE.Vector3(...data.max));
        geom.boundingSphere = geom.boundingBox.getBoundingSphere(new THREE.Sphere());
        // breakable chunks start with the plain map material: the destruction system switches the ones a
        // round touches to a destruction variant (features/destruction/runtime.ts, `bindRound`)
        const mesh = new THREE.Mesh(geom, materialFor(g.material));
        const info = infoFor(g.material);
        mesh.castShadow = info.castShadow;
        mesh.receiveShadow = true;
        mesh.renderOrder = info.renderOrder;
        mesh.matrixAutoUpdate = false;
        mesh.raycast = () => {};
        mesh.name = `chunk:${data.key}`;
        mesh.userData = {
          category: g.category,
          cell: g.cell,
          placements: data.placements,
          openEdges: chunkOpenEdges(items, meshes),
        };
        root.add(mesh);
        // the main view's depth pre-pass child (./map/foliagePrepass.ts): chunks and cut-outs by default
        if (!data.elems && g.category !== 'breakable') addPrepass(mesh);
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
        const s = geom.boundingSphere;
        const rt: ChunkRt = {
          mesh,
          category: g.category,
          cell,
          sphere: [s.center.x, s.center.y, s.center.z, s.radius],
          minZ: data.min[2],
        };
        if (data.lod) rt.lod = chunkLod(data.lod, geom.index as THREE.BufferAttribute);
        chunks.push(rt);
        if (data.elemIds)
          destructionChunks.push({
            rt,
            elems: data.elemIds,
            pieces: false,
            base: mesh.material as THREE.Material,
            procedural: !!g.procedural,
          });
        mergedTris += data.tris;
      }
      progress('merge', ++done, chunking.groups.size);
    }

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
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(data.normals, 4, true));
        geom.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
        if (data.colors) geom.setAttribute('color', new THREE.BufferAttribute(data.colors, 4, true));
        geom.setAttribute('r6Elem', new THREE.BufferAttribute(data.elems, 1));
        geom.setIndex(new THREE.BufferAttribute(data.index, 1));
        for (const a of Object.values(geom.attributes) as THREE.BufferAttribute[]) a.onUpload(releaseArray);
        geom.index?.onUpload(releaseArray);
        // debris flies sideways and falls to the floor: bounds cover the whole flight
        const min = new THREE.Vector3(
          data.min[0] - PIECE_REACH.side,
          data.min[1] - PIECE_REACH.side,
          data.min[2] - PIECE_REACH.down,
        );
        const max = new THREE.Vector3(
          data.max[0] + PIECE_REACH.side,
          data.max[1] + PIECE_REACH.side,
          data.max[2] + 2,
        );
        geom.boundingBox = new THREE.Box3(min, max);
        geom.boundingSphere = geom.boundingBox.getBoundingSphere(new THREE.Sphere());
        const pieceBase = materialFor(pg.material);
        const mesh = new THREE.Mesh(geom, destructionGpu.variant(pieceBase, 'solid'));
        mesh.customDepthMaterial = destructionGpu.depthMaterial('solid');
        // moving debris would leave stale marks in the static shadow map
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.renderOrder = infoFor(pg.material).renderOrder;
        mesh.matrixAutoUpdate = false;
        mesh.raycast = () => {};
        mesh.name = `pieces:${data.key}`;
        mesh.userData = { category: 'breakable', pieces: true, placements: data.placements };
        root.add(mesh);
        const s = geom.boundingSphere;
        const rt: ChunkRt = {
          mesh,
          category: 'breakable',
          cell: -1,
          sphere: [s.center.x, s.center.y, s.center.z, s.radius],
          minZ: min.z,
          stateHidden: true,
        };
        chunks.push(rt);
        destructionChunks.push({ rt, elems: data.elemIds, pieces: true, base: pieceBase, procedural: false });
        pieceChunks++;
      }
    }
    decodedCache.clear();
    tf = mark('merge', tf);

    // ── raycast structure (all instances, independent of batching) ──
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
          const isBlend = infoFor(mid).blend;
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
    const raycaster = new MapRaycaster(rayItems, Float32Array.from(rayBoxes), (meshId) => {
      const pm = prepared.get(meshId);
      if (!pm) return null;
      const skip = blendOnly.get(meshId) ?? new Set<number>();
      const subs = pm.analysis.lods[0].submeshes.filter((s) => !skip.has(s.slot));
      const n = subs.reduce((a, s) => a + s.count, 0);
      if (!n) return null;
      const idx = new Uint32Array(n);
      let o = 0;
      for (const s of subs) for (let k = s.start; k < s.start + s.count; k++) idx[o++] = pm.index[k];
      const m = pm.src;
      const pos =
        pm.attrs?.position &&
        pm.attrs.position.array instanceof Float32Array &&
        pm.attrs.position.itemSize === 3
          ? (pm.attrs.position.array as Float32Array)
          : decodeFloats(buffers, m.attributes.position, m.vertexCount, 3, `mesh ${m.id} position`);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      return g;
    });
    const breakables = infos.filter((p) => p.category === 'breakable').map((p) => p.index);
    if (opts.showBreakables === false) for (const b of breakables) raycaster.disabled.add(b);
    raycaster.elementFilter = {
      hidden: (e) => elemVisible[e] === 0,
      porous: () => false,
      open: () => false,
    };
    tf = mark('raycast', tf);

    // root.raycast: accelerated, and stops three's recursion into the (many) children
    const inv = new THREE.Matrix4();
    const o = new THREE.Vector3();
    const d = new THREE.Vector3();
    root.raycast = (rc: THREE.Raycaster, out: THREE.Intersection[]) => {
      root.updateWorldMatrix(true, false);
      inv.copy(root.matrixWorld).invert();
      o.copy(rc.ray.origin).applyMatrix4(inv);
      d.copy(rc.ray.direction).transformDirection(inv);
      // far is in world units; the root has no scale beyond ±1 mirroring, so distances carry over
      const far = Number.isFinite(rc.far) ? rc.far : 1e6;
      const h = raycaster.raycast([o.x, o.y, o.z], [d.x, d.y, d.z], far);
      if (h && h.distance >= rc.near) {
        const point = new THREE.Vector3(...h.point).applyMatrix4(root.matrixWorld);
        out.push({ distance: rc.ray.origin.distanceTo(point), point, object: root });
      }
      return false as unknown as void;
    };

    const coreBounds = new THREE.Box3();
    for (const p of infos) {
      if (p.category === 'backdrop') continue;
      for (let i = 0; i < p.count; i++) {
        instanceAabb(p, i, box);
        coreBounds.expandByPoint(o.set(box[0] - box[3], box[1] - box[4], box[2] - box[5]));
        coreBounds.expandByPoint(o.set(box[0] + box[3], box[1] + box[4], box[2] + box[5]));
      }
    }
    if (coreBounds.isEmpty() && manifest.bounds) {
      coreBounds.min.set(...manifest.bounds.min);
      coreBounds.max.set(...manifest.bounds.max);
    }

    const culler = new MapCuller(cells, groups, chunks);
    let mergedElements = 0;
    for (let e = 0; e < elemCount; e++) if (index.elemPiece[e] < 0 && !elemInstanced[e]) mergedElements++;
    const destruction: MapBreakables = {
      index,
      gpu: destructionGpu,
      elemBox,
      visible: elemVisible,
      instanced: elemInstanced,
      chunks: destructionChunks,
      culler,
      raycaster,
    };
    root.userData.breakables = destruction;
    let uniqueTris = 0;
    for (const pm of prepared.values()) uniqueTris += pm.shape.lod0Tris;
    const stats: MapSceneStats = {
      meshes: prepared.size,
      placements: infos.length,
      instances: instanceCount,
      instancedTris,
      uniqueTris,
      materials: materialsSrc.length,
      materialsDeduped: byKey.size,
      textures: texStats,
      textureBytes,
      instancedGroups: groups.length,
      instancedMeshes,
      mergedChunks: chunks.length,
      mergedTris,
      duplicateTris: plan.duplicateTris,
      chunking: { mode: chunking.mode, cellSize: chunking.cellSize, draws: chunking.draws },
      droppedSubmeshes: dropped,
      cells: cells.length,
      loadMs: Math.round(performance.now() - t0),
      phases,
      breakables: {
        source: index.source,
        objects: index.objects.length,
        procedural: index.objects.filter((o) => o.procedural).length,
        elements: elemCount,
        pieces: index.objects.reduce((n, o) => n + o.pieces.filter((e) => e >= 0).length, 0),
        mergedElements,
        instancedElements: elemInstanced.reduce((n, v) => n + v, 0),
        destructionChunks: destructionChunks.filter((c) => !c.pieces).length,
        pieceChunks,
        issues: index.issues,
      },
    };
    root.userData.stats = stats;

    const handle: MapSceneHandle = {
      root,
      manifest,
      meshCount: instancedMeshes + chunks.length,
      instanceCount,
      stats,
      culler,
      raycaster,
      breakables,
      coreBounds,
      empty: instanceCount === 0,
      destruction,
      dispose() {
        disposeAll();
        raycaster.dispose();
      },
    };
    return handle;
  } catch (e) {
    await texturesP.catch(() => undefined);
    disposeAll();
    throw e;
  }
}

export type { Category };
