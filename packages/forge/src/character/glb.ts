/**
 * GLB writers (@gltf-transform/core) for character parts. Geometry stays in the game model frame
 * (metres, Z up, +Y forward); the renderer applies `worldToThree` to the root.
 *
 * - Skinned part: every rig node becomes a glTF node (TRS, `extras.hash` = bone CRC32, name =
 *   Mixamo-style name or `b_XXXXXXXX`); each binding becomes one mesh at the scene root with its own
 *   standard glTF skin (joints = binding bones in binding order, inverseBindMatrices = inverse of
 *   the rig bind matrices, vertices baked to that pose). All parts of one character share node names,
 *   so skins can be re-bound by name.
 * - Rigid part (weapons): LOD0 mesh in its own model frame, no skin.
 */
import { Document, type Material, type Node, NodeIO, type Skin, type Texture } from '@gltf-transform/core';
import type { DecodedMesh } from '../contracts';
import { filmDepthMask, type TriangleSoup } from './eyeFilm';
import type { BindingRecord } from './records';
import type { Rig } from './rig';

export interface MaterialInput {
  name: string;
  color: [number, number, number, number];
  alphaMode?: 'opaque' | 'mask' | 'blend';
  alphaCutoff?: number;
  doubleSided?: boolean;
  /** PNG bytes. */
  baseColorPng?: Uint8Array;
  normalPng?: Uint8Array;
  /** glTF ORM image (R occlusion, G roughness, B metal): occlusion + metallic-roughness texture. */
  ormPng?: Uint8Array;
  /**
   * Emissive texture (sRGB PNG) with an emissive factor of 0: on the eye shaders it carries the matcap
   * ("SecondaryEnv") that the renderer samples by reflection vector (unit 48).
   */
  emissivePng?: Uint8Array;
  /** Metallic / roughness factors (default 0 / 0.75, or 1 / 1 with an ORM map). */
  metallic?: number;
  roughness?: number;
  /**
   * Eye film `DepthScale`: the primitive gets a COLOR_0 (rgb 1, alpha = saturate(gap to the opaque
   * geometry of the part · depthFade)), the baked depth fade of eyeFilm.ts.
   */
  depthFade?: number;
  /** glTF material extras (three: `material.userData`), e.g. `{ r6: { shader: 'eye' } }`. */
  extras?: Record<string, unknown>;
}

export interface LodGeometry {
  vertexCount: number;
  positions: Float32Array<ArrayBuffer>;
  normals?: Float32Array<ArrayBuffer>;
  uv0?: Float32Array<ArrayBuffer>;
  /** Source vertex index of each compacted vertex. */
  source: Uint32Array<ArrayBuffer>;
  groups: { slot: number; indices: Uint32Array<ArrayBuffer> }[];
  triangles: number;
  bounds: { min: [number, number, number]; max: [number, number, number] };
}

/** LOD0 triangles (all indices when the mesh has no LOD table), vertices compacted to the used set. */
export function extractLod0(mesh: DecodedMesh): LodGeometry {
  return extractLod(mesh, 0);
}

/** LODs in a mesh's island table (1 when it has none). */
export function lodCount(mesh: DecodedMesh): number {
  return Math.max(1, mesh.lods.filter((l) => l.submeshes.length).length);
}

/**
 * The triangles of LOD `level` (the game's own reduced meshes: the island table's later LODs index the same
 * vertex buffer), vertices compacted to the used set. Level 0 without a LOD table takes every index.
 */
export function extractLod(mesh: DecodedMesh, level: number): LodGeometry {
  const subs = mesh.lods[level]?.submeshes?.length
    ? mesh.lods[level].submeshes
    : level === 0
      ? [{ start: 0, count: mesh.indices.length, slot: 0 }]
      : [];
  const remap = new Int32Array(mesh.vertexCount).fill(-1);
  const source: number[] = [];
  const bySlot = new Map<number, number[]>();
  for (const sm of subs) {
    const out = bySlot.get(sm.slot) ?? [];
    bySlot.set(sm.slot, out);
    const end = Math.min(mesh.indices.length, sm.start + sm.count);
    for (let i = sm.start; i + 2 < end; i += 3) {
      const a = mesh.indices[i];
      const b = mesh.indices[i + 1];
      const c = mesh.indices[i + 2];
      if (a === b || b === c || a === c) continue; // padding / degenerate
      if (a >= mesh.vertexCount || b >= mesh.vertexCount || c >= mesh.vertexCount) continue;
      for (const v of [a, b, c]) {
        if (remap[v] < 0) {
          remap[v] = source.length;
          source.push(v);
        }
        out.push(remap[v]);
      }
    }
  }
  const n = source.length;
  const positions = new Float32Array(n * 3);
  const normals = mesh.normals ? new Float32Array(n * 3) : undefined;
  const uv0 = mesh.uv0 ? new Float32Array(n * 2) : undefined;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    const v = source[i];
    for (let k = 0; k < 3; k++) {
      const x = mesh.positions[v * 3 + k];
      positions[i * 3 + k] = x;
      if (x < min[k]) min[k] = x;
      if (x > max[k]) max[k] = x;
    }
    if (normals && mesh.normals) {
      const x = mesh.normals[v * 3];
      const y = mesh.normals[v * 3 + 1];
      const z = mesh.normals[v * 3 + 2];
      const l = Math.hypot(x, y, z);
      if (l > 1e-6) {
        normals[i * 3] = x / l;
        normals[i * 3 + 1] = y / l;
        normals[i * 3 + 2] = z / l;
      } else normals[i * 3 + 2] = 1;
    }
    if (uv0 && mesh.uv0) {
      uv0[i * 2] = mesh.uv0[v * 2];
      uv0[i * 2 + 1] = 1 - mesh.uv0[v * 2 + 1]; // DecodedMesh is GL-flipped; glTF uses a top-left origin
    }
  }
  const groups = [...bySlot]
    .filter(([, idx]) => idx.length)
    .sort((a, b) => a[0] - b[0])
    .map(([slot, idx]) => ({ slot, indices: Uint32Array.from(idx) }));
  const triangles = groups.reduce((s, g) => s + g.indices.length / 3, 0);
  if (!n) {
    min.fill(0);
    max.fill(0);
  }
  return {
    vertexCount: n,
    positions,
    normals,
    uv0,
    source: Uint32Array.from(source),
    groups,
    triangles,
    bounds: { min, max },
  };
}

export interface SkinWeights {
  /** Joint index into the binding (4 per vertex). */
  joints: Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer>;
  /** Normalised weights (4 per vertex, sum 1). */
  weights: Float32Array<ArrayBuffer>;
  /** Vertices that had no usable influence (bound to joint 0). */
  unbound: number;
}

/**
 * Map decoded joints to binding joint indices. `bonePalette` (bone hash per decoded joint index)
 * is honoured when its hashes belong to the binding; otherwise decoded joints index the binding.
 */
export function skinWeights(
  mesh: DecodedMesh,
  geo: LodGeometry,
  binding: BindingRecord,
): SkinWeights | undefined {
  if (!mesh.joints || !mesh.weights || !binding.bones.length) return undefined;
  const count = binding.bones.length;
  const byHash = new Map(binding.bones.map((b, i) => [b.hash >>> 0, i]));
  const pal = mesh.bonePalette;
  const usePalette = !!pal?.length && pal.every((h) => byHash.has(h >>> 0));
  const n = geo.vertexCount;
  const joints = count <= 256 ? new Uint8Array(n * 4) : new Uint16Array(n * 4);
  const weights = new Float32Array(n * 4);
  let unbound = 0;
  const jj = [0, 0, 0, 0];
  const ww = [0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const v = geo.source[i];
    let used = 0;
    for (let k = 0; k < 4; k++) {
      const w = mesh.weights[v * 4 + k];
      const src = mesh.joints[v * 4 + k];
      const j = usePalette ? byHash.get((pal as number[])[src] >>> 0) : src < count ? src : undefined;
      if (!(w > 0) || j === undefined) continue;
      const dup = jj.slice(0, used).indexOf(j);
      if (dup >= 0) ww[dup] += w;
      else {
        jj[used] = j;
        ww[used] = w;
        used++;
      }
    }
    let sum = 0;
    for (let k = 0; k < used; k++) sum += ww[k];
    if (!used || !(sum > 0)) {
      unbound++;
      weights[i * 4] = 1;
      continue;
    }
    for (let k = 0; k < used; k++) {
      joints[i * 4 + k] = jj[k];
      weights[i * 4 + k] = ww[k] / sum;
    }
  }
  return { joints, weights, unbound };
}

/**
 * Bake the bind pose into the vertices: p' = Σ wₖ (W(jₖ) · IBₖ) p (normals with the 3×3 part).
 * Afterwards the skin's inverse binds are simply inverse(W) (see `rigInverseBinds`). A no-op when
 * every matrix is the identity (mesh authored in the rig frame, e.g. the main body). Returns the
 * largest vertex displacement.
 */
export function bakeBindPose(geo: LodGeometry, skin: SkinWeights, matrices: number[][]): number {
  const isId = (m: number[]) => m.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-5);
  if (matrices.every(isId)) return 0;
  const { positions: P, normals: N } = geo;
  let maxMove = 0;
  const b = new Float64Array(12);
  for (let i = 0; i < geo.vertexCount; i++) {
    b.fill(0);
    for (let k = 0; k < 4; k++) {
      const w = skin.weights[i * 4 + k];
      if (!w) continue;
      const m = matrices[skin.joints[i * 4 + k]];
      for (let c = 0; c < 4; c++) for (let r = 0; r < 3; r++) b[c * 3 + r] += w * m[c * 4 + r];
    }
    const x = P[i * 3];
    const y = P[i * 3 + 1];
    const z = P[i * 3 + 2];
    const nx = b[0] * x + b[3] * y + b[6] * z + b[9];
    const ny = b[1] * x + b[4] * y + b[7] * z + b[10];
    const nz = b[2] * x + b[5] * y + b[8] * z + b[11];
    maxMove = Math.max(maxMove, Math.hypot(nx - x, ny - y, nz - z));
    P[i * 3] = nx;
    P[i * 3 + 1] = ny;
    P[i * 3 + 2] = nz;
    if (N) {
      const a = N[i * 3];
      const c = N[i * 3 + 1];
      const d = N[i * 3 + 2];
      const qx = b[0] * a + b[3] * c + b[6] * d;
      const qy = b[1] * a + b[4] * c + b[7] * d;
      const qz = b[2] * a + b[5] * c + b[8] * d;
      const l = Math.hypot(qx, qy, qz) || 1;
      N[i * 3] = qx / l;
      N[i * 3 + 1] = qy / l;
      N[i * 3 + 2] = qz / l;
    }
  }
  const { min, max } = geo.bounds;
  min.fill(Infinity);
  max.fill(-Infinity);
  for (let i = 0; i < geo.vertexCount; i++)
    for (let k = 0; k < 3; k++) {
      const v = P[i * 3 + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  return maxMove;
}

// ─────────────── document building ───────────────

/** Per-document caches: one glTF material per input, one texture per PNG, one default per slot. */
interface DocCache {
  materials: Map<MaterialInput, Material>;
  textures: Map<Uint8Array, Texture>;
  defaults: Map<number, MaterialInput>;
}

const newCache = (): DocCache => ({ materials: new Map(), textures: new Map(), defaults: new Map() });

function texture(doc: Document, cache: DocCache, png: Uint8Array, name: string): Texture {
  let tex = cache.textures.get(png);
  if (!tex) {
    tex = doc.createTexture(name).setImage(png).setMimeType('image/png');
    cache.textures.set(png, tex);
  }
  return tex;
}

function addMaterial(doc: Document, cache: DocCache, m: MaterialInput): Material {
  const mat = doc
    .createMaterial(m.name)
    .setBaseColorFactor(m.color)
    .setMetallicFactor(0)
    .setRoughnessFactor(0.75)
    .setDoubleSided(!!m.doubleSided);
  if (m.alphaMode === 'mask') mat.setAlphaMode('MASK').setAlphaCutoff(m.alphaCutoff ?? 0.5);
  else if (m.alphaMode === 'blend') mat.setAlphaMode('BLEND');
  if (m.baseColorPng) mat.setBaseColorTexture(texture(doc, cache, m.baseColorPng, `${m.name}_albedo`));
  if (m.normalPng) mat.setNormalTexture(texture(doc, cache, m.normalPng, `${m.name}_normal`));
  if (m.ormPng) {
    const orm = texture(doc, cache, m.ormPng, `${m.name}_orm`);
    mat.setMetallicFactor(1).setRoughnessFactor(1).setMetallicRoughnessTexture(orm).setOcclusionTexture(orm);
  }
  if (m.metallic !== undefined) mat.setMetallicFactor(m.metallic);
  if (m.roughness !== undefined) mat.setRoughnessFactor(m.roughness);
  if (m.emissivePng)
    mat
      .setEmissiveTexture(texture(doc, cache, m.emissivePng, `${m.name}_matcap`))
      .setEmissiveFactor([0, 0, 0]);
  if (m.extras) mat.setExtras(m.extras);
  return mat;
}

const DEFAULT_COLORS: [number, number, number][] = [
  [0.42, 0.42, 0.38],
  [0.3, 0.32, 0.3],
  [0.55, 0.5, 0.42],
  [0.25, 0.25, 0.27],
  [0.6, 0.47, 0.38],
  [0.36, 0.38, 0.33],
  [0.48, 0.48, 0.5],
  [0.2, 0.21, 0.2],
];

export function defaultMaterial(name: string, slot: number): MaterialInput {
  const c = DEFAULT_COLORS[slot % DEFAULT_COLORS.length];
  return { name, color: [c[0], c[1], c[2], 1] };
}

function addMeshPrimitives(
  doc: Document,
  name: string,
  geo: LodGeometry,
  materials: (MaterialInput | undefined)[],
  cache: DocCache,
  skin?: SkinWeights,
  occluders: readonly TriangleSoup[] = [],
) {
  const buffer = doc.getRoot().listBuffers()[0];
  const mesh = doc.createMesh(name);
  const pos = doc.createAccessor(`${name}_pos`, buffer).setType('VEC3').setArray(geo.positions);
  const nrm = geo.normals && doc.createAccessor(`${name}_nrm`, buffer).setType('VEC3').setArray(geo.normals);
  const uv = geo.uv0 && doc.createAccessor(`${name}_uv0`, buffer).setType('VEC2').setArray(geo.uv0);
  const jnt = skin && doc.createAccessor(`${name}_joints`, buffer).setType('VEC4').setArray(skin.joints);
  const wgt = skin && doc.createAccessor(`${name}_weights`, buffer).setType('VEC4').setArray(skin.weights);
  for (const g of geo.groups) {
    const idx =
      geo.vertexCount <= 65535 ? Uint16Array.from(g.indices) : (g.indices as Uint32Array<ArrayBuffer>);
    const prim = doc
      .createPrimitive()
      .setAttribute('POSITION', pos)
      .setIndices(doc.createAccessor(`${name}_idx${g.slot}`, buffer).setType('SCALAR').setArray(idx));
    if (nrm) prim.setAttribute('NORMAL', nrm);
    if (uv) prim.setAttribute('TEXCOORD_0', uv);
    if (jnt && wgt) prim.setAttribute('JOINTS_0', jnt).setAttribute('WEIGHTS_0', wgt);
    let mi = materials[g.slot];
    if (!mi) {
      mi = cache.defaults.get(g.slot) ?? defaultMaterial(`default_slot${g.slot}`, g.slot);
      cache.defaults.set(g.slot, mi);
    }
    if (mi.depthFade)
      prim.setAttribute(
        'COLOR_0',
        doc
          .createAccessor(`${name}_fade${g.slot}`, buffer)
          .setType('VEC4')
          .setArray(filmDepthMask(geo.positions, g.indices, occluders, mi.depthFade)),
      );
    let mat = cache.materials.get(mi);
    if (!mat) {
      mat = addMaterial(doc, cache, mi);
      cache.materials.set(mi, mat);
    }
    prim.setMaterial(mat);
    mesh.addPrimitive(prim);
  }
  return mesh;
}

function newDoc(extras: Record<string, unknown>): {
  doc: Document;
  scene: ReturnType<Document['createScene']>;
} {
  const doc = new Document();
  doc.createBuffer('main');
  const scene = doc
    .createScene('character')
    .setExtras({ frame: 'game-model (m, Z up, +Y forward)', ...extras });
  doc.getRoot().setDefaultScene(scene);
  doc.getRoot().getAsset().generator = 'r6-replay-viewer forge/character';
  return { doc, scene };
}

export interface SkinnedPartMesh {
  name: string;
  geo: LodGeometry;
  skin?: SkinWeights;
  binding: BindingRecord;
  /** Inverse bind per binding bone (rig-consistent, see `rigInverseBinds`); default: the binding's. */
  inverseBinds?: number[][];
  materials: (MaterialInput | undefined)[];
  /**
   * LOD level (default 0). A LOD file holds several levels: an eye film's depth fade sees only the opaque
   * geometry of its own level, and the node is named `<name>_lod<level>` with extras
   * `{ r6lod: { level, node: <name> } }` (the LOD0 node it stands in for).
   */
  lod?: number;
}

export interface GlbResult {
  glb: Uint8Array;
  triangles: number;
  vertices: number;
  /** Joint count of the first (main) skin. */
  joints: number;
}

/** Opaque and alpha-tested triangles of a part: what an eye film's depth fade sees behind it. */
function opaqueSoup(
  meshes: readonly { geo: LodGeometry; materials: (MaterialInput | undefined)[] }[],
): TriangleSoup[] {
  const out: TriangleSoup[] = [];
  for (const m of meshes)
    for (const g of m.geo.groups)
      if (m.materials[g.slot]?.alphaMode !== 'blend')
        out.push({ positions: m.geo.positions, indices: g.indices });
  return out;
}

/** Build a GLB with the full rig hierarchy and one skinned mesh per binding. */
export async function buildSkinnedGlb(
  rig: Rig,
  meshes: SkinnedPartMesh[],
  extras: Record<string, unknown> = {},
): Promise<GlbResult> {
  const { doc, scene } = newDoc(extras);
  const buffer = doc.getRoot().listBuffers()[0];
  const nodes: Node[] = rig.nodes.map((n) =>
    doc
      .createNode(n.name)
      .setTranslation([n.t[0], n.t[1], n.t[2]])
      .setRotation([n.q[0], n.q[1], n.q[2], n.q[3]])
      .setScale([n.s[0], n.s[1], n.s[2]])
      .setExtras({ hash: n.hash >>> 0 }),
  );
  const rootOf = (i: number) => {
    let r = i;
    while (rig.nodes[r].parent >= 0) r = rig.nodes[r].parent;
    return r;
  };
  rig.nodes.forEach((n, i) => {
    if (n.parent >= 0) nodes[n.parent].addChild(nodes[i]);
    else scene.addChild(nodes[i]);
  });
  const cache = newCache();
  let triangles = 0;
  let vertices = 0;
  let joints = 0;
  const films = meshes.some((m) => m.materials.some((x) => x?.depthFade));
  const soups = new Map<number, TriangleSoup[]>();
  const occludersOf = (lod: number) => {
    let o = soups.get(lod);
    if (!o) {
      o = films ? opaqueSoup(meshes.filter((m) => (m.lod ?? 0) === lod)) : [];
      soups.set(lod, o);
    }
    return o;
  };
  for (const m of meshes) {
    if (!m.geo.vertexCount) continue;
    const lod = m.lod ?? 0;
    const name = lod ? `${m.name}_lod${lod}` : m.name;
    const mesh = addMeshPrimitives(doc, name, m.geo, m.materials, cache, m.skin, occludersOf(lod));
    const node = doc.createNode(name).setMesh(mesh);
    if (lod) node.setExtras({ r6lod: { level: lod, node: m.name } });
    if (m.skin) {
      const skin: Skin = doc.createSkin(`${name}_skin`);
      const ibm = new Float32Array(m.binding.bones.length * 16);
      const roots = new Set<number>();
      m.binding.bones.forEach((b, i) => {
        const idx = rig.byHash.get(b.hash) as number;
        skin.addJoint(nodes[idx]);
        roots.add(rootOf(idx));
        ibm.set(m.inverseBinds?.[i] ?? b.inverseBind, i * 16);
      });
      skin.setInverseBindMatrices(doc.createAccessor(`${name}_ibm`, buffer).setType('MAT4').setArray(ibm));
      if (roots.size === 1) skin.setSkeleton(nodes[[...roots][0]]);
      node.setSkin(skin);
      if (!joints) joints = m.binding.bones.length;
    }
    scene.addChild(node);
    triangles += m.geo.triangles;
    vertices += m.geo.vertexCount;
  }
  const glb = await new NodeIO().writeBinary(doc);
  return { glb, triangles, vertices, joints };
}

/** Build a rigid GLB (weapons): meshes at the scene root, model frame of the item. */
export async function buildRigidGlb(
  meshes: { name: string; geo: LodGeometry; materials: (MaterialInput | undefined)[] }[],
  extras: Record<string, unknown> = {},
): Promise<GlbResult> {
  const { doc, scene } = newDoc(extras);
  const cache = newCache();
  let triangles = 0;
  let vertices = 0;
  const occluders = meshes.some((m) => m.materials.some((x) => x?.depthFade)) ? opaqueSoup(meshes) : [];
  for (const m of meshes) {
    if (!m.geo.vertexCount) continue;
    scene.addChild(
      doc
        .createNode(m.name)
        .setMesh(addMeshPrimitives(doc, m.name, m.geo, m.materials, cache, undefined, occluders)),
    );
    triangles += m.geo.triangles;
    vertices += m.geo.vertexCount;
  }
  const glb = await new NodeIO().writeBinary(doc);
  return { glb, triangles, vertices, joints: 0 };
}
