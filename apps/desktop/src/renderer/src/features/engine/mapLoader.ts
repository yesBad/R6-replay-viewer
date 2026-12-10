/**
 * MapScene → three.js (unit 24).
 *
 * Pipeline: de-duplicate materials → in parallel: the used textures (fetch, build, upload; bounded
 * concurrency, main thread) and the geometry (map/prepare.ts: fetch the buffers, validate meshes, batching
 * plan, merged chunks, raycast items; unit 98: in the map worker by default, with every raycast BLAS built
 * there too) → materials → GPU objects in the plan's order → raycast structure (instance AABB tree +
 * per-mesh MeshBVH, prebuilt by the worker or built lazily). Progress: bytes of buffers and textures
 * ('textures'), then the geometry build ('merge').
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
import type { MapMaterial, MapSceneManifest } from '@r6/shared';
import * as THREE from 'three';
import { DestructionGpu, ELEM_MODE } from '../destruction/shader';
import { recordFallback } from '../diagnostics/fallbacks';
import { toBufferAttribute } from './map/attributes';
import type { Category, PlanOptions } from './map/batching';
import type { BreakableIndex } from './map/batchingBreakables';
import { buildChunkSubmit, type ChunkSubmit } from './map/chunkSubmit';
import {
  type CellRt,
  type ChunkRt,
  chunkLod,
  type InstancedGroupRt,
  type LodRt,
  MapCuller,
} from './map/culling';
import { addPrepass } from './map/foliagePrepass';
import { type MapDigest, mapDigest } from './map/mapDigest';
import { fetchStreamed, manifestFingerprint } from './map/mapPrep';
import { mapWorkerAvailable, prepareInWorker, WorkerPrepUnavailable } from './map/mapPrepClient';
import {
  buildMapMaterial,
  fallbackMaterial,
  materialInfo,
  materialKey,
  materialTextureIds,
} from './map/materials';
import {
  blasGeometry,
  type PreparedGeometry,
  type PreparedMeshGpu,
  type PrepInput,
  type PrepState,
  prepareGeometry,
} from './map/prepare';
import { type BlasData, MapRaycaster, type TlasData } from './map/raycast';
import { type LayerRound, type RoundLayers, roundLayers, skippedPlacements } from './map/roundLayers';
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

export { chunkOpenEdges } from './map/prepare';

export interface MapLoadOptions {
  baseUrl: string;
  renderer: THREE.WebGLRenderer;
  showBreakables?: boolean;
  signal?: AbortSignal;
  /**
   * Byte source for manifest-relative uris (default: fetch(baseUrl + uri)). Return a new ArrayBuffer per call:
   * on the map worker path the geometry buffers are transferred to the worker (detached here).
   */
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
  /**
   * The manifest's own URL: lets the map worker fetch and parse it itself (posting the parsed manifest would
   * cost the main thread a structured clone). Without it (in-memory scenes) the worker gets a copy.
   */
  manifestUrl?: string;
  /** Prepare the geometry in the map worker (default: `mapLoadTuning.worker`). */
  worker?: boolean;
  /**
   * Unit 135: the round whose map layers to draw (./map/roundLayers.ts; `mapLoadTuning.roundLayers`). Absent:
   * every layer.
   */
  round?: LayerRound | null;
  /** `detail`: a readable line for the loading screen (unit 98). */
  onProgress?(p: { phase: string; done: number; total: number; detail?: string }): void;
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
  /** Unit 135: the optional map layers the round draws (./map/roundLayers.ts). */
  layers: RoundLayers & { skippedGroups: number; skippedInstances: number };
  loadMs: number;
  phases: Record<string, number>;
  /** `mapLoad.digest` on: a hash of the built map (map/mapDigest.ts). */
  digest?: MapDigest;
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

function capMips<T extends { mips: { width: number; height: number }[] }>(t: T, cap?: number): T {
  if (!cap || t.mips.length < 2) return t;
  let k = 0;
  while (k < t.mips.length - 1 && Math.max(t.mips[k].width, t.mips[k].height) > cap) k++;
  if (k === 0) return t;
  const mips = t.mips.slice(k);
  return { ...t, mips, width: mips[0].width, height: mips[0].height };
}

/** Payload size of a texture file as the manifest describes it (progress before the fetch answers). */
function textureFileBytes(t: { mips?: { byteOffset: number; byteLength: number }[] }): number {
  let n = 0;
  for (const m of t.mips ?? []) n = Math.max(n, m.byteOffset + m.byteLength);
  return n;
}

const MB = (b: number) => Math.round(b / 1048576);

/** Minimum interval between map progress events (ms). */
const PROGRESS_MS = 50;

/**
 * Map stage progress (unit 98). The downloads (geometry buffers + textures, by bytes) are the 'textures'
 * phase; once they are in, the geometry build is the 'merge' phase: the worker's merge and BLAS builds and
 * the main thread's object creation, weighted so the fraction only grows while the three run in parallel.
 * Emitted at most every `PROGRESS_MS` (each event recomputes the loading screen; 1,700 textures used to
 * send one each), the first and the final values always.
 */
class LoadProgress {
  bufTotal = 0;
  bufGot = 0;
  /** The buffers / the texture pool are complete. */
  bufFinished = false;
  texFinished = false;
  texTotal = 0;
  texGot = 0;
  texDone = 0;
  texCount = 0;
  downloadsDone = false;
  merge = 0;
  raycast = 0;
  build = 0;
  /** Raycast BLASes are built ahead (worker) and part of the build. */
  withRaycast = false;
  private lastAt = Number.NEGATIVE_INFINITY;
  /** Highest build fraction sent (thousandths): a worker → main-thread fallback restarts the merge. */
  private buildHigh = 0;
  constructor(private emit: MapLoadOptions['onProgress']) {}

  private due(force: boolean): boolean {
    const now = performance.now();
    if (!force && now - this.lastAt < PROGRESS_MS) return false;
    this.lastAt = now;
    return true;
  }

  /** Buffer bytes received so far (absolute; only ever grows, also across a worker → main fallback). */
  buffers(got: number): void {
    if (got > this.bufGot) this.bufGot = got;
    this.download();
  }

  download(force = false): void {
    if (this.downloadsDone || !this.emit || !this.due(force)) return;
    const total = Math.max(1, this.bufTotal + this.texTotal);
    const done = Math.min(total, Math.min(this.bufGot, this.bufTotal) + this.texGot);
    const detail =
      this.texDone > 0 || this.bufGot >= this.bufTotal
        ? `Textures ${this.texDone} / ${this.texCount} · ${MB(done)} / ${MB(total)} MB`
        : `Map data ${MB(done)} / ${MB(total)} MB`;
    this.emit({ phase: 'textures', done, total, detail });
  }

  /** Called as either download finishes: once both have, the build phase reports from then on. */
  maybeComplete(): void {
    if (this.downloadsDone || !this.bufFinished || !this.texFinished) return;
    this.bufGot = Math.max(this.bufGot, this.bufTotal);
    this.download(true);
    this.downloadsDone = true;
    this.buildReport(true);
  }

  buildReport(force = false): void {
    if (!this.downloadsDone || !this.emit) return;
    if (!this.due(force || this.build >= 1)) return;
    const f = this.withRaycast
      ? 0.55 * this.merge + 0.3 * this.raycast + 0.15 * this.build
      : 0.8 * this.merge + 0.2 * this.build;
    const detail =
      this.merge < 1
        ? 'Building geometry'
        : this.withRaycast && this.raycast < 1
          ? 'Building collision'
          : 'Placing map objects';
    this.buildHigh = Math.max(this.buildHigh, Math.round(Math.min(1, f) * 1000));
    this.emit({ phase: 'merge', done: this.buildHigh, total: 1000, detail });
  }
}

/** Load a MapScene into a new Group (replay frame; add it under ctx.world). */
export async function loadMapSceneGroup(
  manifest: MapSceneManifest,
  opts: MapLoadOptions,
): Promise<MapSceneHandle> {
  const t0 = performance.now();
  const phases: Record<string, number> = {};
  const { renderer, signal } = opts;
  const step = slicer(12, signal);
  if (manifest?.format !== 'r6-mapscene') throw new Error(`not an r6-mapscene manifest`);
  const meshes = manifest.meshes ?? [];
  const placementsSrc = manifest.placements ?? [];
  const materialsSrc = manifest.materials ?? [];
  const texturesSrc = manifest.textures ?? [];
  const bufferList = manifest.buffers ?? [];
  const prog = new LoadProgress(opts.onProgress);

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
  const matInfo = new Map<number, ReturnType<typeof materialInfo>>();
  for (const id of new Set(canon.values())) {
    const m = matById.get(id) as MapMaterial;
    // every texture the material reads (unit 37: layer 2, height, tint / emissive masks, detail normal)
    for (const t of materialTextureIds(m)) usedTex.add(t);
    matInfo.set(id, materialInfo(m));
  }
  const infoFor = (id: number) => matInfo.get(id) ?? { castShadow: true, renderOrder: 0, blend: false };
  // unit 135: the optional layers this round leaves off are not drawn (nor raycast, nor breakable)
  const layerSel = mapLoadTuning.roundLayers
    ? roundLayers(manifest, opts.round)
    : { ...roundLayers(manifest, null), reason: 'switch-off' as const };
  const skipPlacements = skippedPlacements(manifest, layerSel);
  const prepInput: Omit<PrepInput, 'manifest'> = {
    canon,
    skipPlacements,
    blend: new Set([...matInfo].filter(([, i]) => i.blend).map(([id]) => id)),
    glass: new Set(
      materialsSrc
        .filter((m) => m.alphaMode === 'blend' || (m.hint ?? '').toLowerCase().includes('glass'))
        .map((m) => m.id),
    ),
    plan: opts.plan,
    mergedDrawBudget: opts.mergedDrawBudget,
    chunkItemLods: mapLoadTuning.chunkItemLods,
    chunkShare: mapLoadTuning.chunkShare,
  };

  // ── textures (main thread: fetch, build, upload) ──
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
  let submit: ChunkSubmit | null = null;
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
    submit?.dispose();
    for (const m of materials.values()) m.dispose();
    for (const t of textures.values()) t.dispose();
    fallback.dispose();
    gpu?.dispose();
    root.clear();
  };
  let textureBytes = 0;
  const texList = texturesSrc.filter((t) => usedTex.has(t.id));
  prog.texCount = texList.length;
  prog.texTotal = texList.reduce((a, t) => a + textureFileBytes(t), 0);
  prog.bufTotal = bufferList.reduce((a, b) => a + (b.byteLength || 0), 0);
  prog.download();
  const fetchBytes =
    opts.fetchBytes ??
    (async (uri: string, s?: AbortSignal) => {
      const res = await fetch(opts.baseUrl + uri, { signal: s });
      if (!res.ok) throw new Error(`fetch ${uri}: ${res.status}`);
      return res.arrayBuffer();
    });
  const canUpload = opts.uploadTextures !== false && typeof renderer.initTexture === 'function';
  const tTex = performance.now();
  const texturesP = pool(texList, opts.concurrency ?? mapLoadTuning.textureConcurrency, async (t) => {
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
      // unit 124: one entry per format, counted per texture
      recordFallback('textures', `map textures (${t.format})`, 'untextured surfaces', e);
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
    prog.texDone++;
    prog.texGot += textureFileBytes(t);
    prog.download();
  }).then(() => {
    phases.textures = Math.round(performance.now() - tTex);
    prog.texFinished = true;
    prog.maybeComplete();
  });
  texturesP.catch(() => undefined); // awaited below; avoid an early unhandled rejection on abort

  // ── geometry (worker, or this thread) ──
  interface GeometryResult {
    geometry: PreparedGeometry;
    tlas?: TlasData;
    blas?: BlasData[] | null;
    /** Main-thread path: lazy BLAS source. */
    state?: PrepState;
  }
  const onMerge = (_phase: 'merge', done: number, total: number) => {
    prog.merge = total > 0 ? done / total : 1;
    prog.buildReport();
  };
  const onMainThread = async (): Promise<GeometryResult> => {
    const tf = performance.now();
    let got = 0;
    const onBytes = (n: number) => {
      got += n;
      prog.buffers(got);
    };
    const buffers = await Promise.all(
      bufferList.map((b) =>
        opts.fetchBytes
          ? opts.fetchBytes(b.uri, signal).then((buf) => {
              onBytes(buf.byteLength);
              return buf;
            })
          : fetchStreamed(opts.baseUrl + b.uri, b.byteLength, onBytes, signal),
      ),
    );
    phases.fetchBuffers = Math.round(performance.now() - tf);
    prog.bufFinished = true;
    prog.maybeComplete();
    const { geometry, state } = await prepareGeometry({ ...prepInput, manifest }, buffers, {
      step,
      onProgress: onMerge,
    });
    return { geometry, state };
  };
  const inWorker = async (): Promise<GeometryResult> => {
    const tw = performance.now();
    const inMemory = !opts.manifestUrl;
    const bufferData = inMemory
      ? await Promise.all(bufferList.map((b) => fetchBytes(b.uri, signal)))
      : undefined;
    if (bufferData) {
      // in-memory scenes: the bytes are here (the worker posts no byte progress for them)
      prog.buffers(bufferData.reduce((a, b) => a + b.byteLength, 0));
      prog.bufFinished = true;
      prog.maybeComplete();
    }
    prog.withRaycast = true;
    const r = await prepareInWorker(
      {
        manifestUrl: opts.manifestUrl,
        manifest: inMemory
          ? {
              meshes,
              placements: placementsSrc,
              cells: manifest.cells,
              bounds: manifest.bounds,
              breakables: (manifest as { breakables?: PrepInput['manifest']['breakables'] }).breakables,
            }
          : undefined,
        fingerprint: inMemory ? undefined : manifestFingerprint(manifest),
        baseUrl: opts.baseUrl,
        buffers: bufferList,
        bufferData,
        input: prepInput,
      },
      {
        signal,
        onProgress: (phase, done, total) => {
          if (phase === 'buffers') {
            prog.buffers(done);
            if (done >= total) {
              prog.bufFinished = true;
              prog.maybeComplete();
            }
          } else if (phase === 'merge') onMerge('merge', done, total);
          else {
            prog.raycast = total > 0 ? done / total : 1;
            prog.buildReport();
          }
        },
      },
    );
    prog.bufFinished = true;
    prog.maybeComplete();
    Object.assign(phases, r.phases);
    phases.worker = Math.round(performance.now() - tw);
    return { geometry: r.geometry, tlas: r.tlas, blas: r.blas };
  };
  const useWorker = (opts.worker ?? mapLoadTuning.worker) && mapWorkerAvailable();
  const geometryP: Promise<GeometryResult> = useWorker
    ? inWorker().catch((e) => {
        if (!(e instanceof WorkerPrepUnavailable) || signal?.aborted) throw e;
        console.warn('[map] map worker unavailable, preparing on the main thread:', e.message);
        prog.withRaycast = false;
        prog.merge = 0; // merged again here (the bar holds its high-water mark meanwhile)
        prog.raycast = 0;
        phases.workerFallback = 1;
        return onMainThread();
      })
    : onMainThread();
  geometryP.catch(() => undefined);

  try {
    const geo = await geometryP;
    const { geometry: prep } = geo;
    for (const [k, v] of Object.entries(prep.phases)) phases[k] = v;
    prog.merge = 1;
    if (geo.blas !== undefined) prog.raycast = 1;

    // ── breakables GPU state (unit 35) ──
    const { index, elemBox, elemVisible, elemInstanced } = prep.breakables;
    const elemCount = index.elemCount;
    gpu = new DestructionGpu(elemCount, index.objects.length);
    for (let e = 0; e < elemCount; e++)
      gpu.setElem(e, elemVisible[e] ? ELEM_MODE.rest : ELEM_MODE.hidden, index.elemObject[e]);
    gpu.flush();
    const destructionGpu = gpu;
    const destructionChunks: MapBreakables['chunks'] = [];

    // ── wait for textures, build materials ──
    const tw = performance.now();
    await texturesP;
    phases.texturesWait = Math.round(performance.now() - tw);
    prog.bufFinished = true;
    prog.maybeComplete();
    const tb = performance.now();
    const msaa = opts.msaa ?? true;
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
    }
    const materialFor = (id: number) => materials.get(id) ?? fallback;
    const buildTotal = Math.max(1, prep.groups.length + prep.chunks.length);
    let built = 0;
    const builtOne = () => {
      built++;
      if ((built & 31) === 0 || built === buildTotal) {
        prog.build = built / buildTotal;
        prog.buildReport();
      }
    };

    // ── instanced groups ──
    const cells: CellRt[] = prep.cells;
    const groups: InstancedGroupRt[] = [];
    let instancedMeshes = 0;
    const meshGeoms = new Map<number, THREE.BufferGeometry[][]>();
    const gpuMesh = (pm: PreparedMeshGpu): THREE.BufferGeometry[][] => {
      let geoms = meshGeoms.get(pm.id);
      if (geoms) return geoms;
      const attrs: Record<string, THREE.BufferAttribute> = {};
      attrs.position = toBufferAttribute(pm.attrs.position);
      attrs.normal = toBufferAttribute(pm.attrs.normal);
      if (pm.attrs.uv) attrs.uv = toBufferAttribute(pm.attrs.uv);
      if (pm.attrs.color) attrs.color = toBufferAttribute(pm.attrs.color);
      const idx = new THREE.BufferAttribute(pm.index, 1);
      // GPU-only after upload (the raycaster has its own copy)
      for (const a of [...Object.values(attrs), idx]) a.onUpload(releaseArray);
      const sphere = new THREE.Sphere(new THREE.Vector3(...pm.center), Math.hypot(...pm.half));
      geoms = pm.lods.map((lod) =>
        lod.submeshes.map((s) => {
          const g = new THREE.BufferGeometry();
          for (const [k, a] of Object.entries(attrs)) g.setAttribute(k, a);
          g.setIndex(idx);
          g.setDrawRange(s.start, s.count);
          g.boundingSphere = sphere;
          return g;
        }),
      );
      meshGeoms.set(pm.id, geoms);
      return geoms;
    };
    for (const p of prep.groups) {
      await step();
      const pm = prep.gpuMeshes.get(p.mesh) as PreparedMeshGpu;
      const geoms = gpuMesh(pm);
      const n = p.count;
      const mirrored = p.mirrored;
      const localSphere = new THREE.Sphere(
        new THREE.Vector3(p.localSphere[0], p.localSphere[1], p.localSphere[2]),
        p.localSphere[3],
      );
      const lb = p.localBox;
      const localBox = new THREE.Box3(
        new THREE.Vector3(lb[0], lb[1], lb[2]),
        new THREE.Vector3(lb[3], lb[4], lb[5]),
      );
      const lods: LodRt[] = pm.lods.map((lod, li) => {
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
          im.name = `inst:p${p.placement}:l${li}:s${si}`;
          im.userData = {
            placement: p.placement,
            kind: placementsSrc[p.placement].kind,
            lod: li,
            openEdges: meshes[p.mesh]?.openEdges,
          };
          root.add(im);
          // the main view's depth pre-pass child (./map/foliagePrepass.ts; by default cut-out cards only here)
          if (p.category !== 'breakable') addPrepass(im);
          instancedMeshes++;
          return im;
        });
        const maxDistance =
          li < pm.lods.length - 1 ? (lod.maxDistance ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
        const rt: LodRt = { maxDistance, attr, meshes: meshesOut, count: 0, sig: 0, tris: lod.tris };
        if (p.lodGame) rt.game = p.lodGame[li];
        return rt;
      });
      const g: InstancedGroupRt = {
        placement: p.placement,
        category: p.category,
        count: n,
        matrices: p.matrices,
        spheres: p.spheres,
        minZ: p.minZ,
        sphere: p.sphere,
        groupMinZ: p.groupMinZ,
        lods,
        cell: p.cell,
      };
      if (p.lodR) g.lodR = p.lodR;
      if (p.elems) {
        g.elems = p.elems;
        g.elemVisible = elemVisible;
      }
      groups.push(g);
      builtOne();
    }
    phases.buildInstanced = Math.round(performance.now() - tb);

    // ── merged chunks, then piece chunks ──
    const tm = performance.now();
    const chunks: ChunkRt[] = [];
    // unit 116: one set of vertex attributes per shared group (./map/chunkShare.ts), used by all its chunks
    const sharedAttrs = (prep.shared ?? []).map((sv) => {
      const a: [string, THREE.BufferAttribute][] = [
        ['position', new THREE.BufferAttribute(sv.positions, 3)],
        ['normal', new THREE.BufferAttribute(sv.normals, 4, true)],
        ['uv', new THREE.BufferAttribute(sv.uvs, 2)],
      ];
      if (sv.colors) a.push(['color', new THREE.BufferAttribute(sv.colors, 4, true)]);
      return a;
    });
    for (const c of prep.chunks) {
      await step();
      const data = c.data;
      const geom = new THREE.BufferGeometry();
      const shared = data.share ? sharedAttrs[data.share.group] : undefined;
      if (shared && data.share) {
        for (const [k, a] of shared) geom.setAttribute(k, a);
        geom.userData.r6Share = data.share;
      } else {
        geom.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
        geom.setAttribute('normal', new THREE.BufferAttribute(data.normals, 4, true));
        geom.setAttribute('uv', new THREE.BufferAttribute(data.uvs, 2));
        if (data.colors) geom.setAttribute('color', new THREE.BufferAttribute(data.colors, 4, true));
      }
      if (data.elems) geom.setAttribute('r6Elem', new THREE.BufferAttribute(data.elems, 1));
      geom.setIndex(new THREE.BufferAttribute(data.index, 1));
      for (const a of Object.values(geom.attributes) as THREE.BufferAttribute[]) a.onUpload(releaseArray);
      geom.index?.onUpload(releaseArray);
      if (!c.pieces) {
        geom.boundingBox = new THREE.Box3(new THREE.Vector3(...data.min), new THREE.Vector3(...data.max));
        geom.boundingSphere = geom.boundingBox.getBoundingSphere(new THREE.Sphere());
        // breakable chunks start with the plain map material: the destruction system switches the ones a
        // round touches to a destruction variant (features/destruction/runtime.ts, `bindRound`)
        const mesh = new THREE.Mesh(geom, materialFor(data.material));
        const info = infoFor(data.material);
        mesh.castShadow = info.castShadow;
        mesh.receiveShadow = true;
        mesh.renderOrder = info.renderOrder;
        mesh.matrixAutoUpdate = false;
        mesh.raycast = () => {};
        mesh.name = `chunk:${data.key}`;
        mesh.userData = {
          category: data.category,
          cell: data.cell,
          placements: data.placements,
          openEdges: c.openEdges,
        };
        root.add(mesh);
        // the main view's depth pre-pass child (./map/foliagePrepass.ts): chunks and cut-outs by default
        if (!data.elems && data.category !== 'breakable') addPrepass(mesh);
        const s = geom.boundingSphere;
        const rt: ChunkRt = {
          mesh,
          category: data.category,
          cell: c.cell,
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
            procedural: c.procedural,
          });
      } else {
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
        const pieceBase = materialFor(data.material);
        const mesh = new THREE.Mesh(geom, destructionGpu.variant(pieceBase, 'solid'));
        mesh.customDepthMaterial = destructionGpu.depthMaterial('solid');
        // moving debris would leave stale marks in the static shadow map
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.renderOrder = infoFor(data.material).renderOrder;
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
        destructionChunks.push({
          rt,
          elems: data.elemIds as number[],
          pieces: true,
          base: pieceBase,
          procedural: false,
        });
      }
      builtOne();
    }
    phases.buildChunks = Math.round(performance.now() - tm);

    // ── raycast structure: prebuilt (worker) or lazy BLASes from the main thread's buffers ──
    const tr = performance.now();
    const breakables = prep.breakables.placements;
    let raycaster: MapRaycaster;
    if (geo.state) {
      const st = geo.state;
      raycaster = new MapRaycaster(prep.ray.items, prep.ray.boxes, (meshId) => {
        const g = blasGeometry(st, meshId);
        if (!g) return null;
        const bg = new THREE.BufferGeometry();
        bg.setAttribute('position', new THREE.BufferAttribute(g.position, 3));
        bg.setIndex(new THREE.BufferAttribute(g.index, 1));
        return bg;
      });
    } else {
      const blas: BlasData[] = geo.blas ?? [];
      raycaster = new MapRaycaster(prep.ray.items, prep.ray.boxes, null, { tlas: geo.tlas, blas });
    }
    if (opts.showBreakables === false) for (const b of breakables) raycaster.disabled.add(b);
    raycaster.elementFilter = {
      hidden: (e) => elemVisible[e] === 0,
      porous: () => false,
      open: () => false,
    };
    phases.raycast = Math.round(performance.now() - tr);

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
    if (prep.coreBounds) {
      const b = prep.coreBounds;
      coreBounds.min.set(b[0], b[1], b[2]);
      coreBounds.max.set(b[3], b[4], b[5]);
    }
    if (coreBounds.isEmpty() && manifest.bounds) {
      coreBounds.min.set(...manifest.bounds.min);
      coreBounds.max.set(...manifest.bounds.max);
    }

    const culler = new MapCuller(cells, groups, chunks);
    // unit 116: a material's chunks drawn back to back go out in one multi-draw (./map/chunkSubmit.ts)
    submit = buildChunkSubmit(root, chunks);
    for (const sv of prep.shared ?? []) submit.stats.widenedBytes += sv.widenedBytes;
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
    prog.build = 1;
    prog.buildReport();
    const stats: MapSceneStats = {
      meshes: prep.meshCount,
      placements: prep.placementCount,
      instances: prep.instanceCount,
      instancedTris: prep.instancedTris,
      uniqueTris: prep.uniqueTris,
      materials: materialsSrc.length,
      materialsDeduped: byKey.size,
      textures: texStats,
      textureBytes,
      instancedGroups: groups.length,
      instancedMeshes,
      mergedChunks: chunks.length,
      mergedTris: prep.mergedTris,
      duplicateTris: prep.duplicateTris,
      chunking: prep.chunking,
      droppedSubmeshes: prep.dropped,
      cells: cells.length,
      layers: {
        ...layerSel,
        skippedGroups: skipPlacements.length,
        skippedInstances: skipPlacements.reduce((n, i) => n + (placementsSrc[i]?.count ?? 0), 0),
      },
      loadMs: Math.round(performance.now() - t0),
      phases,
      breakables: {
        source: index.source,
        objects: index.objects.length,
        procedural: index.objects.filter((ob) => ob.procedural).length,
        elements: elemCount,
        pieces: index.objects.reduce((n, ob) => n + ob.pieces.filter((e) => e >= 0).length, 0),
        mergedElements,
        instancedElements: elemInstanced.reduce((n, v) => n + v, 0),
        destructionChunks: destructionChunks.filter((c) => !c.pieces).length,
        pieceChunks: prep.pieceChunks,
        issues: index.issues,
      },
    };
    if (mapLoadTuning.digest)
      stats.digest = mapDigest(root, raycaster, {
        min: coreBounds.min.toArray(),
        max: coreBounds.max.toArray(),
      });
    root.userData.stats = stats;

    const handle: MapSceneHandle = {
      root,
      manifest,
      meshCount: instancedMeshes + chunks.length,
      instanceCount: prep.instanceCount,
      stats,
      culler,
      raycaster,
      breakables,
      coreBounds,
      empty: prep.instanceCount === 0,
      destruction,
      dispose() {
        disposeAll();
        raycaster.dispose();
      },
    };
    return handle;
  } catch (e) {
    await Promise.all([texturesP.catch(() => undefined), geometryP.catch(() => undefined)]);
    disposeAll();
    throw e;
  }
}

export type { Category };
