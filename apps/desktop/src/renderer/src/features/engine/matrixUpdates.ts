/**
 * Change-only matrix updates. Every scene render walks the whole graph (`scene.updateMatrixWorld()`), and
 * three's `updateMatrix()` flags an object's world matrix for recomputation every time it runs, moved or
 * not. Every object under an auto-updating group (the replay-frame `world` group holds everything) was
 * therefore forced to multiply its world matrix again on every render: 14,100 objects on real Chalet R04
 * (characters' bones 8,800, the map 2,700, section-cap twins 1,700), `updateMatrixWorld` and
 * `multiplyMatrices` 16–23 % of a real frame's CPU (spec 46), and again for each minimap render. (The bones
 * have since left the graph: the rigs write their matrices in the rig frame, characters/rigSkin.ts; unit 120
 * has a glTF node's primitives share one skeleton.)
 *
 * With `installChangeOnlyMatrices()`:
 *  - `updateMatrix()` flags the object only when the composed matrix differs from the previous one (a flag
 *    someone else set stays);
 *  - `add()` (and `attach()`, which calls it) flags the added object, so an object placed under a new parent
 *    gets its world matrix even when its local matrix is unchanged.
 * A world matrix is then recomputed when the object, or an ancestor, really changed. Code that edits a
 * `matrixAutoUpdate = false` object's `matrix` after adding it must set `matrixWorldNeedsUpdate` (as the
 * character rigs, the viewmodel and the section caps already do).
 */
import * as THREE from 'three';

const proto = THREE.Object3D.prototype;
const stockUpdateMatrix = proto.updateMatrix;
const stockAdd = proto.add;
const _prev = new THREE.Matrix4();
let installed = false;

function updateMatrix(this: THREE.Object3D): void {
  const flagged = this.matrixWorldNeedsUpdate;
  _prev.copy(this.matrix);
  stockUpdateMatrix.call(this);
  if (!flagged && _prev.equals(this.matrix)) this.matrixWorldNeedsUpdate = false;
}

function add(this: THREE.Object3D, ...objects: THREE.Object3D[]): THREE.Object3D {
  stockAdd.apply(this, objects);
  for (const o of objects) if (o && o !== this && o.parent === this) o.matrixWorldNeedsUpdate = true;
  return this;
}

/** Switch the change-only updates on or off (off = three's stock behaviour; A/B experiments). */
export function installChangeOnlyMatrices(on = true): void {
  if (on === installed) return;
  installed = on;
  proto.updateMatrix = on ? updateMatrix : stockUpdateMatrix;
  proto.add = on ? (add as typeof proto.add) : stockAdd;
}

/**
 * `applyCameraPose` (./context.ts) updates only the world root's matrix and its ancestors, not the whole world
 * under it. Switch: `engine.experiment({ cameraRootOnly: false })`.
 */
export const cameraPoseFlags = { rootOnly: true };

export function changeOnlyMatricesInstalled(): boolean {
  return installed;
}
