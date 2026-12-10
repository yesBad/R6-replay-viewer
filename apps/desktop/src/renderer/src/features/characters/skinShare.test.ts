/**
 * Unit 120 (`charSkinShare`): the primitives of one glTF node (same joints, same inverse binds) share one rig
 * skeleton. The skin matrices every mesh draws with must be the same, to the bit, as with a skeleton per mesh.
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { LoadedPart, SkinnedSource } from './assets';
import { type JointPose, jointHash, SkinnedRig } from './character';
import { createTeamMaterials } from './materials';
import { charCpuStats, resetCharCpuFlags, setCharCpuFlags } from './poseSkip';
import { defaultRigInput, solveRig } from './rig';
import type { RigFrameSkeleton } from './rigSkin';
import { resolveSkeleton } from './skeleton';

const JOINTS = ['Hips', 'Spine', 'Spine2', 'LeftArm', 'LeftHand', 'LeftHandIndex1', 'RightHand'];

/** Inverse binds of the joints (a rotated, translated bind per joint, like the game's). */
function inverses(shift = 0): THREE.Matrix4[] {
  return JOINTS.map((_, j) =>
    new THREE.Matrix4()
      .compose(
        new THREE.Vector3(0.1 * j, 0.05 * j + shift, 0.2 * j + 0.8),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3 * j, -0.2 * j, 0.1 * j + 0.05)),
        new THREE.Vector3(1, 1, 1),
      )
      .invert(),
  );
}

function source(node: string, tris: number, shift = 0): SkinnedSource {
  const n = tris * 3;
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
      new Uint16Array(n * 4).map((_, i) => i % JOINTS.length),
      4,
    ),
  );
  g.setAttribute('skinWeight', new THREE.BufferAttribute(new Float32Array(n * 4).fill(0.25), 4));
  g.setIndex(Array.from({ length: n }, (_, i) => i));
  return {
    geometry: g,
    material: new THREE.MeshStandardMaterial(),
    jointNames: [...JOINTS],
    jointParents: [-1, 0, 1, 2, 3, 4, 2],
    // cloned per primitive, as `extractPart` does
    boneInverses: inverses(shift).map((m) => m.clone()),
    node,
  };
}

/** Three primitives of one node (one binding) and one of another node with other binds. */
const part = (): LoadedPart => ({
  skinned: [source('body', 6), source('body', 4), source('body', 2), source('head', 3, 0.3)],
  rigid: [],
});

function build(share: boolean) {
  setCharCpuFlags({ charSkinShare: share });
  const tm = createTeamMaterials('#3388ff');
  const rig = new SkinnedRig(resolveSkeleton(), { outline: tm, material: (m) => m, renderOrder: 0 });
  rig.addPart(part(), 0);
  rig.mergeOutlines();
  const meshes = rig.group.children.filter(
    (c) => (c as THREE.SkinnedMesh).isSkinnedMesh,
  ) as THREE.SkinnedMesh[];
  return { rig, meshes };
}

/** Each mesh's skin matrices after an update (what its draw uploads). */
function skins(meshes: THREE.SkinnedMesh[]): Float32Array[] {
  for (const m of meshes) m.skeleton.update();
  return meshes.map((m) => Float32Array.from(m.skeleton.boneMatrices as Float32Array));
}

/** The merged outline's skin matrices per vertex and influence (what its shader reads). */
function outlineSkins(meshes: THREE.SkinnedMesh[]): number[] {
  const m = meshes.find((x) => x.name === 'outline') as THREE.SkinnedMesh;
  m.skeleton.update();
  const all = m.skeleton.boneMatrices as Float32Array;
  const si = m.geometry.attributes.skinIndex;
  const out: number[] = [];
  for (let v = 0; v < si.count; v++)
    for (let c = 0; c < 4; c++) {
      const b = si.getComponent(v, c);
      for (let k = 0; k < 16; k++) out.push(all[b * 16 + k]);
    }
  return out;
}

const sk = resolveSkeleton();
const poses = [
  solveRig(sk, defaultRigInput()).deltas,
  solveRig(sk, { ...defaultRigInput(), aimPitch: 0.5, aimYaw: -0.3, lean: 0.7 }).deltas,
  solveRig(sk, { ...defaultRigInput(), crouch: 1, speed: 2, gait: 1.3 }).deltas,
];

afterEach(() => resetCharCpuFlags());

describe('shared skin skeletons (unit 120)', () => {
  it('one skeleton per binding, with the skin matrices of a skeleton per mesh, to the bit', () => {
    const own = build(false);
    const shared = build(true);
    expect(shared.meshes.length).toBe(own.meshes.length);
    const distinct = (ms: THREE.SkinnedMesh[]) => new Set(ms.map((m) => m.skeleton)).size;
    // off: a skeleton per primitive + the merged outline's; on: body, head + the merged outline's
    expect(distinct(own.meshes)).toBe(4 + 1);
    expect(distinct(shared.meshes)).toBe(2 + 1);
    for (const [k, D] of poses.entries()) {
      own.rig.apply(D);
      shared.rig.apply(D);
      const a = skins(own.meshes);
      const b = skins(shared.meshes);
      for (let i = 0; i < a.length; i++)
        if (own.meshes[i].name !== 'outline') expect(b[i], `pose ${k} mesh ${i}`).toEqual(a[i]);
      // the merged outline holds each shared skeleton once: compare what every vertex reads
      expect(outlineSkins(shared.meshes)).toEqual(outlineSkins(own.meshes));
    }
    const merged = (ms: THREE.SkinnedMesh[]) =>
      (ms.find((m) => m.name === 'outline') as THREE.SkinnedMesh).skeleton.bones.length;
    expect(merged(shared.meshes)).toBe(2 * JOINTS.length);
    expect(merged(own.meshes)).toBe(4 * JOINTS.length);
    // hidden bones (the viewmodel's collapse) too
    own.rig.apply(poses[1], (d) => d === 0, [0.1, 0.2, 0.3]);
    shared.rig.apply(poses[1], (d) => d === 0, [0.1, 0.2, 0.3]);
    const a = skins(own.meshes);
    const b = skins(shared.meshes);
    for (let i = 0; i < a.length; i++) if (own.meshes[i].name !== 'outline') expect(b[i]).toEqual(a[i]);
    expect(outlineSkins(shared.meshes)).toEqual(outlineSkins(own.meshes));
    own.rig.dispose();
    shared.rig.dispose();
  });

  it('writes and computes a shared skeleton once per pose', () => {
    const { rig, meshes } = build(true);
    const skeletons = [...new Set(meshes.map((m) => m.skeleton as RigFrameSkeleton))];
    rig.apply(poses[0]);
    for (const m of meshes) m.skeleton.update();
    const before = skeletons.map((s) => s.updates);
    const writes = charCpuStats.boneWrites;
    rig.apply(poses[1]);
    for (const m of meshes) m.skeleton.update();
    expect(charCpuStats.boneWrites).toBe(writes + 1);
    expect(skeletons.map((s, i) => s.updates - before[i])).toEqual(skeletons.map(() => 1));
    rig.dispose();
  });

  it('explicit joints: the same bone matrices and the same joint count as without sharing', () => {
    const own = build(false);
    const shared = build(true);
    const index = new Map(JOINTS.slice(0, 5).map((n, k) => [jointHash(n), k]));
    const pose: JointPose = {
      index,
      q: Float64Array.from({ length: 20 }, (_, i) => (i % 4 === 3 ? 0.9 : 0.1 * (i % 3))),
      p: Float64Array.from({ length: 15 }, (_, i) => 0.05 * i),
    };
    for (let k = 0; k < 5; k++) {
      const q = pose.q.subarray(4 * k, 4 * k + 4);
      const l = Math.hypot(q[0], q[1], q[2], q[3]);
      for (let c = 0; c < 4; c++) q[c] /= l;
    }
    const n0 = own.rig.applyJoints(pose);
    const n1 = shared.rig.applyJoints(pose);
    expect(n1).toBe(n0);
    expect(n0).toBe(5 * 4); // five joints on each of the four primitives
    const a = skins(own.meshes);
    const b = skins(shared.meshes);
    for (let i = 0; i < a.length; i++) if (own.meshes[i].name !== 'outline') expect(b[i]).toEqual(a[i]);
    expect(outlineSkins(shared.meshes)).toEqual(outlineSkins(own.meshes));
    own.rig.dispose();
    shared.rig.dispose();
  });

  // CPU per pose write of a game-sized body (one node, 9 primitives × 93 joints, outlines merged): the bone writes,
  // the skin matrices and the merged outline's copy. Opt-in (`R6_120_BENCH=1`)
  it.skipIf(process.env.R6_120_BENCH !== '1')('bench: a pose write with and without sharing', () => {
    const names = Array.from({ length: 93 }, (_, k) => (k < JOINTS.length ? JOINTS[k] : `Joint${k}`));
    const inv = names.map((_, j) =>
      new THREE.Matrix4()
        .compose(
          new THREE.Vector3(0.01 * j, 0.02 * (j % 7), 0.015 * j + 0.5),
          new THREE.Quaternion().setFromEuler(new THREE.Euler(0.03 * j, -0.02 * j, 0.01 * j)),
          new THREE.Vector3(1, 1, 1),
        )
        .invert(),
    );
    const big = (): SkinnedSource => ({
      ...source('body', 50),
      jointNames: [...names],
      jointParents: names.map((_, j) => j - 1),
      boneInverses: inv.map((m) => m.clone()),
    });
    const rigOf = (share: boolean) => {
      setCharCpuFlags({ charSkinShare: share });
      const tm = createTeamMaterials('#3388ff');
      const rig = new SkinnedRig(resolveSkeleton(), { outline: tm, material: (m) => m, renderOrder: 0 });
      rig.addPart({ skinned: Array.from({ length: 9 }, big), rigid: [] }, 0);
      rig.mergeOutlines();
      const skels = [
        ...new Set(
          (rig.group.children as THREE.SkinnedMesh[]).filter((m) => m.isSkinnedMesh).map((m) => m.skeleton),
        ),
      ];
      return { rig, skels };
    };
    const N = 300;
    const run = (share: boolean): number => {
      const { rig, skels } = rigOf(share);
      const t0 = performance.now();
      for (let k = 0; k < N; k++) {
        rig.apply(poses[k % poses.length]);
        for (const s of skels) s.update();
      }
      const us = ((performance.now() - t0) * 1000) / N;
      rig.dispose();
      return us;
    };
    const us: Record<'own' | 'shared', number[]> = { own: [], shared: [] };
    for (let r = 0; r < 9; r++) for (const m of ['own', 'shared'] as const) us[m].push(run(m === 'shared'));
    const med = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
    console.log(
      '[120] bench µs per pose write',
      JSON.stringify({ own: med(us.own), shared: med(us.shared) }),
    );
    expect(med(us.shared)).toBeLessThan(med(us.own));
  });
});
