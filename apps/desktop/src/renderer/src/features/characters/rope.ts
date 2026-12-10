/**
 * Rappel ropes (unit 127): one thin cylinder per player on a rope, from the hook on the edge above (the
 * replay's hook entity, `RappelSpan.hook`) to the Hips of the hanging body. The game's rope is a simulated
 * strand with no model of its own in the archives we read, so it is drawn straight: one instanced mesh, one
 * draw call for every rope.
 */
import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';

/** Rope radius (m). */
const RADIUS = 0.014;

export class RopeMeshes {
  readonly mesh: THREE.InstancedMesh;
  private readonly geometry: THREE.CylinderGeometry;
  private readonly material: THREE.MeshStandardMaterial;
  private count = 0;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly dir = new THREE.Vector3();
  private readonly mid = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  private static readonly Y = new THREE.Vector3(0, 1, 0);

  constructor(max: number) {
    // unit cylinder along +Y, centred
    this.geometry = new THREE.CylinderGeometry(RADIUS, RADIUS, 1, 6, 1, true);
    this.material = new THREE.MeshStandardMaterial({ color: 0x2c2a26, roughness: 0.95, metalness: 0 });
    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, Math.max(1, max));
    this.mesh.name = 'rappel-ropes';
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  /** Start a frame (no rope drawn until `add`). */
  begin(): void {
    this.count = 0;
  }

  /** One rope from `top` to `bottom` (replay frame). */
  add(top: Readonly<Vec3>, bottom: Readonly<Vec3>): void {
    if (this.count >= this.mesh.instanceMatrix.count) return;
    this.dir.set(top[0] - bottom[0], top[1] - bottom[1], top[2] - bottom[2]);
    const len = this.dir.length();
    if (!(len > 0.05) || len > 200) return;
    this.dir.divideScalar(len);
    this.q.setFromUnitVectors(RopeMeshes.Y, this.dir);
    this.mid.set((top[0] + bottom[0]) / 2, (top[1] + bottom[1]) / 2, (top[2] + bottom[2]) / 2);
    this.scale.set(1, len, 1);
    this.m.compose(this.mid, this.q, this.scale);
    this.mesh.setMatrixAt(this.count++, this.m);
  }

  /** End a frame: upload the matrices of this frame's ropes. */
  end(): number {
    if (this.mesh.count !== this.count || this.count > 0) {
      this.mesh.count = this.count;
      this.mesh.instanceMatrix.needsUpdate = this.count > 0;
    }
    this.mesh.visible = this.count > 0;
    return this.count;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
