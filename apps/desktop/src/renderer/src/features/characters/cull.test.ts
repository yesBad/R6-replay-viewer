import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CharacterCull, charCullFlags } from './cull';

function frustumAt(x: number): THREE.Frustum {
  // a camera at (x, -10, 1) looking along +y
  const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  cam.position.set(x, -10, 1);
  cam.lookAt(x, 0, 1);
  cam.updateMatrixWorld();
  return new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
  );
}

describe('CharacterCull', () => {
  it('culls every mesh of a character with one sphere around its root', () => {
    const root = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    body.frustumCulled = false;
    // a part far from its geometry's own bounds (skinned / socketed): still kept while the character is in view
    const part = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    part.position.set(0, 0, 1.7);
    part.frustumCulled = false;
    root.add(body, part);
    const cull = new CharacterCull(root);
    cull.sync();
    expect(cull.marked).toBe(2);
    expect(body.frustumCulled).toBe(true);
    root.updateMatrixWorld(true);
    expect(body.intersectsFrustum(frustumAt(0))).toBe(true);
    expect(part.intersectsFrustum(frustumAt(0))).toBe(true);
    // the character far to the side of the view
    root.position.set(60, 0, 0);
    root.updateMatrixWorld(true);
    expect(body.intersectsFrustum(frustumAt(0))).toBe(false);
    expect(part.intersectsFrustum(frustumAt(0))).toBe(false);
    charCullFlags.on = false;
    expect(part.intersectsFrustum(frustumAt(0))).toBe(true);
    charCullFlags.on = true;
  });

  it('picks up meshes added later on a rescan', () => {
    const root = new THREE.Group();
    const cull = new CharacterCull(root);
    cull.sync();
    const weapon = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1));
    weapon.frustumCulled = false;
    root.add(weapon);
    for (let i = 0; i < 40; i++) cull.sync();
    expect(cull.marked).toBe(1);
    expect(weapon.frustumCulled).toBe(true);
  });
});
