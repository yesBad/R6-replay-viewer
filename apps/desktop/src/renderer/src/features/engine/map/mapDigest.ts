/**
 * A digest of a built map scene (unit 98): a test aid that shows two load paths (map worker on / off) build the
 * same map. Off by default (`engine.experiment({ mapLoad: { digest: true } })`); spec 90 records it per run.
 *
 * - `objects`: the scene graph in draw order (type, name, render order, flags, matrices, draw ranges, instance
 *   counts and matrices) with each geometry and material named by first use;
 * - `geometry`: the bytes of every attribute and index (each geometry once);
 * - `materials`: each material's type, name, flags and texture names, in first-use order;
 * - `rays`: `rays` seeded rays through the raycaster (hit distance, placement and mesh).
 *
 * It runs on the main thread before the first render (the GPU arrays are released after upload).
 */
import type * as THREE from 'three';
import type { MapRaycaster } from './raycast';

export interface MapDigest {
  objects: string;
  geometry: string;
  materials: string;
  rays: string;
  ms: number;
}

const FNV = 0x811c9dc5;

class Hash {
  private a = FNV;
  private b = 0x9747b28c;
  word(w: number): void {
    this.a = Math.imul(this.a ^ w, 16777619);
    this.b = Math.imul(this.b ^ w, 0x5bd1e995) ^ (this.b >>> 15);
  }
  str(s: string): void {
    for (let i = 0; i < s.length; i++) this.word(s.charCodeAt(i));
    this.word(0x1f);
  }
  num(n: number): void {
    this.str(Number.isFinite(n) ? n.toPrecision(9) : String(n));
  }
  bytes(v: ArrayBufferView): void {
    const off = v.byteOffset;
    const len = v.byteLength;
    let i = 0;
    if (off % 4 === 0) {
      const w = new Uint32Array(v.buffer, off, len >>> 2);
      for (; i < w.length; i++) this.word(w[i]);
      i *= 4;
    }
    const b = new Uint8Array(v.buffer, off, len);
    for (; i < len; i++) this.word(b[i]);
    this.word(len);
  }
  hex(): string {
    return (this.a >>> 0).toString(16).padStart(8, '0') + (this.b >>> 0).toString(16).padStart(8, '0');
  }
}

type AttrLike = {
  array?: ArrayBufferView;
  itemSize: number;
  normalized?: boolean;
  isInterleavedBufferAttribute?: boolean;
};

/** mulberry32 */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mapDigest(
  root: THREE.Object3D,
  raycaster: MapRaycaster | null,
  bounds: { min: ArrayLike<number>; max: ArrayLike<number> } | null,
  rays = 4096,
): MapDigest {
  const t0 = performance.now();
  const objects = new Hash();
  const geometry = new Hash();
  const materials = new Hash();
  const geoIds = new Map<unknown, number>();
  const arrIds = new Map<unknown, number>();
  const matIds = new Map<unknown, number>();
  const attr = (a: AttrLike | null | undefined): void => {
    if (!a) {
      geometry.word(0);
      return;
    }
    geometry.num(a.itemSize);
    geometry.word(a.normalized ? 1 : 0);
    const arr = a.array;
    if (!arr) {
      geometry.str('released');
      return;
    }
    geometry.str(arr.constructor.name);
    const known = arrIds.get(arr);
    if (known !== undefined) {
      geometry.str(`arr${known}`);
      return;
    }
    arrIds.set(arr, arrIds.size);
    geometry.bytes(arr);
  };
  const geo = (g: THREE.BufferGeometry): number => {
    let id = geoIds.get(g);
    if (id !== undefined) return id;
    id = geoIds.size;
    geoIds.set(g, id);
    geometry.str(`g${id}`);
    for (const k of Object.keys(g.attributes).sort()) {
      geometry.str(k);
      attr(g.attributes[k] as unknown as AttrLike);
    }
    geometry.str('index');
    attr(g.index as unknown as AttrLike | null);
    return id;
  };
  const mat = (m: THREE.Material): number => {
    let id = matIds.get(m);
    if (id !== undefined) return id;
    id = matIds.size;
    matIds.set(m, id);
    materials.str(
      `${m.type}|${m.name}|${m.side}|${m.transparent}|${m.alphaTest}|${m.depthWrite}|${m.blending}`,
    );
    const rec = m as unknown as Record<string, unknown>;
    for (const k of Object.keys(rec).sort()) {
      const v = rec[k] as { isTexture?: boolean; name?: string; image?: unknown } | null;
      if (v && typeof v === 'object' && v.isTexture) materials.str(`${k}=${v.name ?? ''}`);
    }
    return id;
  };
  root.traverse((ob) => {
    const o = ob as THREE.Mesh & {
      isInstancedMesh?: boolean;
      count?: number;
      instanceMatrix?: AttrLike;
      instanceColor?: AttrLike | null;
    };
    objects.str(`${o.type}|${o.name}|${o.renderOrder}|${o.visible}|${o.frustumCulled}|${o.children.length}`);
    for (const e of o.matrix.elements) objects.num(e);
    if (o.geometry) {
      const g = o.geometry;
      objects.word(geo(g));
      objects.num(g.drawRange.start);
      objects.num(g.drawRange.count);
      for (const gr of g.groups) objects.str(`${gr.start}/${gr.count}/${gr.materialIndex}`);
    }
    if (o.material)
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) objects.word(mat(m));
    if (o.isInstancedMesh) {
      objects.num(o.count ?? 0);
      if (o.instanceMatrix?.array) objects.bytes(o.instanceMatrix.array);
      if (o.instanceColor?.array) objects.bytes(o.instanceColor.array);
    }
  });
  const hits = new Hash();
  if (raycaster && bounds && rays > 0) {
    const r = rng(98);
    const o = [0, 0, 0];
    const d = [0, 0, 0];
    for (let i = 0; i < rays; i++) {
      for (let k = 0; k < 3; k++) o[k] = bounds.min[k] + (bounds.max[k] - bounds.min[k]) * r();
      // uniform direction
      const z = 2 * r() - 1;
      const a = 2 * Math.PI * r();
      const s = Math.sqrt(1 - z * z);
      d[0] = s * Math.cos(a);
      d[1] = s * Math.sin(a);
      d[2] = z;
      const h = raycaster.raycast(o, d, 200);
      if (h) hits.str(`${h.distance.toFixed(4)}|${h.placement}|${h.mesh}`);
      else hits.word(0);
    }
  }
  return {
    objects: objects.hex(),
    geometry: geometry.hex(),
    materials: materials.hex(),
    rays: hits.hex(),
    ms: Math.round(performance.now() - t0),
  };
}
