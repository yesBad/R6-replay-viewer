/**
 * GLB debug export of a written MapScene (@gltf-transform/core). LOD0 only; one glTF mesh per
 * (MapMesh, material set, winding) and one node per instance under a per-placement node; the root
 * node rotates the replay frame (Z up) into glTF's Y up exactly like `worldToThree` ((x,y,z) → (x,z,−y)).
 * Optional albedo textures are decoded (BCn → RGBA) at ≤ `maxTextureSize` and embedded as PNG.
 *
 * Mirrored instances: the MapScene stores them with reversed winding (three.js InstancedMesh cannot
 * flip per instance); glTF clients flip winding themselves for negative-determinant nodes, so those
 * nodes get a mesh with the winding restored.
 */
import {
  type Accessor,
  Document,
  type Material as GltfMaterial,
  type Mesh as GltfMesh,
  type Texture as GltfTexture,
  type mat4,
  NodeIO,
} from '@gltf-transform/core';
import type { MapMesh, MapSceneManifest, MapTexture } from '@r6/shared';
import { encodePng } from '../core/png';
import { decodeTextureRgba, type TexturePayload } from '../core/texture';
import {
  decodeAttribute,
  decodeIndices,
  decodeInstances,
  loadBuffers,
  type SceneFiles,
  viewBytes,
} from './files';
import { det3 } from './math';

export interface GlbExportOptions {
  /** Embed decoded albedo textures (default false). */
  textures?: boolean;
  /** Largest embedded texture edge (default 256). */
  maxTextureSize?: number;
  /** Placement kinds to include (default all). */
  kinds?: MapSceneManifest['placements'][number]['kind'][];
  /** Include the hidden pre-fractured `fragment` groups (default false: the intact scene). */
  fragments?: boolean;
}

const SQRT1_2 = Math.SQRT1_2;

async function decodeAlbedo(
  t: MapTexture,
  files: SceneFiles,
  maxSize: number,
): Promise<{ rgba: Uint8Array; width: number; height: number } | undefined> {
  const data = files.read(t.uri);
  if (!data) return undefined;
  let mi = 0;
  while (mi < t.mips.length - 1 && Math.max(t.mips[mi].width, t.mips[mi].height) > maxSize) mi++;
  const mip = t.mips[mi];
  if (t.format === 'rgba8') {
    return {
      rgba: new Uint8Array(data.subarray(mip.byteOffset, mip.byteOffset + mip.byteLength)),
      width: mip.width,
      height: mip.height,
    };
  }
  const payload: TexturePayload = {
    format: t.format,
    formatCode: 0,
    rawWidth: t.width,
    rawHeight: t.height,
    mipShift: 0,
    width: t.width,
    height: t.height,
    texType: 0,
    data,
    mips: t.mips.map((m) => ({
      offset: m.byteOffset,
      byteLength: m.byteLength,
      width: m.width,
      height: m.height,
    })),
  };
  try {
    return await decodeTextureRgba(payload, mi);
  } catch {
    return undefined;
  }
}

export async function exportMapSceneGlb(
  manifest: MapSceneManifest,
  files: SceneFiles,
  opts: GlbExportOptions = {},
): Promise<Uint8Array> {
  const doc = new Document();
  const buffer = doc.createBuffer('mapscene');
  const buffers = loadBuffers(manifest, files);
  const kinds = new Set(opts.kinds ?? ['static', 'breakable', 'prop', 'backdrop']);

  // textures (albedo only)
  const gltfTextures = new Map<number, GltfTexture | null>();
  if (opts.textures) {
    const used = new Set(manifest.materials.map((m) => m.albedo).filter((x): x is number => x !== undefined));
    for (const t of manifest.textures) {
      if (!used.has(t.id)) continue;
      const img = await decodeAlbedo(t, files, opts.maxTextureSize ?? 256);
      gltfTextures.set(
        t.id,
        img
          ? doc
              .createTexture(`tex${t.id}`)
              .setImage(encodePng(img.rgba, img.width, img.height))
              .setMimeType('image/png')
          : null,
      );
    }
  }

  // materials
  const materials = new Map<number, GltfMaterial>();
  for (const m of manifest.materials) {
    const gm = doc
      .createMaterial(m.hint ? `mat${m.id}_${m.hint}` : `mat${m.id}`)
      .setBaseColorFactor([m.color[0], m.color[1], m.color[2], m.color[3]])
      .setRoughnessFactor(0.85)
      .setMetallicFactor(0)
      .setDoubleSided(!!m.doubleSided)
      .setAlphaMode(m.alphaMode === 'mask' ? 'MASK' : m.alphaMode === 'blend' ? 'BLEND' : 'OPAQUE');
    if (m.alphaMode === 'mask') gm.setAlphaCutoff(m.alphaCutoff ?? 0.5);
    const tex = m.albedo !== undefined ? gltfTextures.get(m.albedo) : undefined;
    if (tex) gm.setBaseColorTexture(tex);
    materials.set(m.id, gm);
  }
  const fallback = doc.createMaterial('fallback').setBaseColorFactor([0.55, 0.56, 0.58, 1]);

  // per-mesh vertex accessors (shared by every glTF mesh built from it)
  const vertexAcc = new Map<number, Record<string, Accessor>>();
  const indexData = new Map<number, Uint16Array | Uint32Array>();
  const accessorsOf = (m: MapMesh) => {
    let acc = vertexAcc.get(m.id);
    if (acc) return acc;
    acc = {};
    const pos = decodeAttribute(buffers, m.attributes.position, m.vertexCount);
    acc.POSITION = doc.createAccessor().setType('VEC3').setArray(pos.array).setBuffer(buffer);
    if (m.attributes.normal) {
      const n = decodeAttribute(buffers, m.attributes.normal, m.vertexCount).array;
      for (let i = 0; i < m.vertexCount; i++) {
        const l = Math.hypot(n[i * 3], n[i * 3 + 1], n[i * 3 + 2]);
        if (l > 1e-6) {
          n[i * 3] /= l;
          n[i * 3 + 1] /= l;
          n[i * 3 + 2] /= l;
        } else n[i * 3 + 2] = 1;
      }
      acc.NORMAL = doc.createAccessor().setType('VEC3').setArray(n).setBuffer(buffer);
    }
    if (m.attributes.uv0) {
      const uv = decodeAttribute(buffers, m.attributes.uv0, m.vertexCount).array;
      acc.TEXCOORD_0 = doc.createAccessor().setType('VEC2').setArray(uv).setBuffer(buffer);
    }
    if (m.attributes.color) {
      const c = new Uint8Array(viewBytes(buffers, m.attributes.color.view).subarray(0, m.vertexCount * 4));
      acc.COLOR_0 = doc.createAccessor().setType('VEC4').setArray(c).setNormalized(true).setBuffer(buffer);
    }
    vertexAcc.set(m.id, acc);
    indexData.set(m.id, decodeIndices(buffers, m));
    return acc;
  };

  const gltfMeshes = new Map<string, GltfMesh>();
  const meshFor = (m: MapMesh, mats: number[], restoreWinding: boolean): GltfMesh => {
    const key = `${m.id}|${mats.join(',')}|${restoreWinding ? 1 : 0}`;
    const hit = gltfMeshes.get(key);
    if (hit) return hit;
    const acc = accessorsOf(m);
    const idx = indexData.get(m.id) as Uint16Array | Uint32Array;
    const gm = doc.createMesh(`mesh${m.id}`);
    for (const sm of m.lods[0]?.submeshes ?? []) {
      if (!sm.count) continue;
      const part = idx.slice(sm.start, sm.start + sm.count);
      if (restoreWinding)
        for (let i = 0; i + 2 < part.length; i += 3) {
          const t = part[i + 1];
          part[i + 1] = part[i + 2];
          part[i + 2] = t;
        }
      const prim = doc
        .createPrimitive()
        .setIndices(doc.createAccessor().setType('SCALAR').setArray(part).setBuffer(buffer))
        .setMaterial(materials.get(mats[sm.slot]) ?? fallback);
      for (const [name, a] of Object.entries(acc)) prim.setAttribute(name, a);
      gm.addPrimitive(prim);
    }
    gltfMeshes.set(key, gm);
    return gm;
  };

  const root = doc
    .createNode('mapscene')
    .setRotation([-SQRT1_2, 0, 0, SQRT1_2])
    .setExtras({ worldId: manifest.worldId, frame: 'replay-zup→gltf-yup' });
  const meshById = new Map(manifest.meshes.map((m) => [m.id, m]));
  manifest.placements.forEach((p, pi) => {
    if (!kinds.has(p.kind) || (p.fragment && !opts.fragments)) return;
    const mesh = meshById.get(p.mesh);
    if (!mesh) return;
    const mats = decodeInstances(buffers, p);
    const group = doc
      .createNode(`${p.kind}_${pi}`)
      .setExtras({ kind: p.kind, cell: p.cell, breakableGroup: p.breakableGroup, count: p.count });
    for (let i = 0; i < p.count; i++) {
      const mtx = Array.from(mats.subarray(i * 16, i * 16 + 16));
      const node = doc
        .createNode(p.entityUids?.[i] ?? `${p.kind}_${pi}_${i}`)
        .setMesh(meshFor(mesh, p.materials, det3(mtx) < 0))
        .setMatrix(mtx as mat4);
      group.addChild(node);
    }
    root.addChild(group);
  });
  const scene = doc.createScene('mapscene').addChild(root);
  doc.getRoot().setDefaultScene(scene);
  return new NodeIO().writeBinary(doc);
}
