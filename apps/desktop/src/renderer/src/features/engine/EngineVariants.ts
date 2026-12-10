/**
 * One program per material (unit 46). three keeps a single current program per material; a material
 * drawn by both an InstancedMesh and a plain Mesh (map materials shared by instanced placements and merged
 * chunks, the tactical cap twins) switches between its instancing and non-instancing programs, and every
 * switch re-derives the program in `getProgram` (getParameters + cache key + uniform list): about 1,000
 * times a frame on the stress scene, a third of the frame's CPU.
 *
 * During scene renders the instanced users of such "mixed" materials draw through a variant: an object
 * whose prototype is the material (every property, map, uniform value and `version` bump stays live) with
 * its own `id`, `uuid` and event listeners, which three tracks as a separate material with a stable
 * program (see `makeVariant` for the two properties three writes while drawing). The program is shared
 * (same cache key), so nothing compiles, and the uniforms are the same values. Variants exist only
 * inside `renderer.render(scene)`: every other system sees the originals.
 * The scene is rescanned for mixed materials every `RESCAN_MS` (and right after `invalidate()`); with unit 106's
 * `scanEvents` only when an instanced mesh or a mesh using an instanced mesh's material was added or removed
 * (./sceneScans.ts), at most every `RESCAN_MS` and at least every `SAFETY_SCAN_MS`.
 */
import * as THREE from 'three';
import { profileMark, profileResume } from './EngineProfile';
import { InstancedChangeWatch, SAFETY_SCAN_MS, scanFlags } from './sceneScans';

const RESCAN_MS = 500;

type Mat = THREE.Material;

/** A fresh, unique material id (three's ids come from a private counter). */
function nextMaterialId(): number {
  return new THREE.Material().id;
}

/**
 * Variant of `m`: shares everything through its prototype, own id / uuid / listeners. The two properties
 * three writes on a material while drawing it (transparent double-sided materials are drawn back faces
 * first: `side` is switched and `needsUpdate` set around each pass) must not leave own copies behind that
 * would stop following `m`: `side` writes through to `m` (three restores it), and `version` is `m`'s plus
 * the variant's own bumps, so `m.needsUpdate` still reaches the variant.
 *
 * Use it for a few materials only. V8 turns every object that becomes a prototype into one with a hidden class of
 * its own, so each material made a variant's prototype is a new shape at three's per-draw property reads
 * (`projectObject`, `setProgram`, `refreshUniforms*`, ...). Unit 121's clip variants made ~2,100 of the map's
 * materials prototypes, and those reads went megamorphic for every draw, the main view's too: real Chalet R04 scene
 * CPU 13 → 22 ms a frame, and switching them off did not give it back (docs/units/121-render-wrapper.md).
 */
export function makeVariant(m: Mat): Mat {
  const v = Object.create(m) as Mat;
  let bumps = 0;
  Object.defineProperties(v, {
    id: { value: nextMaterialId() },
    uuid: { value: THREE.MathUtils.generateUUID(), writable: true },
    _listeners: { value: {}, writable: true },
    version: {
      get: () => m.version + bumps,
      set: (x: number) => {
        bumps = x - m.version;
      },
    },
    side: {
      get: () => m.side,
      set: (x: THREE.Side) => {
        m.side = x;
      },
    },
  });
  return v;
}

export interface VariantStats {
  mixed: number;
  users: number;
  variants: number;
  scans: number;
  swapped: number;
}

export class InstancingVariants {
  private mixed = new WeakSet<Mat>();
  private variants = new WeakMap<Mat, Mat>();
  private arrays = new WeakMap<Mat[], { src: Mat[]; out: Mat[] }>();
  private users: THREE.InstancedMesh[] = [];
  private saved: (Mat | Mat[] | null)[] = [];
  private last = Number.NEGATIVE_INFINITY;
  private active = false;
  readonly stats: VariantStats = { mixed: 0, users: 0, variants: 0, scans: 0, swapped: 0 };
  /** Unit 106 (`scanEvents`): an add / remove since the last scan can change the mixed set. */
  private readonly watch: InstancedChangeWatch;

  constructor(private readonly scene: THREE.Scene) {
    this.watch = new InstancedChangeWatch(scene);
  }

  /** A rescan is due: every `RESCAN_MS`, or with `scanEvents` when the scene changed (or as a safety net). */
  private rescanDue(now: number): boolean {
    const since = now - this.last;
    if (!scanFlags.events) return since >= RESCAN_MS;
    return since >= SAFETY_SCAN_MS || (this.watch.dirty && since >= RESCAN_MS);
  }

  /** Rescan on the next render (map loaded / dropped). */
  invalidate(): void {
    this.last = Number.NEGATIVE_INFINITY;
  }

  private scan(): void {
    const inst = new Set<Mat>();
    const plain = new Set<Mat>();
    const instMeshes: THREE.InstancedMesh[] = [];
    this.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const isInst = (mesh as THREE.InstancedMesh).isInstancedMesh === true;
      if (isInst) instMeshes.push(mesh as THREE.InstancedMesh);
      const set = isInst ? inst : plain;
      const m = mesh.material;
      if (Array.isArray(m)) for (const x of m) set.add(x);
      else set.add(m);
    });
    this.mixed = new WeakSet();
    let mixed = 0;
    for (const m of inst) {
      // shader materials keep their uniforms on the material (and three writes uniformsNeedUpdate): skip
      if (!plain.has(m) || (m as THREE.ShaderMaterial).isShaderMaterial) continue;
      this.mixed.add(m);
      mixed++;
    }
    this.users = instMeshes.filter((mesh) => {
      const m = mesh.material;
      return Array.isArray(m) ? m.some((x) => this.mixed.has(x)) : this.mixed.has(m);
    });
    this.stats.mixed = mixed;
    this.stats.users = this.users.length;
    this.stats.scans++;
    this.watch.reset(inst);
  }

  private variantOf(m: Mat): Mat {
    let v = this.variants.get(m);
    if (!v) {
      const nv = makeVariant(m);
      v = nv;
      this.variants.set(m, nv);
      this.stats.variants++;
      const onDispose = () => {
        m.removeEventListener('dispose', onDispose);
        if (this.variants.get(m) === nv) this.variants.delete(m);
        nv.dispose();
      };
      m.addEventListener('dispose', onDispose);
    }
    return v;
  }

  private arrayOf(src: Mat[]): Mat[] {
    let e = this.arrays.get(src);
    if (!e || e.src.length !== src.length || e.src.some((x, i) => x !== src[i])) {
      e = { src: [...src], out: src.map((x) => (this.mixed.has(x) ? this.variantOf(x) : x)) };
      this.arrays.set(src, e);
    }
    return e.out;
  }

  /** Swap the instanced users of mixed materials to their variants (call right before rendering). */
  apply(now = performance.now()): void {
    if (this.active) return;
    if (this.rescanDue(now)) {
      this.last = now;
      const prev = profileMark('scan:variants');
      try {
        this.scan();
      } finally {
        profileResume(prev);
      }
    }
    this.active = true;
    const users = this.users;
    const saved = this.saved;
    saved.length = users.length;
    let n = 0;
    for (let i = 0; i < users.length; i++) {
      const mesh = users[i];
      const m = mesh.material;
      if (Array.isArray(m)) {
        saved[i] = m;
        mesh.material = this.arrayOf(m);
        n++;
      } else if (this.mixed.has(m)) {
        saved[i] = m;
        mesh.material = this.variantOf(m);
        n++;
      } else saved[i] = null;
    }
    this.stats.swapped = n;
  }

  /** Put the original materials back (right after rendering). */
  restore(): void {
    if (!this.active) return;
    this.active = false;
    const users = this.users;
    const saved = this.saved;
    for (let i = 0; i < users.length; i++) {
      const s = saved[i];
      if (s) users[i].material = s;
      saved[i] = null;
    }
  }

  dispose(): void {
    this.restore();
    this.watch.dispose();
    this.users = [];
    this.saved = [];
  }
}

/**
 * Diagnostic (`engine.variants`): materials drawn with more than one program variant (three re-derives the
 * program on each switch between them), by the mesh properties that select the variant.
 */
export function mixedMaterials(scene: THREE.Scene) {
  const dims = ['inst', 'instColor', 'tan', 'va', 'morph', 'skin', 'batch'] as const;
  const seen = new Map<
    THREE.Material,
    { keys: Set<string>; meshes: number; per: Record<string, Set<boolean>> }
  >();
  scene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const g = mesh.geometry;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const sm = m as THREE.MeshStandardMaterial;
      const v = {
        inst: (mesh as THREE.InstancedMesh).isInstancedMesh === true,
        instColor:
          (mesh as THREE.InstancedMesh).isInstancedMesh === true &&
          !!(mesh as THREE.InstancedMesh).instanceColor,
        tan: !!g.attributes.tangent && (!!sm.normalMap || (sm as THREE.MeshPhysicalMaterial).anisotropy > 0),
        va: m.vertexColors === true && !!g.attributes.color && g.attributes.color.itemSize === 4,
        morph: !!g.morphAttributes.position,
        skin: (mesh as THREE.SkinnedMesh).isSkinnedMesh === true,
        batch: (mesh as unknown as { isBatchedMesh?: boolean }).isBatchedMesh === true,
      };
      let e = seen.get(m);
      if (!e) {
        e = { keys: new Set(), meshes: 0, per: Object.fromEntries(dims.map((d) => [d, new Set<boolean>()])) };
        seen.set(m, e);
      }
      e.meshes++;
      e.keys.add(dims.map((d) => (v[d] ? 1 : 0)).join(''));
      for (const d of dims) e.per[d].add(v[d]);
    }
  });
  const byDim: Record<string, number> = {};
  let mixed = 0;
  let mixedMeshes = 0;
  const examples: string[] = [];
  for (const [m, e] of seen) {
    if (e.keys.size < 2) continue;
    mixed++;
    mixedMeshes += e.meshes;
    for (const d of dims) if (e.per[d].size > 1) byDim[d] = (byDim[d] ?? 0) + 1;
    if (examples.length < 12) examples.push(`${m.name || m.type}: ${[...e.keys].join('/')} ×${e.meshes}`);
  }
  return { materials: seen.size, mixed, mixedMeshes, byDim, examples, dims: dims.join('') };
}
