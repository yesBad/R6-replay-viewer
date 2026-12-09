/**
 * Occluder depth pre-pass and depth-ordered opaques (unit 46 follow-up: GPU frame time on real replays).
 *
 * The main view draws the whole map inside the frustum (no occlusion culling), and three sorts opaque items
 * by material, not depth, so early-Z rejects little: on real Chalet R04 (60 s, first person in an attic)
 * the merged map chunks took 36 ms of GPU for the same 2 M triangles that cost 11 ms at 30 s, all of it
 * lit-shader overdraw of rooms behind the walls.
 *
 * `DepthPrepass`: before the scene, the map's plain opaque meshes (merged chunks and instanced props whose
 * material has no alpha test, blending, polygon offset or destruction vertex stage) are drawn depth-only into
 * the scene target, pushed back a little by a polygon offset so the colour pass of the same surface still
 * passes LEQUAL whatever the two programs' rounding. Everything that follows (map, characters, sky) then
 * shades only what is in front. Exact output: depth only decides which fragments run, and the colour pass
 * writes the final depth. It draws through the map root as its own render root (no lights, no program gate:
 * its three depth programs are compiled ahead and it waits for them), not with clipping planes (overhead
 * floor clip: the clipped views are cheap) and not while the static shadow map refreshes.
 *
 * `depthBucketSort`: opaque order groupOrder → renderOrder → distance bucket (half octaves) → material,
 * instead of material first, so near rooms draw before far ones without breaking material batching
 * within a bucket. Same output except where equal-depth surfaces of different materials meet.
 *
 * Switches: `engine.experiment({ prepass: boolean, opaqueSort: 'bucket' | 'material' })`.
 */
import * as THREE from 'three';
import { type LinkingProgram, whenLinked } from './EngineProgramGate';

type Item = { groupOrder: number; renderOrder: number; material: THREE.Material; z: number; id: number };

/** Half-octave distance bucket of a render item's clip-space z (≈ view distance for perspective cameras). */
function bucket(z: number): number {
  return z <= 1 ? 0 : Math.floor(Math.log2(z) * 2) + 1;
}

export function depthBucketSort(a: Item, b: Item): number {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
  if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
  const ba = bucket(a.z);
  const bb = bucket(b.z);
  if (ba !== bb) return ba - bb;
  if (a.material.id !== b.material.id) return a.material.id - b.material.id;
  const va = (a as { materialVariant?: number }).materialVariant ?? 0;
  const vb = (b as { materialVariant?: number }).materialVariant ?? 0;
  if (va !== vb) return va - vb;
  if (a.z !== b.z) return a.z - b.z;
  return a.id - b.id;
}

/**
 * Opaque order groupOrder → renderOrder → program → material → depth (three r187: material → depth). Draws
 * sharing a program become adjacent, so ANGLE re-binds the pipeline and re-uploads the default uniform block
 * once per program instead of on nearly every map draw (each merged chunk has its own material).
 * `programOf(material)` returns the material's current program id (−1 when not built yet).
 */
export function programSort(programOf: (m: THREE.Material) => number) {
  return (a: Item, b: Item): number => {
    if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
    if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
    if (a.material !== b.material) {
      const pa = programOf(a.material);
      const pb = programOf(b.material);
      if (pa !== pb) return pa - pb;
      if (a.material.id !== b.material.id) return a.material.id - b.material.id;
    }
    const va = (a as { materialVariant?: number }).materialVariant ?? 0;
    const vb = (b as { materialVariant?: number }).materialVariant ?? 0;
    if (va !== vb) return va - vb;
    if (a.z !== b.z) return a.z - b.z;
    return a.id - b.id;
  };
}

export interface PrepassStats {
  enabled: boolean;
  ready: boolean;
  frames: number;
  /** Last frame: meshes drawn depth-only / map meshes left out of the pre-pass. */
  occluders: number;
  excluded: number;
}

/** Whether a map mesh's colour pass computes the same positions as a plain depth draw (and is opaque). */
function occluderMaterial(m: THREE.Material | THREE.Material[]): THREE.Material | null {
  if (Array.isArray(m)) return null;
  if (
    !m.visible ||
    m.transparent ||
    m.alphaTest > 0 ||
    m.alphaToCoverage ||
    !m.depthWrite ||
    !m.depthTest ||
    !m.colorWrite ||
    m.polygonOffset ||
    m.blending !== THREE.NormalBlending ||
    m.userData.destruction ||
    (m as THREE.ShaderMaterial).isShaderMaterial
  )
    return null;
  return m;
}

export class DepthPrepass {
  enabled = false;
  private ready = false;
  private compiling = false;
  private readonly mats: Record<THREE.Side, THREE.MeshBasicMaterial>;
  private readonly swapped: THREE.Mesh[] = [];
  private readonly saved: THREE.Material[] = [];
  private readonly hidden: THREE.Object3D[] = [];
  readonly stats: PrepassStats = { enabled: false, ready: false, frames: 0, occluders: 0, excluded: 0 };

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const make = (side: THREE.Side) => {
      const m = new THREE.MeshBasicMaterial({ colorWrite: false, side });
      // behind the colour pass of the same surface (rounding between the two programs never fails LEQUAL)
      m.polygonOffset = true;
      m.polygonOffsetFactor = 1;
      m.polygonOffsetUnits = 1;
      m.name = `depth-prepass-${side}`;
      return m;
    };
    this.mats = {
      [THREE.FrontSide]: make(THREE.FrontSide),
      [THREE.BackSide]: make(THREE.BackSide),
      [THREE.DoubleSide]: make(THREE.DoubleSide),
    } as Record<THREE.Side, THREE.MeshBasicMaterial>;
  }

  /** Compile the depth programs (plain and instanced, each side) for `target`, without blocking. */
  private compile(camera: THREE.Camera, target: THREE.WebGLRenderTarget | null): void {
    if (this.compiling) return;
    this.compiling = true;
    const r = this.renderer;
    const root = new THREE.Group();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    for (const m of Object.values(this.mats)) {
      root.add(new THREE.Mesh(geo, m));
      const im = new THREE.InstancedMesh(geo, m, 1);
      root.add(im);
    }
    const prev = r.getRenderTarget();
    const programs = r.info.programs as unknown as LinkingProgram[] | null;
    const before = programs?.length ?? 0;
    let mats: Set<THREE.Material> | undefined;
    try {
      r.setRenderTarget(target);
      mats = r.compile(root, camera) as unknown as Set<THREE.Material>;
    } finally {
      r.setRenderTarget(prev);
    }
    const wait = new Set<LinkingProgram>(programs?.slice(before) ?? []);
    for (const m of mats ?? []) {
      const p = (r.properties.get(m) as { currentProgram?: LinkingProgram }).currentProgram;
      if (p) wait.add(p);
    }
    void whenLinked(wait).then(() => {
      this.ready = true;
      this.stats.ready = true;
      geo.dispose();
    });
  }

  /**
   * Draw the occluders of `root` depth-only into the current target (the caller clears first and keeps
   * autoClear off for the colour pass). Returns false when nothing was drawn.
   */
  render(root: THREE.Object3D | null | undefined, camera: THREE.Camera): boolean {
    this.stats.enabled = this.enabled;
    const r = this.renderer;
    if (!this.enabled || !root || r.clippingPlanes.length > 0 || r.shadowMap.needsUpdate) return false;
    if (!this.ready) {
      this.compile(camera, r.getRenderTarget());
      return false;
    }
    const swapped = this.swapped;
    const saved = this.saved;
    const hidden = this.hidden;
    let occ = 0;
    let exc = 0;
    try {
      for (const o of root.children) {
        if (!o.visible) continue;
        const mesh = o as THREE.Mesh;
        const m = mesh.isMesh ? occluderMaterial(mesh.material) : null;
        if (!m) {
          o.visible = false;
          hidden.push(o);
          exc++;
          continue;
        }
        swapped.push(mesh);
        saved.push(m);
        mesh.material = this.mats[m.side];
        occ++;
      }
      if (occ > 0) {
        const ac = r.autoClear;
        r.autoClear = false;
        try {
          r.render(root, camera);
        } finally {
          r.autoClear = ac;
        }
      }
    } finally {
      for (let i = 0; i < swapped.length; i++) swapped[i].material = saved[i];
      for (const o of hidden) o.visible = true;
      swapped.length = 0;
      saved.length = 0;
      hidden.length = 0;
    }
    this.stats.frames++;
    this.stats.occluders = occ;
    this.stats.excluded = exc;
    return occ > 0;
  }

  dispose(): void {
    for (const m of Object.values(this.mats)) m.dispose();
  }
}
