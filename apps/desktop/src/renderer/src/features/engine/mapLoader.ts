/**
 * MapScene → three.js (SCAFFOLD; unit 24 owns): fetches buffers, builds one BufferGeometry per mesh LOD0,
 * one InstancedMesh per (placement, submesh), materials from albedo textures (rgba8 + BCn via
 * CompressedTexture when the GPU supports it; otherwise flat colour). Normals BC5 not used yet.
 */
import type {
  MapMaterial,
  MapMesh,
  MapSceneManifest,
  MapTexture,
  VertexAttribute,
  VertexFormat,
} from '@r6/shared';
import * as THREE from 'three';

export interface MapLoadOptions {
  baseUrl: string;
  renderer: THREE.WebGLRenderer;
  showBreakables?: boolean;
  signal?: AbortSignal;
}

export interface MapLoadResult {
  root: THREE.Group;
  meshCount: number;
  instanceCount: number;
  dispose(): void;
}

async function fetchBytes(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
  return res.arrayBuffer();
}

function halfToFloat(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  let v: number;
  if (e === 0) v = (f / 1024) * 2 ** -14;
  else if (e === 31) v = f ? Number.NaN : Number.POSITIVE_INFINITY;
  else v = (1 + f / 1024) * 2 ** (e - 15);
  return s ? -v : v;
}

function attributeFrom(buffers: ArrayBuffer[], a: VertexAttribute, count: number): THREE.BufferAttribute {
  const buf = buffers[a.view.buffer];
  const off = a.view.byteOffset;
  const fmt: VertexFormat = a.format;
  switch (fmt) {
    case 'f32x3':
      return new THREE.BufferAttribute(new Float32Array(buf, off, count * 3), 3);
    case 'f32x2':
      return new THREE.BufferAttribute(new Float32Array(buf, off, count * 2), 2);
    case 'f16x2': {
      const src = new Uint16Array(buf, off, count * 2);
      const out = new Float32Array(count * 2);
      for (let i = 0; i < out.length; i++) out[i] = halfToFloat(src[i]);
      return new THREE.BufferAttribute(out, 2);
    }
    case 'snorm8x4': {
      // use xyz only
      const src = new Int8Array(buf, off, count * 4);
      const out = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        out[i * 3] = Math.max(-1, src[i * 4] / 127);
        out[i * 3 + 1] = Math.max(-1, src[i * 4 + 1] / 127);
        out[i * 3 + 2] = Math.max(-1, src[i * 4 + 2] / 127);
      }
      return new THREE.BufferAttribute(out, 3);
    }
    case 'unorm8x4':
      return new THREE.BufferAttribute(new Uint8Array(buf, off, count * 4), 4, true);
    case 'u8x4':
      return new THREE.BufferAttribute(new Uint8Array(buf, off, count * 4), 4);
    case 'u16x4':
      return new THREE.BufferAttribute(new Uint16Array(buf, off, count * 4), 4);
  }
}

function buildGeometry(buffers: ArrayBuffer[], m: MapMesh): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', attributeFrom(buffers, m.attributes.position, m.vertexCount));
  if (m.attributes.normal)
    g.setAttribute('normal', attributeFrom(buffers, m.attributes.normal, m.vertexCount));
  if (m.attributes.uv0) g.setAttribute('uv', attributeFrom(buffers, m.attributes.uv0, m.vertexCount));
  const iv = m.index.view;
  const n = iv.byteLength / (m.index.type === 'u16' ? 2 : 4);
  const idx =
    m.index.type === 'u16'
      ? new Uint16Array(buffers[iv.buffer], iv.byteOffset, n)
      : new Uint32Array(buffers[iv.buffer], iv.byteOffset, n);
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  if (!m.attributes.normal) g.computeVertexNormals();
  const b = m.bounds;
  g.boundingBox = new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max));
  g.boundingSphere = g.boundingBox.getBoundingSphere(new THREE.Sphere());
  return g;
}

const BC_FORMATS: Partial<
  Record<MapTexture['format'], { ext: string; fmt: (e: Record<string, number>) => number | undefined }>
> = {
  bc1: { ext: 'WEBGL_compressed_texture_s3tc', fmt: (e) => e.COMPRESSED_RGBA_S3TC_DXT1_EXT },
  bc3: { ext: 'WEBGL_compressed_texture_s3tc', fmt: (e) => e.COMPRESSED_RGBA_S3TC_DXT5_EXT },
  bc4: { ext: 'EXT_texture_compression_rgtc', fmt: (e) => e.COMPRESSED_RED_RGTC1_EXT },
  bc5: { ext: 'EXT_texture_compression_rgtc', fmt: (e) => e.COMPRESSED_RED_GREEN_RGTC2_EXT },
  bc7: { ext: 'EXT_texture_compression_bptc', fmt: (e) => e.COMPRESSED_RGBA_BPTC_UNORM_EXT },
};

async function buildTexture(
  baseUrl: string,
  t: MapTexture,
  renderer: THREE.WebGLRenderer,
  signal?: AbortSignal,
): Promise<THREE.Texture | null> {
  const bytes = await fetchBytes(baseUrl + t.uri, signal);
  let tex: THREE.Texture | null = null;
  if (t.format === 'rgba8') {
    const m0 = t.mips[0];
    const data = new Uint8Array(bytes, m0?.byteOffset ?? 0, m0?.byteLength ?? t.width * t.height * 4);
    const dt = new THREE.DataTexture(data, t.width, t.height, THREE.RGBAFormat);
    if (t.mips.length > 1) {
      dt.mipmaps = t.mips.map((m) => ({
        data: new Uint8Array(bytes, m.byteOffset, m.byteLength),
        width: m.width,
        height: m.height,
      }));
      dt.generateMipmaps = false;
      dt.minFilter = THREE.LinearMipmapLinearFilter;
    } else {
      dt.generateMipmaps = true;
      dt.minFilter = THREE.LinearMipmapLinearFilter;
    }
    tex = dt;
  } else {
    const bc = BC_FORMATS[t.format];
    if (!bc) return null;
    const gl = renderer.getContext();
    const ext = gl.getExtension(bc.ext) as Record<string, number> | null;
    const fmt = ext ? bc.fmt(ext) : undefined;
    if (!ext || fmt === undefined) return null;
    const mips = t.mips.map((m) => ({
      data: new Uint8Array(bytes, m.byteOffset, m.byteLength),
      width: m.width,
      height: m.height,
    }));
    const ct = new THREE.CompressedTexture(mips, t.width, t.height, fmt as THREE.CompressedPixelFormat);
    ct.minFilter = mips.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    tex = ct;
  }
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = t.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  tex.needsUpdate = true;
  return tex;
}

function buildMaterial(m: MapMaterial, textures: Map<number, THREE.Texture | null>): THREE.Material {
  const map = m.albedo !== undefined ? (textures.get(m.albedo) ?? null) : null;
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(m.color[0], m.color[1], m.color[2]),
    map,
    roughness: 0.85,
    metalness: 0.0,
    side: m.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    transparent: m.alphaMode === 'blend',
    opacity: m.alphaMode === 'blend' ? m.color[3] : 1,
    alphaTest: m.alphaMode === 'mask' ? (m.alphaCutoff ?? 0.5) : 0,
    depthWrite: m.alphaMode !== 'blend',
  });
  mat.name = `mat${m.id}`;
  return mat;
}

/** Load a MapScene into a new Group (replay frame; add it under ctx.world). */
export async function loadMapSceneGroup(
  manifest: MapSceneManifest,
  opts: MapLoadOptions,
): Promise<MapLoadResult> {
  const { baseUrl, renderer, signal } = opts;
  const buffers = await Promise.all(manifest.buffers.map((b) => fetchBytes(baseUrl + b.uri, signal)));
  const textures = new Map<number, THREE.Texture | null>();
  const usedTex = new Set<number>();
  for (const m of manifest.materials) if (m.albedo !== undefined) usedTex.add(m.albedo);
  await Promise.all(
    manifest.textures
      .filter((t) => usedTex.has(t.id))
      .map(async (t) => {
        try {
          textures.set(t.id, await buildTexture(baseUrl, t, renderer, signal));
        } catch {
          textures.set(t.id, null);
        }
      }),
  );
  const materials = new Map<number, THREE.Material>();
  for (const m of manifest.materials) materials.set(m.id, buildMaterial(m, textures));
  const fallback = new THREE.MeshStandardMaterial({ color: 0x8a8f99, roughness: 0.9 });
  const geoms = new Map<number, THREE.BufferGeometry>();
  for (const m of manifest.meshes) geoms.set(m.id, buildGeometry(buffers, m));
  const meshById = new Map(manifest.meshes.map((m) => [m.id, m]));

  const root = new THREE.Group();
  root.name = 'mapscene';
  let instanceCount = 0;
  let meshCount = 0;
  const tmp = new THREE.Matrix4();
  for (const p of manifest.placements) {
    if (p.kind === 'breakable' && opts.showBreakables === false) continue;
    const mesh = meshById.get(p.mesh);
    const geom = geoms.get(p.mesh);
    if (!mesh || !geom) continue;
    const inst = new Float32Array(buffers[p.instances.buffer], p.instances.byteOffset, p.count * 16);
    const lod = mesh.lods[0];
    for (const sm of lod?.submeshes ?? [{ start: 0, count: geom.index?.count ?? 0, slot: 0 }]) {
      const g = geom.clone();
      g.setDrawRange(sm.start, sm.count);
      const matId = p.materials[sm.slot];
      const mat = (matId !== undefined && materials.get(matId)) || fallback;
      const im = new THREE.InstancedMesh(g, mat, p.count);
      for (let i = 0; i < p.count; i++) {
        tmp.fromArray(inst, i * 16);
        im.setMatrixAt(i, tmp);
      }
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      im.userData = { placementKind: p.kind, breakableGroup: p.breakableGroup, cell: p.cell };
      root.add(im);
      meshCount++;
    }
    instanceCount += p.count;
  }
  return {
    root,
    meshCount,
    instanceCount,
    dispose() {
      root.traverse((o) => {
        if (o instanceof THREE.InstancedMesh) o.geometry.dispose();
      });
      for (const g of geoms.values()) g.dispose();
      for (const m of materials.values()) m.dispose();
      for (const t of textures.values()) t?.dispose();
      fallback.dispose();
    },
  };
}
