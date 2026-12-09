/**
 * Character frustum culling as one object. Every character mesh is `frustumCulled = false` (skinned meshes
 * have no useful bounds of their own: their bind-pose bounds lag the animated pose, rigid parts and weapons
 * hang off joints), so every view drew all ten characters' 50–70 meshes (body parts, gear, outline hull and
 * x-ray) wherever they were: real Chalet R04, about 600 of the first-person view's 1,200 draws, with their
 * skin matrix uploads, behind the camera or not.
 *
 * Here every mesh under a character root tests one sphere around the whole character instead (root frame:
 * feet at the origin, CULL_SPHERE covers standing, prone, dead and a held shield or weapon), so a character
 * outside a view's frustum costs nothing in it. Each view culls with its own frustum: the main camera, the
 * shadow cameras (an off-screen character's shadow on a visible floor still renders), the minimap.
 *
 * Switch: `engine.experiment({ charCull: false })` draws them all again.
 */
import * as THREE from 'three';

export const charCullFlags = { on: true };

/** Root-frame sphere around a character (m): centre above the feet, radius past outstretched limbs and items. */
export const CULL_SPHERE = new THREE.Sphere(new THREE.Vector3(0, 0, 0.9), 2.4);

const _s = new THREE.Sphere();

/** Rescan every this many calls (new parts: weapon swaps, attachments, a late model); unseen ones just draw. */
const RESCAN_EVERY = 30;

/** Marks a character root's meshes to cull against one sphere; cheap to call every frame. */
export class CharacterCull {
  private calls = 0;
  /** Meshes switched to the root's test so far (tests). */
  marked = 0;
  private readonly test: (frustum: THREE.Frustum) => boolean;

  constructor(
    private readonly root: THREE.Object3D,
    sphere: THREE.Sphere = CULL_SPHERE,
  ) {
    const local = sphere.clone();
    this.test = (frustum) => {
      if (!charCullFlags.on) return true;
      return frustum.intersectsSphere(_s.copy(local).applyMatrix4(root.matrixWorld));
    };
  }

  /** Call once per frame; scans the root on the first call and every RESCAN_EVERY calls. */
  sync(force = false): void {
    if (!force && this.calls++ % RESCAN_EVERY !== 0) return;
    const test = this.test;
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || m.intersectsFrustum === test) return;
      m.intersectsFrustum = test;
      m.frustumCulled = true;
      this.marked++;
    });
  }
}
