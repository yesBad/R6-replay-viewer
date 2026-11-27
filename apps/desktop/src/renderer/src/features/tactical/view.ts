/**
 * Top-down camera + clip-plane helpers (replay frame → three world through `ctx.world`'s matrix, so they
 * follow WORLD_ROOT_ROTATION_X / WORLD_ROOT_SCALE including a possible mirror).
 */
import * as THREE from 'three';
import { forwardXY } from './transforms';

const _eye = new THREE.Vector3();
const _target = new THREE.Vector3();
const _up = new THREE.Vector3();
const _n = new THREE.Vector3();

/** Matrix of the replay-frame root, refreshed without walking its (large) subtree. */
export function worldMatrix(world: THREE.Object3D): THREE.Matrix4 {
  world.updateWorldMatrix(true, false);
  return world.matrixWorld;
}

/**
 * Set a renderer clipping plane (three world space) that keeps replay z ≤ clipZ.
 * Infinite clip heights become a far-away plane (no visible effect).
 */
export function setClipPlane(plane: THREE.Plane, world: THREE.Object3D, clipZ: number): THREE.Plane {
  const z = Number.isFinite(clipZ) ? clipZ : 1e6;
  // replay frame: n·p + c ≥ 0 is kept → n = (0,0,−1), c = z
  plane.set(_n.set(0, 0, -1), z);
  return plane.applyMatrix4(worldMatrix(world));
}

/**
 * Place an orthographic camera straight above replay (cx, cy) at height `eyeZ`, looking down, with the
 * replay heading `upYaw` pointing up on screen (0 = +Y = north-up).
 */
export function placeTopDown(
  cam: THREE.Camera,
  world: THREE.Object3D,
  cx: number,
  cy: number,
  eyeZ: number,
  upYaw: number,
): void {
  const m = worldMatrix(world);
  const f = forwardXY(upYaw);
  _eye.set(cx, cy, eyeZ).applyMatrix4(m);
  _target.set(cx, cy, eyeZ - 10).applyMatrix4(m);
  _up.set(f[0], f[1], 0).transformDirection(m);
  cam.position.copy(_eye);
  cam.up.copy(_up);
  cam.lookAt(_target);
  cam.updateMatrixWorld();
}

/** Symmetric orthographic frustum of half-height `half`. */
export function setOrthoFrustum(
  cam: THREE.OrthographicCamera,
  half: number,
  aspect: number,
  near: number,
  far: number,
): void {
  cam.left = -half * aspect;
  cam.right = half * aspect;
  cam.top = half;
  cam.bottom = -half;
  cam.near = near;
  cam.far = far;
  cam.updateProjectionMatrix();
}
