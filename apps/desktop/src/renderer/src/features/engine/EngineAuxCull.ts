/**
 * Culling for other views of the scene (unit 46). The map culler packs the instances visible from the
 * main camera into the map's instanced meshes, which three never frustum-culls (`frustumCulled = false`:
 * their bounds are one instance's). Another view of the same scene, the tactical minimap (top-down, a
 * few tens of metres across), drew every one of them again, with their section-cap twins.
 *
 * During such a render, instanced groups whose bounding sphere lies entirely outside that view's frustum
 * are hidden, with every instanced mesh drawing from their instance buffers (LOD submeshes, cap twins).
 * Nothing of them can reach a pixel of that view, so its image does not change. Merged chunks keep
 * three's own frustum test. The scene is rescanned for instanced meshes every `RESCAN_MS` (and right
 * after `invalidate()`).
 */
import * as THREE from 'three';
import type { InstancedGroupRt, MapCuller } from './map/culling';

const RESCAN_MS = 500;

export interface AuxCullStats {
  /** Renders culled / skipped (a static shadow map refresh was pending: drawn as is). */
  renders: number;
  skipped: number;
  /** Last render: instanced groups drawn from the main view, of them outside this view, meshes hidden. */
  groups: number;
  outside: number;
  hidden: number;
  /** Last render's draw calls and triangles (whatever the scene render drew, culled or not). */
  draws: number;
  triangles: number;
}

const _m = new THREE.Matrix4();
const _frustum = new THREE.Frustum();

function sphereIn(planes: THREE.Plane[], s: readonly number[]): boolean {
  const [x, y, z, r] = s;
  for (let k = 0; k < 6; k++) {
    const p = planes[k];
    if (p.normal.x * x + p.normal.y * y + p.normal.z * z + p.constant < -r) return false;
  }
  return true;
}

export class AuxCull {
  private culler: MapCuller | null = null;
  /** Instanced meshes per group (all LODs and submeshes, and anything sharing their instance buffers). */
  private byGroup = new Map<InstancedGroupRt, THREE.InstancedMesh[]>();
  private hidden: THREE.Object3D[] = [];
  private last = Number.NEGATIVE_INFINITY;
  readonly stats: AuxCullStats = {
    renders: 0,
    skipped: 0,
    groups: 0,
    outside: 0,
    hidden: 0,
    draws: 0,
    triangles: 0,
  };

  constructor(private readonly scene: THREE.Scene) {}

  invalidate(): void {
    this.last = Number.NEGATIVE_INFINITY;
  }

  private scan(culler: MapCuller): void {
    const groupOf = new Map<THREE.BufferAttribute, InstancedGroupRt>();
    for (const g of culler.groups) for (const l of g.lods) groupOf.set(l.attr, g);
    const byGroup = new Map<InstancedGroupRt, THREE.InstancedMesh[]>();
    this.scene.traverse((o) => {
      const m = o as THREE.InstancedMesh;
      if (!m.isInstancedMesh || m.frustumCulled) return;
      const g = groupOf.get(m.instanceMatrix);
      if (!g) return;
      const list = byGroup.get(g);
      if (list) list.push(m);
      else byGroup.set(g, [m]);
    });
    this.culler = culler;
    this.byGroup = byGroup;
  }

  /**
   * Hide what `camera` cannot see of the map under `root` (call right before rendering the scene with
   * it; `restore()` right after). Returns false when nothing was done.
   */
  apply(camera: THREE.Camera, root: THREE.Object3D | null | undefined, now = performance.now()): boolean {
    const culler = root?.userData.culler as MapCuller | undefined;
    if (!root || !culler) return false;
    if (culler !== this.culler || now - this.last >= RESCAN_MS) {
      this.last = now;
      this.scan(culler);
    }
    root.updateWorldMatrix(true, false);
    camera.updateMatrixWorld();
    _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(root.matrixWorld);
    _frustum.setFromProjectionMatrix(_m);
    const planes = _frustum.planes;
    const hidden = this.hidden;
    let groups = 0;
    let outside = 0;
    for (const [g, meshes] of this.byGroup) {
      let drawn = false;
      for (const l of g.lods) if (l.count > 0) drawn = true;
      if (!drawn) continue;
      groups++;
      if (sphereIn(planes, g.sphere)) continue;
      outside++;
      for (const m of meshes) {
        if (!m.visible) continue;
        m.visible = false;
        hidden.push(m);
      }
    }
    const st = this.stats;
    st.renders++;
    st.groups = groups;
    st.outside = outside;
    st.hidden = hidden.length;
    return true;
  }

  /** What `apply` hid (until `restore`). */
  get hiddenNow(): readonly THREE.Object3D[] {
    return this.hidden;
  }

  /** Show what `apply` hid. */
  restore(): void {
    const hidden = this.hidden;
    for (let i = 0; i < hidden.length; i++) hidden[i].visible = true;
    hidden.length = 0;
  }

  dispose(): void {
    this.restore();
    this.byGroup = new Map();
    this.culler = null;
  }
}
