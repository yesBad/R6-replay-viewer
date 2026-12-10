/**
 * Memory unit: per-category tally of renderer memory for the `engine.memory` test hook.
 *
 * GPU bytes come from the GL allocation tracker (glMemory.ts), attributed to a category through the
 * three.js textures that own them: textures tagged at creation (`tagTexture`: map, GI, characters, …),
 * then every texture the scene's materials reference (categorised by top-level scene subtree). Whatever
 * GL memory no known texture owns (render targets, shadow maps, post buffers) is reported as `other`.
 * CPU bytes are what three.js objects still hold after upload (texture image data, decoded bitmaps,
 * geometry arrays).
 */
import type * as THREE from 'three';
import { GlMemoryTracker } from './glMemory';
import { memoryFlags, memoryRuntime } from './memoryFlags';

const tagged = new Map<string, Set<WeakRef<THREE.Texture>>>();

/** Register a texture under a memory category (weakly: a collected texture drops out). */
export function tagTexture(tex: THREE.Texture, category: string): void {
  tex.userData.memCategory = category;
  if (!memoryRuntime.trackGl) return;
  let set = tagged.get(category);
  if (!set) {
    set = new Set();
    tagged.set(category, set);
  }
  set.add(new WeakRef(tex));
}

/** CPU bytes a texture still holds (image data, mip data, decoded bitmaps). */
export function textureCpuBytes(t: THREE.Texture): number {
  let s = 0;
  const one = (img: unknown) => {
    if (!img) return;
    const i = img as { data?: ArrayBufferView | null; width?: number; height?: number; close?: unknown };
    if (i.data && 'byteLength' in i.data) s += i.data.byteLength;
    else if (typeof i.close === 'function' && i.width && i.height)
      s += i.width * i.height * 4; // ImageBitmap
    else if (typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement)
      s += (i.width ?? 0) * (i.height ?? 0) * 4;
  };
  const imgs = Array.isArray(t.image) ? t.image : [t.image];
  for (const i of imgs) one(i);
  for (const m of t.mipmaps ?? []) if (m && m !== t.image) one(m);
  return s;
}

interface Row {
  textures: number;
  gpuBytes: number;
  cpuBytes: number;
  /** Largest few: "name w×h gpuKB/cpuKB". */
  top: [number, string][];
}

const TOP = 6;
function pushTop(top: [number, string][], bytes: number, label: string): void {
  top.push([bytes, label]);
  top.sort((a, b) => b[0] - a[0]);
  if (top.length > TOP) top.length = TOP;
}

export interface MemoryReport {
  gl: ReturnType<GlMemoryTracker['totals']> | null;
  /** renderer.info.memory */
  info: { geometries: number; textures: number };
  textures: Record<string, Row>;
  /** GPU bytes not owned by any known texture (render targets, shadow maps, post chain, three internals). */
  otherTextureGpuBytes: number;
  geometry: Record<string, { attributes: number; cpuBytes: number; top: [number, string][] }>;
  jsHeap?: { used: number; total: number; limit: number };
  canvas: { width: number; height: number; estBytes: number };
}

function texturesOf(mat: THREE.Material, out: Set<THREE.Texture>): void {
  for (const v of Object.values(mat)) if ((v as THREE.Texture | null)?.isTexture) out.add(v as THREE.Texture);
  const u = (mat as THREE.ShaderMaterial).uniforms;
  if (u)
    for (const k in u) {
      const v = u[k]?.value as unknown;
      if ((v as THREE.Texture | null)?.isTexture) out.add(v as THREE.Texture);
      else if (Array.isArray(v)) for (const x of v) if ((x as THREE.Texture)?.isTexture) out.add(x);
    }
}

export function memoryReport(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  tracker: GlMemoryTracker | null,
): MemoryReport {
  const props = renderer.properties;
  const glOf = (t: THREE.Texture) =>
    (props.get(t) as { __webglTexture?: WebGLTexture } | undefined)?.__webglTexture;
  const seenGl = new Set<WebGLTexture>();
  const seenTex = new Set<THREE.Texture>();
  const textures: Record<string, Row> = {};
  const add = (cat: string, t: THREE.Texture) => {
    if (seenTex.has(t)) return;
    seenTex.add(t);
    textures[cat] ??= { textures: 0, gpuBytes: 0, cpuBytes: 0, top: [] };
    const row = textures[cat];
    const cpu = textureCpuBytes(t);
    row.cpuBytes += cpu;
    const g = glOf(t);
    const fresh = !!g && !seenGl.has(g);
    const gpu = fresh ? (tracker?.textureBytes(g) ?? 0) : 0;
    if (fresh && g) {
      seenGl.add(g);
      row.textures++;
      row.gpuBytes += gpu;
    }
    const img = t.image as { width?: number; height?: number } | null;
    if (gpu + cpu > 0)
      pushTop(
        row.top,
        gpu + cpu,
        `${t.name || t.type} ${img?.width ?? '?'}x${img?.height ?? '?'} f${t.format}/${t.type} ${Math.round(gpu / 1024)}/${Math.round(cpu / 1024)} KB`,
      );
  };
  for (const [cat, set] of tagged) {
    for (const ref of set) {
      const t = ref.deref();
      if (!t) set.delete(ref);
      else add(cat, t);
    }
  }
  const geometry: Record<string, { attributes: number; cpuBytes: number; top: [number, string][] }> = {};
  const seenArr = new Set<ArrayBufferLike | object>();
  const walk = (label: string, root: THREE.Object3D) => {
    geometry[label] ??= { attributes: 0, cpuBytes: 0, top: [] };
    const g = geometry[label];
    root.traverse((o) => {
      const mesh = o as THREE.Mesh;
      const m = mesh.material;
      if (m) {
        const set = new Set<THREE.Texture>();
        for (const mat of Array.isArray(m) ? m : [m]) texturesOf(mat, set);
        for (const t of set) add((t.userData.memCategory as string | undefined) ?? `scene:${label}`, t);
      }
      const geo = mesh.geometry as THREE.BufferGeometry | undefined;
      if (geo?.isBufferGeometry) {
        const attrs = [...Object.values(geo.attributes), ...(geo.index ? [geo.index] : [])];
        let meshBytes = 0;
        for (const a of attrs) {
          const arr =
            (a as THREE.BufferAttribute).array ?? (a as THREE.InterleavedBufferAttribute).data?.array;
          const key = (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute
            ? (a as THREE.InterleavedBufferAttribute).data
            : a;
          if (!arr || seenArr.has(key)) continue;
          seenArr.add(key);
          g.attributes++;
          g.cpuBytes += (arr as ArrayBufferView).byteLength;
          meshBytes += (arr as ArrayBufferView).byteLength;
        }
        if (meshBytes > 0)
          pushTop(g.top, meshBytes, `${mesh.name || mesh.type} ${Math.round(meshBytes / 1024)} KB`);
      }
    });
  };
  for (const c of scene.children) {
    if (c.name === 'world') for (const w of c.children) walk(`world/${w.name || w.type}`, w);
    else walk(c.name || c.type, c);
  }
  for (const t of [scene.background, scene.environment])
    if ((t as THREE.Texture | null)?.isTexture) add('scene:env', t as THREE.Texture);
  const gl = tracker?.totals() ?? null;
  let attributed = 0;
  for (const r of Object.values(textures)) attributed += r.gpuBytes;
  const pm = (performance as unknown as { memory?: Record<string, number> }).memory;
  const cv = renderer.domElement;
  const ctxAttrs = renderer.getContext().getContextAttributes();
  const samples = ctxAttrs?.antialias ? 4 : 1;
  // unit 121 (`leanCanvas`): no depth buffer on the canvas
  const depthBytes = ctxAttrs?.depth === false ? 0 : 4;
  return {
    gl,
    info: { geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures },
    textures,
    otherTextureGpuBytes: gl ? gl.textureBytes - attributed : 0,
    geometry,
    jsHeap: pm
      ? { used: pm.usedJSHeapSize, total: pm.totalJSHeapSize, limit: pm.jsHeapSizeLimit }
      : undefined,
    // default framebuffer: colour (+ depth), multisampled when antialiased, plus the resolved colour then
    canvas: {
      width: cv.width,
      height: cv.height,
      estBytes: cv.width * cv.height * ((4 + depthBytes) * samples + (samples > 1 ? 4 : 0)),
    },
  };
}

/**
 * Track GL allocations of `renderer` when the memory runtime asks for it (e2e) and register the
 * `engine.memory` hook. Returns the disposer.
 */
export function installMemoryHooks(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  register: (name: string, fn: () => unknown) => () => void,
): () => void {
  const gl = renderer.getContext();
  memoryRuntime.s3tcSrgb =
    !!gl.getExtension('WEBGL_compressed_texture_s3tc') &&
    !!gl.getExtension('WEBGL_compressed_texture_s3tc_srgb');
  const tracker = memoryRuntime.trackGl
    ? new GlMemoryTracker(renderer.getContext() as WebGL2RenderingContext)
    : null;
  return register('engine.memory', () => ({
    flags: { ...memoryFlags },
    ...memoryReport(renderer, scene, tracker),
  }));
}
