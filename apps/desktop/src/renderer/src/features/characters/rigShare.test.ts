import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { LoadedPart, SkinnedSource } from './assets';
import { disposeSharedMannequins, SkinnedRig, sharedMannequinCount } from './character';
import { createTeamMaterials } from './materials';
import type { Delta } from './math3';
import { buildMannequin } from './proxy';
import { roundViewFlags } from './roundViews';
import { CANON, resolveSkeleton } from './skeleton';

/** A skinned source on a few joints (a finger joint: the grip curl applies), unknown names included. */
function source(): SkinnedSource {
  const n = 12;
  const g = new THREE.BufferGeometry();
  g.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array(n * 3).map((_, i) => i * 0.01),
      3,
    ),
  );
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3).fill(1), 3));
  g.setAttribute(
    'skinIndex',
    new THREE.BufferAttribute(
      new Uint16Array(n * 4).map((_, i) => i % 4),
      4,
    ),
  );
  g.setAttribute('skinWeight', new THREE.BufferAttribute(new Float32Array(n * 4).fill(0.25), 4));
  const joints = ['Hips', 'Spine', 'LeftHand', 'LeftHandIndex1', 'b_unknown_joint'];
  return {
    geometry: g,
    material: new THREE.MeshStandardMaterial(),
    jointNames: joints,
    boneInverses: joints.map((_, j) => new THREE.Matrix4().makeTranslation(0.1 * j, -0.2 * j, -0.3 * j)),
    jointParents: [-1, 0, 1, 2, 1],
    node: 'body_0',
  };
}

const tm = createTeamMaterials('#3388ff');
const skeleton = resolveSkeleton();
const deltas: Delta[] = CANON.map((_, i) => ({
  q: [0, 0, Math.sin(i * 0.1), Math.cos(i * 0.1)],
  p: [0.01 * i, 0.02 * i, 0.03 * i],
  b: [0, 0, 0],
}));

function rig(part: LoadedPart): SkinnedRig {
  const r = new SkinnedRig(skeleton, { outline: tm, material: (m) => m.clone(), renderOrder: 0 });
  r.addPart(part, 0);
  r.apply(deltas);
  return r;
}

function skinMatrices(r: SkinnedRig): number[][] {
  return (r.group.children as THREE.SkinnedMesh[])
    .filter((m) => m.isSkinnedMesh)
    .map((m) => {
      m.skeleton.update();
      return Array.from(m.skeleton.boneMatrices ?? []);
    });
}

afterEach(() => {
  roundViewFlags.rigShare = true;
});

describe('shared rig bindings and light bones (unit 111)', () => {
  it('pose the same skin matrices as per-rig bindings and THREE.Bone bones', () => {
    const part: LoadedPart = { skinned: [source(), source()], rigid: [] };
    roundViewFlags.rigShare = false;
    const own = rig(part);
    roundViewFlags.rigShare = true;
    const a = rig(part);
    const b = rig(part); // from the cache
    expect(skinMatrices(a)).toEqual(skinMatrices(own));
    expect(skinMatrices(b)).toEqual(skinMatrices(own));
    // posing one rig leaves the other's (shared bindings are read-only)
    a.apply(deltas.map((d) => ({ ...d, p: [1, 2, 3] })));
    expect(skinMatrices(b)).toEqual(skinMatrices(own));
    for (const r of [own, a, b]) r.dispose();
  });

  it('light bones are plain records with a matrix, out of the scene graph', () => {
    const r = rig({ skinned: [source()], rigid: [] });
    const body = r.group.children.find((c) => (c as THREE.SkinnedMesh).isSkinnedMesh) as THREE.SkinnedMesh;
    const bone = body.skeleton.bones[0];
    expect(bone).not.toBeInstanceOf(THREE.Object3D);
    expect(bone.name).toBe('Hips');
    expect(bone.matrix).toBeInstanceOf(THREE.Matrix4);
    r.dispose();
  });

  it('proxy mannequins are shared per skeleton and part list, freed by their last rig', () => {
    const proxy = (only?: number[]) => {
      const r = new SkinnedRig(skeleton, { material: (m) => m, renderOrder: 0 });
      r.addProxy(tm.body, only);
      return { r, geo: (r.group.children[0] as THREE.SkinnedMesh).geometry };
    };
    const a = proxy();
    const b = proxy();
    const arms = proxy([3, 4]);
    expect(b.geo).toBe(a.geo);
    expect(arms.geo).not.toBe(a.geo);
    expect(sharedMannequinCount()).toBe(2);
    // the same arrays as a mannequin built for one rig
    const built = buildMannequin(skeleton);
    for (const name of Object.keys(built.attributes)) {
      expect(Array.from(a.geo.getAttribute(name).array)).toEqual(Array.from(built.getAttribute(name).array));
    }
    expect(Array.from(a.geo.getIndex()?.array ?? [])).toEqual(Array.from(built.getIndex()?.array ?? []));
    built.dispose();
    let disposed = 0;
    a.geo.addEventListener('dispose', () => disposed++);
    a.r.dispose();
    a.r.dispose(); // a second dispose does not count again
    expect(disposed).toBe(0);
    b.r.dispose();
    expect(disposed).toBe(1);
    expect(sharedMannequinCount()).toBe(1);
    expect(proxy().geo).not.toBe(a.geo); // built again after the release
    roundViewFlags.rigShare = false;
    const own = proxy();
    let ownDisposed = 0;
    own.geo.addEventListener('dispose', () => ownDisposed++);
    own.r.dispose();
    expect(ownDisposed).toBe(1);
    let armsDisposed = 0;
    arms.geo.addEventListener('dispose', () => armsDisposed++);
    disposeSharedMannequins();
    expect(armsDisposed).toBe(1);
    expect(sharedMannequinCount()).toBe(0);
    arms.r.dispose(); // after the system's teardown: nothing left to release
    expect(armsDisposed).toBe(1);
  });
});
