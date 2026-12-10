/**
 * Attachment builder (unit 55): loadout attachment uid → `<cacheDir>/attachments/<uid>/` with
 *   manifest.json   AttachmentAsset (always rewritten, always last)
 *   model.glb       LOD0 of every binding: attachments in their MOUNT frame, the weapon (role `weapon`) in the
 *                   weapon frame like the character weapon GLBs
 *   reticle_<texture>.png   reticle masks of sights (alpha = mask)
 *   build.json      cache key + stats
 *
 * Materials: the item's default skin replaces the saturated ID material (like `defaultWeaponSkin` for
 * weapons); lens glass (planar groups facing ±Y on sights) and the reticle (shader class 25 / 26) are flagged for
 * the renderer, which draws them itself (see contracts/attachments.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  AttachmentAsset,
  AttachmentLens,
  AttachmentNode,
  AttachmentReticle,
  AttachmentRole,
  Vec3,
} from '@r6/shared';
import { attachmentUrl } from '@r6/shared';
import { kindOf, readSub } from '../character/forgeRead';
import {
  bakeBindPose,
  buildRigidGlb,
  extractLod0,
  type LodGeometry,
  type MaterialInput,
  skinWeights,
} from '../character/glb';
import {
  collectMaterialRemaps,
  defaultWeaponSkin,
  gameKey,
  readCustomShader,
  readMaterialLayers,
  specMap,
} from '../character/index';
import { type CharacterDeps, type MaterialContext, MaterialLoader } from '../character/materials';
import { type BindingRecord, scanU64Refs } from '../character/records';
import { bindPoseMatrices, buildRig } from '../character/rig';
import type { DecodedMesh, JobContext, MaterialDef } from '../contracts';
import { encodePng } from '../core/png';
import { type PreviewMesh, writePreview } from '../core/preview';
import { decodeTextureData, mipForSize, readMaterial, readTextureMap } from '../material';
import { KIND_TEXTURE_SPEC } from '../material/layout';
import { decodeMesh } from '../mesh';
import { hex8, magnificationOf, NODE } from './records';
import {
  mergeSkeletons,
  mountInWeapon,
  nodesInMount,
  type ResolvedAttachment,
  resolveAttachment,
} from './resolve';
import {
  assignPartMaterials,
  type EquippedSkin,
  type ItemSkin,
  itemSkinFor,
  parseAttachmentKey,
  readEquippedSkin,
  type SlotMaterial,
  type WeaponPartSkin,
  weaponPartSkin,
} from './skin';
import { type Xform, xround } from './xform';

/**
 * Bumped when the output format / logic changes (invalidates cached attachment builds). 2 (unit 129): a part
 * whose records could not be read is no longer cached as a final error manifest (`record not found`), and a
 * record of an unknown kind is an error, not an empty model; successful builds are byte-identical to 1.
 */
export const ATTACHMENT_BUILD_VERSION = 2;
/**
 * Unit 85: version of the equipped-skin builds (`<uid>-<skin>` keys) only, checked by the build's own cache
 * test (the asset service stamps `at<ATTACHMENT_BUILD_VERSION>` on every key).
 */
export const ATTACHMENT_SKIN_VERSION = 1;

/**
 * Shader classes of collimated reticles: 25, and 26 (unit 129: new in Y11S4, first on Glaz's EosHolo
 * `379128554145`, whose Y11S3 reticle was class 25), drawn by the renderer instead of the GLB.
 */
export const RETICLE_CLASSES: ReadonlySet<number> = new Set([25, 26]);
/** Material component of the class-26 reticle: `u32 kind, u64 texture spec (87CE3D94), u8` (unit 129). */
export const KIND_RETICLE_MASK = 0x610370c5;

/**
 * The reticle mask of a material whose texture slots are empty (class 26): material → its `610370C5`
 * component → texture spec → texture map. Undefined when there is none.
 */
export async function reticleMask(
  forge: JobContext['forge'],
  material: bigint,
  deps: Pick<CharacterDeps, 'resolveSpec'>,
): Promise<bigint | undefined> {
  const m = readSub(forge, material);
  if (!m) return undefined;
  const has = (v: bigint, kind: number) => forge.index.has(v) && kindOf(forge, v) === kind;
  for (const c of scanU64Refs(m.payload, (v) => has(v, KIND_RETICLE_MASK), material)) {
    const cs = readSub(forge, c);
    if (!cs) continue;
    for (const spec of scanU64Refs(cs.payload, (v) => has(v, KIND_TEXTURE_SPEC), c)) {
      const map = await deps.resolveSpec?.(forge, spec);
      if (map !== undefined) return map;
    }
  }
  return undefined;
}

/**
 * The class-26 reticle's texture is a multi-channel signed distance field (unit 129): the shape is where the
 * median of R, G and B is above 0.5 (each channel alone has the far-field corner blocks MSDF generators
 * leave), alpha is opaque. The renderer takes reticles as alpha masks, so the field is turned into one.
 */
export const RETICLE_MSDF_CLASS = 26;
/** Upscale of an MSDF reticle when it is turned into a mask (128² → 512²: the edge stays sharp). */
const MSDF_UPSCALE = 4;
/** Median change over one output pixel at the edge (judgement: a 4-texel field range at 4× upscale). */
const MSDF_EDGE = 0.5 / (4 * MSDF_UPSCALE);

/**
 * MSDF → alpha mask (white, alpha = coverage), `scale`× larger: each output pixel samples the three channels
 * bilinearly, takes their median and maps it to coverage over about one output pixel around 0.5.
 */
export function msdfMask(
  rgba: Uint8Array,
  width: number,
  height: number,
  scale = MSDF_UPSCALE,
): { rgba: Uint8Array; width: number; height: number } {
  const w = width * scale;
  const h = height * scale;
  const out = new Uint8Array(w * h * 4);
  const at = (x: number, y: number, c: number) =>
    rgba[(Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))) * 4 + c];
  const ch = [0, 0, 0];
  for (let y = 0; y < h; y++) {
    const sy = (y + 0.5) / scale - 0.5;
    const y0 = Math.floor(sy);
    const fy = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = (x + 0.5) / scale - 0.5;
      const x0 = Math.floor(sx);
      const fx = sx - x0;
      for (let c = 0; c < 3; c++) {
        const a = at(x0, y0, c) * (1 - fx) + at(x0 + 1, y0, c) * fx;
        const b = at(x0, y0 + 1, c) * (1 - fx) + at(x0 + 1, y0 + 1, c) * fx;
        ch[c] = (a * (1 - fy) + b * fy) / 255;
      }
      const m = Math.max(Math.min(ch[0], ch[1]), Math.min(Math.max(ch[0], ch[1]), ch[2]));
      const cover = Math.min(1, Math.max(0, (m - 0.5) / MSDF_EDGE + 0.5));
      const o = (y * w + x) * 4;
      out[o] = 255;
      out[o + 1] = 255;
      out[o + 2] = 255;
      out[o + 3] = Math.round(cover * 255);
    }
  }
  return { rgba: out, width: w, height: h };
}

/** Largest reticle mask edge written (the 2.5x reticle is 512×1024). */
const RETICLE_MAX_EDGE = 1024;
/** Lens test: planar within this thickness (m) along Y … */
const LENS_MAX_THICKNESS = 0.006;
/** … with the mean normal this close to ±Y. */
const LENS_MIN_FACING = 0.85;

const PREVIEW_COLORS: [number, number, number][] = [
  [196, 190, 176],
  [120, 170, 220],
  [222, 150, 96],
  [140, 200, 120],
  [210, 120, 170],
  [230, 210, 100],
];

/** Default mount socket of each role when no binding names one. */
const DEFAULT_MOUNT: Partial<Record<AttachmentRole, number>> = {
  sight: NODE.sightMount,
  barrel: NODE.barrelMount,
  grip: NODE.gripMount,
  underBarrel: NODE.underBarrelMount,
  magazine: NODE.magazine,
};

export interface BuildAttachmentOptions {
  /** Dependency overrides (tests); default = units 10/11. */
  deps?: Partial<CharacterDeps>;
  /** Also write preview.png (perspective, slot colours). */
  previews?: boolean;
}

export interface AttachmentBuildInfo {
  version: number;
  gameKey: string;
  uid: string;
  textureTier: number;
  complete: boolean;
  error?: string;
  builtAt: string;
  ms: number;
  role: AttachmentRole;
  kind?: string;
  name?: string;
  bindings: number;
  decoded: number;
  failed: number;
  /** Bindings on a bone the attachment skeleton cannot place in the mount frame (magazine rounds). */
  unplaced: number;
  /** Bindings whose mesh is not in the installed forges (charms in an absent forge). */
  missingMeshes: number;
  movedEntities: number;
  triangles: number;
  primitives: number;
  lenses: number;
  reticles: number;
  skinSlots: number;
  materials?: { materials: number; defined: number; textures: number };
  /** Unit 85: equipped-skin builds only. */
  skinVersion?: number;
  equippedSkin?: AttachmentAsset['equippedSkin'];
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Directory key of a uid (decimal, path-safe). */
export function attachmentKey(uid: string): string {
  const s = uid.trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return BigInt(s).toString();
  return /^\d{1,20}$/.test(s) ? s : s.replace(/[^\w.-]/g, '_') || '_';
}

const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Apply a column-major 4×4 matrix to positions and (rotation part) normals in place. */
export function bakeColumnMajor(geo: LodGeometry, m: readonly number[]): void {
  const p = geo.positions;
  for (let i = 0; i < geo.vertexCount; i++) {
    const x = p[i * 3];
    const y = p[i * 3 + 1];
    const z = p[i * 3 + 2];
    p[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
    p[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    p[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  const n = geo.normals;
  if (n)
    for (let i = 0; i < geo.vertexCount; i++) {
      const x = n[i * 3];
      const y = n[i * 3 + 1];
      const z = n[i * 3 + 2];
      const a = m[0] * x + m[4] * y + m[8] * z;
      const b = m[1] * x + m[5] * y + m[9] * z;
      const c = m[2] * x + m[6] * y + m[10] * z;
      const l = Math.hypot(a, b, c) || 1;
      n[i * 3] = a / l;
      n[i * 3 + 1] = b / l;
      n[i * 3 + 2] = c / l;
    }
  recomputeBounds(geo);
}

/** Column-major matrix of a rigid transform. */
export function xformMatrix(x: Xform): number[] {
  const [qx, qy, qz, qw] = x.q;
  const m = [
    1 - 2 * (qy * qy + qz * qz),
    2 * (qx * qy + qz * qw),
    2 * (qx * qz - qy * qw),
    0,
    2 * (qx * qy - qz * qw),
    1 - 2 * (qx * qx + qz * qz),
    2 * (qy * qz + qx * qw),
    0,
    2 * (qx * qz + qy * qw),
    2 * (qy * qz - qx * qw),
    1 - 2 * (qx * qx + qy * qy),
    0,
    x.p[0],
    x.p[1],
    x.p[2],
    1,
  ];
  return m;
}

/** Column-major a × b. */
export function mul4(a: readonly number[], b: readonly number[]): number[] {
  const o = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      o[c * 4 + r] = s;
    }
  return o;
}

function recomputeBounds(geo: LodGeometry): void {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < geo.vertexCount; i++)
    for (let k = 0; k < 3; k++) {
      const v = geo.positions[i * 3 + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  geo.bounds = { min, max };
}

export interface GroupShape {
  min: [number, number, number];
  max: [number, number, number];
  meanNormal: [number, number, number];
}

/** Bounds and mean normal of one index group. */
export function groupShape(geo: LodGeometry, indices: ArrayLike<number>): GroupShape {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const nm: [number, number, number] = [0, 0, 0];
  for (let j = 0; j < indices.length; j++) {
    const i = indices[j];
    for (let k = 0; k < 3; k++) {
      const v = geo.positions[i * 3 + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
      if (geo.normals) nm[k] += geo.normals[i * 3 + k];
    }
  }
  const n = Math.max(1, indices.length);
  return { min, max, meanNormal: [nm[0] / n, nm[1] / n, nm[2] / n] };
}

/** Untextured, strongly saturated colour: the shared ID material the item's skin stands in for. */
export function isIdMaterial(def: Pick<MaterialDef, 'albedo' | 'color'> | undefined): boolean {
  if (!def || def.albedo) return false;
  const [r, g, b] = def.color;
  return Math.max(r, g, b) - Math.min(r, g, b) > 0.5;
}

/**
 * Lens glass of a sight: a planar group facing ±Y (along the sight axis), not the ID material and not
 * textured. Heuristic — the material records carry no glass flag (attachments.md).
 */
export function isLensGroup(
  shape: GroupShape,
  def: Pick<MaterialDef, 'albedo' | 'color'> | undefined,
): boolean {
  if (!def || def.albedo || isIdMaterial(def)) return false;
  const thick = shape.max[1] - shape.min[1];
  return thick <= LENS_MAX_THICKNESS && Math.abs(shape.meanNormal[1]) >= LENS_MIN_FACING;
}

/** Black, non-planar inner surface of a scope (the tube seen around the eyepiece). */
export function isTubeGroup(shape: GroupShape, def: Pick<MaterialDef, 'color'> | undefined): boolean {
  if (!def) return false;
  const [r, g, b] = def.color;
  return (
    Math.max(r, g, b) < 0.02 && Math.abs(shape.meanNormal[1]) < 0.5 && shape.max[1] - shape.min[1] > 0.03
  );
}

/**
 * Affine uv map of a planar quad facing ±Y: uv = origin + du·(x − minX) + dv·(z − minZ), least squares over the
 * group's vertices.
 */
export function quadUvMap(
  geo: LodGeometry,
  indices: ArrayLike<number>,
  min: [number, number, number],
): AttachmentReticle['uv'] | undefined {
  if (!geo.uv0) return undefined;
  const verts = [...new Set(Array.from(indices))];
  if (verts.length < 3) return undefined;
  // normal equations for [1, x, z] → u and v
  const A = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const bu = [0, 0, 0];
  const bv = [0, 0, 0];
  for (const i of verts) {
    const row = [1, geo.positions[i * 3] - min[0], geo.positions[i * 3 + 2] - min[2]];
    for (let a = 0; a < 3; a++) {
      for (let b = 0; b < 3; b++) A[a][b] += row[a] * row[b];
      bu[a] += row[a] * geo.uv0[i * 2];
      bv[a] += row[a] * geo.uv0[i * 2 + 1];
    }
  }
  const su = solve3(A, bu);
  const sv = solve3(A, bv);
  if (!su || !sv) return undefined;
  return {
    origin: [r6(su[0]), r6(sv[0])],
    du: [r4(su[1]), r4(sv[1])],
    dv: [r4(su[2]), r4(sv[2])],
  };
}

function solve3(A: number[][], b: number[]): number[] | undefined {
  const m = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-12) return undefined;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 4; k++) m[r][k] -= f * m[c][k];
    }
  }
  return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
}

/** Most common first bone of the bindings (the socket the attachment mounts on). */
export function mountOf(bindings: BindingRecord[], role: AttachmentRole): number | undefined {
  const count = new Map<number, number>();
  for (const b of bindings) {
    const h = b.bones[0]?.hash;
    if (h === undefined || h === NODE.bullets) continue;
    count.set(h >>> 0, (count.get(h >>> 0) ?? 0) + 1);
  }
  let best: number | undefined;
  for (const [h, n] of count) if (best === undefined || n > (count.get(best) ?? 0)) best = h;
  return best ?? DEFAULT_MOUNT[role];
}

function nodeJson(x: Xform): AttachmentNode {
  return xround(x) as AttachmentNode;
}

interface Prepared {
  name: string;
  geo: LodGeometry;
  binding: BindingRecord;
}

/** Resolve + write one attachment. Never throws for data problems (the manifest carries `error`). */
export async function buildAttachment(
  ctx: JobContext,
  uid: string,
  opts: BuildAttachmentOptions = {},
): Promise<AttachmentAsset> {
  const t0 = performance.now();
  const key = attachmentKey(uid);
  const dir = path.join(ctx.cacheDir, 'attachments', key);
  fs.mkdirSync(dir, { recursive: true });
  const manifestFile = path.join(dir, 'manifest.json');
  const buildFile = path.join(dir, 'build.json');
  const gk = gameKey(ctx.forge);

  const parsedKey = parseAttachmentKey(key);
  const skinKey = parsedKey?.skin;
  if (!ctx.force) {
    const prev = readJson<AttachmentBuildInfo>(buildFile);
    const cached = readJson<AttachmentAsset>(manifestFile);
    if (
      prev?.complete &&
      cached?.format === 'r6-attachment' &&
      prev.version === ATTACHMENT_BUILD_VERSION &&
      prev.gameKey === gk &&
      prev.textureTier === ctx.textureTier &&
      (!skinKey || prev.skinVersion === ATTACHMENT_SKIN_VERSION)
    ) {
      fs.writeFileSync(manifestFile, JSON.stringify(cached)); // the asset service checks the mtime
      return cached;
    }
  }

  const deps: CharacterDeps = {
    decodeMesh: opts.deps?.decodeMesh ?? decodeMesh,
    readMaterial: opts.deps?.readMaterial ?? readMaterial,
    readTextureMap: opts.deps?.readTextureMap ?? readTextureMap,
    readLayers: opts.deps?.readLayers ?? (async (f, u) => readMaterialLayers(f, u)),
    resolveSpec: opts.deps?.resolveSpec ?? (async (f, spec) => specMap(f, spec)),
    readShader: opts.deps?.readShader ?? (async (f, u) => readCustomShader(f, u)),
  };
  const builtAt = new Date().toISOString();
  for (const f of fs.readdirSync(dir))
    if (f === 'model.glb' || f === 'preview.png' || /^reticle_.*\.png$/.test(f))
      fs.rmSync(path.join(dir, f), { force: true });

  let resolved: ResolvedAttachment;
  const reads = ctx.forge.reader.readErrors;
  const reads0 = reads.count;
  try {
    if (!parsedKey) throw new Error(`invalid uid '${uid}'`);
    resolved = resolveAttachment(ctx.forge, BigInt(parsedKey.uid));
  } catch (e) {
    resolved = {
      uid: 0n,
      role: 'unknown',
      none: false,
      bindings: [],
      skeletons: [],
      movedEntities: 0,
      error: (e as Error).message,
    };
  }
  const info: AttachmentBuildInfo = {
    version: ATTACHMENT_BUILD_VERSION,
    gameKey: gk,
    uid: key,
    textureTier: ctx.textureTier,
    complete: false,
    builtAt,
    ms: 0,
    role: resolved.role,
    kind: resolved.kind !== undefined ? hex8(resolved.kind) : undefined,
    name: resolved.name,
    bindings: resolved.bindings.length,
    decoded: 0,
    failed: 0,
    unplaced: 0,
    missingMeshes: 0,
    movedEntities: resolved.movedEntities,
    triangles: 0,
    primitives: 0,
    lenses: 0,
    reticles: 0,
    skinSlots: 0,
  };
  if (skinKey) info.skinVersion = ATTACHMENT_SKIN_VERSION;
  const asset: AttachmentAsset = {
    format: 'r6-attachment',
    version: 1,
    uid: parsedKey?.uid ?? key,
    role: resolved.role,
    kind: info.kind ?? '',
    builtAt,
  };
  if (resolved.name) asset.name = resolved.name;
  if (resolved.none) asset.none = true;
  // unit 85: the replay's equipped skin (`<uid>-<skin>` keys)
  const equipped = skinKey && !resolved.error ? equippedSkinOf(ctx, resolved, skinKey) : undefined;
  if (equipped) asset.equippedSkin = equipped.info;
  const finish = (): AttachmentAsset => {
    info.ms = Math.round(performance.now() - t0);
    if (asset.equippedSkin) info.equippedSkin = asset.equippedSkin;
    if (asset.error) info.error = asset.error;
    fs.writeFileSync(buildFile, JSON.stringify(info, null, 1));
    fs.writeFileSync(manifestFile, JSON.stringify(asset));
    return asset;
  };
  if (resolved.error) {
    // unit 129: a chain cut by forge reads that failed is not an answer: no manifest, so the asset service
    // reports the part missing and builds it again (a cached error manifest would hide it for good)
    const failed = reads.count - reads0;
    if (failed > 0)
      throw new Error(
        `${resolved.error}: ${failed} forge read${failed === 1 ? '' : 's'} failed (first since the index opened: ${reads.first ?? '?'})`,
      );
    asset.error = resolved.error;
    info.complete = true; // an unresolvable chain is a final answer for this install
    return finish();
  }
  const materials = new MaterialLoader(ctx.forge, ctx.textureTier, deps, ctx.log);
  const defs = new Map<bigint, Promise<MaterialDef | undefined>>();
  const defOf = (u: bigint) => {
    let p = defs.get(u);
    if (!p) {
      p = deps.readMaterial(ctx.forge, u).catch(() => undefined);
      defs.set(u, p);
    }
    return p;
  };
  const decode = async (b: BindingRecord): Promise<LodGeometry | undefined> => {
    if (!b.meshUid || !ctx.forge.index.has(b.meshUid)) {
      info.missingMeshes++;
      return undefined;
    }
    let mesh: DecodedMesh | undefined;
    try {
      mesh = await deps.decodeMesh(ctx.forge, b.meshUid);
    } catch (e) {
      ctx.log(`attachment ${key}: mesh ${b.meshUid}: ${(e as Error).message}`);
    }
    if (!mesh) {
      info.failed++;
      return undefined;
    }
    const geo = extractLod0(mesh);
    return geo.vertexCount ? Object.assign(geo, { mesh }) : undefined;
  };

  const meshes: { name: string; geo: LodGeometry; materials: (MaterialInput | undefined)[] }[] = [];
  let skinUid: string | undefined;

  if (resolved.role === 'weapon') {
    const model = resolved.weaponModel;
    const bindings = (model?.bindings ?? []).filter((b) => b.meshUid);
    info.bindings = bindings.length;
    // bake into the weapon frame through the model's rig, exactly like the character weapon export
    const rig = buildRig(bindings, [...new Map((model?.skeletons ?? []).map((s) => [s.uid, s])).values()]);
    const skin =
      resolved.weaponItem !== undefined ? defaultWeaponSkin(ctx.forge, resolved.weaponItem) : undefined;
    const part = equipped?.part;
    const ownRemap = model ? collectMaterialRemaps(ctx.forge, model.containers).map : undefined;
    // unit 85: the replay weapon part's skin material(s) take the body's (and its dressing's) ID materials
    const partRemap = part ? await partMaterialRemap(part, bindings, defOf) : undefined;
    const matCtx: MaterialContext = {
      remap: partRemap?.size ? new Map([...(ownRemap ?? []), ...partRemap]) : ownRemap,
      skin: skin?.materials,
    };
    const tint = async (uids: bigint[], mats: (MaterialInput | undefined)[]) =>
      partRemap?.size
        ? skinTint(uids, mats, (u) => (partRemap.has(u) ? defOf(partRemap.get(u) as bigint) : undefined))
        : mats;
    for (const [i, b] of bindings.entries()) {
      ctx.signal?.throwIfAborted();
      const geo = await decode(b);
      if (!geo) continue;
      const mesh = (geo as LodGeometry & { mesh: DecodedMesh }).mesh;
      const sw = skinWeights(mesh, geo, b);
      if (sw) bakeBindPose(geo, sw, bindPoseMatrices(rig, b));
      info.decoded++;
      meshes.push({
        name: `weapon_${i}`,
        geo,
        materials: await tint(b.materialUids, await materials.slots(b.materialUids, `w${key}_${i}`, matCtx)),
      });
    }
    const sockets = mergeSkeletons(resolved.weaponSkeletons ?? []);
    // unit 85: extra skin meshes of the weapon part (authored on weapon bones, like attachments on mounts)
    let dressing = 0;
    for (const [i, b] of (part?.dressing?.bindings ?? []).entries()) {
      ctx.signal?.throwIfAborted();
      if (!b.meshUid) continue;
      info.bindings++;
      const bone = b.bones[0];
      const at = bone
        ? (sockets.get(bone.hash >>> 0) ?? (bone.hash >>> 0 === NODE.weaponRoot ? IDENTITY : undefined))
        : IDENTITY;
      if (!at) {
        info.unplaced++;
        continue;
      }
      const geo = await decode(b);
      if (!geo) continue;
      if (bone) bakeColumnMajor(geo, mul4(xformMatrix(at), bone.inverseBind));
      info.decoded++;
      dressing++;
      meshes.push({
        name: `dressing_${i}`,
        geo,
        materials: await tint(b.materialUids, await materials.slots(b.materialUids, `d${key}_${i}`, matCtx)),
      });
    }
    if (asset.equippedSkin && dressing) asset.equippedSkin.dressing = dressing;
    const socketJson: Record<string, AttachmentNode> = {};
    for (const [h, x] of sockets) socketJson[hex8(h)] = nodeJson(x);
    asset.weapon = { itemUid: String(resolved.weaponItem), sockets: socketJson };
    const iron = sockets.get(NODE.aim);
    if (iron) asset.weapon.ironAim = nodeJson(iron).p;
    const muzzle = sockets.get(NODE.muzzle) ?? sockets.get(NODE.barrelMount);
    if (muzzle) asset.weapon.muzzle = nodeJson(muzzle).p;
    if (skin) skinUid = String(skin.skin);
  } else if (!resolved.none) {
    const mount = mountOf(resolved.bindings, resolved.role);
    if (mount !== undefined) asset.mount = hex8(mount);
    const nodes = mount !== undefined ? nodesInMount(resolved.skeletons, mount) : new Map<number, Xform>();
    if (mount !== undefined) {
      const nodeJsonMap: Record<string, AttachmentNode> = {};
      for (const [h, x] of nodes) if (h !== mount) nodeJsonMap[hex8(h)] = nodeJson(x);
      if (Object.keys(nodeJsonMap).length) asset.nodes = nodeJsonMap;
      const inWeapon = mountInWeapon(resolved.skeletons, mount);
      if (inWeapon) asset.mountInWeapon = nodeJson(inWeapon);
    }
    const prepared: Prepared[] = [];
    for (const [i, b] of resolved.bindings.entries()) {
      ctx.signal?.throwIfAborted();
      // mount-frame placement: boneless bindings are authored in the attachment root frame (= mount)
      const bone = b.bones[0];
      let m: number[] | undefined;
      if (!bone) m = undefined;
      else if (bone.hash >>> 0 === mount) m = bone.inverseBind;
      else {
        const at = nodes.get(bone.hash >>> 0);
        if (!at) {
          info.unplaced++;
          continue;
        }
        m = mul4(xformMatrix(at), bone.inverseBind);
      }
      const geo = await decode(b);
      if (!geo) continue;
      if (m) bakeColumnMajor(geo, m);
      info.decoded++;
      prepared.push({ name: `part_${i}`, geo, binding: b });
    }
    const reticles: AttachmentReticle[] = [];
    const lenses: AttachmentLens[] = [];
    const reticleFiles = new Map<bigint, string | undefined>();
    // unit 85: the item's child skin for the replay's equipped skin, else its default skin
    const itemSkin = equipped?.item ?? resolved.skin;
    const skinCtx: MaterialContext = { skin: itemSkin?.materials };
    const tintDef = equipped?.item ? await firstTextured(equipped.item.materials, defOf) : undefined;
    for (const p of prepared) {
      const mats: (MaterialInput | undefined)[] = [];
      const keep: LodGeometry['groups'] = [];
      for (const g of p.geo.groups) {
        const uidMat = p.binding.materialUids[g.slot];
        const def = uidMat !== undefined ? await defOf(uidMat) : undefined;
        const shape = groupShape(p.geo, g.indices);
        const cls = (def as (MaterialDef & { shaderClass?: number }) | undefined)?.shaderClass;
        if (cls !== undefined && RETICLE_CLASSES.has(cls) && def) {
          // unit 129: the Y11S4 reticle shader (class 26) keeps its mask behind a component, not in a slot
          const tex =
            def.albedo ?? (uidMat !== undefined ? await reticleMask(ctx.forge, uidMat, deps) : undefined);
          if (tex !== undefined && !reticleFiles.has(tex))
            reticleFiles.set(tex, await writeReticle(ctx, deps, dir, key, tex, cls === RETICLE_MSDF_CLASS));
          const file = tex !== undefined ? reticleFiles.get(tex) : undefined;
          const uv = quadUvMap(p.geo, g.indices, shape.min);
          reticles.push({
            color: [r4(def.color[0]), r4(def.color[1]), r4(def.color[2])],
            alphaCutoff: r4(def.alphaCutoff ?? 0),
            textureUrl: file ? attachmentUrl(key, file) : undefined,
            center: [
              r6((shape.min[0] + shape.max[0]) / 2),
              r6((shape.min[1] + shape.max[1]) / 2),
              r6((shape.min[2] + shape.max[2]) / 2),
            ],
            size: [r6(shape.max[0] - shape.min[0]), r6(shape.max[2] - shape.min[2])],
            uv: uv ?? { origin: [0, 0], du: [0, 0], dv: [0, 0] },
          });
          continue; // drawn by the renderer (collimated), not part of the GLB
        }
        keep.push(g);
        if (resolved.role === 'sight' && isLensGroup(shape, def) && def) {
          const lens: AttachmentLens = {
            side: shape.meanNormal[1] >= 0 ? 'front' : 'rear',
            center: [
              r6((shape.min[0] + shape.max[0]) / 2),
              r6((shape.min[1] + shape.max[1]) / 2),
              r6((shape.min[2] + shape.max[2]) / 2),
            ],
            size: [r6(shape.max[0] - shape.min[0]), r6(shape.max[2] - shape.min[2])],
            color: [r4(def.color[0]), r4(def.color[1]), r4(def.color[2])],
          };
          lenses.push(lens);
          mats[g.slot] = {
            name: `lens_${key}_${lenses.length - 1}`,
            // opacity: not in the data (the renderer draws its own glass); a see-through default for GLB viewers
            color: [def.color[0], def.color[1], def.color[2], 0.25],
            alphaMode: 'blend',
            doubleSided: true,
            metallic: 0,
            roughness: 0.08,
            extras: { r6: { optic: 'glass', side: lens.side } },
          };
          continue;
        }
        if (resolved.role === 'sight' && isTubeGroup(shape, def)) {
          mats[g.slot] = {
            name: `tube_${key}`,
            color: [0, 0, 0, 1],
            doubleSided: true,
            metallic: 0,
            roughness: 0.9,
            extras: { r6: { optic: 'tube' } },
          };
          continue;
        }
        if (uidMat === undefined) continue;
        const id = isIdMaterial(def);
        if (id && skinCtx.skin?.length) info.skinSlots++;
        const m = await materials.material(uidMat, `a${key}_${p.name}_m${g.slot}`, id ? skinCtx : {});
        mats[g.slot] = id && tintDef ? tintedMaterial(m, tintDef) : m;
      }
      p.geo.groups = keep;
      if (keep.length) meshes.push({ name: p.name, geo: p.geo, materials: mats });
    }
    info.lenses = lenses.length;
    info.reticles = reticles.length;
    if (resolved.role === 'sight') {
      const aim = nodes.get(NODE.aim);
      asset.sight = {
        category: resolved.category,
        magnification: magnificationOf(resolved.name, resolved.category),
        aim: aim ? (nodeJson(aim).p as Vec3) : undefined,
        reticles,
        lenses,
      };
    }
    if (itemSkin) skinUid = String(itemSkin.skin);
  }

  if (!meshes.length) {
    if (!resolved.none && resolved.bindings.length + info.bindings > 0) {
      if (info.missingMeshes && !info.failed) asset.error = 'model not installed';
      else if (info.failed) asset.error = 'meshes could not be decoded';
    }
    info.complete = info.failed === 0;
    return finish();
  }
  const res = await buildRigidGlb(meshes, { uid: key, role: resolved.role, name: resolved.name });
  fs.writeFileSync(path.join(dir, 'model.glb'), res.glb);
  if (opts.previews) {
    const pm: PreviewMesh[] = meshes.flatMap((m, i) =>
      m.geo.groups.map((g) => ({
        positions: m.geo.positions,
        indices: g.indices,
        color: PREVIEW_COLORS[(i + g.slot) % PREVIEW_COLORS.length],
      })),
    );
    writePreview(path.join(dir, 'preview.png'), pm, { view: 'persp', width: 512, height: 512 });
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let primitives = 0;
  for (const m of meshes) {
    primitives += m.geo.groups.length;
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], m.geo.bounds.min[k]);
      max[k] = Math.max(max[k], m.geo.bounds.max[k]);
    }
  }
  info.triangles = res.triangles;
  info.primitives = primitives;
  const ms = materials.stats;
  info.materials = { materials: ms.materials, defined: ms.defined, textures: ms.textures };
  asset.model = {
    url: attachmentUrl(key, 'model.glb'),
    triangles: res.triangles,
    primitives,
    bounds: { min: min.map(r4) as [number, number, number], max: max.map(r4) as [number, number, number] },
    ...(skinUid ? { skin: skinUid } : {}),
  };
  info.complete = info.failed === 0;
  return finish();
}

const IDENTITY: Xform = { p: [0, 0, 0], q: [0, 0, 0, 1] };

type ShadedDef = MaterialDef & { shader?: bigint | string; shaderClass?: number };

interface EquippedSkinResult {
  info: NonNullable<AttachmentAsset['equippedSkin']>;
  /** Role `weapon`: the replay weapon part's skin (version 1 parts). */
  part?: WeaponPartSkin;
  /** Other roles: the item's child skin of the role's weapon skin. */
  item?: ItemSkin;
}

/** Unit 85: resolve the loadout's equipped-skin record for one attachment (never throws). */
export function equippedSkinOf(
  ctx: Pick<JobContext, 'forge' | 'log'>,
  r: Pick<ResolvedAttachment, 'uid' | 'role' | 'none'>,
  record: string,
): EquippedSkinResult {
  const info: EquippedSkinResult['info'] = { record };
  let eq: EquippedSkin | undefined;
  try {
    eq = readEquippedSkin(ctx.forge, BigInt(record));
  } catch (e) {
    ctx.log(`equipped skin ${record}: ${(e as Error).message}`);
  }
  if (!eq) {
    info.missing = 'record';
    return { info };
  }
  if (r.role === 'weapon') {
    const part = weaponPartSkin(ctx.forge, r.uid);
    if (part) info.applied = String(part.appearance);
    else info.missing = 'part';
    return { info, part };
  }
  if (r.none) return { info };
  const ws = eq.slots[r.role];
  if (ws === undefined) {
    info.missing = 'slot';
    return { info };
  }
  info.weaponSkin = String(ws);
  const it = readSub(ctx.forge, r.uid);
  const item = it ? itemSkinFor(ctx.forge, r.uid, it.payload, ws) : undefined;
  if (item) info.applied = String(item.skin);
  else info.missing = 'child';
  return { info, item };
}

/** ID material → the weapon part's skin material, matched by shader (see `assignPartMaterials`). */
async function partMaterialRemap(
  part: WeaponPartSkin,
  bodyBindings: readonly BindingRecord[],
  defOf: (u: bigint) => Promise<MaterialDef | undefined>,
): Promise<Map<bigint, bigint>> {
  const slot = async (uid: bigint): Promise<SlotMaterial> => {
    const shader = ((await defOf(uid)) as ShadedDef | undefined)?.shader;
    return shader !== undefined ? { uid, shader: String(shader) } : { uid };
  };
  const ids = (bs: readonly BindingRecord[]) => [...new Set(bs.flatMap((b) => b.materialUids))];
  const body = await Promise.all(ids(bodyBindings).map(slot));
  const dressing = await Promise.all(ids(part.dressing?.bindings ?? []).map(slot));
  const skin = await Promise.all(part.materials.map(slot));
  return assignPartMaterials(body, dressing, skin);
}

/** First material with an albedo (the one the material loader takes from a skin list). */
async function firstTextured(
  uids: readonly bigint[],
  defOf: (u: bigint) => Promise<MaterialDef | undefined>,
): Promise<MaterialDef | undefined> {
  for (const u of uids) {
    const d = await defOf(u);
    if (d?.albedo) return d;
  }
  return undefined;
}

/**
 * Skin tint: textured class-19 skin materials carry their colour scheme in the header colour (tans, greens,
 * blues across the install's child skins; white on default finishes), applied as the albedo factor. Other
 * materials, and white headers, are returned unchanged.
 */
export function tintedMaterial(m: MaterialInput | undefined, def: MaterialDef): MaterialInput | undefined {
  const d = def as ShadedDef;
  if (!m || !d.albedo || d.shaderClass !== 19) return m;
  const [r, g, b] = d.color;
  if (r > 0.99 && g > 0.99 && b > 0.99) return m;
  return { ...m, name: `${m.name}_tint`, color: [r, g, b, m.color[3]] };
}

async function skinTint(
  uids: readonly bigint[],
  mats: (MaterialInput | undefined)[],
  defFor: (u: bigint) => Promise<MaterialDef | undefined> | undefined,
): Promise<(MaterialInput | undefined)[]> {
  const out = [...mats];
  for (const [i, u] of uids.entries()) {
    const def = await defFor(u);
    if (def) out[i] = tintedMaterial(out[i], def);
  }
  return out;
}

/** Decode a reticle mask texture and write it as PNG; returns the file name. */
async function writeReticle(
  ctx: JobContext,
  deps: CharacterDeps,
  dir: string,
  key: string,
  tex: bigint,
  msdf = false,
): Promise<string | undefined> {
  try {
    const td = await deps.readTextureMap(ctx.forge, tex, ctx.textureTier);
    if (!td) return undefined;
    const raw = await decodeTextureData(td, mipForSize(td, RETICLE_MAX_EDGE));
    if (!raw) return undefined;
    const img = msdf ? msdfMask(raw.rgba, raw.width, raw.height) : raw;
    const file = `reticle_${tex}.png`;
    fs.writeFileSync(path.join(dir, file), encodePng(img.rgba, img.width, img.height));
    return file;
  } catch (e) {
    ctx.log(`attachment ${key}: reticle texture ${tex}: ${(e as Error).message}`);
    return undefined;
  }
}

/** Build several attachments (progress per uid). */
export async function buildAttachments(
  ctx: JobContext,
  uids: string[],
  opts: BuildAttachmentOptions = {},
): Promise<AttachmentAsset[]> {
  const out: AttachmentAsset[] = [];
  for (let i = 0; i < uids.length; i++) {
    ctx.signal?.throwIfAborted();
    ctx.progress({ phase: 'attachments', done: i, total: uids.length, message: uids[i] });
    try {
      out.push(await buildAttachment(ctx, uids[i], opts));
    } catch (e) {
      // one broken attachment never fails the batch: no manifest → the asset service reports it missing
      if (ctx.signal?.aborted) throw e;
      ctx.log(`attachment ${uids[i]}: ${(e as Error).message}`);
    }
  }
  ctx.progress({ phase: 'done', done: uids.length, total: uids.length });
  return out;
}
