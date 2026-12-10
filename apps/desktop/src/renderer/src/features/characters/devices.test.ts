import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { LENS_BONE, TURRET_HEAD_BONE } from '../camera/deviceView';
import { modelLens } from './devices';

const bone = (name: string, at: [number, number, number], q?: THREE.Quaternion): THREE.Bone => {
  const b = new THREE.Bone();
  b.name = name;
  b.position.set(...at);
  if (q) b.quaternion.copy(q);
  return b;
};

describe('modelLens (unit 152)', () => {
  it('turret (Evil Eye layout): the lens bone and the head pivot in the model frame', () => {
    const scene = new THREE.Group();
    const root = bone('Root', [0, 0, 0]);
    const base = bone('b_00F626AA', [0, 0, 0]);
    const head = bone(TURRET_HEAD_BONE, [0, 0, 0.117]);
    const lens = bone(LENS_BONE, [0, 0.057, 0.097], new THREE.Quaternion(-0.28, 0, 0, 0.96).normalize());
    scene.add(root);
    root.add(base);
    base.add(head);
    head.add(lens);
    const l = modelLens(scene);
    expect(l?.pivot?.map((v) => +v.toFixed(6))).toEqual([0, 0, 0.117]);
    expect(l?.lens.map((v) => +v.toFixed(6))).toEqual([0, 0.057, 0.214]);
  });

  it('fixed camera / drone: the lens bone, no pivot; none without a lens bone', () => {
    const scene = new THREE.Group();
    const root = bone('Root', [0, 0, 0]);
    root.add(bone(LENS_BONE, [0, -0.078, 0.077]));
    // a head bone elsewhere does not make the lens a turret's
    root.add(bone(TURRET_HEAD_BONE, [0, 0, 0.1]));
    scene.add(root);
    const l = modelLens(scene);
    expect(l?.pivot).toBeUndefined();
    expect(l?.lens.map((v) => +v.toFixed(6))).toEqual([0, -0.078, 0.077]);
    expect(modelLens(new THREE.Group())).toBeUndefined();
  });
});
