/**
 * Characters & weapons (characters.md): heroname → operator 0x11A20649 → appearance 0x7FE5F877 →
 * model container 0x590E73FB → bindings 0x7DFEB735 + skeletons 0x8A6E72CB → skinned GLBs (body,
 * head, first-person arms/body) + rigid weapon GLBs + skeleton manifest under
 * `<cacheDir>/characters/<heroName>/`. OWNER: unit 13.
 *
 * Files: manifest.json (CharacterAsset, always rewritten and written last), body.glb, head.glb,
 * fparms.glb, weapon_<slot>.glb, build.json (cache key + stats), optional preview_front/side.png.
 * Geometry comes from unit 10's `decodeMesh` and materials from unit 11; without them the manifest
 * still carries the real skeleton (103 joints for Thermite) and the parts are omitted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { OPERATORS } from '@r6/game-data';
import {
  type BoneInfo,
  type CharacterAsset,
  type CharacterPart,
  type CharacterPartLods,
  type CharacterWeapon,
  characterUrl,
  crc32,
  createMockCharacter,
  FP_ANIM_FILE,
} from '@r6/shared';
import type { DecodedMesh, JobContext } from '../contracts';
import type { Forge } from '../core/forge';
import { parseTextureSpec, readMaterial, readTextureMap } from '../material';
import { decodeMesh } from '../mesh';
import { boneHash, SOCKET_BONES } from './boneNames';
import * as forgeRead from './forgeRead';
import { ensureFpAnims } from './fpanim';
import {
  bakeBindPose,
  buildRigidGlb,
  buildSkinnedGlb,
  extractLod,
  extractLod0,
  type LodGeometry,
  lodCount,
  type MaterialInput,
  type SkinnedPartMesh,
  skinWeights,
} from './glb';
import {
  collectMaterialRemaps,
  defaultWeaponSkin,
  type MaterialLayers,
  parseLegacyTint,
  parseMaterialLayers,
} from './layers';
import { type CharacterDeps, type MaterialContext, MaterialLoader } from './materials';
import { type PreviewGeometry, writeCharacterPreviews } from './preview';
import { KIND } from './records';
import {
  collectModel,
  type ModelBinding,
  type ModelParts,
  type ModelSkeleton,
  parseHeroName,
  type ResolvedItem,
  resolveOperator,
  SLOT,
} from './resolve';
import { bindPoseMatrices, buildRig, manifestBones, type Rig, rigInverseBinds } from './rig';
import { readCustomShader } from './shaderSource';

export { boneHash, boneName, knownBoneName } from './boneNames';
export { bakeEye, eyeIrisMask, glossToRoughness, maskEyeNormal } from './eye';
export { buildFpAnims, ensureFpAnims, FP_ANIM_BIN, FP_ANIM_VERSION, readFpAnims } from './fpanim';
export {
  bakeDetailNormals,
  bakeLayered,
  bakeLegacyTint,
  type CamoSource,
  collectMaterialRemaps,
  colorMaskAt,
  defaultWeaponSkin,
  type LegacyTint,
  type MaterialLayer,
  type MaterialLayers,
  type MaterialRemap,
  parseLegacyTint,
  parseMaterialLayers,
  parseMaterialRemaps,
  parseShaderParams,
  parseSkin,
  type WeaponSkin,
} from './layers';
export type { CharacterDeps } from './materials';
export { collectModel, findOperatorRecords, operatorIndex, parseHeroName, resolveOperator } from './resolve';
export { buildRig, manifestBones } from './rig';
export {
  type CustomShader,
  type CustomShaderKind,
  eyeFilmParams,
  eyeParams,
  parseShaderParamNames,
  readCustomShader,
} from './shaderSource';

/** Weapon items of a manifest's weapon list (fpanim input). */
function weaponItems(ws: readonly CharacterWeapon[]): { slot?: number; itemUid: bigint }[] {
  const out: { slot?: number; itemUid: bigint }[] = [];
  for (const w of ws) {
    try {
      out.push({ slot: w.slot, itemUid: BigInt(w.itemUid) });
    } catch {
      // not a uid
    }
  }
  return out;
}

/** Bumped when the output format/logic changes (invalidates caches). */
export const CHARACTER_BUILD_VERSION = 8; // 8: body / head LOD 1…n (<part>_lods.glb), LOD0 files unchanged; 7: game shaders ported (eyes, layered, detail normals; unit 48); 6: positional material reader (unit 37); 5: real layered materials, PBR bake

/** Layer blocks of a layered material (undefined for other materials). */
export function readMaterialLayers(forge: Forge, uid: bigint): MaterialLayers | undefined {
  const s = forgeRead.readSub(forge, uid);
  if (!s || s.kind !== KIND.material) return undefined;
  const layers = parseMaterialLayers(s.payload);
  if (layers) return layers;
  const legacy = parseLegacyTint(s.payload);
  return legacy ? { layers: [], masked: false, knownHashes: false, legacy } : undefined;
}

/** TextureMapSpec → its TextureMap uid. */
export function specMap(forge: Forge, spec: bigint): bigint | undefined {
  const s = forgeRead.readSub(forge, spec);
  return s ? parseTextureSpec(s.payload)?.map : undefined;
}

export interface BuildCharacterOptions {
  /** Dependency overrides (tests inject a probe decoder); default = units 10/11 implementations. */
  deps?: Partial<CharacterDeps>;
  /** Also write preview_front.png / preview_side.png (bind pose) next to the manifest. */
  previews?: boolean;
}

export interface CharacterBuildInfo {
  version: number;
  gameKey: string;
  heroName: string;
  textureTier: number;
  previews: boolean;
  operatorUid?: string;
  /** All requested parts produced (false → rebuilt on the next request). */
  complete: boolean;
  error?: string;
  builtAt: string;
  ms: number;
  parts: Record<
    string,
    {
      bindings: number;
      decoded: number;
      failed: number;
      triangles: number;
      joints?: number;
      file?: string;
      /** Distinct slot materials / those baked with a real albedo (unit 39). */
      materials?: number;
      realMaterials?: number;
      /** Remap-table entries of the part's containers; default weapon skin uid. */
      remaps?: number;
      skin?: string;
      /** Triangles at LOD 1…n (`<part>_lods.glb`). */
      lodTriangles?: number[];
    }
  >;
  rig: { nodes: number; skeletons: number; orphanJoints: number };
  materials: {
    materials: number;
    defined: number;
    textures: number;
    remapped?: number;
    skinned?: number;
    real?: number;
    tinted?: number;
    layered?: number;
    layeredChanged?: number;
    /** Unit 48: eye / eye-film materials, layered materials with detail normals and their mean change (°). */
    eyes?: number;
    films?: number;
    detailNormals?: number;
    detailAngle?: number;
  };
}

/** Cache key over the install's forge files (any game update invalidates the cache). */
export function gameKey(forge: Forge): string {
  const s = forge.index.forges.map((f) => `${f.name}:${f.size}:${Math.round(f.mtimeMs)}`).join('|');
  return `${forge.index.forges.length}-${crc32(s).toString(16)}`;
}

/** Directory / URL key for a heroname: the caller's key as given (trimmed), made path-safe. */
export function characterKey(heroName: string): string {
  const k = heroName.trim().replace(/[^\w.-]/g, '_');
  return !k || /^\.+$/.test(k) ? '_' : k;
}

const PREVIEW_FILES = ['preview_front.png', 'preview_side.png'];

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function operatorInfo(ids: string[]): { key?: string; name?: string } {
  const op = OPERATORS.find((o) => o.heroNames?.some((h) => ids.includes(h)));
  return op ? { key: op.key, name: op.name } : {};
}

/** Parts whose LOD 1…n are written: the third-person ones (fparms is the viewmodel, drawn at LOD0). */
const LOD_PARTS: ReadonlySet<string> = new Set(['body', 'head']);

/** A prepared part mesh and the decoded mesh it came from (its other LODs). */
type PartMesh = SkinnedPartMesh & { decoded: DecodedMesh };

/** Textures dropped (one copy per input): a LOD file's materials only name the part's LOD0 materials. */
function untextured(): (m: MaterialInput | undefined) => MaterialInput | undefined {
  const done = new Map<MaterialInput, MaterialInput>();
  return (m) => {
    if (!m) return m;
    let s = done.get(m);
    if (!s) {
      s = { ...m, baseColorPng: undefined, normalPng: undefined, ormPng: undefined, emissivePng: undefined };
      done.set(m, s);
    }
    return s;
  };
}

interface DecodedBinding {
  binding: ModelBinding;
  mesh?: DecodedMesh;
  geo?: LodGeometry;
  /** The mesh is in the install but could not be decoded (worth retrying with a newer decoder). */
  failed: boolean;
}

const PREVIEW_COLORS: Record<string, [number, number, number]> = {
  body: [176, 168, 150],
  head: [214, 176, 150],
  fparms: [150, 170, 200],
};

/** Order bindings: the largest skin first (main body/head mesh), then the rest in file order. */
function mainFirst(bindings: ModelBinding[]): ModelBinding[] {
  if (bindings.length < 2) return bindings;
  let best = 0;
  for (let i = 1; i < bindings.length; i++)
    if (bindings[i].bones.length > bindings[best].bones.length) best = i;
  return [bindings[best], ...bindings.filter((_, i) => i !== best)];
}

function uniqueSkeletons(list: ModelSkeleton[]): ModelSkeleton[] {
  return [...new Map(list.map((s) => [s.uid, s])).values()];
}

export async function buildCharacter(
  ctx: JobContext,
  heroName: string,
  opts: BuildCharacterOptions = {},
): Promise<CharacterAsset> {
  const t0 = performance.now();
  const hero = characterKey(heroName);
  let nameUid: bigint | undefined;
  try {
    nameUid = parseHeroName(hero);
  } catch {
    nameUid = undefined;
  }
  const dir = path.join(ctx.cacheDir, 'characters', hero);
  fs.mkdirSync(dir, { recursive: true });
  const forge = ctx.forge;
  const key = gameKey(forge);
  const manifestFile = path.join(dir, 'manifest.json');
  const buildFile = path.join(dir, 'build.json');
  const previews = !!opts.previews;

  if (!ctx.force) {
    const prev = readJson<CharacterBuildInfo>(buildFile);
    const cached = readJson<CharacterAsset>(manifestFile);
    if (
      prev?.complete &&
      cached?.format === 'r6-character' &&
      prev.version === CHARACTER_BUILD_VERSION &&
      prev.gameKey === key &&
      prev.textureTier === ctx.textureTier &&
      (!previews || prev.previews)
    ) {
      ctx.log(`character ${hero}: cached`);
      // unit 54: the per-weapon FP clips carry their own version (no full rebuild when only they change)
      ensureFpAnims(
        forge,
        dir,
        weaponItems(cached.weapons),
        (m) => ctx.log(`character ${hero}: ${m}`),
        nameUid,
      );
      // the asset service treats a run that leaves manifest.json untouched as a failure
      fs.writeFileSync(manifestFile, JSON.stringify(cached));
      return cached;
    }
  }

  const deps: CharacterDeps = {
    decodeMesh: opts.deps?.decodeMesh ?? decodeMesh,
    readMaterial: opts.deps?.readMaterial ?? readMaterial,
    readTextureMap: opts.deps?.readTextureMap ?? readTextureMap,
    readLayers: opts.deps?.readLayers ?? (async (f, uid) => readMaterialLayers(f, uid)),
    resolveSpec: opts.deps?.resolveSpec ?? (async (f, spec) => specMap(f, spec)),
    readShader: opts.deps?.readShader ?? (async (f, uid) => readCustomShader(f, uid)),
  };
  const checkAbort = () => {
    if (ctx.signal?.aborted) throw new Error('aborted');
  };
  const info: CharacterBuildInfo = {
    version: CHARACTER_BUILD_VERSION,
    gameKey: key,
    heroName: hero,
    textureTier: ctx.textureTier,
    previews,
    complete: false,
    builtAt: new Date().toISOString(),
    ms: 0,
    parts: {},
    rig: { nodes: 0, skeletons: 0, orphanJoints: 0 },
    materials: { materials: 0, defined: 0, textures: 0 },
  };
  const opInfo = operatorInfo(nameUid !== undefined ? [hero, nameUid.toString()] : [hero]);
  if (!previews) for (const f of PREVIEW_FILES) fs.rmSync(path.join(dir, f), { force: true }); // never serve stale ones
  const finish = (asset: CharacterAsset): CharacterAsset => {
    info.ms = Math.round(performance.now() - t0);
    fs.writeFileSync(buildFile, JSON.stringify(info, null, 1));
    fs.writeFileSync(manifestFile, JSON.stringify(asset)); // always rewritten, always last
    return asset;
  };

  // hero-level progress is reported by the job runner; this only logs
  const op = nameUid !== undefined ? resolveOperator(forge, nameUid) : undefined;
  if (!op) {
    info.error =
      nameUid === undefined ? `invalid heroName '${heroName}'` : `no operator record with name uid ${hero}`;
    ctx.log(`character ${hero}: ${info.error} — writing proxy skeleton`);
    const asset = createMockCharacter(hero, opInfo.key ?? 'unknown');
    asset.operatorKey = opInfo.key;
    asset.name = opInfo.name;
    asset.builtAt = info.builtAt;
    if (previews) writeCharacterPreviews(dir, [], asset.skeleton.bones, { prefix: 'preview_' });
    return finish(asset);
  }
  info.operatorUid = op.operatorUid.toString();
  checkAbort();

  const item = (slot: number) => op.items.find((i) => i.slot === slot);
  const groupModel = (it: ResolvedItem | undefined, g: number): ModelParts =>
    collectModel(forge, it?.groups[g] ?? []);
  const bodyItem = item(SLOT.body);
  const headItem = item(SLOT.head);
  const body = groupModel(bodyItem, 0);
  const head = groupModel(headItem, 0);
  const fp = groupModel(bodyItem, 2);
  const bodyBindings = mainFirst(body.bindings);
  const headBindings = mainFirst(head.bindings);
  const fpBindings = mainFirst(fp.bindings);

  // third-person rig = body + head skeletons (shared node names across body.glb / head.glb)
  const rig3p = buildRig(
    [...bodyBindings, ...headBindings],
    uniqueSkeletons([...body.skeletons, ...head.skeletons]),
  );
  const rigFp = fpBindings.length ? buildRig(fpBindings, uniqueSkeletons(fp.skeletons)) : undefined;
  info.rig = {
    nodes: rig3p.nodes.length,
    skeletons: rig3p.stats.skeletons,
    orphanJoints: rig3p.stats.orphanJoints,
  };

  let complete = true;
  const materials = new MaterialLoader(forge, ctx.textureTier, deps, ctx.log);
  const decodeAll = async (bindings: ModelBinding[]): Promise<DecodedBinding[]> => {
    const out: DecodedBinding[] = [];
    for (const binding of bindings) {
      checkAbort();
      let mesh: DecodedMesh | undefined;
      let failed = false;
      if (binding.meshUid && forge.index.has(binding.meshUid)) {
        try {
          mesh = await deps.decodeMesh(forge, binding.meshUid);
        } catch (e) {
          ctx.log(`character ${hero}: mesh ${binding.meshUid}: ${(e as Error).message}`);
        }
        failed = !mesh;
      }
      out.push({ binding, mesh, geo: mesh ? extractLod0(mesh) : undefined, failed });
    }
    return out;
  };

  /** Decode, skin and bake a list of bindings onto `rig` (rigid parts are baked too). */
  const preparePart = async (part: string, rig: Rig, bindings: ModelBinding[], matCtx: MaterialContext) => {
    const decoded = await decodeAll(bindings);
    const meshes: PartMesh[] = [];
    for (const [i, d] of decoded.entries()) {
      if (!d.mesh || !d.geo?.vertexCount) continue;
      const skin = skinWeights(d.mesh, d.geo, d.binding);
      if (skin) {
        const moved = bakeBindPose(d.geo, skin, bindPoseMatrices(rig, d.binding));
        if (moved > 0.001)
          ctx.log(
            `character ${hero}: ${part}_${i} re-posed to the rig bind pose (max ${moved.toFixed(3)} m)`,
          );
      }
      meshes.push({
        name: `${part}_${i}`,
        geo: d.geo,
        skin,
        binding: d.binding,
        inverseBinds: rigInverseBinds(rig, d.binding),
        materials: await materials.slots(d.binding.materialUids, `${part}_${i}`, matCtx),
        decoded: d.mesh,
      });
    }
    const failed = decoded.filter((d) => d.failed).length;
    if (failed) complete = false;
    const slotMats = new Map<bigint, boolean>();
    for (const m of meshes)
      m.binding.materialUids.forEach((u, k) => {
        slotMats.set(u, (slotMats.get(u) ?? false) || !!m.materials[k]?.baseColorPng);
      });
    info.parts[part] = {
      bindings: bindings.length,
      decoded: meshes.length,
      failed,
      triangles: 0,
      materials: slotMats.size,
      realMaterials: [...slotMats.values()].filter(Boolean).length,
      remaps: matCtx.remap?.size,
    };
    return meshes;
  };

  const previewParts: PreviewGeometry[] = [];
  const writeSkinned = async (
    part: string,
    rig: Rig,
    bindings: ModelBinding[],
    model: ModelParts,
  ): Promise<CharacterPart | undefined> => {
    if (!bindings.length) return undefined;
    const meshes = await preparePart(part, rig, bindings, {
      remap: collectMaterialRemaps(forge, model.containers).map,
    });
    const stats = info.parts[part];
    stats.joints = bindings[0].bones.length;
    if (!meshes.length) return undefined;
    for (const m of meshes)
      for (const g of m.geo.groups)
        previewParts.push({
          positions: m.geo.positions,
          indices: g.indices,
          color: PREVIEW_COLORS[part] ?? [200, 200, 200],
        });
    const res = await buildSkinnedGlb(rig, meshes, { heroName: hero, part });
    const file = `${part}.glb`;
    fs.writeFileSync(path.join(dir, file), res.glb);
    stats.triangles = res.triangles;
    stats.file = file;
    const lods = LOD_PARTS.has(part) ? await writeLods(part, rig, meshes) : undefined;
    if (lods) stats.lodTriangles = lods.triangles;
    return {
      url: characterUrl(hero, file),
      bones: bindings[0].bones.length,
      triangles: res.triangles,
      ...(lods ? { lods } : {}),
    };
  };

  /** `<part>_lods.glb`: LOD 1…n of the part's meshes, skinned and baked like LOD0 (CharacterPartLods). */
  const writeLods = async (
    part: string,
    rig: Rig,
    meshes: PartMesh[],
  ): Promise<CharacterPartLods | undefined> => {
    const levels = Math.max(1, ...meshes.map((m) => lodCount(m.decoded)));
    const file = `${part}_lods.glb`;
    fs.rmSync(path.join(dir, file), { force: true });
    if (levels < 2) return undefined;
    const strip = untextured();
    const out: SkinnedPartMesh[] = [];
    const triangles: number[] = [];
    const last = new Map<PartMesh, number>(meshes.map((m) => [m, m.geo.triangles]));
    for (let k = 1; k < levels; k++) {
      checkAbort();
      let tris = 0;
      for (const m of meshes) {
        if (k < lodCount(m.decoded)) {
          const geo = extractLod(m.decoded, k);
          last.set(m, geo.triangles);
          if (geo.vertexCount) {
            const skin = skinWeights(m.decoded, geo, m.binding);
            if (skin) bakeBindPose(geo, skin, bindPoseMatrices(rig, m.binding));
            out.push({
              name: m.name,
              geo,
              skin,
              binding: m.binding,
              inverseBinds: m.inverseBinds,
              materials: m.materials.map(strip),
              lod: k,
            });
          }
        }
        tris += last.get(m) ?? 0;
      }
      triangles.push(tris);
    }
    if (!out.length) return undefined;
    const res = await buildSkinnedGlb(rig, out, { heroName: hero, part, lods: levels - 1 });
    fs.writeFileSync(path.join(dir, file), res.glb);
    return { url: characterUrl(hero, file), triangles };
  };

  const bodyPart = await writeSkinned('body', rig3p, bodyBindings, body);
  const headPart = await writeSkinned('head', rig3p, headBindings, head);
  const thirdPersonPreview = previewParts.slice();
  const fpPart = rigFp ? await writeSkinned('fparms', rigFp, fpBindings, fp) : undefined;

  const weapons: CharacterWeapon[] = [];
  for (const it of op.items) {
    if (it.itemKind !== KIND.itemWeapon) continue;
    checkAbort();
    const g = it.groups.findIndex((x) => x.length);
    if (g < 0) continue;
    const model = collectModel(forge, it.groups[g]);
    const bindings = mainFirst(model.bindings.filter((b) => b.meshUid));
    if (!bindings.length) continue;
    // weapon parts may be authored bone-local (magazines, sights): bake them into the model frame
    const rig = buildRig(bindings, uniqueSkeletons(model.skeletons));
    const part = `weapon_${it.slot}`;
    // weapon meshes bind one shared ID material: the look is the item's default skin (layers.ts)
    const skin = defaultWeaponSkin(forge, it.itemUid);
    const meshes = await preparePart(part, rig, bindings, {
      remap: collectMaterialRemaps(forge, model.containers).map,
      skin: skin?.materials,
    });
    if (skin) info.parts[part].skin = skin.skin.toString();
    if (!meshes.length) continue;
    const res = await buildRigidGlb(meshes, {
      heroName: hero,
      part,
      itemUid: it.itemUid.toString(),
    });
    const file = `${part}.glb`;
    fs.writeFileSync(path.join(dir, file), res.glb);
    info.parts[part].triangles = res.triangles;
    info.parts[part].file = file;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const m of meshes)
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k], m.geo.bounds.min[k]);
        max[k] = Math.max(max[k], m.geo.bounds.max[k]);
      }
    const ext = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    weapons.push({
      slot: it.slot,
      itemUid: it.itemUid.toString(),
      url: characterUrl(hero, file),
      lengthM: Math.round(ext * 1000) / 1000,
    });
  }

  const bodyMain = bodyBindings[0];
  const socketHashes = Object.values(SOCKET_BONES).map(boneHash);
  let bones: BoneInfo[] = bodyMain ? manifestBones(rig3p, bodyMain, socketHashes) : [];
  if (!bones.length) {
    bones = createMockCharacter(hero).skeleton.bones;
    complete = false;
  }
  const sockets: CharacterAsset['sockets'] = {};
  for (const [k, name] of Object.entries(SOCKET_BONES) as [keyof typeof SOCKET_BONES, string][])
    if (rig3p.byHash.has(boneHash(name))) sockets[k] = name;

  // heights: top of the third-person geometry, else from the Head bone
  let headTop: number | undefined;
  for (const p of thirdPersonPreview)
    for (let i = 2; i < p.positions.length; i += 3)
      if (headTop === undefined || p.positions[i] > headTop) headTop = p.positions[i];
  const headBone = rig3p.byHash.get(boneHash('Head'));
  const headZ = headBone !== undefined ? rig3p.nodes[headBone].world[14] : undefined;
  if (headTop === undefined && headZ !== undefined) headTop = headZ + 0.18;
  const heights =
    headTop !== undefined
      ? { head: Math.round(headTop * 1000) / 1000, eye: Math.round((headTop - 0.115) * 1000) / 1000 }
      : undefined;

  const m = materials.stats;
  info.materials = {
    materials: m.materials,
    defined: m.defined,
    textures: m.textures,
    remapped: m.remapped,
    skinned: m.skinned,
    real: m.real,
    tinted: m.tinted,
    layered: m.layered,
    layeredChanged: m.layered ? Math.round((1000 * m.layeredChanged) / m.layered) / 1000 : 0,
    eyes: m.eyes,
    films: m.films,
    detailNormals: m.detailNormals,
    detailAngle: m.detailNormals ? Math.round((100 * m.detailAngle) / m.detailNormals) / 100 : 0,
  };
  info.complete = complete && !!bodyMain;
  const asset: CharacterAsset = {
    format: 'r6-character',
    version: 1,
    heroName: hero,
    operatorKey: opInfo.key,
    name: opInfo.name,
    body: bodyPart,
    head: headPart,
    fpArms: fpPart,
    weapons,
    skeleton: { bones },
    sockets,
    heights,
    builtAt: info.builtAt,
  };
  if (previews) writeCharacterPreviews(dir, thirdPersonPreview, bones, { prefix: 'preview_' });
  fs.rmSync(path.join(dir, FP_ANIM_FILE), { force: true });
  ensureFpAnims(forge, dir, weaponItems(weapons), (msg) => ctx.log(`character ${hero}: ${msg}`), nameUid);
  const res = finish(asset);
  ctx.log(
    `character ${hero}: op ${op.operatorUid.toString(16)} body ${bodyPart?.bones ?? 0}j/${bodyPart?.triangles ?? 0}t head ${headPart?.triangles ?? 0}t fp ${fpPart?.triangles ?? 0}t weapons ${weapons.length} bones ${bones.length} in ${info.ms} ms${info.complete ? '' : ' (incomplete)'}`,
  );
  return res;
}
