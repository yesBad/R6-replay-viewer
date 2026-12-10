/**
 * MapScene pipeline (map3d.md §4–5): placements (09) → meshes (10) → materials/textures (11) → frozen
 * r6-mapscene output.
 *   1. decode each unique mesh uid once; identical content from different uids shares one MapMesh
 *   2. drop unusable matrices; derive the playable bounds; cull anything > 600 m from them; distant
 *      static/props become `backdrop` and start at the coarsest LOD they can ever be seen with
 *   3. materials (hints → render state, see materials.ts) + textures (tier cap, sanitised mips), one
 *      shared fallback for unresolved materials
 *   4. culling cells (XY grid; coarser for backdrop); group by cell × kind × breakable group × mesh
 *      variant × material set → instanced placement groups
 *   5. static/backdrop singletons (and tiny repeated groups) are merged per cell × material
 *   6. geometry is packed per material (instanced meshes sorted by material, then merged chunks)
 * Pure with respect to the filesystem: every file goes through `SceneWriter`.
 */
import { mapByWorldId } from '@r6/game-data';
import type {
  Box3,
  MapCell,
  MapMaterial,
  MapMesh,
  MapPlacementGroup,
  MapSceneManifest,
  MapTexture,
} from '@r6/shared';
import type { MaterialDef, PlacementInstance } from '../contracts';
import { writeSceneLighting } from '../lighting/hook';
import { buildBreakables, collectBreakableObjects } from './breakables';
import {
  computeStamp,
  forgeSetHash,
  MAPSCENE_BUILD_VERSION,
  type MapSceneCacheInfo,
  stampForges,
} from './cache';
import {
  applyBakedEmission,
  bakeSceneEmission,
  decodeSmallMip,
  lightingProbeField,
  packedBytes,
} from './emissiveBakeScene';
import { isHelperMaterial, materialTextures, tintedVariant, tintKey, toMapMaterial } from './materials';
import {
  boxCenter,
  boxDistance,
  det3,
  emptyBox,
  finiteBox,
  growBox,
  IDENTITY,
  isEmptyBox,
  isUsableMatrix,
  percentile,
  transformBox,
  unionInto,
} from './math';
import { type MergePart, mergeParts } from './merge';
import {
  BufferSet,
  emitMeshVariant,
  gameLodFactors,
  lodTriangles,
  type PackedMesh,
  type PackStats,
  packDecodedMesh,
  u8,
} from './pack';
import { type SanitizedTexture, sanitizeTexture } from './textures';
import type { MapSceneBuildReport, MapSceneSource, ResolvedBuildOptions } from './types';

export interface SceneWriter {
  write(uri: string, chunks: Uint8Array[]): void;
}

export interface BuildHooks {
  progress(phase: string, done: number, total: number, message?: string): void;
  log(msg: string): void;
  signal?: AbortSignal;
  /** Return an empty scene instead of throwing MapSceneEmptyError. */
  allowEmpty?: boolean;
}

export interface BuiltScene {
  manifest: MapSceneManifest;
  report: MapSceneBuildReport;
  /** Present when the scene can be cached (non-empty and every contributing forge has a stat). */
  cacheInfo?: MapSceneCacheInfo;
}

export class MapSceneEmptyError extends Error {
  constructor(
    readonly worldId: string,
    readonly report: MapSceneBuildReport,
  ) {
    super(
      `mapscene ${worldId}: nothing to place (${report.entities} entities, ${report.unresolvedInstances} with unresolved meshes, ${report.invalidMatrices} bad matrices, ${report.culledBackdrop} culled)`,
    );
    this.name = 'MapSceneEmptyError';
  }
}

type Kind = MapPlacementGroup['kind'];
const KINDS: Kind[] = ['static', 'breakable', 'prop', 'backdrop'];

interface Inst {
  src: PlacementInstance;
  mesh: PackedMesh;
  matrix: ArrayLike<number>;
  det: number;
  aabb: Box3;
  kind: Kind;
  breakableGroup?: number;
  /** Pre-fractured breakable piece (unit 34): own `fragment: true` groups, never merged. */
  fragment: boolean;
  baseLod: number;
  materials: number[];
  cellKey: string;
  /** Unit 135: the optional World layers holding the instance (`MapPlacementGroup.layers`, joined); '' = main. */
  layerKey: string;
}

interface Group {
  insts: Inst[];
  mesh: PackedMesh;
  flip: boolean;
  baseLod: number;
  kind: Kind;
  fragment: boolean;
  cellKey: string;
  materials: number[];
  layerKey: string;
}

interface PendingPlacement {
  p: MapPlacementGroup;
  cellKey: string;
  /** Breakable groups: the instances in buffer order (→ `MapBreakable` pairs). */
  insts?: Inst[];
}

const yieldNow = () => new Promise<void>((r) => setImmediate(r));

/** Playable bounds: breakables (the building) if any, else the 5–95 % core of non-backdrop instances. */
export function derivePlayableBounds(insts: { aabb: Box3; kind: Kind }[], margin: number): Box3 {
  const br = insts.filter((i) => i.kind === 'breakable');
  if (br.length) {
    const b = emptyBox();
    for (const i of br) unionInto(b, i.aabb);
    return growBox(b, margin);
  }
  const core = insts.filter((i) => i.kind !== 'backdrop');
  const use = core.length ? core : insts;
  if (!use.length) return emptyBox();
  const c = use.map((i) => boxCenter(i.aabb));
  const lo = [0, 1, 2].map((a) =>
    percentile(
      c.map((v) => v[a]),
      0.05,
    ),
  );
  const hi = [0, 1, 2].map((a) =>
    percentile(
      c.map((v) => v[a]),
      0.95,
    ),
  );
  return growBox({ min: [lo[0], lo[1], lo[2]], max: [hi[0], hi[1], hi[2]] }, margin);
}

/** First LOD that can be visible from distance `d` (earlier LODs end before it). */
function sameList(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((x, i) => x === b[i]);
}

export function baseLodFor(mesh: { lods: { maxDistance?: number }[] }, d: number): number {
  let k = 0;
  while (k < mesh.lods.length - 1 && (mesh.lods[k].maxDistance ?? Infinity) < d) k++;
  return k;
}

function cellKeyOf(aabb: Box3, kind: Kind, o: ResolvedBuildOptions): string {
  const [cx, cy] = boxCenter(aabb);
  if (kind === 'backdrop') {
    const s = o.cellSize * o.backdropCellFactor;
    return `b:${Math.floor(cx / s)}:${Math.floor(cy / s)}`;
  }
  return `p:${Math.floor(cx / o.cellSize)}:${Math.floor(cy / o.cellSize)}`;
}

/** Unit 135: main-layer content ('') first, then by layer list. */
function compareLayerKeys(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

function layerList(key: string): number[] {
  return key.split(',').map(Number);
}

function compareCellKeys(a: string, b: string): number {
  const [pa, xa, ya] = a.split(':');
  const [pb, xb, yb] = b.split(':');
  if (pa !== pb) return pa === 'p' ? -1 : 1;
  return Number(ya) - Number(yb) || Number(xa) - Number(xb);
}

function newReport(worldId: string): MapSceneBuildReport {
  return {
    worldId,
    cached: false,
    entities: 0,
    placed: 0,
    invalidMatrices: 0,
    unresolvedMeshes: 0,
    unresolvedInstances: 0,
    emptyMeshes: 0,
    dedupedMeshes: 0,
    uniqueMeshes: 0,
    meshVariants: 0,
    mirroredInstances: 0,
    culledBackdrop: 0,
    reclassifiedBackdrop: 0,
    backdropLodReduced: 0,
    helperInstances: 0,
    instancedGroups: 0,
    gameLodGroups: 0,
    gameLodConflicts: 0,
    mergedParts: 0,
    mergedChunks: 0,
    materials: 0,
    unresolvedMaterials: 0,
    textures: 0,
    unresolvedTextures: 0,
    droppedTextures: 0,
    trimmedTextures: 0,
    truncatedMipChains: 0,
    degenerateTriangles: 0,
    outOfRangeTriangles: 0,
    prunedLods: 0,
    cells: 0,
    playableBounds: { min: [0, 0, 0], max: [0, 0, 0] },
    forges: [],
    timingsMs: {},
    warnings: [],
  };
}

export async function buildSceneData(
  source: MapSceneSource,
  worldId: string,
  o: ResolvedBuildOptions,
  optsHash: string,
  writer: SceneWriter,
  hooks: BuildHooks,
): Promise<BuiltScene> {
  const report = newReport(worldId);
  const forges = new Set<string>();
  const signal = hooks.signal;
  let phaseStart = performance.now();
  const endPhase = (name: string) => {
    const now = performance.now();
    report.timingsMs[name] = Math.round(now - phaseStart);
    phaseStart = now;
  };
  const noteForge = (uid: bigint | undefined) => {
    if (uid === undefined) return;
    const f = source.forgeOf?.(uid);
    if (f) forges.add(f);
  };
  const tick = async (i: number) => {
    signal?.throwIfAborted();
    if (i % 64 === 63) await yieldNow();
    signal?.throwIfAborted();
  };

  // ── 1. placements ──
  signal?.throwIfAborted();
  hooks.progress('placements', 0, 1, worldId);
  const placements = await source.placements(worldId);
  signal?.throwIfAborted();
  for (const f of placements.forges ?? []) forges.add(f);
  report.entities = placements.instances.length;
  hooks.progress('placements', 1, 1, `${placements.instances.length} instances`);
  endPhase('placements');

  // ── 2. meshes (dedupe by uid, then by content) ──
  const meshUids = [...new Set(placements.instances.map((i) => i.meshUid))];
  const byUid = new Map<bigint, PackedMesh | null>();
  const byKey = new Map<string, PackedMesh>();
  const packStats: PackStats = { degenerate: 0, outOfRange: 0, prunedLods: 0 };
  for (let i = 0; i < meshUids.length; i++) {
    await tick(i);
    hooks.progress('meshes', i, meshUids.length);
    const uid = meshUids[i];
    noteForge(uid); // resolved or not: a patched forge may fix it
    const d = await source.mesh(uid);
    if (!d) {
      byUid.set(uid, null);
      report.unresolvedMeshes++;
      continue;
    }
    const pm = packDecodedMesh(d, o, packStats);
    if (!pm) {
      byUid.set(uid, null);
      report.emptyMeshes++;
      continue;
    }
    const prev = byKey.get(pm.key);
    if (prev) {
      byUid.set(uid, prev);
      report.dedupedMeshes++;
    } else {
      byKey.set(pm.key, pm);
      byUid.set(uid, pm);
    }
  }
  hooks.progress('meshes', meshUids.length, meshUids.length);
  report.uniqueMeshes = byKey.size;
  report.degenerateTriangles = packStats.degenerate;
  report.outOfRangeTriangles = packStats.outOfRange;
  report.prunedLods = packStats.prunedLods;
  endPhase('meshes');

  // ── 3. instances: matrices, playable bounds, backdrop cull / classification, base LOD ──
  const all: Inst[] = [];
  for (const src of placements.instances) {
    const mesh = byUid.get(src.meshUid);
    if (!mesh) {
      report.unresolvedInstances++;
      continue;
    }
    if (!isUsableMatrix(src.matrix, o.maxCoordinate)) {
      report.invalidMatrices++;
      continue;
    }
    all.push({
      src,
      mesh,
      matrix: src.matrix,
      det: det3(src.matrix),
      aabb: transformBox(mesh.bounds, src.matrix),
      kind: KINDS.includes(src.kind) ? src.kind : 'static',
      breakableGroup: src.kind === 'breakable' ? src.breakableGroup : undefined,
      fragment: src.kind === 'breakable' && src.fragment === true,
      baseLod: 0,
      materials: [],
      cellKey: '',
      layerKey: src.layers?.length ? [...new Set(src.layers)].sort((a, b) => a - b).join(',') : '',
    });
  }
  const playable = o.playableBounds ?? derivePlayableBounds(all, o.playableMargin);
  report.playableBounds = finiteBox(playable);
  const insts: Inst[] = [];
  for (const it of all) {
    const d = isEmptyBox(playable) ? 0 : boxDistance(it.aabb, playable);
    if (d > o.backdropCullDistance) {
      report.culledBackdrop++;
      continue;
    }
    if ((it.kind === 'static' || it.kind === 'prop') && d > o.backdropMargin) {
      it.kind = 'backdrop';
      report.reclassifiedBackdrop++;
    }
    if (it.kind === 'backdrop' && d > 0) {
      it.baseLod = baseLodFor(it.mesh, d);
      if (it.baseLod > 0) report.backdropLodReduced++;
    }
    if (it.det < 0) report.mirroredInstances++;
    it.cellKey = cellKeyOf(it.aabb, it.kind, o);
    insts.push(it);
  }
  report.placed = insts.length;
  endPhase('instances');

  // ── 4. materials & textures ──
  const matUids: bigint[] = [];
  {
    const seen = new Set<bigint>();
    for (const it of insts)
      for (let s = 0; s < it.mesh.slotCount; s++) {
        const u = it.src.materialUids?.[s];
        if (u !== undefined && u !== 0n && !seen.has(u)) {
          seen.add(u);
          matUids.push(u);
        }
      }
  }
  const defs = new Map<bigint, MaterialDef>();
  for (let i = 0; i < matUids.length; i++) {
    await tick(i);
    hooks.progress('materials', i, matUids.length);
    noteForge(matUids[i]);
    const def = await source.material(matUids[i]);
    if (def) defs.set(matUids[i], def);
    else report.unresolvedMaterials++;
  }
  hooks.progress('materials', matUids.length, matUids.length);
  // engine helper volumes (never drawn in game): drop instances whose every material is a helper
  {
    const helper = new Set([...defs].filter(([, d]) => isHelperMaterial(d)).map(([u]) => u));
    if (helper.size) {
      const used = new Set<bigint>();
      let w = 0;
      for (const it of insts) {
        const uids: bigint[] = [];
        for (let s = 0; s < it.mesh.slotCount; s++) {
          const u = it.src.materialUids?.[s];
          if (u !== undefined && u !== 0n) uids.push(u);
        }
        if (uids.length && uids.every((u) => helper.has(u))) {
          report.helperInstances++;
          continue;
        }
        for (const u of uids) used.add(u);
        insts[w++] = it;
      }
      insts.length = w;
      report.placed = insts.length;
      for (const u of helper) if (!used.has(u)) defs.delete(u);
    }
  }
  endPhase('materials');

  const roleOf = new Map<bigint, MapTexture['role']>();
  for (const def of defs.values())
    for (const [role, t] of materialTextures(def)) if (!roleOf.has(t)) roleOf.set(t, role);
  const texUids = [...roleOf.keys()];
  const textures: MapTexture[] = [];
  const texId = new Map<bigint, number>();
  // unit 69: the scene-referred materials' textures stay in memory for the bake measurement (8c)
  const bakeTexUids = new Set<bigint>();
  for (const [u, def] of defs)
    if ((toMapMaterial(0, u, def, () => undefined).emissiveSceneStrength ?? 0) > 0)
      for (const [, t] of materialTextures(def)) bakeTexUids.add(t);
  const bakeTextures = new Map<number, SanitizedTexture>();
  let textureBytes = 0;
  for (let i = 0; i < texUids.length; i++) {
    await tick(i);
    const uid = texUids[i];
    hooks.progress('textures', i, texUids.length);
    noteForge(uid);
    const data = await source.texture(uid, o.textureTier);
    if (!data) {
      report.unresolvedTextures++;
      continue;
    }
    if (data.uid !== uid) noteForge(data.uid);
    const r = sanitizeTexture(data, o.textureTier);
    if (!r.ok) {
      report.droppedTextures++;
      if (report.warnings.length < 20) report.warnings.push(`texture ${uid}: ${r.reason}`);
      continue;
    }
    const t = r.tex;
    if (t.trimmed) report.trimmedTextures++;
    if (t.truncated) report.truncatedMipChains++;
    const id = textures.length;
    const uri = `textures/${id}.bin`;
    writer.write(uri, [t.data]);
    textureBytes += t.data.length;
    textures.push({
      id,
      uid: uid.toString(),
      uri,
      format: t.format,
      width: t.width,
      height: t.height,
      srgb: t.srgb,
      mips: t.mips,
      role: roleOf.get(uid),
    });
    texId.set(uid, id);
    if (bakeTexUids.has(uid)) bakeTextures.set(id, t);
  }
  hooks.progress('textures', texUids.length, texUids.length);
  report.textures = textures.length;
  endPhase('textures');

  const materials: MapMaterial[] = [];
  const matId = new Map<bigint, number>();
  for (const [uid, def] of defs) {
    const id = materials.length;
    materials.push(toMapMaterial(id, uid, def, (t) => texId.get(t)));
    matId.set(uid, id);
  }
  let fallbackId: number | undefined;
  const fallback = () => {
    if (fallbackId === undefined) {
      fallbackId = materials.length;
      materials.push({
        id: fallbackId,
        color: [0.55, 0.56, 0.58, 1],
        alphaMode: 'opaque',
        hint: 'unresolved',
      });
    }
    return fallbackId;
  };
  const variantIds = new Map<string, number>();
  for (const it of insts) {
    it.materials = [];
    for (let s = 0; s < it.mesh.slotCount; s++) {
      const u = it.src.materialUids?.[s];
      let id = u !== undefined ? matId.get(u) : undefined;
      // per-instance tint records (unit 37) → a tinted material variant, deduped by base id + tint set
      const w = it.src.wrapperMaterialUids?.[s];
      const set =
        u !== undefined
          ? (it.src.tints?.get(u) ?? (w !== undefined ? it.src.tints?.get(w) : undefined))
          : undefined;
      const def = u !== undefined ? defs.get(u) : undefined;
      if (set && id !== undefined && def) {
        const k = `${id}|${tintKey(set)}`;
        let v = variantIds.get(k);
        if (v === undefined) {
          const t = tintedVariant(materials[id], def, set, (x) => texId.get(x));
          if (t) {
            v = materials.length;
            materials.push({ ...t, id: v });
          } else v = id;
          variantIds.set(k, v);
        }
        id = v;
      }
      it.materials.push(id ?? fallback());
    }
  }
  report.materials = materials.length;

  // ── 5. groups: cell × kind × intact/fragment × mesh variant × materials ──
  // (breakables are instanced across objects; each object addresses its instances by pair, unit 34)
  const groups = new Map<string, Group>();
  for (const it of insts) {
    const flip = it.det < 0;
    const key = [
      it.cellKey,
      it.kind,
      it.fragment ? 'f' : '',
      it.mesh.key,
      flip ? 1 : 0,
      it.baseLod,
      it.materials.join(','),
      it.layerKey,
    ].join('|');
    let g = groups.get(key);
    if (!g) {
      g = {
        insts: [],
        mesh: it.mesh,
        flip,
        baseLod: it.baseLod,
        kind: it.kind,
        fragment: it.fragment,
        cellKey: it.cellKey,
        materials: it.materials,
        layerKey: it.layerKey,
      };
      groups.set(key, g);
    }
    g.insts.push(it);
  }
  const instanced: Group[] = [];
  const buckets = new Map<
    string,
    { cellKey: string; kind: Kind; material: number; layerKey: string; parts: MergePart[] }
  >();
  for (const g of groups.values()) {
    const mergeable =
      o.merge &&
      (g.kind === 'static' || g.kind === 'backdrop') &&
      (g.insts.length === 1 || g.insts.length * g.mesh.vertexCount <= o.mergeSmallVertexBudget);
    if (!mergeable) {
      instanced.push(g);
      continue;
    }
    for (const it of g.insts) {
      for (let s = 0; s < g.mesh.slotCount; s++) {
        const material = g.materials[s];
        const bk = `${g.cellKey}|${g.kind}|${material}|${g.layerKey}`;
        let b = buckets.get(bk);
        if (!b) {
          b = { cellKey: g.cellKey, kind: g.kind, material, layerKey: g.layerKey, parts: [] };
          buckets.set(bk, b);
        }
        b.parts.push({
          mesh: g.mesh,
          matrix: it.matrix,
          det: it.det,
          slot: s,
          baseLod: it.baseLod,
          lodDistances: it.src.lodDistances,
        });
        report.mergedParts++;
      }
    }
  }
  endPhase('layout');

  // ── 6. pack: instanced meshes per material, then merged chunks per material ──
  const bs = new BufferSet(o.maxBufferBytes);
  const meshes: MapMesh[] = [];
  const variants = new Map<string, MapMesh>();
  const pending: PendingPlacement[] = [];
  instanced.sort(
    (a, b) =>
      a.materials[0] - b.materials[0] ||
      (a.mesh.key < b.mesh.key ? -1 : a.mesh.key > b.mesh.key ? 1 : 0) ||
      compareCellKeys(a.cellKey, b.cellKey) ||
      compareLayerKeys(a.layerKey, b.layerKey),
  );
  const bucketList = [...buckets.values()].sort(
    (a, b) =>
      a.material - b.material ||
      compareCellKeys(a.cellKey, b.cellKey) ||
      a.kind.localeCompare(b.kind) ||
      compareLayerKeys(a.layerKey, b.layerKey),
  );
  const packTotal = instanced.length + bucketList.length;
  let packDone = 0;
  for (const g of instanced) {
    await tick(packDone);
    hooks.progress('pack', packDone++, packTotal);
    const vk = `${g.mesh.key}|${g.flip ? 1 : 0}|${g.baseLod}`;
    let mesh = variants.get(vk);
    if (!mesh) {
      mesh = emitMeshVariant(bs, g.mesh, meshes.length, g.baseLod, g.flip);
      meshes.push(mesh);
      variants.set(vk, mesh);
    }
    const mats = new Float32Array(g.insts.length * 16);
    const bounds = emptyBox();
    g.insts.forEach((it, i) => {
      for (let k = 0; k < 16; k++) mats[i * 16 + k] = it.matrix[k];
      unionInto(bounds, it.aabb);
    });
    const p: MapPlacementGroup = {
      mesh: mesh.id,
      materials: g.materials,
      instances: bs.push('instances', u8(mats), 4),
      count: g.insts.length,
      kind: g.kind,
      bounds: finiteBox(bounds),
    };
    if (g.fragment) p.fragment = true;
    if (g.layerKey) p.layers = layerList(g.layerKey);
    // the game's LOD switch distances (the first instance's selector; a group shares mesh and wrapper)
    const sel = g.insts[0].src.lodDistances;
    const lodDistances = gameLodFactors(g.mesh, sel, g.baseLod);
    if (lodDistances) {
      p.lodDistances = lodDistances;
      report.gameLodGroups++;
    }
    if (g.insts.some((it) => !sameList(it.src.lodDistances, sel))) report.gameLodConflicts++;
    if (o.entityUids) p.entityUids = g.insts.map((it) => it.src.entityUid.toString());
    pending.push({ p, cellKey: g.cellKey, insts: g.kind === 'breakable' ? g.insts : undefined });
    report.instancedGroups++;
  }
  let identity: MapPlacementGroup['instances'] | undefined;
  for (let bi = 0; bi < bucketList.length; bi++) {
    const b = bucketList[bi];
    await tick(packDone);
    hooks.progress('pack', packDone++, packTotal);
    for (const chunk of mergeParts(b.parts, o.mergeMaxVertices, `merged:${bi}`)) {
      const mesh = emitMeshVariant(bs, chunk, meshes.length, 0, false);
      meshes.push(mesh);
      identity ??= bs.push('instances', u8(Float32Array.from(IDENTITY)), 4);
      pending.push({
        p: {
          mesh: mesh.id,
          materials: [b.material],
          instances: identity,
          count: 1,
          kind: b.kind,
          bounds: { min: [...chunk.bounds.min], max: [...chunk.bounds.max] },
          ...(chunk.gameLod ? { lodDistances: chunk.gameLod } : {}),
          ...(b.layerKey ? { layers: layerList(b.layerKey) } : {}),
        },
        cellKey: b.cellKey,
      });
      report.mergedChunks++;
    }
  }
  hooks.progress('pack', packTotal, packTotal);
  report.meshVariants = variants.size;
  endPhase('pack');

  if (!pending.length && !hooks.allowEmpty) {
    report.forges = [...forges].sort();
    throw new MapSceneEmptyError(worldId, report);
  }

  // ── 7. cells (placements ordered by cell, then material) ──
  const cellKeys = [...new Set(pending.map((x) => x.cellKey))].sort(compareCellKeys);
  const cellIndex = new Map(cellKeys.map((k, i) => [k, i]));
  pending.sort(
    (a, b) =>
      (cellIndex.get(a.cellKey) ?? 0) - (cellIndex.get(b.cellKey) ?? 0) ||
      KINDS.indexOf(a.p.kind) - KINDS.indexOf(b.p.kind) ||
      a.p.materials[0] - b.p.materials[0] ||
      a.p.mesh - b.p.mesh,
  );
  const cells: MapCell[] = cellKeys.map((_, id) => ({ id, bounds: emptyBox(), groups: [] }));
  const placementsOut: MapPlacementGroup[] = [];
  const sceneBounds = emptyBox();
  let instancesTotal = 0;
  let triangles = 0;
  const meshById = new Map(meshes.map((m) => [m.id, m]));
  pending.forEach(({ p, cellKey }, i) => {
    const cid = cellIndex.get(cellKey) as number;
    p.cell = cid;
    cells[cid].groups.push(i);
    unionInto(cells[cid].bounds, p.bounds);
    unionInto(sceneBounds, p.bounds);
    instancesTotal += p.count;
    triangles += p.count * lodTriangles(meshById.get(p.mesh) as MapMesh, 0);
    placementsOut.push(p);
  });
  for (const c of cells) c.bounds = finiteBox(c.bounds);
  report.cells = cells.length;

  // ── 7b. breakable objects: pairs into the final placements (unit 34, breakables.ts) ──
  const br = buildBreakables(
    collectBreakableObjects(
      placements,
      pending.map((x) => x.insts),
      materials,
    ),
  );
  report.breakables = br.stats;
  for (const { p, insts: gi } of pending) {
    const owner = gi?.length ? gi[0].breakableGroup : undefined;
    const id =
      owner !== undefined && gi?.every((it) => it.breakableGroup === owner)
        ? br.idByKey.get(owner)
        : undefined;
    if (id !== undefined) p.breakableGroup = id;
  }
  endPhase('breakables');

  // ── 8. buffers ──
  for (const b of bs.buffers) writer.write(b.uri, b.chunks);
  endPhase('write');

  // ── 8b. lighting (unit 38 hook: lighting.json + GI atlases when the source provides them) ──
  const lightFiles = new Map<string, Uint8Array[]>();
  const lightWriter: SceneWriter = {
    write: (uri, chunks) => {
      lightFiles.set(uri, chunks);
      writer.write(uri, chunks);
    },
  };
  const lighting = await writeSceneLighting(source, worldId, lightWriter, hooks);
  for (const f of lighting?.forges ?? []) forges.add(f);
  if (lighting) endPhase('lighting');

  // ── 8c. unit 69: the scene-referred materials' emission, measured in the GI bake (emissiveBakeScene.ts) ──
  if (lighting && materials.some((m) => (m.emissiveSceneStrength ?? 0) > 0)) {
    hooks.signal?.throwIfAborted();
    const t0 = performance.now();
    try {
      const field = lightingProbeField(lightFiles, lighting.ref.uri);
      if (field) {
        hooks.progress('emissive-bake', 0, 1);
        const res = await bakeSceneEmission({
          materials,
          meshes,
          placements: placementsOut,
          bytes: packedBytes(bs.buffers),
          texture: (id) => decodeSmallMip(bakeTextures.get(id)),
          field,
        });
        const applied = applyBakedEmission(materials, res);
        report.bakedEmissive = {
          candidates: res.candidates,
          measured: applied.measured,
          inferred: applied.inferred,
          ratio: applied.ratio,
          ms: Math.round(performance.now() - t0),
        };
        hooks.progress(
          'emissive-bake',
          1,
          1,
          `${applied.measured} / ${res.candidates} scene emitters measured, ${applied.inferred} inferred`,
        );
      }
    } catch (e) {
      hooks.signal?.throwIfAborted();
      hooks.log(`mapscene ${worldId}: emissive bake skipped (${(e as Error).message})`);
    }
    lightFiles.clear();
    bakeTextures.clear();
    endPhase('emissive-bake');
  }

  // ── 9. manifest + cache stamp ──
  report.forges = [...forges].sort();
  const forgeSet = forgeSetHash(source.forgeNames?.());
  const stamps = stampForges(source, forges);
  // degraded = every material failed (e.g. unit 11 stubbed/broken): rebuild next time instead of
  // serving an untextured scene forever
  const degraded = matUids.length > 0 && report.unresolvedMaterials === matUids.length;
  const notCached = !stamps
    ? 'not cacheable: a contributing forge has no stat'
    : !placementsOut.length
      ? 'empty scene: not cached'
      : degraded
        ? 'degraded (no material resolved): not cached'
        : undefined;
  const cacheable = !!stamps && !notCached;
  const stamp = stamps
    ? computeStamp(worldId, optsHash, stamps, forgeSet, source.version)
    : `uncached-${Date.now().toString(36)}`;
  const info = mapByWorldId(worldId);
  const floors = o.floors ?? info?.floors;
  const manifest: MapSceneManifest = {
    format: 'r6-mapscene',
    version: 1,
    worldId,
    builtAt: new Date().toISOString(),
    source: { stamp, textureTier: o.textureTier },
    frame: 'replay-zup',
    bounds: finiteBox(sceneBounds),
    buffers: bs.buffers.map((b) => ({ uri: b.uri, byteLength: b.length })),
    meshes,
    materials,
    textures,
    placements: placementsOut,
    cells,
    stats: {
      meshes: meshes.length,
      instances: instancesTotal,
      triangles,
      textures: textures.length,
      textureBytes,
    },
  };
  if (source.gameBuild) manifest.source.gameBuild = source.gameBuild;
  if (info?.key) manifest.mapKey = info.key;
  const name = info?.name ?? placements.packageName;
  if (name) manifest.name = name;
  if (floors?.length) manifest.floors = floors.map((f) => ({ ...f }));
  if (placements.breakables || br.breakables.length) manifest.breakables = br.breakables;
  // unit 135: the optional layers the placements refer to, and what switches them on
  if (placementsOut.some((p) => p.layers)) {
    manifest.layers = (placements.worldLayers ?? []).map((l) => ({
      uid: l.uid.toString(),
      tag: l.tag.toString(),
    }));
    if (placements.layerSources) manifest.layerSources = { ...placements.layerSources };
    report.optionalLayers = {
      layers: manifest.layers.length,
      groups: placementsOut.filter((p) => p.layers).length,
      instances: insts.reduce((a, it) => a + (it.layerKey ? 1 : 0), 0),
    };
  }
  if (lighting) manifest.lighting = lighting.ref;
  const cacheInfo: MapSceneCacheInfo | undefined =
    cacheable && stamps
      ? {
          format: 'r6-mapscene-cache',
          buildVersion: MAPSCENE_BUILD_VERSION,
          sourceVersion: source.version,
          worldId,
          stamp,
          optionsHash: optsHash,
          forgeSet,
          forges: stamps,
          builtAt: manifest.builtAt,
          report,
        }
      : undefined;
  if (notCached) report.warnings.push(notCached);
  return { manifest, report, cacheInfo };
}
