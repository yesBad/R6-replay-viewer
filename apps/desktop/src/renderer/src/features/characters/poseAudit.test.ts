import { mockBones } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { qypr } from './math3';
import {
  AIM_BINS,
  aimError,
  bin,
  FOOT_BINS,
  footErrors,
  poseAudit,
  poseAuditHook,
  recordPose,
} from './poseAudit';
import { defaultRigInput, solveRig } from './rig';
import { resolveSkeleton } from './skeleton';

const defaultSkeleton = () => resolveSkeleton(mockBones(), 1.728);
const neutralInput = defaultRigInput;

describe('pose audit (unit 136)', () => {
  it('bins by upper bound, the last bucket open', () => {
    expect(bin(FOOT_BINS, 0)).toBe(0);
    expect(bin(FOOT_BINS, 0.02)).toBe(0);
    expect(bin(FOOT_BINS, 0.03)).toBe(1);
    expect(bin(FOOT_BINS, 5)).toBe(FOOT_BINS.length);
    expect(bin(AIM_BINS, 7)).toBe(2);
  });

  it('measures the barrel against the view direction', () => {
    expect(aimError(qypr(0.3, -0.2, 0), 0.3, -0.2)).toBeCloseTo(0, 4);
    expect(aimError(qypr(0, 0, 0), 0, (10 * Math.PI) / 180)).toBeCloseTo(10, 3);
    // roll does not move the barrel
    expect(aimError(qypr(0, 0, 0.5), 0, 0)).toBeCloseTo(0, 4);
  });

  it('measures the posed feet against the replay targets', () => {
    const sk = defaultSkeleton();
    const inp = neutralInput();
    const pose = solveRig(sk, inp);
    expect(footErrors(sk, pose, null)).toBeNull();
    const e = footErrors(sk, pose, { l: [0, 0, -10], r: [0, 0, -10] });
    expect(e?.every((x) => x > 9)).toBe(true);
  });

  it('records only while on, per source and operator; the hook resets and stops', () => {
    poseAuditHook(false);
    poseAuditHook(true);
    expect(poseAudit.on).toBe(true);
    const sk = defaultSkeleton();
    const inp = { ...neutralInput(), aimPitch: 0, aimYaw: 0 };
    const pose = solveRig(sk, inp);
    recordPose({ operator: 'ASH', source: 'capsule' });
    recordPose({ operator: 'ASH', source: 'clipProcAim', why: 'empty:slot' });
    recordPose({ operator: 'ASH', source: 'procedural', sk, pose, input: inp, aim: 1 });
    const s = poseAuditHook(false);
    expect(s.samples).toBe(3);
    expect(s.sources).toEqual({ capsule: 1, clipProcAim: 1, procedural: 1 });
    expect(s.byOperator.ASH).toEqual({ capsule: 1, clipProcAim: 1, procedural: 1 });
    expect(s.procWhy).toEqual({ 'empty:slot': 1 });
    // a weapon in the hands while aiming adds one aim sample to the procedural histogram
    expect(s.aimProc.reduce((a, b) => a + b, 0)).toBe(pose.weapon ? 1 : 0);
    expect(poseAudit.on).toBe(false);
    // a new record starts empty
    expect(poseAuditHook(true).samples).toBe(3);
    expect(poseAudit.samples).toBe(0);
    poseAuditHook(false);
  });
});
