import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GRIP_CURL, gripCurl } from './hands';

/** Thermite fparms.glb right hand, bind positions (model frame, metres). */
const RIGHT: Record<string, Vec3> = {
  RightHand: [0.489, 0.154, 1.138],
  RightHandIndex1: [0.515, 0.241, 1.117],
  RightHandIndex2: [0.522, 0.274, 1.097],
  RightHandIndex3: [0.518, 0.291, 1.079],
  RightHandMiddle1: [0.525, 0.227, 1.103],
  RightHandMiddle2: [0.539, 0.26, 1.076],
  RightHandMiddle3: [0.538, 0.279, 1.053],
  RightHandRing1: [0.535, 0.208, 1.09],
  RightHandRing2: [0.546, 0.232, 1.064],
  RightHandRing3: [0.544, 0.247, 1.042],
  RightHandPinky1: [0.537, 0.186, 1.084],
  RightHandPinky2: [0.544, 0.201, 1.058],
  RightHandPinky3: [0.543, 0.209, 1.041],
  RightHandThumb1: [0.47, 0.172, 1.139],
  RightHandThumb2: [0.46, 0.228, 1.134],
  RightHandThumb3: [0.461, 0.258, 1.121],
};
const names = ['RightForeArm', ...Object.keys(RIGHT), 'mixamorig:LeftHand'];
const bind = (j: number) => RIGHT[names[j]];
const posed = (m: THREE.Matrix4 | null, p: Vec3) =>
  new THREE.Vector3(...p).applyMatrix4(m ?? new THREE.Matrix4());

describe('grip curl', () => {
  const curl = gripCurl(names, bind);
  const at = (n: string) => curl[names.indexOf(n)];

  it('curls only finger joints, and only of hands with a full knuckle set', () => {
    expect(at('RightForeArm')).toBeNull();
    expect(at('RightHand')).toBeNull();
    expect(at('mixamorig:LeftHand')).toBeNull();
    for (const f of ['Index', 'Middle', 'Ring', 'Pinky', 'Thumb'])
      for (const k of [1, 2, 3]) expect(at(`RightHand${f}${k}`)).not.toBeNull();
  });

  it('keeps finger bone lengths (rigid rotations about the knuckles)', () => {
    for (const f of ['Index', 'Middle', 'Ring', 'Pinky']) {
      const a = posed(at(`RightHand${f}1`), RIGHT[`RightHand${f}1`]);
      const b = posed(at(`RightHand${f}2`), RIGHT[`RightHand${f}2`]);
      const c = posed(at(`RightHand${f}3`), RIGHT[`RightHand${f}3`]);
      const bind12 = new THREE.Vector3(...RIGHT[`RightHand${f}2`]).distanceTo(
        new THREE.Vector3(...RIGHT[`RightHand${f}1`]),
      );
      expect(a.distanceTo(new THREE.Vector3(...RIGHT[`RightHand${f}1`]))).toBeLessThan(1e-6);
      expect(b.distanceTo(a)).toBeCloseTo(bind12, 5);
      expect(c.distanceTo(b)).toBeGreaterThan(0.01);
    }
  });

  it('wraps the fingers towards the palm (thumb side), the trigger finger least', () => {
    const H = new THREE.Vector3(...RIGHT.RightHand);
    const palm = new THREE.Vector3()
      .crossVectors(
        new THREE.Vector3(...RIGHT.RightHandIndex1).sub(H),
        new THREE.Vector3(...RIGHT.RightHandPinky1).sub(H),
      )
      .normalize();
    if (palm.dot(new THREE.Vector3(...RIGHT.RightHandThumb3).sub(H)) < 0) palm.negate();
    const tip = (f: string) => posed(at(`RightHand${f}3`), RIGHT[`RightHand${f}3`]);
    const knuckle = (f: string) => new THREE.Vector3(...RIGHT[`RightHand${f}1`]);
    // how much closer the fingertip joint gets to the wrist (a grip closes the hand)
    const closes = (f: string) =>
      new THREE.Vector3(...RIGHT[`RightHand${f}3`]).distanceTo(H) - tip(f).distanceTo(H);
    for (const f of ['Middle', 'Ring', 'Pinky']) {
      expect(closes(f)).toBeGreaterThan(0.015);
      expect(palm.dot(tip(f).sub(knuckle(f)))).toBeGreaterThan(0); // wrapped on the palm side
    }
    expect(closes('Index')).toBeGreaterThan(0);
    expect(closes('Index')).toBeLessThan(closes('Middle'));
    expect(GRIP_CURL.Right.Index[0]).toBeLessThan(GRIP_CURL.Right.Middle[0]);
  });
});

describe('grip curl: helper joints', () => {
  it('unnamed joints below a finger joint follow their nearest curled ancestor; others stay', () => {
    const names2 = [...names, 'b_A43E5539', 'b_deadbeef', 'b_2A0D8811'];
    const helper = names2.length - 3;
    const parents = names2.map(() => -1);
    parents[helper] = names2.indexOf('RightHandIndex1');
    parents[helper + 1] = helper; // nested under the helper
    parents[helper + 2] = names2.indexOf('RightHand');
    const c = gripCurl(names2, (j) => RIGHT[names2[j]], parents);
    expect(c[helper]).toBe(c[names2.indexOf('RightHandIndex1')]);
    expect(c[helper + 1]).toBe(c[names2.indexOf('RightHandIndex1')]);
    expect(c[helper + 2]).toBeNull();
  });
});
