/**
 * Gadget model builder: spawn resource uid → `<cacheDir>/gadgets/<assetUid>/` with
 *   manifest.json  GadgetAsset (always rewritten, always last)
 *   model.glb      the world model: LOD0 of every part, rigid parts baked into the prefab-root frame,
 *                  skinned parts as a standard glTF skin over the rebuilt rig (bind pose)
 *   build.json     cache key + stats
 *   preview.png    optional perspective preview
 * Geometry, materials and GLB writing reuse units 10/11 (decodeMesh, readMaterial, readTextureMap) and the
 * character GLB / rig code (unit 13). Pivot = prefab root = the entity root the replay positions.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { GadgetAsset, GadgetSpin } from '@r6/shared';
import { gadgetUrl } from '@r6/shared';
import {
  bakeBindPose,
  buildRigidGlb,
  buildSkinnedGlb,
  extractLod0,
  type LodGeometry,
  type SkinnedPartMesh,
  skinWeights,
} from '../character/glb';
import { gameKey } from '../character/index';
import { type CharacterDeps, MaterialLoader } from '../character/materials';
import { parseSkeleton, type SkeletonRecord } from '../character/records';
import { bindPoseMatrices, buildRig, type Rig, rigInverseBinds } from '../character/rig';
import type { DecodedMesh, JobContext } from '../contracts';
import type { Forge } from '../core/forge';
import { type PreviewMesh, writePreview } from '../core/preview';
import { readMaterial, readTextureMap } from '../material';
import { decodeMesh } from '../mesh';
import type { WorldSource } from '../world/source';
import { forgeWorldSource } from '../world/source';
import { type GadgetHints, gadgetInfo } from './names';
import { isIdentity, type Mat4 } from './records';
import { type GadgetPart, type ResolvedGadget, resolveGadget, worldParts } from './resolve';

/** Bumped when the output format / logic changes (invalidates cached gadget builds). */
export const GADGET_BUILD_VERSION = 2; // 2: default skin materials replace texture-less placeholders

export interface BuildGadgetOptions {
  /** Dependency overrides (tests); default = units 10/11. */
  deps?: Partial<CharacterDeps>;
  /** Also write preview.png. */
  previews?: boolean;
  /** Replay-side hints for naming (device kind). */
  hints?: GadgetHints;
  /** Resource source override (tests); default = the job's forge. */
  source?: WorldSource;
}

export interface GadgetBuildInfo {
  version: number;
  gameKey: string;
  assetUid: string;
  textureTier: number;
  previews: boolean;
  complete: boolean;
  error?: string;
  builtAt: string;
  ms: number;
  kind?: string;
  appearanceUid?: string;
  prefabs: { entity: string; parts: number; pieces: number; entities: number }[];
  world?: { prefab: number; from: 'parts' | 'pieces' };
  parts: { decoded: number; failed: number; skinned: number; triangles: number; vertices: number };
  materials: { materials: number; defined: number; textures: number };
  skins: number;
  /** Material slots replaced by the default skin's material. */
  skinMaterials?: number;
}

const sources = new WeakMap<Forge, WorldSource>();
function sourceOf(forge: Forge): WorldSource {
  let s = sources.get(forge);
  if (!s) {
    s = forgeWorldSource(forge);
    sources.set(forge, s);
  }
  return s;
}

/** Directory key of a uid (decimal, path-safe). */
export function gadgetKey(assetUid: string): string {
  const s = assetUid.trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return BigInt(s).toString();
  return /^\d{1,20}$/.test(s) ? s : s.replace(/[^\w.-]/g, '_') || '_';
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Bake a part transform into a geometry (positions + normals). */
export function bakeMatrix(geo: LodGeometry, m: Mat4): void {
  if (isIdentity(m)) return;
  const P = geo.positions;
  const N = geo.normals;
  for (let i = 0; i < geo.vertexCount; i++) {
    const x = P[i * 3];
    const y = P[i * 3 + 1];
    const z = P[i * 3 + 2];
    P[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
    P[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    P[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    if (N) {
      const a = N[i * 3];
      const b = N[i * 3 + 1];
      const c = N[i * 3 + 2];
      const nx = m[0] * a + m[4] * b + m[8] * c;
      const ny = m[1] * a + m[5] * b + m[9] * c;
      const nz = m[2] * a + m[6] * b + m[10] * c;
      const l = Math.hypot(nx, ny, nz) || 1;
      N[i * 3] = nx / l;
      N[i * 3 + 1] = ny / l;
      N[i * 3 + 2] = nz / l;
    }
  }
  recomputeBounds(geo);
}

function recomputeBounds(geo: LodGeometry): void {
  const { min, max } = geo.bounds;
  min.fill(Infinity);
  max.fill(-Infinity);
  for (let i = 0; i < geo.vertexCount; i++)
    for (let k = 0; k < 3; k++) {
      const v = geo.positions[i * 3 + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  if (!geo.vertexCount) {
    min.fill(0);
    max.fill(0);
  }
}

const r4 = (v: number) => Math.round(v * 10000) / 10000;

/**
 * Wheels of a skinned model: joints (not the root) whose dominant vertices form a disc — two extents
 * within 20 % of each other and the third under 75 % of them. Axis = the disc normal in the joint's
 * local frame; radius = half the disc diameter. Purely geometric (no names in the data).
 */
export function detectSpins(rig: Rig, meshes: SkinnedPartMesh[]): GadgetSpin[] {
  const boxes = new Map<number, { min: number[]; max: number[]; n: number }>();
  for (const m of meshes) {
    if (!m.skin) continue;
    const { joints, weights } = m.skin;
    for (let i = 0; i < m.geo.vertexCount; i++) {
      let best = 0;
      for (let k = 1; k < 4; k++) if (weights[i * 4 + k] > weights[i * 4 + best]) best = k;
      if (weights[i * 4 + best] < 0.6) continue;
      const hash = m.binding.bones[joints[i * 4 + best]]?.hash;
      const node = hash !== undefined ? rig.byHash.get(hash) : undefined;
      if (node === undefined || rig.nodes[node].parent < 0) continue;
      let b = boxes.get(node);
      if (!b) {
        b = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], n: 0 };
        boxes.set(node, b);
      }
      b.n++;
      for (let k = 0; k < 3; k++) {
        const v = m.geo.positions[i * 3 + k];
        if (v < b.min[k]) b.min[k] = v;
        if (v > b.max[k]) b.max[k] = v;
      }
    }
  }
  const out: GadgetSpin[] = [];
  for (const [node, b] of boxes) {
    if (b.n < 24) continue;
    const ext = [0, 1, 2].map((k) => b.max[k] - b.min[k]);
    const thin = ext.indexOf(Math.min(...ext));
    const others = ext.filter((_, k) => k !== thin);
    const big = Math.max(...others);
    if (big < 0.02 || Math.min(...others) < 0.8 * big || ext[thin] > 0.75 * Math.min(...others)) continue;
    const axisModel = [0, 0, 0];
    axisModel[thin] = 1;
    // node-local axis: Rᵀ · axis (R = rotation of the node's model-space bind matrix)
    const w = rig.nodes[node].world;
    const cols = [0, 1, 2].map((c) => [w[c * 4], w[c * 4 + 1], w[c * 4 + 2]]);
    const local = cols.map((c) => c[0] * axisModel[0] + c[1] * axisModel[1] + c[2] * axisModel[2]);
    const l = Math.hypot(local[0], local[1], local[2]) || 1;
    out.push({
      node: rig.nodes[node].name,
      axis: [r4(local[0] / l), r4(local[1] / l), r4(local[2] / l)],
      radius: r4((others[0] + others[1]) / 4),
    });
  }
  return out;
}

interface Prepared {
  part: GadgetPart;
  mesh: DecodedMesh;
  geo: LodGeometry;
}

/** Resolve + write one gadget. Never throws for data problems (the manifest carries `error`). */
export async function buildGadget(
  ctx: JobContext,
  assetUid: string,
  opts: BuildGadgetOptions = {},
): Promise<GadgetAsset> {
  const t0 = performance.now();
  const key = gadgetKey(assetUid);
  const dir = path.join(ctx.cacheDir, 'gadgets', key);
  fs.mkdirSync(dir, { recursive: true });
  const manifestFile = path.join(dir, 'manifest.json');
  const buildFile = path.join(dir, 'build.json');
  const previews = !!opts.previews;
  const gk = gameKey(ctx.forge);

  if (!ctx.force) {
    const prev = readJson<GadgetBuildInfo>(buildFile);
    const cached = readJson<GadgetAsset>(manifestFile);
    if (
      prev?.complete &&
      cached?.format === 'r6-gadget' &&
      prev.version === GADGET_BUILD_VERSION &&
      prev.gameKey === gk &&
      prev.textureTier === ctx.textureTier &&
      (!previews || prev.previews)
    ) {
      fs.writeFileSync(manifestFile, JSON.stringify(cached)); // the asset service checks the mtime
      return cached;
    }
  }

  const deps: CharacterDeps = {
    decodeMesh: opts.deps?.decodeMesh ?? decodeMesh,
    readMaterial: opts.deps?.readMaterial ?? readMaterial,
    readTextureMap: opts.deps?.readTextureMap ?? readTextureMap,
  };
  const src = opts.source ?? sourceOf(ctx.forge);
  const builtAt = new Date().toISOString();
  const info: GadgetBuildInfo = {
    version: GADGET_BUILD_VERSION,
    gameKey: gk,
    assetUid: key,
    textureTier: ctx.textureTier,
    previews,
    complete: false,
    builtAt,
    ms: 0,
    prefabs: [],
    parts: { decoded: 0, failed: 0, skinned: 0, triangles: 0, vertices: 0 },
    materials: { materials: 0, defined: 0, textures: 0 },
    skins: 0,
  };
  const finish = (asset: GadgetAsset): GadgetAsset => {
    info.ms = Math.round(performance.now() - t0);
    fs.writeFileSync(buildFile, JSON.stringify(info, null, 1));
    fs.writeFileSync(manifestFile, JSON.stringify(asset));
    return asset;
  };
  for (const f of ['model.glb', 'preview.png']) fs.rmSync(path.join(dir, f), { force: true });

  let resolved: ResolvedGadget;
  try {
    resolved = /^\d{1,20}$/.test(key)
      ? resolveGadget(src, BigInt(key))
      : { assetUid: 0n, prefabs: [], skins: 0 };
    if (!/^\d{1,20}$/.test(key)) resolved.error = `invalid uid '${assetUid}'`;
  } catch (e) {
    resolved = { assetUid: 0n, prefabs: [], skins: 0, error: (e as Error).message };
  }
  const gi = gadgetInfo(resolved, key, opts.hints);
  info.kind = resolved.kind !== undefined ? (resolved.kind >>> 0).toString(16) : undefined;
  info.appearanceUid = resolved.appearanceUid?.toString();
  info.prefabs = resolved.prefabs.map((p) => ({
    entity: p.entityUid.toString(),
    parts: p.parts.length,
    pieces: p.pieces.length,
    entities: p.entities,
  }));
  info.world = resolved.world;
  info.skins = resolved.skins;
  const asset: GadgetAsset = { format: 'r6-gadget', version: 1, assetUid: key, info: gi, builtAt };
  const parts = worldParts(resolved);
  if (!parts.length) {
    asset.error = resolved.error ?? 'no model';
    info.error = asset.error;
    // an unresolvable chain is a final answer for this install; decode failures are retried
    info.complete = true;
    return finish(asset);
  }

  // decode LOD0 (meshes shared by several parts are decoded once)
  const meshCache = new Map<bigint, Promise<DecodedMesh | undefined>>();
  const prepared: Prepared[] = [];
  for (const part of parts) {
    ctx.signal?.throwIfAborted();
    let p = meshCache.get(part.meshUid);
    if (!p) {
      p = deps.decodeMesh(ctx.forge, part.meshUid).catch((e) => {
        ctx.log(`gadget ${key}: mesh ${part.meshUid}: ${(e as Error).message}`);
        return undefined;
      });
      meshCache.set(part.meshUid, p);
    }
    const mesh = await p;
    if (!mesh) {
      info.parts.failed++;
      continue;
    }
    const geo = extractLod0(mesh);
    if (!geo.vertexCount) continue;
    prepared.push({ part, mesh, geo });
  }
  info.parts.decoded = prepared.length;
  if (!prepared.length) {
    asset.error = 'meshes could not be decoded';
    info.error = asset.error;
    return finish(asset); // incomplete → rebuilt next time
  }

  // skinned parts: rig from their bindings + the owning entities' skeletons
  const skeletonCache = new Map<bigint, SkeletonRecord | undefined>();
  const skeletonOf = (uid: bigint) => {
    if (!skeletonCache.has(uid)) {
      const r = src.read(uid);
      skeletonCache.set(uid, r ? parseSkeleton(r.payload) : undefined);
    }
    return skeletonCache.get(uid);
  };
  const skinnedPrep = prepared.filter((p) => p.part.bones.length > 0 && p.mesh.joints && p.mesh.weights);
  const skeletons = [...new Set(skinnedPrep.flatMap((p) => p.part.skeletonUids))]
    .map(skeletonOf)
    .filter((s): s is SkeletonRecord => !!s?.nodes.length);
  const bindingOf = (p: Prepared) => ({
    bones: p.part.bones,
    meshUid: p.part.meshUid,
    materialUids: p.part.materialUids,
  });
  const rig = skinnedPrep.length ? buildRig(skinnedPrep.map(bindingOf), skeletons) : undefined;

  const materials = new MaterialLoader(ctx.forge, ctx.textureTier, deps, ctx.log);
  // the default skin's material replaces texture-less placeholder materials (drones)
  const skinMats = resolved.skinMaterials ?? [];
  const placeholder = new Map<bigint, Promise<boolean>>();
  const isPlaceholder = (uid: bigint) => {
    let p = placeholder.get(uid);
    if (!p) {
      p = deps
        .readMaterial(ctx.forge, uid)
        .then((d) => !!d && !d.textures?.length)
        .catch(() => false);
      placeholder.set(uid, p);
    }
    return p;
  };
  const partMaterials = async (uids: bigint[]): Promise<bigint[]> => {
    if (!skinMats.length) return uids;
    const out: bigint[] = [];
    for (const [j, u] of uids.entries()) {
      const swap = (await isPlaceholder(u)) ? skinMats[Math.min(j, skinMats.length - 1)] : undefined;
      if (swap !== undefined && swap !== u) info.skinMaterials = (info.skinMaterials ?? 0) + 1;
      out.push(swap ?? u);
    }
    return out;
  };
  const meshes: SkinnedPartMesh[] = [];
  for (const [i, p] of prepared.entries()) {
    const binding = bindingOf(p);
    const skin = rig && p.part.bones.length ? skinWeights(p.mesh, p.geo, binding) : undefined;
    if (skin && rig) {
      bakeBindPose(p.geo, skin, bindPoseMatrices(rig, binding));
      if (!isIdentity(p.part.matrix))
        ctx.log(`gadget ${key}: skinned part ${i} has a child transform (ignored)`);
      info.parts.skinned++;
    } else bakeMatrix(p.geo, p.part.matrix);
    meshes.push({
      name: `part_${i}`,
      geo: p.geo,
      skin,
      binding,
      inverseBinds: skin && rig ? rigInverseBinds(rig, binding) : undefined,
      materials: await materials.slots(await partMaterials(p.part.materialUids), `g${key}_${i}`),
    });
  }

  const extras = { assetUid: key, name: gi.name, from: resolved.world?.from };
  const skinned = !!rig && meshes.some((m) => m.skin);
  const res =
    skinned && rig
      ? await buildSkinnedGlb(rig, meshes, extras)
      : await buildRigidGlb(
          meshes.map((m) => ({ ...m, skin: undefined })),
          extras,
        );
  fs.writeFileSync(path.join(dir, 'model.glb'), res.glb);
  info.parts.triangles = res.triangles;
  info.parts.vertices = res.vertices;
  const ms = materials.stats;
  info.materials = { materials: ms.materials, defined: ms.defined, textures: ms.textures };

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], m.geo.bounds.min[k]);
      max[k] = Math.max(max[k], m.geo.bounds.max[k]);
    }
  const spin = skinned && rig && gi.category === 'drone' ? detectSpins(rig, meshes) : [];
  asset.model = {
    url: gadgetUrl(key, 'model.glb'),
    triangles: res.triangles,
    skinned,
    bounds: { min: min.map(r4) as [number, number, number], max: max.map(r4) as [number, number, number] },
    from: resolved.world?.from ?? 'parts',
  };
  if (spin.length) asset.model.spin = spin;
  info.complete = info.parts.failed === 0;

  if (previews) {
    const pm: PreviewMesh[] = meshes.flatMap((m, i) =>
      m.geo.groups.map((g) => ({
        positions: m.geo.positions,
        indices: g.indices,
        color: PREVIEW_COLORS[(i + g.slot) % PREVIEW_COLORS.length],
      })),
    );
    writePreview(path.join(dir, 'preview.png'), pm, { view: 'persp', width: 512, height: 512 });
  }
  return finish(asset);
}

const PREVIEW_COLORS: [number, number, number][] = [
  [196, 190, 176],
  [120, 170, 220],
  [222, 150, 96],
  [140, 200, 120],
  [210, 120, 170],
  [230, 210, 100],
];

/** Build several gadgets (progress per uid). */
export async function buildGadgets(
  ctx: JobContext,
  assetUids: string[],
  opts: Omit<BuildGadgetOptions, 'hints'> & { hints?: Record<string, GadgetHints> } = {},
): Promise<GadgetAsset[]> {
  const out: GadgetAsset[] = [];
  for (let i = 0; i < assetUids.length; i++) {
    ctx.signal?.throwIfAborted();
    ctx.progress({ phase: 'gadgets', done: i, total: assetUids.length, message: assetUids[i] });
    try {
      out.push(await buildGadget(ctx, assetUids[i], { ...opts, hints: opts.hints?.[assetUids[i]] }));
    } catch (e) {
      // one broken gadget never fails the batch: it has no manifest, so the asset service reports it missing
      if (ctx.signal?.aborted) throw e;
      ctx.log(`gadget ${assetUids[i]}: ${(e as Error).message}`);
    }
  }
  ctx.progress({ phase: 'done', done: assetUids.length, total: assetUids.length });
  return out;
}
