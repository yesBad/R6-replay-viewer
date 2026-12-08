import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { RigFrameSkeleton, RigSkinnedMesh } from './rigSkin';

/** One triangle skinned to two bones (weights 0.75 / 0.25). */
function geometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 1], 3));
  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute([0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0], 4));
  g.setAttribute(
    'skinWeight',
    new THREE.Float32BufferAttribute([0.75, 0.25, 0, 0, 0.5, 0.5, 0, 0, 1, 0, 0, 0], 4),
  );
  return g;
}

const binds = [
  new THREE.Matrix4().makeTranslation(0, 0, 1),
  new THREE.Matrix4().compose(
    new THREE.Vector3(0.5, 0.2, 1.4),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, -0.2, 0.7)),
    new THREE.Vector3(1, 1, 1),
  ),
];
/** Posed bone matrices in the rig frame. */
const posed = [
  new THREE.Matrix4().compose(
    new THREE.Vector3(0.1, -0.3, 1.2),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.4, 0.1, 0.2)),
    new THREE.Vector3(1, 1, 1),
  ),
  new THREE.Matrix4().compose(
    new THREE.Vector3(0.9, 0.4, 1.1),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0.2, 0.5, -0.3)),
    new THREE.Vector3(1, 1, 1),
  ),
];

/** The rig group placed in the world (rotated, mirrored like the replay root). */
function placedGroup(): THREE.Group {
  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2;
  world.scale.set(-1, 1, 1);
  const group = new THREE.Group();
  group.position.set(3, -2, 0.5);
  group.rotation.z = 1.1;
  world.add(group);
  return group;
}

/** World positions of the vertices with three's shader formula (modelMatrix · bindMatrixInverse · Σ w·skin · bindMatrix). */
function shaded(mesh: THREE.SkinnedMesh): THREE.Vector3[] {
  mesh.skeleton.update();
  const pos = mesh.geometry.attributes.position;
  const out: THREE.Vector3[] = [];
  const skin = (b: number) =>
    new THREE.Matrix4().fromArray(mesh.skeleton.boneMatrices as Float32Array, b * 16);
  for (let i = 0; i < pos.count; i++) {
    const v = new THREE.Vector4(pos.getX(i), pos.getY(i), pos.getZ(i), 1).applyMatrix4(mesh.bindMatrix);
    const sum = new THREE.Vector4(0, 0, 0, 0);
    for (let k = 0; k < 4; k++) {
      const w = mesh.geometry.attributes.skinWeight.getComponent(i, k);
      if (w)
        sum.addScaledVector(
          v.clone().applyMatrix4(skin(mesh.geometry.attributes.skinIndex.getComponent(i, k))),
          w,
        );
    }
    sum.applyMatrix4(mesh.bindMatrixInverse).applyMatrix4(mesh.matrixWorld);
    out.push(new THREE.Vector3(sum.x, sum.y, sum.z));
  }
  return out;
}

describe('rig-frame skinning', () => {
  it('draws the vertices where stock scene bones put them', () => {
    // stock: bones are children of the rig group, the mesh is attached-bound
    const g1 = placedGroup();
    const bones1 = [new THREE.Bone(), new THREE.Bone()];
    for (const [i, b] of bones1.entries()) {
      b.matrixAutoUpdate = false;
      b.matrix.copy(posed[i]);
      g1.add(b);
    }
    const stock = new THREE.SkinnedMesh(geometry(), new THREE.MeshBasicMaterial());
    stock.bind(
      new THREE.Skeleton(
        bones1,
        binds.map((m) => m.clone().invert()),
      ),
      new THREE.Matrix4(),
    );
    g1.add(stock);
    g1.parent?.updateMatrixWorld(true);

    // rig frame: bones outside the scene graph
    const g2 = placedGroup();
    const bones2 = [new THREE.Bone(), new THREE.Bone()];
    for (const [i, b] of bones2.entries()) {
      b.matrixAutoUpdate = false;
      b.matrix.copy(posed[i]);
    }
    const sk = new RigFrameSkeleton(
      bones2,
      binds.map((m) => m.clone().invert()),
    );
    const rig = new RigSkinnedMesh(geometry(), new THREE.MeshBasicMaterial(), sk);
    g2.add(rig);
    g2.parent?.updateMatrixWorld(true);
    expect(bones2.every((b) => b.parent === null)).toBe(true);

    const a = shaded(stock);
    const b = shaded(rig);
    for (let i = 0; i < a.length; i++) {
      expect(b[i].x).toBeCloseTo(a[i].x, 5);
      expect(b[i].y).toBeCloseTo(a[i].y, 5);
      expect(b[i].z).toBeCloseTo(a[i].z, 5);
    }
    // CPU skinning (bounds, raycasts) agrees too, in the mesh's own frame
    for (let i = 0; i < 3; i++) {
      const pos = rig.geometry.attributes.position;
      const p = rig.applyBoneTransform(i, new THREE.Vector3(pos.getX(i), pos.getY(i), pos.getZ(i)));
      p.applyMatrix4(rig.matrixWorld);
      expect(p.x).toBeCloseTo(a[i].x, 5);
      expect(p.y).toBeCloseTo(a[i].y, 5);
      expect(p.z).toBeCloseTo(a[i].z, 5);
    }
  });

  it('recomputes the skin matrices only after touch()', () => {
    const bones = [new THREE.Bone()];
    const sk = new RigFrameSkeleton(bones, [new THREE.Matrix4()]);
    sk.update();
    sk.update();
    expect(sk.updates).toBe(1);
    bones[0].matrix.makeTranslation(1, 2, 3);
    sk.update();
    expect(sk.boneMatrices?.[12]).toBe(0); // not touched: stale by design
    sk.touch();
    sk.update();
    expect(sk.updates).toBe(2);
    expect(Array.from(sk.boneMatrices?.slice(12, 15) ?? [])).toEqual([1, 2, 3]);
  });
});
