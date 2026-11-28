import type { Vec3 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { frameQuat, limbRotation, orthoNormal, solveTwoBone } from './ik';
import { qrot, vdist, vdot, vlen, vnorm, vsub } from './math3';

const close = (a: Vec3, b: Vec3, eps = 1e-6) => expect(vdist(a, b)).toBeLessThan(eps);

describe('solveTwoBone', () => {
  const root: Vec3 = [0, 0, 1];
  it('reaches a target inside the reach envelope with exact bone lengths', () => {
    const target: Vec3 = [0.1, 0.25, 0.3];
    const r = solveTwoBone(root, 0.43, 0.42, target, [0, 1, 0]);
    expect(r.clamped).toBe(false);
    close(r.end, target);
    expect(vdist(root, r.mid)).toBeCloseTo(0.43, 6);
    expect(vdist(r.mid, r.end)).toBeCloseTo(0.42, 6);
  });

  it('bends toward the pole side, in the root/target/pole plane', () => {
    const target: Vec3 = [0, 0, 0.35];
    const pole: Vec3 = [0, 1, 0];
    const r = solveTwoBone(root, 0.43, 0.42, target, pole);
    // knee forward (+Y), no sideways drift
    expect(r.mid[1]).toBeGreaterThan(0.1);
    expect(Math.abs(r.mid[0])).toBeLessThan(1e-9);
    const dir = vnorm(vsub(target, root));
    expect(Math.abs(vdot(r.pole, dir))).toBeLessThan(1e-9);
    expect(vlen(r.pole)).toBeCloseTo(1, 9);
  });

  it('straightens toward unreachable far targets', () => {
    const target: Vec3 = [0, 2, 1];
    const r = solveTwoBone(root, 0.4, 0.4, target, [0, 0, -1]);
    expect(r.clamped).toBe(true);
    expect(r.reach).toBeCloseTo(2, 9);
    expect(vdist(root, r.end)).toBeCloseTo(0.8, 3);
    // collinear: mid half-way on the root→target line
    close(r.mid, [0, 0.4, 1], 0.02);
    expect(r.end[1]).toBeGreaterThan(0);
  });

  it('folds to the minimum reach for targets at the root', () => {
    const r = solveTwoBone(root, 0.5, 0.3, [0, 0, 1.0001], [0, 1, 0]);
    expect(r.clamped).toBe(true);
    expect(vdist(root, r.end)).toBeCloseTo(0.2, 3);
    expect(r.mid.every(Number.isFinite)).toBe(true);
  });

  it('survives a pole parallel to the limb and a zero-length target', () => {
    const r1 = solveTwoBone(root, 0.4, 0.4, [0, 0, 0.4], [0, 0, -1]);
    const r2 = solveTwoBone(root, 0.4, 0.4, root, [0, 1, 0]);
    for (const v of [r1.mid, r1.end, r1.pole, r2.mid, r2.end]) expect(v.every(Number.isFinite)).toBe(true);
  });
});

describe('limb frames', () => {
  it('orthoNormal removes the parallel component', () => {
    const o = orthoNormal([1, 1, 0], [1, 0, 0]);
    close(o, [0, 1, 0]);
  });

  it('frameQuat maps X to dir and Y to the pole', () => {
    const q = frameQuat([0, 0, -1], [0, 1, 0]);
    close(qrot(q, [1, 0, 0]), [0, 0, -1]);
    close(qrot(q, [0, 1, 0]), [0, 1, 0]);
  });

  it('limbRotation is identity at bind and maps the bind direction onto the posed one', () => {
    const bindDir: Vec3 = vnorm([-0.07, 0.01, -0.42]);
    const bindPole: Vec3 = [0, 1, 0];
    const id = limbRotation(bindDir, bindPole, bindDir, bindPole);
    expect(Math.abs(id[3])).toBeCloseTo(1, 9);
    const dir: Vec3 = vnorm([0, 0.6, -0.5]);
    const q = limbRotation(bindDir, bindPole, dir, [0, 0.5, 0.6]);
    close(qrot(q, bindDir), dir, 1e-9);
  });

  it('IK + limbRotation reproduce the solved joint positions from the bind segments', () => {
    const hip: Vec3 = [-0.1, 0, 0.95];
    const knee: Vec3 = [-0.17, 0.01, 0.53];
    const ankle: Vec3 = [-0.228, -0.014, 0.114];
    const a = vdist(hip, knee);
    const b = vdist(knee, ankle);
    const target: Vec3 = [-0.15, 0.25, 0.12];
    const hipPosed: Vec3 = [-0.1, -0.05, 0.62];
    const r = solveTwoBone(hipPosed, a, b, target, [0, 1, 0]);
    const qU = limbRotation(vsub(knee, hip), [0, 1, 0], vsub(r.mid, hipPosed), r.pole);
    const qL = limbRotation(vsub(ankle, knee), [0, 1, 0], vsub(r.end, r.mid), r.pole);
    // rotate the bind segments and re-chain them
    const kneePosed = qrot(qU, vsub(knee, hip)).map((v, i) => v + hipPosed[i]) as Vec3;
    const anklePosed = qrot(qL, vsub(ankle, knee)).map((v, i) => v + kneePosed[i]) as Vec3;
    close(kneePosed, r.mid, 1e-9);
    close(anklePosed, target, 1e-6);
  });
});
